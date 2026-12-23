---
title: "Redis 的 hash 是什么？"
order: 8
difficulty: "中等"
frequency: "高频"
summary: "解析 Redis Hash 类型的语义、listpack/hashtable 编码转换、渐进式 rehash 与常用命令和遍历避坑点。"
---

## 核心结论

Redis 的 Hash 是一种**“外层 key -> 内部字段 field -> 值 value”**的映射类型：在一个 Redis 键里存放一组 field-value 对，适合表达用户、商品、配置等对象或一组同类属性。它与底层全局键空间哈希表是两个层次的概念：外层键空间用 dict 定位这个 Hash 对象，Hash 内部在小数据量时用连续紧凑编码（Redis 7 为 listpack，Redis 6 主要为 ziplist），元素或字段变大后转为 **dict 哈希表编码**。Hash 的字段级增删改查很方便，但**整个 Hash 仍是一个 Redis key**：超大 Hash 会成为 Big Key，字段级别在 Redis 7.0 及更早版本没有独立 TTL（Redis 7.4 才加入哈希字段过期能力）。

## 底层原理 / 机制

### 1. 语义模型：一个键里的二级映射

Redis 实例本身维护一个全局字典 `db->dict`：键是外层 key 的 SDS，值是 `redisObject`。对于类型为 `OBJ_HASH` 的对象，`ptr` 指向紧凑编码结构或一个 `dict`（哈希表）。因此执行 `HSET user:1001 name Alice` 时，先在全局字典找 `user:1001`，再在其内部结构里查找或写入 field `name`。Hash 的 field 名和 value 都按字符串处理（field 可以是任意二进制安全字符串，但 value 是 Redis 字符串对象，不会像 String 顶层值那样做整数专用编码存储语义优化——具体内部编码随版本而定）。

字段不存在时 `HGET` 返回 nil；删除最后一个 field 后，Redis 会把外层 key 整个删除（空集合/空哈希/空列表等默认不会作为空容器保留在 Redis 数据库里）。这点和某些业务 map 保留空对象的行为不同。

### 2. 紧凑编码 listpack（以及早期 ziplist）

当新建或更新 Hash 时，如果 field 和 value 的长度都不超过 `hash-max-listpack-value`（默认常见为 64 字节），且 field 总数不超过 `hash-max-listpack-entries`（默认常见为 128），Hash 就采用 listpack 紧凑编码。listpack 是一整块连续内存，把 field 和 value 交替存放，减少每个元素独立的指针、字典条目和分配器头开销，内存非常省，对小对象 CPU 缓存也友好。

代价是按 field 名查找或更新时需要按顺序扫描 listpack 项，复杂度为 O(N)，不过因为 N 很小（默认百余个以内）且数据连续在内存里，实测常比指针跳转的哈希表还快。一旦任意写入字段或 value 长度、字段总数超过阈值，Redis 会把整个紧凑结构逐个转成哈希表节点（dict 编码）。这个转换是单向的：之后即使把字段删到很少，也不会自动降级回 listpack，避免反复重构导致抖动。Redis 6 对应旧参数名 `hash-max-ziplist-entries`、`hash-max-ziplist-value`；部分 7.x 版本保留兼容别名或默认配置调整，生产可用 `CONFIG GET` 确认。

### 3. hashtable 编码与渐进式 rehash

转为 hashtable 后内部使用通用 `dict`，含两张表 `ht[2]` 与游标 `rehashidx`。平时只用 `ht[0]`；当负载因子 `used/size >= 1`（有 BGSAVE/AOF rewrite 子进程时为减少 COW 常推迟到约 5 倍）触发扩容，或空间闲置过多触发缩容时，新表放入 `ht[1]`。

迁移由**渐进式 rehash**完成：每次把 `rehashidx` 桶的链表迁入 `ht[1]`，普通增删查操作顺手推进少量桶，定时 cron 也参与推进。rehash 期间查询与更新会兼顾两张表，新增一律写 `ht[1]`，使 `ht[0]` 只减不增；清空后释放旧表并令 `rehashidx = -1`。这避免了一次迁移百万桶的长时间阻塞，代价是迁移期双表并存、内存略高。

### 4. 过期与删除机制

外层 Hash key 可设 TTL，过期整个 key 被删。Redis 7.0 及以前 field 没有独立 TTL（7.4 才引入哈希字段过期命令）；需要字段级生命周期通常拆成独立 key（Cluster 下用 hash tag 保持同槽）。`HSET` 修改字段通常保留外层 key 的 TTL，而覆盖式 `SET` 会清除 TTL；为保证缓存刷新后过期时间可控，生产代码应显式 `EXPIRE` 或配合 Lua/管道统一设置。

## 关键对比或命令示例

| 编码 | 典型默认阈值 | 复杂度 | 内存特点 |
| --- | --- | --- | --- |
| listpack（6.x 主要 ziplist） | 字段数 ≤128，单项 ≤64B | O(N)，N 很小 | 连续内存最省 |
| hashtable（dict） | 超任一阈值单向转换 | 平均 O(1) | 桶+节点开销较大 |

```bash
redis-cli HSET user:1001 name 'Alice' age 18
redis-cli HSETNX user:1001 role 'reader'
redis-cli HMGET user:1001 name age nonexist
redis-cli HINCRBY user:1001 login_count 1
redis-cli EXPIRE user:1001 3600
redis-cli OBJECT ENCODING user:1001
redis-cli MEMORY USAGE user:1001

# 分批遍历大 Hash：COUNT 是提示值，游标返回 "0" 才完成一轮
redis-cli HSCAN user:1001 0 MATCH '*' COUNT 100
```

若要先校验库存字段再扣减，用 Lua 原子执行 `HGET`/`HINCRBY` 判断，避免客户端先读后写覆盖；但 Lua 里同样不要跑 `HGETALL` 拉超大 Hash。

## 面试高频追问与避坑点

1. **`HGETALL` 与 `HSCAN` 怎么选？** `HGETALL` 一次 O(N) 返回全部字段，大 Hash 会阻塞主线程并撑大输出缓冲；`HSCAN` 游标分批受控，但 rehash 或并发修改期间可能返回重复项、不提供快照，业务需按 field 幂等去重并迭代到游标为 `"0"`。
2. **字段删光了为什么内存仍比小 Hash 大？** 编码转换不可逆，不会从 hashtable 退回 listpack/ziplist；即使 dict 缩容，节点和桶开销仍高于紧凑编码。回收超大 Hash 内存通常拆分重建或删除重建，而非逐个删字段。
3. **`HSET` 会清掉 TTL 吗？** 常规 `HSET` 保留外层 key 的 TTL（覆盖式 `SET` 会清），但如果字段删空导致 key 被删，TTL 自然消失。业务写入后显式设置 `EXPIRE` 最稳妥。
4. **字段很多的大对象适合 Hash 吗？** 不一定。转 hashtable 后每字段内存开销明显高于紧凑 JSON String，`HGETALL`、持久化和复制成本也高；总是整存整取可用压缩 JSON String，频繁单字段原子改才更能发挥 Hash 优势。
5. **渐进式 rehash 中会查不到刚写的字段吗？** 不会。新插入只写 `ht[1]`，查找/更新/删除都按桶位置兼顾 `ht[0]` 与 `ht[1]`；只是 rehash 期间单次查询可能多查一张表并附带迁移工作，常数开销略增。
