---
title: "MySQL 中使用索引一定有效吗？如何排查索引效果？"
order: 15
difficulty: "中等"
frequency: "高频"
summary: "解析索引失效与优化器弃用索引的常见原因，掌握 EXPLAIN 与统计信息排查法。"
---

## 核心结论

**使用索引不一定有效，甚至可能更慢。** 这里的“无效”要分成两层：第一层是**物理上用不上索引（索引失效）**，由查询写法导致，如违反最左前缀、对索引列做函数运算、隐式类型转换、前导通配符 `LIKE '%abc'` 等；第二层是**语法上能走索引，但优化器基于成本估算主动选择全表扫描**，如条件选择性太低（回表代价高于全表顺序扫描）、统计信息失真导致估算偏差。排查索引效果的标准动作是：**先用 `EXPLAIN`（及 `EXPLAIN ANALYZE`）看执行计划与真实执行统计，再结合 `SHOW INDEX` / `information_schema` 检查索引结构与统计信息健康度，必要时刷新统计信息或用 Optimizer Trace 深挖成本计算过程**。

## 底层原理 / 机制

### 1. 常见索引失效（物理层面无法用于定位）

- **违反最左前缀**：联合索引 `(a, b)` 只查 `b`。
- **索引列上计算或函数**：`WHERE id + 1 = 10`、`WHERE YEAR(create_time) = 2025`（MySQL 8.0 支持函数索引 Functional Indexes，但对普通索引列套函数默认破坏有序性映射）。可改写为 `WHERE create_time >= '2025-01-01' AND create_time < '2026-01-01'`。
- **隐式类型转换**：`VARCHAR` 字段与数字比较 `WHERE code = 123` 会转成 `CAST(code AS DECIMAL)`；字符集/排序规则不一致的 JOIN（如 utf8mb4_bin 与 utf8mb4_general_ci 混用，或 utf8 与 utf8mb4 部分转换场景）也会导致索引无法直接用。
- **`LIKE` 前导通配符**：`LIKE '%foo'`、`LIKE '_foo'`。
- **`OR` 连接的条件列索引不全**：`WHERE a = 1 OR b = 2` 若 `b` 无索引，通常直接全表扫描（可用 `UNION` 改写让各自走索引，配合索引合并 Index Merge 需优化器判断成本划算）。
- **不等于与 `NOT IN`**：`!=`、`<>`、`NOT IN` 一般难以用 B+ 树做高效区间定位，优化器倾向全表扫描（除非过滤性极高或有特殊索引合并场景）。

### 2. 优化器“主动不用”（成本与统计信息层面）

MySQL 是基于成本的优化器（CBO）：成本 ≈ **I/O 成本 + CPU 成本**。

- **回表代价高**：二级索引范围扫描后，需要对每条记录做主键查找（随机 I/O）。当满足条件的记录占总行数比例较大（经验上超过 20%~30%，具体由成本常数与数据页缓存情况决定，并非固定阈值）时，全表扫描顺序读页更便宜。
- **统计信息过时**：InnoDB 持久化统计信息通过采样叶子页估算（默认 `innodb_stats_persistent_sample_pages = 20`），增删大量数据或批量更新索引列后未自动触发重新统计，会导致 `rows` 和选择性估算严重偏离实际。
- **深分页与排序选择偏差**：`ORDER BY` 非索引列或 `LIMIT offset` 过大时，优化器可能基于 `LIMIT` 行数估算做出错误的索引选择。

### 3. 标准排查工具链

1. **`EXPLAIN` 核心列**：
   - `type`：访问类型，从好到差大致 `system > const > eq_ref > ref > range > index > ALL`。`range` 以上通常较好，`index` 是全索引扫描，`ALL` 是全表扫描。
   - `possible_keys` 与 `key`：候选索引与实际选用索引（`NULL` 表示没用索引）。
   - `key_len`：实际用到的索引字节数，用于判断联合索引命中前缀长度。
   - `rows`：优化器估算的扫描行数（估算值！）。
   - `filtered`：满足 WHERE 条件的行占 `rows` 的估算百分比。
   - `Extra`：关注 `Using filesort`、`Using temporary`、`Using where`、`Using index`、`Using index condition`。
2. **`EXPLAIN ANALYZE`（MySQL 8.0.18+）**：实际执行查询并返回真实迭代器执行时间、真实循环次数与真实行数（格式为 `(actual time=... rows=... loops=...)`），能一眼看出“估算 10 行实际扫了 100 万行”的统计失真问题。
3. **Optimizer Trace**：`SET optimizer_trace = 'enabled=on';` 执行 SQL 后查 `information_schema.OPTIMIZER_TRACE`，能看到每个候选索引的 `rows` 估算、`cost` 计算细节以及被放弃的具体原因（如 `cost` 高于 table scan）。
4. **强制索引对照**：`FORCE INDEX (idx_name)` / `USE INDEX` 强制指定后对比真实耗时和 `EXPLAIN ANALYZE` 数据，验证到底是优化器算错成本还是索引本身就不合适。

## 关键对比或 SQL 示例

| 现象 | EXPLAIN 典型特征 | 根因 | 处理方案 |
| --- | --- | --- | --- |
| 联合索引只查第二列 | `key = NULL` 或 `key = idx_ab` 但 `type = index` | 违反最左前缀 | 调整 SQL 条件或调整索引列顺序（低基数可评估 Skip Scan） |
| 字符串列传数字参数 | `key = NULL` | 隐式类型转换 | 参数改为加引号的字符串，保证类型一致 |
| 估算行数远小于实际行数 | `EXPLAIN ANALYZE` 中 `rows` 估算差千倍以上 | 统计信息失真 | `ANALYZE TABLE t;` 刷新统计信息 |
| 能走索引但全表更快 | `type = ALL`，`possible_keys` 有值但 `key = NULL` | 过滤比例高、回表成本高 | 优化为覆盖索引或接受全表扫描 |
| 排序拖垮查询 | `Extra` 有 `Using filesort` | 排序列无匹配索引 | 调整联合索引列顺序匹配 `ORDER BY` |

```sql
-- 1. 基础执行计划检查
EXPLAIN SELECT order_no, amount FROM orders
WHERE tenant_id = 1001 AND create_time >= '2025-01-01' AND create_time < '2025-02-01';

-- 2. 实际执行并查看真实扫描行数（8.0.18+，慎用大查询）
EXPLAIN ANALYZE SELECT order_no, amount FROM orders
WHERE tenant_id = 1001 AND create_time >= '2025-01-01' AND create_time < '2025-02-01';

-- 3. 刷新表统计信息（MySQL 8.0 支持持久化统计）
ANALYZE TABLE orders;

-- 4. 强制索引对比验证优化器决策
EXPLAIN ANALYZE SELECT order_no, amount FROM orders FORCE INDEX (idx_tenant_ctime)
WHERE tenant_id = 1001 AND create_time >= '2025-01-01' AND create_time < '2025-02-01';

-- 5. 查看优化器追踪，定位未选索引的成本原因
SET optimizer_trace = 'enabled=on';
SELECT /* trace */ id FROM orders WHERE status = 1 AND tenant_id = 1001;
SELECT * FROM information_schema.OPTIMIZER_TRACE\G
SET optimizer_trace = 'enabled=off';
```

## 面试高频追问与避坑点

1. **`key` 有值是不是就一定走索引查找了？** 不一定。`type = index` 时 `key` 也有值，但那只是**全索引树扫描**，没有利用索引做二分查找定位，若数据量大依然很慢。
2. **索引合并（Index Merge）是什么？** 当多个单列索引分别满足 `OR` 或部分 `AND` 条件时，优化器可以分别扫描几个索引拿到主键集合，在内存做并集/交集再回表，Extra 显示 `Using union(...)` / `Using intersect(...)`。但它通常不如一个设计良好的联合索引高效，且交集要求各索引过滤性都很高。
3. **手动把直方图或统计信息更新了为什么还没效果？** 注意 `information_schema.STATISTICS` 的 `Cardinality` 缓存有延迟（默认 10 秒），且 InnoDB 的 `rows` 估算是动态结合表统计与页内查找的；另外 prepared statement 语句缓存或执行计划缓存（如存储过程内缓存）可能沿用旧计划，可重新连接或检查版本特性。
4. **`Using filesort` 一定很差吗？** 不一定。如果排序集很小、在内存 sort buffer 中完成（无磁盘临时文件），开销可接受；真正危险的是排序行数巨大触发外部归并排序落盘。但如果排序列已在索引中且顺序匹配仍出现 filesort，要检查 `ORDER BY` 方向、表达式或列是否在多表 JOIN 的不同表上。
5. **线上验证索引效果最稳妥的做法是什么？** 不要只看本地测试表几条数据的效果。小表全表扫描成本常数低，优化器永远选全表；应在接近生产数据量级、真实统计信息的预发/影子库上验证，并用 `EXPLAIN ANALYZE` 或慢查询日志对比真实耗时与扫描行数。
