---
title: "MySQL 中的 MVCC 是什么？"
order: 22
difficulty: "困难"
frequency: "高频"
summary: "拆解 InnoDB MVCC：隐藏列、undo 版本链与 ReadView 可见性算法。"
---

## 核心结论

MVCC（Multi-Version Concurrency Control，多版本并发控制）是 InnoDB 实现**高并发事务隔离**的核心机制。它的本质思想是：**对同一行数据保存多个历史版本，让普通的快照读（SELECT）通过读取适合自己事务时间点的旧版本数据，从而完全不需要加行锁等待其他写事务提交，实现“读写互不阻塞”**。InnoDB 的 MVCC 由三大要素协同构成：**① 行内隐藏列**（事务 ID `DB_TRX_ID` 和回滚指针 `DB_ROLL_PTR`）；**② undo log 版本链**（按时间倒序串起一行的历次历史版本）；**③ ReadView（一致性视图/读视图）**，通过比较版本的 `trx_id` 与 ReadView 中活跃事务集合的大小关系，决定哪个历史版本对当前事务可见。

MVCC 主要服务于**隔离性（Isolation）**：在读已提交（READ COMMITTED, RC）下，每次 SELECT 都生成新的 ReadView；在可重复读（REPEATABLE READ, RR，MySQL 默认级别）下，只在事务第一次快照读时生成一次 ReadView 并一直复用，因此同一事务内多次普通 SELECT 看到的数据保持一致。注意：**MVCC 只作用于快照读；UPDATE / DELETE / SELECT ... FOR UPDATE 等“当前读”不走快照可见性那套免锁逻辑，而是读取最新版本并加锁**。

## 底层原理 / 机制

### 1. 行的隐藏列与物理存储细节

InnoDB 每一行聚簇索引记录（行头之后的数据部分前）除了用户定义的列，还自动带有 3 个隐藏字段（前提是没显式主键还有第 4 个）：

- **`DB_TRX_ID`（6 字节）**：最近一次插入或更新（包括 delete mark）这行数据的事务 ID。注意只有事务真正执行了写操作才分配/递增事务 ID（MySQL 5.6+ 对只读事务延迟分配 trx_id，纯只读事务 `DB_TRX_ID` 逻辑上不占号或不在活跃读写列表中产生干扰；粗粒度面试说“每个事务有递增 trx_id”可接受，深问可提只读事务懒分配优化）。
- **`DB_ROLL_PTR`（7 字节）**：回滚指针（undo 指针），指向这行数据在 undo 表空间中最近一次修改前的 undo log 记录地址。它把历史版本串成一条链。
- **`DB_ROW_ID`（6 字节）**：隐藏主键，仅当表**没有显式主键也没有非空唯一索引**时，InnoDB 才用它作为聚簇索引键（依次递增）。若表有主键，聚簇索引键就是用户主键，不依赖它做 MVCC。

另外，记录的头部还有 **deleted flag（删除标记位）**：执行 `DELETE` 时并不是立刻把物理字节从 B+ 树页抹掉，而是打上删除标记并把 `DB_TRX_ID` 改为当前事务 ID（因为可能有别的事务快照里还没删除它），后续由 purge 线程在确认无人可见时物理清理。

### 2. undo log 版本链是怎么串起来的？

假设行 `id=1, name='A'` 初始由事务 `trx_id=10` 插入：

1. 事务 `100` 执行 `UPDATE t SET name='B' WHERE id=1`：先把旧的 `'A'` 写入 undo log（记作 undo_1，里面也记录着旧版本的 `DB_TRX_ID=10` 和旧 `DB_ROLL_PTR`），然后更新数据页中 `name='B'`、隐藏列 `DB_TRX_ID=100`、`DB_ROLL_PTR` 指向 undo_1。同时为了支持回滚，本次修改的新旧变化也会写 redo。
2. 事务 `100` 未提交时，另一个事务 `200` 把 `'B'` 改为 `'C'`（在 `100` 已提交后才能拿到行锁做改，所以这里设 `100` 已提交，`200` 改为 `'C'`）：同理生成 undo_2 记录 `'B'`（带 `DB_TRX_ID=100`），当前行变为 `'C'`，`DB_TRX_ID=200`，`DB_ROLL_PTR` 指向 undo_2。
3. 链条形成：`当前记录 (name='C', trx_id=200)` → `undo_2 (name='B', trx_id=100)` → `undo_1 (name='A', trx_id=10)`。链头永远是最新版本，越往链尾越古老。
4. **历史版本的 `trx_id` 是谁？** undo 记录里存的 `DB_TRX_ID` 是“**产生这条旧版本状态的那个事务 ID**”（即在这条记录被下一次修改之前，是谁写入/拥有这个版本的），理解这一点才能看懂后面的 ReadView 比较规则。

### 3. ReadView 的四个核心字段与可见性判断算法

ReadView 是一个事务在某个时刻拍下的“系统事务活跃度快照”。它的关键字段（InnoDB 源码 `ReadView` 结构）：

- **`creator_trx_id`**：创建这个 ReadView 的事务自己的事务 ID（只读事务可能为 0）。
- **`m_ids`**：创建 ReadView 那一瞬间，**当前系统中所有活跃（已开启但还没提交）的读写事务 ID 列表**，按从小到大排序。
- **`min_trx_id`**：等于 `m_ids` 里的最小值（`m_ids` 非空时；没有则取 `max_trx_id`）。
- **`max_trx_id`**：**系统下一个即将分配给新事务的 ID（低水位线，即创建视图那一刻尚未分配出去的最大 ID + 1 概念）**。注意它不是 `m_ids` 的最大值，而是“未来新事务才配用的起始号”，因此 `max_trx_id` 和 `min_trx_id` 之间可能存在“在创建视图时已经开始、但 ID 分配或提交状态差异”的活跃事务（它们都在 `m_ids` 里）。

判断一个版本（其事务号为 `trx_id`）是否对当前 ReadView 可见的规则（按顺序判断）：

1. `trx_id == creator_trx_id`：**可见**。这是当前事务自己刚改的数据，当然要能读到自己的修改（Read Your Own Writes）。
2. `trx_id < min_trx_id`：**可见**。修改这行的事务在创建快照之前就已经提交结束了（不在活跃列表里且 ID 小于所有活跃事务最小值）。
3. `trx_id >= max_trx_id`：**不可见**。这行是由创建视图之后才开启/分配 ID 的未来事务修改的，对当前快照属于“未来发生的事”。
4. `min_trx_id <= trx_id < max_trx_id`：进入中间区间判断，查 `m_ids` 列表：
   - 如果 `trx_id` **在 `m_ids` 中**：说明修改它的事务在生成视图时正处于活跃未提交状态 → **不可见**（否则就是脏读）；
   - 如果 `trx_id` **不在 `m_ids` 中**：说明虽然 ID 落在这个区间，但生成视图时它其实已经提交完成了 → **可见**。

**不可见时的动作**：InnoDB 顺着当前版本的 `DB_ROLL_PTR` 找到下一个历史版本的 undo 记录，用同样的规则继续判断，直到找到第一个可见的版本返回；如果整条链都不满足（极端情况如记录刚插入且不该被看见），则视为这条记录对该快照**不存在**（返回空）。另外，对于版本链上的记录，若带有 delete mark 且该删除版本可见，也视为已删除不可见。

### 4. RC 与 RR 的本质区别：ReadView 生成时机

- **READ COMMITTED（RC）**：每次执行一个普通快照 SELECT 语句时，都重新生成一个新的 ReadView。所以在同一个事务里，第一次 SELECT 后别的事务提交了新数据，第二次 SELECT 新建视图时对方已不在 `m_ids` 里且满足规则，就能看到新提交的数据——这导致了**不可重复读**（同一行两次读不一样）。
- **REPEATABLE READ（RR）**：事务中的第一次普通快照 SELECT 创建 ReadView（注意：只有 `BEGIN` 之后第一次真正执行普通 SELECT 才建视图，单纯 `START TRANSACTION` 甚至 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 才在 BEGIN 时立即建视图——`WITH CONSISTENT SNAPSHOT` 会显式立刻生成 ReadView，常用于 mysqldump 保证一致性备份起点），之后整个事务所有普通 SELECT **复用同一个 ReadView**，因此后提交的事务修改再多次，视图也不变，实现**可重复读**。

### 5. 快照读 vs 当前读：MVCC 的边界

MVCC 只负责快照读（普通 `SELECT`）。以下操作是**当前读（Current Read）**，读的是数据库里最新已提交/当前物理状态并加锁：

- `SELECT ... FOR UPDATE`（加行排他锁 X）
- `SELECT ... FOR SHARE`（加行共享锁 S，8.0 推荐写法；旧版本 `LOCK IN SHARE MODE`）
- `UPDATE ...`、`DELETE ...`、`INSERT ...`（必须先定位最新版本，否则会出现“基于旧版本改丢别人更新”的丢失更新问题）

这也是为什么 RR 下会出现“普通 SELECT 看不到别人插入的行，但紧接着 UPDATE 这条 SQL 却能改到别人刚插入的行，改完后再普通 SELECT 反而能看见它了”的原因：UPDATE 是当前读，能看到最新行并把它的 `DB_TRX_ID` 改成自己的 `creator_trx_id`，而 ReadView 规则第 1 条“`trx_id == creator_trx_id` 可见”，于是下一次快照读就看到了它。

## 关键对比或 SQL 示例

假设初始表 `t(id PK, name)` 有一行 `(1, 'A')`，事务 A（id=100）和事务 B（id=200）并发执行：

| 步骤 | 事务 A（100，RR） | 事务 B（200，RR） | 结果与 ReadView 解释 |
| --- | --- | --- | --- |
| 1 | `BEGIN;` | `BEGIN;` | 都未真正执行 SELECT |
| 2 | `SELECT name FROM t WHERE id=1;` | — | A 建 ReadView（此时假设 B 未写），看到 `'A'` |
| 3 | — | `UPDATE t SET name='B' WHERE id=1; COMMIT;` | 当前行变为 `('B', trx_id=200)`，undo 链挂 `('A', trx_id=10)` |
| 4 | `SELECT name FROM t WHERE id=1;` | — | A 仍用旧 ReadView：先查链头 `trx_id=200` 不满足条件 → 沿 `DB_ROLL_PTR` 找旧版 `trx_id=10`，`10 < min_trx_id` → 可见，仍返回 `'A'` |
| 5 | `UPDATE t SET name='A-updated' WHERE id=1;` | — | A 当前读，直接改最新行，把 `DB_TRX_ID` 改为 `100`，新 undo 记录 B 的版本 |
| 6 | `SELECT name FROM t WHERE id=1;` | — | 链头 `trx_id=100 == creator_trx_id` → 可见，返回 `'A-updated'` |

| 特性维度 | MVCC 快照读（普通 SELECT） | 当前读（FOR UPDATE / UPDATE） |
| --- | --- | --- |
| 读取的数据版本 | 根据 ReadView 沿 undo 链找的历史可见版本 | 最新版本（最新已提交或当前事务已改） |
| 行锁情况 | 不加行锁（只有表级 IS 与 MDL），与写事务互不阻塞 | 加行 X/S 锁与必要的间隙/临键锁，遇冲突阻塞等待 |
| 是否走 undo 版本链回溯 | 需要（若链头不可见） | 不需要回溯找旧值（UPDATE 写新值前会先生成 undo） |
| 作用的隔离级别 | RC、RR（在 SERIALIZABLE 下普通 SELECT 也转成加锁当前读） | 所有支持锁的隔离级别（SERIALIZABLE 连 SELECT 都加锁） |

```sql
-- 查看隔离级别（确认当前是 RR 还是 RC）
SELECT @@transaction_isolation;

-- 显式开启事务并立即建立一致性快照（mysqldump 单事务备份原理类似）
START TRANSACTION WITH CONSISTENT SNAPSHOT;
SELECT * FROM t WHERE id = 1;  -- 这里生成 ReadView，即便还没 SELECT 上面命令也已建视图

-- 当前读：读最新值并加锁，不走 MVCC 快照可见性免锁规则
SELECT * FROM t WHERE id = 1 FOR UPDATE;

-- 查看当前 InnoDB 事务状态（可观察 trx_id、trx_query、trx_started）
SELECT * FROM information_schema.innodb_trx\G
```

## 面试高频追问与避坑点

1. **MVCC 解决了什么并发问题？** 核心解决的是**读写冲突下的脏读和不可重复读（RR 级别），并大幅提升读并发性能**（读不加行锁，写不阻塞读）。脏读之所以不会发生，是因为别的事务未提交的修改 `trx_id` 一定落在 `m_ids`（活跃列表）里，不可见，必须沿 undo 链找旧版本。写-写冲突不是靠 MVCC 解决的，而是靠行锁/排他锁串行化解决的。
2. **RR 下 `BEGIN` 一执行，ReadView 就创建了吗？** 严格来说，`BEGIN`（`START TRANSACTION`）默认不会立刻创建 ReadView，而是等事务内**第一条普通快照 SELECT** 执行时才创建；如果用了 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 才会在开启事务语句时立即创建一致性快照。这个细节常被面试官用来区分背书和理解原理。
3. **MVCC 的 undo log 和 redo log 在版本链里各是什么角色？** 版本链节点存在 **undo log** 里，因为 undo log 存的是旧行值的逻辑镜像；**redo log 不用于给快照读提供历史版本**（redo 是物理页修改日志，循环覆盖且格式面向崩溃恢复，读代码无从按版本遍历读旧行）。同时 `DB_ROLL_PTR` 直接指向 undo 页内偏移，读写效率很高。
4. **快照读不用加锁，那为什么 `SELECT` 还会被阻塞？** 常见三种情况：① 表结构变更 DDL 正在等 MDL 或持有 MDL 排他锁，SELECT 被 `Waiting for table metadata lock` 卡住（这是元数据锁，和 MVCC 无关）；② 执行的是 `SELECT ... FOR SHARE` / `FOR UPDATE`（当前读）；③ 隔离级别设为 **SERIALIZABLE**，普通 `SELECT` 自动加共享锁。普通快照 SELECT 之间、普通快照 SELECT 与普通行更新（非 DDL）之间理论上不会互相阻塞。
5. **MVCC 性能开销大吗？undo 链遍历什么时候成为瓶颈？** 理想情况下链头最新版本就对当前快照可见（OLTP 热数据大部分是最新已提交版本），直接 O(1) 返回，开销很小；真正的性能杀手是**长事务导致旧版本无法 purge**，或者**单行被极高频更新产生超长版本链且当前查询需要很老的快照**，这时沿着 `DB_ROLL_PTR` 跨多个 undo 页跳读（还可能触发磁盘 I/O 读 undo 页），查询延迟会成倍放大。
6. **InnoDB 的 `DELETE` 记录什么时候真正消失？** 删除事务提交后仍留存在 B+ 树页中并标有删除标记（delete mark），目的是让老 ReadView 还能判断“在我快照时点它还在”；等没有任何活跃 ReadView 能看到这个删除动作之后，由 **purge 线程** 异步物理删除聚簇记录以及对应的二级索引记录，并回收相关 undo 空间。
