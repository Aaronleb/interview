---
title: "MySQL 的查询优化器如何选择执行计划？"
order: 71
difficulty: "中等"
frequency: "高频"
summary: "深入解析 MySQL 基于成本的优化器（CBO）如何通过统计信息与成本估算选择执行计划。"
---

## 核心结论

MySQL 的查询优化器（Optimizer）本质上是一个**基于成本的优化器（Cost-Based Optimizer，CBO）**。对于一条 SQL，优化器会先经过语法与语义解析、查询重写（如常量折叠、条件简化、子查询改写、外连接消除等），然后针对逻辑执行计划枚举大量**物理执行方案**，估算每个方案消耗的 **I/O 成本 + CPU 成本**，最终选择估算总成本最低的那个方案交给执行器执行。

需要特别注意的是：**成本最低不等于真实运行最快**。成本估算高度依赖存储引擎提供的**统计信息（Statistics）**（如表行数、索引基数 Cardinality、数据页数等）。当统计信息过期、采样不准、数据倾斜或 SQL 写法导致优化器误判时，就会出现“选错索引、驱动表选反、小表驱动大表失效、索引下推失效”等线上慢查询问题。

## 底层原理 / 机制

### 1. 查询处理的整体链路

一条 SQL 在 Server 层与存储引擎层之间大致经历：

1. **解析器（Parser）**：词法分析、语法分析，生成解析树（Parse Tree）。
2. **预处理器与查询重写（Resolver / Rewriter）**：检查表和列是否存在、权限校验、别名展开、常量传递（如 `a = 1 AND b = a + 1` 改写为 `b = 2`）、`IN` 子查询转 `EXISTS` 或半连接（Semi-join）物化策略选择。
3. **优化器（Optimizer）**：决定访问路径（Access Path），包括用哪个索引、走全表扫描（ALL）还是索引扫描（index/range/ref/const）、表连接顺序（Join Order）、连接算法（Nested-Loop Join 及变体 BNL/BKA/Hash Join）、是否使用临时表（Using temporary）、是否文件排序（Using filesort）。
4. **执行器（Executor）**：按照优化器生成的计划调用存储引擎接口逐行获取数据。MySQL 执行模型偏向“迭代器/火山模型”的思想，一次 `Next()` 调用返回一行。

### 2. 单表访问路径的选择与成本估算

对单表查询，优化器会为每个可用索引计算“范围扫描（range）”成本，并与全表扫描（ALL）或索引全扫描（index）比较：

- **I/O 成本**：把相关数据页读入 Buffer Pool 的代价。`mysql.server_cost` 表中 `io_block_read_cost` 默认约为 1.0（内存页和磁盘页默认估算值未做细致区分，因此缓冲池命中率也会影响真实表现）。
- **CPU 成本**：遍历索引项、回表后比较 WHERE 条件、排序等操作消耗。`row_evaluate_cost` 默认约 0.1，`row_compare_cost` 等参数共同构成评估模型。
- **回表代价**：这是优化器放弃二级索引的核心原因。如果根据索引统计信息估算出 `WHERE` 条件会命中 20% 的行，那么扫描索引 + 20% 次随机回表的成本，往往会超过顺序扫描聚簇索引全表的成本。这就是为什么**小范围查询走索引、大范围查询反而全表扫描**。
- **行数估算依据**：范围查询通过引擎层 `records_in_range` 接口对索引 B+ 树做两次定位（找边界），结合数据页大小与采样统计估算行数；等值查询（`ref`）直接依赖索引基数（Cardinality）估算平均重复次数（行数 / 基数）。

### 3. 多表连接的决策：连接顺序与访问方式

多表 JOIN 时，优化器要同时决定“**谁是驱动表**”和“**被驱动表怎么查**”：

- 嵌套循环连接下，被驱动表如果能走索引（`ref`/`eq_ref`），连接成本大约是 `驱动表扫描行数 × 被驱动表单次索引查找成本`，远小于被驱动表全表扫描的笛卡尔积式代价。因此优化器通常倾向于**小结果集当驱动表**，并以被驱动表能否走索引作为重要权衡。
- MySQL 使用基于动态规划（贪心剪枝）的连接顺序搜索。`optimizer_search_depth` 默认根据表数量自动调整（通常为 62 即自动），当 JOIN 表过多（如超过十几张）时，搜索空间爆炸，优化器可能因超时或剪枝找不到全局最优连接顺序。
- 哈希连接（Hash Join）在 MySQL 8.0.18 引入、8.0.20 起默认替代普通 BNL（Block Nested-Loop）：当被驱动表无索引可用时，对驱动表结果集在内存（受 `join_buffer_size` 限制）建哈希表，避免被驱动表反复全扫或大量磁盘临时文件。

### 4. 统计信息、直方图与干预手段

InnoDB 默认通过**随机采样数据页**（`innodb_stats_persistent_sample_pages` 默认 20 个页）估算持久化统计信息，因此大表上的 Cardinality 可能存在明显偏差。此外：

- **直方图（Histogram）**：MySQL 8.0 引入 `ANALYZE TABLE t UPDATE HISTOGRAM ON col`，用于**无索引列**或数据倾斜列的值分布估计（优化器原生基数对倾斜值“均值估算”会严重失真）。
- **Trace 分析**：通过 `OPTIMIZER_TRACE` 可以精确查看优化器评估了哪些访问路径、每项成本是多少、为何放弃某个索引，这是定位“为什么不用我想要的索引”的最硬核工具。
- **人为干预**：`FORCE INDEX` / `IGNORE INDEX` / `USE INDEX` 强制索引选择，`STRAIGHT_JOIN` 强制连接顺序，`JOIN_ORDER` / `INDEX` 等 Optimizer Hint（8.0 支持）比裸 Force 更灵活。

## 关键对比或 SQL 示例

| 执行计划要素 / 现象 | 背后优化器逻辑 | 常见误判或风险点 |
| --- | --- | --- |
| `type: ref` vs `type: ALL` | 比较索引查找 + 回表成本与全表扫描成本 | 数据倾斜或统计过期导致把高选择度查询估成全扫 |
| 驱动表是小结果集 | 减少外层循环次数，降低被驱动表查找总次数 | 未走索引的驱动表结果集大时，成本模型可能选错驱动顺序 |
| `Using filesort` | 排序成本高于利用现有索引天然顺序扫描的成本 | 多字段 ORDER BY 方向/顺序与联合索引不匹配 |
| `Using index`（覆盖索引） | 无需回表，省掉大量 CPU 与随机 I/O 成本 | 为强行覆盖索引而 SELECT 过多列，反而增大索引体积 |
| `Using index condition`（ICP） | 在存储引擎层先用索引列过滤部分 WHERE 条件 | 非索引列过滤仍需回表，高回表率时优化器可能直接放弃索引 |

```sql
-- 1. 查看优化器选中的执行计划与额外信息
EXPLAIN SELECT o.id, o.amount
FROM orders o
WHERE o.user_id = 10086 AND o.status = 1
ORDER BY o.create_time DESC
LIMIT 20;

-- 2. 查看优化器详细的成本计算与候选方案（需 5.6+，会话级开启）
SET SESSION optimizer_trace = 'enabled=on';
SELECT * FROM orders WHERE user_id = 10086;
SELECT TRACE FROM information_schema.OPTIMIZER_TRACE\G
SET SESSION optimizer_trace = 'enabled=off';

-- 3. 刷新持久化统计信息（解决统计过期导致选错索引）
ANALYZE TABLE orders;

-- 4. 对数据倾斜且无索引的列创建直方图（MySQL 8.0+）
ANALYZE TABLE orders UPDATE HISTOGRAM ON status WITH 32 BUCKETS;

-- 5. 成本模型常量调整（非特殊场景不建议线上乱改）
SELECT * FROM mysql.server_cost;
SHOW VARIABLES LIKE 'optimizer_switch'; -- 可查看 semi-join、ICP、MRR 等开关
```

## 面试高频追问与避坑点

1. **明明有索引为什么不用？** 回答时不要只说“索引失效”，要分两类：一类是**语法导致无法走 B+ 树有序性**（最左前缀不匹配、对索引列做函数运算或隐式类型转换导致规则变化、范围查询列后面的列无法继续走有序查找等）；另一类是**优化器主动放弃**（估算命中行占比过高，回表成本超过全表扫描）。
2. **隐式类型转换一定索引失效吗？** 不能一刀切。核心看**转换发生在索引列上还是被比较常量上**。如 `int` 列与字符串比较 `'123'`，MySQL 把列转成浮点数参与比较会导致索引失效；而字符串列（varchar）与数字 `123` 比较时把常量转成字符串规则较复杂（如 utf8mb4 与数字比较通常把字符串列转 double），因此实践中强调“传参类型与列类型严格一致”。
3. **`ORDER BY` 为什么有时走索引有时 filesort？** 只有当排序方向、排序列顺序与索引一致（含 DESC 索引特性，8.0 支持真正的降序索引，5.7 的 DESC 只是语法兼容）且 `WHERE` 前缀条件能连续定位时，才能按索引顺序直接吐出数据，省去排序；一旦中间跳过列、混合 ASC/DESC 方向冲突或 `LIMIT` 在过滤后效率不如直接排序，优化器可能选 filesort。
4. **范围查询（range）后为什么索引列不能继续用于精确定位排序？** 范围查找在 B+ 树里锁定了连续区间，但下一排序键在多个不同 range 值之间是交错无序的（例如 `WHERE a > 1 ORDER BY b`），只能对结果做 filesort，这属于经典考点。
5. **分析慢 SQL 的标准动作？** 先 `EXPLAIN` 看 `type`、`key`、`rows`、`filtered`、`Extra`；`rows × filtered` 与真实处理行数（`EXPLAIN ANALYZE` 可查看实际执行行数与耗时，8.0.18+）偏差大时优先怀疑统计信息失真，执行 `ANALYZE TABLE` 并配合 `OPTIMIZER_TRACE` 深入分析。
