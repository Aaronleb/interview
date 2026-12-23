---
title: "Redis 中的 Big Key 问题是什么？如何解决？"
order: 15
difficulty: "中等"
frequency: "高频"
summary: "界定 Big Key 的危害与成因，掌握发现命令、非阻塞删除 UNLINK、结构拆分与渐进式清理方案。"
---

## 核心结论

Big Key（大 key）指单个 key 的 **value 体积过大**或**集合元素个数过多**。常见经验阈值（非 Redis 硬性规定）：String 超过 10KB~100KB 需警惕、达 MB 级必然是大 key；Hash/List/Set/ZSet 元素数超过 1 万~10 万，或内存占用达几十 MB 即属大 key。核心危害在于 Redis 核心命令在主线程**串行执行**：大 key 的全量读写、删除释放、过期清理会瞬间打满单核 CPU 或网卡带宽，拖垮整个实例所有请求的延迟。治理分四步：**提前规避（拆分结构）、精准发现（扫描与内存估算）、安全删除（UNLINK 替代 DEL）、渐进清理（小批量处理）**。

## 底层原理 / 机制

### 1. 大 key 的危害链路

- **网络带宽打满**：一个 5MB 的大 String 或 Hash，若被 1 万 QPS 全量拉取，瞬时流量可达数十 GB/s，远超万兆网卡，导致同机其他正常小 key 请求全部排队超时。
- **主线程阻塞**：`HGETALL`、`SMEMBERS`、`LRANGE key 0 -1`、`ZRANGE key 0 -1` 等 O(N) 全量命令要遍历全部元素并生成 RESP 回复，百万级集合一次操作可阻塞主线程数百毫秒到数秒。
- **删除释放阻塞（free 阻塞）**：`DEL` 百万元素的集合时，主线程逐个释放内部对象和 SDS 离散小内存块非常慢；过期自动删除若未开 lazyfree 也在主线程同步释放。
- **集群倾斜与运维受阻**：Cluster 按 key 哈希分槽，单 key 不能拆到多节点，造成所在节点内存/流量倾斜；槽位迁移（`MIGRATE`）迁大 key 会阻塞源和目标节点；大 key 修改还会加剧 fork 后 COW 内存页放大，拖慢 RDB/AOF 重写与全量同步。

### 2. 发现 Big Key 的手段

1. **`redis-cli --bigkeys`**：通过 `SCAN` 分批遍历（不阻塞主线程），用 `STRLEN`/`LLEN`/`HLEN`/`SCARD`/`ZCARD` 统计尺寸，汇总输出每种类型**最大的那个 key** 及平均值分布。注意它只给最大代表，不会列出所有超标 key。
2. **`redis-cli --memkeys`（Redis 6.0+）**：基于 `MEMORY USAGE` 按内存字节数找最大的 key，比纯按元素个数更贴近内存真实占用。
3. **`MEMORY USAGE key [SAMPLES n]`**：估算单个 key 占用的字节数（含对象头与内部编码开销，默认对嵌套结构采样 5 个元素；`SAMPLES 0` 精确全量算但大 key 会慢）。可配合 `SCAN` 写脚本筛出超过阈值的 Top N。
4. **慢日志与离线分析**：`SLOWLOG GET` 看大命令慢查询；监控网卡出流量突刺。大库体检可在从库快照或离线 RDB 文件上用 RDB 分析工具统计全部 key 内存分布，零线上影响。

### 3. 安全删除与渐进式清理

- **首选 `UNLINK`（Redis 4.0+）**：主线程只做 O(1) 字典摘指针，释放底层对象交给 BIO 后台线程完成。但批量同时 UNLINK 太多大 key 仍要限流，避免后台释放压力抢占 CPU。
- **集合渐进清理**（先确保业务停写该旧 key）：
  - List：循环 `LTRIM key -1000 -1` 每次砍掉头部只留末尾少量元素，或直接 `RPOP key 500`（Redis 6.2+ 支持 count）分批弹空；
  - Set：循环 `SPOP key 500`（3.2+ 支持 count）弹一批删一批直到为空，再 `UNLINK`；
  - ZSet：循环 `ZPOPMIN key 500` 移除小批成员；
  - Hash：`HSCAN` 分批拿 field，每批几百个调用一次 `HDEL`。

### 4. 业务预防与结构拆分

- **大 Hash 按桶拆分**：把千万级 `hash:all` 拆成 `hash:bucket:{0..9999}`，按 `hash(field) % 10000` 路由到子 Hash，单个桶只有几千 field，查询仍走 `HGET` 且避免巨型哈希表。
- **列表按时间/业务维度分片**：如聊天历史按天分 key `chat:{roomId}:20261223`，过期直接按天 `UNLINK`，查询只读最近分片。
- **超大 String 外置或压缩**：几 MB 的图片/富文本放对象存储，Redis 只存 URL；中等 JSON 可 Snappy/Zstd 压缩存储。
- **杜绝全量读取接口**：`HMGET` 替代 `HGETALL`，`HSCAN`/`ZSCAN` 游标分页替代全量 `ZRANGE`。

## 关键对比或命令示例

| 操作方式 | 主线程阻塞程度 | 适用场景 | 注意事项 |
| --- | --- | --- | --- |
| `DEL` 大集合 | 高（同步逐个 free） | 小 key | 百万级元素可能卡主线程数百 ms |
| `UNLINK` | 极低（后台释放） | 删除任意大 key 首选 | 批量调用仍需限流 |
| `SPOP key count` 循环 | 每次 O(count) 可控 | Set 渐进清理 | 需业务停写旧 key |
| `HSCAN` + 分批 `HDEL` | 分批小阻塞 | Hash 渐进清理 | 游标遍历期间避免并发新增 |

```bash
# 发现大 key（-i 指定每轮 SCAN 后休眠秒数，降低线上扫描压力）
redis-cli --bigkeys -i 0.1
redis-cli --memkeys

# 查看类型、元素数与内存占用
redis-cli TYPE big:hash:1
redis-cli HLEN big:hash:1
redis-cli MEMORY USAGE big:hash:1 SAMPLES 20

# 非阻塞删除与 Set 分批清理
redis-cli UNLINK big:hash:1
redis-cli SPOP big:set:1 500

# 开启 lazyfree 保证过期/内部大 key 异步释放
redis-cli CONFIG SET lazyfree-lazy-expire yes
redis-cli CONFIG SET lazyfree-lazy-user-del yes
redis-cli CONFIG GET lazyfree-lazy-*
```

## 面试高频追问与避坑点

1. **`UNLINK` 删除 10GB 的 key 真的完全不阻塞吗？** 主线程摘除 key 字典指针接近 O(1)，耗时大头（value 内存释放）交给后台 BIO 线程。但键名 SDS、过期字典项等少量元数据仍在主线程清理，且内存是**异步逐步释放**的，`used_memory` 不会在命令返回瞬间就掉下来。大批 UNLINK 同时要限流。
2. **为什么 String 大 key `DEL` 快，Hash 大 key `DEL` 慢？** String 是连续内存块（SDS），释放只需释放整块内存，接近 O(1)；Hash/List/Set/ZSet 元素多时是哈希表/跳表等分散结构，要遍历成千上万个节点逐个 `free`，复杂度 O(N)。因此单个大 String 主要危险在**带宽与读取序列化**，大集合连删除释放都危险。
3. **`--bigkeys` 显示最大 key 只有几百个元素，能说明没有大 key 吗？** 不能。`--bigkeys` 每种类型只汇总最大的一个，其余超标 key 不逐一列出；且按元素个数排序不等于字节大小（50 个元素每个 100KB 的 List 就是 5MB）。精确排查要结合 `--memkeys`、`MEMORY USAGE` 或离线 RDB 分析。
4. **大 Hash 拆成多个桶后，全局聚合统计怎么办？** 拆分代价就是失去单 key 全局原子操作和简单聚合。方案包括：冗余维护一个计数器 key（写时 `INCRBY`）；查询侧并发 `HGET` 各桶汇总（适合小批量）；或用离线/异步统计。不要为了聚合方便又合回一个超大 Hash。
5. **开了 `lazyfree-lazy-expire yes`，过期大 key 就一定安全吗？** 能防主线程释放卡顿，但不解决集中过期洪峰。若海量超大 key 同一秒过期，后台释放和大量 `DEL` 复制传播仍会冲击系统。业务应给 TTL 加随机抖动（如 `3600 + random(0, 600)` 秒）错峰过期。
