---
title: "MySQL 的 Change Buffer 是什么？它有什么作用？"
order: 4
difficulty: "中等"
frequency: "中频"
summary: "深入剖析 InnoDB Change Buffer 对非唯一二级索引写操作的缓冲合并原理与适用边界。"
---

## 核心结论

Change Buffer（变更缓冲区）是 InnoDB 专为**非唯一二级索引（Non-unique Secondary Index）**设计的写优化机制。当对表执行 INSERT、DELETE（删除标记）或 UPDATE 操作且涉及的二级索引页**不在 Buffer Pool 内存中**时，InnoDB 不会立即从磁盘读取该索引页去修改，而是先把“要对哪一页做什么变更”记录到 Change Buffer 中，随后直接返回继续执行；等未来某次查询真正读取该二级索引页（把页加载进 Buffer Pool）或后台线程触发合并（Merge）时，再把缓存的变更批量应用到数据页上。它的核心价值是：**把对非唯一二级索引的多次随机磁盘读写，合并成一次按页读入内存后的批量内存修改，大幅降低写放大的随机 I/O 次数**。Change Buffer 属于 Buffer Pool 的一部分，同时有磁盘持久化副本存放在系统表空间（ibdata）中，保证宕机不丢失。

## 底层原理 / 机制

### 1. 为什么只能作用于非唯一二级索引？

这是面试官最爱追问的根本问题。原因有两条，缺一不可：

- **唯一性约束无法延迟校验**：唯一索引（包括主键）必须保证键值绝对不重复。插入一条记录时，InnoDB 必须立刻知道磁盘上的索引页里是否已存在相同的 key。如果索引页不在内存中，就必须立刻读盘检查，既然已经把页读进内存了，顺手改掉即可，没必要再缓冲。非唯一索引允许值重复，无需立即读盘验证唯一性，天然适合“先记账、后合并”。
- **聚簇索引与覆盖索引自身的特殊性**：聚簇索引的叶子节点就是完整行记录，写入时必须确定行在主键序中的位置并处理页分裂、自增主键等逻辑，不适合简单延后合并；而普通非唯一二级索引的插入位置相对独立，记录变更只需记录主键值，合并时重放幂等或带版本判断的变更即可。

注意：对于 `INSERT ... ON DUPLICATE KEY UPDATE` 或显式依赖唯一冲突检测的批量写入，索引必须检查唯一性，Change Buffer 无法发挥缓存插入的作用。

### 2. Change Buffer 的结构与三种操作

早期 MySQL 只有 **Insert Buffer**，只缓冲插入；后来扩展为 **Change Buffer**，统一管理三类变更：

- **Insert Buffer**：缓存非唯一二级索引的插入记录；
- **Delete Buffer（删除缓冲）**：InnoDB 删除记录通常不是立刻物理删除，而是设置删除标记（delete mark），这部分“打删除标记”的变更被缓冲；
- **Purge Buffer（清理缓冲）**：事务提交后由 purge 线程清理已确认无任何 MVCC 快照引用的旧版本记录（purge 阶段真正物理清除二级索引项）。

一条普通 `UPDATE` 在非唯一二级索引上会被拆成“旧索引项打删除标记 + 新索引项插入”两步，因此同样可以享受 Change Buffer 的合并加速（前提是索引页不在内存且非唯一）。

### 3. 持久化与崩溃恢复

Change Buffer 本身保存在 **Buffer Pool** 中加速访问，但它的内容同时以页的形式持久化在**系统表空间（ibdata）**的 Change Buffer B+ 树里，并且每次写入 Change Buffer 的修改都会记录 **redo log**。这意味着数据库宕机重启后，虽然还没来得及合并进二级索引页，但 Change Buffer 中的“账单”不会丢，重启后可以继续完成合并，数据不会因此不一致。

### 4. 合并（Merge）触发时机

缓冲的变更不会无限期滞留，触发合并的典型场景包括：

1. **查询读取二级索引页**：页被读入 Buffer Pool 时，InnoDB 会先检查 Change Buffer 里有没有该页的未合并记录，若有则先应用变更，确保查询读到的是最新索引视图；
2. **后台线程定期合并**：InnoDB 后台 master 线程 / 后台合并线程会根据当前数据库空闲程度、系统负载以及 Change Buffer 中的数据量，主动挑出一些页做后台 merge。实例重启后或大批量导入后，后台也会积极消化积压；
3. **Change Buffer 空间不足**：当占用达到上限时，新写入可能被迫直接读盘修改索引页或等待合并腾出空间。

合并时同一个二级索引页可能积攒了几十上百条变更，InnoDB 把它们一次性应用到内存页上，之后只需按正常 WAL 流程写 redo log，未来由刷脏线程统一刷回磁盘，从而把“N 次随机读 + N 次随机写”压缩为“1 次读 + 批量内存更新”。

### 5. 关键控制参数

- `innodb_change_buffering`：控制启用哪些缓冲，可选值有 `none`、`inserts`、`deletes`、`changes`（inserts+deletes）、`purges`、`all`（默认 `all`）。
- `innodb_change_buffer_max_size`：允许 Change Buffer 占用的最大比例（以 Buffer Pool 总页数百分比计，默认 25，即 25%，可配置上限 50）。

## 关键对比或 SQL 示例

| 维度 | 普通非唯一二级索引（开 Change Buffer） | 唯一索引 / 主键 | 内存中的二级索引页 |
| --- | --- | --- | --- |
| 插入/删除时是否立即读盘 | 否（页不在内存时先记账） | 是（需立即校验唯一性或定位行） | 否（页已在 Buffer Pool 直接改） |
| 是否使用 Change Buffer | 是 | 否 | 否（直接改内存页） |
| 写入吞吐 | 高（减少随机磁盘 I/O） | 受磁盘随机 I/O 限制较大 | 极高（纯内存操作） |
| 对后续查询的影响 | 可能触发同步合并导致首次读变慢 | 无延迟合并开销 | 直接命中最新索引数据 |
| 适用业务场景 | 写多读少、非唯一二级索引多的表（日志、流水） | 严格唯一性约束表 | 热数据表（页常驻内存） |

```sql
-- 查看 Change Buffer 当前配置
SHOW VARIABLES LIKE 'innodb_change_buffering';
SHOW VARIABLES LIKE 'innodb_change_buffer_max_size';

-- 关闭 Change Buffer（例如批量导入或特定写敏感测试场景临时评估）
SET GLOBAL innodb_change_buffering = 'none';
-- 恢复默认配置
SET GLOBAL innodb_change_buffering = 'all';

-- 通过 information_schema 查看 InnoDB 系统表空间中的 Change Buffer 占用（部分版本视图）
SELECT * FROM information_schema.INNODB_SYS_TABLES
WHERE NAME LIKE 'innodb_change_buffer%';

-- 批量插入非唯一索引列多的表时，Change Buffer 收益明显
CREATE TABLE order_log (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_no VARCHAR(32) NOT NULL,       -- 若是普通非唯一索引，写优化明显
    status TINYINT NOT NULL,
    create_time DATETIME NOT NULL,
    KEY idx_status (status),             -- 普通非唯一索引，低基数列写缓冲收益显著
    KEY idx_create_time (create_time)
) ENGINE = InnoDB;
```

## 面试高频追问与避坑点

1. **Change Buffer 和 redo log 是一回事吗？** 完全不是。redo log 是物理日志，用于**宕机崩溃恢复**（crash recovery），恢复的是数据页/索引页在磁盘上的持久性，顺序追加写；Change Buffer 是**写性能优化机制**，改变的是“何时把修改真正应用到非唯一二级索引页”的时序。即使开了 redo log，普通更新依然要读页修改；有了 Change Buffer 才可以延迟读页修改。而且 Change Buffer 本身也要写 redo log 来保证自己的持久性。
2. **Change Buffer 和 Buffer Pool 的关系？** Change Buffer 的活跃部分存放在 Buffer Pool 的预留区域里（受 `innodb_change_buffer_max_size` 限制），会与热数据页争抢 Buffer Pool 内存；持久化副本在系统表空间。合并后的脏页同样靠 redo log + Checkpoint 刷盘保证 crash-safe。
3. **为什么写多读少、读多写少对 Change Buffer 的评价不同？** 写多读少时，大量索引页尚未被查询加载进内存，变更堆积后被合并或未来一次合并，收益最大；读多写少时，索引页很快被读进内存（下次修改直接改内存页），且查询时如果撞上大量未合并变更的**同步合并**，反而可能拉长查询响应时间。
4. **主键 ID 自增对 Change Buffer 意味着什么？** 聚簇索引自增主键插入基本按末尾顺序追加，顺序写很快；真正的随机写放大主要来自大量无序分布的**普通二级索引**（如状态列、随机业务标签列）的维护，这正是 Change Buffer 发力的位置。
5. **Change Buffer 能加速 DELETE 和 UPDATE 的所有场景吗？** 只有当目标二级索引页不在内存中、且索引是非唯一时才可以缓冲。若 UPDATE 频繁修改的列本身就包含索引列且该索引是唯一索引，则该索引无法使用 Change Buffer；若行更新不触碰某些二级索引列，则这些索引根本无需变更。
