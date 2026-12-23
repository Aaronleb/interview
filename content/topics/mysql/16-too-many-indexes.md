---
title: "MySQL 中的索引数量是否越多越好？为什么？"
order: 16
difficulty: "中等"
frequency: "高频"
summary: "剖析索引过多对写性能、存储空间、优化器与 Buffer Pool 的负面影响。"
---

## 核心结论

**索引绝不是越多越好。** 索引本质上是**用空间和写入成本换取读取速度的数据结构冗余**：每增加一个索引，就会增加一棵独立的 B+ 树。对查询而言，索引多提供了更多候选路径，但一旦超出合理范围，弊远大于利：① **严重拖慢 INSERT / UPDATE / DELETE**，每行变更都要同步维护所有受影响的二级索引（写放大）；② **占用大量磁盘空间**并降低 **Buffer Pool** 缓存效率（索引页与数据页争抢内存）；③ **增大优化器选错索引的概率与优化耗时**（候选索引增多，统计信息估算稍有偏差就容易选错）；④ 增加 DDL 变更难度与锁冲突风险。正确姿势是**少而精**：用少量高价值联合索引覆盖尽量多的高频查询（合并相近索引、共享左前缀）。

## 底层原理 / 机制

### 1. 对写入操作的放大机制（写放大）

InnoDB 插入一行记录时：

1. **聚簇索引（主键）**：必须插入一条完整记录，若主键非顺序（如随机 UUID），还可能引发聚簇索引页分裂（Page Split）与页合并。
2. **每个二级索引**：都要生成一条“索引列值 + 主键值”的索引项并插入对应的 B+ 树。如果一张表有 10 个二级索引，插一行相当于要在 **11 棵 B+ 树** 上做查找、加锁（ latch ）、插入、维护 redo log 和 undo log。

更新操作同样沉重：

- 若 `UPDATE` 修改了非索引列且主键不变，只有聚簇索引该行原地更新（需写 undo），二级索引无需变动——这也是**窄索引、避免频繁修改的列进索引**的好处。
- 若 `UPDATE` 修改了索引列，InnoDB 对该索引执行的是**先删除旧索引项（打删除标记），再插入新索引项**。若一条 `UPDATE` 改了 5 个被索引的列，就会触发 5 棵索引树的删+插。
- 删除操作需要给所有二级索引的对应记录打删除标记（后续由 purge 线程清理），二级索引越多，purge 压力和历史版本链清理负担越重。

另外，虽然非唯一二级索引在**页不在内存**时可借助 **Change Buffer** 缓冲写入来减少随机读盘，但 Change Buffer 容量受 `innodb_change_buffer_max_size`（默认占 Buffer Pool 25%）限制，索引太多会导致变更缓冲积压，后续查询触发合并时反而抖动；且唯一索引根本不能用 Change Buffer。

### 2. 内存与磁盘资源消耗

- **Buffer Pool 污染**：Buffer Pool 同时缓存聚簇索引页、二级索引页、Change Buffer 等。大量冷门的二级索引页被偶尔查询加载进来后占据内存，把真正的热数据行页挤出去，整体缓存命中率下降。
- **磁盘空间膨胀**：长字符串索引、大宽联合索引尤其占空间，常常出现“索引总大小超过表数据大小”的情况，备份恢复时间也随之拉长。
- **页分裂与索引碎片化**：随机插入或频繁更新索引列导致页填充率下降（页分裂后两页各半满），磁盘浪费与扫描页数增加。

### 3. 优化器负担与选错索引风险

MySQL 优化器在规划单表访问路径时，需要评估 `possible_keys` 中每个候选索引的成本。索引越多：

- **优化阶段 CPU 耗时增加**：在复杂多表 JOIN 中，各表候选索引组合数呈爆炸趋势（虽然优化器有 `optimizer_search_depth` 等剪枝策略），可能拉长 SQL 编译优化时间，甚至触发 `EXPLAIN` 都变慢的情况。
- **成本估算失误概率变大**：InnoDB 统计信息本身是采样的，候选索引越多，出现某个“看似便宜实则昂贵”索引的概率越高，导致优化器弃优择劣。一旦线上因为统计信息波动导致计划突变，常表现为某条 SQL 突然从 5ms 变成 5s。

### 4. 运维成本

表结构变更（Online DDL 加字段、改字段类型、加索引）时，表越宽、二级索引越多，重建表类 DDL 需要重建的索引树也越多，耗时成倍增长。

## 关键对比或 SQL 示例

| 维度 | 索引少而精（如 3–5 个合理联合索引） | 索引泛滥（如 15+ 个单列/重叠索引） |
| --- | --- | --- |
| INSERT / 索引列 UPDATE 延迟 | 低，B+ 树维护点少 | 高，多棵 B+ 树同步写 + 页分裂风险 |
| 存储空间与备份 | 可控 | 索引体积可能远超表数据本身 |
| Buffer Pool 命中率 | 热数据页占比高 | 冷门索引页挤占热数据内存 |
| 优化器决策 | 候选路径清晰，成本低 | 评估慢，统计波动时易选错计划 |
| 典型查询收益 | 核心查询通过联合索引/覆盖索引已获高收益 | 边际收益递减甚至为负 |

```sql
-- 1. 查看表的索引总数、名称与列构成（识别冗余索引）
SELECT
    index_name,
    non_unique,
    GROUP_CONCAT(column_name ORDER BY seq_in_index) AS indexed_columns
FROM information_schema.STATISTICS
WHERE table_schema = DATABASE() AND table_name = 'orders'
GROUP BY index_name, non_unique;

-- 2. 查看表数据与索引总占用大小（innodb_page_size 默认 16KB，ibdata 文件精确尺寸可用系统表空间表查询）
SELECT
    table_name,
    ROUND(data_length / 1024 / 1024, 2) AS data_mb,
    ROUND(index_length / 1024 / 1024, 2) AS index_mb
FROM information_schema.TABLES
WHERE table_schema = DATABASE() AND table_name = 'orders';

-- MySQL 8.0 查看各索引当前驻留在 Buffer Pool 中的页数（便于估算内存占用占比）
SELECT index_name, COUNT(*) AS pages_in_buffer
FROM information_schema.INNODB_BUFFER_PAGE
WHERE table_name LIKE '%orders' AND index_name IS NOT NULL
GROUP BY index_name;

-- 3. 合并冗余单列索引的典型实践
-- 原索引：idx_tenant(tenant_id), idx_tenant_status(tenant_id, status), idx_tenant_ctime(tenant_id, create_time)
-- 查询 1：WHERE tenant_id = ?  -> 可被 (tenant_id, status) 或 (tenant_id, create_time) 左前缀覆盖！
-- 因此保留 (tenant_id, status) 与 (tenant_id, create_time) 即可删掉 idx_tenant
ALTER TABLE orders DROP INDEX idx_tenant;

-- 4. 利用 sys 库辅助发现未使用索引（需结合实际业务周期确认）
SELECT * FROM sys.schema_unused_indexes WHERE table_schema = DATABASE();
```

## 面试高频追问与避坑点

1. **“我加索引只是为了加快查询，为什么会影响完全不查这些列的 SQL？”** 任何对该表的 INSERT、以及修改了索引列的 UPDATE 都要维护那些“用不上的索引”；同时磁盘 I/O 带宽、redo log 刷盘、Buffer Pool 脏页刷盘速度都是共享资源，写放大把 I/O 打满后，纯查询 SQL 也会被拖慢（如 buffer pool 读页等待磁盘 I/O 队列）。
2. **只查不写的报表库索引是不是越多越好？** 相对写库可以容忍更多索引，但依然不是越多越好：报表全表聚合查询多，过多二级索引对全表扫描毫无帮助还浪费磁盘与内存；且现在分析型查询常结合列存引擎（如 HeatWave）或预聚合表解决，而不是堆几十个 B+ 树索引。
3. **删索引前要注意哪些坑？** `sys.schema_unused_indexes` 只统计了 `performance_schema` 开启以来且**当前实例**上的使用情况：① 主库不跑只读报表查询，从库才跑，在主库删了索引从库同步删除后会拖垮报表；② 每月/每年跑一次的年报、对账 SQL 可能刚好没在最近周期执行。删除前必须结合慢日志、业务清单并考虑先在会话或低峰灰度验证。
4. **如何合并相近索引而不损害查询？** 牢记最左前缀覆盖：`(a, b, c)` 可以替代 `(a, b)` 和 `(a)`；但 `(a, b)` 不能替代 `(a, c)` 的精确范围定位（只能靠前缀 `a` + ICP），合并前要逐一核对核心 SQL 的执行计划。
5. **一张表建多少个索引算合理？** 没有绝对硬性数字（有的系统表确实多），经验上核心 OLTP 大表二级索引控制在 **5–8 个以内**较好，关键是每个索引都明确服务于一组高频 SQL，且列数不过度膨胀。
