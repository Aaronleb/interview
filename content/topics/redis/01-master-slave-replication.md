---
title: "Redis 主从复制的实现原理是什么？"
order: 1
difficulty: "中等"
frequency: "高频"
summary: "梳理 Redis 主从复制的全量同步、增量传播、部分重同步与积压缓冲区机制，掌握复制延迟和数据一致性问题。"
---

## 核心结论

Redis 主从复制由三个阶段配合完成：**全量同步建立初始数据集、复制缓冲区承接同步期间的新写命令、命令流持续增量传播**；从节点断线重连后，若复制偏移量仍落在主节点的复制积压缓冲区（replication backlog）范围内，就执行**部分重同步（PSYNC）**，否则退回全量同步。Redis 复制默认是**异步**的：主节点执行完写命令并向客户端回复成功后，再把命令传播给从节点，因此主节点故障切换时可能丢失尚未同步的数据。生产上应围绕复制偏移量、backlog 大小、网络带宽和从节点读取一致性来评估可靠性，而不是把“有主从”直接等同于“零数据丢失”。

## 底层原理 / 机制

### 1. 全量同步：RDB 快照加复制缓冲区

首次建立连接、从节点无可用偏移量，或主节点判断无法部分重同步时，会触发完整重同步（full resynchronization）：

1. 从节点向主节点发送 `PSYNC`（首次通常为 `PSYNC ? -1`），主节点返回 `+FULLRESYNC <replid> <offset>`。
2. 主节点 fork 子进程执行 `BGSAVE` 生成 RDB，同时把快照生成期间收到的写命令累积到该从节点的**输出缓冲区（replica output buffer）**。
3. 主节点把 RDB 发送给从节点。从节点清空旧数据集并加载 RDB，加载完成后继续接收并执行缓冲区里的增量命令，随后进入稳定命令流阶段。

若开启无盘复制（`repl-diskless-sync yes`），子进程直接通过 socket 输出 RDB，省去主节点本地落盘。`repl-diskless-sync-delay` 可短暂等待多个并发新从节点共享同一次 RDB 传输，减少重复 fork，但 RDB 生成和网络成本仍在。

### 2. 复制积压缓冲区与复制偏移量

主节点维护全局复制偏移量 `master_repl_offset`，每传播一段字节数的命令就累加对应长度；从节点也记录自己已处理的 `slave_repl_offset`（`INFO replication` 中可见）。两者差值就是复制延迟的字节量。

`repl-backlog` 是一个环形缓冲区，默认大小通常由 `repl-backlog-size` 控制（经典默认 1MB，动态调大可显著降低抖动后全量同步概率）。所有已传播写命令的字节流都会按偏移量写入 backlog。它不属于某个单独从节点，而是主节点全局共享：只要 backlog 尚未覆盖掉从节点断线期间错过的字节范围，重连就能走增量补齐。

### 3. 部分重同步与复制 ID 变化

Redis 2.8 起用 `PSYNC` 取代旧的 `SYNC` 断点续传。断线重连时，从节点携带上次保存的 `runid/replid` 与 `offset` 请求 `PSYNC <replid> <offset+1>`。主节点校验：

- 请求的 `replid` 与当前（或可接续的历史）`replid` 匹配；
- 请求的 offset 所对应的命令仍完整保留在 backlog 中。

满足条件则回复 `+CONTINUE`，随后只补发缺失命令。若主节点重启且没有持久化复制 ID 状态、执行过 `REPLICAOF` 变更主节点，或从旧备份恢复导致时间线改变，复制 ID 会发生变化（`INFO replication` 中的 `master_replid`、`master_replid2` 用于标识当前与次要的复制历史），旧偏移量无法直接复用。从节点重启后若开启 AOF/RDB 持久化，Redis 也能在合适条件下保留复制信息用于续传，但并非任意场景都能避免全量同步。

### 4. 传播机制与异步一致性边界

主节点把写命令传播给从节点和 AOF。为避免不同节点时钟漂移，相对过期命令会被重写传播，例如 `EXPIRE` 会转成绝对时间 `PEXPIREAT`。从节点默认 `replica-read-only yes`，拒绝普通写，本地运维写入不会回流主节点，反而可能造成分歧。级联复制（从再挂从）能分担主节点分发压力，但延迟链路更长。

`min-replicas-to-write` 与 `min-replicas-max-lag` 要求至少 N 个从节点在指定 ACK 延迟内在线才允许主节点写入，可降低丢数据概率，代价是从节点抖动时主节点拒写，且仍不等于同步事务提交。

## 关键对比或命令示例

| 场景 | 方式 | 关键动作 | 风险与开销 |
| --- | --- | --- | --- |
| 新从节点接入 | `FULLRESYNC` | RDB + 追赶输出缓冲 | fork/COW 与带宽峰值，从节点加载期阻塞 |
| 断线不久且 backlog 足够 | `+CONTINUE` | 按 offset 补发 backlog | 开销小；断线太久退化为全量 |
| 复制历史变化 | 全量同步 | 新 replid 或 offset 失效 | 多从节点并发重连可能形成重同步风暴 |

```bash
# 查看主节点 replid、offset、各从节点 offset/lag（lag 为距上次 ACK 的秒数）
redis-cli INFO replication
redis-cli ROLE
redis-cli CONFIG GET replica-read-only

# 调大 backlog 降低短暂抖动后的全量同步概率，并设置副本滞后写入保护
redis-cli CONFIG SET repl-backlog-size 256mb
redis-cli CONFIG SET min-replicas-to-write 1
redis-cli CONFIG SET min-replicas-max-lag 10
```

判断是否追平可对比主节点 `master_repl_offset` 与从节点 `slave_repl_offset`，并结合从节点条目中的 `lag`，不能只看“连接数为 1”。

## 面试高频追问与避坑点

1. **全量同步期间的新写命令为什么不会丢？** fork 出的子进程只写快照时刻的数据视图；主进程继续接写，新命令同时进入 backlog 和该从节点的输出缓冲。RDB 发完后主节点按序补发缓冲命令。风险是慢从节点让输出缓冲膨胀，触发 `client-output-buffer-limit replica` 硬限制后被断开，反而可能反复全量同步。
2. **全量同步会影响在线请求吗？** 会。主节点 fork 需复制页表，大内存实例会有短暂停顿，随后写操作触发 COW 页复制放大内存占用；从节点加载 RDB 通常阻塞命令处理。应错峰接入从节点、利用无盘复制共享窗口并关注 `latest_fork_usec`。
3. **从节点的过期键由谁删除？** 过期删除以主节点为主导：主节点删除过期键后传播 `DEL` 给从节点，从节点据此删除，避免各节点因时钟和处理时点不同产生分歧。读请求在从节点本地遇到过期数据时也按只读过期逻辑处理，最终通过主节点删除传播对齐。
4. **主从复制能保证零丢失吗？** 默认异步复制不能：主节点回复成功后、命令到从节点前宕机且副本升主，那部分写会丢。`WAIT` 可等待指定数量从节点确认接收（受超时限制，不等于跨事务强一致），配合 `min-replicas-*` 能缩小窗口，但业务仍需按“可能丢最近异步写入”设计幂等补偿。
5. **多个从节点同时全量同步为何会拖垮主节点？** 多路 fork、COW 和 RDB 传输叠加会耗尽内存带宽与网络。可开启无盘复制并用 `repl-diskless-sync-delay` 合并并发请求，采用级联树分担分发，调大 backlog 避免抖动升级为全量，并限制慢从节点输出缓冲。
