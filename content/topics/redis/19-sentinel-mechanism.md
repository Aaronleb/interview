---
title: "Redis 的哨兵机制是什么？"
order: 19
difficulty: "中等"
frequency: "高频"
summary: "解析 Redis Sentinel 的监控、客观下线判定、多数派 Leader 选举、自动故障转移流程与客户端接入。"
---

## 核心结论

Redis 哨兵（Sentinel）是 Redis 官方提供的**高可用自动故障转移（Automatic Failover）组件**。哨兵本身是不存业务数据的特殊 Redis 进程（用 `redis-sentinel` 或 `redis-server sentinel.conf --sentinel` 启动），四大职责是：**监控**主从节点健康、异常**通知**（告警/PubSub/脚本）、主库故障时**自动故障转移**（选一个从库升主、其余从库改挂新主）、作为客户端的**配置发现源**（客户端向哨兵查询当前主库地址，不硬编码 IP）。生产**至少部署 3 个哨兵**（奇数个、分散在不同物理机/可用区），以形成可靠的多数派投票基础。

## 底层原理 / 机制

### 1. 监控与信息交换

哨兵只需配置一个主库：`sentinel monitor mymaster ip port quorum`，后续自动发现从节点和其他哨兵：

- **发现从库**：每 10 秒向主库发 `INFO`，解析 `slaveN` 列表把新从库加入监控，并直接向这些从库发 PING。
- **发现其他哨兵**：每 2 秒向主库和从库的 `__sentinel__:hello` 频道发布自己的 IP、端口和 `current_epoch`，其他哨兵订阅该频道互相发现并建立通信。用 ACL 时需放行哨兵账号对 Pub/Sub 频道的访问。
- **健康探测**：每秒向主从节点发 `PING`；超过 `down-after-milliseconds`（默认 30000ms，生产常设 5000~10000ms）未收到有效响应（正常 `PONG`、`-LOADING` 等算存活），触发主观下线判断。

### 2. 主观下线（SDOWN）与客观下线（ODOWN）

- **主观下线（SDOWN）**：**单个哨兵**认为主节点失联超时。可能只是局部网络抖动，暂不切换。
- **客观下线（ODOWN）**：判 SDOWN 的哨兵向其他哨兵询问对主库的判断（通过 `SENTINEL is-master-down-by-addr` 请求），在一定时间窗口内**报告主库下线的哨兵数达到 `quorum`**，该哨兵就把主库标记为 ODOWN。注意：`quorum` 只决定 ODOWN 门槛，**真正执行故障转移还要求选出获得多数派（N/2+1）投票的 Leader 哨兵**。

### 3. Leader 哨兵选举（类 Raft）

为防止多个哨兵同时协调切换造成混乱，需要选出一个 Leader：

1. 发现 ODOWN 的哨兵向其他哨兵请求投票支持自己当 Leader；请求或回复中携带单调递增的配置纪元 `config_epoch`（`current_epoch` 随每次选举递增）。
2. 其他哨兵遵循“**每个纪元只投一票、先到先得**”，已投给别人的拒绝再投。
3. 发起者必须拿到**超过一半哨兵数（N/2 + 1）**的赞成票（例如 5 个哨兵至少要 3 票，而非只看 quorum=2）才能当选。若本轮无人凑够多数票，间隔一段时间后进入更高 epoch 下一轮重选，直到选出 Leader 或故障恢复。递增 `config_epoch` 与投票记录让过期 Leader 无法用旧配置覆盖新主（类似 Raft 的任期与选票约束）。

### 4. Leader 执行故障转移步骤

1. **挑选最佳从节点**：剔除已下线、复制 ACK 延迟过大或与原主断连太久的从库。排序规则：先比 `replica-priority`（越小越优先，默认 100；**0 表示永不参选**，适合远端灾备从库）；再比 **`slave_repl_offset` 大小**（偏移量越大说明数据越新，减少丢失）；再比 runid 字典序更小者。
2. **提升从库**：向候选从库发 `REPLICAOF NO ONE`（旧称 `SLAVEOF NO ONE`）升为新主。
3. **改挂其余从库**：向其余从库下发 `REPLICAOF <新主IP> <新主端口>`。`sentinel parallel-syncs`（默认 1）控制**同时与新主做全量同步的从库并发数**，默认一次只让一个从库重同步，避免多个 BGSAVE 同时压垮刚上任的新主，其余排队执行。
4. **广播与配置持久化**：新主被哨兵集群确认后，各哨兵更新内存视图并原子重写本地 `sentinel.conf`，发布 `+switch-master` 等 Pub/Sub 事件通知客户端。原主恢复后重新连上集群，会被哨兵下发重配置命令变成新主的从库。

## 关键对比或命令示例

| 参数 / 概念 | 作用与默认值说明 |
| --- | --- |
| `quorum` | 判 ODOWN 所需的哨兵报告票数门槛（3 哨兵常设 2） |
| `down-after-milliseconds` | 判主观下线的失联阈值（默认 30000ms） |
| `failover-timeout` | 故障转移超时时间（默认 180000ms），约束选举重试与状态重置间隔 |
| `parallel-syncs` | 切换后同时与新主全量同步的从库并发数（默认 1） |
| `replica-priority` | 从库参选优先级权重，0 永不参选 |

```bash
# sentinel.conf 示例
port 26379
dir /tmp/sentinel-1
sentinel monitor mymaster 192.168.1.10 6379 2
sentinel down-after-milliseconds mymaster 5000
sentinel failover-timeout mymaster 60000
sentinel parallel-syncs mymaster 1
sentinel auth-pass mymaster StrongPassword123

# 运行时管理与检查（redis-cli -p 26379）
redis-cli -p 26379 SENTINEL get-master-addr-by-name mymaster
redis-cli -p 26379 SENTINEL masters
redis-cli -p 26379 SENTINEL replicas mymaster
redis-cli -p 26379 SENTINEL sentinels mymaster
redis-cli -p 26379 SENTINEL ckquorum mymaster     # 检查在线哨兵是否满足 ODOWN 与故障转移法定人数
redis-cli -p 26379 SENTINEL failover mymaster     # 手动计划内故障转移（无需先等 ODOWN）
redis-cli -p 26379 SENTINEL failover mymaster force
```

Jedis 哨兵模式自动感知主库切换：

```java
Set<String> sentinels = Set.of("192.168.1.11:26379", "192.168.1.12:26379", "192.168.1.13:26379");
try (JedisSentinelPool pool = new JedisSentinelPool("mymaster", sentinels)) {
    try (Jedis jedis = pool.getResource()) {
        jedis.set("hello", "world"); // 切换后重试从池中拿新主连接即可
    }
}
```

## 面试高频追问与避坑点

1. **3 个哨兵配 quorum=2，2 个哨兵与主库网络隔离但彼此互通，另 1 个和主库同侧，会切换吗？** 会。隔离侧 2 个哨兵互投 SDOWN 达到 quorum=2 判 ODOWN，同时 2 票占哨兵总数 3 的多数派，能选出 Leader 完成切换。说明哨兵投票看的是“**哨兵之间能否互达多数派**”，不是“能否连上主库”。
2. **3 个哨兵把 quorum 设成 3 有什么问题？** 任意挂掉 1 个哨兵就永远凑不齐 3 票判 ODOWN，故障转移失效。`quorum` 通常设为哨兵总数的一半左右（3 个配 2），安全兜底本来就有 Leader 选举的多数派要求，quorum 过高反而降低可用性。
3. **哨兵切换能保证零数据丢失吗？** 不能。主从默认异步复制，原主回复客户端成功后、命令还没到从库就宕机，这部分写就会丢。哨兵优先选 `slave_repl_offset` 最大的从库升主正是为了少丢数据。可配合 `min-replicas-to-write`、`min-replicas-max-lag` 和客户端 `WAIT` 缩小丢失窗口，但业务仍需幂等。
4. **客户端写死主库 IP，切换后会发生什么？** 原主恢复后变成从库且 `replica-read-only yes`，客户端写会收到 `READONLY` 错误；原主未恢复则一直连接超时。解决方式是用支持哨兵协议的客户端（Jedis/Lettuce/Redisson Sentinel 模式），或通过 VIP/代理层屏蔽主库地址变更。
5. **为什么定期跑 `SENTINEL ckquorum`？** 集群常出现“平时读写正常，但哨兵已挂掉 1~2 个，一旦主库真挂了根本无法凑够票数切换”的隐性裸奔状态。`ckquorum` 直接返回当前剩余哨兵能否完成 ODOWN 判定与故障转移，便于提前告警修复。
