---
title: "Redis 通常应用于哪些场景？"
order: 3
difficulty: "简单"
frequency: "高频"
summary: "系统梳理 Redis 在缓存、分布式锁、计数排行、限流、队列与去重统计等场景的应用方式及选型边界。"
---

## 核心结论

Redis 的典型价值是用**内存级读写速度、丰富数据结构、原子操作和过期机制**，承接数据库难以高效处理的“高频读、短生命周期状态、共享协调和实时计算”类需求。最常见的场景是缓存热点数据与会话，进阶场景包括分布式锁、分布式限流、排行榜、延迟任务、轻量队列、唯一计数（UV）、地理位置查询与去重过滤。选型时不能只说“快”，还要判断业务能否容忍异步持久化带来的少量丢失、单 key 是否会成为热点、数据规模是否超出内存预算，以及队列消息是否需要严格可靠投递。

## 底层原理 / 机制

### 1. 缓存与会话存储

缓存是 Redis 最核心的用途：把数据库查询结果、接口聚合结果或热点对象序列化后放入 Redis，并设置 TTL，降低数据库 QPS 压力。缓存查询遵循 Cache Aside 思路：先读缓存，未命中再查库并回填；更新时通常先更新数据库再删除缓存。会话（Session）利用 Redis 的多实例共享和自动过期能力，让无状态应用节点可以水平扩展，通过 `EX`/`EXPIRE` 实现会话续期或超时登出。

### 2. 原子计数、限流与排行榜

Redis 单线程执行命令，`INCRBY`、`HINCRBY`、`ZINCRBY` 等命令天然原子，多个应用节点无需加数据库行锁就能并发累加。结合 `EXPIRE` 固定窗口计数或 Lua 脚本做“判断窗口余量并递增”的原子检查，可实现接口限流。有序集合（ZSet）按 score 自动排序，用分数表示积分、销量或时间戳，即可通过 `ZREVRANGE` 快速取 Top N，用 `ZRANK`/`ZREVRANK` 获取名次。

### 3. 分布式协调与队列

`SET key token NX EX 30` 提供“键不存在才写入且带过期时间”的原子语义，是轻量分布式锁的基础。若担心业务执行超锁期，生产环境常用 Redisson 的看门狗续期机制，或自行实现 Lua 校验 value 后解锁。

队列类场景可按可靠性分级选择：List 的 `LPUSH` + `BRPOP` 实现简单阻塞消费，但没有消费确认和持久化消费位点；ZSet 按执行时间戳排序，可取到期任务实现延迟队列；Redis 5.0 引入的 Stream 提供消息 ID、消费者组、`XACK` 确认和待处理列表（PEL），更接近真正的消息队列，适合中等吞吐、轻运维场景。若业务要求严格消息堆积能力、复杂路由、跨机房投递和强审计，Kafka、RocketMQ、RabbitMQ 通常更合适。

### 4. 去重统计与位置计算

Bitmap 用一个 bit 表示一个 ID 是否活跃，适合签到、在线状态和已读标记；HyperLogLog 用约 12KB 固定结构估算基数，标准误差约 0.81%，适合海量 UV 统计且允许少量误差。Redis 原生没有专门的 Bloom Filter 命令类型，常见方案是用 Bitmap 位操作配合 Lua 自己实现多个哈希函数，或使用 RedisBloom 模块。GEO 类型底层是 ZSet，把经纬度编码成 GeoHash 分数，支持附近位置检索。

## 关键对比或命令示例

| 场景 | 推荐类型/结构 | 关键命令或方式 | 主要注意事项 |
| --- | --- | --- | --- |
| 热点缓存 / Session | String 或 Hash + TTL | `GET/SET EX`、`HGETALL`、`EXPIRE` | 防击穿/穿透/雪崩，关注 Big Key |
| 分布式锁 | String（唯一 value） | `SET NX EX` + Lua 释放 | 锁超时、续期、可重入与误删 |
| 接口限流 | String 计数或 Lua | `INCR` + `EXPIRE`、Lua 原子脚本 | 固定窗口边界突刺，可改滑动窗口 ZSet |
| 实时排行榜 | ZSet | `ZINCRBY`、`ZREVRANGE WITHSCORES` | 同分排序规则、单 key 热点 |
| 简单队列 / 延迟队列 | List / ZSet | `LPUSH+BRPOP` / `ZADD+ZRANGEBYSCORE` | List 无 ACK；延迟队列取任务需原子搬移 |
| 可靠流消费 | Stream | `XADD`、`XREADGROUP`、`XACK` | 监控 PEL 积压、定期清理 Stream 长度 |
| UV / 签到 / 附近的人 | HyperLogLog / Bitmap / GEO | `PFADD/PFCOUNT`、`SETBIT`、`GEOADD/GEOSEARCH` | HLL 是估算值；GEO 需校验精度范围 |

```bash
# 缓存写入与读取续期
redis-cli SET 'cache:goods:1001' '{"price":199}' EX 300
redis-cli EXPIRE 'cache:goods:1001' 300

# 带唯一标识的安全加锁（释放时须用 Lua 比对 token）
redis-cli SET 'lock:order:1001' 'uuid-7f3a' NX EX 30

# 原子扣减积分并取前 10 名
redis-cli ZINCRBY rank:daily 15 user:9527
redis-cli ZREVRANGE rank:daily 0 9 WITHSCORES

# 固定窗口限流：Lua 保证计数和过期设置不可分割
redis-cli EVAL "local c=redis.call('INCR',KEYS[1]); if c==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return c" \
  1 'limit:ip:10.0.0.1' 60

# 延迟任务：按到期时间戳取前 10 个（生产上还需 ZREM 原子占位防重复领取）
redis-cli ZADD delay:task 1735689600000 'task:9001'
redis-cli ZRANGEBYSCORE delay:task -inf 1735689600000 LIMIT 0 10

# Stream 写入并创建消费者组读取
redis-cli XADD mq:order '*' orderId 1001
redis-cli XGROUP CREATE mq:order g1 0 MKSTREAM
redis-cli XREADGROUP GROUP g1 c1 COUNT 10 STREAMS mq:order '>'
```

## 面试高频追问与避坑点

1. **为什么不用 Redis 完全替代 MySQL？** Redis 主要数据驻留内存，成本远高于磁盘；RDB/AOF 持久化在极端宕机场景下仍可能丢失最近写入，且单节点或单分片的计算、连接和内存容量有上限。它适合作为缓存、状态与加速层，核心资金账本、强事务一致性和复杂关联查询仍应由关系型数据库承担。
2. **用 Redis List 做消息队列有什么坑？** `BRPOP` 弹出消息后若消费者宕机，消息就丢失了，没有 Stream 那样的 ACK 和 PEL 重投机制；可用 `BRPOPLPUSH` 或 `LMOVE`（Redis 6.2+）转入备份列表做简易补偿，但需要额外巡检。List 也不天然支持多消费者组各自独立消费同一批消息，因此可靠消息优先评估 Stream 或专业 MQ。
3. **HyperLogLog 的误差和合并特性是什么？** `PFCOUNT` 返回的是概率估算值，不是精确计数，单个 key 默认约使用 12KB 空间（稀疏编码阶段更小），不能用来核对精确账单或去重发奖名单。优点是多个 HLL 可以通过 `PFMERGE` 合并估算并集且内存几乎恒定，适合统计大规模独立访客趋势。
4. **GEO 是独立的数据类型吗？附近查询有什么限制？** 不是独立的底层编码，`GEOADD` 的数据实际存在 ZSet 中，经纬度被编码为 52 位 GeoHash 整数作为 score，`GEOSEARCH` 先按半径/外接矩形框筛选再精确计算距离。可以用 `OBJECT ENCODING` 验证为 zset 相关编码，同时要注意跨日期变更线或极区边界查询及距离单位参数（m/km/ft/mi）的正确性。
5. **高并发下所有场景都能靠一个 Redis 大 key 解决吗？** 不能。例如全站排行榜、全量用户标签 Hash 或超大 Set，虽然逻辑上能用单 key 表达，但会形成热点分片和 Big Key：读写集中打到一个节点，持久化 fork 与删除操作压力大。应按业务维度拆分 key（如按天/品类分榜、分桶哈希），热点读配合本地缓存或副本读分担。
