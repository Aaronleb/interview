---
title: "MySQL 事务的二阶段提交是什么？"
order: 74
difficulty: "中等"
frequency: "高频"
summary: "深入剖析 redo log 与 binlog 的两阶段提交过程、崩溃恢复逻辑及组提交机制。"
---

## 核心结论

MySQL 事务的**二阶段提交（Two-Phase Commit，2PC）**是 InnoDB 存储引擎（内部 XA 事务）与 Server 层 **binlog** 之间用来保证**崩溃恢复后数据一致性**的协同机制。它把一次事务提交的持久化过程拆成 **Prepare（准备）** 和 **Commit（提交）** 两个阶段：

1. **Prepare 阶段**：InnoDB 把 redo log 写成 **prepare 状态**并刷盘（持久化），表示事务在引擎层已经“万事俱备，随时可以提交”，但此时 redo log 尚未标记 commit。
2. **写入 binlog**：Server 层把事务产生的 binlog 写入并刷盘（受 `sync_binlog` 控制）。
3. **Commit 阶段**：InnoDB 把 redo log 写成 **commit 状态**（同时记录 binlog 的 XID 或文件位置信息），完成提交。

之所以需要 2PC，是因为 **redo log 和 binlog 是两套独立的日志、由不同层级维护**：redo log 保证 InnoDB 引擎层的 crash-safe（掉电不丢已提交事务），binlog 保证主从复制和基于时间点的恢复（PITR）。如果没有 2PC，宕机时可能出现“redo log 提交了但 binlog 没写”，导致主库有数据、从库少数据；或者反过来“binlog 写了但 redo 没提交”，导致从库比主库多数据。

## 底层原理 / 机制

### 1. 为什么 redo log 和 binlog 需要协调？

- **redo log**：InnoDB 引擎层私有的物理日志（记录数据页修改），用于崩溃恢复，循环写固定大小文件组（`ib_logfile*`），写满且脏页刷盘后复用。
- **binlog**：MySQL Server 层的逻辑日志（ROW 格式下记录行变更前后镜像），用于复制（主从同步）与归档恢复，追加写、文件递增不复用，Server 层并不知道某个事务对应的 redo log 刷没刷盘。

设想不用 2PC，事务提交时先写 binlog 再写 redo log（或先 redo 再 binlog）：
- 若**先写 binlog 刷盘后，redo log 还没写完就宕机**：重启后 InnoDB 发现 redo log 未提交（或无 prepare 记录），回滚该事务；但从库通过 `relay log` 拉到了这条 binlog 并执行了，结果**主库回滚没这条数据、从库却执行成功**，主从不一致。
- 若**先写 redo log commit 后，binlog 还没落盘就宕机**：重启后 InnoDB 通过 redo log 把事务恢复提交；但 binlog 里根本没有这条记录，从库同步不到，同样主从数据不一致。

### 2. 2PC 崩溃恢复的判断规则（核心面试考点）

MySQL 重启进入崩溃恢复阶段时，InnoDB 扫描 redo log 找出所有处于 **prepare 状态**的事务，然后去 **binlog 中查找对应的事务 XID**（`Xid` event）：

- **binlog 中存在该 XID（已完整写入并持久化）**：说明这个事务在崩溃前已经走完了第 2 步，只是第 3 步 redo log commit 标记没来得及落盘。**引擎层直接提交（commit）该事务**，补齐引擎提交状态。这样 redo 和 binlog 都有，主库数据在，从库也能同步到，最终一致。
- **binlog 中不存在该 XID**：说明崩溃发生在 binlog 持久化之前（即第 1 步和第 2 步之间）。**引擎层回滚（rollback）该事务**（利用 undo log 回滚未提交修改），binlog 里也没有它，主从都没有这笔数据，同样一致。

一句话记忆：**“prepare 看 binlog，有则提交、无则回滚”**。

### 3. 关键配置与刷盘时机

2PC 真正防丢数据的前提是日志确实刷到了磁盘，而不是只停留在操作系统的 Page Cache。由两个参数控制：

- `innodb_flush_log_at_trx_commit`（默认 1）：
  - `1`：每次事务提交都把 redo log 从 log buffer 刷盘（fsync），最安全。
  - `0`：每秒刷一次盘，宕机可能丢最多约 1 秒数据。
  - `2`：每次提交只写到 OS Page Cache，每秒 fsync 一次，OS 宕机才可能丢数据（MySQL 进程崩溃不丢）。
- `sync_binlog`（默认 1）：
  - `1`：每次 binlog 提交都 fsync 到磁盘。
  - `0`：交给 OS 决定何时刷盘（性能高，但断电可能丢已提交的 binlog）。
  - `N`：每 N 次提交刷一次盘。

线上常说的“双 1 配置”就是 `innodb_flush_log_at_trx_commit = 1` 且 `sync_binlog = 1`，在这套配置下 2PC 才能保证断电级不丢已提交事务。

### 4. 内部 XA 与外部 XA 的区别

- **内部 XA（2PC）**：同一个 MySQL 实例内，协调 InnoDB 引擎与 binlog（以及其他可能的引擎）的事务提交，这是日常 InnoDB 事务默认开启的机制（参数 `innodb_support_xa` 在 MySQL 5.7 及以前可配置，5.7 默认开启，**MySQL 8.0 中该参数已废弃/移除**，内部 XA 永远启用，不需要也不应该关闭）。
- **外部 XA（分布式事务）**：多个不同资源管理器（如多个数据库实例）参与同一全局事务，通过应用或中间件（如 Seata 的 XA 模式）充当**协调者（Transaction Manager）**发起到各参与者（Resource Manager）的 `XA PREPARE` 和 `XA COMMIT`/`XA ROLLBACK`。面试时要分清“redo+binlog 的内部 2PC”和“跨库分布式事务 XA”虽然名字一样叫 2PC，但作用层级和参与方完全不同。

## 关键对比或 SQL 示例

| 崩溃发生的时间点 | redo log 状态 | binlog 是否已刷盘 | 重启恢复行为 | 主从数据是否一致 |
| --- | --- | --- | --- | --- |
| 事务执行中，未进入 prepare | 未提交日志（或未持久化） | 否 | 无 prepare 记录，直接回滚/忽略 | 一致（主从无数据） |
| prepare 刷盘后，写 binlog 前 | prepare | 否 | 扫描 binlog 找不到 XID，回滚事务 | 一致（主从无数据） |
| binlog 刷盘后，redo commit 前 | prepare | 是 | 在 binlog 找到 XID，提交事务 | 一致（主从均有数据） |
| redo commit 后（事务已返回成功） | commit | 是 | 正常完成，无需特殊回滚 | 一致（双 1 配置下） |

```sql
-- 查看双 1 相关参数
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';

-- 查看组提交与 binlog 相关状态（MySQL 8.0 也可通过 performance_schema 观察提交等待）
SHOW VARIABLES LIKE 'binlog_group_commit_sync_delay';
SHOW VARIABLES LIKE 'binlog_group_commit_sync_no_delay_count';

-- 外部 XA（分布式事务）语法示例（注意：不要与内部 XA 混淆）
XA START 'xid-001';
UPDATE account SET balance = balance - 100 WHERE user_id = 1;
XA END 'xid-001';
XA PREPARE 'xid-001';
-- 若协调者确认所有参与者 prepare 成功，再执行：
XA COMMIT 'xid-001';
-- 若某参与者 prepare 失败，则执行 XA ROLLBACK 'xid-001'
```

## 面试高频追问与避坑点

1. **有了 redo log 的 prepare 和 binlog 保证一致，为什么提交事务还要两次 fsync 拖慢性能？MySQL 怎么优化的？** 答**组提交（Group Commit）**。在 binlog 提交阶段，MySQL 把多个并发事务的提交过程分成三个队列阶段：**Flush Stage（写 binlog 到文件缓存并落盘）→ Sync Stage（fsync binlog 文件）→ Commit Stage（按序提交 InnoDB 引擎，刷 redo log）**。由队首事务（leader）代替一批事务（follower）统一做一次 fsync，把“N 个事务 N 次磁盘刷盘”压缩成 1 次 fsync，极大提升高并发写入 TPS。可通过 `binlog_group_commit_sync_delay`（微秒）短暂等待攒更多事务进组。
2. **二阶段提交会不会导致主从延迟？** 会有一定影响：prepare 和 commit 阶段需要刷盘，且在 commit 阶段 InnoDB 提交顺序与 binlog 写入顺序一致，这有助于从库并行回放（`binlog_order_commits` 默认 ON）。但从库延迟更多是网络、从库单线程回放（旧版本）或从库写入压力大导致，5.7 引入的基于组提交的并行复制（LOGICAL_CLOCK）大幅缓解了从库回放瓶颈。
3. **把 `sync_binlog = 0` 且 `innodb_flush_log_at_trx_commit = 2` 性能会提升多少？安全吗？** 减少每次提交 fsync 等待，单机压测 TPS 会明显提升；但一旦机器断电或 OS 内核崩溃，已提交事务仍可能丢失，主从也可能不一致（因为崩溃恢复判据依赖持久化刷盘）。只有对数据丢失零容忍度较低、可重建的日志类业务才可酌情调整，金融支付类绝对不建议。
4. **prepare 阶段写 redo log 的 XID 是什么？** XID（Transaction Identifier）是标识事务的全局/内部唯一 ID，在 redo log 的 prepare 记录和 binlog 的 `Xid` event 中都会写入，崩溃恢复正是靠比对 XID 来判断事务是否已提交到 binlog。
5. **2PC 的第二阶段 commit 如果 redo commit 失败了怎么办？** 只要 prepare 已持久化且 binlog 已持久化，事务就是安全的，MySQL 崩溃恢复或内部重试会将其正确提交，客户端收到报错时如果无法确定事务最终状态，应通过幂等查询确认，而不是盲目重插数据。
