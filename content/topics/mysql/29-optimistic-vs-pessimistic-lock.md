---
title: "MySQL 的乐观锁和悲观锁是什么？"
order: 29
difficulty: "中等"
frequency: "高频"
summary: "讲清悲观锁依赖数据库锁互斥、乐观锁依赖版本号 CAS 重试的本质差异及各自适用场景。"
---

## 核心结论

**乐观锁和悲观锁是处理并发数据冲突的两种设计思想，而不是 MySQL 里两个具体的物理锁对象。** **悲观锁（Pessimistic Locking）**假设并发冲突一定会发生，操作数据前先把数据锁住，别的线程必须排队等我提交；在 MySQL 中它由数据库原生锁机制落地，典型就是行排他锁 `SELECT ... FOR UPDATE`、行共享锁 `SELECT ... FOR SHARE`（旧版 `LOCK IN SHARE MODE`）。**乐观锁（Optimistic Locking）**假设并发冲突很少发生，读数据时不加锁，提交更新时才检查“我读它之后有没有被别人改过”；在 MySQL 中它不是数据库内置的锁语法，而是业务层基于**版本号字段（version）或条件 CAS（Compare And Swap）**实现的更新检查机制，冲突时由应用代码重试。核心选型原则：**写少冲突少用乐观锁（轻量、无锁等待），写多冲突激烈用悲观锁或原子 SQL（避免乐观锁重试风暴）**。

## 底层原理 / 机制

### 1. 悲观锁的实现与执行链路

以经典的账户扣款场景为例，悲观锁的标准流程是：开启事务 → 执行 `SELECT balance FROM account WHERE id = 1 FOR UPDATE`（对 id=1 的行加排他锁）→ 业务代码判断余额是否充足、计算新余额 → 执行 `UPDATE account SET balance = ? WHERE id = 1` → 提交事务释放锁。

底层机制：

- **加锁互斥**：第一个事务持有该行的 X 锁后，第二个事务再执行 `FOR UPDATE` 会在 InnoDB 锁等待队列里阻塞，直到第一个事务 `COMMIT` 或 `ROLLBACK`。因此读到的余额一定是前一个事务提交后的最新值，不可能两个事务同时读到余额 100 然后各扣 80 导致超扣。
- **一致性边界**：只要在同一事务内完成“加锁读—判断—更新”，且所有修改方都遵守加锁协议，就不会发生写覆盖。若写 SQL 不带 `FOR UPDATE` 而是裸 `SELECT` 再 `UPDATE` 固定值，则不属于悲观锁，照样丢更新。
- **代价**：锁占用时间长（跨网络请求、业务计算），吞吐量受单点行锁串行度限制（单个热点账户每秒最多支撑一定次数的串行事务）；多个资源加锁顺序不一致时容易产生死锁；若 SELECT 未走索引，在 RR 下锁范围会扩散到大量记录和间隙。

### 2. 乐观锁的实现与执行链路

乐观锁不需要在 SELECT 上加任何锁，读取完全走普通快照读，把冲突检测推迟到写的那一刻。最标准的实现是引入单调递增的版本号列 `version`：

1. 读取数据时连同版本号一起读出：`SELECT stock, version FROM sku WHERE id = 100`（比如读到 stock=10, version=3）；
2. 应用层基于读到的值做计算；
3. 执行条件更新（CAS）：`UPDATE sku SET stock = stock - 1, version = version + 1 WHERE id = 100 AND version = 3`；
4. 检查 `affected_rows`（影响行数）：
   - **等于 1**：说明在我读到 version=3 之后没有任何人改过这行（因为别人若改过，version 至少变成 4），更新成功，提交事务；
   - **等于 0**：说明这行已经被别的并发事务改过了（版本号不再是 3），发生乐观锁冲突。本次 UPDATE 不会改任何数据，业务层需要回滚当前事务或重新查询最新值，**有限次重试**步骤 1~3。

**为什么版本号必须参与 SET 递增？** 如果 `UPDATE` 的 `WHERE` 带了 `version = 3`，但 `SET` 里忘了写 `version = version + 1`，那么这行更新后 version 依然是 3！后续所有拿着 version=3 的快照来更新的并发事务都会成功，乐观锁形同虚设。这是线上最常见的低级代码 bug。

**除了版本号还能用什么做条件？** 本质都是 CAS 思想：
- **业务状态机 CAS**：`UPDATE order SET status = 20 WHERE id = 1 AND status = 10`，利用状态流转的不可逆单向性防止重复支付回调重复推进状态，非常适合幂等设计；
- **数值条件 CAS**：库存扣减直接 `UPDATE sku SET stock = stock - 1 WHERE id = 100 AND stock > 0`，不先 SELECT 出来算再写回，而是把判断条件下沉到单条 UPDATE 的 WHERE 中（InnoDB 单条 UPDATE 本身对行加 X 锁原子执行），兼顾了乐观锁“不提前加锁”的写法与极高的抗冲突能力（不会白重试，超卖不可能发生）。

### 3. 高并发下的表现反转：为什么乐观锁不一定比悲观锁快？

很多候选人以为“乐观锁无锁所以永远更快”，这是典型误区。乐观锁省去的是**读取阶段的锁**，并不是消除了并发冲突，只是把冲突的代价从“排队阻塞等待”转化成了“执行失败 + 重新查询 + 重试重算”。

- 在低冲突场景（比如 100 个人各改各的资料行），乐观锁几乎没有冲突，吞吐量极高，且没有锁等待、死锁和数据库锁管理开销。
- 在极端高冲突场景（比如 1000 个线程同时抢同一件只剩 10 件的秒杀商品，全部用 `version` 乐观锁 CAS），同一时刻只有 1 个线程能更新成功，其余 999 个线程全部 `affected_rows = 0` 失败！如果每个线程都循环重试几十次，数据库 CPU 会被海量无效 UPDATE 和 SELECT 打满（重试风暴 / 惊群效应），成功率极低。此时应当：**要么用悲观锁控制入口限流排队，要么用单条原子 `UPDATE stock = stock - n WHERE stock >= n` 避免无意义重算（失败直接返回，重试无意义，因为库存没了重试一万次也没用！）**。库存不足导致的 `affected_rows=0` 不是“版本冲突重试能解决的”，要区分“版本被改过（值得重试）”与“库存不足（重试无用）”——这也是 `WHERE version = ?` 纯版本控制与 `WHERE stock >= n` 条件控制的细微差别。

## 关键对比或 SQL 示例

| 对比维度 | 悲观锁（Pessimistic Lock） | 乐观锁（Optimistic Lock） |
| --- | --- | --- |
| 核心假设 | 冲突必然频繁发生，先锁再说 | 冲突较少发生，提交时再校验 |
| 实现归属 | MySQL 数据库内核锁机制（原生支持） | 应用层/ORM 层策略（数据库只执行普通 SQL） |
| 典型 SQL | `SELECT ... FOR UPDATE` / `FOR SHARE` | `UPDATE ... SET version=version+1 WHERE id=? AND version=?` |
| 读数据是否加锁 | 加锁（S 或 X 锁），可能被阻塞 | 不加锁（普通快照读），绝不阻塞 |
| 冲突发生时的行为 | 后到的请求在数据库中等待锁超时或前事务结束 | 更新立即返回 affected_rows=0，应用层决定重试或报错 |
| 主要风险 | 死锁、长事务持锁、锁等待超时（默认50s）、索引失效锁放大 | 高并发热点下大量失败重试、重试风暴、ABA（若用值而非递增版本号） |
| 事务要求 | 必须显式在事务中使用（autocommit=1 单条 SELECT FOR UPDATE 执行完就释放锁，毫无意义） | 单次 CAS UPDATE 本身原子；若多次 SQL 组成业务仍需事务保证原子性 |
| 适用场景 | 资金扣减、复杂多步校验写入、冲突激烈的短事务 | 用户资料编辑、订单状态流转、配置修改、低冲突 OLTP 与表单防并发覆盖 |

```sql
-- 建表：带乐观锁版本号
CREATE TABLE sku (
    id BIGINT PRIMARY KEY,
    name VARCHAR(64) NOT NULL,
    stock INT NOT NULL DEFAULT 0,
    version BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB;

-- 1. 标准版本号乐观锁（应用伪代码逻辑）：
-- 先普通查询读出 version（不加锁）
SELECT stock, version FROM sku WHERE id = 100;   -- 假设返回 stock=50, version=7

-- 应用内存计算后，带着旧版本号做 CAS 更新（autocommit 或短事务内均可保证单语句原子）
UPDATE sku
SET stock = stock - 1,
    version = version + 1
WHERE id = 100 AND version = 7;
-- 若 affected_rows = 0：检查当前库存。若库存仍充足（说明只是被人抢先改了），重新 SELECT 再重试（限制最多 3 次）；
-- 若库存已不足，直接返回“库存不足”，绝不再重试。

-- 2. 更优的库存扣减写法（条件 CAS，无需先查）：
UPDATE sku SET stock = stock - 1 WHERE id = 100 AND stock >= 1;
-- affected_rows = 1 表示扣减成功；0 表示库存不足，直接失败返回。这是互联网扣库存最常用方案。

-- 3. 悲观锁写法（注意必须在事务中，否则语句结束锁就释放了）：
BEGIN;
SELECT stock FROM sku WHERE id = 100 FOR UPDATE;
-- 应用在锁保护下判断 stock >= 1 后执行：
UPDATE sku SET stock = stock - 1 WHERE id = 100 AND stock >= 1;
COMMIT;

-- 4. 乐观锁 ABA 问题的演示与规避：
-- 若乐观锁仅判断 stock 值：`WHERE stock = 10`（无版本号），
-- T1 读到 stock=10，期间 T2 把库存改成 5 又改回 10，T1 仍判断成功（发生 ABA）。
-- 若业务对中间变化敏感（如账务流水），使用只增不减的 version 列即可彻底避免 ABA。
```

## 面试高频追问与避坑点

1. **悲观锁 `SELECT ... FOR UPDATE` 开启 autocommit 时为什么经常失效？** 因为 `SELECT ... FOR UPDATE` 的锁只在**事务存活期间**持有。如果 MySQL 连接是 `autocommit=1` 且你没有显式 `BEGIN`，这条 SELECT 本身就是一个独立事务，语句执行完事务立即提交、行锁立刻释放！随后你再执行 `UPDATE`，中间没有任何锁保护，其他事务早已插进来改过数据。所以面试写悲观锁示例必须带 `BEGIN ... COMMIT`（Spring 里对应 `@Transactional`）。
2. **Spring `@Transactional` 里怎么做乐观锁重试才靠谱？** 注意一个深坑：在同一个已经标记了 `rollback-only` 或当前事务上下文中直接循环重试 UPDATE 可能失败，且声明式事务方法内部抛出异常后事务往往已被标记回滚。正确做法是把**重试循环放在事务方法外层**（或者每次重试开启一个独立的新事务，使用 `REQUIRES_NEW` 或编程式事务模板），每次重试都重新读取最新 version，并设置最大重试次数和随机退避（避免多个失败线程同步再次撞车）。
3. **乐观锁会产生死锁吗？** 乐观锁本身读取不加锁，单条 CAS UPDATE 只锁一行且瞬间提交，单表乐观锁几乎不会死锁。但如果一次“乐观锁事务”里包含多条 UPDATE 且多个事务按不同顺序更新不同行，依然会因为行 X 锁交叉而产生死锁。所以“乐观锁绝对不会死锁”的说法是不严谨的。
4. **MySQL 本身提供了原生的乐观锁参数或函数吗？** 没有。InnoDB 内核没有 `SELECT ... OPTIMISTIC` 这种语法。Hibernate/JPA 的 `@Version`、MyBatis-Plus 的 `@Version` + `OptimisticLockerInnerInterceptor` 插件，本质都是在生成的 UPDATE SQL 里自动拼接 `version = version + 1` 和 `WHERE version = #{oldVersion}`。另外 MySQL 的 `LOCK IN SHARE MODE` / `FOR SHARE` 也是悲观锁（共享读锁），不要因为名字带“共享”或“不阻塞普通读”就把它当成乐观锁。
5. **分布式锁（如 Redis Redisson、ZooKeeper）与乐观锁/悲观锁是什么关系？** 不在同一维度。悲观/乐观锁主要解决**单个数据库实例内**的数据并发修改冲突（基于 DB 行锁或 DB CAS）；分布式锁用于**跨多个 JVM 进程、多台机器**协调临界区访问。分布式锁 + 数据库乐观锁组合使用很常见（分布式锁先削峰串行化入口，DB 层保留 version 或 stock 条件兜底防极端边界超卖），因为 Redis 等外部锁存在主从切换锁丢失或锁超时续期失效的小概率风险，DB 的原子条件更新是最后一道兜底防线。
