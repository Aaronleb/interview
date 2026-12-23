---
title: "MySQL 插入一条 SQL 语句，redo log 记录的是什么？"
order: 77
difficulty: "中等"
frequency: "中频"
summary: "解析插入操作时 redo log 记录的页级物理修改、mtr 机制与 undo log 分工。"
---

## 核心结论

执行一条 `INSERT` 时，redo log **记录的不是 SQL 语句字符串，也不是简单的“插入了一行完整业务数据”的逻辑行记录**，而是 **“为了完成这次插入，具体修改了哪个表空间（space_id）的哪个物理页（page_no）上的哪些字节/结构”的页级物理修改日志**（业界常概括为“物理到页、逻辑到操作”）。

例如，一条 `MLOG_COMP_REC_INSERT`（插入记录）类型的 redo 记录会包含：**表空间 ID、页号、记录要插入到页内的位置（游标信息）以及插入记录的二进制内容**；同时页头统计信息、页目录槽位（Page Directory）、行链表指针、聚簇索引与所有二级索引页的变化都会以对应类型的 redo 日志记录下来。所有这些修改以 **mini-transaction（mtr，最小事务）** 为单位打包写入 redo log buffer，保证崩溃恢复时“要么整组页修改生效，要么整组不生效”，防止把数据页改到一半造成页结构损坏。

## 底层原理 / 机制

### 1. 为什么 redo log 是“物理日志”还要带逻辑信息？

纯粹的物理日志（如“把偏移 1024 处的 8 字节改成 X”）在面对 **B+ 树页分裂（Page Split）或压缩页重排**时存在局限：崩溃恢复时，磁盘页和 redo 基线位置可能因页压缩或分裂状态不同而错位。InnoDB 采用的是 **Physical Logging to Page, Logical Operation on Page（页级物理日志）**：

- 日志明确锚定一个具体的 `(space_id, page_no)`；
- 记录“在这个页的某个游标位置执行插入记录”这样的原子操作（如 `MLOG_REC_INSERT` / `MLOG_COMP_REC_INSERT`）以及小粒度字节更新（`MLOG_1BYTE`、`MLOG_2BYTE`、`MLOG_4BYTES` 等，用于修改页头 `PAGE_N_RECS` 记录数、`PAGE_LAST_INSERT`、双向链表指针 `FIL_PAGE_NEXT` / `FIL_PAGE_PREV`、页目录槽位等）；
- 恢复时利用 InnoDB 页的 **Page LSN（`FIL_PAGE_LSN`）** 做幂等判断：如果磁盘数据页的 LSN 已经大于等于该 redo 日志的结束 LSN，说明这次修改早就刷到磁盘上了，直接跳过；否则才重放（Redo）该操作。这就是 redo log **幂等恢复**的关键机制。

### 2. 一次 INSERT 到底会修改哪些页、产生哪些 redo？

一条简单的 `INSERT INTO t (id, name) VALUES (1, 'a')`，背后不止动一张表的一个页：

1. **聚簇索引（Clustered Index）**：找到目标叶子页，插入完整行记录，更新页头、页目录等元数据，产生对应页的 redo 日志（属于一个 mtr）。
2. **所有受影响的二级索引**：每个包含被插入列的二级索引 B+ 树都要插入索引项，各自修改对应的二级索引页并产生独立的 mtr redo 日志。如果插入时二级索引页不在内存中，还可能先写入 **Change Buffer**，而 Change Buffer 自身的写入也要产生 redo 日志！
3. **页分裂（B+ Tree Node Split）引发的额外修改**：如果目标页满了，InnoDB 会分配新页、移动约一半记录、修改相邻兄弟页的前后指针，并且**向父节点（非叶子索引页）插入一条指向新页的索引记录**，父页也可能连锁分裂，甚至申请/修改段（segment）的页面分配元数据（INODE 页、FSP 头）。这些操作被组织在一个或紧密相关的多个 mtr 中记录 redo log，保证整棵 B+ 树结构崩溃后依然完整合法（不出现指针悬空）。
4. **Undo Log 页的修改同样写 redo log**：插入一行前，InnoDB 要在 undo 表空间（undo log page）中记录“插入前不存在该行”的回滚信息（insert undo record，包含主键值以便回滚时删除它）。**undo log 也是数据页，修改 undo 页本身也要写 redo log 保证持久性**——否则宕机后 undo 页丢了，未提交事务连回滚的依据都没有。

### 3. 写入链路：log buffer → redo 文件与持久化保证

一条 INSERT 产生 redo 的顺序：

1. 事务执行期间，每次修改页都先在 **Buffer Pool** 中改脏页，并把产生的 redo 记录追加到 **`mtr` 的本地内存缓冲**；
2. `mtr` 提交时，把这段日志拷贝到全局的 **redo log buffer**（并推进 `lsn` 序列号），释放 mtr 锁；
3. 事务真正 `COMMIT` 时，根据 `innodb_flush_log_at_trx_commit` 参数（默认 1）决定是把 redo log buffer **fsync 刷到磁盘 redo 日志文件**（`ib_logfile0`/`ib_logfile1` 或 8.0.30+ 的 `#innodb_redo` 目录文件组）才返回成功。

注意时序：**redo log 先持久化，数据脏页后异步刷盘（WAL，Write-Ahead Logging）**。磁盘上的 `.ibd` 数据文件里的页可能还是旧内容，但宕机重启后 MySQL 会沿着 redo log 的 LSN 把这些脏页的最新修改重放出来。

## 关键对比或 SQL 示例

| 对比项 | Redo Log（重做日志） | Undo Log（回滚日志） | Binlog（归档/复制日志） |
| --- | --- | --- | --- |
| 所在层级 | InnoDB 存储引擎层 | InnoDB 存储引擎层（存在于 undo 表空间） | MySQL Server 层 |
| 记录内容 | 表空间 ID + 页号 + 页上物理修改操作/字节 | 逻辑反向操作记录（如 INSERT 对应记录主键供回滚 DELETE，UPDATE 存旧值） | 逻辑事件（Statement 或 Row 格式下行变更镜像） |
| 主要作用 | 崩溃恢复（Crash Recovery）保证持久性 | 事务回滚（Rollback）与 MVCC 构建历史快照 | 主从复制、数据恢复（PITR）、CDC 数据同步 |
| INSERT 时记什么 | 聚簇/二级索引页、undo 页等所有数据页的插入修改细节 | 记录新插入行的主键信息（Insert Undo） | ROW 模式下记录插入行的所有列值（`Write_rows_event`） |
| 写入与文件方式 | 固定大小文件组循环写（覆盖旧日志前需刷脏页） | 存储在 undo 页中，随 purge 清理回收 | 二进制文件追加写、写满切换新文件，默认永不过期需配置 |

```sql
-- 查看 redo log 相关配置（MySQL 8.0）
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'innodb_log_buffer_size';
SHOW VARIABLES LIKE 'innodb_redo_log_capacity'; -- 8.0.30+ 替代旧参数 innodb_log_file_size

-- 查看当前 InnoDB 重做日志与检查点的 LSN 状态
SHOW ENGINE INNODB STATUS\G
-- 输出中 LOG 段包含：Log sequence number（当前最大 LSN）、Log flushed up to（已刷盘 LSN）、Last checkpoint at（已刷脏页检查点 LSN）

-- 使用 mysqlbinlog 只能看 binlog，不能直接解析 ib_logfile 二进制 redo 日志
-- 演示 INSERT 在 binlog（ROW 模式）与 redo log 中的视角差异：
SET SESSION binlog_format = 'ROW';
START TRANSACTION;
INSERT INTO user (id, name) VALUES (101, 'Alice');
COMMIT;
```

## 面试高频追问与避坑点

1. **redo log 里记的是一整行新数据吗？如果页分裂呢？** 不准确。对插入记录本身，redo 记录里确实带有被插入记录的字节流（compact 行格式编码后的内容）以及它所在的页号；但如果发生页分裂、页目录更新、父索引页修改，redo log 记录的是**一系列涉及多个页的修改操作集合**，而不是简单的一行业务字段映射。崩溃恢复时是把整棵 B+ 树的相关页都恢复到一致状态。
2. **INSERT 的回滚信息存在哪里？redo log 负责回滚吗？** redo log **不负责事务回滚**！InnoDB 回滚未提交的 INSERT 时，是靠 **undo log** 找到新插入记录的主键，然后去聚簇索引和二级索引里把这条记录物理删除（回滚删除又会写新的 redo log 来保障这次回滚操作的持久性）。核心口诀：**“redo log 保证提交的不丢，undo log 保证未提交的可滚”**。
3. **为什么 redo log 满之前必须先刷脏页？** redo log 是环形覆盖写的固定大小文件组（checkpoint 之前的旧日志会被新日志覆盖）。如果某个 LSN 之后对应的脏页还没刷到磁盘数据文件，而 redo 空间已写满需要覆盖这段日志，就绝不能让覆盖发生，必须触发后台刷脏推进 checkpoint，否则一旦宕机将永远无法恢复这部分修改。
4. **redo log 在事务执行中途会刷盘吗？** 会的！并不是只有 commit 才刷 redo：当事务很大或执行时间很长，redo log buffer 写满一定比例（或达到阈值）时会提前把部分 redo 写入磁盘文件（先 write 到 OS 缓存或刷盘），mtr 在特定场景下也可能提前 flush；因此 prepare 阶段之后的事务在 binlog 写入前 redo 已经完整落盘。
5. **直接执行 `INSERT` 后立刻 `kill -9` mysqld，重启后能看到这条数据吗？** 如果 `COMMIT` 已经返回成功（在双 1 配置下），重启后 redo log 重放一定能看到；如果 `INSERT` 语句本身执行完了但**还没执行 `COMMIT`**（非 autocommit），此时崩溃，即使 redo log 里有插入页的修改日志，重启恢复重放后仍会因没有 commit 标记（或处于 prepare 未提交）而通过 undo log 将其回滚，客户端查不到这条记录。
