---
title: "MySQL 中 INNER JOIN、LEFT JOIN 和 RIGHT JOIN 的区别是什么？"
order: 50
difficulty: "简单"
frequency: "高频"
summary: "解析三种连接方式的保留语义、驱动表选择、ON 与 WHERE 过滤差异及外连接优化陷阱。"
---

## 核心结论

三者的区别核心在于**匹配失败时是否保留某一方表的行**：

- **INNER JOIN（内连接）**：只返回两张表中**满足 ON 连接条件**的交集记录；两边任一方匹配不上，该行直接丢弃，两表地位完全对等（写法上换位置结果不变）。
- **LEFT JOIN（左外连接）**：以左表为基准（**保留左表全部行**），去右表找匹配项；右表匹配不到时，右表的所有列用 **NULL** 填充输出。常用于“主表 + 扩展信息/统计副表”，典型如“查询所有用户及其订单数（没下过单的也要显示 0）”。
- **RIGHT JOIN（右外连接）**：与 LEFT JOIN 完全镜像——**保留右表全部行**，左表匹配不到补 NULL。两者表达能力等价，任何 `A RIGHT JOIN B` 都能等价改写成 `B LEFT JOIN A`（只需把 ON 条件里的表别名对应调整）。实际工程规范中为了可读性和统一心智，团队通常**统一只用 LEFT JOIN**，少用 RIGHT JOIN。

## 底层原理 / 机制

### 1. 逻辑执行过程与 NULL 扩展（Outer Join Null-Extension）

SQL 逻辑上把连接分为三步：**交叉/匹配 → ON 条件过滤 → 外连接补行（空值扩展）**。

1. 左表每一行都保留一次“入场资格”；
2. 去右表按 ON 条件查找匹配行：找到则拼接输出；**没找到（或者 ON 条件判断为 NULL/未知）时，仍然输出左表该行，但右表部分全部补 NULL**。

这里有一个极关键的细节：**ON 条件为 NULL（三值逻辑中的 UNKNOWN）时也视为不匹配**。例如 ON 条件是 `a.id = b.a_id AND b.status = 1`，如果某行右表 `status` 为 NULL，ON 结果不为 TRUE，左表该行依然会被保留并输出全 NULL 的右表列——这一点和 WHERE 的行为截然不同（见下文）。

### 2. ON 条件 vs WHERE 条件（外连接面试第一坑）

这是考 LEFT JOIN 最容易翻车的地方。把右表的过滤条件写在 **ON** 里还是写在 **WHERE** 里，结果完全不同：

- 写在 `ON` 中：只决定“右表哪些行能拼上来”，**不影响左表保留行**。即使右表没有满足 `b.status = 1` 的行，左表照样显示，只是右表列全是 NULL。
- 写在 `WHERE` 中：外连接补 NULL 动作发生在 ON 阶段，**WHERE 是在补完 NULL 之后做最后过滤**。一旦写 `WHERE b.status = 1`，那些右表补了 NULL 的行 `NULL = 1` 结果为 UNKNOWN，会被 WHERE 直接筛掉——结果只剩下匹配成功的行，**LEFT JOIN 被悄悄退化成了 INNER JOIN**！

如果确实要在 LEFT JOIN 下过滤右表且保留未匹配左行，写法要么把条件放进 ON，要么在 WHERE 里写成 `WHERE (b.status = 1 OR b.id IS NULL)`（注意 `b.status IS NULL` 和 `b.id IS NULL` 的区别：如果右表合法行本身 `status` 就可能为 NULL，用 `b.status IS NULL` 会把“匹配上了但 status 是 NULL”的行也错误保留，应该用右表主键 `b.id IS NULL` 判断是否真的没匹配上）。

### 3. 驱动表（Driving Table）与被驱动表（Driven Table）

MySQL 对 JOIN 的执行大多采用 **Nested-Loop Join（嵌套循环连接）** 及其变种：

- 外层循环遍历**驱动表**，内层循环根据 ON 条件去**被驱动表**查索引（如果能走索引，就是 Index Nested-Loop Join，效率极高；如果被驱动表 ON 列无索引，会退化为 Block Nested-Loop Join 扫描被驱动表，MySQL 8.0 还引入了 **Hash Join** 应对无索引等值连接）。
- **LEFT JOIN / RIGHT JOIN 的驱动表通常是固定的**（逻辑语义决定左外连接一般左表做驱动表；MySQL 优化器对 LEFT JOIN 做表序交换的限制非常严格，通常保持左外顺序以简化 NULL 语义处理），所以左表要尽量小、或左表的筛选条件要尽量收敛。
- **INNER JOIN 优化器可以自由交换驱动顺序**：优化器基于成本估算选择“先过滤后连接代价更小”的表做驱动表。经验法则“小表驱动大表”对 INNER JOIN 由优化器自动权衡（如果大表被驱动且连接键有索引，大表走索引回表成本也很低；如果内层全表扫描，小表驱动才会显著降低循环次数）。
- 外连接专用优化：当被驱动表连接键有唯一索引（如右表主键）时，驱动表每行最多匹配一条，优化器可以使用 `eq_ref` 甚至做外连接消除/简化优化（若 WHERE 条件又把它变成内连接语义，优化器内部也会把外连接简化为内连接来调整顺序，即 outer join simplification）。

### 4. MySQL 不支持 FULL OUTER JOIN

MySQL（包括 8.0）原生**不支持 `FULL OUTER JOIN`（全外连接）**语法（PostgreSQL、Oracle、SQL Server 支持）。业务上如果确实需要保留左右两边所有不匹配行，只能用两个外连接加 `UNION` 模拟：

- 左半部分：`A LEFT JOIN B ON ...` 拿左表全部及匹配项；
- 右半部分补集：`A RIGHT JOIN B ON ... WHERE A.id IS NULL`（或 `B LEFT JOIN A` 取 A 侧为 NULL 的部分）拿右表独有项；
- 两段用 `UNION`（去重，防交叉重叠）拼起来。用 `UNION ALL` 时必须确保第二段只取 A 侧 NULL 的不相交子集，避免重复。

## 关键对比或 SQL 示例

假设有两张表：`users(id, name)` 和 `orders(id, user_id, status)`。数据：用户 1（有 status=1 订单）、用户 2（有 status=0 未支付订单）、用户 3（无订单）。

| 查询写法 | 用户 1 | 用户 2 | 用户 3 | 说明 |
| --- | --- | --- | --- | --- |
| `users INNER JOIN orders ON u.id=o.user_id` | 出现 | 出现 | 不出现 | 只保留有订单的用户 |
| `users LEFT JOIN orders ON u.id=o.user_id` | 出现 | 出现 | 出现（订单列全 NULL） | 保留全部 3 个用户 |
| `orders RIGHT JOIN users ON u.id=o.user_id` | 出现 | 出现 | 出现（订单列全 NULL） | 与上一行完全等价 |
| `users LEFT JOIN orders ON ... AND o.status=1` | 出现（有效订单） | 出现（订单列全 NULL） | 出现（订单列全 NULL） | ON 过滤右表，左表不丢行 |
| `users LEFT JOIN orders ON u.id=o.user_id WHERE o.status=1` | 出现 | **不出现** | **不出现** | WHERE 过滤 NULL，退化成 INNER JOIN |

```sql
-- 建表示例
CREATE TABLE users (
    id BIGINT PRIMARY KEY,
    name VARCHAR(50) NOT NULL
);
CREATE TABLE orders (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    status TINYINT NOT NULL DEFAULT 0,
    KEY idx_user_status (user_id, status)   -- 覆盖连接键与状态过滤的联合索引
);

-- 1. 正确姿势：统计每个用户的已支付订单数（没订单的用户也要保留，数量为 0）
SELECT u.id, u.name, COUNT(o.id) AS paid_order_cnt
FROM users u
LEFT JOIN orders o
  ON o.user_id = u.id
 AND o.status = 1                 -- 条件放 ON 里：用户 2 和 3 依然保留
GROUP BY u.id, u.name;
-- 注意这里必须用 COUNT(o.id) 而不是 COUNT(*)，否则没订单的用户会因为右表补 NULL 行被 COUNT(*) 计成 1！

-- 2. 错误姿势对比：条件放 WHERE 会把用户 2、3 滤掉
SELECT u.id, COUNT(o.id) AS cnt
FROM users u
LEFT JOIN orders o ON o.user_id = u.id
WHERE o.status = 1
GROUP BY u.id;

-- 3. 反连接（Anti-Join）：查找“从未下过单”的用户（NOT IN 遇 NULL 的坑见下文）
SELECT u.id, u.name
FROM users u
LEFT JOIN orders o ON o.user_id = u.id
WHERE o.id IS NULL;

-- 4. INNER JOIN 驱动顺序与 Hash Join 观察（MySQL 8.0 EXPLAIN 看 type 列）
EXPLAIN SELECT u.name, o.id
FROM users u
JOIN orders o ON o.user_id = u.id
WHERE u.name = 'Tom';
```

## 面试高频追问与避坑点

1. **为什么 `COUNT(*)` 在 LEFT JOIN 分组统计时结果偏大？** 当左表某行匹配不到右表时，结果集里依然有一行（右表列全 NULL）。`COUNT(*)` 统计的是行数，会把这一行算成 1；而 `COUNT(o.id)` 只统计非 NULL 值，结果才是正确的 0。这是写“用户及其订单数”SQL 时最经典的错误。
2. **`NOT IN` 和 `LEFT JOIN ... IS NULL` 查不存在的数据有区别吗？** 有坑！如果子查询 `SELECT user_id FROM orders` 的结果里混入了哪怕一个 `NULL`，`u.id NOT IN (1, 2, NULL)` 对不在这集合里的用户也会返回 UNKNOWN，导致**查不出任何结果**。用 `NOT EXISTS` 或 `LEFT JOIN ... WHERE o.id IS NULL` 则对 NULL 免疫，更安全且通常可走索引。
3. **LEFT JOIN 一定比 INNER JOIN 慢吗？** 不一定。如果 LEFT JOIN 的右表连接键有索引且只需小范围查找，两者开销接近；而且 MySQL 优化器发现 WHERE 条件能消除 NULL 补行（如 `WHERE o.id IS NOT NULL`）时，内部会把外连接自动简化为内连接来选驱动顺序。真正的性能差异来自业务结果集本身需要保留更多行，或者 `WHERE` 误写导致结果膨胀后又走 filesort。
4. **`JOIN` 不写连接条件（或 ON 1=1）会怎样？** 内连接退化为笛卡尔积（Cross Join），M 行 × N 行爆炸增长；MySQL 语法允许省略 ON 直接 `CROSS JOIN` 或逗号连接，但生产环境极易因漏写 ON 字段（例如把 `a.id = b.user_id` 写成 `a.id = a.id`）产生笛卡尔积把数据库打挂。另外 MySQL 对逗号连接 `FROM a, b WHERE a.id=b.aid` 与显式 `INNER JOIN` 在混合外连接时的优先级处理有差异，推荐统一用显式 `JOIN ... ON`。
5. **右表一对多导致左表数据“翻倍”怎么避免？** LEFT JOIN 若左表一行在右表匹配到 5 行，结果就会出现 5 行（左表列重复 5 次）。如果业务只想要左表主行或一对一扩展，必须在右表侧先聚合（如子查询按 `user_id GROUP BY` 后再 JOIN）或去重，不能盲目直接 LEFT 再 DISTINCT 掩盖问题（DISTINCT 可能带来昂贵的临时表排序）。
