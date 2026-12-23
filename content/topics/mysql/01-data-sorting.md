---
title: "MySQL 中的数据排序是怎么实现的？"
order: 1
difficulty: "简单"
frequency: "高频"
summary: "解析 MySQL 索引有序扫描与 filesort 机制，掌握 B+ 树消除排序及深分页调优方法。"
---

## 核心结论

MySQL 实现 `ORDER BY` 主要有两条路径：一是**直接利用索引的有序性**按顺序扫描 B+ 树叶子节点，无需额外排序；二是当 SQL 的排序字段、排序方向或查询条件无法匹配索引顺序时，由优化器选择 **filesort（文件排序）**。filesort 并不是真的每次都写磁盘文件，而是优先在会话级的 `sort_buffer`（排序缓冲区）中完成内存排序，只有待排序数据量超过 `sort_buffer_size` 时才会触发外部归并排序并落临时磁盘文件。架构上消除大结果集 filesort 的核心手段是**建立与排序、过滤条件匹配的联合索引**，或者通过**覆盖索引 + 延迟关联**降低排序阶段的 I/O 放大。

## 底层原理 / 机制

### 1. 索引有序扫描：为什么 B+ 树天然有序

InnoDB 是索引组织表（Index-Organized Table）。聚簇索引的叶子节点按照主键顺序物理相邻存放；二级索引的叶子节点则按照“索引列值 + 主键值”的字典序排列。因此执行 `SELECT ... ORDER BY 索引列 LIMIT N` 时，InnoDB 只需从 B+ 树定位到起始位置，然后顺着叶子节点链表向后（或向前）读取前 N 条满足条件的记录即可返回，复杂度接近 O(log N + N)。

对于多列联合索引 `(a, b)`，其排序规则是先按 `a` 升序，再在 `a` 相同的分组内按 `b` 升序。因此：

- `ORDER BY a, b` 可以直接走索引有序扫描；
- `ORDER BY a DESC, b DESC` 在 MySQL 5.7 中可以通过反向扫描同一索引实现（有性能折损），MySQL 8.0 引入真正的降序索引（如 `(a DESC, b DESC)`），可消除方向不匹配导致的 filesort；
- `ORDER BY a ASC, b DESC` 这类升降序混排，若未建对应的混合方向索引，在 MySQL 8.0 之前基本无法直接利用索引有序性；
- `WHERE a = 10 ORDER BY b` 因为等值条件固定了前缀 `a`，剩余部分在索引中严格按 `b` 有序，同样可以直接走索引避免排序。

### 2. filesort 的内部执行流程

当无法利用索引有序性时，执行器会调用 InnoDB 扫描出满足 `WHERE` 条件的记录，交由优化器选择的 filesort 算法排序。经典实现有两种模式：

- **全字段排序（Primary Field Sort / 单路排序）**：把查询涉及的所有列（`SELECT` 的列以及排序键等）都放进排序缓冲区，排序完成后直接从缓冲区结果集返回。优点是排序完不用回表；缺点是单行宽度大，占用 `sort_buffer` 多，能容纳的行数少，更容易触发磁盘外部排序。
- **行指针 / rowid 排序（Rowid Sort，InnoDB 中常称原始排序）**：只把排序键和主键（rowid）放入缓冲区。排序完成后拿到有序的主键序列，再回到聚簇索引中逐条**回表**查出完整行。优点是缓冲区小、内存排序效率高；缺点是产生了大量按主键回表的随机读。MySQL 优化器会根据字段长度和行宽度综合成本选择策略，并非简单按参数硬切。

当缓冲区放不下时，InnoDB 使用**外部归并排序**：将数据分块在内存中排序写成多个临时文件块（或使用临时表空间文件），最后做多路归并。此外，如果 SQL 带有 `LIMIT k` 且 `k` 较小，优化器常使用**优先队列（堆排序）**：只在 `sort_buffer` 中维护一个大小为 `k` 的小根堆（或最大堆），遍历候选记录并替换堆顶，避免对所有数据做全量排序。

### 3. `EXPLAIN` 中的识别信号

- `Extra` 出现 `Using filesort`：说明 MySQL 使用了额外的排序过程。注意有 `Using filesort` 不代表慢，小数据量内存排序极快；反之没有 `Using filesort` 也不代表快，因为回表次数可能非常多。
- `Using index`：表示使用覆盖索引，如果配合有序索引扫描，往往是大表分页最优解。

## 关键对比或 SQL 示例

| 对比维度 | 索引有序扫描 | filesort（内存） | filesort（外部归并） |
| --- | --- | --- | --- |
| 触发条件 | 排序列及方向匹配索引顺序 | 无法走索引，数据量小于 sort_buffer | 无法走索引，数据量超过 sort_buffer |
| 磁盘 I/O | 顺序读索引页，无临时文件 | 无临时磁盘文件 | 产生临时文件读写与多路归并 |
| 内存消耗 | 极低，边扫描边输出 | 占用会话级排序缓冲区 | 多轮排序缓冲与临时块管理 |
| 典型优化 | 直接利用现有索引 | 建立匹配索引或限制返回列 | 联合索引 + 覆盖索引 / 游标分页 |

假设有一张订单表：

```sql
CREATE TABLE orders (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    create_time DATETIME NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    status TINYINT NOT NULL,
    KEY idx_user_time (user_id, create_time)
) ENGINE = InnoDB;

-- 场景 A：无法利用索引，触发 filesort
EXPLAIN SELECT * FROM orders ORDER BY amount DESC LIMIT 100;
-- Extra: Using filesort

-- 场景 B：WHERE 等值前缀 + 索引列排序，直接利用 (user_id, create_time) 有序性
EXPLAIN SELECT id, create_time FROM orders
WHERE user_id = 10086
ORDER BY create_time DESC
LIMIT 20;
-- Extra: Using index（若查询所有列则回表，但无 filesort）

-- 场景 C：深分页优化——延迟关联（先覆盖索引排序拿到主键，再回表）
-- 原写法：LIMIT 100000, 20 会扫描并回表约 100020 行
-- 优化写法：内层覆盖索引只扫描二级索引，外层仅对 20 个主键回表
SELECT o.*
FROM orders o
INNER JOIN (
    SELECT id FROM orders
    ORDER BY id
    LIMIT 100000, 20
) t ON o.id = t.id;
```

## 面试高频追问与避坑点

1. **`sort_buffer_size` 是全局共享的吗？** 不是。它是**会话级（线程级）**缓冲区，每个需要排序的连接各自分配。如果盲目把它调到几十 MB，高并发下大量连接同时排序可能瞬间耗尽服务器内存（OOM）。
2. **`Using filesort` 一定要消灭吗？** 不一定。对于返回几十行的小结果集，filesort 在内存中一次完成，开销远小于为了维护额外索引付出的写入成本。真正危险的是对大结果集做磁盘外部排序，或配合深分页产生海量回表。
3. **随机排序 `ORDER BY RAND()` 为什么慢？** 它无法利用任何 B+ 树有序性，必须为每一行计算随机数并执行全量 filesort，即使加 `LIMIT` 也躲不开全表计算成本。常见替代方案是先取一个随机主键范围再顺序取数，或预计算随机桶，但需注意数据稀疏与主键空洞问题。
4. **为什么排序字段上有索引，MySQL 还是不用？** 常见原因包括：排序列与过滤列跨表（多表 JOIN）、对索引列做了函数运算或隐式类型转换（如字符串列传数字）、`SELECT *` 回表成本过高导致优化器估算全表扫描更便宜、以及联合索引中间出现范围条件（如 `WHERE a > 1 ORDER BY a, b` 中 `b` 的有序性只能保证在单个 `a` 值内部）。
5. **深分页为什么推荐 Keyset（游标）分页而不是无限加索引？** 因为 `LIMIT offset, size` 必须扫描并丢弃前 `offset` 行，索引只能加速查找起点而不能跳过丢弃成本；游标分页通过 `WHERE id > last_id` 直接从 B+ 树定位起点，复杂度与页码深度无关。
