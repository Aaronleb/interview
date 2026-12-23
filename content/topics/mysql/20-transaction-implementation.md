---
title: "MySQL 是如何实现事务的？"
order: 20
difficulty: "困难"
frequency: "高频"
summary: "从 ACID 拆解事务实现：undo 保原子、redo 保持久、MVCC 保隔离。"
---

## 核心结论

在 InnoDB 中，事务的实现可以精确拆解为 **ACID 四大特性的底层支撑机制**：

- **原子性（Atomicity）**：靠 **undo log** 实现——事务执行中记录反向修改信息，回滚时逆序重放 undo 把数据恢复到事务前状态；
- **持久性（Durability）**：靠 **redo log + WAL（预写日志）** 实现——事务提交前 redo 落盘（配合 `innodb_flush_log_at_trx_commit=1`），脏数据页后续异步刷盘，宕机后重放 redo 恢复；
- **隔离性（Isolation）**：靠 **MVCC（多版本并发控制，底层依赖 undo 版本链 + ReadView）** 和 **锁机制（记录锁、间隙锁、Next-Key Lock、意向锁等）** 共同实现——普通快照读走 MVCC 不加行锁，当前读/写操作走锁互斥；
- **一致性（Consistency）**：是事务的最终目标，由**原子性、持久性、隔离性三者共同保障，加上数据库约束（主键、唯一、外键）与应用层逻辑正确性**共同完成。

而一次跨引擎层的完整提交动作，还必须通过 **Server 层 binlog 与 InnoDB redo log 的内部两阶段提交（2PC）** 保证崩溃恢复后不会主从不一致。

## 底层原理 / 机制

### 1. 事务的生命周期与状态

一个事务从 `BEGIN`（或 `START TRANSACTION`，autocommit=0 时首条 SQL 隐式开启）开始，经历活跃执行、预提交/提交或回滚。InnoDB 中每个事务有唯一事务 ID（`trx_id`，递增分配），事务对象维护其 undo log 链表、加锁链表（`lock_list`）以及修改的脏页集合等。

事务的隔离边界由 `autocommit` 参数和隔离级别控制（`transaction_isolation`，MySQL 8.0 名称，旧版本为 `tx_isolation`）。MySQL 默认隔离级别是 **REPEATABLE READ（可重复读，RR）**，通过 MVCC + Next-Key Lock 在很大程度上避免了幻读（标准 SQL 定义 RR 允许幻读，但 InnoDB 通过快照读 MVCC、当前读临键锁将幻读基本消除，仅在“快照读后自己更新他人已插入行”等混合场景下出现特殊可见现象）。

### 2. 原子性（Atomicity）：undo log 如何兜底回滚？

事务的不可分割性要求“要么全做，要么全不做”。执行 DML 前，InnoDB 先把受影响行的旧状态写入 undo log（在修改数据页之前先记录 undo，undo 本身的修改也由 redo 保护）：

- **INSERT**：undo 记录插入行的主键值，回滚时执行删除该行（实际是物理删除或标记清除回退）。若自增主键在回滚后不会回收重用（InnoDB 自增值生成后立即推进，即使回滚也不退回去），这是常见现象而非 bug。
- **DELETE**：undo 保存被删行的完整旧版本（带 `DB_TRX_ID`、`DB_ROLL_PTR` 隐藏列），回滚时撤销 `delete mark`（删除标记）恢复可见性。
- **UPDATE**：undo 保存修改前列的旧值（若更新了主键，则拆分为“删旧主键行 + 插新主键行”两步 undo），回滚时把旧值写回并生成新的 undo 版本（恢复过程的修改同样写 redo，保证回滚过程本身宕机也不丢）。

回滚不是把 redo 逆向执行（redo 是物理日志且可能已被刷成脏页落盘），而是**构造一组反向新操作**应用到当前页上，这样既简单又符合 MVCC 多版本共存规则。数据库崩溃恢复时，对未完成事务（`TRX_STATE_ACTIVE` 等未提交状态）统一走 rollback 流程，确保所有未提交事务原子撤销。

### 3. 持久性（Durability）：Buffer Pool、redo log 与 Doublewrite

如果每次 UPDATE 都立即随机写数据文件（.ibd），事务提交延迟会被随机磁盘 I/O 拖垮。InnoDB 的做法：

1. 修改先发生在 **Buffer Pool** 内存页上（产生脏页）。
2. 修改同时写入 **redo log buffer**，事务提交时写 redo 到磁盘并按参数 fsync（`innodb_flush_log_at_trx_commit=1`）。redo 是固定大小循环文件，顺序写吞吐极高。
3. **Checkpoint 机制**：后台刷脏页时（或 redo 写满需要覆盖旧空间前），必须把对应的脏页先刷回磁盘。脏页从 LSN 较小的点开始刷，checkpoint LSN 随之推进，旧 redo 空间才能安全循环复用。
4. **Doublewrite Buffer（双写缓冲）补充保护**：InnoDB 一次写脏页是 16KB，而 OS/磁盘扇区通常 512B 或 4KB 原子写，若刷页途中宕机可能造成“半写页（torn page）”。双写缓冲先把脏页顺序写入共享表空间的双写区（或独立双写文件）落盘，再写真正的数据页位置。若半写损坏，恢复时先拿双写区的完整页覆盖，再重放 redo。

### 4. 隔离性（Isolation）：MVCC 与锁的分工

隔离性要防止并发事务互相干扰，经典并发问题有**脏读、不可重复读、幻读**。InnoDB 给出两套武器：

- **MVCC（快照读 / Consistent Non-locking Read）**：普通 `SELECT`（不带 `FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`）不加行锁。它通过每行隐藏的 `DB_TRX_ID`（最近修改该版本的事务 ID）和 `DB_ROLL_PTR`（undo 链指针）找到修改历史，再用当前事务的 **ReadView**（包含活跃事务 ID 列表 `m_ids`、最小活跃事务 `min_trx_id`、下一个待分配事务 `max_trx_id`、创建者 `creator_trx_id`）判断哪个版本对当前快照可见。RC（读已提交）每次 SELECT 生成新 ReadView；RR 在事务第一次快照读时生成 ReadView 并复用到事务结束。因此 MVCC 让读写互不阻塞（读不阻塞写，写不阻塞读）。
- **锁机制（当前读与写操作）**：`UPDATE`、`DELETE`、`INSERT`、`SELECT ... FOR UPDATE`（排他锁 X）、`SELECT ... FOR SHARE`（共享锁 S，8.0 语法）属于当前读，会加行级锁。RR 级别下还会加 **Gap Lock（间隙锁）** 和 **Next-Key Lock（临键锁，记录本身 + 前面间隙的左开右闭区间）** 防止其他事务在范围内插入幻读行；表级有 **Intention Lock（意向锁 IS/IX）** 用于快速判断表上是否有行锁冲突，避免全表逐行扫描加锁检查。

### 5. 一致性（Consistency）与提交时的 2PC

一致性强调“事务执行前后，数据库从一个满足完整性约束的状态变到另一个满足约束的状态”。例如转账 A 减 100、B 加 100，总额不变：如果 A 扣了 B 没加（原子性破坏）就不一致；如果并发两个转账互相覆盖余额（隔离性破坏导致丢失更新）也不一致。因此一致性是 ACID 的目标，AID 是实现 C 的手段（外加应用代码逻辑本身正确、表约束生效）。

最后，事务提交时必须协调 redo 与 binlog（见 19 题两阶段提交细节）：写 redo prepare → 写 binlog 并 fsync → 写 redo commit。崩溃恢复时按 XID 对账，保证已提交事务“redo 有、binlog 有、数据页恢复后有、从库也能收到”。

## 关键对比或 SQL 示例

| ACID 特性 | 核心支撑机制 | 关键组件 / 参数 | 主要防住什么问题 |
| --- | --- | --- | --- |
| 原子性 A | undo log（反向逻辑操作 + 崩溃回滚） | undo 表空间、purge 线程 | 事务中途失败/回滚留下半拉子修改 |
| 持久性 D | redo log（WAL）+ checkpoint + Doublewrite | `innodb_flush_log_at_trx_commit`、双写缓冲 | 提交后宕机丢失内存脏页修改 |
| 隔离性 I（快照读） | MVCC（隐藏列 + undo 版本链 + ReadView） | 隔离级别 RR / RC | 脏读、不可重复读（不加锁读一致性快照） |
| 隔离性 I（当前读/写） | 行锁、Next-Key Lock、意向锁 | 锁系统、`innodb_lock_wait_timeout`（默认 50s） | 并发写写覆盖、当前读幻读、脏写 |
| 一致性 C | A + I + D + 约束 + 正确业务逻辑 | 唯一键/外键/CHECK、应用事务边界 | 转账不平账、数据约束破坏 |
| 跨日志一致 | 内部两阶段提交（2PC） | `sync_binlog`、XID | 宕机导致 redo 与 binlog 不一致（主从分叉） |

```sql
-- 查看当前事务隔离级别与 autocommit（8.0 推荐写法）
SELECT @@transaction_isolation, @@autocommit;

-- 设置当前会话隔离级别（RC / RR / SERIALIZABLE / READ UNCOMMITTED）
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;

-- 典型转账事务：两个写操作要么同时生效，要么同时回滚
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
-- 在应用层检查受影响行数（若余额不足 affected_rows = 0 应抛异常回滚）
UPDATE account SET balance = balance + 100 WHERE id = 2;
COMMIT;

-- 当前读加锁演示：RR 下不仅锁命中行，还可能对区间加 Next-Key Lock 防并发插入
SELECT * FROM account WHERE id BETWEEN 10 AND 20 FOR UPDATE;

-- 查看当前运行中的事务、锁等待（8.0 推荐 performance_schema / sys）
SELECT * FROM information_schema.innodb_trx\G
SELECT * FROM performance_schema.data_lock_waits\G   -- 8.0 视图（5.7 为 information_schema.innodb_lock_waits）
```

## 面试高频追问与避坑点

1. **“undo log 保证原子性、redo log 保证持久性”这句话完整吗？** 方向对，但面试答深一点要补充：**它们彼此都依赖对方**——undo log 页本身的修改也写 redo log，回滚产生的补偿修改同样写 redo，否则回滚到一半宕机，重启后 undo 页自己都丢了原子性就无从谈起；而 redo 里记录的未提交事务最终要回滚也必须借助 undo。二者配合才撑起事务。
2. **普通 SELECT 在 RR 下完全不加任何锁吗？** 不是“完全不加锁”，而是**不加行级 S 锁（记录锁）**，不需要等写事务的行 X 锁。但它仍会加**表级意向共享锁（IS）**或元数据锁（MDL，所有访问表的语句都会加 MDL 防止表结构在查询期间被 DDL 改掉），MVCC 只是避免了行级读写互斥。
3. **可重复读（RR）完全解决了幻读吗？** 在纯快照读场景下解决了（第一次快照生成 ReadView 后不再变）；在纯当前读（如全程 `SELECT ... FOR UPDATE` + 区间加锁）下通过 Next-Key Lock 也解决了。但**混合场景**有经典陷阱：事务 T1 先快照读（生成 ReadView），随后另一个事务插入一行并提交，T1 接着执行不带条件的 `UPDATE t SET a = 1`（当前读，能看到并锁住最新插入的行），紧接着 T1 再做一次 `SELECT *`（复用老 ReadView 看不到自己刚 update 的别人插入的那行？实际快照读按行可见性判断：那行被自己改了 `DB_TRX_ID` 变成自己事务 ID 可见，于是“幻行”出现）。所以表述为“InnoDB 通过 MVCC + Next-Key Lock 避免了通常意义上的幻读，但极端读写混合下仍有特殊可见性现象”最严谨。
4. **隔离级别 SERIALIZABLE 在 InnoDB 里做了什么？** 它把普通快照读 `SELECT` 自动转换成加共享锁的当前读 `SELECT ... FOR SHARE`（共享锁），读写互斥，完全靠锁串行化，MVCC 普通快照读优势消失，并发性能最低。
5. **`innodb_flush_log_at_trx_commit=0/2` 时持久性还成立吗？** 严格意义上“持久性”需要配置 `1` + `sync_binlog=1` 且硬件缓存有掉电保护。设 `0` 或 `2` 时，MySQL 进程崩溃（非机器宕机，OS 还在）数据不丢（已在 OS page cache）；但若**操作系统宕机或机器掉电**，最近 1 秒左右未 fsync 的 redo 可能丢失，此时是“性能换部分持久性”的取舍。
