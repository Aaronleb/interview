---
title: "什么是数据全量同步和增量同步？它们各有什么优缺点？"
order: 6
difficulty: "简单"
frequency: "中频"
summary: "对比全量同步与增量同步的实现方式、一致性保障、性能开销及典型数据集成架构。"
---

## 核心结论

**全量同步（Full Sync）**是把源表（或整个库）在某一时间点的**全部历史数据**完整抽取并写入目标端；**增量同步（Incremental Sync）**是只同步自上次同步位点以来**发生变化的数据**（新增、修改、删除）。全量同步逻辑简单、天然能校准历史数据一致性，但每次搬运数据量巨大、对源库 I/O 冲击强、时效性差；增量同步数据量小、延迟低（秒级甚至亚秒级）、对源库压力小，但实现复杂、必须处理事务顺序、删除事件、DDL 变更、幂等消费与断点续传。生产级数据同步架构（如数据仓库入湖、缓存同步、ES 索引构建）几乎清一色采用 **“首次全量初始化 + 记录一致性位点 + 持续增量追赶（CDC）+ 定期对账兜底”** 的组合模式。

## 底层原理 / 机制

### 1. 全量同步的实现方式与一致性难题

全量同步常见工具有逻辑导出（`mysqldump`、DataX、Sqoop）、物理备份（XtraBackup / Percona XtraBackup、MySQL Enterprise Backup）以及分页查询拉取（`SELECT ... LIMIT` 或按主键范围分批扫描）。

全量同步最核心的难点是**跨多表或长耗时导出的一致性快照**：

- 如果直接 `SELECT` 全表导出 1 亿行，耗时 1 小时，导出第 1 分钟读的是 10:00 的数据，导出第 59 分钟读的是 10:59 的数据，中间源库发生的更新和删除混在一起，导出的目标表会处于**撕裂的非一致状态**（例如订单主表已改但子表读到旧值）；
- 在 InnoDB 中，标准解法是**显式开启一个可重复读（REPEATABLE READ）事务**，利用 **MVCC 一致性读（Snapshot Read）** 执行全量导出（如 `mysqldump --single-transaction` 的原理）。这样所有表都在同一个 Read View 下读取，事务并发写入不会阻塞导出，导出期间也不会加全局读锁（`FLUSH TABLES WITH READ LOCK` 只用于极短时间内获取当前 binlog 位点或 GTID 集合，或在 `--master-data`/`--source-data` 参数配合下短暂锁定）；
- 导出开始时必须同时记录**起始 binlog 位点（文件名 + position 或 GTID set）**，这样后续增量同步才能从这个精确位点往后追，做到既不丢变更也不重放无法兼容的历史变更（重放需幂等兜底）。

### 2. 增量同步的两条主流技术路线

**路线一：基于查询字段的轮询（Timestamp / Auto-increment ID Polling）**

应用定时执行 `SELECT * FROM t WHERE update_time > last_sync_time ORDER BY update_time LIMIT 500`。

- 优点：零额外组件，SQL 即可实现，不依赖数据库运维权限；
- 致命缺陷：
  1. **捕获不到物理删除**（记录被 DELETE 后根本查不到，除非表设计了 `is_deleted` 逻辑删除字段或依赖后续全量对账）；
  2. **事务提交乱序导致丢数据**：事务 A 在 10:00:01 开启并把 `update_time` 写成 10:00:01，但一直未提交；事务 B 在 10:00:02 开启并提交。同步程序 10:00:02.5 拉取 `> 10:00:00` 的数据时只拉到了 B，把位点推进到 10:00:02；随后 A 在 10:00:03 才提交，A 的 `update_time`（10:00:01）已经小于上次同步位点（10:00:02），**这条更新就永久丢失了**；
  3. 同毫秒大量并发写入时分页边界容易重复或遗漏，需要引入 `(update_time, id)` 联合游标做 tie-break，但依然解决不了长事务晚提交问题。

**路线二：基于 Binlog 的日志解析 / CDC（Change Data Capture）**

MySQL 主库开启 binlog（`log_bin=ON`，推荐 `binlog_format=ROW`，行级模式记录每行变更前后的完整镜像）。CDC 工具（如 **Debezium、Canal、Flink CDC、Maxwell**）伪装成 MySQL 的**从库**，向主库发送 dump 协议请求，主库启动 **Binlog Dump 线程** 像给真实从库推送数据一样，把 binlog 事件实时推送给 CDC 客户端。

- **ROW 模式原理**：解析器拿到的是结构化的行事件——`Write_rows_event`（含插入后的列值）、`Update_rows_event`（含更新前的 before image 和更新后的 after image）、`Delete_rows_event`（含被删行的完整 before image）。因此**天然捕获增、删、改三种操作**，不受长事务提交顺序影响（binlog 按事务**提交顺序**写入，事务内事件连续打包），也不会因为 `update_time` 字段没更新而漏掉变更。
- **断点续传与位点管理**：CDC 客户端消费完一批事件并写入目标端后，记录已消费的 binlog 文件偏移量（file:pos）或 GTID。进程重启后从上次记录的位点继续拉取，配合目标端**幂等写入**（如按主键 `REPLACE` 或 `INSERT ... ON DUPLICATE KEY UPDATE`，或消息队列 offset 提交语义），保证**至少一次（At-least-once）投递下不产生脏数据**。若目标端支持事务（如 Kafka 事务或支持 XA 的目标库），还能进一步实现端到端 Exactly-Once 语义。

### 3. 全量与增量的衔接（核心工程细节）

最标准的切换流程（以 Debezium / Flink CDC 为例）：

1. 开启可重复读事务，获取一致性快照（锁定表结构或记录当前 binlog position / GTID 集合 `G0`）；
2. 在该快照内执行全量 `SELECT` 读取存量数据并写入目标端；
3. 全量完成后释放快照，CDC 从 `G0` 位点开始读取 binlog。全量快照读取期间产生的增量变更会被再次回放一次，只要目标端按主键幂等覆盖（后发生的 binlog 事件覆盖先读到的全量旧值），最终状态就是严格一致的。

## 关键对比或 SQL 示例

| 对比维度 | 全量同步 | 时间戳/ID 轮询增量 | Binlog CDC 增量 |
| --- | --- | --- | --- |
| 数据量与耗时 | 极大，分钟到小时级 | 较小，秒级轮询 | 极小，毫秒到秒级实时 |
| 源库负载 | 高（大量顺序读 + Buffer Pool 污染） | 中（频繁查询，走索引则较低） | 低（主库只需顺序推 binlog） |
| 能否捕获 DELETE | 能（目标清空重建或全量 diff） | 不能（除非逻辑删除标记） | 能（Delete_rows_event 直接携带主键） |
| 长事务晚提交风险 | 快照内无影响 | 存在漏数风险 | 无（binlog 按提交顺序记录） |
| 实现与运维复杂度 | 低（但需调度窗口） | 低，但正确性隐患大 | 高（需组件、位点监控、DDL 处理） |
| 时效性 | 低（T+1 或小时级） | 中（分钟级） | 高（实时） |

```sql
-- 1. mysqldump 开启一致性快照导出（导出时不锁 InnoDB 表，通过 MVCC 保证快照一致）
-- 命令行：mysqldump -u root -p --single-transaction --source-data=2 mydb > full_backup.sql
-- （MySQL 5.7 对应参数为 --master-data=2，用于在导出文件中记录起始 binlog 文件与位点）

-- 2. 手工验证一致性快照：在会话中开启 RR 事务，所有普通 SELECT 共享同一个 Read View
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION WITH CONSISTENT SNAPSHOT;
SELECT COUNT(*) FROM orders;
SELECT COUNT(*) FROM order_items;  -- 即使其他会话正在并发写入两张表，两次读取仍是同一时点视图
COMMIT;

-- 3. 不推荐的时间戳轮询写法（注意时区、精度与长事务晚提交问题）
SELECT id, order_no, amount, update_time
FROM orders
WHERE update_time > '2026-12-23 10:00:00'
ORDER BY update_time, id
LIMIT 500;

-- 4. 目标端幂等写入示例（CDC 重复消费同一 binlog 位点也不会写脏）
INSERT INTO target_orders (id, order_no, amount, update_time)
VALUES (1001, 'NO20261223001', 299.00, '2026-12-23 10:00:01')
ON DUPLICATE KEY UPDATE
    order_no = VALUES(order_no),
    amount = VALUES(amount),
    update_time = VALUES(update_time);
```

## 面试高频追问与避坑点

1. **binlog 的 STATEMENT 和 ROW 格式对同步有什么影响？** STATEMENT 记录原始 SQL 文本，日志小，但遇到 `UUID()`、`NOW()`（非确定性部分依赖 timestamp）、自增并发或存储过程时，从库重放结果可能与主库不一致；ROW 格式记录具体哪行从什么值改成什么值，数据严格一致，是生产环境 CDC 和主从复制的推荐格式，缺点是批量更新海量行时 binlog 体积较大。混合模式 MIXED 会动态切换，CDC 工具一般要求显式 ROW。
2. **全量同步会把源库拖垮吗？** 有可能。大表全量顺序扫描会把大量冷数据页灌入 InnoDB Buffer Pool（不过 InnoDB 对全表扫描有 midpoint LRU 优化，把全表扫描页放在 old 子链表头部，减少热点数据被淘汰的程度），但磁盘 I/O 带宽和网络带宽仍会被大量占用。大表建议低峰期导出，或使用物理备份、存储快照（EBS Snapshot）加速初始化。
3. **增量同步遇到源表 DDL（加列、改列名、改表名）怎么办？** 这是 CDC 的头号运维坑。如果源库加了列，CDC 解析旧 binlog 行格式与目标表 schema 不一致，写入目标端可能报错或字段错位导致同步中断。架构上需要：目标表提前预留扩展字段、同步管道监听 DDL 事件（或开启 schema registry / 自动 DDL 同步策略）、加列操作安排在业务低峰并监控同步延迟告警。
4. **如何保证目标端不会因为乱序更新导致旧值覆盖新值？** 当上游 CDC 并发消费多分区或重试乱序时，可能出现旧版本 update 在新版本之后到达目标端。解决方法：单表按主键哈希路由到固定队列/线程保证同一主键有序；或者写入时携带 binlog 位点/版本号/时间戳，目标端采用乐观锁式条件更新（`UPDATE t SET ... WHERE id = ? AND version < ?`）。
5. **为什么“全量 + 增量”之后还要定期对账？** 分布式链路中仍可能遇到极端情况：位点被误清理导致 CDC 无法续传（binlog 过期被 purge）、目标端写入失败未触发重试、人为绕过 binlog 操作（如 `sql_log_bin=0` 本地修数）。定期抽样或全量计算校验和（如 `CRC32` 分桶哈希）做数据对账，配合自动触发局部重刷，是数据一致性的最后一道防线。
