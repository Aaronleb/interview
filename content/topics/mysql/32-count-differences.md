---
title: "MySQL 中 count(*)、count(1) 和 count(字段名) 有什么区别？"
order: 32
difficulty: "简单"
frequency: "高频"
summary: "对比 count 各写法的统计语义，澄清 InnoDB 下三者的执行效率差异与优化。"
---

## 核心结论

三者的区别要从**语义（统计口径）**和**性能（执行方式）**两方面分开说：

- **语义区别（最核心考点）**：`count(*)` 和 `count(1)` 统计的是**满足条件的总行数**，不管行里某列是不是 NULL 都计数；而 `count(字段名)` 统计的是**该字段值不为 NULL 的行数**（注意：空字符串 `''`、数字 `0` 都**不是** NULL，会被正常计入）。另外 `count(DISTINCT 字段)` 是统计该字段非 NULL 且不重复的值个数。
- **性能区别（InnoDB 下的反常识结论）**：在 InnoDB 中，`count(*)` 和 `count(1)` 的执行计划和性能**基本完全等价**——`1` 只是一个常量表达式，优化器直接把 `count(1)` 等同于 `count(*)` 处理，不存在“`count(1)` 不用读字段所以比 `count(*)` 快”的说法。而 `count(字段名)` 若字段允许 NULL，存储引擎取回记录后还要额外判断该列是否为 NULL，且可能无法选择最紧凑的非空索引扫描，通常不会比 `count(*)` 更快。MySQL 官方文档明确推荐直接使用 `count(*)`。

## 底层原理 / 机制

### 1. 语义细节：NULL 是唯一被跳过的东西

理解 `count` 只需要抓住一个原则：**除了 `count(*)` 这种显式统计“行”本身的写法，其余 `count(表达式)` 都是“统计该表达式求值结果不为 NULL 的次数”**。

- `count(1)` 里的 `1` 是常量值 1，**不是“表的第 1 列”**！每一行算出来表达式 `1` 都不为 NULL，所以每一行都计数。同理你写 `count(0)`、`count('abc')`、`count(999)` 结果都跟 `count(*)` 一模一样（全表无 WHERE 时行数相同）。
- `count(字段名)`：只有字段值为 SQL 的 `NULL` 时才跳过。`''`（空字符串）、`' '`（空格）、`0`、`false`（MySQL 里即 0）全部会被统计进去。
- 如果字段上建了 `NOT NULL` 约束，那么这张表里 `count(该字段)` 的结果和 `count(*)` 永远相等。但即便如此，优化器内部做计数聚合的执行逻辑仍然略有差异（`count(col)` 在 Item 聚合函数树上绑定的是非空值计数器，而 `count(*)` 绑定的是纯行计数器，纯行计数器开销最小）。

### 2. InnoDB 与 MyISAM 在 count(*) 上的底层差异

为什么网上总说“InnoDB 的 count(*) 很慢，MyISAM 的很快”？根源在于**存储引擎有没有维护精确行数缓存，以及 MVCC 带来的可见性差异**：

- **MyISAM**：不支持事务，表里同一时间大家看到的数据完全一致。MyISAM 在表头元数据里直接保存了一个**精确的当前总行数变量** `row_count`。当执行**不带 WHERE 条件**的 `SELECT COUNT(*) FROM t` 时，MyISAM 直接 O(1) 读这个变量秒回，不扫任何数据页。但只要加了 `WHERE` 条件，MyISAM 照样得扫描统计。
- **InnoDB**：支持事务和 MVCC。同一个时刻，事务 A（老 ReadView）可能看见 100 行，刚开启的事务 B 可能看见 120 行（中间别的事务插入了 20 行已提交，但 A 的旧快照看不见）。所以 **InnoDB 无法像 MyISAM 那样在表头存一个全局统一的精确行数**，对每一条 `count` 查询都必须实际去遍历索引并逐行计数（算出来的是“对当前事务 ReadView 可见的行数”）。
- **InnoDB 的优化策略：挑最小的索引扫**。无特殊 WHERE 条件时，InnoDB 扫描聚簇索引（B+ 树叶子节点包含整行所有列，体积庞大，同样一页 16KB 能装下的行数少，可能要读更多磁盘页）成本很高。优化器会聪明地选择**键值最短、叶子页最少的普通二级索引**去扫描计数（如果表上没有二级索引，才退而扫描聚簇索引）。扫描过程中同样遵循 MVCC 可见性判断。

所以，对于“全表无条件 count”，真正决定快慢的因素是：**扫描的是哪棵索引树（索引越小越快）、数据页是否已加载在 Buffer Pool 内存里（纯内存扫描 vs 磁盘随机/顺序 I/O）、以及表上有没有老 ReadView 阻碍了 purge 导致大量 delete mark 旧版本残留项需要跳过**。与写 `count(1)` 还是 `count(*)` 几乎无关。

### 3. 当前读与锁定读下的 count 差异（进阶细节）

- 普通 `SELECT COUNT(*) FROM t`（不带 `FOR UPDATE`）：走 MVCC 快照读，不加行锁，返回当前 ReadView 可见的总行数。RR 下同一事务内连续两次执行结果一致；RC 下两次执行之间别人提交插入，第二次 count 结果会变多。
- **锁定读与聚合的边界**：`SELECT COUNT(*) FROM t`（不带 `FOR UPDATE`）走快照读。若业务写 `SELECT COUNT(*) FROM t WHERE ... FOR UPDATE`，MySQL 8.0 对**无 `GROUP BY` 的全局聚合直接使用锁定子句**有语法限制，执行会报错（提示聚合函数不能搭配锁定子句），因此这类写法不能简单当成“给全表计数加锁”来用。实践上需要统计当前读视角下的行数时，可以用派生表包一层：`SELECT COUNT(*) FROM (SELECT id FROM t WHERE ... FOR UPDATE) AS tmp`——内部子查询走当前读加锁，外层只负责统计子查询返回的行数，语义清晰且避开聚合加锁限制。

### 4. 大表精确计数慢的架构级优化方案

当业务表达到几千万、几亿行时，无论写 `count(*)` 还是 `count(1)`，全量精确计数都是 O(N) 扫描，CPU 和磁盘扛不住，必须从架构上规避：

1. **近似计数（对精度不敏感场景）**：查 `information_schema.TABLES` 的 `TABLE_ROWS` 字段。注意它来自 InnoDB 统计信息估算，**官方明确指出误差可能高达 40%～50%**，只能用来做后台容量展示等粗略参考，绝不能拿来做分页总数精确显示或财务对账（执行 `ANALYZE TABLE` 后会重新估算，数值可能突然跳动）。
2. **业务预计算 / 计数器表**：在 Redis 中用 `INCR` / `INCRBY` 维护计数（如点赞数、评论数），或建立数据库计数汇总表，通过同事务更新或 Binlog 订阅（Canal/Flink CDC）异步累加 `+1/-1`。数据库计数表方案要注意并发扣减时的热点行竞争，可以做分桶计数表再 SUM。
3. **缓存或离线计算**：总数变化不频繁但查询极频繁的列表，把 `COUNT(*)` 的结果放入 Redis 缓存并设置较短过期时间；数据大屏报表类需求走数仓/ClickHouse 做预聚合或 OLAP 实时统计。
4. **拒绝深分页总数强迫症**：很多 C 端产品（如微信、抖音、搜索结果流）翻页根本不需要显示“共 38,294,102 条”，改成“加载更多 / 上一页下一页”游标分页，前端不再每页都发一次昂贵的全表 COUNT。

## 关键对比或 SQL 示例

| 写法 | 统计对象 | NULL 是否计入 | 空字符串 `''` 是否计入 | InnoDB 全表扫描性能对比 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `count(*)` | 行本身 | 计入（只要这行存在） | 计入 | 基准（快，官方推荐） | 扫描成本最小的二级索引并判断行可见性 |
| `count(1)` | 常量表达式 1 | 计入 | 计入 | 与 `count(*)` 基本完全一致 | `1` 不是第一列，优化器按常量非 NULL 处理等价于 `count(*)` |
| `count(col)`（可 NULL 列） | col 列的表达式值 | **不计入** | 计入 | 可能略慢（多 NULL 判断/索引选择差异） | 结果可能小于 `count(*)` |
| `count(col)`（NOT NULL 列） | col 列的值 | 列本身不可能有 NULL | 计入 | 接近 `count(*)` | 结果与 `count(*)` 相同，但语义写法和聚合项不同 |
| `count(DISTINCT col)` | col 去重后的值 | 不计入 NULL | 单独算作一种值 | 开销最大（需去重，如临时表/排序） | 统计去重非空值个数 |
| `sum(col IS NOT NULL)` | 布尔判断求和 | 跳过（条件为假计0） | 计入（为1） | 与 count(col) 逻辑等价 | 一种替代验证写法 |

```sql
CREATE TABLE user (
    id INT PRIMARY KEY AUTO_INCREMENT,
    name VARCHAR(32) NULL,
    status TINYINT NOT NULL DEFAULT 0,
    KEY idx_name (name)
) ENGINE=InnoDB;

INSERT INTO user (name, status) VALUES
('Alice', 1),
(NULL, 0),        -- name 为 NULL
('', 1),          -- name 为空字符串
(NULL, 1);

-- 以上表数据（共 4 行）执行结果：
SELECT count(*) FROM user;           -- 结果：4（所有行）
SELECT count(1) FROM user;           -- 结果：4（等价于 count(*)）
SELECT count(0) FROM user;           -- 结果：4（0 也是常量，证明 1 不是“第一列”）
SELECT count(name) FROM user;        -- 结果：2（跳过 2 个 NULL；空字符串 '' 被计入！）
SELECT count(status) FROM user;      -- 结果：4（status 是 NOT NULL 列）
SELECT count(DISTINCT name) FROM user; -- 结果：2（忽略 NULL，'Alice' 和空字符串 '' 共 2 个不同非 NULL 值）

-- 查看 count(*) 实际扫描的是哪棵索引（关注 key 与 type，通常为 index 覆盖扫描）
EXPLAIN SELECT count(*) FROM user;
EXPLAIN SELECT count(name) FROM user;

-- 近似总行数查询（仅适合粗估，可能有 40%~50% 以上误差，勿用于精确业务）
SELECT TABLE_ROWS
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user';
```

## 面试高频追问与避坑点

1. **`count(1)` 里的 1 代表第一列吗？换成 `count(2)` 行不行？** 完全不是。`1` 是常量值，写 `count(2)`、`count(123)`、`count('a')` 结果都等于 `count(*)`。但是写 `count(NULL)` 永远是 0（每行表达式都是 NULL，全部被跳过），写 `count(1+NULL)` 也是 0——这类面试脑筋急转弯能一秒识别。
2. **网上流传的“性能排序 `count(字段)` < `count(1)` < `count(*)`”对不对？** 在 InnoDB 里**后半段不对**。`count(1)` 与 `count(*)` 在优化器和服务端处理上几乎等价，实测执行计划（`EXPLAIN`）扫描同一个索引、返回同样 `rows`，没有任何本质性能差距。`count(非 NULL 字段)` 有时和 `count(*)` 差不多，但 `count(*)` 无需读取具体列值去判空，语义最干净，官方唯一推荐写法就是 `count(*)`。
3. **为什么 MyISAM 换成 InnoDB 后，后台管理系统打开分页列表突然卡死了？** 因为老 MyISAM 的 `SELECT count(*) FROM 大表` 直接读表头计数器秒回，改成 InnoDB 后变成真实扫描大索引计数，而管理后台每个分页页码跳转都要跑一遍 `COUNT(*)`，几千万行全扫直接拖慢甚至超时。面试聊到这个真实场景，比单纯背概念要加分得多。
4. **`count(*)` 在 RR 事务里第一次和第二次执行结果会不一样吗？** 如果是**普通快照读 `SELECT count(*) FROM t`**（不加 `FOR UPDATE`），RR 下两次结果一定一样（即使中间别人插入并提交了 100 行，ReadView 固定，不可见的新行不计入）。但如果事务里混用了当前读（比如自己 `UPDATE t SET status=1` 把别人刚插入的行也一并更新了——当前读操作的是最新数据！），接下来普通快照读 count 也可能因为“自己更新过的行对自己可见”而发生变化。另外 RC 下普通两次 count 结果也可能不同（每次新 ReadView）。
5. **有 `WHERE` 条件时 count 走覆盖索引就一定快吗？** 不一定，要看命中比例（选择性）。比如 `status = 0` 命中了表里 90% 的几百万行，二级索引 `(status)` 覆盖扫描完后还要逐行做 MVCC 可见性判断，扫描量依然巨大。此时与其纠结 `count` 写法，不如在 SQL 里加更精准的时间范围条件缩小过滤范围，或走上面说的大表计数架构方案（汇总表 / Redis 计数 / 近似值）。
