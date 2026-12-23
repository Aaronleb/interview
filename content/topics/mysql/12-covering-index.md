---
title: "MySQL 的覆盖索引是什么？"
order: 12
difficulty: "中等"
frequency: "高频"
summary: "讲清覆盖索引避免回表的原理、EXPLAIN 识别方法及与联合索引的关系。"
---

## 核心结论

覆盖索引（Covering Index）不是一种独立的索引类型，而是一种**索引使用方式**：当一条查询语句所需的所有列（包括 `SELECT` 投影列、`WHERE` 条件列、`ORDER BY` / `GROUP BY` 列）都能直接从某个二级索引（普通联合索引、唯一索引等）中获取，**无需再回到聚簇索引（主键索引）查找完整行数据**，就称这个索引“覆盖了查询”。`EXPLAIN` 输出中 `Extra` 列出现 **`Using index`** 即代表使用了覆盖索引。它的核心价值是**消除回表带来的大量随机 I/O**（InnoDB 聚簇索引按主键组织，二级索引回表查主键可能引发频繁随机页读取）。注意：**主键/聚簇索引天然就是覆盖索引**，因为叶子节点存了整行数据。

## 底层原理 / 机制

### 1. 回表的代价与覆盖索引如何省掉它

普通二级索引的叶子节点只存“索引列值 + 主键值”。如果 `SELECT name, age FROM t WHERE age = 20` 只有 `(age)` 索引且没包含 `name`，流程是：

1. 在 `age` 二级索引 B+ 树中找到所有 `age = 20` 的索引项，拿到对应主键 `id` 列表；
2. 拿每个 `id` 去主键索引 B+ 树重新查找（即**回表**），取出 `name`；
3. 若匹配几十上百行且分散在不同数据页，将产生大量随机磁盘 I/O，成本可能超过直接全表扫描，导致优化器干脆放弃索引。

若建立联合索引 `(age, name)`，第二步直接消失：在索引叶子页里就能拿到 `age` 和 `name`，`Extra` 显示 `Using index`。

### 2. 与索引下推、索引扫描的 Extra 区分

- **`Using index`**：覆盖索引，不需要回表。
- **`Using index condition`**：索引条件下推（ICP），表示先在索引层面做条件过滤，**仍需要回表**取完整行。
- **`Using where`（且无 `Using index`）**：存储引擎返回行后由 Server 层过滤，通常伴随回表。
- 注意：`Using index` 只是说明不需要回表，**不代表查询走了索引范围查找**（`type` 可能是 `index` 全索引扫描），性能不一定好。

### 3. 覆盖索引与主键列的隐式包含

InnoDB 的二级索引自动在末尾附加主键值（若表未显式定义主键则用隐藏 6 字节 ROW_ID）。因此二级索引 `(a, b)` 在存储上等价于 `(a, b, pk_id)`。所以 `SELECT a, b, id FROM t WHERE a = 1` 也能被 `(a, b)` 覆盖，无需手动把 `id` 再加到索引列里。但反过来，若主键很长（如 UUID 字符串），所有二级索引都会变胖，这也是推荐短自增主键的原因之一。

## 关键对比或 SQL 示例

| 索引定义 | 查询语句 | 是否覆盖索引 | 说明 |
| --- | --- | --- | --- |
| `KEY idx_a (a)` | `SELECT a FROM t WHERE a = 1` | 是 | 只查索引列本身，或连同主键一起查 |
| `KEY idx_a (a)` | `SELECT a, b FROM t WHERE a = 1` | 否 | `b` 不在索引中，需回表，Extra 为 Using where |
| `KEY idx_ab (a, b)` | `SELECT a, b FROM t WHERE a = 1` | 是 | `a, b` 都在索引中 |
| `KEY idx_ab (a, b)` | `SELECT a, b FROM t WHERE b = 2` | 是（可能全索引扫描） | Extra 为 Using index，但 type 可能是 index 而非 ref |
| `PRIMARY KEY (id)` | `SELECT * FROM t WHERE id = 10` | 是 | 聚簇索引叶子节点就是完整行 |

```sql
CREATE TABLE product (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    category_id INT NOT NULL,
    price DECIMAL(10,2) NOT NULL,
    stock INT NOT NULL,
    title VARCHAR(100) NOT NULL,
    KEY idx_cat_price (category_id, price)
) ENGINE = InnoDB;

-- 未覆盖：需要回表取 title，Extra: Using index condition
EXPLAIN SELECT title FROM product WHERE category_id = 5 AND price < 100;

-- 覆盖索引：price 和 category_id 均在索引中，Extra: Using index
EXPLAIN SELECT category_id, price FROM product WHERE category_id = 5 AND price < 100;

-- 高频分页列表优化：利用覆盖索引先拿到主键 id，再回表一次查少量行（延迟关联 / 覆盖索引子查询）
EXPLAIN SELECT p.* FROM product p
INNER JOIN (
    SELECT id FROM product
    WHERE category_id = 5
    ORDER BY id
    LIMIT 20 OFFSET 100000
) t ON p.id = t.id;
```

## 面试高频追问与避坑点

1. **联合索引、覆盖索引、唯一索引有什么区别？** 联合索引描述“由多列组成”的结构属性；覆盖索引描述“某次查询所需列是否都能从该索引拿到”的运行时行为；唯一索引描述“键值不可重复”的约束属性。一个普通联合索引在不同 SQL 下可能是覆盖索引，也可能不是。
2. **为了覆盖所有查询，把很多列都塞进索引好不好？** 不好。索引越宽，单个叶子页能容纳的索引项越少，B+ 树层级和缓存页占用上升，写放大和维护成本增加，Buffer Pool 命中率下降。通常只为高频核心查询设计 2–4 列的窄覆盖索引。
3. **Extra 是 `Using index` 就一定查询很快吗？** 不一定。如果 `type = index`（全索引扫描），MySQL 依然把整棵二级索引树从头到尾扫了一遍，只是没回表而已；若扫描行数巨大仍然很慢。
4. **覆盖索引能完全避免排序临时表吗？** 若 `ORDER BY` 列也在覆盖索引中且顺序匹配索引前缀，Extra 中 `Using index` 与无 `Using filesort` 可同时出现，既免回表又免排序。
5. **`COUNT(*)` 也能用覆盖索引吗？** InnoDB 执行 `SELECT COUNT(*) FROM t` 时（无 WHERE）会选择成本最小的一棵二级索引树进行全索引扫描（若索引页小则比扫聚簇索引快），常带 `Using index`，但仍要逐页统计而非 O(1) 返回（O(1) 是 MyISAM 非事务计数的特点）。
