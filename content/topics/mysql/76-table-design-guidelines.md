---
title: "MySQL 在设计表（建表）时需要注意什么？"
order: 76
difficulty: "中等"
frequency: "高频"
summary: "系统梳理 MySQL 建表时存储引擎、字符集、主键、字段类型、索引与扩展性设计规范。"
---

## 核心结论

设计 MySQL 表（建表）的核心目标是：**在保证数据正确性与业务语义的前提下，让存储紧凑、查询高效、写入无热点、后续易扩展易维护**。架构师级别的建表决策主要覆盖六个层面：

1. **引擎与字符集**：统一使用 `InnoDB`，默认字符集推荐 `utf8mb4`（排序规则常用 `utf8mb4_0900_ai_ci` 或 `utf8mb4_general_ci`），开启独立表空间。
2. **主键选择**：推荐短小的自增（或趋势递增）`BIGINT UNSIGNED` 主键，避免业务字段主键和随机 UUID 主键带来的页分裂与二级索引膨胀。
3. **字段类型与约束**：类型精确、宽度够用即可（如 `TINYINT`、`INT`、`BIGINT` 区分场景），尽量 `NOT NULL` 并给合理默认值，金额用 `DECIMAL`，时间用 `DATETIME`/`TIMESTAMP` 按需选型。
4. **索引设计**：遵循最左前缀原则设计联合索引，区分度优先，控制单表索引数量（建议不超过 5~7 个），用覆盖索引减少回表。
5. **反范式设计**：读多写少场景适当冗余字段减少大表 JOIN，但要有明确的数据一致性同步方案。
6. **生命周期与演进**：预留扩展字段谨慎使用、大表考虑分库分表或分区、提前规划冷热归档与在线 DDL 方案。

## 底层原理 / 机制

### 1. 字符集与存储引擎

- **为什么必须 utf8mb4 而不是 utf8？** MySQL 的 `utf8`（`utf8mb3`）是“阉割版” UTF-8，每个字符最多只占 3 字节，**存不下 emoji（如 😀）和部分生僻字**（ supplementary plane 字符需要 4 字节），而真正的 UTF-8 是 `utf8mb4`。从 MySQL 8.0 起 `utf8` 已成为 `utf8mb4` 的别名方向（官方规划废弃 `utf8mb3`），但显式写 `utf8mb4` 最稳妥。
- **CHARACTER SET 与 COLLATE 的影响**：字符集会影响 `VARCHAR(N)` 的字节上限计算（`utf8mb4` 下 N 个字符最多占 4N 字节），也会影响索引比较和排序规则。比如 `utf8mb4_0900_ai_ci` 是大小写不敏感（`_ci`）、重音不敏感（`_ai`）的，`WHERE name = 'ABC'` 能匹配 `'abc'`；如果业务要求区分大小写或精确匹配（如 token、密钥、code），应选 `utf8mb4_bin` 或对应 `_cs` 排序规则。

### 2. 主键为什么这么重要？

InnoDB 是**索引组织表（Index-Organized Table）**，数据物理存放在以主键组织的聚簇索引叶子节点中。所有二级索引的叶子节点存的都是“二级索引列 + 主键值”。因此主键设计具有全局放大效应：

- **主键越短，所有二级索引越小**：如果主键是 36 字节 UUID 字符串，一张表有 5 个二级索引，每个二级索引项都白白多带几十字节，索引页装得更少，Buffer Pool 缓存效率下降，回表随机 I/O 增加。
- **主键必须单调递增趋势**：自增 `BIGINT` 让新记录总是追加到最右侧叶子页，写满一页再分裂出下一页，页填充率高且无随机写抖动；UUID v4 随机主键会导致插入位置随机，频繁触发页分裂、页碎片和缓冲池抖动。

### 3. 字段类型与行大小限制

- **`INT(11)` 中的 11 不是存储长度**：`INT` 永远固定占 4 字节（有符号范围约 -21 亿~21 亿，无符号约 42 亿），括号里的数字只是控制台的显示宽度（且 MySQL 8.0.17 起已废弃整数显示宽度语法，`INT` 直接写即可）。选型看**数值范围**而非显示宽度。
- **`VARCHAR(N)` 变长存储**：N 是字符数上限，实际存储用 1 或 2 字节记录长度（当最大可能字节数超过 255 时用 2 字节长度前缀）。列长不要无脑写 `VARCHAR(255)`，因为内存临时表（如排序、GROUP BY 时）在旧版本或特定配置下会按声明宽度分配空间，大 VARCHAR 浪费内存并影响 `sort_buffer_size` / 临时表转换阈值。
- **NULL vs NOT NULL**：NULL 需要额外的 NULL 位图标记（每 8 列 1 字节），且破坏 SQL 的三值逻辑（`NULL != NULL`、`NOT IN` 遇到 NULL 返回空集等坑），索引统计和优化器处理也更复杂。业务上无值建议用默认值（如 `0`、空字符串 `''`）表达，除非“未知”和“无”确实要区分（如 `deleted_at`）。
- **时间与金额**：
  - `DATETIME` 占 8 字节（5.6.4 后基础 5 字节 + 小数秒字节，精度和范围 1000-01-01 到 9999-12-31），**与时区无关**，适合存业务发生时间；`TIMESTAMP` 占 4 字节，范围只到 `2038-01-19`，存 UTC 时间随会话时区自动转换，有“2038 年问题”，但跨时区场景友好。
  - 金额绝对不能用 `FLOAT`/`DOUBLE`（二进制浮点精度丢失，如 `0.1 + 0.2 != 0.3`），要用定点数 `DECIMAL(M, D)` 或直接用 `BIGINT` 存“分”。

### 4. 索引与约束的边界

- 每个索引都是一棵额外的 B+ 树，会拖慢写操作并占用内存与磁盘；联合索引遵循**最左前缀 + 区分度高列在前（等值在前、范围在后）**原则。
- 建表字符集、字段排序规则不一致（如 join 两列 collation 不同）会导致索引失效或触发隐式转换，整库表设计要统一 collation。
- 避免使用 MySQL 关键字或保留字做表名列名（如 `order`、`group`、`desc`），命名用小写蛇形（snake_case），表名避免复数歧义或保持一致风格。

## 关键对比或 SQL 示例

| 设计点 | 推荐做法 | 不推荐做法及原因 |
| --- | --- | --- |
| 存储引擎与字符集 | `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4` | MyISAM（事务/崩溃恢复弱）或 `utf8`（存不下 emoji） |
| 主键 | `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` | 随机 UUID 字符串主键（二级索引大、页分裂多） |
| 字段空值 | 尽量 `NOT NULL DEFAULT 0`（按语义合理设默认值） | 滥用 NULL 导致三值逻辑坑和统计偏差 |
| 金额存储 | `DECIMAL(18,2)` 或 `BIGINT` 存分 | `FLOAT` / `DOUBLE`（精度丢失） |
| 逻辑删除与时间 | `create_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP` | 所有表混用 `TIMESTAMP` 忽视 2038 上限与时区转换 |
| 大文本与扩展字段 | 独立扩展表或按需 `TEXT`/`JSON`（索引前缀） | 主表堆满大字段导致行溢出（off-page）和缓冲池污染 |
| 外键约束 | 互联网高并发用逻辑外键 + 普通索引 | 高并发分库分表下堆叠大量物理外键级联 |

```sql
CREATE TABLE `order_info` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '自增主键',
    `order_no` VARCHAR(32) NOT NULL DEFAULT '' COMMENT '业务订单号',
    `user_id` BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '下单用户ID',
    `amount` DECIMAL(18, 2) NOT NULL DEFAULT 0.00 COMMENT '订单金额（元）',
    `status` TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0待支付 1已支付 2已取消',
    `is_deleted` TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '逻辑删除标记',
    `extra_info` JSON DEFAULT NULL COMMENT '非核心扩展属性，按需使用',
    `create_time` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    `update_time` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '修改时间',
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_order_no` (`order_no`),
    KEY `idx_user_id_status_time` (`user_id`, `status`, `create_time`)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_0900_ai_ci
  ROW_FORMAT = DYNAMIC
  COMMENT = '订单信息表';
```

## 面试高频追问与避坑点

1. **主键自增 ID 达到上限会怎样？** `INT` 无符号上限约 42.9 亿，自增到顶后继续插入会报 `Duplicate entry`（因为自增值回绕到已存在的 1）；`BIGINT UNSIGNED` 上限约 1844 亿亿，实际业务基本用不完，但 ID 生成器（如发号器起始位或时间戳偏移过大）可能意外顶爆小类型主键，建表直接上 `BIGINT UNSIGNED` 最省心。
2. **`VARCHAR(50)` 和 `VARCHAR(200)` 在存 10 个字符时磁盘占用一样吗？内存占用呢？** 磁盘行存储一样（都存实际 10 个字符 + 1 字节长度标识），但 `VARCHAR(200)` 会让优化器估算行宽变大（影响成本估算与 range 扫描内存判断），并在内存排序/临时表中按更宽的最大长度预留缓冲（尤其在 `internal_tmp_mem_storage_engine` 或 BLOB/TEXT 策略下），因此按真实业务最大长度声明。
3. **要不要建表时预留 `ext1`、`ext2` 或大量备用字段？** 不推荐建一堆无意义 `reserve1` 字段（语义不清、类型固定死、未来还是要加列或改类型）；扩展性需求可以评估 MySQL 5.7+/8.0 的 **JSON 类型**承载非核心查询属性，配合 **生成列（Generated Column）+ 索引**把 JSON 里的关键字段变成可高效检索的关系列。
4. **`utf8mb4_0900_ai_ci` 和 `utf8mb4_general_ci` / `utf8mb4_bin` 混用有什么问题？** 字符串比较和 JOIN 时可能报 `Illegal mix of collations` 错误，或被迫转换列字符集导致索引失效。跨表 JOIN 的关联字段必须保持字符集和排序规则一致。
5. **一张表字段多少合适？超过多少要拆表？** MySQL 硬上限是 4096 列（InnoDB 上限 1017 列），但工程上超过 30~50 个字段就该审视是否把低频大字段、扩展属性拆到垂直子表（垂直分表/冷热分离），避免 `SELECT *` 拉取大量无用列造成网络与 Buffer Pool 浪费，也避免宽行超过页大小触发 off-page 溢出存储。
