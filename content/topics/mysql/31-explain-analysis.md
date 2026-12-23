---
title: "如何使用 MySQL 的 EXPLAIN 语句进行查询分析？"
order: 31
difficulty: "中等"
frequency: "高频"
summary: "掌握 EXPLAIN 核心字段与访问类型，善用 EXPLAIN ANALYZE 定位执行瓶颈。"
---

## 核心结论

使用 `EXPLAIN` 分析查询的核心目的，是**在不执行（传统 EXPLAIN）或真实执行（EXPLAIN ANALYZE）SQL 的前提下，看清 MySQL 优化器选择的索引、访问方式、表连接顺序、预估扫描行数以及是否触发了额外排序或临时表**。分析时重点按以下优先级看五处：① `type`（访问类型，警惕 `ALL` 全表扫描）；② `key` 与 `key_len`（实际用了哪个索引、联合索引命中了几列）；③ `rows` × `filtered`（估算扫描行数与过滤比例）；④ `Extra`（识别 `Using index` 覆盖索引、`Using index condition` 索引下推，排查 `Using filesort`、`Using temporary`）；⑤ 需要精确定位瓶颈时，在 **MySQL 8.0.18+ 使用 `EXPLAIN ANALYZE`**，它会真正执行查询并返回每个执行算子的**实际执行耗时、实际行数与循环次数（loops）**，对比优化器预估与实际偏差，直接定位慢在哪一步。

## 底层原理 / 机制

### 1. EXPLAIN 的基本使用方式与注意事项

- **传统 EXPLAIN**：`EXPLAIN SELECT ...`。优化器做静态代价估算（基于索引统计信息 `mysql.statistics` 或 InnoDB 采样的基数信息），不执行 SQL 的真正查询逻辑（**例外细节**：如果 SQL 含可快速求值的常量表达式等，优化器在优化阶段做常量折叠；而像用户自定义函数等可能执行）。对 `SELECT` 以及 `INSERT` / `UPDATE` / `DELETE`（5.6+ 支持 DML 计划查看）都可用。
- **输出格式**：默认表格（`FORMAT=TRADITIONAL`）；`EXPLAIN FORMAT=JSON SELECT ...` 输出结构化 JSON，能看到更多内部细节（如索引条件 `index_condition`、过滤条件 `attached_condition`、成本数字 `cost_info`）；`EXPLAIN FORMAT=TREE`（8.0.16+）以树形结构展示算子执行流，也是 `EXPLAIN ANALYZE` 的默认输出格式。
- **EXPLAIN ANALYZE（MySQL 8.0.18 引入，重点区分版本）**：`EXPLAIN ANALYZE SELECT ...` 底层等价于带实际执行统计收集的 TREE 输出。**它会真正把 SQL 跑一遍！** 所以切勿在线上生产主库对耗时数分钟、大更新大删除等高危 SQL 贸然执行 `EXPLAIN ANALYZE`；对 DML 语句官方有限制/行为谨慎（8.0 中 EXPLAIN ANALYZE 仅支持 SELECT 语句，不支持 INSERT/UPDATE/DELETE——这一点非常关键，不要记错：官方文档明确 `EXPLAIN ANALYZE` 只支持 SELECT）。跑慢 SELECT 也要评估线上 I/O 冲击。
- **EXPLAIN FOR CONNECTION**：`EXPLAIN FOR CONNECTION <connection_id>` 可以在不拿到 SQL 原文复杂拼接的情况下，查看某个**正在执行中会话**的查询执行计划（8.0 中部分复杂执行中的状态支持受限，但对正在跑的普通 SELECT 很实用）。
- **EXPLAIN 优化后的执行计划变化**：调整索引、执行 `ANALYZE TABLE` 更新统计信息后，优化器可能立刻改变计划。想查看优化器为什么放弃你建的索引，可开启 `optimizer_trace`（通过 `information_schema.OPTIMIZER_TRACE` 查看各候选计划的 cost 对比）。

### 2. 核心字段逐列精讲

#### (1) `id` 与 `select_type`、`table`（多表与子查询执行顺序）

- `id`：标识查询中各 SELECT 子句或操作表的执行顺序。**id 越大优先级越高、越先被执行**（通常对应复杂的派生表 derived 或子查询）；`id` 相同则按输出结果的**从上到下**顺序执行；`id` 为 `NULL` 通常是 `UNION RESULT` 汇总结果集的行。
- `select_type` 常见值：
  - `SIMPLE`：简单查询（无子查询、无 UNION）；
  - `PRIMARY`：最外层主查询；
  - `SUBQUERY`：在 SELECT/WHERE 中第一次出现的普通子查询；
  - `DERIVED`：FROM 子句里的派生表（子查询生成的临时表，`table` 列常显示 `<derivedN>`）；
  - `UNION` / `UNION RESULT`：UNION 的第二个及后续查询 / UNION 结果合并；
  - `DEPENDENT SUBQUERY`：**相关子查询**（子查询里引用了外层表的列，通常性能较差，因为子查询可能随外层每一行反复求值，或走 semi-join 优化）；
  - `MATERIALIZED`：物化子查询（子查询结果被物化成临时表供外层使用）。

#### (2) `type`：访问类型（判断 SQL 好坏的核心指标，从好到差排序）

重点掌握从优到劣的顺序：`system` → `const` → `eq_ref` → `ref` → `fulltext` → `ref_or_null` → `index_merge` → `range` → `index` → `ALL`。

- `system`：表只有一行（如系统常量表）的特例，通常见不到；
- `const`：通过**主键或唯一索引等值查询**且最多匹配一行，优化阶段就把值当成常量确定下来（如 `WHERE id = 5`）；
- `eq_ref`：多表 **JOIN 连接**时，被驱动表通过主键或唯一非空索引等值匹配，对前表的每一行最多只查被驱动表一行；
- `ref`：通过**普通非唯一索引等值查询**（`WHERE city = 'BJ'`），匹配多行，单表查询里最常见的好类型；
- `range`：索引**范围扫描**（`BETWEEN`、`<`、`>`、`IN` 列表、前缀模糊 `LIKE 'abc%'`）。比全表扫描好，但要注意范围列之后的联合索引列是否能继续用于等值精确定位；
- `index`：**全索引扫描**——扫描整棵二级索引 B+ 树的每一行索引项，但不扫聚簇索引叶子。通常出现在：SELECT 列被某索引覆盖（覆盖索引）但 WHERE 没走索引，或者走索引排序（如 `ORDER BY` 能利用索引顺序但还需遍历全部索引）。`index` 扫描的代价取决于索引大小（有时比全表 `ALL` 快因为二级索引比聚簇索引小，有时小表上 `index` 还比 `ALL` 慢）；
- `ALL`：**全表扫描（Full Table Scan）**，直接扫聚簇索引叶子节点。大表出现 `ALL` 且 `rows` 很大，是重点优化信号。

#### (3) `possible_keys`、`key`、`key_len`、`ref`

- `possible_keys`：优化器评估“可能”会用到的索引列表；`key` 是**实际选用**的索引。若 `key` 为 `NULL`，说明没走普通索引（可能是全表 `ALL` 或索引合并等特殊情况，可用 `FORCE INDEX` 临时验证索引效果，但生产慎用强制索引掩盖统计信息问题）。
- `key_len`：使用的索引长度（单位：**字节**）。它是判断**联合索引到底生效了几列**的核心工具。计算公式要点：
  - 定长：`INT` 占 4 字节，`BIGINT` 占 8 字节，`TINYINT` 占 1 字节；
  - **允许 NULL 的列额外加 1 字节**（NULL 标志位）；
  - `VARCHAR(M)` 变长长度前缀 1~2 字节 + 字符集最大字节数（`utf8mb4` 为 4，`utf8mb3` 为 3）：例如 `utf8mb4` 下 `VARCHAR(20) NOT NULL` 的 `key_len` 上限是 `20*4 + 2 = 82` 字节；若为 `DEFAULT NULL` 则是 `82 + 1 = 83` 字节。
  - 例：联合索引 `(a, b, c)`，`key_len` 如果只等于 `a` 列长度，说明只用到了最左第一列做索引定位（若 `b` 用于范围，`key_len` 也可能包含 `b` 列长度，但范围列后面的 `c` 不能再靠 `key_len` 精确定位——`key_len` 看范围边界即可，细节结合 `EXPLAIN FORMAT=JSON` 的 `used_key_parts` 最准确）。

#### (4) `rows` 与 `filtered`

- `rows`：优化器**估算**的需要扫描的行数（不是精确值）。InnoDB 通过索引统计信息估算，如果表数据变化很大没跑过 `ANALYZE TABLE`，`rows` 可能偏得很离谱。
- `filtered`：满足 WHERE 过滤条件的行占扫描行的**预估百分比**（如 10%）。`rows * filtered / 100` 约等于最终实际输出给其他算子（或返回客户端）的行数。

#### (5) `Extra`：附加信息（决定 SQL 是否需要深度优化）

| Extra 值 | 含义与解读 | 是否需要优化 |
| --- | --- | --- |
| `Using index` | **覆盖索引（Using Index / Covering Index）**：SELECT 所需列全在索引中，无需回表查聚簇索引 | 良好状态（但若配合 `ALL` 且索引很大，也只是全扫小索引） |
| `Using where` | 存储引擎层返回记录后，还要在 MySQL 服务层对列做过滤 | 常见；若配合 `type=ALL` 且 `filtered` 很小说明大量无效扫描 |
| `Using index condition` | **索引下推（ICP，Index Condition Pushdown）**：本来要回表后用服务层判断的条件，下推到存储引擎层在遍历二级索引时就先过滤，减少回表次数（5.6+ 默认开启） | 正常优化特性，好现象 |
| `Using filesort` | 无法直接利用索引的有序性完成排序，需额外执行文件排序（可能在内存 sort buffer 排，数据量大则落临时文件外排） | 高频优化目标：给 `ORDER BY` 字段建合适联合索引消除 |
| `Using temporary` | 使用了**内部临时表**来处理查询中间结果，常见于无合适索引的 `GROUP BY` / `DISTINCT` / 复杂 `UNION` | 高频关注项：数据量大时内存临时表转磁盘临时表（8.0 用 TempTable 引擎，超 `temptable_max_ram` 或二进制大对象场景转 InnoDB 磁盘临时表）导致慢查询 |
| `Using join buffer (hash join)` / `(Block Nested Loop)` | 两表 JOIN 关联列无索引，无法走 Nested Loop Index，改用 Join Buffer 缓存驱动表行做批量匹配 | 8.0.18 引入 Hash Join 后关联列无索引走 Hash Join，虽比早期 BNL 快很多，但大表关联仍强烈建议加索引走 `eq_ref`/`ref` |
| `Impossible WHERE` | WHERE 子句恒为假（如 `WHERE 1=0` 或主键条件互斥），优化器阶段直接判定不可能有结果，不扫描数据 | 正常，通常是代码逻辑确认信号 |
| `Select tables optimized away` | 优化器在执行阶段直接通过索引树信息返回结果（如对索引列做无分组的 `MIN()`/`MAX()`/`COUNT()` 特定优化），甚至不需要进入执行器迭代 | 极致优化效果 |
| `Backward index scan` | MySQL 8.0 新增：反向扫描 B+ 索引（B+ 树本身支持双向指针），通常配合 `ORDER BY ... DESC` 利用索引降序避免 filesort | 好现象，说明利用了降序索引顺序 |

### 3. 实战分析方法论与典型慢查询调优套路

拿到一条慢 SQL，标准套路是：
1. 先用 `EXPLAIN` 看执行计划骨架：有几张表、表连接顺序（从 `EXPLAIN` 行序看驱动表与被驱动表）、各表 `type` 与 `key`；
2. 对比业务实际预期：本该走联合索引 `(status, create_time)` 的 SQL 为什么 `key` 变成了 `PRIMARY` 或 `NULL`？常见原因：违反最左前缀、`WHERE` 中对索引列做了函数计算（如 `DATE(create_time) = '2026-12-01'`）或算术运算、**隐式类型转换**（如 `VARCHAR` 手机号列用 `WHERE mobile = 13800001111` 数字常量查，字符串列被转成浮点比较导致索引失效——MySQL 转换规则中“字符串与数字比较时字符串转数字”）、`OR` 连接了未加索引的非核心列、`LIKE '%xxx'` 前导通配符；
3. 优化器选错索引（统计信息失真）：执行 `ANALYZE TABLE t;` 重新采样统计信息；或用 `EXPLAIN FORMAT=JSON` / `optimizer_trace` 查看各索引 cost；如果依然选错且确认业务 SQL 固定，再评估调整 SQL 写法或短期 `FORCE INDEX`；
4. 用 `EXPLAIN ANALYZE` 验证真实耗时：如果优化器预估 `rows=100` 而 `EXPLAIN ANALYZE` 显示 `actual rows=500000 loops=1`，说明统计信息严重失真或条件选择性差，优化器基于错误预估选了嵌套循环小表驱动大表计划。此时刷新统计信息、加直方图（`ANALYZE TABLE t UPDATE HISTOGRAMS ON col`）或改写 SQL 往往能立竿见影；
5. 排序与深分页优化：`ORDER BY create_time DESC LIMIT 100000, 20` 会先扫前 10 万行再丢弃（若大量回表更慢），改成**游标分页 / 延迟关联**：先走索引取出目标 20 个主键 `SELECT id FROM t WHERE ... ORDER BY create_time DESC LIMIT 100000, 20`，再 JOIN 主键回表取完整字段。

## 关键对比或 SQL 示例

| 维度 | 传统 EXPLAIN | EXPLAIN ANALYZE（8.0.18+） |
| --- | --- | --- |
| 是否真正执行 SQL | 不执行查询取数（主要做优化器计划分析） | **真正执行 SELECT 查询**（慎用高危大查询） |
| 支持的语句类型 | SELECT、INSERT、UPDATE、DELETE 等 | 仅支持 SELECT |
| 输出核心信息 | 静态估算的 type、key、rows、filtered、Extra 等 | 树状算子流，每个节点展示 `actual time`（首行/末行耗时）、`rows`（实际行数）与 `loops`（循环次数） |
| 预估行数字段 | `rows`（静态估算，可能误差大） | 同时给出估算 `rows` 和 `actual rows`，便于对比估算偏差 |
| 典型用途 | 日常 SQL 编写与索引设计评审、快速看是否走索引 | 线上慢 SQL 深度归因（比如某层 Nested Loop 循环了上万次） |

```sql
-- 建表演示（含联合索引）
CREATE TABLE orders (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    status TINYINT NOT NULL DEFAULT 0,
    amount DECIMAL(10,2) NOT NULL,
    order_no VARCHAR(32) NOT NULL,
    create_time DATETIME NOT NULL,
    KEY idx_status_time (status, create_time),
    KEY idx_order_no (order_no)
) ENGINE=InnoDB;

-- 1. 基础 EXPLAIN
EXPLAIN SELECT id, status, create_time
FROM orders
WHERE status = 1
  AND create_time >= '2026-12-01 00:00:00'
ORDER BY create_time DESC
LIMIT 20;

-- 预期分析：type = range（或 ref），key = idx_status_time，Extra 含 Using index（覆盖索引）；
-- ORDER BY create_time DESC 利用了联合索引中第二列在 status 等值下的天然有序性 + Backward index scan，避免 Using filesort。

-- 2. 联合索引 key_len 验证（观察用了几列）
EXPLAIN SELECT id FROM orders WHERE status = 1 AND create_time = '2026-12-23 10:00:00';
-- status TINYINT NOT NULL 长度 1 字节；若仅命中 status，key_len = 1；
-- 若两列等值都命中（create_time DATETIME 8 字节），key_len = 9（1 + 8）。

-- 3. 典型索引失效反例：对索引列使用函数
EXPLAIN SELECT * FROM orders WHERE DATE(create_time) = '2026-12-23'; -- 索引失效，通常走 ALL
-- 正确改法（sargable 可搜索参数化）：
EXPLAIN SELECT * FROM orders
WHERE create_time >= '2026-12-23 00:00:00' AND create_time < '2026-12-24 00:00:00';

-- 4. 查看 JSON 格式详细计划（含成本、回表与过滤条件明细）
EXPLAIN FORMAT=JSON
SELECT * FROM orders WHERE status = 1 AND order_no = 'NO123456';

-- 5. MySQL 8.0.18+ 真实执行并查看算子耗时与循环次数
EXPLAIN ANALYZE
SELECT o.id, o.amount
FROM orders o
WHERE o.status = 1 AND o.create_time >= '2026-12-01'
ORDER BY o.create_time DESC
LIMIT 20;

-- 6. 对正在执行的慢会话查看执行计划（先从 SHOW PROCESSLIST 拿到 Id）
EXPLAIN FOR CONNECTION 12345;

-- 7. 刷新表索引统计信息（数据大幅变更后 EXPLAIN 选错索引时先用）
ANALYZE TABLE orders;
```

## 面试高频追问与避坑点

1. **`EXPLAIN` 里的 `rows` 是精确的行数吗？为什么和实际差很多？** 不是。`rows` 是基于统计信息的**估算值**，InnoDB 默认采用随机采样（`innodb_stats_persistent_sample_pages` 默认 20 页）推算整棵 B+ 树的索引基数（Cardinality）。如果表刚导入几千万数据还没做统计信息更新、或索引列数据倾斜严重，估算行数可能相差几十甚至上百倍，导致优化器误判驱动表。解决办法：`ANALYZE TABLE` 更新统计信息，或为倾斜列建立直方图（8.0 `UPDATE HISTOGRAMS`）。
2. **看到 `Using filesort` 就说明 SQL 一定很慢、必须优化掉吗？** 不一定。`Using filesort` 只是说明排序没有直接利用索引顺序。如果排序涉及的数据行数很少（例如 `rows=20`，在内存 sort buffer 里毫秒级排完），这就是完全正常的开销。只有当排序行数极大（触发磁盘临时文件外部归并排序）或 `filesort` 阶段扫描了大量需要回表的行时，才真正需要专门建索引消除它。
3. **`type = index` 是不是比 `type = ALL` 好得多？** 要辩证看。`index` 是全索引扫描，`ALL` 是全表扫描。二级索引的 B+ 树通常比包含全部字段的聚簇索引小得多、树层少，所以扫一遍小索引（特别是还能覆盖查询列 `Using index` 免回表时）往往比 `ALL` 快。但如果二级索引也很大（比如索引里有大宽字段或上百万行），`type=index` 依然是在**全扫索引**，本质上还是没命中有效 WHERE 过滤的慢查询，只是比全扫聚簇表稍微好一点。
4. **为什么 `WHERE order_no = 'NO123'` 没走索引（`key = NULL`）？如何系统排查？** 按顺序排查五件事：① `order_no` 列上有没有建索引（复合索引里是不是非最左列）；② 字段类型是否发生了**隐式转换**（如列是 VARCHAR 却传了不带引号的数字 `= 12345`，或者两边 collation 排序规则不一致导致函数转换）；③ 是否对索引列包了函数（如 `UPPER(order_no)`）或参与运算（`id + 1 = 10`）；④ 是否用了 `LIKE '%abc'` 前导百分号；⑤ 是不是表太小（比如只有几十行），优化器评估全表扫描比回表更便宜而主动放弃索引。
5. **`EXPLAIN` 显示走了索引，但线上执行还是慢，可能是什么原因？** 常见四种：① **回表成本太高**（走了非覆盖索引，匹配几万行逐行回表，`EXPLAIN` 不直接告诉你回表总耗时）；② **锁等待阻塞**（`EXPLAIN` 不看锁，慢在等行锁/MDL 锁，不是执行慢）；③ **IO 抖动或 Buffer Pool 命中率低**（冷数据页不在内存，物理磁盘随机 I/O 慢）；④ **关联子查询或函数在服务端循环调用开销大**（`DEPENDENT SUBQUERY` 执行几千次），或 `LIMIT` 深分页回表前需要扫描跳过前几十万行。这时候必须结合 `EXPLAIN ANALYZE`（看真实算子耗时和 loops）和锁诊断视图判断。
