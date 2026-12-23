---
title: "在 MySQL 中建索引时需要注意哪些事项？"
order: 14
difficulty: "简单"
frequency: "高频"
summary: "系统总结 MySQL 索引设计的核心原则：列选择、联合索引顺序、主键与维护成本。"
---

## 核心结论

在 MySQL（InnoDB）中建索引，核心原则可以概括为一句话：**以高频核心查询的访问路径为依据，用尽量窄、选择性高的索引精准覆盖 WHERE / JOIN / ORDER BY，同时严格控制索引数量并规避写法导致的索引失效**。具体落地上：优先为区分度（选择性 = 不重复值数 / 总行数）高的列建索引；联合索引遵循最左前缀，等值列在前、范围/排序列在后；主键优先选择短、自增、单调递增的整型；字符串列控制索引长度（前缀索引）或避免过长 VARCHAR 直接入索引；坚决避免低区分度独立列乱建索引、重复冗余索引以及对索引列做函数运算/隐式转换。

## 底层原理 / 机制

### 1. 从 B+ 树成本模型看为什么强调“窄”和“高选择性”

InnoDB 索引页默认大小为 **16KB**（`innodb_page_size` 默认 16384）。

- **索引列越窄，单页容量越大**：非叶子页存的是“索引键值 + 指向子页的页号（约 4 字节 page number）”。若键值从 8 字节变成 100 字节，非叶子节点扇出（fan-out）大幅下降，同样 1000 万行数据，B+ 树可能从 3 层涨到 4 层，每次查询多一次磁盘/内存页访问。叶子页变胖也会导致页分裂更频繁、Buffer Pool 能缓存的索引比例下降。
- **选择性决定回表成本**：`SELECT` 走二级索引的代价 = 扫描索引页 + 回表随机访问聚簇索引。如果 `status` 列只有 0、1 两个值，给 `status` 单独建索引后查 `status = 1`，可能要回表 50% 的全表数据，随机 I/O 甚至远超顺序全表扫描，优化器评估后很可能直接放弃索引。

### 2. 联合索引列顺序设计

- **等值在前，范围在后**：如经常查询 `WHERE tenant_id = ? AND create_time > ?`，索引应为 `(tenant_id, create_time)` 而非 `(create_time, tenant_id)`，否则范围列截断最左前缀，租户条件只能做 ICP 过滤。
- **兼顾 ORDER BY 与 GROUP BY**：排序列放入索引且顺序与查询一致、升降序方向匹配（MySQL 8.0 支持 DESC 索引），可避免昂贵的 `Using filesort` 和临时表。
- **区分度与业务过滤习惯的权衡**：经典经验“高区分度列优先”不能机械套用。若 `WHERE tenant_id = 1 AND status = 1`，虽然 `tenant_id` 区分度高，但 `status` 在 `tenant_id` 固定子集内若也是等值条件，放前面或后面只要都是等值对定位区间影响不大；真正关键的是**别让范围列挡在等值列前面**。

### 3. 主键、前缀索引与冗余索引

- **主键设计**：InnoDB 表数据按主键聚簇组织，二级索引叶子节点都携带主键值。推荐 `BIGINT AUTO_INCREMENT`（或有序 UUID/雪花算法改造值，但要注意纯随机 UUID 导致页分裂与插入随机 I/O）。避免用业务可变字段（如手机号、身份证号）做主键——主键更新会导致整行及所有二级索引位置迁移。
- **前缀索引**：`VARCHAR(255)` 等长字符串可建 `KEY idx_email (email(20))`。前缀长度要权衡：太短区分度不足，太长失去压缩意义。可用 `COUNT(DISTINCT LEFT(col, n)) / COUNT(*)` 评估接近全列选择性的最小前缀长度。注意前缀索引**无法用于覆盖索引**（因为索引里只有部分列值，MySQL 仍需回表确认完整值），也**不能用于 ORDER BY**。
- **冗余与重复索引**：已有 `(a, b)` 时，再建 `(a)` 通常冗余（极特殊场景优化器成本评估差异除外）；唯一约束能用 `UNIQUE KEY` 表达的不要再叠普通 `KEY`。

### 4. 线上变更与大表注意事项

大表加索引在 MySQL 5.6+ 支持 InnoDB Online DDL（`ALGORITHM=INPLACE, LOCK=NONE`），但创建过程仍需扫描全表构建索引、消耗大量 I/O 与 Buffer Pool 资源，并在收尾阶段短暂获取元数据锁（MDL）。若表上有未提交长事务持有 MDL，加索引会被阻塞，进而阻塞后续所有访问该表的 SQL。生产环境建议在低峰期执行，或配合 `pt-online-schema-change` / `gh-ost` 工具。

## 关键对比或 SQL 示例

| 场景 | 推荐做法 | 不推荐做法 | 原因 |
| --- | --- | --- | --- |
| 性别/状态等枚举字段单独查询 | 与高频业务列组成联合索引（如 `(status, create_time)`） | 单独给 `status` 建单列索引 | 单列选择性太低，回表代价高 |
| 订单按用户 + 时间范围查询 | `(user_id, create_time)` | `(create_time, user_id)` | 范围列在前破坏后续列定位 |
| 长字符串（如 URL、UUID）索引 | 前缀索引 `col(20)` 或哈希列索引 | 整列建超长索引 | 浪费空间、降低扇出、增加树高 |
| 高频精确去重校验列 | `UNIQUE KEY` | 普通 `KEY` + 应用层判断并发重复 | 数据库层唯一约束兜底并发安全，且唯一索引利于优化器识别唯一匹配 |
| 防止索引失效 | 保证列类型一致、不对列套函数 | `WHERE YEAR(create_time) = 2025` | 函数作用于列导致无法直接按索引区间查找（可用范围改写 `>= '2025-01-01' AND < '2026-01-01'`） |

```sql
-- 查看现有索引与基数（Cardinality 为统计估算值，可能不准确，可执行 ANALYZE TABLE 刷新）
SHOW INDEX FROM user_order;

-- 评估字符串前缀选择性（越接近 1 越好）
SELECT
  COUNT(DISTINCT LEFT(email, 10)) / COUNT(*) AS sel10,
  COUNT(DISTINCT LEFT(email, 20)) / COUNT(*) AS sel20,
  COUNT(DISTINCT email) / COUNT(*) AS sel_full
FROM user_account;

-- 为租户订单查询创建联合索引：等值列在前，范围/排序列在后，兼顾列表覆盖列
ALTER TABLE user_order
  ADD INDEX idx_tenant_status_ctime (tenant_id, status, create_time),
  ALGORITHM = INPLACE, LOCK = NONE;

-- 前缀索引示例
ALTER TABLE user_account ADD INDEX idx_email_prefix (email(20));

-- 删除确认无用的冗余索引
ALTER TABLE user_order DROP INDEX idx_old_redundant;

-- 更新统计信息，避免统计信息失真导致优化器不选新索引
ANALYZE TABLE user_order;
```

## 面试高频追问与避坑点

1. **区分度高的列一定适合单独建索引吗？** 不一定。如果某列虽区分度高但查询从来不用它过滤，建了也是纯写负担；反过来低区分度列如果总是和高区分度列一起作为联合索引出现，放在联合索引里完全合理。
2. **唯一索引一定比普通索引快吗？** 查询走索引查找时，唯一索引找到一条后即可停止扫描，普通索引理论上要继续检查相邻键值是否相等（但通常都在同一页内，差距极小，且 ICP/优化器常做等价处理）。另外 InnoDB 对普通二级索引有 Change Buffer 写优化，唯一索引因为要立即校验唯一性无法享受该优化，**写性能上普通索引反而可能更好**。
3. **建了索引为什么 `NULL` 值查询也要注意？** InnoDB 允许索引列存 `NULL`（聚簇索引除外），`IS NULL` / `IS NOT NULL` 是可以走索引的，但 `NOT IN` 子查询结果中包含 `NULL` 会导致逻辑结果全为 UNKNOWN 而查不出数据（这是 SQL 三值逻辑坑，不是索引本身不支持 NULL）。
4. **外键列要不要加索引？** InnoDB 会自动为外键约束列创建索引（若尚不存在合适的左前缀索引），因为级联更新/删除或父表主键删除时需要检查子表引用，没索引会引发子表全表扫描和严重锁放大。
5. **如何发现“建了却从没用上”的索引？** 可通过 `sys.schema_unused_indexes` 视图（统计自上次实例启动或统计重置以来未被使用的索引，注意排除跨周期低频跑批任务和主从库差异）辅助排查后清理。
