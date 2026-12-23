---
title: "Redis Zset 的实现原理是什么？"
order: 51
difficulty: "简单"
frequency: "高频"
summary: "解析 ZSet 在 listpack 与跳表编码间的选择、dict+skiplist 双结构分工以及同分字典序和范围查询复杂度。"
---

## 核心结论

Redis ZSet（有序集合）同时支持“按成员 O(1) 查分数”和“按分数有序范围/排名查询”，靠**双索引结构配合**实现：Redis 7 中小 ZSet 默认用紧凑的 **listpack**，当成员数量或成员长度超过阈值后升级为 **`skiplist` 编码**。跳表编码在 C 结构里不是单纯一个跳表，而是 **`zset { dict *dict; zskiplist *zsl; }`**：哈希表 `dict` 维护 `member -> score` 保证 O(1) 查分、去重和判断成员是否存在；跳表 `zskiplist` 按分数维护有序节点，借助 `span`（跨度）实现 O(log N) 定位排名和 O(log N + M) 范围查询。排序规则是先比浮点 `score`，分数相同时按成员字符串的字节字典序排列。

## 底层原理 / 机制

### 1. 两种编码与转换阈值（注意 Redis 6/7 差异）

ZSet 的 `type` 都是 `zset`，但 `encoding` 不同：

- **小 ZSet（listpack）**：所有成员和分数紧凑存进一段连续字节序列。因为数据量小（默认成员数 ≤128，且单个 member 字符串长度 ≤64 字节），省掉了节点指针、SDS 头和哈希桶开销，查询是短数组线性扫描，CPU cache 友好。Redis 6.2 及更早默认使用 **ziplist**（配置 `zset-max-ziplist-entries`、`zset-max-ziplist-value`）；**Redis 7.0** 起替换为 listpack，对应参数改名为 `zset-max-listpack-entries 128`、`zset-max-listpack-value 64`。
- **大 ZSet（skiplist 编码）**：当新增成员后成员数超过 entries 阈值，或新成员字符串长度超过 value 阈值，执行编码转换。之后即使删除成员回到阈值以下，也不会自动降回 listpack。Lua 脚本、RDB 加载等路径同样遵守编码转换约束。

转换发生在写入满足超限条件时；只更新已有成员的分数（成员字符串长度没变、成员数没变）通常不会把 listpack 撑爆阈值。

### 2. 跳表编码的内部：dict 和 zskiplist 如何配合

`zset` 结构体（`server.h`）只有两个指针：`dict` 和 `zsl`：

- **`dict`（哈希表）**：key 是 member 的字符串对象，value 指向该 member 的 score（double 值存储在字典值联合或指针编码中，源码里以 `(void *)(uintptr_t)` 等方式关联）。作用是让 `ZSCORE`、`ZADD` 判断成员是否已存在、更新分数时 O(1) 找到旧值。如果只有跳表，更新一个成员分数得先 O(log N) 查找、删除再插入；有了 dict 就能 O(1) 定位分数。删除成员时也从 dict 拿到定位依据并在跳表删除。
- **`zskiplist`（跳表，`t_zset.c`）**：头节点（dummy header）、尾指针 `tail`、当前最大层数 `level`、节点总数 `length`（所以 `ZCARD` 直接读 `length`，O(1)）。每个 `zskiplistNode` 保存：
  - `ele`：成员字符串对象（注意跳表和 dict 共享同一个成员对象引用，避免存两份字符串）；
  - `score`：IEEE 754 `double` 分数；
  - `backward`：后退指针（每层只有一条前向链，反向遍历经层 0 后退即可，`ZREVRANGE` 和 `ZPOPMAX` 都从 tail/底层高效走）；
  - `level[]` 柔性数组：每个元素含 `forward`（第 i 层前向指针）和 **`span`**（从当前节点沿该 forward 指针跳到下标目标节点之间跨越的底层节点数）。

插入时随机生成节点层数：按 `p = 0.25` 概率逐层晋升，最大层数 `ZSKIPLIST_MAXLEVEL = 32`，期望节点层指针数约为 `1/(1-p) ≈ 1.33`。跳表保持确定性严格排序（**不是随机跳表无序**）：比较函数先比较 double 分数，分数相等时用 `sdscmp` 按字节字典序比较 member（二进制安全，不是按 locale 或拼音），因此同分成员顺序唯一确定。

### 3. span 跨度让 ZRANK 也只需 O(log N)

普通跳表能找到节点位置，却不知道它前面有多少元素。`span` 记录沿某层 forward 指针一跳跨过多少个底层节点，从顶层向下查找时累加 `span`，到目标位置就得到前面元素数，因此 `ZRANK`/`ZREVRANK` 是 **O(log N)**：

- `ZADD` 新插或改分：dict 查重 + 跳表 O(log N) 定位并局部更新各层 forward/span。
- `ZSCORE`/`ZCARD`：dict 查询和读 `length` 都是 O(1)。
- `ZRANGE`/`ZRANGEBYSCORE`：O(log N) 定位边界后沿第 0 层链表取 M 个，为 **O(log N + M)**；`ZCOUNT` 用首尾跨度 O(log N)。

分数不允许 `NaN`（`ZADD key nan m` 报参数错误），支持 `-inf`/`+inf` 和排他区间语法 `(score`（如 `(10` 表示 >10）；字典序区间支持 `-`、`+`、`[`、`(`，但 `ZRANGEBYLEX` 只应在成员同分时使用，因为全局主排序是 score，跨不同 score 时成员字典序并不连续。

## 关键对比或命令示例

| 操作 | 跳表编码复杂度 | 依赖字段/结构 |
| --- | --- | --- |
| `ZSCORE key member` | O(1) | `dict` 哈希表直接查 member |
| `ZCARD key` | O(1) | `zsl->length` 节点计数 |
| `ZADD`（新插/改分） | 平均 O(log N) | 跳表多层查找 + 局部 forward/span 更新 + dict 更新 |
| `ZRANK` / `ZREVRANK` | O(log N) | 跳表遍历累加 `span` |
| `ZRANGE` / `ZRANGEBYSCORE` | O(log N + M) | O(log N) 定位起点 + 底层链表顺序返回 M 个 |

```bash
# 基础写入与分数条件选项（GT/LT 为 Redis 6.2 起支持的 ZADD 选项）
redis-cli ZADD rank 100 alice 85 bob 100 carol
redis-cli ZADD rank CH 95 bob            # CH：返回被修改分数的成员数，而不是新增成员数
redis-cli ZSCORE rank bob
redis-cli ZCARD rank

# 同分测试：alice 与 carol 同为 100 分时，按 member 字节字典序排列
redis-cli ZRANGE rank 0 -1 WITHSCORES

# Redis 6.2+ 统一 ZRANGE 语法：按分数倒序取 Top 2（避免先全量拉取）
redis-cli ZRANGE rank 100 50 BYSCORE REV LIMIT 0 2 WITHSCORES
# 旧版等价写法：ZREVRANGEBYSCORE rank 100 50 LIMIT 0 2 WITHSCORES

# 查看当前编码和阈值（小 ZSet 输出 listpack，超阈值输出 skiplist）
redis-cli OBJECT ENCODING rank
redis-cli CONFIG GET zset-max-listpack-entries
redis-cli CONFIG GET zset-max-listpack-value
```

## 面试高频追问与避坑点

1. **跳表节点里已经有 member，为什么还要 `dict`？** 跳表按 `(score, member)` 排序，只给 member 不知 score 时查找仍要 O(log N)；`dict` 存 `member -> score` 让 `ZSCORE` O(1) 返回，修改分数时也能快速找到旧节点位置删除重插。
2. **double 分数有精度问题吗？** 有 IEEE 754 精度限制：整数超过 `2^53` 后不再逐整数精确，小数累加也有舍入误差。毫秒时间戳在 2^53 内安全，但超大 ID 或精确金额不宜直接拿浮点等值比较。
3. **分数相同时按什么顺序排？** 按 member 的二进制字节字典序（`sdscmp`），中文 UTF-8 字节序不等于拼音顺序；需要拼音排序得把拼音编码进 member 或预先映射成分数。
4. **`ZRANGEBYLEX` 为什么要求成员分数相同？** ZSet 全局主序是 score，只有同分区间内 member 才按字典序物理连续。跨不同 score 时字典序元素分散在各分数段，`ZRANGEBYLEX` 沿底层链扫出的结果不保证直觉字典序。
5. **小 ZSet 超过阈值后能退回 listpack 吗？** 通常不能。listpack/ziplist 转 `skiplist` 编码是写入超阈值触发的单向升级，删除成员降回阈值以下也不会自动降回，避免频繁重编码抖动。

