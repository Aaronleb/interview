---
title: "Redis 中常见的数据类型有哪些？"
order: 6
difficulty: "简单"
frequency: "高频"
summary: "系统对比 Redis 五大核心类型与 Bitmap、HyperLogLog、GEO、Stream 等扩展结构的底层编码、命令和适用边界。"
---

## 核心结论

Redis 常说的五大基础类型是 **String、Hash、List、Set、Sorted Set（ZSet）**，此外还有 **Stream**（Redis 5.0 引入）以及建立在 String 或 ZSet 之上的 **Bitmap、Bitfield、HyperLogLog、GEO** 等用法。面试高分点不能只背名字和命令，而要说明“**逻辑类型与内部编码分离**”：同一个逻辑类型会根据元素数量、长度和版本选择不同底层编码，例如 Redis 7 中 Hash 和 ZSet 在元素少而小时使用 listpack（Redis 6 常用 ziplist），达到阈值后转为哈希表或跳表加字典结构。选错类型或把逻辑类型当成固定编码，往往导致 Big Key、内存膨胀或性能误判。

## 底层原理 / 机制

### 1. String：最通用的键值字节序列

String 是最基础的类型，Redis 里的字符串值可以存任意二进制数据（包括图片片段或序列化字节），最大支持 **512MB**。底层值对象通常由 SDS（Simple Dynamic String）表示，小整数可能使用共享整数对象或整数编码优化，短字符串（经典阈值 44 字节，结合对象头与分配器 64 字节档位优化）可能使用 embstr。支持 `GET/SET/APPEND/STRLEN/GETRANGE`、`INCRBY/DECRBY/INCRBYFLOAT`、`GETSET`（旧版）、`SET NX/XX/EX/PX/KEEPTTL/GET` 等语义。Redis 6.2 起 `SET` 整合的 `GET` 选项可方便地原子取旧值。适用于缓存 JSON、计数器、验证码、分布式锁 token；但要注意 String 存大 JSON 局部更新需整体读写，字段多且常局部修改时 Hash 更省流量。

### 2. Hash：键下的一层字段映射

Hash 是一个 key 对应多个 field-value 对，适合存对象属性，如 `user:1001` 下存 `name`、`age`。常用命令有 `HSET/HGET/HMGET/HDEL/HEXISTS/HLEN/HINCRBY/HGETALL` 和游标遍历 `HSCAN`。Redis 7 中字段数不超过 `hash-max-listpack-entries`（默认 128）且 field/value 不超过 `hash-max-listpack-value`（默认 64B）时用 listpack，超出转 hashtable；Redis 6 用对应 ziplist 参数（如 `hash-max-ziplist-entries`）。大 Hash 仍是单 key，有热点与 Big Key 风险。

### 3. List：有序可重复的双端队列

List 元素有序、允许重复，按插入顺序排列。常用命令：`LPUSH/RPUSH`、`LPOP/RPOP`（支持 count 参数是较新版本特性）、`LRANGE`、`LLEN`、`LINDEX`、`LSET`、`LREM`、`LTRIM`、`LMOVE`、`BLPOP/BRPOP`、`BLMOVE`。内部编码在较新版本主要是 **quicklist**：由多个 listpack（早期为 ziplist）节点组成的双向链表，在紧凑存储和两端快速操作之间折中，参数 `list-max-listpack-size`（旧名 `list-max-ziplist-size`）控制每个节点大小。适用于时间线、简单消息列表、任务队列；注意 List 没有 Stream 的消费组确认语义。

### 4. Set：无序唯一成员集合

Set 成员唯一且无序，支持 `SADD`、`SREM`、`SISMEMBER`、`SMISMEMBER`（多成员存在性检查）、`SMEMBERS`、`SCARD`、`SPOP`、`SRANDMEMBER` 以及集合运算 `SINTER`、`SUNION`、`SDIFF` 和 `SSTORE` 变体。底层编码与版本相关：早期版本纯整数成员且数量小于 `set-max-intset-entries`（默认 512）时用 intset，其他情况用 hashtable（空键删除）；Redis 7.2 起还为非整数小集合引入 listpack 编码，配置参数随版本演进。Set 适合标签、共同好友、去重和抽奖去重；`SMEMBERS` 会一次返回全部元素，大集合应改用 `SSCAN`。

### 5. Sorted Set（ZSet）：带分数的有序集合

ZSet 的每个 member 唯一并关联一个 `double` 类型的 score，按 score 排序（同分按成员字典序），支持按排名或分数区间查询。核心命令：`ZADD`（支持 `NX/XX/GT/LT/CH/INCR` 等选项）、`ZSCORE`、`ZINCRBY`、`ZCARD`、`ZCOUNT`、`ZRANGE`（新版统一支持 `BYSCORE/BYLEX/REV` 等）、旧写法 `ZRANGEBYSCORE`、`ZREVRANGE`、`ZRANK/ZREVRANK`、`ZREM`、`ZPOPMIN/ZPOPMAX`、`ZSCAN`。内部结构在 Redis 7 中元素少且小时用 listpack，超阈值转为 **skiplist（跳表）+ dict（字典）**：跳表支撑 O(log N) 级别范围与排名检索，dict 支撑按 member O(1) 找 score。常用于排行榜、延迟队列、带权重的优先级队列。

### 6. Stream 与扩展结构

Stream 是带消息 ID（毫秒时间-序号）的追加日志，支持消费者组 `XGROUP CREATE`、`XREADGROUP`、`XACK`、`XPENDING`、超时消息认领 `XAUTOCLAIM`（6.2+）与裁剪 `XDEL/XTRIM`，内部以 radix tree 索引消息块。Bitmap 是对 String 的位操作接口（`SETBIT/GETBIT/BITCOUNT`），HyperLogLog 用 String 承载估算基数结构（`PFADD/PFCOUNT`），GEO 则基于 ZSet 的 GeoHash 分数（`GEOADD`、`GEOSEARCH` 自 6.2 起提供）。

## 关键对比或命令示例

| 类型 | 特点 | 典型命令 | 常见误用 |
| --- | --- | --- | --- |
| String | 最大 512MB 字节串 | `SET EX`、`INCRBY` | 超大 JSON 高频整体改写 |
| Hash | field-value 映射 | `HSET`、`HMGET` | 对超大 Hash 用 `HGETALL` |
| List | 双端有序可重复 | `LPUSH`、`BRPOP` | 无备份确认当可靠 MQ |
| Set | 成员唯一无序 | `SADD`、`SINTER` | 大集合全量求交阻塞 |
| ZSet | score 排序 | `ZADD`、`ZREVRANGE` | 单 key 排行做成全站热点 |
| Stream | 日志与消费组 | `XADD`、`XACK` | 只消费不 ACK 不裁剪 |

```bash
redis-cli HSET user:1001 name 'Alice' age 18
redis-cli OBJECT ENCODING user:1001
redis-cli ZADD board 100 'u1' 120 'u2'
redis-cli ZREVRANGE board 0 1 WITHSCORES
# COUNT 是提示值，游标返回 "0" 才表示本轮扫描完成
redis-cli HSCAN user:1001 0 MATCH '*' COUNT 100
```

## 面试高频追问与避坑点

1. **逻辑类型和底层编码是一回事吗？** 不是。`TYPE` 返回逻辑类型，`OBJECT ENCODING` 返回内部编码（如 listpack、hashtable、skiplist）。超阈值会升级编码且通常不可逆：即使后来删掉大量字段也不会缩回紧凑编码，避免反复抖动。
2. **为什么 Redis 7 用 listpack 替代许多 ziplist？** ziplist 每个元素记录前一个元素长度，中间插入或扩容导致前驱长度字节数变化时可能触发连锁更新；listpack 记录自身长度并支持反向定位，规避了这一风险。quicklist 在演进中也改用 listpack 节点。
3. **String 上限 512MB 就能存几百 MB 吗？** 极不建议。超大 value 放大网络带宽、输出缓冲、复制和删除延迟尖刺。大对象应拆分压缩，文件放对象存储；同时 `SET` 覆盖旧 value 默认会清除 TTL，需注意。
4. **Stream 与 List 做队列的核心差异？** List 被 `LPOP/BRPOP` 弹出即移出，消费者宕机即丢；Stream 读取不移除消息，消费组用 PEL 记录未 ACK 项，可用 `XPENDING/XAUTOCLAIM` 重投或接管超时消息，只有 `XDEL/XTRIM` 才清理。
5. **Hash 和 String 存 JSON 怎么选？** 总是整存整取且嵌套复杂选 String JSON；平铺字段常局部更新选 Hash。注意 Redis 7.0 及以前 Hash 字段没有独立 TTL（7.4 才引入字段过期），且转 hashtable 后每字段开销不小，可用 `MEMORY USAGE` 实测。
