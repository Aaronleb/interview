---
title: "MySQL 数据库的性能优化方法有哪些？"
order: 69
difficulty: "中等"
frequency: "高频"
summary: "构建体系化的 MySQL 调优框架：慢查询定位、索引优化、SQL 改写、架构与参数调优。"
---

## 核心结论

MySQL 性能优化绝不是一上来就改参数或加索引，而应该遵循**“先定位瓶颈，再分层治理”**的系统化方法论，优先级从高到低依次为：**架构与业务层优化（读写分离、分库分表、缓存 Redis、异步化削峰）＞ SQL 语句与索引优化（解决 80% 的慢查询）＞ 数据库表结构与 Schema 设计优化（范式与反范式权衡、字段类型精简、合理分表）＞ InnoDB 存储引擎与 MySQL 配置参数调优（Buffer Pool、redo log、刷脏与连接参数）＞ 硬件与操作系统层优化（NVMe SSD、内存容量、I/O 调度器、文件系统）**。定位瓶颈的核心工具链是：**慢查询日志（Slow Query Log）+ `EXPLAIN` / `EXPLAIN ANALYZE` 执行计划分析 + `performance_schema` 性能监控 + `SHOW ENGINE INNODB STATUS` 引擎状态检查**。脱离真实执行计划谈调优都是纸上谈兵。

## 底层原理 / 机制

### 1. 第一步：监控与定位瓶颈（Profiling）

在动手优化前必须搞清楚：慢在哪里？是 SQL 本身慢、锁等待慢、还是服务器资源（CPU/IO/内存）不够？

- **慢查询日志**：开启 `slow_query_log = ON`，设置 `long_query_time`（例如线上设为 `0.5` 秒，排查期甚至 `0.1` 秒；该参数支持浮点数，精确到微秒），`log_queries_not_using_indexes = ON`（谨慎开启，高并发下无索引高频小表全扫会刷爆慢日志）。用 **pt-query-digest** 或 mysqldumpslow 对慢日志聚合分析，找出**总耗时占比最高**（执行次数多 × 单次慢）的 SQL，优先优化收益最大的 Top N，而不是只盯单次最慢的奇葩 SQL。
- **`EXPLAIN` 核心指标解读**：
  - `type`：访问类型，从优到劣大致为 `system` > `const`（主键/唯一索引等值 1 行）> `eq_ref`（主键/唯一索引 JOIN）> `ref`（普通非唯一索引等值）> `fulltext` > `ref_or_null` > `index_merge` > `range`（索引范围扫描）> `index`（扫描整棵索引树）> **`ALL`（全表扫描）**。日常优化目标至少让核心查询走上 `range` 或 `ref`。
  - `key`：实际使用的索引（为 NULL 说明没用上索引）。
  - `rows`：优化器估算需要扫描的行数（是估算值不是精确值）。
  - `filtered`：按 WHERE 条件过滤后保留的行百分比（如 rows=10000, filtered=10% 表示估算最终满足条件 1000 行，但要扫 1 万行）。
  - `Extra`：重点警惕 **`Using filesort`**（需要额外排序，尝试建联合索引让索引顺序匹配 ORDER BY 消除）、**`Using temporary`**（使用临时表处理 GROUP BY/DISTINCT/UNION，尝试索引覆盖或改写）、`Using index`（**好词**，覆盖索引 Covering Index，无需回表！）、`Using index condition`（**ICP 索引条件下推**，在存储引擎层先过滤部分条件减少回表次数，也是好现象）。
- **`EXPLAIN ANALYZE`（MySQL 8.0.18+）**：真正执行 SQL 并输出迭代器执行树、每个节点实际耗时（cost）、实际返回行数（actual rows）与循环次数（loops），能直接暴露“估算 10 行实际扫了 100 万行”的优化器误判问题（生产执行小心耗时 SQL 本身的开销，可用事务后 ROLLBACK 保护写操作或先在从库测）。
- **资源与锁排查**：CPU 100% 通常是大量高并发全表扫描、函数计算、复杂排序或 JSON 解析；磁盘 IO util 100% 常因随机回表、脏页刷写、临时表落盘；锁等待用 `SELECT * FROM sys.innodb_lock_waits`（或 `performance_schema.data_locks`）定位阻塞源头事务。

### 2. 第二步：SQL 与索引优化（投入产出比最高）

- **最左前缀原则与联合索引设计**：对于多条件等值/范围查询，联合索引把**高选择性、等值查询的列放左边，范围列放右边**（例如 `WHERE tenant_id = ? AND status = ? AND create_time > ?`，索引 `(tenant_id, status, create_time)`）。如果范围列在等值列左边，后面的列就用不上索引有序性定位（只能 ICP 过滤）。
- **杜绝索引失效**：
  - 索引列上做函数计算/运算：`WHERE DATE(create_time) = '2026-01-01'` 改为范围查询 `WHERE create_time >= '2026-01-01' AND create_time < '2026-01-02'`；`WHERE id + 1 = 10` 改为 `WHERE id = 9`。
  - 隐式类型转换：varchar 字段传数字参数 `WHERE phone = 13800000000`（不带引号），MySQL 会把索引列 phone 全部转成数字比较导致全表扫描！必须传字符串 `'13800000000'`。
  - 前导通配符模糊查询 `LIKE '%abc'`：B+ 树无法定位前缀，走全表/全索引扫描；改用 `LIKE 'abc%'` 或接入 **Elasticsearch / Meilisearch** 做全文搜索。
  - `OR` 连接无索引列或跨列非联合索引导致失效（优化器常放弃 index_merge 改全扫），可用 `UNION ALL` 改写。
- **覆盖索引减少回表**：查询需要的列都在二级索引里（`Using index`），直接省掉回聚簇索引查整行的随机 I/O。对于热点高频查询，把常查的 1~2 个小字段纳入联合索引非常有效（注意别把大文本塞索引里）。
- **深分页优化（经典必考）**：`LIMIT 1000000, 20` 并不是直接跳到第 100 万行，而是扫描并丢弃前 1000020 条记录（回表 100 万次再丢弃），越翻越慢。两种标准优化：
  1. **游标分页（Seek Method / 键集分页）**：`WHERE id < 上一页最后一条id ORDER BY id DESC LIMIT 20`，每次走主键索引直接定位，复杂度稳定 O(log N)，适合无限下拉流（不适合跳页码）。
  2. **延迟关联（Deferred Join）**：`SELECT t.* FROM big_table t INNER JOIN (SELECT id FROM big_table ORDER BY id LIMIT 1000000, 20) tmp ON t.id = tmp.id;`——子查询只走索引覆盖扫描拿 20 个主键（不查 `*` 所以不回表），最后只对这 20 个主键回表 20 次，速度提升几十倍。
- **拆分复杂 SQL 与减少网络往返**：避免一条巨型 SQL 几十张表 JOIN 锁太多行、执行计划劣化；拆成几条简单的单表 SQL 在应用层拼装（利用缓存命中更好）。批量插入用多值 INSERT 或 JDBC 批处理；大事务拆成小事务提交，缩短锁持有时间并避免 undo 膨胀与 binlog 超大事务阻塞复制。
- **统计信息维护**：表数据大幅变更（增删 20% 以上）后执行 `ANALYZE TABLE table_name` 重新抽样统计信息，避免优化器选错索引；删除冗余/无用索引，减少优化器选错索引概率及写入负担。

### 3. 第三步：表结构与设计优化

- **字段类型尽量小且简单**：能用 `TINYINT`（1 字节）不用 `INT`（4 字节），能用 `INT` 存时间戳（或 `DATETIME`）就不用 `BIGINT`；固定长度用 `CHAR`，变长用 `VARCHAR` 且长度贴合业务；金额用 `DECIMAL` 而不用浮点 `FLOAT/DOUBLE`（避免精度问题，金融场景也常直接存“分”用 BIGINT）。
- **反范式适度冗余**：典型如订单列表需要展示商品名称，如果每次都 JOIN 商品表查名称，不如在订单表冗余 `product_name` 快照字段（下单时商品名本就不该随后续商品改名而变，这在业务上也是正确语义）。用空间换时间，减少 JOIN。
- **冷热数据分离 / 归档**：订单表几千万行几年数据，99% 查询只查近 3 个月。把历史数据定期归档到历史表或低成本 OLAP/归档库（TiDB、ClickHouse、OSS），保持在线热表小巧精悍。
- **分库分表与分区表（Partition）**：单表超过千万级且 B+ 树层级增高（一般 3~4 层以内都能支撑两三千万行，关键看磁盘 I/O 和页分裂）、磁盘容量逼近单机上限、归档清理麻烦（`DELETE` 几百万行极慢还产生大量碎片，而 `DROP PARTITION` 秒级完成）时，可使用 RANGE 分区或中间件（ShardingSphere 等）水平拆分。**注意 MySQL 原生分区表要求每个唯一索引/主键都必须包含分区键**，很多项目因此不用分区表而是中间件分库分表，面试提到这个限制很加分。

### 4. 第四步：参数与硬件调优（重点参数要准确）

- **`innodb_buffer_pool_size`**：最核心的参数，指定 InnoDB 缓存数据和索引的内存大小。专用数据库服务器通常设为物理内存的 **50% ~ 70%**（若同机还跑应用则适当降低），尽量让热数据和索引完全放进内存，避免磁盘读。
- **`innodb_buffer_pool_instances`**：将 Buffer Pool 划分为多个实例（每个实例有独立互斥锁 Mutex），减少高并发下多线程同时读写 Buffer Pool 的锁争用（如设为 8 或 16，需 buffer pool 足够大，建议每个实例不小于 1GB，MySQL 8.0 中若 pool size 很小会自动调为 1）。
- **持久化与刷盘平衡（在保证数据安全前提下换性能）**：`innodb_flush_log_at_trx_commit=1` + `sync_binlog=1` 是最安全双 1 配置；若业务允许极端情况丢 1 秒数据换取极高写入性能可设 `innodb_flush_log_at_trx_commit=2`（非断电安全）。**不建议在核心金融库乱改双 1**。
- **`innodb_io_capacity` / `innodb_io_capacity_max`**：告知 InnoDB 磁盘每秒能承受多少 I/O 操作（IOPS），SSD 盘可设为几千甚至上万（机械盘默认 200 左右）。刷脏页和预读会根据这个指标控制速率，SSD 上设太小会导致脏页刷不动、Checkpoint 激进停顿（Sharp Checkpoint 抖动）；设太大或 `innodb_max_dirty_pages_pct` 过高则可能造成集中刷脏抖动。
- **`innodb_flush_neighbors`**：刷一个脏页时是否顺带把相邻页的脏页也刷掉。机械盘开启能合并随机写为顺序写；**SSD 盘建议关闭（设为 0）**，避免不必要的写放大（对 NVMe SSD 纯属浪费 I/O）。
- **连接与内存临时表**：`max_connections` 不要盲目开大（连接数过多导致 CPU 上下文切换与锁争用，真正干活线程几千就拖垮数据库，应配合应用连接池与数据库代理 ProxySQL 限流，控制活跃并发数，有时调小 `thread_pool_size` 或用线程池插件更有效）；`tmp_table_size` 与 `max_heap_table_size` 合理设置（取较小值控制单内部内存临时表上限，注意 `tmp_table_size` 只影响单个临时表，不是全局总内存上限，不能无脑调到 2GB，否则 1000 个并发查询直接 OOM）。
- **硬件层**：内存扩容让 Buffer Pool 装下热数据永远立竿见影；SATA SSD 换 NVMe SSD 提升随机 IOPS 和吞吐；操作系统用 `noop` 或 `none`（多队列块设备 mq-deadline 亦可，SSD 上 noop/none 开销最低）I/O 调度器，关闭透明大页（Transparent HugePages, THP）防止 InnoDB 内存分配延迟抖动（InnoDB 官方强烈建议关 THP）。

## 关键对比或 SQL 示例

| 优化层级 | 核心手段 | 预期收益与典型问题 |
| --- | --- | --- |
| 业务与架构层 | Redis 缓存、读写分离、异步消息队列削峰、分库分表、ES 搜索 | 降低单库负载数量级；需处理缓存一致性、主从延迟、分布式事务 |
| SQL 与索引层 | 联合索引/覆盖索引、避免函数与隐式转换、深分页改写、小事务 | 把秒级全表扫描降到毫秒级；成本最低、见效最快 |
| 表结构层 | 字段瘦身、适度反范式冗余、冷热分离/分区归档 | 减少单行宽度与回表成本，提高 Buffer Pool 命中率 |
| 参数配置层 | `innodb_buffer_pool_size`、instances、IO capacity、关闭 SSD 邻页刷写 | 提升内存命中率与 IO 吞吐，减少锁争用；需按压测调整 |
| 硬件与 OS 层 | NVMe SSD、大内存、关闭 THP、合理 IO 调度器 | 消除物理瓶颈与内核态抖动 |

```sql
-- 1. 慢查询相关参数检查与配置
SHOW VARIABLES LIKE 'slow_query_log';
SHOW VARIABLES LIKE 'long_query_time';
-- 临时开启慢日志并设置阈值 500ms（生产改 my.cnf 持久化）
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 0.5;

-- 2. EXPLAIN 与 EXPLAIN ANALYZE 分析（MySQL 8.0.18+）
EXPLAIN SELECT * FROM orders WHERE user_id = 10086 AND status = 1 ORDER BY create_time DESC;
EXPLAIN ANALYZE SELECT order_no FROM orders WHERE user_id = 10086;

-- 3. 覆盖索引 + 深分页优化（延迟关联）
CREATE INDEX idx_user_status_time ON orders (user_id, status, create_time, order_no);
-- 只查主键走覆盖索引子查询，避免百万次回表
SELECT o.id, o.order_no, o.amount, o.create_time
FROM orders o
INNER JOIN (
    SELECT id FROM orders
    WHERE user_id = 10086
    ORDER BY id DESC
    LIMIT 100000, 20
) t ON o.id = t.id;

-- 4. 游标分页写法（推荐 C 端无限滚动场景）
SELECT id, order_no, amount FROM orders
WHERE user_id = 10086 AND id < #{last_id}
ORDER BY id DESC LIMIT 20;

-- 5. 核心 InnoDB 参数查看
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW VARIABLES LIKE 'innodb_buffer_pool_instances';
SHOW VARIABLES LIKE 'innodb_io_capacity';
SHOW VARIABLES LIKE 'innodb_flush_neighbors';

-- 6. 更新表统计信息，纠正优化器索引误判
ANALYZE TABLE orders;

-- 7. 查看当前锁等待（sys 库封装视图，需 performance_schema 开启）
SELECT * FROM sys.innodb_lock_waits\G
```

## 面试高频追问与避坑点

1. **为什么加了索引 SQL 还是慢？** 从五个维度排查：① 没真正用上索引（函数、隐式转换、不满足最左前缀、`OR` 条件、统计信息过期）；② 用了索引但扫描行数依然巨大（区分度低或范围过大）；③ **回表次数太多**（非覆盖索引，随机 I/O 爆炸，考虑覆盖索引或强制走其他索引）；④ 查询触发了 `Using filesort` 大排序或 `Using temporary` 磁盘临时表；⑤ 慢在**锁等待**（`EXPLAIN` 看不出锁等待，SQL 本身执行计划很好，只是被别的事务堵住了）。
2. **`Using filesort` 一定是坏事吗？** 不一定，要看排序行数。如果只排序几十行在内存 sort buffer 里完成，微秒级开销完全不用管；如果 `EXPLAIN ANALYZE` 显示排序了几十万行并落盘临时文件（`Sort_merge_passes` 状态值高），那就必须通过建立匹配 `ORDER BY` 顺序的联合索引消除（注意 ORDER BY 列顺序、升降序一致——MySQL 8.0 支持降序索引 Descending Index，5.7 忽略 DESC 语法只按升序建索引，若 ORDER BY 有升有降如 `ORDER BY a ASC, b DESC`，5.7 只能用 a 的索引排序再对 b 排序，8.0 建 `(a ASC, b DESC)` 可直接利用索引顺序）。
3. **Buffer Pool 越大越好吗？** 不是。留够内存给操作系统（文件系统页缓存、连接线程栈内存、每个连接排序/连接缓冲区 `sort_buffer_size`/`join_buffer_size` 等 per-connection 内存，连接多时这块叠加非常惊人）和其他服务，否则内存耗尽触发 **Linux OOM Killer 直接把 mysqld 进程杀掉**，造成严重数据库宕机。且 `join_buffer_size` 是每个连接每个 join 分配一次的会话级内存，千万别全局调大，只在需要会话临时调 `SET SESSION`。
4. **分库分表是银弹吗？** 绝对不是。分库分表带来跨分片 JOIN 困难、分布式事务（XA / TCC / Seata AT）、全局唯一 ID、分页排序归并复杂、扩容再迁移困难等大量新问题。只有在**单库写入达到物理天花板（如 CPU/IO 长期 80%+ 且无法读写分离卸载）或单表数据量大到索引维护与归档不可承受**时才上，能靠索引优化和读写分离解决就先别分。
5. **缓存（Redis）加了就万事大吉吗？** 引入缓存要回答经典三问：① 缓存穿透（查不存在的数据打到 DB → 布隆过滤器/缓存空值短 TTL）；② 缓存击穿（热点 Key 过期瞬间大量并发打 DB → 互斥锁重建/逻辑过期）；③ 缓存雪崩（大批 Key 同时过期或 Redis 宕机 → TTL 加随机抖动、多级缓存、Redis 高可用集群）。此外更新数据时采用 **Cache Aside（旁路缓存）模式：先更新数据库，再删除缓存（Delayed Double Delete 延迟双删或基于 binlog Canal 订阅删缓存解决并发读写脏数据）**，而不是直接更新缓存。
