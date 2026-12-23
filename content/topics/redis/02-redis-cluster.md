---
title: "Redis 集群的实现原理是什么？"
order: 2
difficulty: "中等"
frequency: "高频"
summary: "解析 Redis Cluster 的哈希槽分片、Gossip 节点通信、MOVED/ASK 重定向与故障转移机制，厘清集群一致性和使用边界。"
---

## 核心结论

Redis Cluster（通常说的 Redis 集群模式）通过 **16384 个哈希槽（hash slot）做服务端分片**，每个键先经 `CRC16(key) mod 16384` 映射到槽，再由槽分配表定位负责该槽的主节点；节点之间通过独立的**集群总线（cluster bus）**用 Gossip 协议交换拓扑、槽位和故障信息。客户端访问非本节点槽位时会收到 `MOVED` 或 `ASK` 重定向，而不是代理转发。某个主节点被多数主节点判定客观下线后，其从节点可发起选举接管槽位。Cluster 解决的是**水平扩容与高可用自动切换**，默认仍是异步主从复制，因此故障转移同样可能丢失少量最近写入。

## 底层原理 / 机制

### 1. 哈希槽与键映射

Redis Cluster 把 key 空间固定划分为 `0–16383` 共 16384 个槽。为什么选 16384 而不是 65536？槽位图在心跳包里按位压缩传播，16384 个槽只需 2048 字节，且集群节点数通常远小于 16384；槽数过大徒增心跳位图开销，太小又会限制分片粒度。每个 master 负责一部分槽，配置里要求槽覆盖合理、不能随意重叠。扩容时按槽迁移键数据：在源节点执行迁移准备，目标节点接收键值，迁移期间槽处于 `MIGRATING` / `IMPORTING` 状态。

为了把同一业务实体的多个键放在同一节点、支持跨键命令或事务，可以使用 **hash tag**：只计算第一个 `{` 与之后第一个 `}` 之间子串的 CRC16，例如 `user:{1001}:profile` 与 `user:{1001}:orders` 同槽。若 `{}` 为空、无闭合括号或不满足解析规则，则按整个 key 计算。tag 也不能滥用，否则大量数据集中到少数槽，造成数据倾斜和热点。

### 2. 集群元数据与 Gossip 通信

开启 `cluster-enabled yes` 后，节点使用 `cluster-config-file` 指定的文件（如 `nodes-7001.conf`）持久化自身节点 ID、已知节点表、槽分配和配置纪元（config epoch）。注意节点 ID 是实例身份，重启保持不变，不等于 IP 地址；槽信息写在节点配置文件中，而不是普通 RDB 数据集里。

节点通过普通客户端端口服务命令，通过 **cluster bus 端口**通信（默认客户端端口加 10000，如 6379 对应 16379，可用 `cluster-port` 配置）。节点间通过 `CLUSTER MEET` 或预置拓扑互相发现，后续以 `PING`、`PONG`、`MEET` 等消息交换信息，并在心跳头里携带发送者当前视角的槽位图、config epoch、flags 等。Gossip 最终收敛，所以集群刚发生拓扑变更时不同节点短暂视图不一致是正常现象。

### 3. 请求路由：MOVED、ASK 与跨槽限制

客户端计算 key 的槽后，根据本地路由表直连负责节点：

- `MOVED 3999 127.0.0.1:7003`：槽已永久归属另一节点。客户端更新本地槽映射后向新节点重发。
- `ASK 3999 127.0.0.1:7004`：槽正在迁移中，目标节点只临时处理已迁入的键。客户端须先发一次 `ASKING` 再重发原命令，且不更新永久槽映射。
- 跨槽限制：`MGET` 等跨键命令或 Lua 脚本涉及多个不同槽时，Cluster 直接报 `CROSSSLOT`，需客户端拆分或用 hash tag 保证同槽。

智能客户端（Jedis Cluster、Lettuce Cluster、Redisson Cluster 等）会缓存槽到节点的映射、处理重定向、连接池拓扑刷新与故障重试。应用层不要对 `MOVED` 做无限循环重试，应设置最大重定向次数和拓扑刷新策略。

### 4. 故障检测、选举与脑裂规避

节点超时未收到某节点响应超过 `cluster-node-timeout`（常见默认 15000ms）后，会把它标记为 `PFAIL`（可能下线）。当多数 master 在心跳交流中确认该 `PFAIL` 并传播 `FAIL` 标记时，该节点被认定为**客观下线**。只有故障节点是 master 且其拥有的槽受影响时才需要主从切换。

从节点发起故障转移前会检查数据新鲜度（`replica-validity-factor` 相关策略可丢弃与主节点断开太久的副本），递增自己的 `currentEpoch` 作为本次选举的纪元，向其他 master 拉票。每个 master 在一个配置纪元内最多给一票；获得**过半数 master**投票的从节点赢得选举，将原 master 的槽位标记为自己所有，并通过 `PONG` 广播新配置。其他 master 更新路由表，客户端收到 `MOVED` 后切到新主节点。若超过 `cluster-node-timeout` 的两倍仍未选出，副本会重新计时再试。

多数派投票和单调递增的 config epoch 避免同一槽同时被承认出两个新主；但网络分区下少数派旧主仍可能短暂接写，恢复归队后降级为副本，分叉写会被覆盖，需结合 `min-replicas-*` 理解取舍。

## 关键对比或命令示例

| 特性 | Sentinel | Redis Cluster |
| --- | --- | --- |
| 核心目标 | 主从监控、故障转移 | 16384 槽分片 + 故障转移 |
| 数据分布 | 每组全量副本 | 分散在多个 master |
| 扩容 | 加只读副本，写受单机限 | 加 master 迁槽横向扩写 |
| 跨键操作 | 同组内支持 | 需同 hash slot，否则 CROSSSLOT |

```bash
# 集群模式关键配置：cluster-enabled yes / cluster-config-file / cluster-node-timeout
redis-cli --cluster create 127.0.0.1:7001 127.0.0.1:7002 127.0.0.1:7003 \
  127.0.0.1:7004 127.0.0.1:7005 127.0.0.1:7006 --cluster-replicas 1

redis-cli -p 7001 CLUSTER INFO
redis-cli -p 7001 CLUSTER NODES
redis-cli -p 7001 CLUSTER KEYSLOT 'user:{1001}:profile'
redis-cli -p 7001 CLUSTER KEYSLOT 'user:{1001}:orders'

# -c 让 redis-cli 自动跟随 MOVED/ASK 重定向；集群健康检查可用 --cluster check
redis-cli -c -p 7001 SET 'user:{1001}:name' 'Alice'
redis-cli --cluster check 127.0.0.1:7001
```

`CLUSTER NODES` 重点看 flags（`master`、`fail?`、`fail`）、config epoch、连接状态和槽区间。

## 面试高频追问与避坑点

1. **为什么固定 16384 个槽而不用一致性哈希环？** 固定槽把哈希空间与节点归属解耦，扩缩容只迁移槽区间；16384 槽的位图在 Gossip 心跳中只占 2048 字节，传输紧凑、批量管理方便。
2. **`MGET k1 k2` 报 CROSSSLOT 怎么办？** Cluster 的 `MGET` 不经过中心代理代分发。客户端可把请求按节点拆分并发执行再合并（无跨节点原子性），或用 hash tag 让关联键同槽，但须防热点。
3. **`MOVED` 与 `ASK` 处理错了会怎样？** `MOVED` 要更新永久槽缓存；`ASK` 仅迁移期临时有效，须先发 `ASKING` 且不更新永久缓存。把 `ASK` 当 `MOVED` 会把尚在源节点的其他键也错误发往目标节点。
4. **Cluster 故障转移一定不丢数据吗？** 不保证。异步复制未到达副本的写可能丢失；分区下旧主若在少数派短暂接写，恢复后降级对齐新主也会丢分叉写。业务需做幂等与补偿。
5. **Lua 和事务在 Cluster 下有什么限制？** 涉及的所有 key 必须同槽，否则跨槽报错；迁移中键还可能触发 `TRYAGAIN`。推荐用 `{bizId}` 绑定同一聚合根，同时避免单槽过热。
