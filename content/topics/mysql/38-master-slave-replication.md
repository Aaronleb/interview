---
title: "什么是 MySQL 的主从同步机制？它是如何实现的？"
order: 38
difficulty: "中等"
frequency: "高频"
summary: "详解 binlog、relay log 与 I/O、SQL 线程的主从复制流程及模式。"
---

## 核心结论

MySQL 主从同步（Replication，官方新术语称 Source-Replica，即源-副本复制）是指**将一个 MySQL 实例（主库/Source）上执行并提交的修改操作记录到二进制日志（binlog），通过网络传输给一台或多台从库（Replica），从库读取这些日志并在本地重新执行或按行变更回放，从而使从库数据与主库保持一致**的机制。主从复制默认是**异步**的：主库提交事务时只需写好本地 binlog，不需要等待任何从库确认，因此性能开销小，但主库宕机时未传出去的 binlog 可能丢失。整个复制链路涉及主库的 **binlog 写入与 dump 线程**、从库的 **I/O 线程（拉取并写 relay log）** 和 **SQL/协调线程（回放 relay log）** 三大核心角色。

## 底层原理 / 机制

### 1. 完整复制流程拆解

1. **主库记录 binlog**：主库执行事务并提交时，按 binlog 格式将变更写入二进制日志文件（`mysql-bin.000xxx`），同时生成全局唯一的事务标识 GTID（若开启 `gtid_mode=ON`，强烈推荐）。binlog 刷盘受 `sync_binlog` 控制（`=1` 表示每次提交都 fsync 到磁盘，最安全）。
2. **从库 I/O 线程拉取日志**：从库执行 `CHANGE REPLICATION SOURCE TO ...`（8.0.23+ 语法，旧版 `CHANGE MASTER TO`）指定主库地址、账号、起始 binlog 文件与位置（或 `SOURCE_AUTO_POSITION = 1` 使用 GTID 自动定位）后，从库 I/O 线程（`Replica_IO_Running`）向主库发起请求。
3. **主库 dump 线程发送**：主库为每个连入的从库创建一个 **Binlog Dump 线程**，读取本地 binlog 文件中从库请求位点之后的事件，持续推送给从库。
4. **从库写 relay log（中继日志）**：从库 I/O 线程将收到的事件顺序追加写入本地的 relay log（`relay-bin.000xxx`），并更新 `master.info` / 连接元数据表中的读取位点（`relay_log_info` 记录执行进度）。
5. **从库 SQL 线程回放**：从库 SQL 线程（`Replica_SQL_Running`）读取 relay log，重放其中的变更。非 GTID 或传统文件位点模式下，按文件位置逐个事件回放；GTID 模式下从库会检查对应 GTID 是否已在 `gtid_executed` 中执行过，避免重复执行。MySQL 5.6+ 支持基于 schema 的多线程并行回放，MySQL 5.7 引入基于逻辑时钟（`LOGICAL_CLOCK`）的并行复制，8.0 支持 `WRITESET` 基于行冲突检测的并行回放（`binlog_transaction_dependency_tracking`），大幅缓解单线程回放瓶颈。
6. **清理与循环**：从库追上进度后，I/O 线程阻塞等待主库推送新事件；已回放完的 relay log 由从库自动清理（`relay_log_purge`）。

### 2. binlog 三种格式

- **Statement（SBR）**：记录原始 SQL 语句。日志量小，但遇到 `UUID()`、`NOW()`、`RAND()`、非确定性存储过程或缺乏精确顺序的 UPDATE LIMIT 时，主从结果可能不一致。
- **Row（RBR，默认推荐，5.7/8.0 默认）**：记录每一行数据变更前后的具体值（受 `binlog_row_image` 影响，`FULL` 记录整行前像后像，`MINIMAL` 只记必要列）。准确性最高、从库回放效率稳定，但日志体积大。大更新如 `UPDATE t SET c=1`（更新 1000 万行）在 Statement 下只有一条 SQL，在 Row 下会展开为 1000 万条行事件。
- **Mixed**：默认用 Statement，遇到不安全语句自动切换 Row。

### 3. 三种同步模式与复制拓扑

- **异步复制（Async）**：主库不等从库确认即返回客户端提交成功。性能最高，存在主宕丢数据风险。
- **半同步复制（Semi-sync，插件提供）**：主库事务提交时（`AFTER_SYNC` 默认在刷 binlog 后等待 ACK，`AFTER_COMMIT` 在引擎提交后等待 ACK）阻塞等待至少 `rpl_semi_sync_master_wait_for_slave_count`（默认 1）个从库把日志写入 relay log 并落盘后返回 ACK；若超过 `rpl_semi_sync_master_timeout`（默认 10 秒）无 ACK，则**自动降级为异步复制**（后续若有 ACK 可自动恢复半同步）。
- **强同步/组复制（如 MGR）**：事务需在组内多数派节点达成认证共识后才提交，提供更强的一致性，属于另一套共识协议机制。
- **复制拓扑**：一主一从、一主多从（级联时需开从库 `log_slave_updates`/`log_replica_updates` 使从库回放写 binlog）、双主互备（本质是双向复制，业务同一时刻只写一端防循环写入，靠 GTID 去重防重复）。

## 关键对比或 SQL 示例

| 维度 | Statement 格式 | Row 格式 |
| --- | --- | --- |
| 记录内容 | 执行的 SQL 语句文本 | 每行变更前后的具体值 |
| 日志体积 | 小（一条批量 UPDATE 仅一行 SQL） | 大（批量更新产生大量行事件） |
| 一致性风险 | 非确定性函数、无主键表 UPDATE 易不一致 | 数据级严格一致，最安全 |
| 从库回放开销 | SQL 重算成本，可能锁更多行 | 按主键直接定位行修改，精准高效 |
| 适用场景 | 极低频特殊场景，生产基本不推荐单独使用 | 生产标准配置（RBR） |

```sql
-- 主库核心参数检查
SHOW VARIABLES LIKE 'server_id';
SHOW VARIABLES LIKE 'log_bin';
SHOW VARIABLES LIKE 'binlog_format';          -- 建议 ROW
SHOW VARIABLES LIKE 'sync_binlog';            -- 建议 1
SHOW VARIABLES LIKE 'gtid_mode';

-- 从库建立基于 GTID 自动位点的主从同步（MySQL 8.0.23+ 语法）
CHANGE REPLICATION SOURCE TO
    SOURCE_HOST = '192.168.1.10',
    SOURCE_PORT = 3306,
    SOURCE_USER = 'repl',
    SOURCE_PASSWORD = '******',
    SOURCE_AUTO_POSITION = 1,
    GET_SOURCE_PUBLIC_KEY = 1;   -- caching_sha2_password 认证非 SSL 时需要的参数

START REPLICA;
-- 旧版本语法：CHANGE MASTER TO MASTER_HOST=..., MASTER_AUTO_POSITION=1; START SLAVE;

-- 查看主库当前 binlog 位点与正在连接的 dump 线程
SHOW MASTER STATUS;
SHOW PROCESSLIST;

-- 查看从库复制状态关键字段
SHOW REPLICA STATUS\G
-- Replica_IO_Running: Yes
-- Replica_SQL_Running: Yes
-- Seconds_Behind_Source: 0
-- Last_Error / Last_SQL_Error: 出错时排查的第一现场

-- 并行复制参数查看（基于 writeset 提升回放并发度）
SHOW VARIABLES LIKE 'replica_parallel_workers';
SHOW VARIABLES LIKE 'binlog_transaction_dependency_tracking';
```

## 面试高频追问与避坑点

1. **主库 binlog 写成功，从库就一定有这份数据吗？** 不一定。异步复制下主库 binlog 落盘返回成功后，网络中断或主库瞬间宕机，dump 线程还没来得及把这段日志发给任何从库，数据就会丢。开启半同步（`AFTER_SYNC`）可保证至少一个从库收到 relay log 并落盘。
2. **从库 relay log 和主库 binlog 有什么区别？** binlog 是主库对自己所有事务变更的持久化日志（用于复制和基于时间点恢复 PITR）；relay log 是从库缓存“从主库拉过来、还没来得及回放”的中转队列日志。relay log 只在复制链路里存在，从库回放完会自动清理；binlog 则按保留策略长期保留。
3. **为什么从库回放遇到主键冲突或找不到行会报错中断 SQL 线程？** 常见原因是**对从库执行了写操作**破坏了主从数据一致性（例如从库插入了一条主库没有的 id，随后主库也自增到同一个 id 同步过来就冲突），或者主库删除的某行在从库因之前延迟/误操作已经不存在。这也是强制要求从库开启 `super_read_only` 的根本原因。切忌线上盲目 `SET GLOBAL sql_slave_skip_counter=1` 跳过错事务，跳过后主从数据依旧不一致，会埋下更大隐患。
4. **GTID 相比传统文件+位点（file:pos）有什么好处？** GTID 用全局唯一 ID 标记事务（`UUID:transaction_id`），从库切换主库（Failover）时不再需要手动计算旧主文件位点对应新主的哪个偏移，直接基于 `Executed_Gtid_Set` 自动协商 `SOURCE_AUTO_POSITION=1`，极大简化了高可用切换。
5. **没有主键的表做主从复制有什么后果？** Row 格式下若 `binlog_row_image=FULL` 且表无索引可用，从库回放删除/更新时可能因定位不到唯一行而全表扫描（尤其 `replica_rows_search_algorithms` 未优化时），导致从库回放性能骤降、延迟飙升。因此生产表必须设计主键。