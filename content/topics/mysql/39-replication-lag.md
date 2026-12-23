---
title: "如何处理 MySQL 的主从同步延迟？"
order: 39
difficulty: "中等"
frequency: "高频"
summary: "剖析主从延迟的根源，从并行回放参数、事务拆分、硬件配置到业务一致性策略全面治理。"
---

## 核心结论

主从同步延迟（Replication Lag）是指**主库已经提交的事务变更，从库尚未完成回放导致的数据落后状态**。处理延迟必须遵循“**先定位瓶颈在传输链路还是回放执行，再针对性缩短回放耗时，最后用业务层策略兜住一致性窗口**”的思路。延迟的本质公式可以简化为：`延迟时间 ≈ 主库事务产生速率与从库回放速率之差 × 积压时长`。最常见根因包括：从库单线程/并行度不足回放太慢、主库存在超大事务或长 DDL 造成复制阻塞、从库硬件配置差或同时承担了大量重查询抢资源、无主键表导致回放全表扫描。治理手段涵盖**开启并调优基于 WRITESET 的多线程并行复制**、**拆分大事务**、**隔离从库重查询负载**以及**关键读回主库 / GTID 等待**。

## 底层原理 / 机制

### 1. 延迟是怎么度量的？

- **`Seconds_Behind_Source`**（旧名 `Seconds_Behind_Master`）：`SHOW REPLICA STATUS` 中的经典指标，计算方式是从库 SQL 线程当前正在执行的事件时间戳与从库服务器当前系统时间之差。它**有两大缺陷**：① 它反映的是“正在执行的这个事件”在主库的执行时刻，若从库 SQL 线程空闲但 I/O 线程因网络延迟还没拉下日志，该值可能显示为 0，造成“假无延迟”；② 当复制中断（SQL 线程停止）时，该值会变为 `NULL` 而不是不断增大。此外主从服务器时钟不一致也会让它失真。
- **更准确的度量方式**：监控 `SHOW REPLICA STATUS` 中的位点差距（旧版对比 `Master_Log_File/Read_Master_Log_Pos` 与 `Relay_Master_Log_File/Exec_Master_Log_Pos`），或使用外部心跳表（如 `pt-heartbeat`，主库每秒写入当前时间戳，从库读取该表计算与本地时间差），以及直接检查 GTID 集合差值（`Retrieved_Gtid_Set` 与 `Executed_Gtid_Set` 的差距）。

### 2. 根因一：从库回放串行瓶颈（最常见）

传统复制中，从库 SQL 线程是**单线程按 relay log 顺序回放**的。主库上 16 个业务线程并行写入提交的事务，到了从库被压缩成一根线程串行执行，天然跑不过主库（尤其在主库写入 QPS 高、行锁竞争在主库内能并发消化但 relay log 串行重放时）。

- **并行复制演进**：
  - 5.6：基于 Schema 的并行复制（按库分发，跨库并发才有效，单库无效）。
  - 5.7：引入 `slave_parallel_type = LOGICAL_CLOCK`（基于主库 binlog group commit 的同一提交组时间戳，同一组提交的事务无锁冲突可并行回放），参数 `slave_parallel_workers` 控制 worker 数。
  - 8.0（5.7.22 已引入参数）：引入 **Writeset（写集）** 并行复制，参数 `binlog_transaction_dependency_tracking = WRITESET`（或 `WRITESET_SESSION`）。主库根据每行记录的主键/唯一键哈希生成写集，**只要两个事务修改的行不重叠，即使不在同一个 binlog group commit 组里，从库也能并行回放**。这对低峰期分散小事务写入（TPS 分布均匀、无长事务阻塞 group commit）的场景提升巨大。

### 3. 根因二：大事务与长 DDL

- **大事务（批量删除/更新数百万行、一次 insert...select 千万行）**：主库执行并提交只花了几秒，但 Row 格式 binlog 膨胀到几个 GB，从库回放同一事务时必须作为一个整体执行，中途无法提交（除非拆批），不仅占满 relay log 磁盘，还会长时间持有大量行锁阻塞从库其他查询，导致延迟瞬间暴涨。主库上一个跑 10 分钟的大 UPDATE，从库回放也可能接近甚至超过 10 分钟。
- **长 DDL（如 ALTER TABLE 加字段/改索引）**：DDL 在主库执行 10 分钟，期间 binlog 里**没有任何后续事务事件**（DDL 提交时才写 binlog），从库看起来 `Seconds_Behind_Source` 一直在涨（或在 DDL 开始后停滞），DDL 完成后该 DDL 又要在从库原样执行 10 分钟，总延迟可达 20 分钟！若主库用了 pt-online-schema-change / gh-ost（Online DDL 工具），工具通过触发器或增量 binlog 同步影子表并分批 chunk 拷贝，能将主从延迟冲击降到很低（gh-ost 甚至直接伪装成从库读 binlog 并对延迟做自动 throttle）。

### 4. 根因三：从库自身负载与配置不当

- 从库同时跑大量慢查询、大报表聚合、`ORDER BY` 临时表落盘，抢占了 CPU、磁盘 IOPS 和 InnoDB Buffer Pool 内存，导致回放线程拿不到资源。更糟的是慢查询持有的 MDL 锁或行锁（若开非 READ-COMMITTED 隔离级别/锁较久）会阻塞 DDL 或回放事务，形成“复制被查询堵住”的现象。
- 从库机器规格低于主库、磁盘是低性能机械盘或云盘 IOPS 未扩容、`innodb_flush_log_at_trx_commit` / `sync_binlog` 在从库设置过于严格导致每次回放刷盘慢。从库作为非独立持久化终端（宕机可直接重建），常将 `innodb_flush_log_at_trx_commit=2`、`sync_binlog=0` 放宽以提高回放吞吐（需评估架构容忍度）。
- **网络与 I/O 线程瓶颈**：跨机房高延迟、主库 dump 线程带宽不足、binlog 压缩未开启（5.7.9+ `binlog_compression` 可压缩传输负载）。注意区分 I/O 线程落后（网络/主库发送慢）和 SQL 线程落后（执行慢）。

## 关键对比或 SQL 示例

| 延迟根因 | 典型现象 | 核心诊断命令 / 指标 | 治理方案 |
| --- | --- | --- | --- |
| 串行回放能力不足 | CPU 单核 100%，其余核空闲；IO 线程 Running | `replica_parallel_workers` 为 0 或过小 | 开启多线程并行 + 配置 WRITESET 依赖追踪 |
| 主库大事务提交 | 延迟短时间暴增数千秒，然后逐步追赶 | 解析 binlog 发现超大事务 / `mysqlbinlog` | 业务拆批小事务（如每批 1000~5000 行） |
| 主库 DDL 阻塞或耗时长 | DDL 执行期间延迟增长，结束后继续高延迟 | `SHOW PROCESSLIST` 查 ALTER/MDL | 使用 gh-ost / pt-osc，选低峰期执行 DDL |
| 从库慢查询/报表抢占资源 | 从库 CPU/IO 跑满，回放变慢，锁等待多 | `information_schema.innodb_trx`、慢日志 | 报表查询迁移到离线数仓或专属从库；隔离负载 |
| 表无主键导致定位慢 | 特定表 UPDATE/DELETE 回放极慢 | 查表结构无主键索引；`Rows_examined` 巨大 | 给表补齐主键（可为自增或业务唯一键） |

```sql
-- 1. 查看并行复制与依赖追踪配置（MySQL 8.0 命名，8.0.26 以下版本变量名前缀为 slave_）
SHOW VARIABLES LIKE 'replica_parallel_type';
SHOW VARIABLES LIKE 'replica_parallel_workers';
SHOW VARIABLES LIKE 'binlog_transaction_dependency_tracking';

-- 开启基于写集的并行回放（需主从两端协调，WRITESET 依赖追踪主要在主库生成 binlog 时计算写入日志）
SET GLOBAL binlog_transaction_dependency_tracking = 'WRITESET';
SET GLOBAL replica_parallel_type = 'LOGICAL_CLOCK';
SET GLOBAL replica_parallel_workers = 16;   -- 根据 CPU 核数设置，如 8~32，非越大越好

-- 8.0 其他有用的并行优化参数
SHOW VARIABLES LIKE 'replica_preserve_commit_order';  -- 保证从库提交顺序与主库一致（默认 ON 时需等待同组前序事务）

-- 查看当前复制线程在干什么，区分卡在哪个事务、卡在锁等待还是执行
SELECT * FROM performance_schema.replication_applier_status_by_worker\G
SELECT * FROM information_schema.innodb_trx WHERE trx_rows_locked > 0\G
SHOW ENGINE INNODB STATUS\G

-- 查看表是否有主键（快速筛查无主键表）
SELECT t.TABLE_NAME
FROM information_schema.TABLES t
LEFT JOIN information_schema.TABLE_CONSTRAINTS tc
  ON t.TABLE_SCHEMA = tc.TABLE_SCHEMA AND t.TABLE_NAME = tc.TABLE_NAME
 AND tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
WHERE t.TABLE_SCHEMA = 'your_db' AND t.TABLE_TYPE = 'BASE TABLE' AND tc.CONSTRAINT_NAME IS NULL;
```

## 面试高频追问与避坑点

1. **加大 `replica_parallel_workers` 后延迟为什么没下降？** ① 并行度依赖主库事务间的独立性，如果主库本身事务存在相同行竞争（写同一热点行），写集有冲突，从库 worker 照样串行等待；② worker 数超过 CPU 核数或从库磁盘 IOPS 上限后，线程上下文切换和磁盘随机写争用反而降低效率；③ 瓶颈根本不在 SQL 线程，而在网络传输或单个巨型事务本身（一个事务只能交给一个 worker，无法拆成多线程并行执行一个事务）。
2. **大事务为什么要拆小？拆多小合适？** 大事务让主库 binlog 集中爆发，从库单线程/单 worker 必须一次性跑完且不能提前提交，期间无法让位给后续并发事务并行执行。拆成每批几千行（或控制每批执行在几毫秒~几十毫秒）的小事务后，既能进入 group commit 提升主库吞吐，也能让从库多个 worker 并发回放不同批次，平滑复制压力。
3. **从库开启 `super_read_only` 为什么还会看到锁冲突卡住回放？** `super_read_only` 阻止的是用户写事务，**不阻止 SELECT 查询获取的锁**（如默认 RR 隔离级别下大查询扫描大量行加 next-key lock 或 MDL 元数据锁）。如果从库上执行了一个全表扫描慢 SELECT，随后主库对该表做 DDL，从库回放 DDL 时会一直等待 MDL 锁（`Waiting for table metadata lock`），后续所有 binlog 事务全部排在这个 DDL 后面，延迟瞬间飙升！解法：调低从库 `lock_wait_timeout` 让回放 DDL 超时报错后重试（或由高可用工具处理），更根本的是不让大查询跑在承担复制关键任务的从库上，或使用 `READ COMMITTED` 减少行锁持有。
4. **业务上怎么容忍不可避免的短暂延迟？** 常用三板斧：① **写后短时间强制读主**（同一用户会话写操作后 N 秒内读主）；② **GTID 等待机制**（读从库前校验或等待目标 GTID 执行完，超时再回主）；③ **读关键业务场景直接读主，非关键场景（列表页、Feed 流）读从**。不要在所有查询前都调用 `WAIT_FOR_EXECUTED_GTID_SET` 而不设超时，否则一旦从库延迟严重，所有业务线程都会阻塞挂死拖垮应用连接池。