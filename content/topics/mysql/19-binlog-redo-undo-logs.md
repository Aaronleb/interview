---
title: "MySQL 中的日志类型有哪些？binlog、redo log 和 undo log 的作用和区别是什么？"
order: 19
difficulty: "中等"
frequency: "高频"
summary: "梳理 MySQL 日志类型，重点对比 binlog、redo、undo 作用与两阶段提交。"
---

## 核心结论

MySQL 的日志分为 **Server 层日志**（binlog、错误日志 error log、慢查询日志 slow query log、通用查询日志 general log、中继日志 relay log 等）和 **存储引擎层日志**（InnoDB 的 **redo log** 和 **undo log**）。最核心的三大日志分工：**redo log（重做日志）保证事务的持久性（Durability）**，通过 WAL（Write-Ahead Logging，先写日志再刷数据页）让崩溃后的脏页修改能重放恢复；**undo log（回滚日志）保证事务的原子性（Atomicity）**，记录修改前的旧值用于事务回滚，并支撑 MVCC 多版本视图；**binlog（二进制归档日志）属于 MySQL Server 层**，记录逻辑变更（statement / row 格式），用于**主从复制和数据归档恢复（PITR）**。为了保证跨 Server 层和引擎层的日志一致性（事务提交时 redo 和 binlog 不丢不错位），MySQL 内部采用**两阶段提交（2PC）**协调 redo log 的 prepare/commit 与 binlog 的写入。

## 底层原理 / 机制

### 1. 先厘清定位：Server 层 vs 存储引擎层

MySQL 架构是“可插拔存储引擎”架构：

- **Server 层**：负责连接管理、SQL 解析、优化器、执行器、权限校验等，不直接关心底层数据页怎么存。binlog、慢查询日志、错误日志都在这一层产生，因此**只要 SQL 被 Server 层执行并修改数据，无论用 InnoDB 还是其他引擎（历史遗留 MyISAM）都会有 binlog**。
- **InnoDB 存储引擎层**：负责 B+ 树数据页、Buffer Pool、事务锁与并发控制。**redo log 和 undo log 是 InnoDB 特有的**（其他引擎不依赖它们实现崩溃恢复与 MVCC）。一条 UPDATE 同时需要它们三者协同，谁也不替代谁。

### 2. redo log（重做日志）：WAL 与 crash-safe 的基石

- **为什么需要它？** 更新数据时，InnoDB 先改 Buffer Pool 中的内存数据页，此时内存页与磁盘数据文件（.ibd）不一致，称为“脏页”。如果每次事务提交都立刻把脏页随机刷到磁盘，I/O 极慢。改为**先把修改记录到 redo log（顺序追加写文件，很快）并 fsync 落盘，就返回提交成功**，脏页以后再由后台线程异步刷盘（checkpoint）。这就是 **WAL（预写日志）**：先写日志，后写数据页。
- **物理日志特性**：redo log 记录的是“某个数据页的某个偏移量改成了什么值”（物理日志），不是 SQL 语句。文件固定大小循环写入（`ib_logfile` / `#innodb_redo` 目录，8.0.30 起动态 redo 文件在 `#innodb_redo`），由 `LSN`（Log Sequence Number，日志序列号）推进。
- **参数**：`innodb_flush_log_at_trx_commit` 控制提交刷盘策略（`1` 默认最安全：每次提交写 redo 并 fsync；`2` 每次提交写 OS page cache，每秒 fsync；`0` 每秒写并刷），`sync_binlog` 对应 binlog 刷盘策略（默认 `1`）。
- **崩溃恢复**：宕机重启后，InnoDB 从上次 checkpoint 记录的 LSN 位置扫描 redo log，把已经提交或处于提交过程中（配合 2PC）的事务修改重放（Redo）到数据页，把未提交事务通过 undo 回滚，保证已提交事务不丢。

### 3. undo log（回滚日志）：原子性 + MVCC 双担当

- **内容**：记录逻辑层面的反向操作。比如执行 `UPDATE t SET a = 20 WHERE id = 1`（原 `a = 10`），undo log 中记录把 `a` 改回 `10` 的信息（插入操作记录删除主键、删除操作记录重新插入）。注意 undo log 是**逻辑日志**（精确到行的反向记录格式），与物理的 redo log 不同。
- **两大用途**：
  1. **事务回滚（ROLLBACK）**：事务未提交主动回滚或系统崩溃恢复时，沿 undo 链逆序执行补偿操作，把数据恢复到事务开始前状态，实现原子性。
  2. **MVCC 版本链**：每行记录隐藏字段 `DB_ROLL_PTR`（回滚指针）指向上一个历史版本的 undo log 记录，串联成版本链，供其他事务 ReadView 读取一致性快照。
- **存储位置**：存放在 undo 表空间（MySQL 8.0 默认独立 undo 表空间 `undo_001`、`undo_002`，早期版本在系统表空间 ibdata）。undo 页本身的修改也会写 redo log 以保证 undo 页持久性。事务提交后不能马上删 undo：只要还有更早的 ReadView 没关闭，旧版本仍需保留；等所有快照都不再需要时由 **purge 线程**异步清理。

### 4. binlog（二进制日志）：Server 层的归档与复制核心

- **三种格式**（`binlog_format`）：
  - `STATEMENT`：记录执行的 SQL 原文。文件小，但遇到 `NOW()`、`UUID()`、无主键表无序更新等**非确定性函数或环境差异**可能导致主从数据不一致。
  - `ROW`（默认推荐，5.7.7+ 默认 ROW）：记录每一行变更前后的列值（`binlog_row_image=FULL` 记录全列），数据完全一致、可靠，缺点是文件较大、日志量较大。
  - `MIXED`：默认用 STATEMENT，遇到不安全函数自动切换为 ROW（生产直接用 ROW 更可控）。
- **写入流程**：事务执行中先生成 binlog cache（线程私有内存/临时文件），提交时一次性写入 binlog 文件（追加写）。`sync_binlog = 1` 表示每次提交 fsync binlog 到磁盘，配合 `innodb_flush_log_at_trx_commit = 1` 构成经典**“双 1”配置**，保证既不丢事务数据也不丢复制日志（前提是存储硬件掉电保护得当）。
- **生命周期**：默认按 `max_binlog_size`（默认 1GB 左右上限配置，实际默认 1073741824 字节）滚动，由 `binlog_expire_logs_seconds` 控制过期清理（默认 30 天，即 2592000 秒），早期版本用 `expire_logs_days`。

### 5. 两阶段提交（2PC）：redo 与 binlog 的一致性纽带

假设事务提交时不做协调，先写 redo 再写 binlog，写完 redo 后宕机：redo 有记录、binlog 没有，主库恢复后数据已改，但从库读 binlog 没有这条记录，主从就不一致了。反之先写 binlog 后写 redo，宕机则 binlog 有、主库 redo 没提交，主库回滚而从不回滚，同样不一致。

InnoDB 内部 2PC 流程：

1. **Prepare 阶段**：事务所有引擎层修改完成，写 redo log（标记为 `prepare` 状态，LSN 落盘）并把事务 XID 写入 redo。
2. **写 binlog 阶段**：把该事务的 binlog cache 写入 binlog 文件并按 `sync_binlog` fsync。
3. **Commit 阶段**：写一条 redo 标记该 XID 为 `commit`（这个 commit 标记写盘失败也不怕，重启恢复时若发现 prepare 的 XID 在 binlog 里能找到对应记录，仍提交该事务）。

重启恢复时扫描 redo：对处于 `prepare` 状态的事务去 binlog 核对 XID——binlog 里有则提交，没有则回滚。用“两阶段状态 + binlog XID 核对”消除了跨两层日志的中间态裂缝。

## 关键对比或 SQL 示例

| 维度 | binlog | redo log | undo log |
| --- | --- | --- | --- |
| 所属层级 | MySQL Server 层 | InnoDB 存储引擎层 | InnoDB 存储引擎层 |
| 日志内容 | 逻辑变更（SQL 或行变更事件） | 物理页修改（哪个页哪段字节改成什么） | 逻辑反向修改（旧行值/操作逆过程） |
| 写入方式 | 事务提交时一次性追加写（磁盘文件） | 执行修改时先写 log buffer 再按提交策略顺序写盘 | 事务执行过程中产生，先改内存再按 WAL 持久化 |
| 主要用途 | 主从复制、归档增量恢复（PITR） | 崩溃恢复（crash recovery），保证持久性 | 事务回滚、MVCC 快照版本链 |
| 文件循环特性 | 按大小滚动，过期删除，不循环覆盖未归档文件 | 固定文件组/大小循环写，被覆盖前脏页必须先刷盘 | 存于 undo 表空间，旧版本 purge 后空间可复用 |
| 关键刷盘参数 | `sync_binlog`（推荐 1） | `innodb_flush_log_at_trx_commit`（推荐 1） | 受 redo 刷盘保护，无独立刷盘参数 |

```sql
-- 查看 binlog、redo 持久化相关参数
SHOW VARIABLES LIKE 'log_bin';                          -- 是否开启 binlog（ON/OFF，8.0 默认 ON）
SHOW VARIABLES LIKE 'binlog_format';                    -- ROW / STATEMENT / MIXED
SHOW VARIABLES LIKE 'sync_binlog';                      -- 推荐 1
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';   -- 推荐 1
SHOW VARIABLES LIKE 'binlog_expire_logs_seconds';       -- binlog 过期时间

-- 查看当前 binlog 文件及位置（常用于主从同步定位或 PITR）
SHOW MASTER STATUS;
SHOW BINARY LOGS;

-- 使用 mysqlbinlog 工具恢复（命令行执行，非 SQL）
-- mysqlbinlog --start-datetime="2025-06-01 10:00:00" --stop-datetime="2025-06-01 10:05:00" mysql-bin.000012 | mysql -u root -p

-- 开启慢查询日志并设置阈值（Server 层另一类常见日志）
SHOW VARIABLES LIKE 'slow_query_log';
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 1.0;   -- 单位秒，支持微秒小数；默认值 10s
```

## 面试高频追问与避坑点

1. **有了 redo log 为什么还要 binlog？两者能合并吗？** 不能合并。redo 是 InnoDB 私有的物理日志、循环覆盖（旧日志会被覆盖掉，只保留恢复最近数据页所需的量），无法拿来做全量备份之后的长期增量恢复（PITR）或给异构下游（如 Canal 监听 binlog 同步 ES/缓存）长期订阅；binlog 是 Server 层逻辑日志、可长期归档，但 InnoDB 崩溃恢复重放页修改靠物理 redo 更快更直接，且 binlog 只在提交时生成，无法保护事务执行中途已修改内存页的持久化细节。redo 管引擎自愈，binlog 管跨系统数据分发与时间线恢复。
2. **事务还没提交，redo log 会不会已经写入磁盘了？** **会！** 这是最容易答错的点。InnoDB 写 redo log 先写 `log buffer`，在后台线程定时刷盘、log buffer 空间不足、或 checkpoint 推进需要腾出空间时，**未提交事务的 redo 也可能被刷入磁盘**。所以恢复时 redo 里既有已提交也有未提交事务的修改：靠 prepare/commit 状态决定提交还是通过 undo 回滚，实现“未提交事务回滚 + 已提交事务重做”。不能笼统说“redo 只在提交时写”。
3. **binlog 和 redo 顺序颠倒会发生什么？** 见前文 2PC 分析：不经过 prepare-commit 两阶段协调直接顺序写，宕机时会出现“主库有、从库无”或“主库回滚、从库重放”的数据分叉。
4. **undo log 会无限膨胀吗？** 正常情况下 purge 线程会持续清理无快照引用的旧版本；但如果存在**超长事务（长事务）**，其持有未关闭的老 ReadView，会阻止所有在其之后产生的 undo 版本被清理，导致 undo 表空间暴涨、历史链表变长查询变慢（详见长事务问题）。
5. **数据恢复（误删表）靠 binlog 就够了吗？** binlog 是增量恢复（基于全量备份时间点重放到误操作前一刻），如果误操作是 `DROP TABLE` 且 DDL 语句会被原样重放，必须跳过误删 DDL（指定 `--stop-datetime` / `--start-position` 或 GTID 跳过），且 binlog 若被人为 purge 或 `expire_logs_seconds` 太短也会断档。生产恢复依赖“定期全量备份 + 完整 binlog 归档”。
