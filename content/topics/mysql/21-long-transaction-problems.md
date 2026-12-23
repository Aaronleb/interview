---
title: "MySQL 中长事务可能会导致哪些问题？"
order: 21
difficulty: "中等"
frequency: "高频"
summary: "解析长事务对 undo 膨胀、MVCC 版本链、行锁阻塞、MDL 与复制的影响及排查方法。"
---

## 核心结论

长事务（Long-Running Transaction，指开启后长时间不提交也不回滚的事务）是 MySQL 生产环境故障的头号元凶之一。它最核心、最具破坏力的连锁反应是：**事务一直持有未提交的视图/锁，导致 InnoDB 无法 purge（清理）它之后产生的 undo log 历史版本**，从而引发 **undo 表空间无限膨胀、磁盘打满、MVCC 版本链变长拖慢全库快照读**；同时如果事务执行过 DML，还会**长时间持有行锁/间隙锁**，阻塞其他事务写操作甚至引发死锁超时与连接池耗尽；若事务执行过表操作还会**持有 MDL（元数据锁）阻塞 DDL 变更并连坐阻塞后续所有查询**。因此生产中要坚决避免大事务、事务内调用外部接口、事务中做批处理循环等写法。

## 底层原理 / 机制

### 1. 最大元凶：ReadView 不释放 → purge 受阻 → undo 膨胀与版本链变长

- **原理链**：InnoDB 在 REPEATABLE READ 级别下，事务第一次快照读时会创建一个 **ReadView**（一致性视图），在事务提交/回滚前一直持有。purge 线程清理 undo log 旧版本的安全前提是：**没有任何一个活跃事务的 ReadView 还可能看到这些旧版本**。
- 一旦存在一个持续几小时不提交的老事务（哪怕它只是一个只读事务 `BEGIN; SELECT ...` 后挂起，或者一个读写事务更新过几行后忘了提交），它的 ReadView 里记录的“最小活跃事务 ID（`min_trx_id`）”就一直停留在老位置。在它之后提交的几百万、几千万个事务产生的 undo 旧版本，因为“可能有老事务会读到”，purge 线程**一律不敢清理**。
- **严重后果**：
  1. **undo 表空间暴涨**：所有更新累积的历史版本都堆在 undo 表空间中，导致磁盘空间持续被吃光（磁盘满后 MySQL 直接崩溃或无法写入）。
  2. **History List Length（历史版本链长度）飙升**：查看 `SHOW ENGINE INNODB STATUS` 的 `TRANSACTIONS` 段能看到 `History list length` 数值不断上升。
  3. **全库 SELECT 性能劣化**：因为其他正常查询的快照读在遍历某行记录的 undo 版本链时，链上挂着成千上万本可清理却未清理的历史版本，可见性判断要逐个跳过旧版本，CPU 消耗暴增，原本毫秒级的查询变成秒级甚至全库慢查询飙升。

### 2. 锁资源长期持有：行锁、间隙锁与 MDL 阻塞

- **行锁 / Next-Key Lock 阻塞**：长事务中执行过 `UPDATE` / `DELETE` / `SELECT ... FOR UPDATE`，在行上持有的 X 锁（或间隙锁）必须到 `COMMIT`/`ROLLBACK` 才释放。其他事务想更新相同行（或插入间隙锁覆盖的范围）只能排队等待，直到超过 `innodb_lock_wait_timeout`（默认 50 秒）报 `Lock wait timeout exceeded`。在高并发下，大量线程堆积在锁等待上，连接数迅速打满（`max_connections` 耗尽），业务雪崩。
- **MDL（Metadata Lock，元数据锁）阻塞连坐**：只要事务对表执行过 SELECT 或 DML，就会持有该表的共享元数据锁（MDL 直到**事务结束**才释放，不只是语句结束！这是 autocommit=1 用户也常踩的坑：显式 `BEGIN` 后 `SELECT` 一下表再放着不动）。此时 DBA 执行 `ALTER TABLE` 加字段，需要 MDL 排他锁，会被该长事务阻塞；而一旦 DDL 进入等待 MDL 队列，MySQL 的 MDL 排队机制会**让后续所有访问该表的新 SELECT / INSERT 也排在 DDL 后面一起阻塞**——一张核心表整个库所有请求卡死。

### 3. 大事务本身带来的提交与复制灾难

长事务通常伴随着“大事务”（处理了几十万上百万行数据）：

- **主从复制延迟飙升**：MySQL binlog 默认是在事务提交时才一次性写入 binlog 并传输给从库的（并不是边执行边发给从库）。一个执行了 30 分钟的大事务提交后，binlog 瞬间暴增，从库收到后默认单 SQL 线程（或即便并行复制也需按事务依赖）重放这个巨型事务又要花同样量级的时间，导致主从延迟瞬间拉大几十分钟。
- **回滚代价与内存压力**：大事务若出错回滚，回滚所花时间通常和正向执行相当甚至更长，期间一直持有锁。事务私有 binlog cache 过大（超过 `binlog_cache_size`）会写临时磁盘文件，增大磁盘 I/O 压力。
- **持久化参数误用叠加风险**：如果在长事务期间又叠加脏页大量产生，redo 与 checkpoint 压力增大，吞吐抖动明显。
- **连接资源占用与监控报警**：数据库连接被占用不归还，业务连接池耗尽后请求超时；同时增加主库故障切换时 binlog 位点核对与数据追平的复杂度。

## 关键对比或 SQL 示例

| 问题表现 | 根因链路 | 如何观察 | 短期止血手段 |
| --- | --- | --- | --- |
| undo 表空间/磁盘持续上涨 | 老事务 ReadView 阻止 purge | `History list length` 持续增长、`innodb_trx` 有极老事务 | `KILL` 掉持有老视图的会话（回滚只读事务极快，回滚写大事务较慢） |
| 全库普通 SELECT 突然变慢 | undo 版本链过长，快照可见性遍历成本飙升 | 慢查询日志中非写表查询也变慢 | 终止长事务让 purge 追赶（后台清理需一定时间） |
| 大量 Lock wait timeout | 长事务未释放行锁/间隙锁 | `data_lock_waits`、`information_schema.innodb_trx` | 终止阻塞源事务（源头 trx_mysql_thread_id） |
| 某表所有 SQL 卡死 | 长事务持有 MDL → DDL 等待 → 新查询排队 | `SHOW PROCESSLIST` 大量 `Waiting for table metadata lock` | 立即终止长事务，并视情况终止卡住的 ALTER DDL |
| 主从延迟突然从 0 飙到几千秒 | 大事务提交后一次性传输并在从库重放 | `Seconds_Behind_Master` 突增、从库在重放单一大事务 | 优化业务拆小事务（事前预防），应急可考虑跳过或加速重放（需谨慎） |

```sql
-- 1. 查询当前活跃且持续时间很长的事务（按运行秒数倒序）
SELECT
    trx_id,
    trx_state,
    trx_started,
    TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS duration_sec,
    trx_mysql_thread_id,             -- 对应 processlist 的 Id，即 KILL 的目标 ID
    trx_rows_locked,
    trx_rows_modified,
    LEFT(trx_query, 100) AS sql_text
FROM information_schema.innodb_trx
ORDER BY trx_started ASC
LIMIT 20;

-- 2. 查看 InnoDB 历史链表长度（History List Length）
SHOW ENGINE INNODB STATUS\G
-- 在输出 TRANSACTIONS 部分查看 History list length；也可通过 INNODB_METRICS 指标观察：
-- SET GLOBAL innodb_monitor_enable = 'trx_rseg_history_len';
SELECT name, count FROM information_schema.INNODB_METRICS WHERE name = 'trx_rseg_history_len';

-- 3. 查看锁阻塞与被阻塞关系（sys.innodb_lock_waits 视图，MySQL 5.7+ / 8.0 均内置）
SELECT
    waiting_pid,              -- 被阻塞会话的 processlist Id
    blocking_pid,             -- 阻塞源会话的 processlist Id
    wait_age_secs,
    locked_table,
    LEFT(blocking_query, 80) AS blocking_sql
FROM sys.innodb_lock_waits
ORDER BY wait_age_secs DESC;

-- 4. 结合 performance_schema 查看线程正在执行的语句与 MDL 状态
SELECT * FROM performance_schema.metadata_locks WHERE lock_status = 'PENDING'\G

-- 5. 应急终止问题事务对应连接（注意：大写事务回滚本身也需要时间）
KILL 123456;
```

## 面试高频追问与避坑点

1. **一个只执行了 `SELECT`（普通快照读）的长事务，也会阻止 undo purge 吗？** **会！** 这是面试最常考的反转题。很多人以为“只读事务没改数据所以不碍事”，但在 RR 级别下它生成的 ReadView 只要还没关闭（事务未提交），purge 就不能清理该视图之后提交事务产生的旧版本，照样引发 undo 膨胀。RC 级别虽然每次 SELECT 重新建 ReadView，但如果只读事务卡在一次慢查询执行中（视图还在），或 RR 事务挂起，依然会卡住清理。
2. **长事务结束（提交）后，膨胀的 undo 表空间会自动缩小还给操作系统吗？** 通常**不会自动缩文件**。purge 线程会把旧版本逻辑清理掉，undo 表空间内部空间变成可复用状态，后续新事务 undo 会复用这些空闲页，`History list length` 会下降；但已分配的磁盘文件（如 `undo_001`）大小一般不会自动缩回（除非重启 MySQL 或专门配置并执行 undo 表空间截断 `innodb_undo_log_truncate` / undo truncate 机制，且前提是空间使用率低于阈值触发截断）。所以排查磁盘占用要分清“文件物理大小没缩”和“内部空间仍在膨胀”。
3. **自动提交（`autocommit=1`）下也会有长事务吗？** 会。比如单次 `UPDATE` 一条 SQL 本身要跑几十分钟（大事务即长事务），或者 JDBC 连接配置了 `autoCommit=false` 而应用代码执行完 SQL 忘记 `commit()`，或者 Spring `@Transactional` 方法里包含慢 RPC 调用导致事务迟迟不返回。
4. **如何在业务代码层面预防长事务？** ① 把事务范围缩到最小，只在事务里写 DB 操作，把 RPC 调用、HTTP 请求、消息发送、复杂文件处理移到事务外；② 大批量数据修改拆分成小批次（每批几百到几千行按主键区间分批更新，批间短暂 sleep 或单独提交）；③ 设置合适的 `innodb_lock_wait_timeout`（OLTP 可适当调小如 5–10 秒快速失败，避免雪崩，但不能根治问题）；④ 监控系统定期巡检 `innodb_trx` 中运行超过 N 秒的事务并报警。
5. **`KILL` 一个正在执行大写入长事务的连接后，为什么事务还没立刻消失？** `KILL` 只是给连接标记终止信号并发起事务回滚；**回滚过程本身也是一个事务**，它同样要把所有 undo 记录重放反向操作并写 redo，回滚 1000 万行修改可能也要十几分钟，回滚完成前该事务仍占用锁和 undo 链。因此“少做大事务”比事后 KILL 有效得多。
