---
title: "什么是数据库的逻辑删除？数据库的物理删除和逻辑删除有什么区别？"
order: 72
difficulty: "简单"
frequency: "高频"
summary: "对比逻辑删除与物理删除的实现差异、空间回收机制及对唯一索引与查询的影响。"
---

## 核心结论

**逻辑删除（软删除，Soft Delete）**并不是真正从数据表中移除记录，而是通过更新一个标记字段（如 `is_deleted`、`deleted_at`、`status`）来标识该记录“已删除、业务上不可见”。**物理删除（硬删除，Hard Delete）**则是执行 `DELETE FROM ...` 语句，真正将记录从数据库表中删除（InnoDB 内部首先打删除标记 `delete mark`，随后由后台 purge 线程清理）。

两者的根本区别在于：**数据是否仍然物理存在于表中**。逻辑删除以“保留历史数据、支持审计回溯与误删恢复、实现简单恢复”为优势，代价是数据量膨胀、所有查询都要额外带上过滤条件、容易给唯一索引和分页统计带来坑点；物理删除则以数据干净、表体积可控、查询条件直观为优势，但数据一旦删除就难以直接找回，需要依赖备份或 binlog 闪回恢复。

## 底层原理 / 机制

### 1. 逻辑删除的本质与实现方式

逻辑删除在 SQL 层面就是一条 `UPDATE` 语句，常见设计有两种：

- **布尔/状态标记法**：如 `is_deleted TINYINT NOT NULL DEFAULT 0`（0 未删，1 已删）。优点是直观；缺点是同一行只能表达一次删除状态，做复合唯一索引时需要特殊设计（下文详述）。
- **时间戳标记法**：如 `deleted_at DATETIME NULL DEFAULT NULL`（NULL 表示未删除，非 NULL 表示删除时间）。优点是既记录了“是否删除”又记录了“何时删除”，便于审计和排查；缺点是 `IS NULL` 与 `IS NOT NULL` 组合进联合索引时同样要规划好索引列位置。

执行逻辑删除还会同时触发 `UPDATE` 的 InnoDB 机制：生成 undo log（用于事务回滚和 MVCC 旧版本构造）、写 redo log（保证持久性）、提交后写 binlog（用于主从复制和数据同步）。如果 binlog 是 ROW 格式，下游监听 binlog 的同步链路（如 Canal、Debezium）收到的会是一条 `UPDATE` 事件，而不是 `DELETE` 事件——**这点在数据同步到数仓、搜索引擎或缓存时极其关键**，下游必须把 `is_deleted = 1` 的更新转换成对应的删除或失效动作。

### 2. 物理删除在 InnoDB 中的真实过程

执行 `DELETE` 并不意味着记录立刻从磁盘 B+ 树叶节点中抹掉：

1. InnoDB 先在聚簇索引记录上设置 **delete mark（删除标记）**，同时写 undo log 与 redo log，此时其他未提交事务通过 MVCC 快照仍可能看到旧版本。
2. 等事务提交、且没有任何活跃 Read View 需要引用该行旧版本时，由后台 **purge 线程**执行真正的物理清理，释放记录占用的链表空间并清理对应的二级索引项。
3. 被清理后留下的空间会被标记为可重用（页内空闲空间），后续新插入记录可以复用，但**表文件（ibd）在磁盘上的体积不会自动缩小**（除整页变空被释放合并等情况外，高水位线依然存在）。若要收缩表空间需 `OPTIMIZE TABLE` 或重建表（会带来锁与 I/O 开销）。如果开启 `innodb_file_per_table` 且为独立表空间，截断清空大量数据更推荐分批物理删除或分区表 `DROP PARTITION` 瞬时释放分区文件。

### 3. 唯一索引与逻辑删除的经典冲突

这是逻辑删除最容易踩坑的地方。假设 `user` 表要求手机号 `phone` 唯一，加了唯一索引 `UNIQUE KEY uk_phone (phone)`：

- 若只是逻辑删除用户 A（`phone = 138...`），该行依然留在表里；此时新用户用同一手机号注册，直接插入会因为唯一索引冲突而失败！
- 常见解法有三种：
  1. **联合唯一索引 `(phone, is_deleted)`**：仅当 `is_deleted` 非 0 即 1 时只能容纳一个已删除的同手机号记录，删除两次就冲突，因此常配合第三种或第四种方案。
  2. **时间戳/删除 ID 占位法（推荐）**：使用 `deleted_at` 或 `delete_token`（未删除为 0 或 NULL 需注意 NULL 在唯一索引中允许多个）——最稳妥的做法是用 `delete_id BIGINT NOT NULL DEFAULT 0`，正常数据为 `0`，删除时设为**该行自身主键 ID 或雪花 ID**，唯一索引建为 `UNIQUE KEY uk_phone_delete (phone, delete_id)`。这样未删除数据靠 `0` 互斥保证唯一，已删除数据靠非零主键互不冲突，可无限次删除重注册。
  3. **部分唯一索引/过滤唯一索引**：MySQL 原生不支持 PostgreSQL 那种 `WHERE is_deleted = 0` 的部分索引，常通过上面生成的列（Generated Column）或 `delete_id` 方案变通实现。

## 关键对比或 SQL 示例

| 对比维度 | 物理删除（Hard Delete） | 逻辑删除（Soft Delete） |
| --- | --- | --- |
| 本质操作 | `DELETE`（打 delete mark 后 purge） | `UPDATE` 更新删除标记字段 |
| 存储空间占用 | purge 后空间可被复用（表文件未必立刻缩小） | 记录长期占用存储空间与索引空间 |
| 数据恢复难度 | 较难，依赖备份恢复或 binlog 闪回解析 | 极容易，`UPDATE` 把标记改回即可 |
| 审计与历史追溯 | 需额外审计表或 CDC 归档才能保留痕迹 | 原表直接保留完整数据与删除时间 |
| 查询写法与性能 | `WHERE` 条件干净；表数据量随删除减少 | 几乎所有查询必须带 `is_deleted = 0`，索引需包含该列或评估选择性 |
| 唯一约束冲突 | 删除后同值可立即重新插入 | 原值仍在表中，需特殊唯一键设计避免冲突 |
| 主从与下游同步 | binlog 产生 `DELETE` 事件，下游易处理 | binlog 产生 `UPDATE` 事件，下游需识别软删标记 |

```sql
CREATE TABLE member (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    phone VARCHAR(20) NOT NULL,
    nickname VARCHAR(64) NOT NULL,
    is_deleted TINYINT NOT NULL DEFAULT 0 COMMENT '0未删除 1已删除',
    deleted_at DATETIME DEFAULT NULL,
    -- 进阶方案：用删除标识位配合业务键做联合唯一索引
    delete_token BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (id),
    UNIQUE KEY uk_phone_token (phone, delete_token),
    KEY idx_deleted_id (is_deleted, id)
) ENGINE = InnoDB;

-- 逻辑删除：注意 update 条件里必须带 is_deleted = 0 保证幂等与并发安全
UPDATE member
SET is_deleted = 1,
    deleted_at = NOW(),
    delete_token = id
WHERE id = 1001 AND is_deleted = 0;

-- 物理删除：批量小事务删除，避免大事务锁表与 undo/redo 暴涨
DELETE FROM member
WHERE is_deleted = 1 AND deleted_at < '2025-01-01'
LIMIT 5000;

-- 常见业务查询：务必带上软删除条件（可配合 ORM 全局拦截器或视图）
SELECT id, phone, nickname FROM member
WHERE phone = '13800138000' AND is_deleted = 0;
```

## 面试高频追问与避坑点

1. **逻辑删除的数据表能不能直接 `COUNT(*)` 算总数？** 如果存在逻辑删除数据，直接 `COUNT(*)` 会把已删除记录算进去。同时注意 `COUNT(column)` 不统计 NULL 值，与软删字段无关，但别漏写 `WHERE is_deleted = 0`。
2. **逻辑删除字段加索引是不是一定没用？** 不能一概而论。如果 `is_deleted` 选择性极低（比如 99.9% 都是 0 未删），单独建索引意义不大，查询未删数据接近全表扫描；但如果是复合索引的前缀列（如 `(is_deleted, status, create_time)`）或者反向查询“已删除回收站数据”（占比极少，1% 以下），索引效果就非常好。
3. **逻辑删除后物理表越来越大怎么办？** 需要建立**定期归档/物理清理机制**：把逻辑删除超过一定期限（如 6 个月或 1 年）、业务确认无需在线恢复的数据，先迁移到归档库/冷存储（或 Hive/数仓），再在低峰期按主键分批小事务物理删除，必要时配合分区表 `DROP PARTITION` 快速释放冷数据。
4. **缓存和 ES 怎么处理逻辑删除？** 业务侧缓存 key 不要因软删除而残留旧对象（更新数据库后删除或更新 Redis 缓存，并保证缓存重建查询也过滤 `is_deleted = 0`）；同步 Elasticsearch 时要根据 `UPDATE` 中的 `is_deleted` 标记执行 ES 文档删除或更新软删字段，否则搜索接口会搜出已注销的数据。
5. **物理删除真的不可恢复吗？** 在没有开启 binlog 或未做备份时极难恢复；开启了 ROW 格式 binlog 时，可以通过解析 binlog 中删除前的行镜像反向生成 `INSERT`（闪回工具如 `binlog2sql`）恢复。生产环境应同时开启 binlog 并定期备份，重要业务表建议用逻辑删除兜底，但不要把逻辑删除当成“不需要备份”的理由。
