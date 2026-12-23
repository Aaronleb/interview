---
title: "MySQL 中如果发生死锁应该如何解决？"
order: 30
difficulty: "中等"
frequency: "高频"
summary: "讲透 InnoDB 死锁检测与回滚机制、线上应急排查命令及重试与预防死锁的工程方案。"
---

## 核心结论

处理 MySQL 死锁要分**“引擎自动处理、线上应急止血、业务代码容错、根因长期预防”**四层来回答。InnoDB 默认开启死锁自动检测（`innodb_deadlock_detect = ON`），检测到循环等待后会**自动选择回滚“代价最小”的事务**（通常是修改/undo 行数最少的小事务），让其他事务继续执行，并向被回滚方报错（错误码 `1213`，SQLSTATE `40001`）。线上应急时，通过 `SHOW ENGINE INNODB STATUS`（`LATEST DETECTED DEADLOCK` 段）、`performance_schema.data_locks` / `data_lock_waits` 或 `sys.innodb_lock_waits` 找到持有锁不放的源头会话，必要时执行 `KILL <connection_id>` 终止阻塞源头。**但 InnoDB 自动回滚只能兜底，业务层必须对 1213 错误做事务级重试，长期则必须靠固定加锁顺序、缩短事务、缩小加锁范围（好索引、降低隔离级别）来根治。**

## 底层原理 / 机制

### 1. 死锁是怎么形成的？

产生死锁必须同时满足四个必要条件：**互斥（资源独占）、占有且等待（拿着资源 A 等 B）、不可剥夺（别人不能抢你的锁）、循环等待（形成环路）**。在 MySQL InnoDB 中常见的死锁场景包括：

- **经典交叉更新（多表/多行加锁顺序不一致）**：事务 T1 先更新 id=1 再更新 id=2，事务 T2 同时先更新 id=2 再更新 id=1。两者各持有一把 X 锁并等待对方释放另一把锁，形成标准的环 A→B→A。
- **Gap Lock 与 Insert Intention Lock 冲突（RR 特有，极具 MySQL 特色）**：表中有 id=10 和 id=20，T1 执行 `SELECT * FROM t WHERE id = 15 FOR UPDATE`（未命中，锁住间隙 `(10,20)`），T2 也执行同样的 `SELECT ... WHERE id = 15 FOR UPDATE`（Gap Lock 互相兼容，T2 加锁成功！）。接着 T1 执行 `INSERT INTO t (id) VALUES (16)`，需要插入意向锁而被 T2 的 Gap Lock 阻塞；此时 T2 也执行 `INSERT INTO t (id) VALUES (17)`，被 T1 的 Gap Lock 阻塞——**双方互相持有对方插入所需的间隙锁，循环等待瞬间成立**。
- **唯一索引并发 INSERT 冲突检测死锁**：两个并发事务同时向唯一索引插入相同 key。T1 先插入成功（未提交），T2 插入同样 key 做唯一性冲突检测时会被 T1 的 X 锁阻塞（或者转入获取 S 锁等待）。若此时 T1 还尝试插入另一条与 T2 冲突的行，或对已有冲突记录加 X 锁，容易形成 S 锁与 X 锁升级/互等死锁。同理 `INSERT ... ON DUPLICATE KEY UPDATE` 和 `REPLACE INTO` 在并发唯一键冲突时也属于死锁高发语句。

### 2. InnoDB 死锁检测机制（必须掌握的三个核心参数/细节）

- **`innodb_deadlock_detect`（默认 `ON`）**：InnoDB 维护一张事务等待图（Wait-for Graph），当事务请求锁需要排队时，会执行深度优先搜索（DFS）检查是否出现环。高并发极端压测场景下（例如成千上万事务同时抢锁，DFS 搜索本身非常耗 CPU），DBA 有时会调大事务并发排队阈值或关闭自动检测（关闭后只能靠锁等待超时解开，线上非特殊调优不建议乱关）。
- **回滚策略（Victim 选择）**：InnoDB 不会随便杀最新来的事务，而是选择**“回滚代价最小”的事务**作为牺牲者——内部通过 `trx_weight_ge()` 比较事务修改和删除的行数（undo 规模），优先回滚**事务体量小、已经做的修改少**的事务。被选中回滚的事务会**回滚整个事务（Rollback 整个 trx）**并收到 `ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction`。
- **死锁检测 vs 锁等待超时（极高频混淆坑点）**：`innodb_lock_wait_timeout`（默认 50 秒）是**锁等待超时**，不是死锁检测！如果事务只是锁等待没形成环（比如对方单纯事务太长不提交），等满 50 秒后报错 `ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction`。最关键的坑在于：**1205 超时默认只回滚引发超时的那最后一条 SQL 语句，不会回滚整个事务**（因为 `innodb_rollback_on_timeout` 默认为 `OFF`）！这会导致事务处于“前面几条 SQL 生效、中间一条失败回滚、事务还没结束”的中间不一致状态，业务层如果不显式 `ROLLBACK` 而直接 `COMMIT`，就会提交残缺数据。而 1213 死锁被牺牲者是**整个事务回滚**的。

### 3. 线上发生死锁或锁阻塞时的排查步骤

1. **看死锁详情日志**：执行 `SHOW ENGINE INNODB STATUS\G`，查看 `LATEST DETECTED DEADLOCK` 部分。能看到两个事务各自正在执行的 SQL、持有什么锁（`RECORD LOCKS space id ... index ...`）、在等待什么锁（`WAITING FOR THIS LOCK TO BE GRANTED`），以及最后被回滚的事务编号。**注意**：这里只保留最近一次死锁（部分低版本还有记录长度截断），如果应用报错频繁，仅靠它可能抓不全，需要配合 `innodb_print_all_deadlocks = ON`（开启后把每次死锁详情都打到 MySQL error log 里，便于事后溯源，高并发开启日志量大需评估）。
2. **查实时锁等待关系（死锁没形成环只是严重阻塞时更有用）**：
   - MySQL 8.0：直接查 `sys.innodb_lock_waits` 视图，里面有 `blocking_pid`（阻塞别人会话的连接 ID）、`blocking_query`、`wait_age`（已等待秒数）以及贴心的 `sql_kill_blocking_connection` 字段（直接给出 KILL 语句）。底层依赖 `performance_schema.data_locks`（谁持锁、谁等锁，注意 8.0 弃用/移除了旧 `information_schema.INNODB_LOCKS`）和 `performance_schema.data_lock_waits`。
   - MySQL 5.7：查 `information_schema.INNODB_TRX`（看事务开始时间 `trx_started`、正在执行的 SQL `trx_query`）和 `INNODB_LOCK_WAITS`（8.0 中该表仍保留兼容视图）。
3. **应急终止会话**：确认哪个长事务或源头会话占着锁不动（比如业务代码开了事务等第三方接口响应、脚本跑批忘了提交），执行 `KILL <connection_id>`。注意 `KILL` 杀的是 MySQL **连接 ID（processlist 里的 Id）**，不是 `INNODB_TRX` 里的 `trx_mysql_thread_id`（虽然两者通常相等，但建议直接从 `performance_schema.threads` 或 `SHOW PROCESSLIST` 核对）。KILL 后 InnoDB 回滚该事务释放所有锁，业务瞬间恢复。不要用 `KILL QUERY` 去杀纯锁等待的查询——`KILL QUERY` 只中断当前 SQL 语句而不中断连接和事务，锁仍然被该事务的其他未提交语句持有，可能解不了锁！

### 4. 业务层与架构层长期治理

- **应用层捕获 1213 自动重试（标配）**：捕获 `DeadlockLoserDataAccessException`（Spring）或错误码 1213，在**当前事务外部**开启全新事务整体重放（保证业务幂等，最多重试 3~5 次并加随机抖动退避，避免无限重试打垮库）。千万不要只重试那一条失败的 SQL，因为 1213 已把之前整个事务的修改全回滚了！同理，如果业务代码捕获 1205（锁超时）后想继续用该事务，必须极其小心只回滚单语句带来的不一致，稳妥做法是捕获 1205 后直接显式回滚整个事务再重试。
- **固定资源访问顺序**：多行/多表更新统一按主键 ID 排序后再依次更新或加锁（例如订单明细批量扣款先 `ORDER BY sku_id FOR UPDATE` 或代码先排序好 `sku_id` 再循环 UPDATE）。只要所有事务都以相同的拓扑顺序申请锁，就不可能形成环路，这是消除死锁最硬核有效的手段。
- **缩小加锁范围与减少扫描**：所有 `UPDATE/DELETE/FOR UPDATE` 必须走精准索引。`WHERE` 不走索引导致全表扫描时，RR 下会把大量无关行和间隙都锁住，死锁概率呈指数级放大。高频高并发场景下评估将隔离级别从 RR 降为 RC，消除 Gap Lock，可大幅减少锁冲突与死锁（前提：业务不依赖 RR 语义且 binlog 为 ROW 格式）。
- **缩短事务生命周期、去大事务**：严禁在事务内部发起 RPC 调用、HTTP 请求、文件上传或 sleep。把非 DB 逻辑挪到事务外执行，事务内只做纯粹的 DB 读写并立即提交。合理控制批量操作大小，超大事务拆成小批提交。
- **热点竞争特殊治理**：对于单点秒杀库存、热点账户这类单行竞争，加锁顺序一致也无法消除串行等待（只是不会死锁），可采用库存分桶（把 1 行库存拆成 100 个子库存行分散热点）、应用本地限流排队、消息队列串行消费落库或 Redis 预扣 + 异步落库等方式削峰。

## 关键对比或 SQL 示例

| 对比维度 | 死锁（Deadlock，错误码 1213） | 锁等待超时（Lock Wait Timeout，错误码 1205） |
| --- | --- | --- |
| 形成原因 | 多个事务互相持有对方需要的锁，形成循环等待环 | 只是对方事务持锁太久没释放，本事务单纯排队等超时，不一定有环 |
| 触发时机 | 通常**立即检测发现并触发**（毫秒级），不用等 50 秒 | 等待时间超过 `innodb_lock_wait_timeout`（默认 50 秒）才触发 |
| InnoDB 处理方式 | 自动回滚牺牲者（通常修改行数最少的）事务 | 默认**只回滚超时的那一条 SQL 语句**，事务本身仍存活 |
| 对业务事务的影响 | 整个事务被引擎回滚，应用必须整体重试事务 | 若业务不处理直接 COMMIT，会提交残缺事务（数据不一致风险极高） |
| 如何开启/配置 | `innodb_deadlock_detect=ON`；`innodb_print_all_deadlocks` 记录全量日志 | 修改 `innodb_lock_wait_timeout`；`innodb_rollback_on_timeout=ON` 可改为超时回滚全事务 |

```sql
-- 1. 查看死锁与超时相关核心参数
SHOW VARIABLES LIKE 'innodb_deadlock_detect';
SHOW VARIABLES LIKE 'innodb_lock_wait_timeout';
SHOW VARIABLES LIKE 'innodb_rollback_on_timeout';

-- 开启记录所有死锁到 error log（全局动态生效，需 DBA 评估日志量）
SET GLOBAL innodb_print_all_deadlocks = ON;

-- 2. 查看最近一次死锁详情（重点关注 LATEST DETECTED DEADLOCK 段落）
SHOW ENGINE INNODB STATUS;

-- 3. MySQL 8.0 实时查看锁等待与阻塞会话（推荐 DBA 工具视图）
SELECT
    wait_started,
    wait_age_secs,
    locked_table,
    locked_index,
    waiting_pid,
    waiting_query,
    blocking_pid,
    blocking_query,
    sql_kill_blocking_connection
FROM sys.innodb_lock_waits;

-- 查看当前所有 InnoDB 活跃事务及持有时长
SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id, trx_rows_locked, trx_query
FROM information_schema.INNODB_TRX;

-- 4. 应急杀掉阻塞源头会话（ID 来自 processlist 或上面的 pid，谨慎核对后执行）
KILL 12345;

-- 5. 复现经典交叉死锁示例（主键表 t 含 id=1, id=2）：
-- 会话 A：                        -- 会话 B：
BEGIN;                             BEGIN;
UPDATE t SET v=v+1 WHERE id=1;     UPDATE t SET v=v+1 WHERE id=2;
UPDATE t SET v=v+1 WHERE id=2;  --> 此时阻塞
                                   UPDATE t SET v=v+1 WHERE id=1; --> 立即触发死锁 1213，一方被整体回滚！
-- 预防方式：两个会话都统一先更新 id=1 再更新 id=2（或按主键排序批量 IN 更新）。
```

## 面试高频追问与避坑点

1. **MySQL 死锁了数据库会直接挂掉或者一直卡死吗？** 正常情况下不会。默认开启 `innodb_deadlock_detect` 时，InnoDB 在加锁等待发生时就检测出了环，毫秒级主动回滚一个牺牲事务，业务侧收到 1213 报错，其他事务继续跑。真正危险的是**没形成环的长事务持锁阻塞**（只能等 `innodb_lock_wait_timeout` 或人工 KILL），以及应用层**没有捕获 1213 做重试**导致正常业务直接报错丢单。
2. **`innodb_lock_wait_timeout` 超时和死锁回滚的区别一句话怎么说？** 一句话背下来：“**1213 死锁回滚整个事务，1205 锁超时默认只回滚一条 SQL（`innodb_rollback_on_timeout` 默认 OFF），所以 1205 之后不手动 ROLLBACK 就可能提交脏半截事务**”。这几乎是区分初中级与高级开发的分水岭。
3. **怎么定位没有死锁、但一直锁等待超时的 SQL？** 死锁日志里不会有它（因为没成环）。用 `SHOW FULL PROCESSLIST`（找 `State` 为 `updating`/`executing` 且 `Time` 很大的会话，或者 Info 里 SQL 卡住很久的会话）、`sys.innodb_lock_waits`（直接看 blocking_pid）以及开启慢查询日志把 `long_query_time` 调小。还要查元数据锁阻塞：如果会话 `State` 显示 `Waiting for table metadata lock`，说明不是行锁问题而是 DDL 或长事务持有了表的 MDL 锁，去 `sys.schema_table_lock_waits`（或 performance_schema.metadata_locks）查。
4. **减少锁粒度一定能避免死锁吗？** 不能绝对保证。加锁顺序颠倒的两个事务哪怕只各锁一行（最小粒度 Record Lock），照样交叉死锁（上面 UPDATE id=1/id=2 的例子就是纯记录锁死锁）。减小锁粒度只能降低死锁的**概率和波及面**，而**固定加锁顺序**才能从拓扑结构上根绝多资源交叉死锁。
5. **把死锁事务重试 100 次能解决问题吗？** 不能，反而加重灾难。如果根因是热点行大事务长时间持锁或固定顺序颠倒，重试 100 次意味着同一个大事务在库里执行了 100 遍业务前段 SQL、回滚了 100 遍，innodb undo 膨胀、CPU 打满、其他事务跟着饿死。重试必须限制次数（如 3 次）、加随机退避（如 10ms/30ms/80ms + 随机抖动），连续失败应快速失败并告警或落异常队列补偿，同时推动 DBA 从慢 SQL 和事务结构层面根治。
