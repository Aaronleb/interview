---
title: "Redis 复制延迟的常见原因有哪些？"
order: 42
difficulty: "中等"
frequency: "高频"
summary: "从主节点阻塞、网络带宽、从节点执行与持久化、backlog 与输出缓冲四个维度剖析复制延迟成因与治理方法。"
---

## 核心结论

Redis 复制延迟的本质是：**主节点传播写命令字节流的速度与从节点接收、执行的速度不匹配，或链路中断后发生了全量重同步**。常见原因归为五类：① 主节点主线程被慢命令、fork 或高 CPU 占用卡住，命令流与保活 PING 发不出去；② 网络带宽打满、跨机房高 RTT/丢包重传，或大 Value 写产生超大复制字节流；③ 从节点自身处理慢（副本上跑大查询、AOF fsync 磁盘抖动、加载 RDB、同步删除大 key）；④ `repl-backlog` 过小或主节点上从副本输出缓冲超限，触发“延迟 → 断连 → 全量同步 → 更延迟”恶性循环；⑤ 级联层级过深逐跳累加延迟。排查时不能只看 `lag` 秒数，要结合 `offset` 字节差、`master_last_io_seconds_ago` 与磁盘/CPU 指标交叉验证。

## 底层原理 / 机制

### 1. 先分清度量指标

- **offset 字节差**：`master_repl_offset`（主库已传播）减 `slave_repl_offset`（副本已处理）反映尚未追平的**命令流字节积压量**。
- **`lag`（主库视角，秒）**：`slaveN` 行中的 `lag` 表示**距上次收到该副本 ACK 的秒数**。副本默认每秒发一次 `REPLCONF ACK`，正常为 0～1；持续 ≥3 秒说明副本好几秒没回 ACK，但不直接等于业务落后几条写。
- **`master_last_io_seconds_ago`（副本视角，秒）**：距上次收到主库任何字节（含主库默认每 `repl-ping-replica-period 10` 秒一次的保活 PING）的秒数。正常 ≤10～12 秒，持续 >12 秒说明主库连 PING 都发不出（主线程阻塞）或链路卡住。

### 2. 主节点侧成因：主线程卡住或流量太大

- **主线程被慢命令阻塞**：`KEYS *`、大 `HGETALL`/`LRANGE 0 -1`、大键同步 `DEL`、长循环 Lua 执行时主循环停转，复制流和周期 PING 停发，`master_last_io_seconds_ago` 飙升。
- **fork 停顿与 COW/THP**：fork 复制页表导致停顿（看 `INFO persistence` 的 `latest_fork_usec`）。开启透明大页 **THP** 后 fork 按 2MB 大页管理，每次写入按大页复制放大 COW 内存与 CPU 开销。
- **大 Value 字节流膨胀**：传播的是完整写命令，`SET` 50MB 字符串就要给每个副本推 50MB 流，瞬间吃满带宽。

### 3. 网络与链路成因

- **带宽打满与流量争抢**：主从网卡或跨可用区专线被增量写流与全量 RDB 传输挤满。RDB 与增量流走同一链路，10GB RDB 在 100Mbps 专线上要传十几分钟，期间增量命令只能在主库输出缓冲里积压。
- **高 RTT 与 TCP 队头阻塞**：跨地域高 RTT、丢包重传降低 TCP 单流吞吐。Redis 复制是**单条 TCP 长连接串行字节流**，一个报文丢失会队头阻塞——后续字节即使已到本机也要等丢失段重传成功才按序交付 Redis 解析。

### 4. 从节点侧成因：收得到但执行/落盘慢

从节点读取复制 socket 和执行命令也在主线程内完成，以下因素会拖慢应用：

- **副本上执行慢读查询**：主线程既要服务客户端读请求又要读复制 socket 应用写命令。若在从库上跑大 `HGETALL` 或复杂 `SORT` 阻塞了几秒，复制流消费就被推迟，主库上该副本的输出缓冲持续上涨。
- **从库 AOF fsync 抖动**：从库开 `appendonly yes` 且 `appendfsync everysec` 时，若磁盘 IOPS 饱和或混部抢盘，主线程等 fsync 最多卡约 2 秒。
- **RDB 加载与副本 BGSAVE**：全量同步从库加载 RDB 时 `loading:1`，加载并追平缓冲前无法同步完成；从库自身 BGSAVE 也有 fork/COW 开销。
- **同步释放大对象**：未开 `lazyfree-lazy-user-del` 时，从库执行主库传播的大 key `DEL` 会在主线程同步释放大量元素造成卡顿。

### 5. Backlog、输出缓冲与级联放大（恶性循环）

- **backlog 太小导致反复全量同步**：`repl-backlog-size` 经典默认仅 **1MB**。若主库写入传播速率为 10MB/s，1MB 只能覆盖 **0.1 秒**的写流量！从库只要网络卡顿超过 0.1 秒导致断线重连，错过的字节已不在 backlog 中，`PSYNC` 部分重同步失败退回 `FULLRESYNC`，RDB 传输又挤占带宽、拉长延迟，形成“重同步风暴”。
- **主库副本输出缓冲超限杀连接**：从库消费慢导致主库为该副本维护的输出缓冲堆积，超过 `client-output-buffer-limit replica`（经典默认硬限制 `256mb`、软限制 `64mb` 持续 `60s`）时主库**主动断开该从连接**，下次重连又大概率全量同步，延迟进一步恶化。
- **级联链路深度**：多级链式（A→B→C）每多一跳都多一层读取、执行与转发周期，上级延迟还会原样传给下级并叠加，末端副本延迟明显高于直连主库的一级副本。

## 关键对比或命令示例

| 成因类别 | 典型定位信号 | 治理手段 |
| --- | --- | --- |
| 主节点主线程阻塞 | `SLOWLOG` 有大命令、`master_last_io_seconds_ago` > 12s | 消除大 key/KEYS，拆小 Lua，UNLINK |
| fork/COW/THP 抖动 | `latest_fork_usec` 高、COW 内存尖刺 | 关闭 THP，大实例错峰持久化 |
| 网络带宽/跨区 RTT | 网卡流量满、跨机房复制流积压 | 扩带宽，控制全量并发，拆大 Value 写 |
| 从库执行/AOF/磁盘慢 | 从库追 offset 慢、从库 fsync 慢 | 治理从库慢读，优化磁盘，合理关非必要 RDB save |
| backlog 小/输出缓冲超限 | 日志频繁 `FULLRESYNC`、`Output buffer limit` | 调大 backlog 与 replica 缓冲，治理从库慢消费 |

```bash
# 主库与从库分别执行，对比 master_repl_offset 与 slave_repl_offset
redis-cli -h master INFO replication
redis-cli -h replica INFO replication

# 查看主库 fork 耗时、慢命令与从库输出缓冲限制
redis-cli -h master INFO persistence
redis-cli -h master SLOWLOG GET 10
redis-cli -h master CONFIG GET client-output-buffer-limit

# 按峰值写入带宽 × 预期恢复时间调大 backlog（持久化需同步配置文件）
redis-cli -h master CONFIG SET repl-backlog-size 512mb
redis-cli -h master CONFIG SET client-output-buffer-limit "replica 512mb 128mb 60"

# 开启无盘复制减少全量同步落盘 IO（仅对新发起的全量同步生效）
redis-cli -h master CONFIG SET repl-diskless-sync yes
```

## 面试高频追问与避坑点

1. **主库 `INFO replication` 显示 `lag=0`，能保证从库数据完全不延迟吗？** 不能。`lag` 只反映距上次收到 ACK 的秒数（ACK 每秒一次通常就是 0）。主库若瞬间写入几百 MB 数据，两侧 `offset` 字节差可能拉大很多而 `lag` 仍为 0，要结合字节差和变化趋势看。
2. **为什么主库传播给从库的 `EXPIRE` 会变成 `PEXPIREAT`？** 为保证副本稍后执行时得到与主库相同的绝对过期时刻，主库传播前会把相对过期命令重写为绝对时间 `PEXPIREAT`；类似地非确定性的 `SPOP` 会被传播为已确定元素的 `SREM`。这解释了复制流字节量与原始客户端命令不完全相等的原因。
3. **从库设置了 `replica-read-only yes`，就不会因客户端请求拖慢同步了吗？** 还会。该参数只禁写不禁读，从库若执行大 `HGETALL`、`LRANGE` 等慢读命令，主线程依然被占用，复制 socket 的消费照样被推迟。
4. **把 `repl-backlog-size` 无限调大会怎样？** backlog 是主库长期持有的常驻内存环形缓冲区（一旦分配不会空闲即释放），设几十 GB 会白白吃掉物理内存和 `maxmemory` 预算甚至引发 swap。合理估算为 `断线恢复时长(秒) × 峰值写入速率(MB/s) × 1.5～2 倍冗余`。
5. **`WAIT` 命令能彻底解决从库读写延迟吗？** 只能缓解单个同步写后的可见性。`WAIT N timeout` 阻塞当前写客户端直到至少 N 个副本确认收到写流（超时返回实际确认数，不回滚主库写入），它只对紧跟它前面的那次写生效，业务读从库仍需在确认数不足时回源主库读。
