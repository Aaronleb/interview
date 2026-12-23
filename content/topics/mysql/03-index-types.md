---
title: "MySQL 的索引类型有哪些？"
order: 3
difficulty: "简单"
frequency: "高频"
summary: "系统梳理主键、唯一、普通、联合、全文与空间索引的分类、底层结构及适用场景。"
---

## 核心结论

MySQL 索引可以从三个不同维度分类：**按物理存储结构**分为 B+ 树索引（InnoDB/MyISAM 默认，使用最广）、哈希索引（MEMORY 引擎默认支持，InnoDB 内部有自适应哈希索引）、全文索引（倒排索引，FULLTEXT）和空间索引（R 树，SPATIAL）；**按逻辑约束与功能**分为主键索引（PRIMARY KEY）、唯一索引（UNIQUE）、普通索引（INDEX）和前缀索引；**按列组合方式**分为单列索引和联合（复合）索引；**按查询覆盖能力**又可以衍生出覆盖索引这一性能优化概念。面试回答时切忌把不同维度的概念混在一起罗列，最好先给出分类框架，再补充 InnoDB 聚簇索引与二级索引的物理组织差异。

## 底层原理 / 机制

### 1. B+ 树索引（聚簇索引 vs 二级索引）

InnoDB 的所有 B+ 树索引叶子节点都是双向链表串联的页（页大小默认 16KB），非叶子节点只存键值与页指针，扇出极高（通常 3 层 B+ 树即可支撑数千万行记录）。

- **主键索引（聚簇索引，Clustered Index）**：叶子节点存**完整行数据**。表有显式主键则用主键；没有主键则选第一个所有列都 `NOT NULL` 的唯一索引；都没有则 InnoDB 生成隐藏的 6 字节 `row_id` 作为聚簇键。聚簇索引只代表“数据按此键组织”，**不等于只能用 PRIMARY KEY 建**，一张表只能有一个聚簇索引。
- **二级索引（非聚簇索引，Secondary Index）**：叶子节点存**索引列值 + 主键值**，因此二级索引查找非索引列时需要**回表**（拿主键去聚簇索引再查一次）。普通索引允许重复值和 `NULL`；唯一索引要求键值唯一（注意 SQL 标准下 InnoDB 唯一索引允许存在多行 `NULL`，因为 `NULL != NULL`）。

### 2. 联合索引与最左前缀原则

联合索引（Composite Index）将多个列按定义顺序拼接成一个逻辑键，例如 `(a, b, c)` 的排序优先级是 `a > b > c`。它能同时服务：

- `WHERE a = ?`、`WHERE a = ? AND b = ?`、`WHERE a = ? AND b = ? AND c = ?`；
- `WHERE a = ? ORDER BY b`（等值前缀固定后，`b` 在索引内有序）。

但它**不能直接**服务跳过最左列 `a` 的 `WHERE b = ?`（除非 5.6+ 的索引跳跃扫描 Index Skip Scan 在特定场景生效，但通常效率有限）。此外，前缀范围条件如 `a > 10 AND b = 5` 中，`b` 只能用于过滤而难以继续缩小索引扫描范围（ICP 可在引擎层下推过滤）。

### 3. 哈希索引与自适应哈希索引（AHI）

- **哈希索引**基于哈希表实现，等值查询时间复杂度 O(1)，但不支持范围查询、`ORDER BY`、模糊前缀匹配和最左前缀。MEMORY 存储引擎默认使用 HASH 索引（也可指定 `USING BTREE`）。
- **InnoDB 自适应哈希索引（Adaptive Hash Index, AHI）**：InnoDB 监控到对 B+ 树某些热点页的等值查找非常频繁时，会自动在 Buffer Pool 中为热点页键值建立哈希索引以加速定位。AHI 由引擎自动管理，用户**不能直接对某张表声明一个“哈希索引”来强制使用**，也不能直接通过 SQL 强制命中它，其总开关是 `innodb_adaptive_hash_index`（在极端高并发争用场景，某些版本会考虑关闭以减少 latch 争用）。

### 4. 全文索引与空间索引

- **全文索引（FULLTEXT）**：底层是倒排索引（记录词项 -> 文档 ID 及位置），用于 `MATCH(col) AGAINST('keyword' IN NATURAL LANGUAGE MODE)` 等检索。MyISAM 很早就支持，InnoDB 从 **MySQL 5.6** 开始原生支持 FULLTEXT。中文分词在 MySQL 5.7.6+ 提供内置 `ngram` 分词器插件（支持单字/双字切分），默认英文分词器对中文整句分词效果很差。`LIKE '%abc%'` 无法走任何 B+ 树索引，但左前缀匹配 `LIKE 'abc%'` 可以走 B+ 树索引范围扫描。
- **空间索引（SPATIAL）**：底层基于 R 树实现，用于 `GEOMETRY`、`POINT` 等空间数据类型，配合 `MBRContains()`、`ST_Distance()` 等空间函数做地理围栏、附近点检索，空间列必须声明为 `NOT NULL` 才能建空间索引。
- **前缀索引（Prefix Index）**：对 `VARCHAR`/`TEXT` 长字符串只索引前 N 个字符，如 `INDEX idx_email (email(20))`，用于节省索引空间、提升缓存效率，代价是**无法用于覆盖索引**（因为前缀不能代表完整列值，必须回表判断完整值）。

## 关键对比或 SQL 示例

| 分类维度 | 类型 | 底层结构 / 约束 | 典型用途与限制 |
| --- | --- | --- | --- |
| 物理结构 | B+ 树索引 | B+ 树，叶子节点存数据或主键 | 默认选择，支持等值、范围、排序 |
| 物理结构 | 哈希索引 | 哈希表 | MEMORY 引擎或 InnoDB AHI；仅支持精确等值 |
| 物理结构 | 全文索引 | 倒排索引（FULLTEXT） | 关键词检索；长文本搜索仍需 ES 等专用引擎 |
| 物理结构 | 空间索引 | R 树（SPATIAL） | 地理位置计算，列需 NOT NULL |
| 逻辑功能 | 主键索引 | 聚簇索引，唯一且非 NULL | 每张表建议显式设置短小有序主键 |
| 逻辑功能 | 唯一索引 | 二级或聚簇唯一键 | 业务防重（如手机号、订单号）；允许多个 NULL |
| 逻辑功能 | 普通索引 | 非唯一二级索引 | 加速普通过滤查询，允许重复值 |
| 列组合 | 联合索引 | 多列拼接排序键 | 遵循最左前缀匹配，减少单列索引数量 |

```sql
CREATE TABLE products (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    sku VARCHAR(64) NOT NULL,
    category_id INT NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    location POINT NULL,
    UNIQUE KEY uk_sku (sku),                  -- 唯一索引
    KEY idx_cat_name (category_id, name),     -- 联合二级索引
    KEY idx_name_prefix (name(20)),           -- 前缀索引
    FULLTEXT KEY ft_desc (description) WITH PARSER ngram  -- 中文 ngram 全文索引
) ENGINE = InnoDB;

-- 空间索引需在列满足 NOT NULL 等条件时创建
CREATE TABLE shops (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    geo POINT NOT NULL SRID 4326,
    SPATIAL INDEX sp_geo (geo)
) ENGINE = InnoDB;

-- 查看表上的索引及基数（Cardinality）
SHOW INDEX FROM products;

-- 全文检索示例
SELECT id, name FROM products
WHERE MATCH(description) AGAINST ('机械键盘' IN NATURAL LANGUAGE MODE);
```

## 面试高频追问与避坑点

1. **唯一索引和主键索引的区别？** 主键一张表只能有一个、不允许 `NULL`、默认就是聚簇索引；唯一索引一张表可以有多个、允许 `NULL`（且可有多条 NULL）、默认是非聚簇二级索引，因此唯一索引查找非索引列也可能触发回表。
2. **主键一定用自增 ID 吗？UUID 有什么问题？** UUID（尤其是无序 UUID v4）长度大（36 字符字符串，或二进制 16 字节），导致所有二级索引叶子节点膨胀；同时无序插入会使聚簇索引随机插页，引发页分裂（Page Split）、B+ 树页碎片化和 Buffer Pool 污染。若必须用 UUID，建议转为有序 UUID（如 MySQL 8.0 的 `UUID_TO_BIN(uuid, 1)` 交换时间低位）或 ULID/雪花算法等趋势递增 ID。雪花 ID 注意趋势递增而非严格单调递增（不同机器时钟偏差会导致跨毫秒乱序）。
3. **联合索引 `(a, b)` 能代替单列索引 `(a)` 吗？** 能。因为 `(a, b)` 的最左前缀就是 `(a)`，所以建了联合索引 `(a, b)` 后通常不必再单独建 `(a)`，避免冗余索引浪费写入和存储成本。但反过来 `(a)` 不能代替 `(a, b)`。
4. **哈希索引为什么不用在 InnoDB 普通表上？** 哈希冲突、不支持范围扫描和排序、无法利用有序性做 `>` / `<` / `BETWEEN` 查询，而业务查询大量依赖范围和排序，B+ 树在磁盘页模型下 3~4 层高度就能覆盖海量数据，综合性能最稳定。
5. **建了索引后 `SELECT *` 一定回表吗？** 不一定。如果查询列全部包含在索引中（联合索引覆盖，或只查主键），直接走覆盖索引扫描，不需要回表；另外通过聚簇索引扫描本身就无需回表。
