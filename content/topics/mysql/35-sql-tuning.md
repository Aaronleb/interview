---
title: "MySQL 中如何进行 SQL 调优？"
order: 35
difficulty: "中等"
frequency: "高频"
summary: "系统梳理从慢日志定位、执行计划分析到索引与语句改写、参数优化的完整 SQL 调优方法论。"
---

## 核心结论

SQL 调优不是“背索引口诀”，而是一套**可度量、可验证的闭环工程方法**：先用监控和慢查询日志找到真正消耗资源的 SQL（而不是凭感觉猜），再通过 `EXPLAIN` / `EXPLAIN ANALYZE` 确认优化器选择的访问路径、扫描行数、连接顺序、是否回表、是否使用临时表与文件排序，然后针对根因采取措施——**优先减少扫描的数据量和回表次数，其次消除不必要的排序/临时表与锁竞争，最后才是调整优化器或实例参数**。调优效果必须用优化前后的执行时间、扫描行数（`Rows_examined`）、逻辑读次数和资源消耗做对比验证，同时评估对写入与索引维护成本的副作用。

## 底层原理 / 机制

### 1. 发现与度量：先找到“贵”的 SQL

- **慢查询日志**：通过 `slow_query_log`、`long_query_time`（生产常设为 0.1~1 秒）和 `log_queries_not_using_indexes` 捕获慢 SQL。使用 `pt-query-digest`（Percona Toolkit）或 `mysqldumpslow` 按指纹聚合，优先治理**总耗时 = 单次耗时 × 执行频次**最大的语句，而非单次最慢但一天只跑一次的语句。
- **性能模式与实时诊断**：`performance_schema.events_statements_summary_by_digest` 提供按 SQL 指纹聚合的执行次数、平均延迟、扫描行数、排序次数、临时表次数；`sys` 库视图（如 `sys.statement_analysis`）可直接读出 Top SQL。线上突发抖动时结合 `SHOW PROCESSLIST` / `information_schema.innodb_trx` 排查锁等待。

### 2. 读懂 EXPLAIN：定位执行瓶颈的核心证据

关注以下关键列：

- **type（访问类型）**：从好到差大致为 `system > const > eq_ref > ref > range > index > ALL`。`ALL`（全表扫描）和全索引扫描 `index` 在大表上通常危险；`eq_ref`/`ref`/`range` 是理想的索引查找。
- **key 与 key_len**：确认实际使用的索引及用到了联合索引的前几列（`key_len` 可推算字段占用字节，注意字符集和 NULL 标记位、变长字段长度字节）。
- **rows 与 filtered**：优化器估算的扫描行数和过滤后比例；`rows` 与实际相差巨大往往说明统计信息过时，可执行 `ANALYZE TABLE t` 更新统计信息。
- **Extra**：警惕 `Using filesort`（排序无法走索引顺序）、`Using temporary`（分组/去重使用临时表）、`Using join buffer`（关联字段无索引，退化为嵌套循环块缓冲）；`Using index`（覆盖索引，无需回表）和 `Using where` 通常是正向或中性信号。
- **EXPLAIN ANALYZE（MySQL 8.0.18+）**：真正执行语句并输出每步迭代的实际行数、循环次数和耗时，能戳穿“优化器估错行数导致选错驱动表或索引”的问题。注意它会真实执行 DML（生产慎用 SELECT 之外语句）。

### 3. 索引与 B+ 树匹配机制

- **最左前缀原则**：联合索引 `(a, b, c)` 可支持 `a`、`a,b`、`a,b,c` 的等值/范围定位；跳过 `a` 直接用 `b` 在普通 B+ 树中无法直接定位首列（MySQL 8.0.13+ 的 Index Skip Scan 仅在低基数等特定场景生效，不能当成通用解法）。
- **索引下推（ICP, Index Condition Pushdown，5.6+）**：存储引擎在索引遍历过程中就用 `WHERE` 中能利用索引列判断的条件先过滤，减少回表次数。Extra 显示 `Using index condition`。
- **范围列与排序列的冲突**：联合索引中范围条件（`>`、`between`）之后的列无法继续用于有序索引扫描定位，排序若仍想利用索引顺序，需要把等值列放前、范围/排序列放后并仔细验证。

### 4. 典型反模式根因

函数作用于索引列（`WHERE DATE(create_time) = ...`）、隐式类型转换（字符串列传数字或反向）、前导通配符 `LIKE '%abc'`、深度分页 `LIMIT 1000000, 20`、大 `IN` 列表、不必要的 `SELECT *`、长事务持锁导致排队，这些都会让优化器放弃索引或放大成本。

## 关键对比或 SQL 示例

| 问题现象 | EXPLAIN / 日志特征 | 根因 | 推荐优化手段 |
| --- | --- | --- | --- |
| 全表扫描 | type=ALL，rows 接近表总行数 | 无索引或索引失效 | 建合适联合索引、改写条件避免函数包裹列 |
| 回表严重 | rows 大，Extra 无 Using index | 只走二级索引但 SELECT 列多 | 覆盖索引（含常用查询列）、只查必要列 |
| 深分页慢 | LIMIT 大偏移量，Rows_examined 巨大 | 先扫描并回表丢弃前 N 行 | 游标分页 `WHERE id > last_id LIMIT n`、延迟关联 |
| 排序耗时 | Extra 含 Using filesort | ORDER BY 无法利用索引顺序 | 调整联合索引列序，让 ORDER BY 匹配索引顺序 |
| 关联查询慢 | 被驱动表 type=ALL / join buffer | 关联字段无索引或类型不一致 | 给被驱动表关联列建索引、统一字段类型与字符集 |
| 统计偏差选错索引 | EXPLAIN ANALYZE 实际行数远超估算 | 统计信息过时或数据倾斜 | `ANALYZE TABLE`、直方图（8.0）、必要时索引提示验证 |

```sql
-- 开启慢查询日志并设置阈值（生产建议在 my.cnf 持久化，避免重启失效）
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 0.5;

-- 标准 EXPLAIN 与真实执行统计（MySQL 8.0.18+）
EXPLAIN SELECT id, order_no FROM orders WHERE user_id = 100 AND status = 2 ORDER BY create_time DESC LIMIT 20;
EXPLAIN ANALYZE SELECT id, order_no FROM orders WHERE user_id = 100 AND status = 2 ORDER BY create_time DESC LIMIT 20;

-- 覆盖索引 + 消除函数包裹列 + 游标分页示例
CREATE INDEX idx_user_status_time ON orders (user_id, status, create_time);

-- 反例：WHERE DATE(create_time) = '2026-12-01' 导致普通索引失效（可用 8.0 函数索引或改写范围条件）
-- 正例：范围条件可直接走 (create_time) 索引
SELECT id, order_no FROM orders
WHERE create_time >= '2026-12-01 00:00:00' AND create_time < '2026-12-02 00:00:00';

-- 深分页改写：延迟关联（先走覆盖索引找出 20 个主键，再回表 20 次）
SELECT o.* FROM orders o
INNER JOIN (
    SELECT id FROM orders WHERE user_id = 100 ORDER BY create_time DESC LIMIT 100000, 20
) t ON o.id = t.id;

-- 查看表统计信息状态并手动刷新
SHOW INDEX FROM orders;
ANALYZE TABLE orders;
```

## 面试高频追问与避坑点

1. **建了索引为什么还是慢？** 常见原因包括：索引选择性太低（如性别列只有 0/1，优化器评估走索引+回表比全表扫还贵）、联合索引不满足最左前缀、SQL 写法导致索引失效（函数、隐式转换、前导 `%`）、优化器统计信息失真，以及查询虽走索引但大量回表。用 `EXPLAIN ANALYZE` 对比预估与实际行数最能说明问题。
2. **强制指定 `FORCE INDEX` 是好的调优手段吗？** 它是短期止血或规避优化器 bug/统计偏差的手段，不应作为长期默认方案。数据分布变化后强制索引可能固化错误路径，长期方案应修正索引设计与统计信息。
3. **ORDER BY 多个字段时索引怎么建？** 若全部升序（或 MySQL 8.0 降序索引 `DESC` 与查询方向一致），且前导等值条件固定，可将等值列放前、排序列按 ORDER BY 顺序放后；若排序列方向混杂（5.7 及以前无法反向利用联合索引）或夹杂范围条件，可能仍需 filesort。8.0 支持真正的降序索引，可消除部分反向扫描开销。
4. **调 SQL 时能不能只看执行时间不看扫描行数？** 不能。缓存命中时第一次快第二次更快、并发高时受锁等待影响都会掩盖真实成本；扫描行数（`Rows_examined`）和逻辑读更能反映查询本身的开销与扩展性。
5. **小表驱动大表一定对吗？** 本质是 Nested-Loop Join 下让外层循环次数少、内层有索引可走。如果“小表”过滤后仍有几万行而大表关联键无索引，代价会爆炸；最终应以优化器基于索引与成本的估算及实际执行计划为准，而不是死记口诀。