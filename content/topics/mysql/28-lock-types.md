---
title: "MySQL 中有哪些锁类型？"
order: 28
difficulty: "中等"
frequency: "高频"
summary: "按作用范围与兼容模式系统梳理 MySQL 全局锁、表锁、MDL、意向锁及 InnoDB 行级锁家族。"
---

## 核心结论

MySQL 的锁体系按**锁粒度（作用范围）**可分为三层：**全局锁**（如 `FLUSH TABLES WITH READ LOCK`，锁整个数据库实例，只允许读）、**表级锁**（包括显式表锁、InnoDB 表级意向锁 IS/IX、元数据锁 MDL、自增锁 AUTO-INC）和 **InnoDB 行级锁**。按**共享/排他兼容模式**又分为共享锁（S，读锁）与排他锁（X，写锁），以及意向共享锁（IS）与意向排他锁（IX）。InnoDB 行级锁进一步细分为 **Record Lock（记录锁）**、**Gap Lock（间隙锁）**、**Next-Key Lock（临键锁 = 记录锁 + 间隙锁）**、**Insert Intention Lock（插入意向锁）** 和 **隐式锁**。MyISAM 只支持表级锁，InnoDB 通过行级锁（加锁在索引上）实现高并发读写。

## 底层原理 / 机制

### 1. 全局锁与表级锁

- **全局读锁**：`FLUSH TABLES WITH READ LOCK`（FTWRL）。加上后整个实例所有库表进入只读状态（DML 和 DDL 均被阻塞），通常用于不支持 MVCC 一致性快照的存储引擎做逻辑备份。`mysqldump --single-transaction` 对 InnoDB 只需开启 RR 快照事务，无需长时间持有 FTWRL，只需短暂瞬间加锁建立一致性快照位点（配合 `--source-data` / 旧版 `--master-data` 参数时）。
- **显式表锁**：`LOCK TABLES t1 READ, t2 WRITE`。显式给表加读锁或写锁，需注意同一 session 执行后必须用 `UNLOCK TABLES` 释放，且开启显式锁表会隐式提交当前事务。
- **表级意向锁（Intention Lock）**：InnoDB 在加行级 S/X 锁之前，会自动在**表级别**加意向锁——加行 S 锁先加表级 **IS 锁**，加行 X 锁先加表级 **IX 锁**。意向锁是表级的 S/X 型标志锁，作用是**快速判断表上能否加表锁**：如果某事务要锁整张表（如 `LOCK TABLES t WRITE`），只需看表上有没有冲突的 IX/IS 锁即可，不需要遍历检查表里几十万行有没有行锁。意向锁之间互相兼容（IS 与 IX 兼容），仅与表级 S/X 锁按规则互斥。
- **元数据锁（MDL, Metadata Lock）**：MySQL 5.5 引入，**自动隐式加锁**，保护表结构（元数据）不被 DDL 和 DML 并发修改破坏。执行 `SELECT` 时自动加 MDL 读锁（`SHARED_READ`），执行 `ALTER TABLE` 等 DDL 时加 MDL 写锁（`EXCLUSIVE`）。MDL 在**事务提交后才释放**（只要事务里访问过某表）。一个长事务未提交持有了表的 MDL 读锁，此时一个 `ALTER TABLE` 申请 MDL 写锁被阻塞，后续所有访问该表的普通 SELECT 也会因为排在 MDL 写锁后面而全部阻塞（MySQL MDL 队列写锁优先排队机制），这是线上“一个 DDL 卡死全表业务”事故的根源。`lock_wait_timeout` 控制 MDL 等待超时（默认 1 年，生产环境常显式设置 DDL 超时或用 gh-ost / pt-osc）。
- **AUTO-INC 锁**：为自增主键生成唯一递增值。MySQL 8.0 默认 `innodb_autoinc_lock_mode = 2`（交错模式），使用轻量级互斥量（mutex）在分配值瞬间保护，语句结束即释放，不再像传统 `innodb_autoinc_lock_mode = 0`（传统模式）那样持有表级 AUTO-INC 锁直到 INSERT 语句执行完，极大提升批量插入并发。

### 2. 共享锁（S）与排他锁（X）

- **S 锁（共享锁/读锁）**：多个事务可同时持有同一资源的 S 锁（读读兼容），但 S 锁会阻塞其他事务加 X 锁（读写互斥）。对应 SQL：`SELECT ... FOR SHARE`（MySQL 8.0 新语法）或旧版 `SELECT ... LOCK IN SHARE MODE`。
- **X 锁（排他锁/写锁）**：一旦某事务持有 X 锁，其他事务既不能加 S 锁也不能加 X 锁。对应 SQL：`SELECT ... FOR UPDATE`；`INSERT`、`UPDATE`、`DELETE` 自动对被修改行加 X 锁（记录锁）。
- **意向锁与 S/X 的兼容矩阵**：表级 S 锁与表级 X、IX 互斥，仅兼容 IS 与表级 S；表级 IX 仅兼容 IS 与 IX。普通快照读（不带 FOR UPDATE/FOR SHARE 的 SELECT）走 MVCC，**不加任何行级 S/X 锁**（只短暂加表级 MDL 读锁）。

### 3. InnoDB 行级锁家族（行锁其实是锁索引）

InnoDB 的行锁是**加在索引项上的**，不是直接锁物理页或裸行地址。如果 UPDATE/SELECT FOR UPDATE 的 WHERE 条件没有走索引（全表扫描），InnoDB 在 RC 下会在扫描后放掉不匹配行的锁（但仍需扫描加锁再释放，有性能开销），在 RR 下会对扫描到的所有记录及间隙加锁直到事务结束，效果上近似“锁全表”，**注意这不是 MyISAM 那种真正的锁升级（InnoDB 不存在把已持有的行锁合并升级成表锁的机制）**。

- **Record Lock（记录锁）**：锁单条索引记录。例如唯一索引等值命中时：`WHERE id = 5`（id 为主键），只锁 id=5 这一条索引记录，不影响两侧间隙插入。
- **Gap Lock（间隙锁）**：锁索引记录之间的**开区间**，不包含记录本身，例如现有记录 id 为 10 和 20，`(10, 20)` 就是一个间隙。Gap Lock 专用于 **RR** 隔离级别防止其他事务向间隙插入数据。Gap Lock 之间**互相兼容**（两个事务可同时持有同一间隙的 Gap Lock，就像共同在路口立了“禁止插入”牌子，彼此不冲突）。
- **Next-Key Lock（临键锁）**：InnoDB RR 下默认的行锁单位，等于 **Record Lock + 前面的 Gap Lock**，区间是**左开右闭 `(a, b]`**。例如扫描 id=20 的非唯一索引记录，Next-Key Lock 锁住 `(10, 20]`（既有 `(10,20)` 间隙，又锁住 20 这条记录）。特例：等值查询命中**唯一索引**且记录存在时，Next-Key Lock 会退化为单纯的 Record Lock（只锁该记录，不锁间隙）；等值查询走普通非唯一索引时，在找到第一条不匹配记录的位置形成 Next-Key Lock 并给之前匹配记录加锁，最后一个不满足值的临键区间也会保留间隙部分。
- **Insert Intention Lock（插入意向锁）**：事务执行 INSERT 时，在插入索引位置之前**先判断该位置是否被其他事务的 Gap Lock 锁住**。如果目标间隙有空隙锁，插入事务要在这个间隙上等待一个“插入意向锁”信号；一旦拿到（原有 Gap Lock 释放），完成插入。插入意向锁是一种特殊的 Gap Lock，它使得**多个事务往同一间隙内不同位置插入数据可以并发进行而不互斥**。
- **隐式锁（Implicit Lock）**：InnoDB 为节省内存和加锁开销的优化。事务 INSERT 一条新记录或 UPDATE 时，刚开始并不立刻在锁管理器（lock sys）里显式创建锁对象，而是把该行聚簇索引记录的 `DB_TRX_ID` 标为自己的事务 ID。其他事务想来加锁时，通过检查 `DB_TRX_ID` 发现这行属于未提交事务，才由“后来者”触发帮持有者把隐式锁转换成显式锁对象，自己再挂到锁等待队列上。

### 4. 锁的附加子句与诊断工具（MySQL 8.0）

- `FOR UPDATE NOWAIT`：行已被其他事务锁住时不等待，立即报错（MySQL 错误码 3572，SQLSTATE HY000）。
- `FOR UPDATE SKIP LOCKED`：跳过已被锁住的行，直接返回其他未锁行。非常适合多消费者任务队列领取任务场景（避免重复消费与排队争抢）。
- 诊断视图：`performance_schema.data_locks`（当前持有与等待的锁详情，8.0 替代了旧版 `information_schema.INNODB_LOCKS`）、`performance_schema.data_lock_waits`（锁等待关系图）、`information_schema.INNODB_TRX`（活跃 InnoDB 事务）。

## 关键对比或 SQL 示例

| 锁类型 | 粒度 | 加锁时机 | 主要互斥/兼容规则 | 典型用途与风险点 |
| --- | --- | --- | --- | --- |
| 全局读锁（FTWRL） | 整个实例 | 手动执行 FTWRL | 阻塞所有写操作与部分 DDL/备份 | 非事务引擎备份；持有过久会全库阻塞 |
| 表级 S / X 锁 | 整张表 | LOCK TABLES 或 DDL 等 | S 兼容 S；X 与所有冲突 | MyISAM 默认锁粒度；InnoDB 中少用 |
| 意向锁 IS / IX | 表级（标志锁） | 加行 S/X 锁前自动加 | IS、IX 相互兼容；与表 X/S 按矩阵互斥 | 快速协调表锁与行锁，无需逐行检查 |
| MDL 元数据锁 | 表元数据 | 访问表时自动加，事务提交释放 | MDL 读锁互斥 DDL 写锁 | DDL 被长事务阻塞后阻塞后续所有查询 |
| Record Lock | 单条索引记录 | 唯一索引等值当前读、写操作 | S 与 X 互斥；X 与一切互斥 | 单行更新互斥；索引失效会扫描加锁放大范围 |
| Gap Lock | 记录间开区间 | RR 隔离级别下范围当前读/写 | 与其他 Gap Lock 兼容，与插入意向锁互斥 | 防间隙插入幻读；是死锁高发诱因 |
| Next-Key Lock | `(a, b]` 左开右闭区间 | RR 下非唯一索引范围扫描当前读 | 包含记录锁 + 间隙锁特性 | RR 默认加锁单位；唯一索引等值命中退化为记录锁 |
| Insert Intention Lock | 插入点所在间隙 | INSERT 前检测并获取 | 被 Gap Lock 阻塞；同间隙不同位置插入互容 | 提高同间隙并发插入能力 |

```sql
-- 共享锁（读锁）：其他事务可继续加 S 锁或普通快照读，但不能修改该行
SELECT * FROM order_info WHERE order_no = 'NO20261223001' FOR SHARE;

-- 排他锁（写锁）：锁定该行直到事务提交
BEGIN;
SELECT * FROM order_info WHERE order_no = 'NO20261223001' FOR UPDATE;

-- MySQL 8.0 队列消费示例：不等待已锁行、跳过已锁行
SELECT id, payload FROM task_queue
WHERE status = 'PENDING'
ORDER BY id
LIMIT 10
FOR UPDATE SKIP LOCKED;

-- 锁信息排查（MySQL 8.0）
SELECT * FROM performance_schema.data_locks;
SELECT * FROM performance_schema.data_lock_waits;
SELECT * FROM information_schema.INNODB_TRX;

-- 查看最近一次死锁日志详情
SHOW ENGINE INNODB STATUS\G
```

## 面试高频追问与避坑点

1. **表锁和意向锁是什么关系？为什么有了行锁还要表级意向锁？** 行锁锁住具体索引行，表锁锁整张表。意向锁是加在表上的“预告标志”：当表上有 IX 意向锁时，其他事务想直接给整张表加 S 或 X 表锁（比如锁表导出或某些 ALTER），一检查表上有 IX 就知道表里某些行正被行锁占用，直接判定互斥，不必去扫几十万行锁信息。意向锁彼此兼容，不会阻碍正常的行级并发。
2. **Record Lock、Gap Lock、Next-Key Lock 什么时候退化？** RR 级别下常见三条规则：① 对**唯一索引做等值查询且命中存在记录**（如主键 `id = 10`），Next-Key Lock 退化为 **Record Lock**（只锁 id=10）；② 对唯一索引做等值查询但**未命中记录**，间隙里的 Next-Key Lock 退化为 **Gap Lock**（因为本来就没有那条记录可锁，只需防别人插进来，退化为纯间隙锁）；③ 普通非唯一索引等值命中时，不会整体退化为纯记录锁，还要锁住右侧到下一个非匹配值之前的范围（即匹配行向右扩展一个 Next-Key Lock，首个定位到的非匹配记录区间带间隙）。
3. **两个事务同时给同一间隙加 Gap Lock 会互斥吗？** 不会。Gap Lock 的设计哲学是“共同阻止别人往这里插数据”，所以两个 Gap Lock（哪怕一个来自 S 锁扫描、一个来自 X 锁扫描）彼此兼容。真正的冲突发生在**一个事务往间隙里 INSERT（需要插入意向锁）撞上另一个事务持有的 Gap Lock** 时。这也是死锁经典套路：T1、T2 先后对同一间隙加共享/排他间隙锁（彼此兼容成功），接着 T1 INSERT 等 T2 释放，T2 也 INSERT 等 T1 释放，形成循环等待死锁。
4. **乐观锁和悲观锁属于这里的锁类型吗？** 严格说**乐观锁和悲观锁是并发控制的思想/策略分类，不是 InnoDB 存储引擎里具体的锁数据结构**。悲观锁在数据库里落地为 S/X 锁、表锁等真实锁；乐观锁落地为 `version` 版本号字段 + CAS 判断或 `WHERE` 条件状态校验，提交时才检查冲突，数据库层面根本不持有锁。
5. **InnoDB 行锁会锁哪张索引？回表时锁几次？** 行锁锁的是**索引项**。如果 SQL 通过二级索引 `idx_name` 定位记录并执行当前读，InnoDB 会先给 `idx_name` 上对应的索引项加锁，然后**回表到聚簇索引（主键索引）给对应主键记录也加上锁**；事务结束时两者一起释放。因此覆盖索引能避免回表加主键锁，减少一部分锁冲突面。另外如果更新的列不是二级索引列本身，某些场景不需要动二级索引项，但若索引失效全表扫描，锁定范围将远大于预期，生产环境务必确保 `FOR UPDATE` / `UPDATE` 命中正确索引。
