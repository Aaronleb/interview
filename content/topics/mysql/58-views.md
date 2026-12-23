---
title: "什么是数据库的视图？"
order: 58
difficulty: "中等"
frequency: "高频"
summary: "讲解视图作为虚拟表的定义、可更新条件、安全机制、执行算法与常见性能误区。"
---

## 核心结论

视图（View）是数据库中一种**基于一条或多条 SQL 查询定义的虚拟表（Virtual Table）**：在数据库里它**只保存查询定义（元数据），普通视图本身不存储任何实际数据**，数据仍然存放在底层真实表（基表，Base Table）中；每次查询视图时，MySQL 会把对视图的查询与定义视图的查询做合并或物化转换，最终作用在基表上执行。视图的核心价值在于三点：第一，**简化复杂查询与复用业务逻辑**（把多表复杂关联、汇总口径封装成视图，业务方像查单表一样查 `v_order_summary`）；第二，**权限控制与数据安全隔离**（不给外部人员开放整表，只开放脱敏视图，隐藏手机号等敏感列或只暴露特定部门行数据）；第三，**提供一定的逻辑数据独立性**（底层表拆表或改名后，只要维持视图列名与结构不变，上层应用 SQL 可以少改甚至不改）。需要特别强调的是：**MySQL 的普通视图不是缓存，不会自动变快，也不支持原生物化视图（Materialized View）**。

## 底层原理 / 机制

### 1. 视图的创建、元数据与依赖

- 创建视图语法：`CREATE VIEW v_name AS SELECT ...`（还可以加 `CREATE OR REPLACE VIEW` 覆盖已有视图，`ALTER VIEW` 修改定义，`DROP VIEW` 删除视图，`RENAME TABLE` 也能给视图改名）。
- 数据库的数据字典表 `information_schema.VIEWS` 保存所有视图的定义，包括 `VIEW_DEFINITION`（原始 SELECT 语句）、`CHECK_OPTION`（LOCAL/CASCADED/NONE）、`IS_UPDATABLE`（是否可更新）、`DEFINER`、`SECURITY_TYPE`（DEFINER/INVOKER）等。执行 `SHOW CREATE VIEW v_name\G` 可以看到完整定义。
- 视图上**可以再建视图**（视图嵌套，但不推荐嵌套超过两层，否则排查性能问题极其痛苦），视图也可以引用其他视图。
- 权限与执行身份：`CREATE VIEW` 默认 `DEFINER = CURRENT_USER`、`SQL SECURITY DEFINER`。这意味着查询视图的人不一定需要对底层基表拥有 SELECT 权限，只要对视图的定义者（DEFINER 账号）有权限、且自己拥有该视图的 SELECT 权限即可查询——这构成了视图**行/列级权限隔离**的基础（例如普通客服只能查脱敏视图）。如果改为 `SQL SECURITY INVOKER`，则按调用者自己的权限去检查底层基表权限。删除一个视图不会删除底层基表的数据（`DROP VIEW` 只删定义）。

### 2. 视图是“可更新的”吗？（Updatable Views）

很多人以为视图只能查不能改，其实**部分简单视图支持 `INSERT`、`UPDATE`、`DELETE`，修改的就是底层基表**（对视图的 INSERT/UPDATE/DELETE 会转换成对基表的操作，同样受事务和回滚控制）。但要满足严格条件（`information_schema.VIEWS.IS_UPDATABLE` 可查）：

- 视图定义中的 `SELECT` **不包含**聚合函数（`SUM`、`COUNT` 等）、`DISTINCT`、`GROUP BY`、`HAVING`、`UNION` / `UNION ALL`（以及 `WITH ROLLUP` 等）；
- 视图必须主要基于**单个基表**（如果 JOIN 了多张表，即使可更新也有限制，例如 INSERT 只能往单一基表写且必须包含该表所有无默认值非空列，复杂连接视图很多操作直接不可更新）；
- 视图列不能包含不可更新的表达式/函数（比如对某列做了算术运算或字符串拼接 `CONCAT(first_name, last_name)`，这一列不可更新）；
- 一般要求视图包含基表的所有必需列（不带默认值的 NOT NULL 列不在视图里时，`INSERT` 进视图会因为无法给基表那列赋值而失败，但 `UPDATE` 或 `DELETE` 不受此限制）。

**`WITH CHECK OPTION`（LOCAL / CASCADED）**：这是可更新视图里极其重要的一个约束子句。它的作用是：**防止通过视图插入或更新后“消失”的行**（即改完后这条记录不再满足视图的 `WHERE` 过滤条件，下次从视图就查不到了）。例如视图定义是 `WHERE dept_id = 10`：
- 不加 `CHECK OPTION`：你可以通过视图把某员工 `dept_id` 改成 20，UPDATE 在基表执行成功，但这条数据从视图里消失了，业务上容易误以为“删除成功”或数据错乱；
- 加 `WITH LOCAL CHECK OPTION`：检查本视图的 `WHERE` 条件，若更新后不满足 `dept_id = 10`，直接报错拒绝更新（报错 1369：`CHECK OPTION failed`）；
- 加 `WITH CASCADED CHECK OPTION`：不仅检查本视图，如果视图建立在其他视图之上，还会级联检查底层视图的 `WHERE` 约束（CASCADED 是 MySQL 默认的严格模式，LOCAL 只查当前层）。这类 `CHECK OPTION` 约束**只在通过视图做 INSERT/UPDATE 时生效**，直接绕过视图改基表不受它限制。

### 3. 视图的执行算法：MERGE vs TEMPTABLE

MySQL 执行视图查询时主要有两种处理算法（建视图时可用 `ALGORITHM = MERGE / TEMPTABLE / UNDEFINED` 指定，默认 `UNDEFINED` 让优化器自己选）：

- **MERGE（合并算法）**：把视图定义的 SQL 像**内联视图/派生表展开**一样直接合并进外层 SQL 语句，然后对合并后的完整 SQL 统一做执行计划优化（把外层 `WHERE` 条件下推到底层基表、走基表索引）。例如 `SELECT * FROM v_active_user WHERE age > 18`，展开后变成直接查 `user` 表加 `WHERE status = 1 AND age > 18`，`age` 有索引就能用上。简单单表/普通内连接视图优先走 MERGE，性能最好。
- **TEMPTABLE（临时表算法）**：如果视图定义里包含 `GROUP BY`、聚合函数、`DISTINCT`、`UNION`、`LIMIT` 等无法直接合并进外层查询的语法结构，MySQL 会**先执行视图 SQL 生成一张内存/磁盘临时表（物化中间结果）**，然后外层查询再去扫这张临时表。这里有个致命的性能坑：**外层查询的 `WHERE` 条件可能无法下推穿过临时表作用到内部基表索引上**！例如视图定义是 `SELECT dept_id, SUM(amount) FROM orders GROUP BY dept_id`（带 GROUP BY 走 TEMPTABLE），外层写 `SELECT * FROM v_dept WHERE dept_id = 10`——MySQL 可能先把**全部部门**的订单聚合算成临时表（全表扫描 + 全量分组），然后在外层临时表里过滤 `dept_id = 10`，而临时表上通常只有优化器临时建的哈希/索引，大表聚合代价极高。遇到这类场景，好的做法是把查询条件写进视图定义，或者干脆用派生表/SQL 查询直接带 `WHERE dept_id = 10` 走基表索引先缩小范围再聚合（当然内层 SQL 里带 GROUP BY 时还要结合基表 `dept_id` 索引和覆盖索引看 `EXPLAIN` 实际计划）。

另外，视图查询**不会使用视图名上单独建的索引**——因为普通视图本身不存在表存储，索引永远建在**底层基表**的列上。想给视图加索引提升查询速度，本质是回到基表把 `WHERE` 过滤列和 JOIN 连接列的索引设计好。

### 4. MySQL 有没有物化视图（Materialized View）？

**MySQL（截至 8.0 主线版本）不支持原生的物化视图语法（如 Oracle、PostgreSQL 的 `CREATE MATERIALIZED VIEW ... REFRESH MATERIALIZED VIEW`）**。物化视图是把查询结果**物理存成一张真实表（预计算并持久化）**，查询时直接读结果表而不必每次重算大聚合，适用于报表大屏、离线 T+1 统计宽表。

在 MySQL 里想实现类似效果只能“手动造物化视图”：
1. 建立普通汇总结果表（`CREATE TABLE report_daily_xxx (...)`）；
2. 用定时任务（调度平台 XXL-Job / Airflow / 定时事件 Event Scheduler）每天 `INSERT INTO report_xxx SELECT ...` 重算刷新，或通过增量 SQL 按时间戳滚动更新；
3. 或基于 **binlog 订阅（Canal / Debezium）/ CDC 数据同步**实时维护汇总宽表；
4. 或使用第三方中间件/商业方案。注意手动维护汇总表时要处理数据一致性问题（重算事务原子性：先算临时表再 RENAME 原子换表，或按分区/日期 DELETE + INSERT 包在事务内）。

## 关键对比或 SQL 示例

| 维度 | 普通视图（View） | 派生表 / CTE（临时查询块） | 物化视图（MySQL 不支持，需手动建表模拟） |
| --- | --- | --- | --- |
| 是否保存数据 | 否，只存 SELECT 定义 | 否，仅在单条 SQL 执行期存在 | 是，结果物理落盘存储 |
| 持久性 | 持久保存在数据库元数据中，跨会话可复用 | 随 SQL 语句结束而消失 | 持久存在，需定期或增量刷新 |
| 查询性能来源 | 取决于基表索引与 MERGE/TEMPTABLE 算法 | 同左（优化器内联合并或物化临时表） | 读预计算结果，查询极快，但数据有时效延迟 |
| 是否可更新（DML） | 简单单表视图可更新，可加 `WITH CHECK OPTION` | 不可作为持久 DML 目标（CTE 在 MySQL 不可更新） | 不能直接当基表随意更新，通过刷新维护 |

```sql
-- 1. 创建带安全检查与权限控制语义的视图（隐藏手机号明文，只暴露特定状态订单）
CREATE OR REPLACE ALGORITHM = MERGE
SQL SECURITY DEFINER
VIEW v_paid_order_simple AS
SELECT o.id, o.order_no, o.user_id,
       CONCAT(LEFT(u.phone, 3), '****', RIGHT(u.phone, 4)) AS phone_mask,
       o.pay_amount, o.pay_time
FROM orders o
JOIN users u ON u.id = o.user_id
WHERE o.status = 2;  -- 只暴露已支付订单
-- 注意：本例视图含 JOIN 与列表达式，属于复杂视图，本身不支持直接 INSERT/UPDATE

-- 正确的简单可更新视图 + WITH CHECK OPTION 示例：
CREATE OR REPLACE VIEW v_active_employee AS
SELECT id, name, dept_id, status
FROM employees
WHERE status = 1
WITH LOCAL CHECK OPTION;

-- 下面更新若把 status 改成 0（不再满足 status=1），会报错 ERROR 1369 (HY000): CHECK OPTION failed
-- UPDATE v_active_employee SET status = 0 WHERE id = 1001;

-- 2. 查看视图元数据、判断视图是否可更新、查看定义
SELECT TABLE_NAME, IS_UPDATABLE, CHECK_OPTION, DEFINER, SECURITY_TYPE
FROM information_schema.VIEWS
WHERE TABLE_SCHEMA = DATABASE();

SHOW CREATE VIEW v_active_employee\G

-- 3. 权限控制：只给用户授权访问脱敏视图，不授予底层 users 表权限
-- GRANT SELECT ON mydb.v_paid_order_simple TO 'analyst_user'@'%';

-- 4. 对比走 MERGE 与 TEMPTABLE 的执行计划（关注基表 key 是否命中，以及是否出现 <derived/temporary>）
EXPLAIN SELECT * FROM v_paid_order_simple WHERE order_no = 'SO20261223001';
EXPLAIN SELECT * FROM v_active_employee WHERE id = 1001;

-- 5. 删除视图（只删定义，绝不触碰基表数据）
DROP VIEW IF EXISTS v_active_employee;
```

## 面试高频追问与避坑点

1. **视图能不能提升查询性能？** **不一定，甚至经常更慢！** 视图本质是 SQL 语法糖/查询逻辑复用，不是预计算缓存。如果走 MERGE 合并，效率基本等同于直接执行合并后的 SQL（有时优化器展开视图后重命名别名或合并条件反而更充分）；如果走 TEMPTABLE，视图先物化成临时表，可能导致外层 `WHERE` 无法下推走基表索引、重复执行昂贵聚合，性能反而更差。面试时答“视图主要价值是简化开发、解耦 schema 和权限控制，性能要看具体执行计划”，比背“视图能提高查询效率”专业得多。
2. **为什么有些视图不能执行 `UPDATE` / `INSERT`？举个典型例子。** 比如 `CREATE VIEW v AS SELECT dept_id, AVG(salary) AS avg_sal FROM emp GROUP BY dept_id;`。这里的 `avg_sal` 是 50 个员工工资的平均值，如果你执行 `UPDATE v SET avg_sal = 10000 WHERE dept_id = 1`，数据库根本不可能把这个平均值映射回基表那 50 个员工每个人具体该改成多少工资，因此这类含聚合/分组的视图不可更新。同样，`DISTINCT` 去重合并了多个重复行，修改去重后的单行也无法唯一映射回基表某一行。
3. **底层表结构变更（加列、删列、改名）会影响视图吗？** 会。视图保存的是创建/修改时刻确定下来的具体列引用：**用 `SELECT *` 建视图后，基表新增列不会自动出现在视图结果里**（`*` 在视图创建时就被展开固化为当时的列清单了），必须 `ALTER VIEW` 或 `CREATE OR REPLACE VIEW` 重建定义才会包含新列；而如果基表**删掉或重命名了视图引用的列**，之后查询该视图会报错 `Unknown column`。**避坑点：生产建视图尽量显式列出字段名，不要图省事写 `SELECT *`**。
4. **用视图做权限隔离就万无一失了吗？** 视图隐藏了敏感列（如身份证）和无关行，是标准做法，但要注意几点：一是**侧信道推断风险**（如果用户能 JOIN 其他表或利用 WHERE 条件盲猜，复杂权限视图需谨慎）；二是**DEFINER 账号被删除或权限被回收**会导致视图查询报 `The user specified as a definer does not exist`（在数据库迁移、删 DBA 账号时非常常见！生产建视图建议统一用专门的无登录权限同步账号或 `CURRENT_USER` 规范账号作为 DEFINER，并注意导入 dump 时的 DEFINER 转换参数）。
5. **CTE（`WITH ... AS`）和视图有什么区别，什么时候用哪个？** 视图是**跨会话持久化保存**在数据库里的命名查询对象，适合团队多个模块共用同一套复杂口径（如“有效客户”定义）并做权限封装；CTE 是**写在单条 SQL 开头的一次性临时结果集**（MySQL 8.0+ 支持），适合把一条复杂 SQL 内部逻辑拆得清晰可读、或处理递归查询（`WITH RECURSIVE` 查组织架构树）。只是自己当前查询用一下、不需要共享和授权，用 CTE 或派生表即可，不要动辄建一堆无人维护的数据库视图对象。
