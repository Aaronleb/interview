---
title: "Redis 性能瓶颈时如何处理？"
order: 35
difficulty: "中等"
frequency: "高频"
summary: "建立 Redis 性能瓶颈的系统化排查框架：CPU、内存、网络、持久化与慢命令定位，以及大 key、热 key 与水平扩展手段。"
---

## 核心结论

处理 Redis 性能瓶颈的原则是**先用指标定位瓶颈类型，再针对性治理，最后才扩容**，而不是盲目加机器。常见瓶颈分五类：**慢命令/大 key 阻塞单主线程、内存触及 maxmemory 引发淘汰抖动或 OOM、网络带宽或连接数打满、持久化 fork/COW/AOF fsync 抖动、主从复制与慢消费者连锁阻塞**。标准路径：用 `INFO`、`SLOWLOG`、`LATENCY` 和 `--intrinsic-latency` 区分是服务端执行慢还是网络/内核慢；治理大 key（拆分、`UNLINK` 异步删）和热 key（本地缓存、读写分离、key 拆分）；再按需开启惰性删除、优化持久化与 Cluster 水平分片。面试要体现“指标证据 → 根因 → 手段及副作用”的完整闭环。

## 底层原理 / 机制

### 1. 可观测性与瓶颈定位

- **`INFO` 核心指标**：`commandstats` 看 `calls` 和 `usec_per_call` 找高耗时/高频命令；`clients` 看 `connected_clients`、`blocked_clients`，配合 `CLIENT LIST` 看单连接 `omem`（输出缓冲字节）；`stats` 看 `evicted_keys`（非零说明内存顶满在淘汰）、`rejected_connections`（连接数超 `maxclients`）；`memory` 看 `mem_fragmentation_ratio`（>1.5 碎片重，<1 可能用了 swap）。
- **慢查询日志**：`slowlog-log-slower-than` 默认 10000 微秒（10ms），`slowlog-max-len` 默认仅 128 条（高并发下易被冲掉）。`SLOWLOG GET 20` 看慢命令参数。注意**慢日志只统计命令执行阶段，不含排队和网络读写时间**。
- **延迟监控与固有延迟**：`redis-cli --latency` 测服务端延迟，`--intrinsic-latency 10` 测宿主机内核/虚拟化固有延迟（若本身就有几毫秒说明宿主机存在噪声邻居或 CPU steal）。`latency-monitor-threshold` 默认 0 关闭，设为如 100（毫秒）后可用 `LATENCY DOCTOR` 看 fork、rdb、aof 等事件耗时。
- **大 key / 热 key 扫描**：`redis-cli --bigkeys` 用 SCAN 非阻塞找大 key；`--hotkeys` 仅在 `maxmemory-policy` 为 LFU 策略时可用（依赖 `OBJECT FREQ`）。建议低峰或从库执行。

### 2. CPU 与主线程阻塞型瓶颈

Redis 核心命令执行在单主线程串行完成（Redis 6 `io-threads` 默认关闭，开启也只分担网络读写和协议解析，**命令执行仍在主线程**），因此任何 O(N) 大操作都会拖慢全局：

- **大 key 与慢命令**：`KEYS *`、`HGETALL`、`SMEMBERS`、`LRANGE 0 -1`、大集合 `SUNION/SINTER`、大键 `DEL`、长时间循环的 Lua 脚本都会卡主线程。Lua 默认 `lua-time-limit` 为 5000ms，超时后**不会自动杀死脚本**，只是允许其他只读命令执行（`SCRIPT KILL` 只能在脚本未执行写操作时终止）。
- **治理手段**：用 `SCAN`（游标遍历需去重）替代 `KEYS`；大 Hash/Set 改用 `HSCAN/SSCAN/ZSCAN` 分批读取；大集合拆分为多个小 key；删除统一用 `UNLINK`（逻辑上立即删 key，内存交 bio 线程异步释放），并开启 `lazyfree-lazy-user-del yes`（让 DEL 也惰性化）、`lazyfree-lazy-server-del yes`、`lazyfree-lazy-expire yes`。注意 UNLINK 在主线程仍需摘除字典项，极高频调用同样有成本。
- **单核打满**：整机 CPU 利用率可能因多核平均显得不高，但 Redis 主线程跑满的是**单个核**，`top` 要按核查看；确认单核瓶颈后垂直扩容无效，必须靠减少命令复杂度、合并请求或 Cluster 分片。

### 3. 内存、持久化与网络瓶颈

- **内存打满与碎片**：`maxmemory` 达到上限后，`noeviction` 策略直接拒绝写入报 OOM；LRU/LFU 策略高淘汰时 `evicted_keys` 飙升、命中率下降。碎片严重可开启 `activedefrag yes`（Redis 4+，依赖 jemalloc，需关注整理消耗的 CPU）。系统层面建议禁用透明大页 **THP**（否则 fork 页表变大、COW 按 2MB 大页复制放大开销）、设 `vm.overcommit_memory=1` 防 fork 失败、关闭或压低 swap（内存换入 swap 会造成秒级卡顿）。
- **持久化抖动**：`INFO persistence` 看 `latest_fork_usec` 评估 fork 停顿；`appendfsync everysec` 在磁盘 I/O 繁忙（如打满云盘 IOPS 限额）时，主线程等 fsync 最多可卡约 2 秒；AOF rewrite 期间写入缓冲膨胀也会占内存。手段：错峰 BGSAVE/rewrite、把数据盘与系统盘分离、排查磁盘吞吐瓶颈。
- **网络带宽打满**：大 Value 下行挤占出方向带宽，看 `INFO stats` 的 `instantaneous_output_kbps`。手段：裁剪返回字段、压缩 Value、读写分离用从库分担读流量。Pipeline 能减少 RTT，但每批建议控制在 100～1000 条，避免回复堆积撑爆 `client-output-buffer-limit normal`。

### 4. 热 key 与水平扩展

热点 key 只落在一个哈希槽和一台主节点上，**Cluster 加分片对它无效**。治理组合：读多写少用本地缓存（Caffeine 短 TTL）+ 从库分流；读热点可把 key 拆成 N 个随机后缀副本（读随机路由、写扇出并处理一致性）；写热点靠业务预聚合削峰，或按业务维度拆 key 后用 **Redis Cluster** 分摊写 QPS 与容量。

## 关键对比或命令示例

| 瓶颈现象 | 关键证据指标 | 首选定位命令 | 核心处理方向 |
| --- | --- | --- | --- |
| 主线程 CPU 100% | 单核 CPU 满、`usec_per_call` 高 | `SLOWLOG GET`、`INFO commandstats` | 消灭大 key/KEYS/O(N) 全量命令 |
| 延迟突刺但慢日志少 | `latest_fork_usec` 大、LATENCY 报 fork/aof | `INFO persistence`、`--latency` | 关 THP、错峰 bgsave、查磁盘 IO/swap |
| 写 OOM 或淘汰激增 | `evicted_keys` 增长、内存达上限 | `INFO memory` | 调淘汰策略、清无效数据、扩容/压缩 |
| 网络带宽见顶 | `instantaneous_output_kbps` 逼近上限 | `redis-cli --stat`、网卡监控 | 裁剪返回、压缩、从库分流、本地缓存 |
| 集群单节点热 | 仅一个分片 CPU/带宽高 | `redis-cli --cluster info` | 热 key 拆多副本、本地缓存、Cluster 扩槽 |

```bash
redis-cli INFO cpu
redis-cli INFO commandstats
redis-cli SLOWLOG GET 20
redis-cli CONFIG SET slowlog-log-slower-than 5000   # 临时调到 5ms（微秒）
redis-cli CONFIG SET latency-monitor-threshold 100
redis-cli LATENCY DOCTOR
redis-cli CONFIG SET lazyfree-lazy-user-del yes
redis-cli --bigkeys -i 0.1   # -i 扫描间隔休眠，降低对线上影响
```

## 面试高频追问与避坑点

1. **慢查询日志为空，但业务仍反馈 Redis 慢，可能是什么原因？** 慢日志不含排队与网络传输时间。应排查：网络 RTT 与带宽、客户端连接池打满排队、大 Value 发送阻塞、主线程被非慢命令窗口内的 fork/RDB 加载/过期循环短暂卡住，以及宿主机 CPU steal 或软中断过高（配合 `--latency` 和 `--intrinsic-latency` 对照）。
2. **开了 `io-threads` 多线程后，大 `HGETALL` 就不卡主线程了吗？** 不会。Redis 6 I/O 线程主要并行处理 socket 读写和协议解析，命令逻辑遍历 Hash 并组装结果仍在主线程执行，解决不了 O(N) 计算阻塞。
3. **慢日志阈值设为 0 有什么风险？** 0 表示记录所有命令到 128 条的内存环形队列，高 QPS 下频繁维护队列会增加主线程开销并迅速覆盖有价值的慢记录，只适合短时压测排障，用完恢复默认 10000。
4. **热 key 在 Cluster 加节点为什么没用？** 同一个 key 按 CRC16 哈希槽映射固定落在唯一分片主节点上，加分片不会迁移单 key 的压力，必须做 key 拆分、本地缓存或从库读分流。
5. **内存碎片率大于 1.5 一定要重启 Redis 吗？** 不一定。可优先开启 `activedefrag yes` 在线碎片整理（jemalloc 环境）观察碎片率回落；若长期居高不下且伴随内存不足，可在低峰借助主从切换把主角色切到碎片较少的副本，再择机重启碎片严重的实例。
