---
title: "MySQL 的存储引擎有哪些？它们之间有什么区别？"
order: 8
difficulty: "中等"
frequency: "高频"
summary: "对比 InnoDB、MyISAM、MEMORY 等主流存储引擎在事务、锁粒度与索引结构上的差异。"
---

## 核心结论

MySQL 的存储引擎采用**插件式架构**，工作在 Server 层之下，负责数据的物理存储、索引组织、事务、锁和崩溃恢复。MySQL 的一张表使用哪种存储引擎可以**单独指定**，常见引擎包括：**InnoDB**（自 MySQL **5.5.5** 起的默认引擎，支持事务 ACID、行级锁、MVCC、外键和崩溃恢复，是绝大多数 OLTP 业务唯一推荐）、**MyISAM**（早期默认引擎，不支持事务和外键，表级锁，索引与数据分离，现已很少在新业务中使用）、**MEMORY**（数据存内存，重启丢失，支持 HASH 索引）、**Archive**（高压缩归档存储，只支持 INSERT 和 SELECT）、**CSV**、**BLACKHOLE**（黑洞引擎，写入直接丢弃，常用于特定主从复制过滤场景）以及集群专用的 **NDB** 等。核心选型原则一句话：**现代生产环境业务表无脑选 InnoDB，只有在离线归档、特殊临时计算或遗留只读静态场景才考虑其他引擎。**

## 底层原理 / 机制

### 1. 插件式引擎架构与接口约定

MySQL Server 层本身不直接读写数据文件，而是通过定义好的 `handlerton`（引擎句柄接口）和 `handler`（表操作接口，如 `ha_open`、`index_read`、`rnd_pos`、`external_lock`、`write_row` 等）把执行器请求转发给具体引擎。这种设计让 InnoDB 能在自己内部维护一套完整的 Buffer Pool、redo log、undo log、事务管理器（`trx_sys`）和锁系统（`lock_sys`），而不依赖 MyISAM 那套机制。

### 2. InnoDB：事务型引擎的标杆

- **ACID 事务与 MVCC**：通过 undo log 构建 Read View 实现非锁定一致性读（快照读），支持 READ COMMITTED、REPEATABLE READ（默认）等隔离级别，通过 redo log + 两阶段提交实现 crash-safe，崩溃重启后能自动恢复未刷盘的脏页并回滚未提交事务。
- **行级锁与间隙锁**：锁直接挂在索引记录上（而不是数据行地址上），高并发写同一表不同记录时互不阻塞；配合 Next-Key Lock 在 RR 隔离级别下解决幻读问题。
- **聚簇索引（Index-Organized Table）**：数据文件（`ibd` 表空间文件）本身就是按主键组织的 B+ 树，主键查找直达数据页；二级索引叶子节点存主键值，支持回表与覆盖索引。
- **外键支持**：引擎内部维护外键约束检查（加共享锁/排他锁防止父表被引用记录被删）。
- **Buffer Pool 缓存**：以 16KB 页为单位缓存数据和索引，并缓存变更缓冲（Change Buffer）和自适应哈希索引，支持预读和后台异步刷脏。

### 3. MyISAM：非事务型引擎的遗留代表

- **文件物理结构**：一张 MyISAM 表对应三个文件——`.frm`（早期存表结构，MySQL 8.0 改为 SDI 数据字典序列化在表中）`.MYD`（MYData，存实际数据行）和 `.MYI`（MYIndex，存所有 B+ 树索引）。它的索引是**非聚簇的堆表索引**，叶子节点存的是**数据行在 `.MYD` 文件中的物理偏移地址（Offset）**，主键索引和普通二级索引地位平等，找到偏移地址后直接 seek 到数据文件读行，因此没有 InnoDB 那种“主键太长拖累所有二级索引”的回表概念。
- **表级锁**：写操作锁定整张表，读写互斥严重（写锁会阻塞其他写和读）。支持**并发插入（Concurrent Insert）**特性：当表尾没有空洞时，允许在表尾追加 INSERT 的同时其他连接执行 SELECT，但一旦表中间有 DELETE 空洞则并发插入受限。
- **无事务与弱崩溃恢复**：不支持 rollback、commit 和 MVCC，直接写数据文件；断电或宕机极易导致 `.MYI` 索引文件损坏，需要 `REPAIR TABLE` 修复（`myisam_recover_options` 参数可开启启动自动恢复，但不能替代事务安全）。
- **统计信息特点**：MyISAM 在表头持久化了精确的总行数，因此不带 `WHERE` 的 `SELECT COUNT(*)` 直接读计数器瞬间返回（但有事务或带条件的 COUNT 一样要扫描）；InnoDB 因为要维护 MVCC 快照可见性，任何 `COUNT(*)` 都必须实际扫描可见行。

### 4. 其他特殊用途引擎

- **MEMORY（旧称 HEAP）**：所有数据存放在 RAM 中，使用固定长度记录格式（`VARCHAR` 在内存表中也按定长上限分配空间，浪费内存），默认索引是 **HASH 索引**（也支持 BTREE）。重启后表结构保留但**数据全部清空**。大小受 `max_heap_table_size` 限制（会话临时修改只影响新创建的表）。适合极热的小型字典映射或会话级临时计算，但生产上大多已被 Redis 或应用内本地缓存替代。注意区分 MySQL 内部临时表引擎（8.0 默认 `TempTable`）和用户显式创建的 MEMORY 表。
- **Archive**：使用 zlib 压缩算法压缩存储数据，只有极少索引（通常仅自增主键，或部分版本支持受限索引），**只允许 `INSERT` 和 `SELECT`，不支持 `UPDATE` 和 `DELETE`**（删除/更新需求需通过归档分区或外部脚本搬运实现）。压缩比高，适合日志归档、合规审计留痕等只追加不修改的冷数据场景，但查询分析能力极弱。
- **BLACKHOLE**：写入任何数据都成功但不保存（像 `/dev/null`），主要用于级联主从复制中的“中转过滤库”——中转库只转发 binlog（通过配置 `log_slave_updates` 或过滤规则 `binlog-do-db`/`replicate-ignore-table`）而不存业务数据，节省存储。
- **CSV**：把数据存成标准逗号分隔文本文件，不支持索引和事务，主要用于与外部程序交换数据或临时导入导出。
- **FEDERATED**：访问远端 MySQL 服务器上的表（本地只建映射表不存数据），默认未启用，跨库查询性能和故障隔离差，生产慎用。

## 关键对比或 SQL 示例

| 特性维度 | InnoDB | MyISAM | MEMORY | Archive |
| --- | --- | --- | --- | --- |
| 事务 ACID | 支持（完整提交/回滚） | 不支持 | 不支持（非持久） | 不支持 |
| 锁粒度 | 行级锁 / 间隙锁（基于索引） | 表级锁 | 表级锁 | 表级锁（行插入扩展） |
| MVCC 多版本并发读 | 支持 | 不支持 | 不支持 | 不支持 |
| 外键约束 | 支持 | 不支持 | 不支持 | 不支持 |
| 索引组织方式 | 聚簇索引（叶子存完整行） | 非聚簇索引（叶子存数据偏移量） | HASH 或 BTREE | 极弱索引支持 |
| 数据持久性 | 持久化（redo/undo + 刷盘） | 持久化（无事务安全） | 内存易失（重启清空） | 持久化（zlib 压缩） |
| 崩溃恢复能力 | 强（自动 crash recovery） | 弱（易损坏，需 repair） | 数据直接丢失 | 一般 |
| 适用场景 | 99% 互联网 OLTP 业务 | 遗留只读库、纯离线查询 | 临时映射表 | 冷日志归档存储 |

```sql
-- 查看当前 MySQL 实例支持的所有存储引擎及其状态
SHOW ENGINES;

-- 查看具体数据库中每张表使用的存储引擎（表多时比 SHOW TABLE STATUS 更清晰）
SELECT TABLE_NAME, ENGINE, TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE();

-- 建表指定引擎
CREATE TABLE demo_myisam (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(50)
) ENGINE = MyISAM;

-- 修改表引擎（注意：大表执行 ALTER ENGINE 会重建整表、拷贝数据并长时间持有锁，需低峰期或用 pt-osc / gh-ost）
ALTER TABLE demo_myisam ENGINE = InnoDB;

-- 查看默认存储引擎参数（8.0 默认 InnoDB）
SHOW VARIABLES LIKE 'default_storage_engine';
```

## 面试高频追问与避坑点

1. **InnoDB 和 MyISAM 的核心区别一句话总结？** InnoDB 支持事务、行级锁和外键，采用聚簇索引且具备崩溃恢复能力；MyISAM 不支持事务和外键、使用表级锁、非聚簇索引，查询计数快但写入并发差。面试后再补充一句：MyISAM 官方自 5.5 起已不再是默认引擎，新项目不应选用。
2. **MyISAM 的 COUNT(*) 真的比 InnoDB 快很多吗？** 仅对**不带 WHERE 条件的全表 COUNT(*)** 成立。MyISAM 直接读保存的计数器；InnoDB 因为不同事务隔离级别下“未提交的行对其他事务不可见”，COUNT(*) 必须扫描索引或表计算可见行数（当然 InnoDB 优化器会选最小的二级索引来扫描，而不是扫聚簇索引）。一旦带上 `WHERE` 条件，两者都得按条件扫描过滤，差别没那么玄乎。
3. **InnoDB 的表级锁在哪里用到？** 别误以为 InnoDB 只有行锁。执行 `LOCK TABLES t WRITE`、DDL（如 `ALTER TABLE` 的元数据锁 MDL，以及特殊引擎层面的表锁）、`SELECT ... LOCK IN SHARE MODE` 或事务更新时的意向锁（IS/IX，表级意向锁）都涉及表级锁概念；日常 DML 行锁是 InnoDB 的主力，意向锁则是为了在多粒度锁协议中快速判断表级冲突。
4. **MEMORY 引擎的 VARCHAR 真的是定长存储吗？** 是的。MEMORY 引擎不支持真正的变长行存储，建表写 `VARCHAR(255)` 在底层会按接近 255 字符的最大宽度预留槽位（考虑字符集字节数），因此用 MEMORY 存长文本非常浪费内存，这也是它被 Redis Hash/数据结构替代的原因之一。
5. **不同存储引擎之间能做跨引擎 JOIN 吗？** 能，因为 JOIN 算法在 MySQL Server 层执行器完成。但风险很大：跨引擎表无法共享事务一致性（InnoDB 回滚了，MyISAM 表上的写入不会回滚！），且在 InnoDB 表中引用了 MyISAM 父表也无法建外键。所以事务敏感的表必须统一为 InnoDB。
