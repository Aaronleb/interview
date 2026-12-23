---
title: "如何实现数据库的不停服迁移？"
order: 68
difficulty: "中等"
frequency: "高频"
summary: "系统讲解全量+增量同步、双写切换、CDC 订阅与灰度回滚的不停服迁移全流程。"
---

## 核心结论

数据库不停服迁移的核心目标是**在源库持续对外提供读写服务的前提下，把存量数据和持续产生的增量数据完整同步到目标库，通过极短时间（秒级甚至毫秒级）的写流量切换完成割接，并保留一键回切能力**。业界最标准、最通用的方案是 **“全量迁移 + 基于 binlog（CDC）的增量同步 + 数据一致性校验 + 灰度切流/短暂停写秒级切换”**。如果追求完全无感、连秒级写阻塞都不允许，则采用**应用层双写 + 异步对账补偿**方案。迁移步骤必须严格保证：**先追平增量、再校验数据、再切读流量、最后切写流量（或短暂停写防止脑裂双写）**，任何时刻都不能让新旧两套库在无控制的情况下同时接受写入（防止数据分叉不可挽回）。

## 底层原理 / 机制

### 1. 迁移类型与主要挑战

先明确迁移场景，方案略有差异：

- **同构迁移**：MySQL → MySQL（例如自建机房迁上云 RDS、旧实例升级 MySQL 8.0、单机迁高可用集群）。可用工具最丰富，原生主从复制兼容性最好。
- **异构迁移**：Oracle → MySQL、MySQL → TiDB / PostgreSQL。涉及表结构转换（数据类型映射如 NUMBER → DECIMAL/BIGINT、字符集统一 utf8mb4）、SQL 语法改造、序列/自增主键转换，必须借助 DMS、DTS、NineData、Tapdata 等专业迁移平台。
- **分库分表扩容/缩容迁移**：从单库迁到多个分片库（Sharding），涉及按分片键路由数据、处理跨分片查询和全局唯一 ID（雪花算法等替代自增 ID）。

核心难点只有一个：**全量导出导入需要时间（几小时到几天），而源库在这段时间里一直在写入新数据，如何保证目标库最终追上源库的每一秒变化？** 答案就是增量同步。

### 2. 方案一：全量备份 + 基于 binlog 的增量同步（最经典）

以源 MySQL 迁移到新 MySQL 为例，利用 MySQL 原生的主从复制机制：

1. **迁移前准备**：
   - 确认源库开启 binlog（`log_bin=ON`）、格式为 `ROW`（`binlog_format=ROW`），保证 `binlog_row_image=FULL`（记录完整前镜像后镜像，方便准确解析）。
   - 适当调大 binlog 保留时间（如 `binlog_expire_logs_seconds` 设为 3~7 天），防止全量迁移耗时过长导致需要的 binlog 被清理掉。
   - 目标库参数、字符集、排序规则（注意 5.7 `utf8mb4_general_ci` 与 8.0 默认 `utf8mb4_0900_ai_ci` 差异可能导致唯一索引冲突或排序结果不同）、`sql_mode`、`lower_case_table_names` 等提前对齐。
2. **获取一致性全量快照点**：
   - 使用物理备份工具 **Percona XtraBackup**（对 InnoDB 几乎不锁表，只有备份收尾阶段短暂锁实例获取 binlog 位点）或逻辑工具 **mysqldump**（加 `--single-transaction --master-data=2` 或 MySQL 8.0 的 `--source-data=2`，`--single-transaction` 利用 InnoDB MVCC 开启一致性快照事务，避免锁表；`--source-data` 在文件注释里记录快照对应的 **binlog 文件名和 position 位点**，或 GTID 集合）。
   - 记录关键位点 `(binlog_file, pos)` 或 `GTID_EXECUTED`。这个位点是全量数据的“时间锚点”。
3. **恢复全量数据到目标库**：将备份恢复到新实例，目标库恢复期间禁止外部业务写入（新实例此时不对外服务，或提前建好库只读）。
4. **启动增量同步追平数据**：
   - 在新实例上配置 `CHANGE MASTER TO MASTER_HOST=源库, MASTER_LOG_FILE='...', MASTER_LOG_POS=...`（或 `MASTER_AUTO_POSITION=1` 基于 GTID）开启主从复制，从新实例指向源库拉取快照点之后的 binlog 并重放；或使用阿里云 DTS、Canal、Debezium 等 CDC 工具订阅源库 binlog 从该位点开始消费写入目标库。
   - 等待 `Seconds_Behind_Master`（或复制延迟指标）降到 0 并持续稳定几秒，说明目标库已基本追平源库。
5. **割接切换（最关键一步）**：
   - **短暂停写防脑裂**（最稳妥的标准动作）：在切换窗口（通常几十秒内完成）通过配置中心开关、网关限流写请求、或对源库设置只读（`SET GLOBAL read_only=ON; SET GLOBAL super_read_only=ON;` 注意源库有 `SUPER` 权限的复制账号或内部系统账号可能绕过 `read_only`，所以**同时把应用写连接池停掉或数据源指向只读代理**才最保险）让业务写请求短暂挂起（读请求继续正常访问源库，所以叫“不停服”，只是写请求抖动几十秒）。
   - 确认所有已提交到源库的写事务都已通过 binlog 同步到目标库（检查复制位点无延迟、`SHOW SLAVE STATUS` 中 SQL thread 已执行完 Relay Log）。
   - 在目标库执行 `STOP SLAVE` / 关闭增量同步任务、解除只读（`SET GLOBAL read_only=OFF; SET GLOBAL super_read_only=OFF;`），将目标库升为主库。
   - 修改配置中心 / DNS / 数据库代理（如 ProxySQL）路由，把应用的读写连接全部指向目标库。应用重连后恢复写流量，切换完成。
6. **保留回滚通道**：
   - 切换后保留旧源库运行一段时间（例如 24~48 小时），并**配置反向复制（目标库 → 旧源库）**把新库产生的 binlog 实时回写到旧库！这样一旦新库上线发现重大故障，可以把应用切回旧源库而不丢失切换后新写入的数据。注意反向同步前必须确保新库写入的数据与旧库现有数据无冲突，且对涉及非幂等操作要格外小心。
   - 反向同步稳定后观察期满，再彻底下线旧库。

### 3. 方案二：应用层双写（Double Write）实现真正零中断切换

如果业务要求连几十秒的写阻塞都不能接受（如 7×24 小时交易核心系统），可以采用应用层双写方案：

1. **历史数据迁移 + 增量双写开启**：先部署新版本应用（包含双写逻辑），所有写请求**先写旧库（主库），同事务/同接口内再写新库（从库）**。同时后台任务按自增 ID 或时间戳分批扫描旧库历史数据，批量导入（或 upsert 覆盖）到新库。
2. **冲突处理原则**：由于历史迁移和双写并发进行，可能旧数据覆盖新数据。因此新库写入必须使用幂等写（如按唯一键覆盖或比较版本号 `update_time` / `version` 字段，确保高版本不被低版本覆盖）。历史数据搬运时也以“不覆盖比自身更新时间更晚的新记录”为准。
3. **数据对账与补偿**：编写对账脚本比对两库数据（行数、主键哈希抽样、全字段 CRC32 分块校验），发现不一致触发修复队列，直到差异率趋近于 0。
4. **灰度读切换**：先切 1% 流量读新库，对比新旧库返回结果（影子比对/Diff 测试），逐步放大到 100%。
5. **切写**：确认读全部切新库无误后，将写请求切到新库（此时可继续双写旧库作为反向备份），观察稳定后关闭双写，下线旧库。

双写方案的代价是**应用代码侵入大、双写期间性能开销翻倍、分布式事务一致性难保证（写 A 成功写 B 失败需要补偿队列重试）**，通常由自研中间件或专门迁移框架托管双写逻辑。

### 4. 数据一致性校验手段

数据没校验通过绝不可切流，常见校验维度：

- **表级/库级行数比对**：`COUNT(*)` 在超大表上很慢且 InnoDB 是事务性不准确的，可用 `information_schema.TABLES` 估算初筛，精确比对用分块范围（按主键范围分批 COUNT）避免全表扫描锁压力。
- **块级哈希校验（pt-table-checksum）**：Percona Toolkit 的 `pt-table-checksum` 在主库按 chunk 分块计算校验和并通过复制同步到从库校验，是行业标准工具（注意它基于主从复制校验从库，对于 DTS 异构同步目标库可写自定义分块 MD5 脚本）。
- **抽样与关键业务对账**：对订单金额汇总 `SUM(amount)`、余额总账核对，确保资金类数据分文不差。
- **性能压测**：新库实例规格、磁盘 IOPS、慢查询 SQL 在新库执行计划（特别是 5.7 升 8.0 优化器差异）是否退化。

## 关键对比或 SQL 示例

| 对比维度 | 全量备份 + binlog 增量同步（主从复制割接） | 应用层双写迁移 |
| --- | --- | --- |
| 业务中断时长 | 写请求秒级~几十秒短暂阻塞，读不中断 | 理论上完全 0 中断 |
| 应用代码侵入 | 无（只改连接配置/路由） | 高（需开发双写、补偿、对账逻辑） |
| 数据一致性保障 | 原生 binlog/GTID 保证，强可靠 | 依赖应用补偿与幂等设计，易出边界 bug |
| 回滚难度 | 配置反向同步后可一键切回 | 双写阶段随时切回，较灵活 |
| 适用场景 | 绝大多数 MySQL 实例迁移、上云、跨机房搬迁 | 超高并发不能容忍秒级写抖动的核心系统 |

```sql
-- 1. 迁移前检查源库 binlog 配置（必须是 ROW）
SHOW VARIABLES LIKE 'log_bin';
SHOW VARIABLES LIKE 'binlog_format';
SHOW VARIABLES LIKE 'binlog_row_image';
SHOW MASTER STATUS; -- MySQL 8.0.22+ 推荐 SHOW BINARY LOG STATUS;

-- 2. 查看 GTID 执行集合（若使用 GTID 复制，割接校验神器）
SELECT @@global.gtid_executed;

-- 3. 割接瞬间：源库临时设置只读（防止非 SUPER 权限写连接继续写入）
SET GLOBAL read_only = ON;
SET GLOBAL super_read_only = ON;

-- 4. 在目标库检查复制延迟是否追平（关键指标为 0 且 Relay Log 已执行完）
SHOW SLAVE STATUS\G
-- 重点看：
-- Master_Log_File / Read_Master_Log_Pos 与源库当前位点对比
-- Exec_Master_Log_Pos / Relay_Log_Pos
-- Seconds_Behind_Master: 0
-- Last_SQL_Errno / Last_IO_Errno: 0（必须无报错）

-- 5. 目标库停止复制并提升为新主库
STOP SLAVE;
RESET SLAVE ALL; -- 清除源库主从配置信息，防止误重启后从旧源库同步
SET GLOBAL read_only = OFF;
SET GLOBAL super_read_only = OFF;

-- 6. 源库恢复写权限（回滚场景下切回源库时使用）
SET GLOBAL super_read_only = OFF;
SET GLOBAL read_only = OFF;
```

## 面试高频追问与避坑点

1. **为什么只 `SET GLOBAL read_only = ON` 还不够安全？** MySQL 中拥有 `SUPER`（5.7）或 `CONNECTION_ADMIN`（8.0）权限的用户**不受 `read_only` 限制仍能写入**（`super_read_only` 才连 `CONNECTION_ADMIN` 也限制，但仍要防应用连接池里残留事务已开启未提交的情况——设置只读前已开启的事务提交行为在部分版本仍可能写入！）。最稳妥的做法是**应用层先停写（开关或摘流量）+ 数据库只读双保险**，并确认 `performance_schema` 或 `information_schema.innodb_trx` 中没有未提交写事务。
2. **mysqldump 用 `--single-transaction` 加 `--master-data` 会不会长时间锁表？** `--single-transaction` 在事务开始前会执行 `FLUSH TABLES WITH READ LOCK`（FTWRL，全局读锁）来确保拿到一致的 binlog 位点和一致性快照，FTWRL 本身只持续毫秒级（只要拿到位点和 binlog 名就释放读锁，后续靠 MVCC 快照导出）。但如果导出时库里有**长事务未提交**或**正在执行 DDL**，mysqldump 开启快照事务（`START TRANSACTION WITH CONSISTENT SNAPSHOT`）会被 MDL 锁阻塞，进而后面所有业务 SQL 都堵在 MDL 队列里导致数据库假死！所以执行迁移前必须先杀掉/等待长事务结束，这是 DBA 真实踩坑血泪经验。
3. **MySQL 5.7 迁到 8.0 有哪些隐蔽的坑？**
   - 字符集排序规则默认从 `utf8mb4_general_ci` 变为 `utf8mb4_0900_ai_ci`（区分度不同，原有用例排序可能变，唯一约束若原 collation 下能共存的组合在新规则下冲突会报错）；
   - 默认认证插件从 `mysql_native_password` 变为 `caching_sha2_password`（老版本 JDBC 驱动不支持会连不上）；
   - `sql_mode` 默认值包含 `ONLY_FULL_GROUP_BY`，老系统写了非标准 GROUP BY 查询迁移后报错；
   - 保留关键字增加（如 `rank`、`groups` 等），表名/字段名冲突需加反引号。
4. **迁移后自增主键 `AUTO_INCREMENT` 会不会重复？** 恢复全量数据时建表语句里带 `AUTO_INCREMENT=最大值`，导入数据后 InnoDB 会自动把自增值更新为表中最大 ID + 1（若源库在迁移后又插入新数据同步到目标库，同步 INSERT 本身会推进目标库的自增计数器）。但要特别警惕**双写方案**下两库自增 ID 各自增长导致主键冲突——所以分库分表迁移必须提前换成全局唯一 ID 生成策略。
5. **不停服迁移期间能做表结构变更（DDL）吗？** 尽量**冻结 DDL**（代码发布冻结窗口）。因为 DDL（如加列、改列类型）在源库执行后，DDL 语句或新表结构对应的行事件也会通过 binlog 同步到目标库。如果迁移平台是全量快照导入完成后在目标库重放 DDL，某些不支持的在线 DDL 语法可能导致目标库同步 SQL 线程报错中断（如 `ALTER` 语句大小写/保留字差异、GTID 事务冲突），导致增量追平失败。简单加列在线 DDL 一般可复制，但核心原则是迁移窗口内非必要不变更表结构。
