---
title: "什么是 CDC（Change Data Capture）？常见的 CDC 工具有哪些？"
order: 81
difficulty: "简单"
frequency: "中频"
summary: "介绍 CDC 变更捕获原理、Binlog 解析流程及 Canal 与 Debezium 工具对比。"
---

## 核心结论

**CDC（Change Data Capture，变更数据捕获）**是一种**实时或准实时地捕获数据库中发生的数据变更（INSERT、UPDATE、DELETE）**，并将这些变更流式传输到下游系统（如消息队列 Kafka、数仓 Hive/ClickHouse、搜索引擎 Elasticsearch、缓存 Redis 或另一个数据库）的技术。

在 MySQL 中，业界最主流、最优雅的 CDC 方案是**基于 Binlog 的日志解析法（Log-based CDC）**：伪装成一个 MySQL 从库（Replica/Slave），向主库发送 dump 请求拉取二进制日志（binlog），解析出具体的行变更事件并投递给下游。这种方式**对业务代码零侵入、能捕获 DELETE、性能开销小、不丢变更**。

常见 CDC 工具主要包括：**Canal（阿里开源）、Debezium（Red Hat 开源）、Maxwell（轻量级 MySQL 专用）、Flink CDC（Apache Flink 生态流批一体实时同步框架）**，以及云服务厂商提供的 DMS/DTS 数据同步服务和商业产品（如 GoldenGate）。注意 **DataX、Sqoop 属于离线批量同步工具**，不属于严格意义上的实时增量 CDC。

## 底层原理 / 机制

### 1. 基于 Binlog 的 CDC 工作流程

以 MySQL 的 binlog CDC 为例，整体链路为：

1. **前置条件**：MySQL 必须开启 binlog（`log_bin` 开启），`binlog_format` 设为 **`ROW`**（推荐，记录行级变更的真实数据内容；`STATEMENT` 格式只记录 SQL 原文，下游没法直接知道变更了哪些行且存在不确定性函数问题；`MIXED` 模式偶尔切换 STATEMENT 也不利于稳定解析行镜像）。建议设置 `binlog_row_image = FULL`（默认），这样 `UPDATE` 事件里既包含**变更前完整行镜像（Before Image）**也包含**变更后完整行镜像（After Image）**，DELETE 包含被删行的完整内容。
2. **建立连接与位点记录**：CDC 客户端通过 MySQL 复制协议连接到 MySQL 实例，设置唯一的服务器 ID（`server_id`，不能与现有主从冲突），指定起始位点（binlog 文件名 + position 或 **GTID**），发送 `COM_BINLOG_DUMP` 请求。
3. **全量初始化 + 增量接续（Snapshot + Streaming）**：绝大多数生产级 CDC 同步一个新表时，需要先做一次**历史存量数据全量快照（Full Snapshot）**，同时记录快照时刻对应的 binlog 位点（或开启事务快照 + 记录位点），快照完成后从该位点无缝切换到**增量 binlog 流**拉取后续变更。现代框架（如 Debezium 的增量快照、Flink CDC 2.x+ 的增量快照算法）可以在不加全局读锁的前提下并发切分块（Chunk）做快照并与增量 binlog 对齐。
4. **事件解析与投递**：客户端把接收到的二进制 binlog event 解析成结构化消息（库名、表名、操作类型 INSERT/UPDATE/DELETE、变更前后数据），投递到 Kafka 或直接 Sink 到下游，并定期持久化消费位点（checkpoint / offset），保证崩溃恢复后从上次位点继续消费（配合幂等写入可实现**至少一次投递**，端到端接近 Exactly-Once 语义）。

### 2. 其他捕获方式及为什么日志法最优

- **基于查询轮询（Query-based / Timestamp Polling）**：定时执行 `SELECT * FROM t WHERE update_time > last_max_time`。缺点：扫表给业务库带来查询压力；**抓不到物理 DELETE**（记录都没了怎么查出来？）；`update_time` 粒度（秒/毫秒）与事务提交时间错位容易丢数据；依赖业务代码老实维护更新时间字段。只能用于要求不高的轻量定时拉取。
- **触发器（Trigger-based）**：在表上挂 `AFTER INSERT/UPDATE/DELETE` 触发器把变更写入一张影子变更表，再由程序轮询读取。缺点：触发器加重事务执行开销、增加主库锁竞争和死锁概率，且在 MySQL 主从复制中触发器行为与 `log_bin_trust_function_creators` 等配置耦合，高并发核心大表一般不用。
- **基于日志解析（Log-based）**：直接读取 InnoDB 提交后写出的 binlog，属于数据库既有链路，**增量对主库 CPU/IO 额外负担极小**，INSERT/UPDATE/DELETE 全捕获，包含精确的事务顺序和提交顺序。缺点是运维门槛稍高（需理解 binlog 位点、GTID、binlog 过期清理与主从切换）。

### 3. 主流 CDC 工具横向对比

- **Canal**：阿里开源，专为 **MySQL** 设计（也支持少量 PostgreSQL 扩展），模拟 MySQL slave 协议解析 binlog，服务端（`canal-server`）+ 客户端（`canal-client`）或直连 Kafka/RocketMQ 模式。优势：中文资料丰富、阿里系国内大厂应用极广、部署简单、与 MQ 集成成熟；局限：主要聚焦 MySQL，表结构变更（DDL）与 schema 注册表联动需要下游额外处理（如 Canal 的 `schema` 消息或下游查 information_schema）。
- **Debezium**：Red Hat 出品，构建于 **Apache Kafka Connect** 之上，支持 MySQL、PostgreSQL、Oracle、SQL Server、MongoDB、Db2 等众多数据库。优势：功能最全面，原生处理 Schema History（把 DDL 历史保存在单独 topic 中，列增减也能准确映射到 Avro/JSON 字段）、支持增量快照、Signal 信号表触发重快照、事务元数据（事务边界、LSN 顺序）丰富；局限：依赖 Kafka Connect 生态（最新版本也推出了不依赖 Kafka 的 Debezium Server），部署组件相对重，JVM 参数调优有一定门槛。
- **Maxwell**：轻量级开源项目，专注解析 MySQL binlog 转成简洁的 **JSON 格式**发送到 Kafka、Kinesis、RabbitMQ 或文件。特点：非常轻量、开箱即用、JSON 格式直观（含 `old` 变更字段和完整行数据），适合中小型团队快速搭建 MySQL → Kafka → 数仓/ES 链路；局限：只支持 MySQL，社区与企业级复杂场景支持不如 Debezium/Canal 生态庞大。
- **Flink CDC**：基于 Apache Flink 的实时数据集成组件（`flink-cdc-connectors`，2.x 起支持 Flink SQL 极简声明式建表同步）。最大特色是**流批一体（先全量快照后无缝切增量，全程一个 Flink 作业内完成）**、支持**整库同步、分库分表合并同步、Schema 自动同步演进**（3.0 引入强大的 Pipeline API 与 YAML 配置，可直接 MySQL → StarRocks/Doris/Paimon 等而不强制依赖 Kafka）。适合需要在同步过程中做实时清洗、宽表打宽（Join）或写入数据湖的场景。

## 关键对比或 SQL 示例

| 工具 | 背后支持厂商/社区 | 支持数据源 | 输出/下游方式 | 核心亮点 | 典型局限 |
| --- | --- | --- | --- | --- | --- |
| **Canal** | 阿里巴巴 | 主要是 MySQL | TCP Client / Kafka / RocketMQ | 国内生态成熟、模拟 slave 稳定、轻量独立部署 | 专注 MySQL，复杂 Schema 演进需下游适配 |
| **Debezium** | Red Hat / CNCF 生态 | MySQL、PG、Oracle、MongoDB 等 | Kafka Connect、Pulsar、Server 模式直连 | 支持库种最多、Schema Registry/历史跟踪完善 | 架构相对重，通常需要 Kafka 集群 |
| **Maxwell** | Zendesk 开源 | MySQL | Kafka、Kinesis、RabbitMQ | 极轻量、JSON 格式简洁直观 | 仅支持 MySQL，高级企业特性较少 |
| **Flink CDC** | Apache Flink 社区 | MySQL、PG、Oracle 及多种源/目标 | Flink 原生 Sink（Doris/StarRocks/Paimon 等） | 流批一体、整库/分库分表同步、YAML Pipeline、实时计算打宽 | 需运行 Flink 集群资源，依赖 Flink 运维能力 |
| **DataX / Sqoop** | 阿里 / Apache | 多种异构数据源 | 批量写入目标库/数仓 | 离线全量/定时 T+1 批同步稳定 | **非实时 CDC**，一般不能捕获实时 DELETE |

```sql
-- MySQL 服务端开启 Binlog CDC 的基础配置检查（配置在 my.cnf 后重启生效）
-- my.cnf 示例：
-- [mysqld]
-- server_id = 1001
-- log_bin = mysql-bin
-- binlog_format = ROW
-- binlog_row_image = FULL
-- binlog_expire_logs_seconds = 604800   -- 保留 7 天，防止 CDC 宕机超期导致位点失效

-- 在 SQL 会话中检查上述参数
SHOW VARIABLES LIKE 'log_bin';
SHOW VARIABLES LIKE 'binlog_format';
SHOW VARIABLES LIKE 'binlog_row_image';
SHOW VARIABLES LIKE 'gtid_mode';

-- 创建专门用于 CDC 的复制账号并授权（最小权限原则）
CREATE USER 'cdc_user'@'%' IDENTIFIED BY 'StrongPassword_123';
GRANT REPLICATION SLAVE, REPLICATION CLIENT, SELECT ON *.* TO 'cdc_user'@'%';
FLUSH PRIVILEGES;

-- 查看当前 binlog 文件与位点（用于全量快照对齐或位点排障）
SHOW MASTER STATUS;   -- MySQL 5.7 及更早；8.0.22+ 也可用 SHOW BINARY LOG STATUS
SHOW BINARY LOGS;
```

## 面试高频追问与避坑点

1. **CDC 同步为什么推荐 binlog 开 ROW 模式？MIXED 不行吗？** ROW 模式在 binlog 中记录的是**具体每一行变更前后的列值**，与 SQL 怎么写、有没有触发器、有没有 UUID()/NOW() 等不确定性函数无关，下游能精确还原数据状态。STATEMENT/MIXED 记录 SQL 逻辑在跨引擎或环境差异下可能产生不同执行结果，且 CDC 工具解析 SQL 还原行数据的成本极高。
2. **CDC 全量快照期间数据还在变，怎么保证全量和增量不丢不重？** 这是 CDC 架构最核心的问题。经典做法是：开启事务开启 **REPEATABLE READ** 快照读（或短时间的全局读锁 `FLUSH TABLES WITH READ LOCK` 拿一致性位点），在同一事务/一致性视图下读取快照数据并获取当前 binlog 位点 `(file, pos)`；快照写完下游后，从该位点开始消费 binlog 增量。**因为增量回放允许重复消费已包含在快照里的变更，所以下游写入必须具备幂等性（按主键 Upsert/Replace）**，就能做到最终精确一致（不重不丢）。
3. **MySQL 主从切换（Failover）时 CDC 会丢数据或断流吗？** 如果 CDC 固定连一个 IP，主库宕机切到新主库后，旧主库 binlog 文件位点在新主库上不一定对得上。解法是**优先使用 GTID 作为位点追踪依据**（GTID 全局唯一、跨实例连续，主流工具如 Debezium 均支持 GTID 故障恢复重连），并且 CDC 应连接高可用 VIP/代理或配置主从拓扑自动发现，避免连到只读从库又被意外延迟影响。
4. **binlog 文件被自动清理了（ purge ），CDC 又刚好挂了很久，会发生什么？** CDC 重启后请求的旧 binlog 文件不存在，MySQL 会报错 `Could not find first log file name in binary log index file`（错误码 1236），CDC 无法接着断点续传！此时必须走**重新做全量初始化快照（或拉最近一次全量备份+binlog 补齐）**流程。因此要根据业务容忍的故障恢复时间合理设置 `binlog_expire_logs_seconds` 并监控 CDC 消费延迟（`Seconds_Behind_Master` 或自定义 LSN 差值）。
5. **CDC 能直接解决缓存一致性问题吗（Cache Aside 的删除缓存失败场景）？** 能，这是大厂经典进阶方案：先更新数据库，业务代码里删 Redis 失败或遇到并发读写脏数据回填时，通过 **Canal/Debezium 订阅 binlog** 异步发送延迟删缓存消息（MQ 重试），实现基于数据库真实变更日志的缓存最终一致性。不过基础模式依然是先更 DB 再删缓存，binlog 删缓存作为兜底增强，且需处理消息乱序（如加版本号时间戳比较）。
