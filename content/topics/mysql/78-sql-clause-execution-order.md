---
title: "SQL 中 select、from、join、where、group by、having、order by、limit 的执行顺序是什么？"
order: 78
difficulty: "中等"
frequency: "高频"
summary: "辨析 SQL 各子句的标准逻辑执行顺序与 MySQL 优化器物理执行顺序的差异及别名规则。"
---

## 核心结论

SQL 各子句的**标准逻辑执行顺序**（即从用户视角推导结果集先做什么后做什么）是：

**`FROM`（含 `JOIN ... ON`） → `WHERE` → `GROUP BY` → `HAVING` → `SELECT`（含 `DISTINCT`、窗口函数计算） → `ORDER BY` → `LIMIT`（含 `OFFSET`）**。

理解这个顺序的两个关键前提是：
1. **逻辑顺序 ≠ 物理执行顺序**：SQL 是声明式语言，上面顺序只是逻辑语义模型。MySQL 优化器（CBO）实际执行时会为了性能做**谓词下推、连接顺序重排（决定先 join 哪两张表）、索引选择、提前 LIMIT 短路**，不会真把笛卡尔积全部算出来再筛。
2. **别名可见性由逻辑顺序直接决定**：因为 `WHERE` 在 `SELECT` 之前执行，所以**标准 SQL（及 MySQL）中 `WHERE` 子句不能使用 `SELECT` 里定义的列别名**，而 `ORDER BY` 在 `SELECT` 之后执行，所以 `ORDER BY` 可以使用 `SELECT` 别名。

## 底层原理 / 机制

### 1. 逐步拆解逻辑执行过程

假设有一条涵盖所有子句的复杂查询：

```sql
SELECT dept_id, AVG(salary) AS avg_sal, COUNT(*) AS cnt
FROM employee e
LEFT JOIN dept d ON e.dept_id = d.id
WHERE e.status = 1
GROUP BY dept_id
HAVING AVG(salary) > 10000
ORDER BY avg_sal DESC
LIMIT 10;
```

逻辑上数据库这样处理数据：

1. **`FROM` + `JOIN ... ON`**：确定数据来源，先生成驱动表（笛卡尔积）与连接条件 `ON` 的结果。注意 `LEFT JOIN` 的特殊性：先按 `ON` 匹配，然后把左表中在 `ON` 阶段未匹配上的行**保留**并补 NULL（右外连接同理）。这也解释了为什么外连接中放在 `ON` 里的右表过滤条件不会过滤掉左表未匹配行，而放在 `WHERE` 里会（下文详述）。
2. **`WHERE`**：对 `FROM/JOIN` 输出的行逐行做行级过滤（`WHERE` 阶段**不能出现聚合函数** `SUM`、`AVG` 等，因为分组还没发生）。过滤后 `NULL` 参与比较结果为 UNKNOWN 的行也会被剔除（三值逻辑）。
3. **`GROUP BY`**：把剩余行按键分组，每个分组折叠成一行，非聚合列出现在 SELECT 中必须符合函数依赖（MySQL 5.7.5+ 默认开启 `ONLY_FULL_GROUP_BY` 强制检查，否则随意 SELECT 非分组列会报 1055 错误）。
4. **`HAVING`**：对分组后的结果做组级过滤，可以使用聚合函数，也可以用 `GROUP BY` 的列。它筛掉的是“组”而不是原始“行”。
5. **`SELECT`**：计算目标列表达式、`AVG(salary)` 等聚合值，并为 `avg_sal` 等起别名；同时计算**窗口函数**（如 `ROW_NUMBER() OVER (...)`，窗口函数逻辑上在 `HAVING` 之后、`DISTINCT` 和 `ORDER BY` 之前计算，所以窗口函数也不能直接写在 `WHERE` 里）；最后执行 `DISTINCT` 去重。
6. **`ORDER BY`**：对 `SELECT` 产出的结果按指定列或表达式排序。它能看到 `SELECT` 别名，也能引用不在 `SELECT` 列表里的列（若未启用 DISTINCT 或与 DISTINCT 兼容）。
7. **`LIMIT [OFFSET,] count`**：在排序完成后截取前 N 行。**无 `ORDER BY` 的 `LIMIT` 结果顺序是不确定的**，分页深翻时必须配合稳定排序键。

### 2. 逻辑顺序与物理执行顺序的区别

MySQL 执行器与存储引擎实际跑的时候不会机械照抄上面的顺序：

- **连接重排**：即使 SQL 写 `A JOIN B`，优化器分析后可能认为用 B 当驱动表、A 走被驱动表索引成本更低（`STRAIGHT_JOIN` 可强制 A 先 B 后）。
- **条件提前过滤**：`WHERE` 里只涉及单表的条件可能被优化器**下推**到该表扫描时立即过滤（比如存储引擎层过滤、ICP 索引条件下推），而不是等所有表 JOIN 完再过滤。例如 `WHERE d.name = '研发部'` 可能在扫 `d` 表时就用索引筛好了，只拿筛完的部门 ID 去关联 `employee`。
- **LIMIT 短路**：如果没有 GROUP BY 且 LIMIT 很小，存储引擎取够前 20 行就不再继续扫描后续行（这就是很多分页查询“越往后 LIMIT 越慢”或者深分页 OFFSET 巨大时前面白扫描的原因）。

## 关键对比或 SQL 示例

| 子句位置 | 能否用 SELECT 别名 | 能否用聚合函数 | 典型报错或误区 |
| --- | --- | --- | --- |
| `WHERE` | **不能**（执行早于 SELECT） | **不能**（分组未完成） | `WHERE avg_sal > 5000` 报 Unknown column 或 Invalid use of group function |
| `GROUP BY` | 能（MySQL 扩展支持，标准 SQL 较严） | 不能（标准 SQL 语义） | 受 `sql_mode` 与版本影响，建议写原列名最稳妥 |
| `HAVING` | 能（MySQL 支持） | 能 | `HAVING` 不用索引走排序过滤，过度过滤耗时 |
| `SELECT` | 定义别名的地方 | 能（用于聚合/窗口内部表达式） | 同一 SELECT 表达式里引用同级别名（`SELECT a AS x, x+1`）在 MySQL 部分场景可用但不通用 |
| `ORDER BY` | **能** | 能（写聚合表达式或 SELECT 别名） | 混合 ASC/DESC 与联合索引方向不一致导致 filesort |
| `LIMIT` | 不涉及列表达式 | 不涉及 | 大 OFFSET 导致回表和扫描行数爆炸 |

```sql
-- 1. 错误示范：WHERE 中引用 SELECT 别名
-- SELECT salary * 12 AS annual_sal FROM employee WHERE annual_sal > 200000; -- ERROR 1054 Unknown column

-- 正确写法：WHERE 中写完整表达式
SELECT salary * 12 AS annual_sal
FROM employee
WHERE salary * 12 > 200000
ORDER BY annual_sal DESC
LIMIT 10;

-- 2. 别名可见性的进阶细节（MySQL 方言特性，面试易加分）
-- MySQL 允许在 GROUP BY、HAVING、ORDER BY 中引用 SELECT 别名
SELECT dept_id AS d_id, AVG(salary) AS avg_sal
FROM employee
GROUP BY d_id
HAVING avg_sal > 8000
ORDER BY avg_sal DESC;

-- 3. LEFT JOIN 条件写在 ON 与 WHERE 的天壤之别
-- (a) ON 中过滤右表：左表员工全部保留，未匹配部门字段补 NULL
SELECT e.name, d.dept_name
FROM employee e
LEFT JOIN dept d ON e.dept_id = d.id AND d.status = 1;

-- (b) WHERE 中过滤右表：会把右表补 NULL 的行也一起过滤掉（NULL = 1 为 UNKNOWN），退化成 INNER JOIN 效果！
SELECT e.name, d.dept_name
FROM employee e
LEFT JOIN dept d ON e.dept_id = d.id
WHERE d.status = 1;

-- 4. 查看优化器真正是怎么安排连接和条件顺序的
EXPLAIN FORMAT=JSON
SELECT e.name, d.dept_name
FROM employee e JOIN dept d ON e.dept_id = d.id
WHERE d.status = 1 AND e.salary > 10000;
```

## 面试高频追问与避坑点

1. **为什么 `WHERE` 不能用 `SELECT` 别名，而 `HAVING` 和 `ORDER BY` 可以？** 因为逻辑上 `WHERE` 执行时 `SELECT` 根本还没算出来，列名在当前作用域里不存在；而 `HAVING` 和 `ORDER BY` 都在 `SELECT` 之后执行，别名已经绑定到表达式上了。注意 SQL 标准非常严格（标准里 HAVING 对别名的支持取决于方言），MySQL 允许，PostgreSQL 的 WHERE 不支持但 HAVING 支持，不同数据库面试或跨库迁移时要注意差异。
2. **`HAVING` 和 `WHERE` 都放过滤条件，谁先执行、性能差多少？** `WHERE` 一定在分组前过滤原始行，`HAVING` 在分组后过滤组。如果把本属于单表行的条件写在 `HAVING` 里（如 `HAVING salary > 5000`），会导致本可提前过滤掉的行全部参与分组聚合，白白浪费 CPU 和临时表空间。**能用 `WHERE` 提前筛掉的条件绝不要留到 `HAVING`**，除非 `HAVING` 是为了引用别名写法更短且数据量极小。
3. **窗口函数（如 `ROW_NUMBER()`）处于执行顺序的哪个位置？** 在 `WHERE`、`GROUP BY`、`HAVING` **之后**，在 `ORDER BY` 和 `LIMIT` **之前**。因此想按窗口函数结果过滤（例如每组取最新一条 `ROW_NUMBER() = 1`），必须套一层子查询或 CTE（`WITH ranked AS (...) SELECT ... FROM ranked WHERE rn = 1`），不能直接 `WHERE rn = 1`。
4. **`JOIN` 的执行顺序就是 SQL 写的从左到右顺序吗？** 逻辑语义上左深树（left-deep tree）按书写顺序求值连接是理解基础，但 MySQL 优化器**有权调整内连接（INNER JOIN）的表连接顺序**（通过成本估算），除非使用 `STRAIGHT_JOIN` 强制固定顺序。而外连接（`LEFT JOIN`）由于保留左表行的语义约束，连接顺序调整受到严格限制（不能随便把一个 LEFT JOIN 改到另一个表后面）。
5. **`DISTINCT` 和 `ORDER BY` 谁先谁后？** 逻辑上 `SELECT` 求值后先做 `DISTINCT` 去重再 `ORDER BY` 排序（所以 `ORDER BY` 引用未出现在 `SELECT` 列表中的列时若与 `DISTINCT` 冲突可能报错，如 MySQL 报错 `Expression #1 of ORDER BY clause is not in SELECT list... incompatible with DISTINCT`），了解这点可以避免写出去重后排序引用外部列的奇怪 SQL。
