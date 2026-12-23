---
title: "什么是游标 Cursor 分页？相比传统 LIMIT OFFSET 分页有什么优势？"
order: 7
difficulty: "简单"
frequency: "中频"
summary: "解析游标（Keyset）分页如何借助索引定位避免大偏移扫描，解决深分页性能瓶颈。"
---

## 核心结论

在面试语境中，“游标分页”通常指**基于游标/键集的分页（Cursor-based Pagination / Keyset Pagination，也叫 Seek Method）**：把上一页最后一条记录的排序键值作为下一页的查询起点，通过 `WHERE 排序列 > last_value`（降序则是 `<`）结合 `ORDER BY` 和 `LIMIT page_size` 查询，客户端拿到最后一行的游标（常编码为 Base64 的 `id` 或 `create_time + id` 组合串）传给下一次请求。相比传统 `LIMIT offset, size` 分页，它的核心优势是：**查询复杂度与页码深度无关**，直接利用 B+ 树索引定位到起点，只扫描并返回当前页需要的行，避免了 OFFSET 越靠后扫描丢弃行越多的性能塌方，同时大幅缓解了翻页过程中因新数据插入导致的重复或漏页问题。它与 MySQL 存储过程中 `DECLARE ... CURSOR` 的数据库内部游标不是一回事。

## 底层原理 / 机制

### 1. `LIMIT OFFSET, size` 为什么慢？

InnoDB 执行 `SELECT * FROM orders ORDER BY id LIMIT 1000000, 20` 时，并不是直接跳到第 100 万行去读 20 行。B+ 树索引虽然能按顺序定位，但 SQL 语义要求“跳过前 100 万条”，因此 InnoDB + 执行器的真实过程是：

1. 从索引开头（或过滤条件起点）开始扫描满足条件的记录；
2. 对前 1,000,000 行，**逐行取出完整行（如果是二级索引还要回表 100 万次！）**，交给 Server 执行器后由执行器判断计数并**丢弃**；
3. 从第 1,000,001 行开始，再取 20 行返回给客户端。

也就是说，OFFSET 越大，**扫描行数（rows_examined）和回表次数呈线性增长**，CPU、内存和磁盘 I/O 全在做无用功。页码越深响应越慢，并发用户翻到深页时甚至能把数据库 CPU 打满。

### 2. Keyset 游标分页的执行过程

以按自增主键 `id` 倒序翻页为例：

- 首页（无游标）：`SELECT * FROM orders ORDER BY id DESC LIMIT 20;`
- 假设首页最后一条 `id = 9980`，下一页：`SELECT * FROM orders WHERE id < 9980 ORDER BY id DESC LIMIT 20;`

在 InnoDB 中，这条 SQL 借助聚簇索引 B+ 树，先从根节点二分查找直接定位到 `id = 9980` 所在的叶子页（时间复杂度 O(log N)），然后顺着叶子节点链向前（降序）取 20 条记录返回。**无论翻到第 10 页还是第 100 万页，每次查询的物理扫描行数都只有约 20 行**，总耗时稳定在毫秒级，是严格的 O(log N + page_size)。

### 3. 非唯一排序键与复合游标（防止漏数据/重数据）

如果按 `create_time` 这种业务时间排序，同一秒或同一毫秒内可能有多条订单。如果只用 `WHERE create_time < last_time`，那么上一页末尾时间戳相同的其他记录就会被跳过（漏数据）；如果只用 `WHERE create_time <= last_time`，又会重复返回已看过的记录。

标准解决方案是引入**唯一决胜键（Tie-breaker）**，把游标设计为 `(last_create_time, last_id)` 组合。MySQL 支持行表达式（Row Constructor）比较，可以直接写：

`WHERE (create_time, id) < (last_create_time, last_id)`

它等价于 `WHERE create_time < last_create_time OR (create_time = last_create_time AND id < last_id)`，前者是更简洁且优化器对索引区间计算支持良好的标准写法。这样排序规则 `ORDER BY create_time DESC, id DESC` 构成了**全序关系**（任何两条记录都能严格比较先后），游标推进绝不会漏行或重行。对应的理想联合索引为 `(status, create_time DESC, id DESC)`（MySQL 8.0+ 原生支持降序索引；低版本可建 `(status, create_time, id)` 反向扫描）。

### 4. 跳页（Jump to Page N）与随机页码的局限

游标分页的代价是**不能方便地任意跳页**（例如用户直接点击“第 57 页”）。因为第 57 页的游标必须依赖第 56 页末尾的数据才能算出来，客户端必须一页接一页地“游”过去。此外，总记录数统计（`SELECT COUNT(*)` 显示“共 15230 页”）本身在大表上也很昂贵。因此：

- **C 端无限滚动列表**（朋友圈 Feed、微博、订单流、消息记录、瀑布流商品推荐）天然是“上一页/下一页”或无限下拉场景，非常适合游标分页；
- **B 端管理后台报表**如果产品强要求跳转到任意页码，则仍需基于页码的分页，但可用游标/延迟关联优化、限制最大查询深度（如最多翻前 100 页），或借助 Elasticsearch / ClickHouse / 搜索引擎的 `search_after`、深度分页机制解决。

## 关键对比或 SQL 示例

| 对比维度 | 传统 LIMIT OFFSET 分页 | 游标（Keyset）分页 |
| --- | --- | --- |
| 核心语法 | `LIMIT offset, size` | `WHERE key < last_key ORDER BY key LIMIT size` |
| 时间复杂度 | O(offset + size)，深页退化严重 | O(log N + size)，恒定高效 |
| 深分页回表开销 | OFFSET 部分大量无效回表 | 无无效回表（索引定位后直接取页） |
| 并发新增数据时的稳定性 | 新数据插入前面会导致后续页重复或错位 | 以上页最后一条为锚点，基本不受影响（注：若刚插入数据 key 小于游标则可能排到后面） |
| 随机跳转到第 N 页 | 支持（但深页慢） | 不支持直接跳页（需逐页推导或额外存储游标缓存） |
| 所需索引 | 普通排序索引仍扛不住大 OFFSET 扫描 | 过滤列 + 排序列 + 唯一键组成的匹配联合索引 |

```sql
-- 建表演示：为状态过滤 + 时间排序 + ID 决胜建联合索引（MySQL 8.0 降序索引）
CREATE TABLE orders (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    status TINYINT NOT NULL,
    create_time DATETIME NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    KEY idx_status_time_id (status, create_time DESC, id DESC)
) ENGINE = InnoDB;

-- 1. 传统分页：第 50000 页，每页 20 条，扫描并丢弃约 100 万行
SELECT id, user_id, amount, create_time
FROM orders
WHERE status = 1
ORDER BY create_time DESC, id DESC
LIMIT 1000000, 20;

-- 2. 游标分页首页
SELECT id, user_id, amount, create_time
FROM orders
WHERE status = 1
ORDER BY create_time DESC, id DESC
LIMIT 20;

-- 3. 游标分页下一页：假设上一页最后一条为 create_time='2026-12-23 10:00:05', id=8899
-- 行表达式比较能直接走联合索引范围扫描，O(log N + 20) 完成
SELECT id, user_id, amount, create_time
FROM orders
WHERE status = 1
  AND (create_time, id) < ('2026-12-23 10:00:05', 8899)
ORDER BY create_time DESC, id DESC
LIMIT 20;

-- 4. 若业务必须保留页码形式，折中优化：延迟关联减少无效回表（依然扫描 OFFSET，但只扫窄索引）
SELECT o.*
FROM orders o
INNER JOIN (
    SELECT id FROM orders
    WHERE status = 1
    ORDER BY create_time DESC, id DESC
    LIMIT 1000000, 20
) t ON o.id = t.id;
```

## 面试高频追问与避坑点

1. **业务说的“游标分页”和 MySQL 存储过程的 `CURSOR` 是一回事吗？** 不是。存储过程中的 `DECLARE cur CURSOR FOR SELECT ...` 是数据库内部逐行处理结果集的编程结构，MySQL 游标具有 **asensitive（不敏感，底层表数据变化可能反映也可能不反映，InnoDB 通常把游标结果物化到临时表）、read-only（只读）、non-scrollable（只能 `FETCH` 向前滚动不能回退）** 的特点，打开游标还会长时间持有临时表和读取资源，普通后端分页基本不用它。面试时应主动澄清自己讲的是业务层的 Keyset 分页，能体现架构理解深度。
2. **游标分页下，如果刚好有人插入了一条新订单，下一页会重复吗？** 按时间或自增 ID **倒序**排列时，新插入的数据排在最前面（比上一页游标更大），下一页查询条件是 `< last_value`，所以新数据不会插进下一页造成重复；用户刷新首页就能看到新数据。反之如果是正序分页且新数据游标大于当前位置，新数据会出现在后续页中，同样符合流式列表预期。
3. **排序字段允许为 NULL 时游标分页要注意什么？** SQL 中 `NULL` 的比较结果是 UNKNOWN（三值逻辑），`(col, id) < (?, ?)` 遇到 `col` 或游标值为 `NULL` 时行比较逻辑复杂，容易导致游标推进中断或漏行。因此参与游标排序的列建议声明为 **`NOT NULL`** 并给默认值。
4. **联合索引顺序和 ORDER BY 不一致会怎样？** 如果索引是 `(create_time, id)` 而查询写 `WHERE status = 1 ORDER BY create_time DESC, id DESC`，`status` 未包含在索引里会导致大量过滤或无法走索引有序扫描。索引列顺序应严格匹配 `WHERE` 等值条件列在前、`ORDER BY` 排序列及决胜键在后。
5. **如何把复合游标安全地传给前端？** 不要把 SQL 条件直接暴露给前端拼接，也不要裸传 `10:00:05,8899` 明文（前端容易篡改导致慢查询或信息泄露）。通常后端把 `create_time` 毫秒时间戳和 `id` 组装成 JSON 或 `"create_time_id"` 字符串，做 **Base64URL 编码（必要时加签/HMAC 防伪）** 后作为 `next_cursor` 返回，前端下次请求携带 `cursor=xxx` 即可；返回空列表或返回条数小于 `page_size` 时附带 `has_more = false`。
