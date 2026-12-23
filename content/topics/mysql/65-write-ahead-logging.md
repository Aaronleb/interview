---
title: "什么是 Write-Ahead Logging (WAL) 技术？它的优点是什么？MySQL 中是否用到了 WAL？"
order: 65
difficulty: "中等"
frequency: "高频"
summary: "解析预写日志 WAL 先记日志后写盘的原理及其在 MySQL redo 与 binlog 中的实践。"
---

## 核心结论

Write-Ahead Logging（预写日志，简称 **WAL**）是数据库保证事务 ACID 特性（尤其是原子性 Atomicity 和持久性 Durability）的核心机制。它的铁律只有一句话：**在对数据页本身的修改真正刷写到磁盘之前，必须先把描述这次修改的日志记录持久化到稳定的存储（磁盘）上**。事务提交时，不需要把散落在磁盘各处的数据页全部同步刷盘，只需要把对应的 redo log 顺序追加写入并 `fsync` 落盘即可返回成功。MySQL **不仅用到了 WAL，而且整个 InnoDB 存储引擎的 crash-safe（宕机恢复）能力就是建立在 WAL 之上的**：InnoDB 的 **redo log（重做日志）**就是典型的 WAL 实现（先写 redo log buffer，提交时刷盘，之后后台再把 Buffer Pool 的脏页异步刷回磁盘）；此外 MySQL Server 层的 **binlog（二进制日志）**同样遵循先写日志再提交/落盘的规则，与 redo log 通过两阶段提交协同保证一致性。

## 底层原理 / 机制

### 1. 为什么需要 WAL？没有 WAL 会怎样？

InnoDB 的数据页大小是 16 KB，而一次事务修改可能只改了某行里的一个 int 字段（几十字节）。如果对数据页原地修改（in-place update），宕机时可能出现以下灾难：

- **页撕裂（Partial Page Write）**：16 KB 的数据页在磁盘上是分多次扇区（512 字节或 4K）写入的。如果只写了一半突然断电，磁盘上的页就是一半旧数据一半新数据的“坏页”（torn page）。
- **随机写性能极差**：一个事务修改了 100 个不同位置的数据页，如果提交时必须逐个同步刷盘，就是 100 次随机磁盘 I/O（机械盘寻道几毫秒一次，SSD 随机写也远慢于顺序写），事务吞吐极低。
- **多页修改原子性无法保证**：一次转账要从 A 账户扣钱页写盘，再到 B 账户加钱页写盘，中间宕机只写了一个页，数据就不一致了。原地改数据后想回滚还得靠内存里残留的 undo 信息，断电即丢。

WAL 的思想是：**把对页的随机物理修改，转化为对日志文件的顺序逻辑/物理追加写入**。日志文件只往后追加（Append-only），没有随机寻道，一次顺序写 + fsync 极其迅速。真正的数据页在内存（Buffer Pool）里改好后标记为“脏页（Dirty Page）”，由后台刷脏线程在系统空闲时批量、合并、顺序地刷回磁盘。如果刷脏前宕机，重启后只要按 redo log 里记录的页号（space_id, page_no）和偏移把变更重放（Redo）一遍，就能把丢失的修改补回来。

### 2. MySQL 中 redo log 的 WAL 完整流程

以一条 `UPDATE t SET c = c + 1 WHERE id = 1` 为例：

1. 执行器从 Buffer Pool 读取或加载 `id=1` 所在数据页；同时写 **undo log**（记录旧值 `c` 的旧版本，用于事务回滚和 MVCC，undo log 的修改同样写 redo log 保护！）。
2. 在 Buffer Pool 中修改数据页，页变为脏页；生成一条 **redo log record**（物理逻辑日志：记录“在某个表空间某个页号的某个偏移量，把值从 X 改成 Y”），先写入内存中的 **redo log buffer**（也受 `innodb_log_buffer_size` 控制）。
3. 事务提交时，根据参数 **`innodb_flush_log_at_trx_commit`** 决定 redo log buffer 如何落盘：
   - `= 1`（默认且最安全）：每次事务提交都将 redo log buffer 写入 OS 页缓存并调用 `fsync()` 刷到磁盘，然后才返回提交成功。只要返回成功，哪怕下一秒数据库进程崩溃或机器断电，数据也绝不丢失。
   - `= 0`：提交时只留在 redo log buffer，每秒由后台线程写盘并 fsync 一次（宕机最多丢 1 秒已提交事务）。
   - `= 2`：提交时写入 OS 页缓存（write），但不立即 fsync，每秒 fsync 一次（MySQL 进程崩溃不丢数据，因为 OS 缓存还在；机器断电/内核崩溃会丢 1 秒数据）。
4. 后台刷脏页（Page Cleaner 线程等）依据 **LSN（Log Sequence Number，日志序列号）**推进：每个页头记录 `FIL_PAGE_LSN`（该页最后被修改对应的 LSN），每个 redo log 记录也有递增的 LSN。只有 LSN 不超过 **Checkpoint LSN**（检查点）的脏页才能被安全覆盖/淘汰，已刷脏页对应的 redo 空间可以被循环覆盖重用（这就是 redo log 环形文件 `ib_logfile0`、`ib_logfile1` 的空间复用原理，对应 `innodb_log_file_size` 与文件数配置，MySQL 8.0.30+ 引入 `innodb_redo_log_capacity` 统一管理 redo 容量）。

### 3. 崩溃恢复（Crash Recovery）与 Checkpoint 机制

数据库重启时，InnoDB 进入崩溃恢复阶段：

1. 找到磁盘中各个数据页当前的 LSN，与 redo log 文件里记录的起始/结束 LSN 对比；
2. 从 Checkpoint 点开始**前滚（Roll Forward）**：扫描 redo log，凡是某数据页在磁盘上的 LSN **小于** redo 记录 LSN 的（说明页还没来得及刷盘或刷的是旧版本），就把日志里的变更应用到该数据页上；如果页上 LSN 已经 ≥ redo LSN，说明磁盘页已经够新，直接跳过（保证重放幂等）；
3. 前滚结束后，所有已持久化到 redo log 的已提交事务修改都恢复了；接着做**回滚（Roll Back）**：利用 undo log 找到那些在崩溃时**未提交**的事务（active transactions），把它们在数据页上留下的未提交修改全部逆向撤销，保证原子性。

**Doublewrite Buffer（双写缓冲）的配合**：如果直接重放 redo 到发生页撕裂（torn page）的磁盘页上，redo 需要基于完整旧页才能正确应用（某些物理修改对坏页不可靠）。所以 InnoDB 刷脏页前，先把脏页写到共享表空间/独立双写文件（`innodb_doublewrite`）的连续区域，再写到真实数据文件位置；若发生页撕裂，崩溃恢复时先用双写缓冲区里的完整页副本修复数据页，再应用 redo log。双写与 WAL 共同构筑了 InnoDB 坚不可摧的数据可靠性。

### 4. MySQL 中还有哪些地方体现 WAL？

- **undo log 同样走 WAL**：修改 undo 页也是先写 undo 页对应的 redo log，保证崩溃恢复时 undo 数据本身不丢。
- **binlog 与两阶段提交（2PC）**：Server 层的 binlog 也要在事务提交时写入并受 `sync_binlog`（建议设为 1，每次提交 fsync binlog）保护。为保证 redo log（引擎层）和 binlog（Server 层，用于主从复制与时间点恢复 PITR）的一致性，MySQL 内部事务提交采用**两阶段提交（Internal 2PC）**：Prepare 阶段先写 redo log（prepare 状态）并 fsync → 写 binlog 并 fsync（`sync_binlog=1`）→ Commit 阶段写 redo commit 标记。若中间宕机，重启时若 binlog 里已有该事务 XID 记录则补提交 redo，否则回滚，保证“主库恢复出来的数据”与“从库通过 binlog 重放出来的数据”严格一致。

## 关键对比或 SQL 示例

| 对比项 | redo log（InnoDB WAL 核心） | undo log | binlog（Server 层） |
| --- | --- | --- | --- |
| 所属层级 | InnoDB 存储引擎层 | InnoDB 存储引擎层 | MySQL Server 服务层 |
| 记录内容 | 物理逻辑日志（页级修改偏移与新值） | 逻辑反向操作（旧值记录，用于回滚与 MVCC） | 逻辑日志（SQL 语句 Statement 格式或行变更 Row 格式） |
| 主要作用 | 崩溃恢复（Crash Recovery），保证持久性 D | 事务回滚、MVCC 多版本快照读，保证原子性 A | 主从复制、数据订阅、时间点恢复（PITR） |
| 写入方式 | 固定大小文件组**循环顺序写**（写满循环覆盖，受 Checkpoint 约束） | 记录在 undo 页中，undo 页按普通数据页管理并受 redo 保护 | 追加文件**顺序写**，写满切换新文件，不循环覆盖（过期清理） |
| 刷盘控制参数 | `innodb_flush_log_at_trx_commit` | 随 redo log 机制一起落盘 | `sync_binlog` |

```sql
-- 查看 redo log 刷盘策略（追求安全应设为 1，并持久化到 my.cnf）
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';

-- 查看 binlog 刷盘策略（1 表示每次提交 fsync）
SHOW VARIABLES LIKE 'sync_binlog';

-- 查看双写缓冲是否开启（必须 ON）
SHOW VARIABLES LIKE 'innodb_doublewrite';

-- 查看当前 redo log 容量配置（MySQL 8.0.30+ 使用 innodb_redo_log_capacity）
SHOW VARIABLES LIKE 'innodb_redo_log_capacity';
-- MySQL 8.0.30 之前查看 innodb_log_file_size

-- 查看 LSN 相关状态（InnoDB 运行状态中的 Log sequence number、Last checkpoint at）
SHOW ENGINE INNODB STATUS\G

-- 查看 binlog 文件列表与位点（需要开启 log_bin）
SHOW MASTER STATUS;
-- MySQL 8.0.22+ 别名
SHOW BINARY LOG STATUS;
```

## 面试高频追问与避坑点

1. **为什么 redo log 比直接写数据页快？** 两点：第一，数据页修改位置随机，直接刷盘是**随机 I/O**；redo log 是严格按 LSN 递增往后追加的**顺序 I/O**。第二，事务提交不需要把脏数据页立刻刷盘，一个事务改 100 个页也只需提交时做一次日志 fsync，脏页攒一批后由后台合并刷盘，写放大大幅降低。
2. **redo log 和 Change Buffer 有什么关系？** 它们都服务于写优化，但层次不同。非唯一二级索引页不在内存时，修改先写进 Change Buffer（在内存和系统表空间），同时这个“写 Change Buffer”的动作本身也会记录 redo log。之后 Change Buffer 合并进真正的二级索引页时，再为索引页的修改写 redo log。所以 redo log 永远不会绕过，它保护的是一切落盘前的持久性。
3. **事务提交成功就一定不会丢数据吗？** 前提是 `innodb_flush_log_at_trx_commit = 1` **且**磁盘硬件/RAID 控制器没有开启无电池保护的写缓存（Write Cache）——因为操作系统 `fsync` 可能只把数据刷到了 RAID 卡缓存里就返回了。生产环境要确认 RAID 卡带 BBU/电容保护或关闭盘柜写缓存，否则断电照样丢数据。
4. **为什么有了 redo log 还需要 binlog？** redo log 只记录 InnoDB 数据页的物理变更，而且是固定大小循环覆盖的，存不下全量历史；它只能用于本机 InnoDB 崩溃恢复，**不能用于主从复制（从库不解析 redo log，解析的是 binlog）和时间点恢复（PITR）**。binlog 记录逻辑变更且归档保留，两者分工不同。早期也有“组提交优化导致 redo 先刷、binlog 未刷宕机丢数据”的问题，因此引入了两阶段提交与 `sync_binlog=1` 双 1 配置。
5. **WAL 在 SQLite、PostgreSQL 里也一样吗？** 核心思想一致。PostgreSQL 的 WAL 日志（pg_wal）也是先写日志再写数据页，通过 LSN 做崩溃恢复与流复制（Physical Streaming Replication）；SQLite 从传统的 rollback journal（回滚日志模式）引入 WAL 模式后，允许读写并发（读不阻塞写、写不阻塞读），这正是 WAL“日志与数据分离、延迟刷数据页”带来的经典红利。