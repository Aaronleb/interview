---
title: "MySQL 中的事务隔离级别有哪些？"
order: 25
difficulty: "简单"
frequency: "高频"
summary: "梳理 MySQL 四种标准事务隔离级别、对应并发问题、InnoDB 底层实现差异及查看设置方法。"
---

## 核心结论

SQL 标准定义了四种事务隔离级别，由低到高分别是：**读未提交（READ UNCOMMITTED）、读已提交（READ COMMITTED）、可重复读（REPEATABLE READ）、串行化（SERIALIZABLE）**。级别越低，并发性能越高，但越容易出现脏读、不可重复读、幻读等一致性问题；级别越高，隔离性越强，但加锁与同步开销越大。InnoDB 默认使用 **REPEATABLE READ（RR）**，并通过 MVCC（快照读）和 Next-Key Lock（当前读加间隙锁）在大部分场景下避免了幻读，使 RR 在 InnoDB 中实际接近 SQL 标准里串行化的读一致性效果，同时保持较高并发度。

## 底层原理 / 机制

### 1. 四种隔离级别详解

- **READ UNCOMMITTED（读未提交，RU）**：一个事务可以读取另一个事务尚未提交但已经修改的数据，因此会发生**脏读**，也不可避免地存在不可重复读和幻读。在 InnoDB 中，RU 下的普通 SELECT 不创建快照 ReadView 做严格历史版本过滤，而是直接读取最新数据，性能收益相对 RC 很小，生产中极少使用。
- **READ COMMITTED（读已提交，RC）**：事务只能读取其他事务**已经提交**的数据。同一个事务内，**每次执行普通 SELECT 都会生成一个新的 ReadView**，因此第一次读到某行后，若另一事务修改并提交该行，第二次读会读到新值，产生**不可重复读**；范围查询两次也可能因新提交插入的行而出现幻读。
- **REPEATABLE READ（可重复读，RR）**：同一事务中，**第一次普通 SELECT 时生成 ReadView（若使用 `WITH CONSISTENT SNAPSHOT` 则在开启事务语句时建立）**，后续普通快照读复用该 ReadView。因此同一事务内普通 SELECT 结果一致，解决了不可重复读。InnoDB 在 RR 下对 UPDATE/DELETE/`SELECT ... FOR UPDATE` 等**当前读**加 **Next-Key Lock（记录锁 + 间隙锁）**，锁住范围区间，防止其他事务在间隙中插入新行，从而在存储引擎层面进一步避免了大部分幻读。
- **SERIALIZABLE（串行化）**：最高隔离级别。在 InnoDB 中（关闭 autocommit 或显式事务内），普通的 `SELECT` 会自动被转换为 `SELECT ... FOR SHARE`（共享锁读取），所有读都是当前读，读写、写写严格按锁互斥串行执行，完全杜绝脏读、不可重复读和幻读，但并发性能最低，容易产生锁等待和死锁。

### 2. 快照读与当前读的区分（理解隔离级别的钥匙）

InnoDB 的隔离级别并不是单靠一句话生效，而是**“普通 SELECT 走 MVCC 快照，写操作和锁定读走加锁当前读”**两套机制并行：

- **快照读**：普通的 `SELECT ...`（不带 `FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`）。不受行锁阻塞，依赖 ReadView 和 undo 版本链。
- **当前读**：`SELECT ... FOR UPDATE`、`SELECT ... FOR SHARE`（MySQL 8.0 推荐写法，旧版为 `LOCK IN SHARE MODE`）、`INSERT`、`UPDATE`、`DELETE`。它们读取最新已提交数据并加锁。在 RC 下，UPDATE/DELETE 扫描时会对不匹配记录尽早放锁（semi-consistent read 等机制也存在），而 RR 下会持有 Next-Key Lock 到事务提交。

### 3. 丢失更新与隔离级别的关系

SQL 标准定义隔离级别时围绕脏读、不可重复读、幻读三类现象，而**丢失更新（Lost Update）**在纯快照读 + 最后提交获胜（last-commit-wins）模型下也值得注意：两个事务都读到计数为 100，各自加 1 后写回，若两个都成功则丢失一次更新。InnoDB 中 `UPDATE counter SET c = c + 1` 是**当前读**，会对行加 X 锁，后执行的事务在锁释放后基于最新值计算，因此单条 SQL 原子更新不会丢失更新；但如果业务采用“先 SELECT 读到 Java 变量，再 UPDATE 写回固定值”的写法，任何隔离级别下不做额外控制都可能丢失更新，需要 `FOR UPDATE` 或乐观锁版本号解决。

## 关键对比或 SQL 示例

| 隔离级别 | 脏读 | 不可重复读 | 幻读（SQL 标准定义） | InnoDB 普通 SELECT 实现 | InnoDB 锁特征 |
| --- | --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 可能 | 可能 | 可能 | 直接读最新数据（不加 MVCC 快照过滤） | 写加排他锁，普通读不加行锁 |
| READ COMMITTED | 不可能 | 可能 | 可能 | 每次 SELECT 新建 ReadView | 当前读加记录锁（无特殊需要不加 Gap Lock） |
| REPEATABLE READ（默认） | 不可能 | 不可能 | SQL 标准可能；InnoDB 纯快照读或纯当前读可避免 | 首次 SELECT 建 ReadView，事务内复用 | 当前读加 Next-Key Lock（记录锁+间隙锁） |
| SERIALIZABLE | 不可能 | 不可能 | 不可能 | 自动转为 `SELECT ... FOR SHARE` | 所有普通读也加共享锁，读写互斥 |

```sql
-- 查看当前会话和全局隔离级别
-- MySQL 5.7.20 之前使用 tx_isolation；5.7.20 起引入 transaction_isolation，8.0 推荐后者
SELECT @@GLOBAL.transaction_isolation, @@SESSION.transaction_isolation;

-- 方式一：设置当前会话的隔离级别（仅对之后开启的事务生效）
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE;

-- 方式二：设置下一个事务的隔离级别（只对紧接着的一个事务生效，用完自动恢复会话级别）
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT * FROM orders WHERE id = 1;
COMMIT;

-- 验证不可重复读（RC 下会复现，RR 下不会）：
-- 会话 A：
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;  -- 第一次读：1000
-- 会话 B 在此刻执行 UPDATE account SET balance = 800 WHERE id = 1; COMMIT;
SELECT balance FROM account WHERE id = 1;  -- 会话 A 第二次读：RC 得到 800，RR 仍得到 1000
COMMIT;
```

## 面试高频追问与避坑点

1. **InnoDB 的 RR 到底能不能完全解决幻读？** 不能绝对化回答“能”或“不能”。**纯快照读**：同一事务复用同一个 ReadView，不会出现幻读；**纯当前读**：Next-Key Lock 锁住范围间隙，别人插不进来，也不会出现幻读；**快照读与当前读混用**：可能出现业务层面感知的“幻读”（例如先普通 SELECT 查不到 id=10，另一事务插入提交后，本事务执行 `UPDATE ... WHERE id=10` 成功，再 SELECT 发现这行“凭空出现”）。面试时给出这个混用案例是加分项。
2. **Oracle、PostgreSQL 的默认隔离级别也是 RR 吗？** 不是。Oracle 和 PostgreSQL 默认都是 **READ COMMITTED**（Oracle 的 SERIALIZABLE 实际接近快照隔离 SI，PostgreSQL 的 REPEATABLE READ 采用快照隔离 SI，在串行化异常处理上与标准 RR 也有差别，PG 的真正串行化是 SERIALIZABLE 可串行化快照隔离 SSI）。所以面试中谈到 MySQL 时不要把其他数据库的默认级别张冠李戴。
3. **RC 和 RR 在锁上的核心区别是什么？** RC 下 InnoDB 当前读通常只加**记录锁（Record Lock）**，搜索条件和扫描过程中不匹配的行锁会在确认不满足条件后释放，间隙锁只在特定外键或唯一性检查场景少量使用；RR 下当前读会加 **Next-Key Lock（左开右闭区间锁）** 防范围插入，因此 RR 更容易出现间隙锁冲突和死锁。
4. **设置了隔离级别为什么没生效？** 常见三种原因：① 在事务已经 `BEGIN` 之后才执行 `SET SESSION TRANSACTION ISOLATION LEVEL ...`，它只对后续新事务生效；② 执行的是 `SET GLOBAL`，对当前已存在的会话连接完全无效；③ 连接池（如 HikariCP、Druid）里复用的是旧连接，其会话级设置可能残留或被连接池重置逻辑覆盖，排查时要看当前连接的 `@@SESSION.transaction_isolation`。
5. **隔离级别越高是否越安全越该默认用 SERIALIZABLE？** 不是。隔离级别的选择是**一致性需求与并发吞吐、死锁成本的权衡**。 SERIALIZABLE 把普通 SELECT 也变成加锁读，在 Web 高并发读写混合场景下会造成大量锁等待与超时；只有对一致性极端敏感、并发量低且业务逻辑简单的特定批处理场景才考虑使用。
