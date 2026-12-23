---
title: "MySQL 默认的事务隔离级别是什么？为什么选择这个级别？"
order: 26
difficulty: "简单"
frequency: "高频"
summary: "解释 InnoDB 默认 RR 隔离级别的历史复制背景、一致性收益，以及互联网公司改 RC 的原因。"
---

## 核心结论

InnoDB（也是 MySQL 服务端全局）默认的事务隔离级别是 **REPEATABLE READ（可重复读，RR）**。官方选择 RR 作为默认级别主要有两层原因：一是**历史复制（Replication）原因**——早期 MySQL 二进制日志（binlog）默认采用基于语句的 `STATEMENT` 格式，在 READ COMMITTED 下某些非确定性 SQL 或读已提交顺序会导致主库与从库执行结果不一致，RR 配合更严格的执行顺序能保障主从复制安全，这一历史约定一直延续为默认配置；二是**一致性收益**——RR 保证同一个事务内普通快照读看到的数据视图前后一致，避免事务执行过程中读到其他事务提交的修改。而在国内一线互联网公司实践中，很多团队会主动把线上实例改成 **READ COMMITTED（RC）**，因为现代主从复制普遍使用 `ROW` 格式 binlog，RC 的复制安全性问题已解决，而 RC 锁粒度更小、间隙锁更少、并发冲突与死锁显著降低。

## 底层原理 / 机制

### 1. 为什么 InnoDB 官方默认 RR 而不是 RC？

- **历史 binlog 与主从复制安全**：在 MySQL 早期默认 `binlog_format = STATEMENT` 的年代，主库按事务提交顺序记录 SQL 语句，从库按日志顺序重放。在 RC 隔离级别下，事务 T1、T2 的提交顺序与它们读取/更新数据的先后顺序可能交错（例如 T1 先修改 A 后提交，T2 后修改 B 先提交），基于语句重放时若 SQL 带有非确定性函数（如 `UUID()`、`NOW()` 在部分上下文差异）或依赖查询结果的插入（`INSERT ... SELECT`），从库重放结果可能与主库不一致。RR 提供了更强的事务级一致性视图，在当时被认为是更稳妥的复制默认保障。随着 5.7/8.0 时代 `binlog_format = ROW` 成为绝对主流（ROW 格式记录的是行变更前后的具体值，天然不依赖 SQL 语义和不确定性函数），RC 的主从不一致顾虑在开启 ROW 格式后基本消除。
- **应用开发心智简单、兼容标准可重复读语义**：RR 保证同一事务内多次读取同一行或同一范围（普通快照读）结果恒定。对于一些需要在事务内多次读取基础配置、汇率、库存快照再做复杂计算的业务，RR 提供了一种“天然事务内数据静止”的安全感，开发者不需要担心代码中途再查一次同一个参数值变了。
- **兼容性惯性**：修改数据库内核默认隔离级别会影响成千上万依赖默认行为的老系统（包括一些老存储过程、触发器、基于 RR 间隙锁防超卖或防重逻辑的应用），因此 MySQL 官方长期保持 RR 默认不变，把是否调低留给 DBA 和业务方显式决策。

### 2. RR 在 InnoDB 中的支撑机制

InnoDB 能把默认级别定在 RR 而不像锁串行化那样拖垮性能，靠的是两项核心技术：

- **MVCC 快照读**：事务第一次普通 SELECT 建立 ReadView（或通过 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 显式在开启时建立），之后同一事务的普通 SELECT 都复用这个 ReadView，通过 undo log 历史版本链读取旧值，不需要给普通查询加 S 锁，读写互不阻塞。
- **Next-Key Lock 当前读保护**：在 RR 下执行 `SELECT ... FOR UPDATE`、UPDATE、DELETE 时，InnoDB 用 Next-Key Lock（记录本身 + 前面的间隙，左开右闭 `(prev_key, next_key]`）锁住扫描范围，阻止其他事务向间隙内插入新记录，从而在当前读层面也防住了幻读。

### 3. 为什么许多互联网大厂生产环境改用 READ COMMITTED？

RR 虽然语义更强，但在高并发写入场景下有不小的隐性成本：

- **间隙锁（Gap Lock）与 Next-Key Lock 引发锁冲突和死锁**：RR 下 `UPDATE ... WHERE non_unique_col = ?` 或 `SELECT ... FOR UPDATE` 未命中唯一值时，会锁住相邻索引间隙。并发事务往同一间隙附近插入数据时很容易互相阻塞甚至形成死锁环；而 RC 下普通索引等值更新通常只加记录锁（Record Lock），不锁间隙，行级并发度显著提高，死锁率明显下降。
- **锁持有范围与扫描锁释放差异**：RR 下范围 UPDATE 会锁住扫描到的整个区间及间隙；RC 下对扫描后判定不符合 WHERE 条件的记录会提前释放锁，锁住的记录更少。
- **热点行更新吞吐更高**：尤其在电商库存扣减、账户余额更新等热点行场景，RC 减少了因锁范围过大带来的误伤阻塞。
- **缩短 ReadView 生命周期，缓解长事务历史版本堆积**：RC 每次普通 SELECT 生成新的 ReadView，语句结束后就不再被该语句引用（若事务内还有其他活跃视图引用则另论，但一般单条语句执行完即可释放）；RR 一旦在事务里做过一次普通 SELECT，ReadView 会一直保留到事务结束。如果业务里存在“开了事务做了一次查询后挂着几分钟不提交”的情况，RR 的老 ReadView 会死死挡住 undo 版本 purge，导致 undo 历史链膨胀、查询越来越慢；RC 的视图随语句推进更新，这种阻挡效应小得多。
- **业务侧已自行处理一致性**：需要跨多次读保持一致的场景，业务往往显式使用 `FOR UPDATE` 锁定关键行、使用乐观锁版本号，或直接采用单条原子 SQL，不再单纯依赖 RR 的快照固定视图。

注意：改 RC 并非“零代价升级”，若业务代码隐式依赖 RR 的“事务内普通 SELECT 结果不变”（例如先查一次金额做判断，计算后不改条件再查一次做校验），切到 RC 后两次读取值可能不同，迁移前必须评估代码逻辑并确保使用 `ROW` binlog 格式。

## 关键对比或 SQL 示例

| 维度 | REPEATABLE READ（官方默认） | READ COMMITTED（常见互联网调优选项） |
| --- | --- | --- |
| 普通 SELECT 快照 | 事务内首次快照读固定 ReadView，事务内复用 | 每条 SELECT 语句生成新的 ReadView |
| 不可重复读 | 普通快照读不会发生 | 可能发生（两次读之间他人提交修改） |
| 幻读表现 | 纯快照读无幻读；当前读靠 Next-Key Lock 防插入 | 普通快照读/当前读均可能读到新插入行 |
| 当前读锁粒度 | 记录锁 + 间隙锁（Next-Key Lock），锁范围大 | 主要为记录锁（Record Lock），不匹配记录锁尽早释放 |
| 死锁与锁等待概率 | 相对较高（间隙锁互斥、插入意向锁冲突多） | 明显更低 |
| 长事务阻碍 undo purge | 风险高（老 ReadView 长驻） | 相对较低（ReadView 随语句刷新） |
| 对 binlog 格式的要求 | STATEMENT / ROW / MIXED 均支持良好 | 主从复制要求强烈建议使用 `ROW` 格式 |
| 典型适用场景 | 金融账务强一致事务、依赖事务内固定读视图的业务、兼容传统默认行为 | 高并发电商交易、秒杀、热点行扣减、写多读多且死锁敏感的系统 |

```sql
-- 1. 查看当前默认隔离级别与 binlog 格式
SELECT @@GLOBAL.transaction_isolation, @@SESSION.transaction_isolation;
SHOW VARIABLES LIKE 'binlog_format';

-- 2. 演示 RR 下间隙锁导致的插入阻塞（会话 A 锁住 (10, 20) 区间）
-- 假设表中现有 id 为 10 和 20 的记录，事务隔离级别为 RR
-- 会话 A：
BEGIN;
SELECT * FROM t WHERE id = 15 FOR UPDATE;  -- 实际锁住 (10, 20) 间隙

-- 会话 B：执行 INSERT 会被会话 A 的 Gap Lock 阻塞，直到会话 A 提交/回滚
INSERT INTO t (id, name) VALUES (16, 'new_row');

-- 若切换为 RC，非唯一范围条件通常不保留这种间隙锁，会话 B 插入不会被阻塞：
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;

-- 3. 显式在事务开启时建立一致性快照（RR 下常用，确保一开始就固定快照而非首次 SELECT 时）
START TRANSACTION WITH CONSISTENT SNAPSHOT;
SELECT * FROM account WHERE id = 1;
COMMIT;
```

## 面试高频追问与避坑点

1. **直接背“官方默认 RR 是为了防止幻读”够不够？** 不够出彩且只说对了一半。RR 确实防不可重复读并在 InnoDB 中大幅减少幻读，但官方长期坚持默认 RR 的核心理由有历史包袱——**早期 STATEMENT 格式 binlog 下 RC 存在主从复制不一致风险**，再加上兼容性惯性。能提到 binlog 格式与复制的关系，比只背定义高一个档次。
2. **改成 RC 后，binlog_format 还必须注意什么？** 必须确认 `binlog_format = ROW`（或 MIXED，但生产推荐 ROW）。在 RC + STATEMENT 组合下，MySQL 会直接把不安全的语句处理列为风险甚至报错/记录警告（早期版本会报 `Binary logging not possible` 或 unsafe statement 警告），主从一致性没有保障。
3. **RR 下间隙锁锁的是“记录”还是“间隙”？它会不会阻塞对已有记录的普通 UPDATE？** Gap Lock 锁的是索引记录之间的**间隙**，目的是防止其他事务往间隙里**插入**新值；不同事务在同一个间隙上的 Gap Lock 是**兼容**的（共同防止插入，称为共享间隙语义），真正互斥的是插入时的插入意向锁（Insert Intention Lock）与 Gap Lock。但对记录本身的 X 锁（Next-Key Lock 中的记录部分）会阻塞其他事务修改该行。
4. **为什么 RR 下普通 SELECT 不加锁，长事务还会让数据库越来越慢？** 因为它虽然不阻塞写入，但老 ReadView 里记录了当时还未提交的事务 ID 列表（`m_ids` / `up_limit_id` 判断依据），只要这些事务可能产生的 undo 历史版本还有被该快照读到的可能，purge 线程就不能清理对应的旧版本。日积月累导致聚簇索引和二级索引页膨胀、undo 表空间暴涨，全表扫描和索引回表需要遍历跳过大量历史链节点，性能持续劣化。这就是 DBA 严禁大事务、长事务和“事务里睡觉”的原因。
5. **RC 下如何避免“先查后改”丢数据或超卖？** 不要依赖隔离级别本身，改用数据库原子能力：例如扣库存写成单条 `UPDATE product SET stock = stock - 1 WHERE id = ? AND stock >= 1`，根据 affected rows 是否为 1 判断成功；或使用 `SELECT ... FOR UPDATE` 悲观锁；或加 `version` 列做乐观锁 CAS 更新。
