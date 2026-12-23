---
title: "Redis 和 Memcached 有哪些区别？"
order: 9
difficulty: "中等"
frequency: "高频"
summary: "从数据结构、持久化、高可用、多线程模型、内存淘汰和集群方式对比 Redis 与 Memcached 并给出选型建议。"
---

## 核心结论

Redis 和 Memcached 都能做内存键值缓存，但定位差异明显：**Memcached 是极简的多线程内存对象缓存系统，核心价值是“存字节串、LRU/Slab 淘汰、多线程吞吐、无持久化负担”；Redis 则是功能丰富的内存数据结构与服务平台**，提供 Hash/List/Set/ZSet/Stream 等结构、Lua 脚本、RDB/AOF 持久化、主从复制、哨兵和 Cluster 集群。简单说，Memcached 更像“共享内存对象池”，Redis 更像“内存型数据结构与协调中间件”。如果只需要无状态缓存且追求多核简单读写，Memcached 很有竞争力；如果需要丰富操作、持久化、高可用切换或分布式锁等能力，Redis 几乎是默认选项。

## 底层原理 / 机制

### 1. 数据模型与协议

Memcached 只存 key -> value 字节串（value 对服务端是不透明的字节块），不提供原生 List、Set、ZSet、Hash 等二级结构，也不支持服务端 Lua 脚本或 Pub/Sub。它支持基础 `get/set/add/replace/append/prepend/delete/incr/decr`、批量 `get`（一次 socket 请求返回多个结果）以及 `gets`/`cas` 乐观锁校验（CAS unique token）。默认单个 item 上限通常为 **1MB**（可配置 `-I` 调整，但大 item 会显著恶化 Slab 利用率与网络成本）。

Redis 的 value 支持 String（最大 512MB）、Hash、List、Set、ZSet、Stream 等，并提供数百条服务端命令。客户端通过 RESP 协议与 Redis 交互（兼容 Redis 6 RESP2、Redis 7 可选 RESP3），也可以执行 Lua 脚本把多步逻辑放到服务端原子运行。Memcached 协议有文本和二进制两种，语义简单直接，适合只追求 GET/SET 的缓存客户端。

### 2. 线程模型与网络处理

Memcached 原生就是**多线程事件循环架构**：主线程或 listener 接收连接后分派给多个 worker 线程，各 worker 用 epoll/libevent 处理连接事件；内部哈希表和 Slab 元数据通过锁保护。在纯简单 GET/SET、连接数高、key/value 小的场景下，Memcached 能多核并行扩展吞吐。锁粒度与多核缓存一致性也会带来开销，但相比单线程事件循环更不容易卡在单核网络包处理上。

Redis 6/7 的传统核心命令执行是主线程串行模型，优势是命令天然原子、数据结构无需复杂并发锁；Redis 6.0 引入 IO 多线程分担 socket 读写和解析，后台 BIO 线程处理 fsync/lazyfree，但复杂命令、大对象或慢脚本仍会阻塞核心执行。因此在“全是简单小 key 的超高并发纯缓存”场景，Memcached 的多核并行有天然优势；在“多步原子状态操作”场景，Redis 的单线程原子命令和 Lua 反而更安全省事。

### 3. 持久化与高可用

Memcached **没有官方原生持久化机制**，进程重启后数据即丢失（它是纯缓存，重启冷启动应配合数据库回源限流），也没有官方内置的主从复制、故障转移或集群管理。多实例扩容通常由客户端做**一致性哈希分片**：客户端根据 key 哈希把请求路由到不同 Memcached 节点；某节点挂了，客户端一致性哈希会把映射到该节点的 key 重路由到相邻节点（导致部分 key 未命中回源），而不是自动把数据迁到备用副本。

Redis 支持 RDB 快照、AOF 日志和混合持久化；支持异步主从复制与 Sentinel 哨兵自动主备切换，也支持原生 Redis Cluster 按 16384 哈希槽做服务端分片与故障转移。Redis 还可以开启 `WAIT` 或副本数量限制缩小丢数据窗口，但其复制默认仍是异步。Memcached 的“无持久化无复制”是刻意简化设计，降低运维成本和复杂度；代价是缓存雪崩保护和会话等重要状态不能单靠 Memcached 节点本身保证。

### 4. 内存分配、过期与淘汰

Memcached 用 **Slab 分配**：按预定义大小档位（默认增长因子约 1.25）切出固定 chunk，item 放入不小于自身大小的最小 slab class。空间满时主要在该 class 内复用已过期或 LRU 尾部 item，可能出现某些档位空间闲置、另一些档位频繁淘汰的 Slab 碎片/失衡；过期主要依赖访问时惰性检查与空间复用。

Redis 用 jemalloc 等分配器，`maxmemory-policy` 支持 `noeviction`、`allkeys-lru`、`volatile-lru`、`allkeys-lfu`、`volatile-lfu`、`volatile-ttl` 等（LFU 自 Redis 4.0 引入），过期采用惰性删除加主动采样删除，并可 lazyfree。注意缓存场景若误用 `volatile-*` 且大量 key 没设 TTL，内存满后会因无可淘汰键直接报 OOM 拒写。

## 关键对比或命令示例

| 维度 | Redis 6/7 | Memcached |
| --- | --- | --- |
| 类型 | String/Hash/List/Set/ZSet/Stream 等 | 纯字节串 |
| 单 value 上限 | String 512MB | 默认约 1MB（`-I` 可调） |
| 服务端脚本 | Lua 原子脚本 | 无，仅 `gets/cas` 乐观并发 |
| 持久化与高可用 | RDB/AOF、主从、Sentinel、Cluster | 原生无持久化无复制，客户端分片 |
| 线程模型 | 命令单线程 + IO/后台线程 | 多 worker 线程并行 |
| 集群方式 | 服务端 16384 槽 | 客户端一致性哈希 |
| 典型定位 | 缓存 + 数据结构 + 协调服务 | 极简多核纯缓存 |

```bash
# Redis：NX 加 TTL、原子计数与 Lua
redis-cli SET cache:user:1 '{"name":"Tom"}' EX 300 NX
redis-cli INCR stats:pv

# Memcached 文本协议：flags=0, exptime=300秒, bytes=15
printf 'set user:1 0 300 15\r\n{"name":"Tom"}\r\nget user:1 user:2\r\nquit\r\n' | nc 127.0.0.1 11211
# 查看 slab 统计：evictions 非零说明空间不足发生淘汰
printf 'stats slabs\r\nquit\r\n' | nc 127.0.0.1 11211
```

迁移一个易踩坑细节：Memcached 的 `exptime` ≤30 天（2592000 秒）按相对秒解释，**超过 30 天会被当作 Unix 时间戳**；传“30 多天后的秒数”会导致写入后看起来立刻过期。Java 客户端 Redis 常用 Jedis/Lettuce/Redisson，Memcached 常用 xmemcached/spymemcached。

## 面试高频追问与避坑点

1. **纯小 key 缓存谁更快？** 看负载。简单 GET/SET 且单核网络包处理饱和时，Memcached 多 worker 能吃多核红利；多键原子逻辑或 Lua 减少网络往返时 Redis 常更优。必须用真实 value 大小、连接数和 RTT 压测，不能只背线程模型结论。
2. **Memcached 批量 `get k1 k2` 是原子快照吗？** 不是，只是单次网络往返省去多次 RTT，不保证各键同一时刻一致。Redis 的 `MGET` 单机是一条命令，但在 Cluster 跨槽时也需客户端拆分，无跨节点原子性。
3. **Memcached 宕机为何易雪崩？如何防？** 客户端一致性哈希把故障节点的 key 重映射或判未命中，大量请求同时回源 DB。应配连接超时、熔断降级、本地缓存兜底、回源单飞（singleflight）限流与实例预热。
4. **Redis 能直接平替 Memcached 吗？** 大多可以，但要核对淘汰策略（纯缓存常用 `allkeys-lru`，勿在 `volatile-*` 下漏设 TTL）、持久化开销（纯缓存通常关闭 AOF 或谨慎设 fsync）以及 TTL 语义差异。
5. **Memcached CAS 与 Redis WATCH/Lua 的区别？** CAS 通过 `gets` 拿版本号再 `cas` 提交，冲突失败由客户端重试；`WATCH + MULTI/EXEC` 在监视键被改时让 `EXEC` 放弃重试；Lua 则在服务端一次完成读-判-写，省去冲突重试与多轮 RTT，但长脚本会阻塞主线程。
