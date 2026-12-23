---
title: "MySQL 中如何解决深度分页的问题？"
order: 47
difficulty: "中等"
frequency: "高频"
summary: "剖析 LIMIT 大偏移量深分页的回表与扫描放大根因，掌握游标分页与延迟关联等方案。"
---

## 核心结论

深度分页（Deep Pagination）指 `LIMIT 1000000, 20` 这类偏移量极大的分页查询。它慢的根本原因是：**MySQL 无法跳过前面的 100 万行，必须逐行扫描并丢弃它们，若未走覆盖索引还会对这 100 万行逐条回表**，导致扫描行数、回表次数和随机 I/O 随页码线性膨胀。业界主流解决方案有三类：一是**游标/键集分页（Keyset Pagination）**，用 `WHERE id < last_id ORDER BY id DESC LIMIT 20` 把复杂度降为与页深无关的常数级，适合无限下滑和流式翻页；二是**延迟关联（Deferred Join）**，先在覆盖索引内查出本页主键再回表取完整行，把回表次数从“偏移量+页大小”压缩到“页大小”，适合仍要跳页的后台场景；三是**架构层规避**，限制最大翻页深度、改走 Elasticsearch 等搜索引擎或预计算汇总表，并避免在列表页做实时全量 `COUNT(*)` 精确总数统计。

## 底层原理 / 机制

### 1. 深分页为什么越翻越慢？

假设表有 1000 万行，执行 `SELECT * FROM orders ORDER BY id DESC LIMIT 5000000, 20`：

- B+ 树虽然能通过树高（通常 3~4 层）快速定位索引起点，但 `OFFSET` 语义要求跳过前 500 万条记录，优化器无法从第 500 万条直接起步（除非知道前 500 万条的键值范围，即游标值）。
- 执行器按索引顺序扫描，对前 500 万行**逐条回聚簇索引取完整行**，再交给 Server 层判断 `LIMIT` 计数并丢弃。`EXPLAIN` 里的 `rows` 往往只有几千（优化器估算返回行数），而实际 `Rows_examined`（检查行数）是 500 万，这也是看执行计划极易误判的地方。
- 大量回表产生海量随机页访问，Buffer Pool 命中率下降，同时可能挤占其他热数据页；若排序列无索引，还会叠加 `Using filesort` 磁盘外部排序，雪上加霜。

### 2. 方案一：游标分页（Keyset Pagination）

把上一页最后一条记录的排序键（如主键 `id` 或 `create_time + id`）传给下一页作为查询条件：

```sql
SELECT id, order_no, amount, create_time
FROM orders
WHERE id < #{lastId}          -- 上一页最后一条的 id（按 id DESC 排序）
ORDER BY id DESC
LIMIT 20;
```

`WHERE id < last_id` 直接利用主键 B+ 树定位起点，`LIMIT 20` 扫描 20 行就停止，无论翻到第几页耗时都稳定在毫秒级。代价是**不支持任意跳页**（无法直接跳去第 888 页，只能“下一页/上一页”），且排序键必须**唯一且确定顺序**：若只按 `create_time` 排序而同一秒有多条记录，分页边界可能重复或漏数据，此时应使用复合游标：

```sql
WHERE (create_time < #{lastTime})
   OR (create_time = #{lastTime} AND id < #{lastId})
ORDER BY create_time DESC, id DESC
LIMIT 20;
```

对应索引建议建 `(create_time, id)` 联合索引，避免混合排序方向导致索引失效（MySQL 8.0 前不支持索引降序存储，混合升降序需扫描后 filesort；8.0+ 可建真正的降序索引）。

### 3. 方案二：延迟关联（Deferred Join）与覆盖索引

当产品必须保留“跳页”功能时，先让查询只访问索引页（覆盖索引），用子查询或 INNER JOIN 缩小回表范围：

```sql
SELECT o.id, o.order_no, o.amount, o.create_time
FROM orders o
INNER JOIN (
    SELECT id
    FROM orders
    WHERE status = 1
    ORDER BY id DESC
    LIMIT 5000000, 20
) t ON o.id = t.id;
```

内层子查询只查 `id`（主键本身就在二级索引里，若 `status` 有索引可建 `(status, id)` 覆盖索引），虽然仍要扫描跳过 500 万索引项，但**全程在索引内完成，不发生 500 万次回表**；外层只对最终筛出的 20 个 `id` 回表 20 次取整行。相比原始 SQL 通常能提升数倍到数十倍性能。注意：子查询中保留 `WHERE status = 1` 过滤条件很重要，若过滤条件在子查询外，内层会按全表顺序分页导致逻辑错误或无法走覆盖索引。

### 4. 方案三：业务与架构约束

- **限制页深**：参考主流电商（淘宝、京东）网页端只开放前几十到一百页，深翻页引导用户增加筛选条件（时间范围、类目、状态）。这是成本最低、收益最大的手段。
- **总数解耦**：`COUNT(*)` 在深分页场景同样昂贵。可以改成“下拉刷新/加载更多”不显示总页数，或使用缓存/近似值、异步统计总数。
- **异构检索**：复杂多条件、跨表、高并发的列表检索交给 Elasticsearch（`from + size` 默认限制 1 万，深翻用 `search_after` 游标或 `scroll` 导出），DB 只承担点查回表取最新状态。

## 关键对比或 SQL 示例

| 方案 | 是否支持跳页 | 深页性能 | 数据一致性/漏重风险 | 适用场景 |
| --- | --- | --- | --- | --- |
| 原生 `LIMIT offset, n` | 支持 | 极差，线性恶化 | 翻页间有新增删除会漂移 | 小表、浅页后台管理 |
| 延迟关联（覆盖索引子查询） | 支持 | 中上（只省回表，不省索引扫描） | 同样存在新增删除漂移 | 必须跳页的运营后台 |
| 游标/键集分页 | 不支持任意跳页 | 极好（O(log N) 定位 + 常数扫描） | 不受前面新增删除影响，不重复不漏 | C 端 Feed、无限滚动、数据导出 |
| ES `search_after` / 限制页深 | 视实现而定 | 好 | 依赖同步链路时效 | 海量多条件检索 |

```sql
-- 用 EXPLAIN ANALYZE（MySQL 8.0.18+）验证真实扫描行数与耗时差异
EXPLAIN ANALYZE
SELECT id, order_no, amount FROM orders ORDER BY id DESC LIMIT 1000000, 20;

-- 对比延迟关联：内层走索引覆盖，外层仅 20 次主键回表
EXPLAIN ANALYZE
SELECT o.id, o.order_no, o.amount
FROM orders o
JOIN (SELECT id FROM orders ORDER BY id DESC LIMIT 1000000, 20) t
  ON o.id = t.id;

-- 复合游标（时间 + 唯一 ID）避免同秒数据漏页
SELECT id, create_time FROM orders
WHERE create_time < '2026-12-01 12:00:00'
   OR (create_time = '2026-12-01 12:00:00' AND id < 987654)
ORDER BY create_time DESC, id DESC
LIMIT 20;
```

## 面试高频追问与避坑点

1. **延迟关联为什么快？是不是减少了扫描行数？** 它没有减少索引扫描行数（仍要扫过前 100 万个索引项），减少的是**回表（访问聚簇索引叶子页）的次数**——从 100 万+20 次降到 20 次。回表是随机 I/O，索引顺序扫描是顺序访问且不需要拼接整行，两者成本天差地别。
2. **游标分页绝对不会有重复和漏数据吗？** 对“当前页之前的插入/删除”免疫，这是它相对 OFFSET 的巨大优势；但如果**正在查看的边界记录本身被物理删除**，只要游标值（`last_id`）已传给下一页，`WHERE id < last_id` 依然正常工作，不会漏掉后续数据。真正要注意的还是排序键不唯一问题。
3. **用 `WHERE id > (SELECT id ... LIMIT 1 OFFSET N)` 或 BETWEEN 一定快吗？** 前提是主键连续无空洞且没有额外 `WHERE` 过滤条件。一旦中间有物理删除空洞，或按非主键条件过滤，`id BETWEEN start AND end` 圈出的有效行可能不足一页甚至为 0，分页页码直接错乱。
4. **`SQL_CALC_FOUND_ROWS` 能顺便算总数吗？** 能，但它会强制 MySQL 扫描并统计满足条件的**全部行**（忽略 LIMIT），使深分页查询雪上加霜；该语法在 MySQL 8.0.17 起已被官方标记废弃，应避免使用。
5. **为什么 `COUNT(*)` 在深分页列表页也常是瓶颈？** InnoDB 是 MVCC 引擎，没有 MyISAM 那样的实时行数计数器，`COUNT(*)` 无 `WHERE` 时也会扫描最小索引树全表；带复杂筛选时更是大扫描。可以单独异步缓存、近似估算，或者干脆产品上不展示精确总页数。
