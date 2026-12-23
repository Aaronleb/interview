---
title: "数据库的脏读、不可重复读和幻读分别是什么？"
order: 27
difficulty: "中等"
frequency: "高频"
summary: "通过事务时序对比脏读、不可重复读与幻读的本质差异，并说明 InnoDB 的解决机制与混用陷阱。"
---

## 核心结论

这三种现象都是事务并发执行时因隔离不足产生的数据异常，核心区别在于**“读到了什么不该读的东西”**：

- **脏读（Dirty Read）**：事务 A 读到了事务 B **尚未提交**（随后可能回滚）的修改数据。数据本身是“脏”的、不一定真实存在过。
- **不可重复读（Non-Repeatable Read）**：同一事务内，**按相同条件两次读取同一行/同一批已知记录**，读到的某行**列值不同**（或该行被删没了），原因是另一个事务在中间**修改（UPDATE）或删除（DELETE）并提交**了这行。重点是**已存在数据的值变了**。
- **幻读（Phantom Read）**：同一事务内，**按相同条件两次执行范围查询**，第二次查询**多出了第一次没见过的行（或少了行）**，就像出现“幻影”一样，原因是另一个事务在中间**插入（INSERT）**了满足条件的新行并提交。重点是**结果集的行数/记录集合变了**（MySQL 官方文档与部分教材对幻读定义涵盖新增与删除，面试中以“范围查询结果集记录发生变化、核心是新增幻影行”讲清楚最稳妥）。

隔离级别对应关系：读未提交（RU）三者都可能发生；读已提交（RC）解决脏读，但存在不可重复读和幻读；标准可重复读（RR）解决前两者；串行化（SERIALIZABLE）全部避免。**InnoDB 在 RR 下通过 MVCC 快照读 + 当前读 Next-Key Lock，在各自纯粹使用时都能避免幻读**，但如果快照读与当前读混用，仍可能出现业务层面的幻读现象。

## 底层原理 / 机制

### 1. 三类异常的对比本质

为什么不可重复读和幻读经常被搞混？因为它们都表现为“同一个事务里两次查询结果不一样”。区分抓手是 SQL 标准对它们的定义视角：

- **不可重复读针对“特定已知行的内容”**：你第二次去查 `id = 1` 这一行，结果 `balance` 从 100 变成了 200。它的根源是对**已存在行的 UPDATE/DELETE**。
- **幻读针对“满足某个谓词（WHERE 条件）的行集合”**：你第一次查 `WHERE age > 18` 返回 10 行，第二次查同样条件返回 12 行，多出来的两行是别的事务刚插进来的。它的根源是对**新行的 INSERT**（若按广义定义也包含满足条件的行被 DELETE 掉）。

### 2. InnoDB 如何分别解决它们

- **解决脏读**：依靠 MVCC 的可见性判断。当事务 A 读取某行时，发现聚簇索引隐藏列 `DB_TRX_ID` 对应的事务尚未提交（或在当前 ReadView 的活跃事务列表 `m_ids` 中，或大于等于 `low_limit_id`），就绝不会把这份未提交的最新数据返回给事务 A，而是顺着 `DB_ROLL_PTR` 去 undo log 找上一个已提交的可见版本。若使用锁定读（如 `FOR SHARE`），则会被未提交事务持有的 X 锁直接阻塞，同样读不到未提交脏数据。
- **解决不可重复读（RR 级别）**：事务 A 在 RR 下第一次普通 SELECT 时生成 ReadView 并缓存到事务对象中，后续普通 SELECT 复用这个固定 ReadView。即使事务 B 把 `id=1` 改成 200 并提交（其事务 ID 大于 A 的 ReadView 高水位或在生成后才提交），事务 A 第二次读时发现最新版本对旧 ReadView 不可见，仍沿着 undo 链拿到 `balance=100` 的旧版本。RC 则每次 SELECT 重建 ReadView，所以第二次能读到 200。
- **解决幻读（RR 级别，InnoDB 的双保险）**：
  - **快照读路径**：普通 `SELECT` 复用旧 ReadView。即使事务 B 插入了满足条件的新行并提交，新行的 `DB_TRX_ID` 不在旧快照可见范围内，A 第二次普通 SELECT 依然看不到这批新行。
  - **当前读路径**：事务 A 执行 `SELECT ... FOR UPDATE` 或 `UPDATE ... WHERE age > 18` 时，InnoDB 加 **Next-Key Lock**（例如锁住 `(18, +∞)` 的间隙与边界记录），事务 B 想在 `age=20` 处插入新行会被 Gap Lock 阻塞，直到 A 提交，因此也读不到幻影行。

### 3. 为什么 InnoDB RR 下仍会出现“幻读现象”？（经典必考案例）

快照读看的是“过去快照”，当前读看的是“最新提交数据并加锁”，这两条路径看到的数据基准不同：

1. 事务 A（RR）开始，`SELECT * FROM t WHERE id = 20`（普通快照读），返回空（此时 id=20 不存在）。
2. 事务 B 插入 `id=20` 并提交。
3. 事务 A 执行 `UPDATE t SET name='A' WHERE id = 20`（当前读！）。UPDATE 会读到最新已提交的 id=20 记录并成功更新，同时给它加锁。
4. 事务 A 再执行 `SELECT * FROM t WHERE id = 20`（普通快照读）。此时 id=20 已经被事务 A **自己**修改过，`DB_TRX_ID` 变成了事务 A 自己的事务 ID。MVCC 可见性规则第一条就是“**修改自己事务的行对自己永远可见**”，于是这行数据对事务 A 可见了！

此时从事务 A 业务视角看：我一开始查没有，后来又查出来了——仿佛发生了幻读。这不是 InnoDB 的 bug，而是**混用快照读与当前读**导致的语义边界。规避方法：事务开始时用 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 尽早固定快照只是保证普通 SELECT 一致，若业务全程要强一致判断与写入，应在第一步就用 `SELECT ... FOR UPDATE` 把相关行/范围锁住，全程走当前读。

## 关键对比或 SQL 示例

| 异常类型 | 触发操作的类型 | 异常表现 | 首次出现被阻止的隔离级别 | InnoDB RR 的解决手段 |
| --- | --- | --- | --- | --- |
| 脏读 | 读未提交事务的修改（UPDATE/INSERT） | 读到回滚后会消失的错误数据 | READ COMMITTED | MVCC 过滤未提交 DB_TRX_ID，读 undo 旧版本 |
| 不可重复读 | 并发事务 UPDATE / DELETE 已存在行并提交 | 同一行第二次读列值变了（或被删） | REPEATABLE READ | RR 复用同一 ReadView，读取历史版本 |
| 幻读 | 并发事务 INSERT 满足范围条件的新行并提交 | 同一范围条件第二次查询多出“幻影行” | SERIALIZABLE（标准）；InnoDB RR 特殊优化 | 快照读复用 ReadView；当前读用 Next-Key Lock 锁间隙 |

```sql
-- 准备测试表（RR 隔离级别下演示）
CREATE TABLE goods (
    id INT PRIMARY KEY,
    name VARCHAR(32),
    price INT,
    KEY idx_price (price)
) ENGINE=InnoDB;
INSERT INTO goods (id, name, price) VALUES (1, 'book', 50), (2, 'pen', 20);

-- 示例 1：不可重复读（在 RC 下可复现，RR 普通 SELECT 不会复现）
-- 事务 A：
BEGIN;
SELECT price FROM goods WHERE id = 1;  -- 结果 50
-- 事务 B：UPDATE goods SET price = 80 WHERE id = 1; COMMIT;
SELECT price FROM goods WHERE id = 1;  -- RC 下结果为 80（不可重复读）；RR 下仍为 50
COMMIT;

-- 示例 2：RR 下“快照读 + 当前读”混用导致的类幻读现象
-- 事务 A（RR）：
BEGIN;
SELECT * FROM goods WHERE id = 3;          -- ① 普通快照读，结果为空

-- 事务 B 在此时执行并提交：
-- INSERT INTO goods (id, name, price) VALUES (3, 'cup', 30);

-- 回到事务 A 继续执行：
UPDATE goods SET price = 35 WHERE id = 3;  -- ② 当前读，成功更新 1 行
SELECT * FROM goods WHERE id = 3;          -- ③ 普通快照读，却查到了 id=3 这一行！
COMMIT;
```

## 面试高频追问与避坑点

1. **不可重复读包不包括“查不到这条记录了”（DELETE）？** 严格按数据库理论定义，不可重复读指同一行被再次读取时内容改变，**Phantom 与 Non-repeatable read 在 DELETE 场景上存在教材口径差异**：部分资料把“已读的行被删除导致第二次查不到”归入不可重复读，另一部分把“满足条件的行集合减少”也看作广义幻读的一种。面试回答时先给出主流定义（不可重复读侧重 UPDATE 导致值变，幻读侧重 INSERT 导致多出记录），再补一句“部分标准把同一行被 DELETE 删除也视为不可重复读的特殊表现”，展现严谨性即可。
2. **RC 隔离级别下用 `SELECT ... FOR UPDATE` 能防幻读吗？** 在当前这条语句及后续加锁保护上，InnoDB 在 RC 下也会对扫描到的记录加锁，但对于范围内**尚不存在的新行**，RC 不保留 Gap Lock（只锁已有记录），所以锁不住别人插入新行。要做到真正防范围插入幻影，需要 RR 的 Next-Key Lock（或 SERIALIZABLE）。
3. **为什么 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 也救不了上面的混用案例？** 因为它只是让 ReadView 在事务开始时立即创建（默认 RR 是拖到第一条普通 SELECT 才创建 ReadView），只约束普通快照读的可见性。第 ③ 步之所以能查到 id=3，是因为它是**本事务自己 UPDATE 过的行**，MVCC 对“自己修改的行”恒可见，与 ReadView 何时创建无关。
4. **幻读和脏读的根本区别是什么？一句话说清。** 脏读是“时间轴上读了不该读的状态”（读了未提交的数据，这个状态随后可能被回滚抹掉，从未真正生效过）；幻读和不可重复读是“两次读取之间别人提交了真实有效的变更”（你读到的东西都是已提交过的真实数据，只是两次读到的时点不同）。
5. **在 RR 下如果业务要求每次查询都必须看到最新数据，同时又要防幻读，怎么做？** 放弃纯普通快照读，统一使用当前读并加锁，例如 `SELECT ... FOR UPDATE`（或 `FOR SHARE`）查询满足条件的行，依靠 Next-Key Lock 把满足条件的区间锁住，使后续并发 INSERT 无法插进该区间。
