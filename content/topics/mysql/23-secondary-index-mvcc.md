---
title: "MySQL 二级索引有 MVCC 快照吗？"
order: 23
difficulty: "中等"
frequency: "高频"
summary: "解析二级索引是否存储事务版本字段，以及回表与页最大事务 ID 的 MVCC 判断机制。"
---

## 核心结论

严格来说，**InnoDB 的二级索引记录本身不存储完整的行版本链（没有 DB_TRX_ID 和 DB_ROLL_PTR 隐藏列），也没有独立的一份“快照副本”**。InnoDB 的 MVCC 版本链挂在**聚簇索引记录**上：聚簇索引每行记录带有隐藏列 `DB_TRX_ID`（最近修改该事务的事务 ID）和 `DB_ROLL_PTR`（指向 undo log 中上一个版本地址的回滚指针）。二级索引叶子节点只保存“索引列值 + 主键列值（含复合主键各列）”。因此，当查询通过二级索引无法直接拿到所需列、或需要严格判断某条二级索引记录对当前快照是否可见时，最终要**回表到聚簇索引，利用聚簇索引记录及其 undo 版本链做 MVCC 可见性判断**。不过，InnoDB 在二级索引页头维护了 `PAGE_MAX_TRX_ID`，在覆盖索引等场景下可以省去回表，直接快速判断该页记录对当前 ReadView 是否全部可见。

## 底层原理 / 机制

### 1. 为什么二级索引记录不存 DB_TRX_ID / DB_ROLL_PTR？

从存储成本和更新开销看，如果每个二级索引项都保存完整的事务 ID 和回滚指针，并维护多条历史版本的索引项，那么一次非索引列更新就可能引发大量二级索引页的写放大和空间膨胀。InnoDB 的做法是把多版本的历史链统一收敛在聚簇索引侧（undo log 中保存历史行镜像），二级索引只保留当前键值指向主键的映射。

二级索引记录里与可见性相关的信息主要是：

- **record header 中的 delete mark（删除标记位）**：二级索引删除通常是先打删除标记，等事务提交且确认无旧快照引用后由 purge 线程清理；
- **页头 `PAGE_MAX_TRX_ID`**：记录**修改过该二级索引页的最大事务 ID**。每次有事务修改该页中的记录（插入、更新索引键导致删旧插新、打删除标记）时，该值会被更新为当前事务 ID。未提交事务修改页后若回滚，`PAGE_MAX_TRX_ID` 不会回退变小，它只是一个保守的上界估计。

### 2. 二级索引查询的 MVCC 判断流程

当执行一条普通快照读 `SELECT ... WHERE k = ?`（k 上有普通二级索引）时：

1. 在二级索引 B+ 树中定位满足条件的索引项，取出对应主键 `id`；
2. **覆盖索引优化判断**：如果 SELECT 的列全部包含在该二级索引中（索引覆盖），理论上不需要回表。此时 InnoDB 会检查该索引页的 `PAGE_MAX_TRX_ID`：如果这个值小于当前 ReadView 的 `up_limit_id`（即可见活跃事务列表的最小事务 ID），说明**自该页最近一次被修改以来，修改它的事务在快照建立前就已经提交**，页内记录对该快照可见，直接返回索引数据，无需回表；同时若记录带 delete mark 且满足相应条件则跳过；
3. 如果 `PAGE_MAX_TRX_ID` 不满足快速可见条件（比如页上刚有并发事务改过、或修改事务在 ReadView 生成后才提交），或者查询本身不是覆盖索引，InnoDB 就拿着主键 `id` **回表查询聚簇索引**；
4. 在聚簇索引上，用当前 ReadView 与该行的 `DB_TRX_ID` 做可见性比较；不可见则顺着 `DB_ROLL_PTR` 找到 undo log 里的上一个历史版本继续比较，直到找到对当前快照可见的版本，或者确认该行在快照建立后已被删除/不存在。

这解释了为什么一个事务用 RR 隔离级别执行两次相同的二级索引范围快照查询，结果集是一致的：即便二级索引页中途被别人改过，第二次查询要么通过 `PAGE_MAX_TRX_ID` 判断需要回表，要么回表后看到聚簇索引的旧版本链，读到的仍然是事务第一次建立 ReadView 时的数据视图。

### 3. 二级索引的清理（Purge）与 Change Buffer

- **Purge 清理**：事务提交后，只有当下没有任何活跃 ReadView 还需要看到某个已删除的旧行版本时，purge 线程才会物理清除聚簇索引旧版本，并清理二级索引上对应的 delete mark 记录。若存在长事务一直持有老 ReadView，二级索引页会堆积大量“已删未清”的索引项，导致范围扫描变慢、页分裂与存储膨胀。
- **Change Buffer**：非唯一二级索引页不在内存时的修改可以先记入 Change Buffer，但**延迟合并绝不改变 MVCC 语义**——只要二级索引页被读入 Buffer Pool，InnoDB 会先把 Change Buffer 中属于该页的变更合并进去再对外提供读取，随后仍按上述规则回表/判断可见性。
- **锁定读不走 MVCC 快照**：`SELECT ... FOR UPDATE` / `FOR SHARE` 以及 UPDATE、DELETE 属于当前读，它们在二级索引上定位到记录后会回表加锁并读取最新已提交版本，不受 `PAGE_MAX_TRX_ID` 快速快照判断或历史 ReadView 的限制。

## 关键对比或 SQL 示例

| 对比项 | 聚簇索引记录 | 二级索引记录 |
| --- | --- | --- |
| 叶子节点内容 | 完整行数据 + 隐藏列（DB_TRX_ID、DB_ROLL_PTR、row_id） | 索引列值 + 主键值（辅助存储主键用于回表） |
| 是否直接携带 DB_TRX_ID / DB_ROLL_PTR | 是 | 否 |
| 多版本历史链载体 | 当前记录 + undo log 版本链 | 不单独维护行版本链，依赖聚簇索引与 undo log |
| 页级 MVCC 辅助字段 | 同样有 `PAGE_MAX_TRX_ID`（主键扫描等场景辅助） | 有 `PAGE_MAX_TRX_ID`，用于免回表快速判断页可见性 |
| 非覆盖查询如何完成可见性判断 | 直接在本行或 undo 链上比较 ReadView | 取出主键后回表聚簇索引，按聚簇索引版本链判断 |
| 覆盖索引查询优化 | 无需回表 | `PAGE_MAX_TRX_ID` 足够小则免回表，否则回表确认 |

```sql
CREATE TABLE user (
    id BIGINT PRIMARY KEY,
    name VARCHAR(32) NOT NULL,
    age INT NOT NULL,
    city VARCHAR(32) NOT NULL,
    KEY idx_city (city)
) ENGINE=InnoDB;

-- 场景 A：覆盖索引（只需 id、city，均在 idx_city 中）
-- InnoDB 优先尝试用页头 PAGE_MAX_TRX_ID 判断可见性，满足条件则免回表
SELECT id, city FROM user WHERE city = 'Beijing';

-- 场景 B：非覆盖索引（还需 name、age），通常需要回表
-- 通过 idx_city 找到主键 id，再回聚簇索引判断 DB_TRX_ID 或读取 undo 版本链
SELECT id, name, age FROM user WHERE city = 'Beijing';

-- 场景 C：当前读加锁，不受普通快照 ReadView 限制，读取最新版本
SELECT id, name, age FROM user WHERE city = 'Beijing' FOR UPDATE;
```

## 面试高频追问与避坑点

1. **“二级索引有快照吗”能不能简单回答“没有”？** 不能一刀切说“没有 MVCC”。准确说法是：**二级索引记录自身不存储 DB_TRX_ID/DB_ROLL_PTR 隐藏列，多版本数据存放在聚簇索引和 undo log 中；但二级索引查询完全支持 MVCC 快照读**，它通过 `PAGE_MAX_TRX_ID` 快速预判或回表查版本链来保证快照一致性。
2. **覆盖索引为什么有时快得不明显？** 如果该二级索引页近期有并发写入，`PAGE_MAX_TRX_ID` 较大，无法通过快速路径直接确认可见性，InnoDB 仍需回表核对聚簇索引的 `DB_TRX_ID` 与 undo 版本，覆盖了索引也会退化为“带额外可见性确认的回表”。
3. **二级索引上的主键列也算索引列吗？** 算。InnoDB 会自动把主键列追加到每个二级索引键的末尾（内部称为内聚主键后缀），所以 `KEY idx_city(city)` 实际索引键是 `(city, id)`。因此 `SELECT id, city` 能命中覆盖索引，而 `SELECT id` 也能直接扫描二级索引而不必扫聚簇索引。
4. **为什么 RR 下通过二级索引做普通 SELECT 不会出现幻读，而加 FOR UPDATE 就可能看到新插入的行？** 普通 SELECT 使用事务级固定的 ReadView，回表时按快照版本过滤；`FOR UPDATE` 是当前读，会加 Next-Key Lock 阻塞新范围插入，若锁范围判断或加锁前已有并发提交且锁未覆盖（例如等值唯一命中退出加锁早），其返回集合的口径与之前的快照读不同。混用快照读与当前读是“幻读现象”最常见的人为诱因。
5. **长事务对二级索引有什么具体伤害？** 老 ReadView 长时间不释放，purge 无法清理已被删除或更新的行对应的二级索引 delete mark 项，二级索引扫描时需要跳过大量无效历史残留项，造成逻辑读次数增加、I/O 上升。
