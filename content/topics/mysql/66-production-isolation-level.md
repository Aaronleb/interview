---
title: "你们生产环境的 MySQL 中使用了什么事务隔离级别？为什么？"
order: 66
difficulty: "中等"
frequency: "高频"
summary: "剖析生产环境选用 RC 或 RR 的真实考量、间隙锁代价与主从 binlog 兼容性。"
---

## 核心结论

这道题是典型的生产场景开放题，**不能背一句“默认 RR”就结束**。业界真实情况是两种都有：**MySQL 官方默认（InnoDB 原生默认）是 REPEATABLE READ（RR，可重复读）**，很多金融级、对一致性敏感或沿用默认配置的团队直接用它；而**大量互联网大厂（包括阿里巴巴部分核心数据库规范、美团/字节等众多技术团队）在生产环境显式把隔离级别设置为 READ COMMITTED（RC，读已提交）**。推荐回答框架：**“我们生产使用的是 RC（或 RR，结合自己团队选择并给出扎实理由）。选择它的核心理由是……”**。选 RC 的核心理由是：事务内每次快照读都能读到其他事务最新已提交的数据（满足绝大多数业务直觉）、**没有间隙锁（Gap Lock）/Next-Key Lock（除唯一性检查和外键约束等少数特殊情况外）**，极大降低并发死锁和锁冲突概率、行锁释放更干净（MySQL 官方 bug 修复逻辑在 RC 下对不匹配记录提前释放锁，RR 下未提交事务扫描到的无关行也会持有锁直到提交），同时 binlog 采用 `ROW` 格式后，RC 并不存在早期 `STATEMENT` 格式下主从不一致的问题。选 RR 的核心理由是：严格保证同一事务内多次普通 SELECT 快照一致，防止幻读（MVCC + Next-Key Lock 防当前读幻读），适合对事务内一致性视图要求极高且不能由应用层保证的场景。

## 底层原理 / 机制

### 1. 四种隔离级别与 InnoDB 锁/MVCC 实现回顾

| 隔离级别 | 脏读 | 不可重复读 | 幻读（理论 SQL 标准定义） | InnoDB 主要实现机制 |
| --- | --- | --- | --- | --- |
| READ UNCOMMITTED (RU) | 可能 | 可能 | 可能 | 直接读最新数据页，不加共享锁 |
| READ COMMITTED (RC) | 不可能 | 可能 | 可能 | 每条 SELECT 语句开始时生成新的 Read View（快照读）；当前读加记录锁（Record Lock） |
| REPEATABLE READ (RR) | 不可能 | 不可能 | 普通快照读被 MVCC 防止；当前读由 Next-Key Lock 防止（SQL 标准下基本解决） | 事务第一次快照读生成 Read View 并复用整个事务；当前读加 Next-Key Lock（记录锁 + 间隙锁） |
| SERIALIZABLE | 不可能 | 不可能 | 不可能 | 普通 SELECT 自动转为 `SELECT ... FOR SHARE` 加锁读，完全串行化 |

关键点：InnoDB 在 RR 下通过 **MVCC（Read View + undo 版本链）**保证普通 SELECT 的快照读不发生不可重复读和幻读（看到的事务开始时的数据视图）；通过 **Next-Key Lock（临键锁）**保证加锁读（`SELECT ... FOR UPDATE` / `LOCK IN SHARE MODE` / `UPDATE` / `DELETE`）不会插入幻影行。因此“InnoDB RR 下完全不存在幻读”这句话本身也不严谨——如果事务内先普通 SELECT 再 `SELECT ... FOR UPDATE`，后者是当前读能看到其他事务新插入的行，只是不会出现同一查询模式的幻影问题（面试时提一句很显功底，但也别过度抬杠）。

### 2. 为什么很多大厂生产选 RC？

1. **大幅减少间隙锁引发的并发冲突和死锁**：RR 下扫描非唯一索引范围做更新（如 `UPDATE t SET ... WHERE non_unique_col BETWEEN 10 AND 20`），会锁死整个区间（甚至往上开到 supremum 下一个负无穷边界的间隙），其他事务往间隙里插入一行完全不相干的记录都会被阻塞，业务一上量就大面积锁等待超时（`Lock wait timeout exceeded`）和死锁（`Deadlock found when trying to get lock`）。RC 下 UPDATE/DELETE 只锁定实际命中的行记录（Record Lock），不锁间隙（唯一性检查和外键约束场景例外），并发写入冲突率骤降。
2. **RC 释放无效行锁更及时**：InnoDB 在 RR 下用非索引条件 `WHERE status = 1` 扫描更新，会把扫过的所有行（哪怕最后 `status != 1` 不满足条件）都加上行锁，直到事务提交才释放；而在 RC 下（`innodb_locks_unsafe_for_binlog` 移除后由 RC 隔离级别天然赋予的行为），不满足条件的记录会在语句执行过程中**立即释放锁**（semi-consistent read 也只在 RC 下生效，减少 UPDATE 等待）。这极大降低了长事务中误锁无辜行的概率。
3. **业务语义更贴近直觉**：RR 下事务内第一次 SELECT 读的是旧快照，明明隔壁事务已经修改并提交了某行，本事务内普通 SELECT 还是旧值，很多 Java 开发者不理解 MVCC Read View 复用规则，容易写出“为什么刚 update 完查出来还是旧值/为什么别的线程改了没生效”的 bug（比如先 SELECT 校验再 UPDATE，RC 下读最新提交数据更符合多数开发者预期）。注意：RR 下直接 UPDATE 当前读之后，普通 SELECT 也是读不到当前读产生的最新版本之外的东西的，Read View 逻辑比想象复杂。
4. **ROW 格式 binlog 消除了 RC 历史包袱**：早期 MySQL 主从复制默认 `binlog_format = STATEMENT`，在 RC 下主库按提交顺序写 binlog，会出现“事务 A 先执行后提交，事务 B 后执行先提交”，B 的 SQL 先写到 binlog 里，从库重放时事务顺序与主库执行顺序不一致，导致从库少更新行，产生主从数据不一致！所以当年官方强推 RR 或混合格式。而现在所有生产环境 binlog 都是 **`binlog_format = ROW`**（记录行变更前后镜像，天然具有行级精确顺序），RC 配合 ROW 格式完全安全，主从一致性毫无问题（注意 RC 下 `INSERT ... SELECT` 等语句的锁行为与 ROW binlog 配合也是安全的，因为 binlog 记录的是确定的结果行）。

### 3. 为什么另一些团队生产坚持 RR？

1. **严格的事务内一致性读（Snapshot Isolation 效果）**：典型场景如金融对账、复杂报表、多次查询汇总校验——同一个事务里先查账户总额，再查明细流水，如果中途其他事务提交了新的流水（RC 下第二次查询能看到），两次结果对不上账。RR 下整个事务基于同一个一致性快照，读到的世界是一致的，不需要把隔离性推给应用层用“先加锁再查”或手动开多事务实现。
2. **减少当前读下的并发插入干扰**：当前读场景（如库存扣减 `SELECT ... FOR UPDATE` 后根据结果再插入记录）在 RR 下有 Next-Key Lock 保护，可以防止其他事务在选定区间内并发插入造成业务冲突。
3. **历史默认惯性 + 框架兼容性**：很多公司直接继承 RDS/云数据库默认参数（阿里云 RDS 很多默认配置模板也是 RC，AWS RDS 默认参数组是 RR，各有差异），团队对 RR 的 MVCC 特性更熟悉，中间件（如某些分库分表中间件、CDC 同步工具）默认假设或测试环境就是 RR，保持一致减少不确定性。

## 关键对比或 SQL 示例

| 对比维度 | READ COMMITTED (RC) | REPEATABLE READ (RR) |
| --- | --- | --- |
| Read View 生成时机 | 事务内**每一条 SELECT** 执行前生成新快照 | 事务内**第一次 SELECT** 生成快照并复用到提交（`START TRANSACTION WITH CONSISTENT SNAPSHOT` 则立即生成） |
| 不可重复读 | 存在（同一事务两次普通读结果可能不同） | 不存在（快照读保证可重复读） |
| 快照读幻读 | 可能出现（第二次快照读读到新插入行） | 普通快照读被 MVCC 解决 |
| 锁粒度（当前读） | 仅记录锁（Record Lock），基本无间隙锁 | Next-Key Lock（记录锁 + 间隙锁），区间加锁严格 |
| 不满足条件的行锁释放 | 扫描中提前释放未匹配行锁 | 持锁到事务提交，容易误伤无关行 |
| 并发度与死锁概率 | 高并发下锁冲突更少、死锁更少 | 范围更新/插入更容易互相阻塞、死锁 |
| 对 binlog 格式要求 | 必须配 `binlog_format = ROW`（或 MIXED）才保证主从一致 | STATEMENT / ROW / MIXED 均可较好工作 |
| 典型选择方 | 高并发互联网 OLTP（阿里 Java 开发手册推荐 RC 配套） | 强一致性多步读、金融对账、官方默认场景 |

```sql
-- 查看全局和当前会话的隔离级别
SELECT @@global.transaction_isolation, @@session.transaction_isolation;
-- MySQL 5.7 及更早版本变量名为 tx_isolation
-- SHOW VARIABLES LIKE 'transaction_isolation';

-- 查看当前 binlog 格式（使用 RC 强烈建议 ROW）
SHOW VARIABLES LIKE 'binlog_format';

-- 临时修改当前会话隔离级别（验证实验用）
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;

-- 在 my.cnf 配置文件中持久化推荐配置（改完需重启或设 GLOBAL 后新建连接生效）
-- [mysqld]
-- transaction_isolation = READ-COMMITTED
-- binlog_format = ROW

-- 实验：演示 RC 下提前释放不匹配行的锁（会话 A 与 会话 B）
-- 假设表 t 有索引 key(c)，非索引列 d
-- 会话 A: BEGIN; UPDATE t SET d = 10 WHERE d = 99;  -- 实际未命中 d=99
-- 会话 B: INSERT INTO t (c, d) VALUES (...);          -- 观察是否被阻塞
```

## 面试高频追问与避坑点

1. **面试时到底回答 RC 还是 RR？** 如果你在知名互联网公司工作或团队规范明确是 RC（阿里系手册明确规定“隔离级别推荐 RC”），回答 **RC** 并说出“ROW 格式 binlog 保证主从一致 + 减少间隙锁死锁 + 提前释放不匹配行锁”这套组合拳，最能打动面试官。如果你说 RR，就要准备好被追问“RR 间隙锁死锁怎么解决？为什么不改 RC？”，理由要扎实（比如对账业务依赖事务内一致性快照、变更隔离级别需要全量回归测试成本大）。**切忌说自己公司用 RU 或 SERIALIZABLE**，除非有极特殊理由。
2. **RC 下 binlog 用 STATEMENT 为什么主从不一致？** 除了提交顺序交叉导致更新丢失外，还有一种经典场景：`INSERT INTO t SELECT * FROM s WHERE ...` 在 RC 下只给查到的行加锁，若并发事务在插入过程中向 s 表插入新行并提交，主库不读它，但 Statement 格式复制到从库重放时 SQL 可能读到不同数据集。ROW 格式把主库实际插入的每一行结果直接写给从库，彻底规避此类问题。
3. **从 RR 切换到 RC 要注意什么兼容性问题？** 检查业务是否依赖“同一事务内多次普通 SELECT 结果一致”（如有，应改为显式加锁 `FOR UPDATE` 或使用同一事务内固定快照逻辑重构）；检查存储过程或复杂报表是否假设 RR；灰度发布逐步切流并监控锁等待（`information_schema.innodb_trx`、`performance_schema.data_locks`）和主从延迟。
4. **`semi-consistent read`（半一致性读）是什么？** 这是 InnoDB 在 RC（以及 `READ COMMITTED` 或 `innodb_locks_unsafe_for_binlog=1`）下 UPDATE/DELETE 优化：如果 UPDATE 发现要更新的行已经被别的事务加了锁，它会先读取该行的**已提交最新版本**（半一致性读），判断这行是否满足 WHERE 条件——如果不满足就直接跳过不等锁；如果满足才去等锁并应用最新版本更新。RR 下没有半一致性读，必须傻等锁拿到后再判断。
5. **MySQL 8.0 里 `transaction_isolation` 和 `tx_isolation` 的区别？** MySQL 5.7.20 引入 `transaction_isolation` 替代 `tx_isolation`，8.0 中 `tx_isolation` 已彻底移除。SQL 写 `SET SESSION TRANSACTION ISOLATION LEVEL ...` 最通用，查参数用 `@@transaction_isolation`。
