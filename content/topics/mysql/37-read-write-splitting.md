---
title: "如何在 MySQL 中实现读写分离？"
order: 37
difficulty: "中等"
frequency: "高频"
summary: "剖析读写分离在客户端、代理中间件与数据库内核层的实现方式及一致性保障策略。"
---

## 核心结论

读写分离是指让**写操作（INSERT/UPDATE/DELETE/DDL）只路由到主库（Master/Source）执行，读操作（SELECT）分散到多个从库（Replica）执行**，从而分摊主库的读压力、提升整体并发吞吐，并为主库腾出资源处理写事务。实现读写分离主要有三条路线：**应用代码/ORM 层手动或注解路由**（如 ShardingSphere-JDBC）、**独立数据库中间件/代理层自动分流**（如 MySQL Router、ProxySQL、ShardingSphere-Proxy、MaxScale）以及**驱动层原生支持**（如 MySQL Connector/J 的 `loadbalance` / 读写分离 URL 配置）。读写分离架构成立的物理基础是主从复制，而它最大的工程代价是**主从复制延迟导致从库读到旧数据**——因此读写分离方案必须配套“强一致读路由回主库”或“因果一致性追踪”机制。

## 底层原理 / 机制

### 1. 三种实现层级

- **代码/ORM 层（客户端路由）**：应用内部维护多个数据源，通过自定义注解（如 `@DS("slave")`）、AOP 或 `TransactionSynchronizationManager` 判断当前线程是否处于写事务。若当前事务标注了 `@Transactional` 且 `readOnly=false`，强制走主库；纯查询走从库（可轮询、随机或按权重负载均衡）。优点是延迟低（少一跳网络代理）、可控性强；缺点是侵入代码，跨语言/多团队推广成本高，每个应用实例都要感知后端拓扑变化。
- **代理中间件层（Proxy）**：应用只连接一个 Proxy 地址，Proxy 解析 SQL 文本判断读写类型（识别 `SELECT`、带 `FOR UPDATE` 的 `SELECT`、存储过程调用等），并按配置路由到主库或从库池。优点是对业务代码透明，支持多语言；缺点是引入额外一跳网络延迟和 Proxy 集群自身的运维与高可用成本，复杂 SQL（多语句、预处理协议 COM_STMT_EXECUTE、存储过程内部 SQL）识别容易出错。
- **驱动层**：如 MySQL Connector/J 支持 `useLoadBalanceHosts` 或配合 ProxySQL/MySQL Router 的路由端口（MySQL Router 默认 6446 读写端口指向主、6447 只读端口指向从）。业务明确区分写连接和读连接，简单清晰但需代码显式选择连接。

### 2. 核心难题：读写一致性怎么保证？

由于主从默认异步复制，主库刚写入提交，应用立刻去从库 SELECT，可能查不到刚插入的记录（用户修改头像后刷新页面又变回旧头像）。常见解法从弱到强包括：

- **业务容忍 / 前端延迟**：少数最终一致性场景（如商品详情页展示、非强实时报表）直接容忍秒级延迟；或前端写后短暂延迟刷新（不可靠，只能降低概率）。
- **写后强制读主（关键路径路由回主）**：用户刚执行过写操作的会话，在接下来 N 秒内（如 5~30 秒，或复制延迟窗口内）该用户/该业务键的所有读请求都路由到主库。ShardingSphere 提供 **Hint 强制路由主库** 机制，应用可在关键查询前显式指定 Hint。
- **基于 GTID / 位点等待（因果一致性）**：写操作提交后拿到本次事务的 GTID 或 binlog 位点（如 `GTID_SUBSET` 或 `WAIT_FOR_EXECUTED_GTID_SET`），读从库前先校验从库已应用的 GTID 集合是否包含该 GTID；若未追上则短暂等待（设置超时上限）或自动降级读主库。这是兼顾性能与严格读己之写（Read-Your-Writes）一致性的架构级做法。
- **半同步复制 + 读主兜底**：半同步只保证至少一个从库收到事务事件，不保证**所有**从库都已应用完，因此不能单靠半同步解决“随机读任意从库”的一致性问题。

### 3. 其他工程细节

- **事务绑定**：同一个事务内的多次 SELECT 必须全部走主库（不仅为了保证读到最新数据，还因为跨库连接无法维持同一事务视图，且 `SELECT ... FOR UPDATE` 在从库上会被 `super_read_only` 拒绝或无法锁住主库行）。
- **从库故障摘除**：Proxy 或客户端需要持续探测从库健康度与延迟，当某个从库 `Seconds_Behind_Source` 过大或复制中断时自动将其摘出读池，避免读到极旧数据。
- **从库只读保护**：所有从库设置 `read_only = ON`（防止普通用户误写）和 `super_read_only = ON`（防止具备 SUPER 权限的连接误写，MySQL 5.7.8+ 提供）。

## 关键对比或 SQL 示例

| 实现方式 | 对业务代码侵入 | 网络额外延迟 | SQL 识别准确度 | 一致性强弱可控性 | 典型代表 |
| --- | --- | --- | --- | --- | --- |
| 代码/注解 + 多数据源 | 高 | 无 | 最高（业务明确标注） | 强（可精确到方法级回主） | ShardingSphere-JDBC、自研 AOP |
| 代理中间件 | 低 | 有（多一跳） | 中（复杂 SQL/存储过程易误判） | 依赖中间件特性（可配 GTID 等待/Hint） | ProxySQL、ShardingSphere-Proxy、MySQL Router |
| 驱动参数/连接池分离 | 中 | 无 | 较高（按数据源配置区分） | 中（需业务自己区分读写连接） | MySQL Connector/J、HikariCP 双池 |

```sql
-- 从库设置只读，保护数据不被误写
SET GLOBAL read_only = ON;
SET GLOBAL super_read_only = ON;

-- 在从库上验证因果一致性：等待指定 GTID 被应用（超时时间 5 秒）
-- 返回 1 表示已应用，返回 0 表示超时（调用方应降级读主库）
SELECT WAIT_FOR_EXECUTED_GTID_SET('3E11FA47-71CA-11E1-9E33-C80AA9429562:1-100', 5) AS is_synced;

-- 检查从库延迟（MySQL 8.0.22+ 语法）
SHOW REPLICA STATUS\G

-- Java / Spring + ShardingSphere-JDBC 风格的典型配置示意（YAML）
# dataSources:
#   write_ds: { jdbcUrl: jdbc:mysql://master:3306/db }
#   read_ds_0: { jdbcUrl: jdbc:mysql://slave1:3306/db }
#   read_ds_1: { jdbcUrl: jdbc:mysql://slave2:3306/db }
# rules:
#   readwrite-splitting:
#     read-sources: [read_ds_0, read_ds_1]
#     write-data-source-name: write_ds
-- Java 代码层强制走主库（ShardingSphere Hint 示例思路）：
-- HintManager.getInstance().setWriteRouteOnly(); 执行关键查询后关闭 hintManager
```

## 面试高频追问与避坑点

1. **用了半同步复制，读写分离还会出现读不到最新数据吗？** 会。半同步默认只要求“至少一个从库确认收到日志”，如果 SQL 被路由到的是另一个尚未收到日志的异步从库，依然读旧数据；而且收到日志不等于 SQL 线程已经执行完（relay log 落盘与执行提交是两回事）。
2. **`SELECT ... FOR UPDATE` 应该路由到主库还是从库？** 必须路由到主库！它本质是加排他锁的写语义读操作。若被 Proxy 按“SELECT 开头”误判到只读从库，会直接报错（`super_read_only` 开启时）或锁不住主库要修改的数据行。
3. **读写分离后所有从库压力都很低，主库压力还是很大，为什么？** 常见原因：写事务本身重、主库承担了所有写后立刻读的一致性回主流量、代理把含写操作的存储过程或混合 SQL 全部分给了主库，或者存在大量未命中索引的复杂查询被回主执行。
4. **连接池要注意什么坑？** 不要用一个 HikariCP 连接池动态切换底层连接 URL（池里的旧连接不会自动切换目标实例）。正确做法是主、从各自独立的数据源与连接池，由上层路由逻辑选择具体数据源。另外主从切换（Failover）后，客户端与 Proxy 必须能感知新主地址并刷新连接池。
5. **跨库事务或分布式事务怎么办？** 读写分离本身不解决跨分片事务。如果多个写操作在同一个本地事务里，它们必须全部在同一主库数据源上执行；一旦在事务中先查了从库再写主库，连接绑定错误会导致数据不一致。