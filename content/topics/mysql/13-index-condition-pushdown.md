---
title: "MySQL 的索引下推是什么？"
order: 13
difficulty: "中等"
frequency: "高频"
summary: "深入解析 MySQL 5.6 引入的索引条件下推（ICP）原理、收益与适用边界。"
---

## 核心结论

索引下推（Index Condition Pushdown，简称 **ICP**）是 MySQL **5.6** 引入的查询执行优化。它的核心思想是：**把本应在 Server 层对回表后的完整行做的 `WHERE` 过滤条件，提前“下推”到存储引擎（InnoDB）层，在遍历二级索引时就利用索引中已经包含的列进行过滤，把不符合条件的索引项直接丢弃，从而大幅减少回表次数**。当查询无法通过索引前缀精确缩小扫描范围、但条件中的列又包含在索引里时，ICP 收益最明显。`EXPLAIN` 中 `Extra` 出现 **`Using index condition`** 即表示使用了 ICP（注意：如果同时满足覆盖索引，则显示 `Using index`，因为根本不需要回表，也就无需“下推后回表”）。

## 底层原理 / 机制

### 1. 没有 ICP 时的执行流程（以 `(zipcode, lastname, firstname)` 为例）

假设查询：`SELECT * FROM people WHERE zipcode = '95054' AND lastname LIKE '%etrunia%'`。

- `zipcode` 是索引第一列，可以定位扫描起点和终点；
- `lastname LIKE '%etrunia%'` 有前导通配符，无法缩小 B+ 树查找区间。

没有 ICP 时，InnoDB 把 `zipcode = '95054'` 范围内**每一条索引项对应的主键**都取出来回表查完整行，返回给 Server 层，Server 层再判断 `lastname` 是否匹配。若该区域有 1000 人，就要回表 1000 次。

### 2. 开启 ICP 后的执行流程

有了 ICP，`lastname LIKE '%etrunia%'` 被下推给 InnoDB：

1. InnoDB 在 `zipcode = '95054'` 的索引区间扫描，直接在当前索引记录上判断 `lastname` 是否匹配（索引里存了 `lastname`）；
2. 不匹配的记录直接跳过，**不触发回表**；
3. 只有 `zipcode` 和 `lastname` 都满足的记录才拿主键去聚簇索引回表取整行，再交给 Server 层做最终校验。

本质是**架构分层上的职责调整**：MySQL 分为 Server 层（解析、优化、执行器）和存储引擎层（InnoDB 等）。传统模式中索引只负责“定位区间”，剩余条件交给 Server 层；ICP 把存储引擎本来看得见、却没用上的索引列信息利用起来了。

### 3. ICP 生效范围与限制

- **适用索引类型**：InnoDB、MyISAM 支持；范围扫描 `range`、索引查找 `ref`、`eq_ref`、全索引扫描 `index` 等场景均可生效。
- **覆盖索引场景**：若查询需要的列全部在索引里（覆盖索引），引擎直接返回结果，不需要回表，因此 Extra 显示 `Using index` 而不是 `Using index condition`（ICP 机制本身依然在过滤）。
- **不支持的场景**：主键（聚簇索引）扫描通常不需要 ICP（整行本来就在手里，无需回表优化）；涉及子查询的条件、存储函数（Stored Function，存储引擎无法确定其确定性/副作用成本）等不能下推。
- **参数开关**：`optimizer_switch` 中的 `index_condition_pushdown=on`（默认开启），可通过 `SET optimizer_switch = 'index_condition_pushdown=off'` 关闭对比测试。

## 关键对比或 SQL 示例

| 对比项 | 无 ICP（5.6 之前或关闭参数） | 开启 ICP（默认） | 覆盖索引（对比参照） |
| --- | --- | --- | --- |
| 扫描方式 | 按索引前缀找范围，逐个回表 | 按索引前缀找范围，索引内过滤后回表 | 只扫索引，不回表 |
| 回表次数 | 索引前缀范围内全部行数 | 仅通过下推条件过滤后的行数 | 0 次 |
| Server 层过滤 | 对返回的所有行过滤剩余 WHERE 条件 | 过滤更少，引擎已滤掉大批不合格行 | 通常无额外回表过滤 |
| EXPLAIN Extra | `Using where`（或 Using where; Using index） | `Using index condition`（非覆盖时） | `Using index` |

```sql
CREATE TABLE people (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    zipcode CHAR(6) NOT NULL,
    lastname VARCHAR(50) NOT NULL,
    firstname VARCHAR(50) NOT NULL,
    address VARCHAR(200) NOT NULL,
    KEY idx_zlf (zipcode, lastname, firstname)
) ENGINE = InnoDB;

-- 非覆盖索引 + 无法走范围定位的 LIKE：典型 ICP 场景
-- Extra 显示 Using index condition
EXPLAIN SELECT * FROM people
WHERE zipcode = '95054' AND lastname LIKE '%etrunia%';

-- 对比 1：关闭 ICP 观察执行计划变化
SET SESSION optimizer_switch = 'index_condition_pushdown=off';
EXPLAIN SELECT * FROM people
WHERE zipcode = '95054' AND lastname LIKE '%etrunia%';
SET SESSION optimizer_switch = 'index_condition_pushdown=on';

-- 对比 2：若只查询索引内已有的列（覆盖索引），Extra 变为 Using index，连回表都省了
EXPLAIN SELECT zipcode, lastname FROM people
WHERE zipcode = '95054' AND lastname LIKE '%etrunia%';
```

## 面试高频追问与避坑点

1. **ICP 和覆盖索引是一回事吗？** 不是。覆盖索引的目标和结果都是“不回表”；ICP 的目标是“减少回表次数”（不能完全消除回表，因为还要取 `SELECT *` 中不在索引里的列）。生产优化中，覆盖索引收益通常大于 ICP，能覆盖则优先设计覆盖索引。
2. **有了 ICP，索引下推条件一定能减少回表吗？** 关键看该过滤条件能否在引擎层利用索引列判断，以及过滤选择性高不高。如果条件选择性很低（比如 1000 条里 999 条都通过），回表只少了一次，优化效果微弱。
3. **ICP 会影响查询结果正确性吗？** 不会。它只是把过滤动作提前到存储引擎层做，不符合条件的行即使不提前过滤，最终也会被 Server 层 WHERE 过滤掉，属于等价变换。
4. **为什么 `Using index condition` 不等于“没回表”？** 很多候选人看到 `index` 字样就误以为没回表。准确判断必须结合 `Extra` 精确字符串：`Using index` 才是覆盖索引不回表；`Using index condition` 明确表示使用了 ICP 且仍存在回表。
5. **范围列右侧的条件在 5.6+ 是否也能在索引内过滤？** 可以，但属于 ICP 层面的过滤，不会缩小 `EXPLAIN` 中 `key_len` 表示的索引查找边界，`rows` 估算和实际过滤行数需要结合 `filtered` 列一起看。
