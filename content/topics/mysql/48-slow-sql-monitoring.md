---
title: "如何在 MySQL 中监控和优化慢 SQL？"
order: 48
difficulty: "中等"
frequency: "高频"
summary: "系统讲解慢查询日志、Performance Schema 监控体系与从执行计划到锁分析的优化闭环。"
---

## 核心结论

慢 SQL 治理是一套“**发现采集 → 聚合归因 → 定位根因 → 优化验证**”的闭环，而不是只看慢查询日志文件。核心抓手有四个：第一，开启 `slow_query_log` 并合理设置 `long_query_time`（如 0.2s~1s），借助 `mysqldumpslow` 或 Percona Toolkit 的 **pt-query-digest** 对慢日志做指纹归一化聚合，按总耗时（执行次数 × 平均耗时）排序找出“性价比最高”的 SQL，而不是只盯单条最慢的；第二，善用 **Performance Schema**（`events_statements_summary_by_digest`）和 **sys 库**（如 `sys.statement_analysis`）做在线实时统计，弥补慢日志按次记录、难以快速看全局 TOP 的短板；第三，用 `EXPLAIN` 和 `EXPLAIN ANALYZE` 看访问类型、索引选择、回表与真实执行行数，判断是索引缺失/失效、SQL 写法问题、统计信息失真还是深分页；第四，**区分“执行慢”和“等锁慢”**——慢日志里的 `Lock_time` 过高往往指向行锁/元数据锁冲突或长事务阻塞，加索引根本解决不了。

## 底层原理 / 机制

### 1. 慢查询日志的关键参数与陷阱

- `slow_query_log`：总开关（ON/OFF），可动态 `SET GLOBAL` 修改。
- `long_query_time`：判定阈值（单位秒，支持微秒小数如 `0.5`，默认 10 秒，粒度最小 1 微秒）。**`SET GLOBAL long_query_time = 1` 只对之后新建的连接生效**，当前已存在连接（如连接池长连接）仍沿用会话级旧值，必须重连或同时设置会话变量，这是线上最常见的“改了参数没生效”坑。
- `log_queries_not_using_indexes`：记录所有未走索引的查询。**生产高并发下慎开**——小表全表扫描或极短的扫描也会海量写入日志，瞬间撑爆磁盘；若开启建议配合 `min_examined_row_limit`（只记录检查行数超过该值的 SQL）过滤小扫描。
- `log_output`：可设为 `FILE`（写文件，默认推荐，开销小）、`TABLE`（写 `mysql.slow_log` 表，方便 SQL 查询但增加表写入开销与锁竞争）或 `FILE,TABLE`。
- 慢查询日志记录的是**执行完成后的耗时**：`Query_time` 包含执行总耗时，`Lock_time` 是其中锁等待时间（注意它主要反映 Server 层表锁/部分早期锁阶段，InnoDB 行锁等待通常包含在 Query_time 内但不一定完整体现在 Lock_time，所以行锁排查要结合 InnoDB 锁视图和 `performance_schema`）。慢日志默认**不记录存储过程语句**，也不包含 `admin` 类语句（可用 `log_slow_admin_statements` 控制）。

### 2. 在线监控：不翻日志也能实时抓慢 SQL

- **Performance Schema 摘要表**：`performance_schema.events_statements_summary_by_digest` 按 SQL 摘要指纹（`DIGEST` / `DIGEST_TEXT`）累计执行次数、总延迟（`SUM_TIMER_WAIT`）、平均延迟、最大延迟、检查行数（`SUM_ROWS_EXAMINED`）和发送行数（`SUM_ROWS_SENT`）。用 `SUM_ROWS_EXAMINED / SUM_ROWS_SENT`（扫描/返回比）排序，能精准揪出“每次扫描几百万行只返回几行”的低效 SQL。注意该统计表是内存环形聚合，重启即清空，且受 `performance_schema` 启用及 consumers 配置影响。
- **sys Schema 视图**：封装好的易读视图，如 `sys.statement_analysis`（按平均耗时排序的语句统计）、`sys.session` / `sys.processlist`（查看当前会话、锁等待与正在执行的 SQL）、`sys.innodb_lock_waits`（行锁等待链路）。
- **`SHOW FULL PROCESSLIST`** / `information_schema.PROCESSLIST`：快速看当前正在执行的慢语句（`Time` 列、`State` 列如 `Waiting for table metadata lock`）。注意 `Time` 是进入当前状态/命令的秒数，结合 `info` 判断。
- **实时锁与阻塞排查**：MySQL 8.0 查 `performance_schema.data_locks` 和 `performance_schema.data_lock_waits`（5.7 对应 `information_schema.INNODB_LOCKS` 和 `INNODB_LOCK_WAITS`），以及 `sys.innodb_lock_waits` 找出“阻塞源头事务”（blocking_pid）。
- **外部监控与 APM**：Prometheus + mysqld_exporter（`rate(mysql_global_status_slow_queries[1m])` 看慢查询速率突增）配合 SkyWalking / Arthas / Druid 监控连接池层面慢 SQL，实现业务链路（TraceID）与数据库 SQL 的关联。

### 3. 根因定位：执行计划与优化器验证

- `EXPLAIN`：关注 `type`（`const`/`eq_ref`/`ref`/`range` 优于 `index`/`ALL`，`ALL` 全表扫描重点警惕）、`key`（实际使用索引，为 NULL 即没走索引）、`rows`（估算扫描行数）、`Extra`（警惕 `Using filesort`、`Using temporary`；`Using index` 代表覆盖索引，`Using index condition` 代表索引条件下推 ICP）。
- `EXPLAIN ANALYZE`（MySQL 8.0.18+）：**真实执行 SQL** 并输出实际耗时（`actual time=启动时间..总时间`）、实际循环次数（`loops`）和实际行数（`rows`），能直接暴露“优化器估算 100 行实际返回 100 万行”的统计信息失真问题（`rows=1` 实际 `loops=100000`）。**注意：对 SELECT 可直接用，但对 UPDATE/DELETE 会真实修改数据，生产执行必须谨慎（先开事务并回滚，或只在测试库跑）。**
- 统计信息更新：索引选择性差或 `rows` 估算偏差大时，执行 `ANALYZE TABLE t;` 更新持久化直方图/索引基数统计（8.0 支持直方图 `ANALYZE TABLE t UPDATE HISTOGRAMS ON col`）。

## 关键对比或 SQL 示例

| 监控手段 | 实时性 | 能否聚合看全局 TOP | 能看到的信息 | 主要短板 |
| --- | --- | --- | --- | --- |
| 慢查询日志 + pt-query-digest | 准实时（SQL 结束后落盘） | 强（离线日志聚合指纹、95 分位等） | SQL 原文样本、Query_time、Lock_time、Rows_examined | 需配置采集分析链路，重启即失效 |
| performance_schema.digest | 实时累计 | 强（SQL 直接查 TOP） | 次数、总/均/最大耗时、扫描行数 | 无具体单次样本参数值，重启清零 |
| sys.statement_analysis | 实时累计 | 强（开箱即用格式化视图） | 格式化耗时、全表扫描/全索引扫描计数 | 同依赖 performance_schema 开销与保留窗口 |
| SHOW FULL PROCESSLIST | 瞬时快照 | 弱（只抓当前正在跑的） | 当前 SQL 文本、状态、已运行秒数 | 短平快的高频慢查询容易漏抓 |

```sql
-- 开启并配置慢查询日志（同时改会话值使当前连接也生效）
SET GLOBAL slow_query_log = 'ON';
SET GLOBAL long_query_time = 1.0;
SET SESSION long_query_time = 1.0;
SHOW VARIABLES LIKE 'slow_query_log_file';

-- 从 performance_schema 找出“总耗时最高”的 TOP 10 SQL（注意单位是皮秒，除以 1e12 得秒）
SELECT DIGEST_TEXT,
       COUNT_STAR AS exec_count,
       ROUND(SUM_TIMER_WAIT / 1000000000000, 2) AS total_sec,
       ROUND(AVG_TIMER_WAIT / 1000000000, 2) AS avg_ms,
       SUM_ROWS_EXAMINED AS rows_examined,
       SUM_ROWS_SENT AS rows_sent
FROM performance_schema.events_statements_summary_by_digest
WHERE DIGEST_TEXT IS NOT NULL
ORDER BY SUM_TIMER_WAIT DESC
LIMIT 10;

-- 常用调优辅助：查看索引基数与选择性、执行计划分析
SHOW INDEX FROM orders;
EXPLAIN SELECT * FROM orders WHERE user_id = 12345 AND status = 1 ORDER BY create_time DESC LIMIT 20;
EXPLAIN ANALYZE SELECT * FROM orders WHERE user_id = 12345 AND status = 1 ORDER BY create_time DESC LIMIT 20;

-- 定位锁等待源头（MySQL 8.0）
SELECT * FROM sys.innodb_lock_waits\G
```

常见优化手段速查：

1. **索引优化**：为高频 `WHERE` + `ORDER BY` 建联合索引遵循最左前缀与范围列后置原则；利用**覆盖索引**（`Using index`）消除回表；用 ICP 或索引下推减少存储引擎返回行数（其实 ICP 由优化器自动决策，一般无需手工干预）。
2. **消除索引失效**：避免 `WHERE func(col) = x`、`WHERE col + 1 = 10`、字符串列与数字隐式转换（`varchar` 列传数字字面量会转列类型，直接废掉索引）、前导通配符 `LIKE '%abc'`、违反最左前缀。
3. **SQL 改写**：`JOIN` 替代 correlated 子查询（部分相关子查询会走 dependent subquery 反复执行）；大 `IN` 列表拆分或改 `EXISTS`（视优化器版本而定）；`UNION` 代替大范围 `OR`（有时能各走各的索引）；深分页改游标或延迟关联；只 `SELECT` 需要的列。
4. **事务与锁治理**：缩短事务长度、避免大事务长事务、按固定顺序更新多行减少死锁、热点行限流或异步削峰。

## 面试高频追问与避坑点

1. **pt-query-digest 里排序指标为什么推荐看总耗时而不只是平均耗时？** 一条 SQL 平均耗时 5 秒但每天只跑 1 次（总耗时 5 秒），另一条平均 50ms 每分钟跑 2 万次（每天总耗时 600 秒以上），后者对系统资源的吞噬远大于前者。先看 **Total time（总耗时占比）** 找大头，再看 Average / 95% 和次数。
2. **`Rows_examined` 大但 `Query_time` 很小，要不要优化？** 如果单次只花 0.1ms 但每天调用几千万次，累计 CPU 开销极大；且一旦并发上来或数据增长，很容易演变为雪崩慢 SQL。`Rows_examined / Rows_sent` 比值极高通常意味着缺联合索引或筛选列没进索引。
3. **`EXPLAIN` 显示走了索引为什么还是慢？** 走了索引不等于快：可能是范围扫描范围太大（`type=range` 但扫了几百万行）、二级索引大量回表（随机 I/O）、`ORDER BY` 无法利用索引导致 filesort，或者 SQL 在 `Lock_time`/行锁等待上耗时。另外优化器选错索引时可用 `FORCE INDEX` 验证或校正统计信息，但强绑索引需评估未来数据倾斜风险。
4. **线上临时把 `long_query_time` 调成 0 抓全量会怎样？** 会把所有查询（含几微秒的简单主键查询）全部写入慢日志，高 QPS 下日志 I/O 和磁盘占用瞬间打爆实例，属于典型生产事故操作，绝对禁止在未经限流评估的高并发主库执行。
5. **开启慢日志和 Performance Schema 有性能损耗吗？** 有，但默认级别下非常小（通常 1%~5% 以内）。Performance Schema 若开启全部 instruments 和高频 events_waits 明细采集，内存和 CPU 开销会明显上升，生产建议按需开启 summary 类消费者即可。
