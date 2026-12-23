---
title: "Redis 的订阅发布功能是什么？你了解吗？"
order: 21
difficulty: "中等"
frequency: "中频"
summary: "解析 Redis Pub/Sub 发布订阅模型、消息投递语义、模式订阅、分片 Pub/Sub 及与 Stream/MQ 的对比。"
---

## 核心结论

Redis 发布订阅（Pub/Sub）是一种**轻量级进程间消息通信机制**：发布者用 `PUBLISH channel message` 发消息到频道，订阅者用 `SUBSCRIBE`（精确频道）或 `PSUBSCRIBE`（通配符模式）订阅，服务端把消息实时推送给当前在线订阅该频道的**所有**客户端（一对多广播扇出）。

核心特征是**即时、轻量、不持久化**：消息只在订阅者在线时投递，断线期间发布的消息直接丢弃，重连也收不到（即发即弃，at-most-once 投递）。因此适合实时广播通知、缓存失效提示、配置热更新信号、哨兵内部通信等对可靠性要求不高的场景；**不适合**需要离线堆积、断点重放、消费 ACK 的核心业务链路——后者用 Redis Stream 或专业 MQ。

## 底层原理 / 机制

### 1. 底层结构与订阅状态

服务端维护两张核心结构：

- `server.pubsub_channels`：字典，key 为频道名，value 为订阅客户端 `client` 指针链表。`SUBSCRIBE` 加入链表，`UNSUBSCRIBE`（不带参数退订全部频道）摘除。
- `server.pubsub_patterns`：模式订阅链表，每项保存通配符 pattern（如 `order:*`）及订阅它的客户端列表。每次 `PUBLISH` 都要拿频道名匹配**所有模式**，模式很多时开销线性增长。

客户端 `SUBSCRIBE` 后进入订阅推送模式：

- **RESP2**（默认旧协议）下，订阅连接处于特殊状态，**只能执行订阅类命令**（`SUBSCRIBE`/`PSUBSCRIBE`/`UNSUBSCRIBE`/`PUNSUBSCRIBE`/`PING`/`QUIT`/`RESET`），发普通 `GET` 会报错。消息以数组帧推送：`["message", <channel>, <payload>]`，模式命中则是 `["pmessage", <pattern>, <channel>, <payload>]`。若同一频道同时被精确订阅和模式订阅命中，客户端会**收到两份**（一条 message、一条 pmessage）。
- **RESP3**（Redis 6.0+，`HELLO 3` 开启）下，推送帧与普通命令回复有明确类型区分，订阅连接可以**同时执行普通读写命令**，不受 RESP2 限制。

### 2. 投递流程与复杂度

执行 `PUBLISH channel msg` 时主线程同步处理：

1. 在 `pubsub_channels` 找到频道对应客户端链表，给每个订阅者输出缓冲区写入消息帧；
2. 遍历 `pubsub_patterns` 链表做通配符匹配（支持 `*`、`?`、`[...]`），命中的客户端也写入输出缓冲；
3. 返回整数表示本次送达的接收端数量（**返回 0 不代表报错，只表示无人在线接收，消息直接丢弃**）。

时间复杂度 **O(N + M)**（N 为该频道订阅者数，M 为全局模式总数）。由于消息先写进各客户端的输出缓冲区，订阅端消费慢就会导致缓冲堆积。

### 3. 慢订阅者与可靠性边界

- **慢消费者被踢断连**：订阅者处理消息太慢，服务端输出缓冲持续增长。超过 `client-output-buffer-limit pubsub`（常见默认软限制 8MB 持续 60 秒、硬限制 32MB 立即断开）时，Redis 主动断开该连接保护自身内存，缓冲中未消费的消息随之丢失。
- **At-Most-Once 语义**：无持久化、无离线队列、无重发、无 ACK。订阅者宕机或网络闪断期间消息直接丢；好处也是不会重放历史重复消息（除非发布端自己重发）。
- **Cluster 传播**：普通 `PUBLISH` 在默认 `cluster-broadcast-pubsub yes` 下会通过集群总线（cluster bus）跨节点传播，因此连在集群其他节点上的订阅者也能收到，但代价是每次发布带来跨节点扇出流量。

### 4. Redis 7 分片发布订阅（Sharded Pub/Sub）

为解决 Cluster 普通 Pub/Sub 全集群广播放大问题，Redis 7.0 引入：

- `SSUBSCRIBE` / `SPUBLISH` / `SUNSUBSCRIBE`，以及 `PUBSUB SHARDCHANNELS`、`PUBSUB SHARDNUMSUB`。
- 分片频道名**按普通 key 计算哈希槽**，消息只发给**负责该槽位的主节点及其从节点**上的分片订阅者，不再跨无关槽位节点广播。客户端连到对应槽位节点订阅即可实现局部高效分发。

### 5. 键空间通知（Keyspace Notifications）

键空间通知底层就是 Pub/Sub：通过 `notify-keyspace-events` 配置（如 `Ex` 订阅过期事件）开启后，Redis 在过期、淘汰、写删除等事件发生时向 `__keyevent@0__:expired` 或 `__keyspace@0__:key` 等频道 `PUBLISH`。因此它同样**不保证断线不丢事件**——监听不到一次删除事件就可能让外部缓存残留脏数据。

## 关键对比或命令示例

| 特性 | Pub/Sub | Redis Stream | 专业 MQ（Kafka/RocketMQ） |
| --- | --- | --- | --- |
| 持久化与重放 | 否，离线即丢 | 是，可持久化并按 ID 重放 | 是，磁盘存储+多副本 |
| 消费组竞争消费 | 不支持（广播全收） | 支持（XGROUP/XREADGROUP） | 支持 |
| 消费 ACK 与重试 | 无 | 有（XACK/XPENDING） | 完善 ACK、重试与死信 |
| 消息堆积能力 | 无，慢订阅者被踢 | 有（XADD MAXLEN 限长） | 强磁盘堆积 |
| 典型场景 | 实时广播、轻量信号 | 轻中度可靠消息流 | 核心业务可靠消息 |

```bash
# 终端 1：精确订阅
redis-cli SUBSCRIBE news:sports
# 推送格式：1) "message" 2) "news:sports" 3) "hello"

# 终端 2：模式订阅
redis-cli PSUBSCRIBE "news:*"

# 发布与状态查询
redis-cli PUBLISH news:sports "hello"   # 返回收到消息的订阅者数，0 则消息丢弃
redis-cli PUBSUB CHANNELS "news:*"      # 活跃精确频道列表
redis-cli PUBSUB NUMSUB news:sports     # 指定频道订阅者数
redis-cli PUBSUB NUMPAT                 # 模式订阅总数

# Redis 7.0+ Cluster 分片发布订阅
redis-cli -c SSUBSCRIBE "{user}:order-events"
redis-cli -c SPUBLISH "{user}:order-events" "order-created-10086"
```

```python
# redis-py 订阅消费示例：get_message(timeout=...) 避免忙轮询打满 CPU
import redis

r = redis.Redis(host='localhost', port=6379, decode_responses=True)
pubsub = r.pubsub(ignore_subscribe_messages=True)
pubsub.subscribe('news:sports', 'config:update')

while True:
    msg = pubsub.get_message(timeout=1.0)
    if msg and msg['type'] == 'message':
        handle_event(msg['channel'], msg['data'])
```

## 面试高频追问与避坑点

1. **Pub/Sub 能保证消息不丢吗？** 不能。服务端不存离线队列，订阅者不在线时消息直接丢弃；订阅者收到消息后业务还没处理完就宕机，同样丢失。若要求不丢，可用“持久层存消息 + Pub/Sub 只做唤醒通知（收到信号去 DB/Stream 拉取）”的折中，或直接用 Stream/MQ。
2. **多个客户端订阅同一频道，能实现一条消息只被一个消费者处理吗？** 不能，Pub/Sub 是广播模型，每个订阅者都收到一份。要实现组内竞争消费，用 Redis Stream 消费者组（`XREADGROUP`），或用 List `BLPOP` 弹队列（多客户端抢同一个列表元素，弹走即得，但无 ACK 重投）。
3. **Cluster 中连节点 A 订阅，客户端在节点 B `PUBLISH` 能收到吗？** 普通 `PUBLISH` 在默认 `cluster-broadcast-pubsub yes` 下通过 cluster bus 广播到其他节点，可以收到。但 Redis 7 的分片 `SPUBLISH`/`SSUBSCRIBE` 只在负责该频道槽位的节点分片内投递，必须连对槽位节点才能收到。
4. **订阅端老是莫名断开连接，最可能是什么原因？** 优先怀疑慢订阅者触发输出缓冲上限：消费速度跟不上发布速度，服务端为该连接堆积消息直到超过 `client-output-buffer-limit pubsub` 硬限制而主动断开。可用 `CLIENT LIST` 看连接的 `omem`（输出缓冲字节数）和 `INFO clients` 中驱逐统计排查。
5. **用键空间通知做缓存实时失效靠谱吗？** 只能做优化加速，不能单独保证强一致。因为底层是 Pub/Sub，监听进程重启或网络闪断期间的删除事件会漏掉，导致本地缓存脏数据残留到 TTL 到期。必须配合本地缓存较短兜底 TTL，或在写库后通过可靠消息发送业务 key/版本号做精确失效。
