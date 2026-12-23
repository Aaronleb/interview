---
title: "MySQL 中 InnoDB 存储引擎与 MyISAM 存储引擎的区别是什么？"
order: 70
difficulty: "中等"
frequency: "高频"
summary: "对比 InnoDB 与 MyISAM 在事务、锁粒度、崩溃恢复、索引结构与适用场景的差异。"
---

## 核心结论

InnoDB 与 MyISAM 是 MySQL 两大经典存储引擎，二者的根本分野在于**“面向高并发事务处理” vs “早期简单的非事务只读表”**。InnoDB 自 **MySQL 5.5.5 起成为默认存储引擎**（5.5 之前默认是 MyISAM），它支持 ACID 事务、行级锁（Row-level Locking）、MVCC 多版本并发控制、外键约束和基于 redo log 的崩溃恢复；而 MyISAM 不支持事务和外键，只支持表级锁（Table-level Locking），没有真正的行级锁和崩溃恢复日志，一旦宕机极易出现表文件损坏（`Table is marked as crashed`）且修复耗时漫长。在现代 MySQL（尤其 MySQL 8.0）生产环境中，**几乎所有业务表都应使用 InnoDB**；MyISAM 仅偶尔在纯静态、极高频全表扫描只读且不介意锁粒度的遗留小场景中被提及（连全文索引这个曾经的 MyISAM 专属优势，也在 MySQL 5.6.4 后被 InnoDB 原生支持，MySQL 8.0 后 MyISAM 更无立足之地）。

## 底层原理 / 机制

### 1. 事务支持与 ACID 保证

- **InnoDB**：完整的 ACID 实现。通过 **undo log** 实现事务回滚（原子性 A）和 MVCC（隔离性 I 的快照读部分）；通过 **redo log**（WAL 预写日志机制）实现崩溃恢复（持久性 D），事务提交刷 redo 后即可确保宕机不丢；通过锁与 MVCC 配合处理隔离级别（支持 RC、RR、SERIALIZABLE、RU，默认 RR）。InnoDB 也支持 `SAVEPOINT` 部分回滚、XA 分布式事务（虽然性能较差）、两阶段提交与 binlog 协同。
- **MyISAM**：**完全不支持事务**。执行 `BEGIN` 后执行 MyISAM 表的 INSERT/UPDATE/DELETE 会立即生效，执行 `ROLLBACK` 根本回滚不了（不报错，只是静默忽略回滚，极其危险，很多新手误以为开启事务就安全了，混用 InnoDB 和 MyISAM 表做事务测试时经常出现一半回滚一半没回滚的脏数据）。同样不支持外键约束（`FOREIGN KEY` 声明在 MyISAM 表上会被静默忽略——注意 MySQL 某些版本建表带外键到 MyISAM 表上不会报错而是忽略，这是大坑）。

### 2. 锁粒度与并发能力

- **InnoDB 行级锁（实际锁在索引上）**：InnoDB 的行锁是**加在索引记录上的**（如果没有索引或没用上索引，会扫描聚簇索引并对扫描到的记录加锁，效果上退化为锁全表）。只锁定匹配的行，不同事务修改不同行的数据可以并行执行，读写并发极高（MVCC 快照读不加锁不阻塞写，写不阻塞普通快照读）。锁类型细分为共享读锁（S）、排他写锁（X）、意向锁（IS/IX）、记录锁（Record Lock）、间隙锁（Gap Lock）、临键锁（Next-Key Lock）等。
- **MyISAM 表级锁（Table Lock）**：任何写操作（INSERT/UPDATE/DELETE）都会先获取整张表的**排他写锁（WRITE LOCK）**，其他读和写全部排队阻塞；读操作获取表级**共享读锁（READ LOCK）**，多个读可以并发，但读与写互斥。即使只改表里一行数据，也会锁住整张表，导致高并发写场景吞吐量极差，还容易出现读写饥饿（默认写锁优先级高于读锁，MyISAM 写请求会插队阻塞后续读请求，可通过 `low_priority_updates` 或 `concurrent_insert` 参数做有限缓解）。虽然 MyISAM 有 `concurrent_insert`（并发插入：当表没有删除空洞时在文件末尾并发追加插入而不阻塞读），但更新和删除依然是整表阻塞，远不能与现代 MVCC 相提并论。

### 3. 崩溃恢复与数据可靠性

- **InnoDB**：采用 Buffer Pool 缓存页 + redo log（循环写）+ undo log + 双写缓冲（Doublewrite Buffer）机制。宕机重启时自动进行崩溃恢复（前滚已提交 redo + 回滚未提交事务），数据一致性有坚实保障。
- **MyISAM**：**没有 redo log / undo log，也不使用事务性 Buffer Pool**（MyISAM 的数据页靠操作系统文件缓存 OS Page Cache 读写，它自己只缓存索引块——通过 `key_buffer_size` 维护 Key Cache 索引键块缓存）。数据直接写数据文件 `.MYD`，索引写 `.MYI`。在写入过程中如果数据库进程崩溃或机器断电，极大概率造成数据文件和索引文件不一致，表状态损坏。重启后需要执行 `REPAIR TABLE`（修复时可能重建整张表或修复 `.MYI` 索引文件，大表修复耗时极长）甚至使用 `myisamchk` 工具离线修复，期间表不可用，还可能丢失最后几条未刷盘的记录。

### 4. 索引数据结构与存储方式

两者都用 B+ 树作为索引，但**聚簇方式完全不同**：

- **InnoDB（聚簇索引 IOT，Index-Organized Table）**：
  - **聚簇索引（Clustered Index）**：叶子节点直接存放**完整的行数据**。优先使用用户定义的主键；没有显式主键则选第一个非空唯一索引；都没有则 InnoDB 自动生成一个 **6 字节隐藏的 `ROW_ID`**（DB_ROW_ID）作为聚簇键。表数据本身按主键物理有序组织。
  - **二级索引（Secondary Index）**：叶子节点存放的是**索引列的值 + 对应行的主键值（Primary Key）**。因此二级索引查到键值后，如果查询字段不在二级索引里，必须拿主键再去聚簇索引查一次完整记录——这就叫**回表（Bookmark Lookup）**。所以 InnoDB 二级索引叶子的“数据指针”是主键值，主键太长会导致所有二级索引膨胀。
- **MyISAM（堆表 Heap-like / 非聚簇组织）**：
  - 数据按插入顺序存放在独立的数据文件 **`.MYD`** 中（行格式支持固定长度 FIXED、动态 DYNAMIC、压缩 COMPRESSED，行位置用文件偏移量 Row Offset 标识）。
  - **主键索引和普通二级索引没有任何本质区别**，都是普通的 B+ 树非聚簇索引，存储在 `.MYI` 索引文件中，**叶子节点保存的是指向数据文件中该行物理偏移位置（offset）的指针（或动态行号映射）**。
  - 因此 MyISAM **没有“回表查聚簇索引”的概念，也不区分主键索引和二级索引的数据查找路径**——查任何非覆盖索引都是：先在 `.MYI` 的 B+ 树里找到偏移量，再直接去 `.MYD` 文件按偏移读取记录（属于“二次查找/回数据文件”，但路径固定不依赖主键宽度）。主键设为自增与否对 MyISAM 二级索引大小无影响。
- **文件组成对比**：
  - MyISAM 每张表物理上对应三个文件：`.frm`（表结构定义文件，MySQL 8.0 移除 .frm 统一存数据字典，MyISAM 在 8.0 仅剩 `.MYD` 和 `.MYI` 数据/索引文件，8.0 把元数据放 mysql.ibd 数据字典里）、`.MYD`（数据文件）、`.MYI`（索引文件），可以单独拷贝文件移动表（跨机器同平台有时可用 `ALTER TABLE ... DISCARD/IMPORT TABLESPACE` 或 MyISAM 直接拷贝文件的特性）。
  - InnoDB 独立表空间文件 `.ibd`（每个表一个，受 `innodb_file_per_table=ON` 控制，现版本默认 ON）存数据和索引；表结构在 5.7 用 `.frm`，8.0 统一存入 InnoDB 系统表空间 `mysql.ibd` 数据字典；redo log 在 `ib_logfile*`（8.0.30 前）或 `#innodb_redo` 目录下。

### 5. COUNT(*) 性能与统计信息差异（高频考点）

- **MyISAM 的 `COUNT(*)` 极快**：MyISAM 在表元信息里**实时维护了一个精确的行数计数器**（只在没有 `WHERE` 条件、不带事务回滚快照的纯 `SELECT COUNT(*) FROM t` 时直接返回这个计数）。因为不需要扫描任何数据页，毫秒级返回。
- **InnoDB 的 `COUNT(*)` 相对慢**：由于 MVCC 多版本机制，不同事务同一时刻看到表里的行数可能不同（事务 A 未提交的插入，事务 B 看不见），InnoDB 无法维护一个全局精确行数计数器。执行 `SELECT COUNT(*) FROM t`（无 WHERE）时，InnoDB 优化器会选择扫描**最小的那个二级索引树**（通常选体积最小的索引，主键太宽时非空普通索引更短）来统计所有行（`Using index` 覆盖索引扫描），表有几千万行时也要扫几千万个索引项，耗时几秒到几十秒。
- **注意**：`SHOW TABLE STATUS` 或 `information_schema.TABLES` 里的 `TABLE_ROWS` 对 InnoDB 是**随机抽样估算值**，误差可能达 40%~50%，对 MyISAM 才是精确值；千万别把 InnoDB 的 `TABLE_ROWS` 当精确分页总数用。MyISAM 的 `COUNT(*) WHERE col=...` 同样要扫描过滤，并不比 InnoDB 快多少。

### 6. 其他特性差异

- **全文索引（Full-Text Index）**：早期只有 MyISAM 支持全文索引，InnoDB 从 **MySQL 5.6.4** 起支持 InnoDB 全文索引（内部用倒排索引+辅助表 FT auxiliary tables 实现，中文分词需配合 ngram 分词插件，MySQL 5.7.6+ 内置 ngram parser）。所以“全文检索选 MyISAM”已经是过时论点，生产全文检索更推荐 Elasticsearch。
- **AUTO_INCREMENT 自增锁**：InnoDB 自增值持久化在数据字典/表状态里，重启不会丢（8.0 修复了 5.7 重启自增值回退重用的经典 bug！5.7 及以前 InnoDB 重启后自增值取 `max(id)+1` 重算，若删了最大行重启后自增 ID 会回退复用旧值；8.0 把自增值写入 redo log 持久化，重启不回退）。MyISAM 自增锁为表级锁且锁持有到语句结束，InnoDB 默认 `innodb_autoinc_lock_mode=2`（交错模式 interleaved，8.0 默认）批量插入并发分配自增值性能更好。
- **压缩表**：MyISAM 支持 `myisampack` 压缩只读表（压缩后表只读不可写），InnoDB 支持透明页压缩（`ROW_FORMAT=COMPRESSED` 与透明页压缩 `innodb_compression` 等特性），业务上用 InnoDB 压缩或归档存储即可。
- **外键约束**：InnoDB 原生支持外键（CASCADE 级联等，但互联网高并发系统为解耦和性能常禁用外键改用应用层逻辑保证，而不是因为引擎不支持）；MyISAM 不支持。

## 关键对比或 SQL 示例

| 对比维度 | InnoDB | MyISAM |
| --- | --- | --- |
| 是否默认引擎 | MySQL 5.5.5+ 默认存储引擎 | 5.5 之前默认，现已被边缘化 |
| 事务支持 | 完整 ACID 事务、SAVEPOINT、XA | 不支持事务（ROLLBACK 无效） |
| 锁机制 | 行级锁（基于索引）、间隙锁/Next-Key Lock、意向锁 | 表级锁（表共享读锁/排他写锁），写阻塞全表 |
| MVCC 多版本并发 | 支持（undo 版本链 + Read View） | 不支持 |
| 崩溃恢复 | 自动崩溃恢复（redo log + undo log + 双写缓冲） | 无事务日志，宕机易表损坏需 REPAIR |
| 外键支持 | 支持 | 不支持 |
| 索引与数据组织 | 聚簇索引（叶子存整行），二级索引叶子存主键（需回表） | 数据存 `.MYD`，索引存 `.MYI`（叶子存文件偏移量），索引结构无本质区别 |
| 缓存机制 | 独立 Buffer Pool 缓存数据页和索引页 | 仅 Key Cache 缓存索引块，数据依赖 OS 文件缓存 |
| `COUNT(*)` 无 WHERE | 需扫最小索引统计，大表较慢（受 MVCC 影响） | 有精确行数元数据，O(1) 瞬间返回 |
| 物理文件（5.7） | `.ibd`（+ `.frm`） | `.frm` + `.MYD`（数据） + `.MYI`（索引） |
| 适用场景 | 几乎所有 OLTP 在线事务业务（默认首选） | 纯静态只读、极低写入、无需事务的历史遗留表 |

```sql
-- 1. 查看当前默认存储引擎与各引擎支持情况
SHOW VARIABLES LIKE 'default_storage_engine';
SHOW ENGINES;

-- 2. 查看某表的存储引擎、行格式、自增当前值、估算行数
SHOW TABLE STATUS LIKE 'orders'\G
SELECT ENGINE, TABLE_ROWS, AUTO_INCREMENT
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders';

-- 3. 建表显式指定 InnoDB 引擎与 utf8mb4 字符集（推荐生产标准写法）
CREATE TABLE orders_innodb (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_no VARCHAR(32) NOT NULL UNIQUE,
    amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    status TINYINT NOT NULL DEFAULT 0
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

-- 4. 把 MyISAM 老表在线转换为 InnoDB（大表注意锁表与磁盘空间开销，建议低峰期或 pt-online-schema-change）
ALTER TABLE legacy_table ENGINE = InnoDB;

-- 5. 验证 InnoDB 事务回滚 vs MyISAM 不回滚
START TRANSACTION;
INSERT INTO orders_innodb (order_no, amount) VALUES ('T2026001', 100.00);
ROLLBACK; -- InnoDB 中这条数据不会留下

-- 6. 验证二级索引回表 vs 覆盖索引（EXPLAIN Extra 区别）
EXPLAIN SELECT * FROM orders_innodb WHERE status = 1;       -- 若回表且数据量大优化器可能全扫
EXPLAIN SELECT id, status FROM orders_innodb WHERE status = 1; -- Using where / Using index 覆盖场景
```

## 面试高频追问与避坑点

1. **“InnoDB 一定走行锁吗？”——经典陷阱！** 错！InnoDB 的行锁是**加在索引项上的**。如果 UPDATE 语句的 WHERE 条件列**没有索引**（或索引失效导致全表扫描），InnoDB 会扫描聚簇索引（全表）并给扫到的每一行记录加锁（在 RR 下甚至加 Next-Key Lock 直到 supremum 记录），**效果等同于锁全表**！只有 WHERE 条件走索引精确定位时才是真正的细粒度行锁。这点是 InnoDB 行锁原理最高频的面试题。
2. **为什么 InnoDB 不建议主键用 UUID 或过长字符串，而推荐自增整数？** 因为 InnoDB 二级索引叶子节点存的是主键值。主键如果是一个 36 字节 UUID，一张有 5 个二级索引的表，每个二级索引每一项都要多带 35 字节以上，索引体积成倍膨胀、缓存效率降低；而且无序 UUID 插入聚簇索引会导致频繁的页分裂和随机写，把刚插入的数据从热页挤走，降低 Buffer Pool 命中率，删除/插入还容易产生页碎片。自增主键顺序往右追加，页分裂少、二级索引紧凑（MySQL 8.0 可用 `UUID_TO_BIN(uuid, 1)` 转 BINARY(16) 保序 UUID 作为折中方案）。
3. **MyISAM 真的没有回表吗？** 术语上“回表（回聚簇索引）”是 InnoDB 二级索引找主键再回聚簇树的专属概念。MyISAM 非覆盖索引也是两步：先查 `.MYI` 索引树拿到行偏移，再去 `.MYD` 数据文件读行内容。只是它不经过聚簇索引树，数据定位是物理文件偏移，且主键索引与二级索引结构完全相同。
4. **MySQL 8.0 中还能用 MyISAM 吗？数据字典也改成 InnoDB 了对 MyISAM 有什么影响？** MySQL 8.0 本身还能建 MyISAM 表，但 8.0 把数据字典从 `.frm` 文件改成了存放在 `mysql` 表空间（InnoDB 引擎）里的数据字典表，系统表（如 `mysql.user`）也全部改成了 InnoDB（5.7 很多 mysql 系统库表还是 MyISAM）。同时很多 InnoDB 新特性依赖数据字典。生产上 MyISAM 基本只存在兼容性遗留库中。
5. **把 MyISAM 转成 InnoDB 要注意什么？** 转引擎前检查：原表是否有外键声明（MyISAM 忽略的外键转 InnoDB 时会真正生效导致 ALTER 失败，若约束数据不干净会报错）；是否有全文索引或空间索引（SPATIAL）的特殊兼容性；自增列定义位置（MyISAM 允许自增列放在联合索引非第一列的某些奇怪位置，InnoDB 要求自增列必须是某个索引的第一列）；以及 `ALTER TABLE ... ENGINE=InnoDB` 会重建整张表并复制所有数据，大表执行务必在从库先测并评估磁盘临时空间（至少需要 2 倍表空间空闲磁盘）。