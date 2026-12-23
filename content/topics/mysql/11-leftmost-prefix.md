---
title: "MySQL 索引的最左前缀匹配原则是什么？"
order: 11
difficulty: "简单"
frequency: "高频"
summary: "详解联合索引最左前缀匹配原则、索引排序存储结构根源及常见失效场景。"
---

## 核心结论

最左前缀匹配原则（Leftmost Prefix Principle）是指：在使用**联合索引（Composite Index）**时，查询条件必须从索引定义的最左侧列开始连续匹配，不能跳过中间的列。例如索引 `(a, b, c)` 可以支持 `WHERE a = ?`、`WHERE a = ? AND b = ?`、`WHERE a = ? AND b = ? AND c = ?`，也能支持 `WHERE a = ? AND c = ?`（其中 `a` 走索引精确查找，`c` 只能在索引内过滤或回表过滤）。它的本质根因是：**InnoDB B+ 树索引页中的记录先按第一列排序，第一列相同时再按第二列排序，依此类推**。如果跳过第一列，数据在整个索引中不再是物理有序的，自然无法直接二分定位。

## 底层原理 / 机制

### 1. 从 B+ 树物理存储顺序理解

假设建立联合索引 `idx_abc(a, b, c)`，叶子节点中索引项的逻辑排列类似字典序：

- `(1, 10, 'x')`、`(1, 20, 'y')`、`(2, 10, 'z')`、`(2, 20, 'w')`

当查询 `a = 1 AND b = 10` 时，MySQL 可以直接在索引树上定位到 `(1, 10)` 的起始位置，然后顺序向后扫描直到 `a` 或 `b` 不再满足条件。若只给 `b = 10`，因为 `b` 在整个索引里只有在 `a` 固定的小范围内才是有序的，跨 `a` 维度看 `b` 的值是 `10, 20, 10, 20` 交错的，优化器无法用一个连续区间框住它（只能全索引扫描或跳过扫描优化）。

### 2. 匹配深度的三个阶段

- **完全精确匹配（等值）**：`=` 或 `<=>` 连续命中多列，定位范围最精确，`EXPLAIN` 的 `key_len` 可以直观看到用到了几列。
- **范围匹配截断**：`>`、`<`、`>=`、`<=`、`BETWEEN`、`LIKE 'abc%'` 一旦出现在某一列，该列本身可以使用索引范围扫描，但**其右侧列通常无法再用于缩小索引扫描范围**（5.6 之后可在索引内做过滤，见 ICP）。
- **索引条件下推（ICP）与跳跃扫描**：5.6+ 对无法缩小范围的后缀列，若条件仍只涉及索引列，可在存储引擎层用索引下推过滤减少回表；8.0.13+ 的 Skip Scan 在缺失第一列等值条件但第一列基数很低时，可能通过“枚举第一列不同值”转化为多个小范围查询，但这属于特定代价下的优化，不能当作常规依赖。

### 3. 与排序（ORDER BY）的关系

最左前缀同样作用于排序消除：`WHERE a = 1 ORDER BY b` 可以利用 `(a, b)` 索引直接按序返回（Using index condition 而无 Using filesort）；但 `ORDER BY b` 单独使用时无法利用该索引的有序性。此外 `WHERE a = 1 ORDER BY b, c` 可以，`WHERE a = 1 ORDER BY b, c DESC` 在 MySQL 8.0 之前若索引未声明降序，也可能无法完全利用索引有序性（8.0 支持 Descending Indexes）。

## 关键对比或 SQL 示例

| 查询条件（索引 `idx_abc(a, b, c)`） | 能否走最左前缀 | 索引实际使用情况 |
| --- | --- | --- |
| `WHERE a = 1 AND b = 2` | 能 | a、b 两列用于范围定位 |
| `WHERE b = 2 AND a = 1` | 能 | 优化器会重排等值条件顺序，等价于上一行 |
| `WHERE b = 2` | 通常不能（除低基数 Skip Scan） | 全索引扫描或全表扫描 |
| `WHERE a = 1 AND c = 3` | 部分能 | a 用于定位范围，c 在索引内过滤（ICP）或回表过滤 |
| `WHERE a = 1 AND b > 2 AND c = 3` | a 定位 + b 范围 | c 一般只做过滤，不再缩小扫描区间 |
| `WHERE a LIKE '%abc'` | 不能 | 前导通配符导致无法利用有序性 |
| `WHERE a LIKE 'abc%'` | 能 | 前缀匹配等价于 a 的范围查询 |

```sql
CREATE TABLE user_order (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    status TINYINT NOT NULL,
    create_time DATETIME NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    KEY idx_user_status_time (user_id, status, create_time)
) ENGINE = InnoDB;

-- 命中三列：key_len 最大，扫描区间最精确
EXPLAIN SELECT * FROM user_order
WHERE user_id = 100 AND status = 1 AND create_time > '2025-01-01';

-- 跳过 status：只能利用 user_id 定位 + create_time 在索引内过滤（Extra 出现 Using index condition）
EXPLAIN SELECT * FROM user_order
WHERE user_id = 100 AND create_time > '2025-01-01';

-- 函数或隐式转换破坏列原始有序性，user_id 无法走索引查找
EXPLAIN SELECT * FROM user_order WHERE user_id + 1 = 101;
EXPLAIN SELECT * FROM user_order WHERE CAST(user_id AS CHAR) = '100';
```

## 面试高频追问与避坑点

1. **条件写 `WHERE status = 1 AND user_id = 100` 顺序颠倒会失效吗？** 不会。MySQL 优化器在解析阶段会对 `WHERE` 中的等值条件做重排序（Condition Rewrite），只要最终列集合包含联合索引前缀即可。
2. **跳过了中间列，索引就一定完全没用吗？** 不一定。前缀列仍然能缩小扫描范围；另外 8.0 的 Skip Scan 在特定低选择性前导列场景也能用上索引，但要通过 `EXPLAIN` 的 `type=range`（Skip Scan 可能显示 range）与 Extra 确认，不能盲目假设生效。
3. **`LIKE '%abc'` 为什么不能用索引？** B+ 树按字符串从左到右的字节序排序，前导 `%` 意味着后缀可以是任意值，所有索引项都落入候选集。
4. **字段类型隐式转换的坑**：如 `VARCHAR` 类型列与数字比较 `WHERE phone = 13800000000`，MySQL 会对列做隐式类型转换（相当于 `CAST(phone AS DECIMAL)`），导致索引失效；反过来数字列与合法数字字符串比较一般仍会走索引，但写法上应严格保持类型一致。
5. **如何验证到底用到了几列索引？** 看 `EXPLAIN` 的 `key_len`：它会受字符集（utf8mb4 每字符最多 4 字节）、字段是否 `NOT NULL`（可空字段多 1 字节 NULL 标记）、变长类型长度前缀影响，精确计算后即可推断命中列数。
