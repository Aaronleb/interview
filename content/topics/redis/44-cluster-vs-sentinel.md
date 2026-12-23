---
title: "Redis Cluster 模式与 Sentinel 模式的区别是什么？"
order: 44
difficulty: "中等"
frequency: "高频"
summary: "从数据分片、故障转移、客户端路由与写扩展能力对比 Redis Cluster 与 Sentinel，明确各自的高可用边界。"
---

## 核心结论

Sentinel（哨兵）解决的是**单一逻辑数据集的高可用**：监控一个主节点及其从节点，在主节点客观下线后选举 Leader 哨兵并执行故障转移，向客户端提供当前主地址，但**不做数据分片**，所有写入仍落在一台主节点上。Redis Cluster 同时解决**水平分片与分片内高可用**：把键空间映射到 16384 个哈希槽（hash slot）分配给多个主节点，并在各主节点故障时由集群内部完成选举接管，不需要另配 Sentinel 来切主。两者的主从复制默认都是异步的，因此故障切换都存在丢失最近未同步写入的窗口。

## 底层原理 / 机制

### 1. Sentinel：监控、裁决、选主与切换编排

Sentinel 是独立进程，通过 `PING`、`INFO` 和 `__sentinel__:hello` 频道维护实例与同伴拓扑：

1. **主观下线（SDOWN）**：某 Sentinel 在 `down-after-milliseconds` 内未收到有效响应，主观认为实例下线。
2. **客观下线（ODOWN）**：Sentinel 通过 `SENTINEL is-master-down-by-addr` 互询，针对**主节点**获得至少 `quorum` 个哨兵同意即判定 ODOWN；从节点不做 ODOWN，也不触发自动故障转移。
3. **Leader 选举**：发现 ODOWN 的哨兵发起类 Raft 投票选出 Leader。`quorum` 是判定客观下线的同意数，Leader 选举则必须获得**严格过半 Sentinel** 票数，两者不要混淆。
4. **故障转移**：Leader 按 `replica-priority`（越小越优先，0 永不选）、复制偏移落后程度、连接状态筛选副本，对胜出副本执行 `REPLICAOF NO ONE` 升主，让其他副本改复制新主，旧主恢复后再降级为新主的副本并更新配置纪元。

使用 Sentinel 的客户端先向 Sentinel 执行 `SENTINEL get-master-addr-by-name <name>` 获取主地址，故障切换后刷新连接；若客户端把主 IP 写死或缓存旧连接，切换后就会持续报错或写错节点。

### 2. Redis Cluster：16384 槽、Gossip 与主节点多数派选主

Cluster 固定划分 16384 个槽，键按 `CRC16(key) % 16384` 定位槽（带 `{}` 哈希标签时只计算标签内字节），每个槽属于一个主节点，副本只复制所属主节点。拓扑、槽归属和健康状态通过节点间集群总线 Gossip 传播，不依赖外部哨兵进程。

故障转移流程为：

- 节点超过 `cluster-node-timeout` 未响应，其他节点先标记 `PFAIL`；故障主节点的下线被多数在任主节点确认后标记并广播 `FAIL`。
- 该主节点的副本发起选举，候选者需满足数据新鲜度约束（`cluster-replica-validity-factor` 等），并获得**主节点总数的严格多数**选票；票数看主节点数，不看副本数，也不看 Sentinel 数。
- 胜出副本继承槽位并提升 `configEpoch`，其他节点经 Gossip 更新槽路由。

`cluster-require-full-coverage` 默认 `yes`，部分槽无可用主节点时相关槽请求报 `CLUSTERDOWN`；设为 `no` 可让健康槽继续服务，但跨槽操作需处理部分失败。Cluster 的异步复制同样会在网络分区或主宕机时丢失旧主未同步的写入，可配合 `min-replicas-to-write` 降低“主脱离多数健康副本仍继续接写”的风险，但这不是同步事务提交。

### 3. 写扩展与多键约束

Sentinel 下所有写集中到一台主节点，扩容只能垂直升级、从库分担只读，或业务拆成多套独立主从组分别交给不同 Sentinel 管理。Cluster 能把不同槽分散到不同主节点横向扩写和扩内存，但**单个热点 Key 只落一个槽**，不会因 Cluster 自动拆分热点。

Cluster 中 `MGET`/`MSET`/`DEL` 多键、事务和 Lua 多键访问必须同槽，否则报 `CROSSSLOT`。可用哈希标签让 `order:{10086}:base` 与 `order:{10086}:items` 同槽，但不要给海量数据使用同一个标签造成节点倾斜。副本读在 Cluster 客户端中默认仍路由主节点，直连副本需 `READONLY` 并自行承担复制延迟。

## 关键对比或命令示例

| 对比维度 | Sentinel 模式 | Redis Cluster 模式 |
| --- | --- | --- |
| 核心目标 | 单主从数据集自动故障转移 | 数据分片、横向扩写与分片内高可用 |
| 数据分布 | 一份完整逻辑数据集 | 16384 槽分布到多个主节点 |
| 拓扑管理 | 独立 Sentinel 进程集群 | 数据节点集群总线 Gossip |
| 选主票决 | 哨兵严格多数选 Leader | 在任主节点严格多数选副本升主 |
| 多键命令/脚本 | 同库内直接支持 | 必须同槽（常用哈希标签） |
| 客户端发现/路由 | 向 Sentinel 查询当前主地址 | 缓存 slot→node 映射，处理 `MOVED`/`ASK` |
| 数据丢失风险 | 异步复制切换有丢失窗口 | 各分片异步复制同样存在窗口 |

```bash
# Sentinel 查询与仲裁自检（端口为 Sentinel 端口，不是 Redis 数据端口）
redis-cli -p 26379 SENTINEL get-master-addr-by-name mymaster
redis-cli -p 26379 SENTINEL ckquorum mymaster
redis-cli -p 26379 SENTINEL failover mymaster   # 手动切换演练

# Cluster 拓扑、槽位与键定位
redis-cli -p 7000 CLUSTER INFO
redis-cli -p 7000 CLUSTER SLOTS
redis-cli -p 7000 CLUSTER KEYSLOT 'order:{10086}:base'
```

```java
// Sentinel：由池根据 masterName 向 Sentinel 发现主节点，切换后刷新
JedisSentinelPool pool = new JedisSentinelPool("mymaster",
        Set.of("10.0.1.11:26379", "10.0.1.12:26379", "10.0.1.13:26379"));
try (Jedis jedis = pool.getResource()) {
    jedis.set("config:global", "on");
}
// Cluster：客户端缓存槽路由并自动处理 MOVED/ASK
JedisCluster cluster = new JedisCluster(Set.of(new HostAndPort("10.0.1.21", 7000)));
cluster.set("order:{10086}:status", "PAID");
List<String> vals = cluster.mget("order:{10086}:status", "order:{10086}:amount"); // 同槽可执行
```

## 面试高频追问与避坑点

1. **Cluster 外面还要套一层 Sentinel 做主从切换吗？** 不需要也不应这样做。Cluster 自己维护槽归属和主从角色，外部 Sentinel 或人工直接 `REPLICAOF` 改角色会干扰集群拓扑收敛。Sentinel 适合管理普通主从复制组，不负责 16384 槽分片。
2. **`quorum=2` 是否表示任意 2 个 Sentinel 在线就能完成故障转移？** 不是。`quorum=2` 是判定 ODOWN 的门槛，选举故障转移 Leader 还要求超过半数 Sentinel 投票。部署 3 个 Sentinel 时若网络分区成 1+2，只有 2 节点一侧能选 Leader。
3. **3 主 3 从的 Cluster 挂掉 2 台主节点，还能自动切主吗？** 通常不能。还剩 1 个在任主节点，达不到 3 个主节点的严格多数（2 票）。若挂 1 主，剩 2 主满足多数可正常选副本升主。因此跨机架/可用区部署时还要考虑主节点数与分片多数派分布。
4. **两种模式能保证切换零丢失吗？** 不能默认保证。旧主回复客户端成功后未来得及同步到从库的写入会丢；Cluster 少数派隔离中的旧主短时间内也可能接写，恢复后旧数据被新主时间线覆盖。`min-replicas-to-write` 与 `WAIT` 只能缩小窗口，业务仍需幂等和对账补偿。
5. **Cluster 能自动拆散一个热点 Key 吗？** 不能。槽路由的最小粒度是 Key，单个大 Key 或热点 Key 仍只在一台主节点上。热点 Key 需业务层做本地缓存、多副本随机后缀读取或拆分聚合结构，跨槽改造还要考虑多键原子性。
