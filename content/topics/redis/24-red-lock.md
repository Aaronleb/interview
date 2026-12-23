---
title: "Redis 的 Red Lock 是什么？你了解吗？"
order: 24
difficulty: "中等"
frequency: "中频"
summary: "解析 RedLock 多数派加锁算法、TTL 有效性计算，梳理 Redis 官方与 Martin Kleppmann 的著名争论及适用边界。"
---

## 核心结论

Red Lock（RedLock 算法）是 Redis 作者 antirez 提出的**基于 N 个完全独立（互不复制）Redis 实例（通常 N=5）的高容错分布式锁算法**。客户端需向半数以上节点（quorum，`N/2+1`，如 5 个中至少 3 个）加上同 key 同 token 的锁，且**总耗时小于锁有效期**才算成功，以此规避单实例主从异步复制切主丢锁的问题。但其正确性存在著名争议：Martin Kleppmann 指出时钟跳变、GC 暂停和网络延迟下仍可能并发持锁，主张用 **Fencing Token** 兜底；antirez 发文反驳。面试既要讲清步骤，也要客观说明取舍，不把 RedLock 当银弹。

## 底层原理 / 机制

### 1. 为什么不能简单给单实例主从加锁

普通 Redis 锁只在单个 master 上执行 `SET NX PX`。若 master 刚写入锁、尚未通过异步复制同步给 replica 就宕机，哨兵把 replica 升为新 master 后锁丢失，另一客户端可在新主上再次加锁成功。

antirez 的思路是：**放弃主从复制，启动 N 个互相独立、无数据同步的 Redis 实例**。客户端向这 N 个实例加锁，即使个别实例宕机，只要仍能凑够多数派（N/2+1）且锁未过期，算法即成立。

### 2. RedLock 标准加锁流程

假设 N=5，锁自动释放时间 TTL 为 `TTL`（例如 10 秒），加锁步骤如下：

1. **记录开始时间 `start`**：取客户端本地当前毫秒时间。
2. **依次向 N 个实例加锁**：执行 `SET lock_key token NX PX ttl`，单实例读写超时设短（建议为 TTL 的 1% 左右，如 5–20ms），避免在宕机节点上空等。
3. **判断成功**：`elapsed = now - start`。仅当**成功实例数 ≥ N/2+1**（至少 3 个）**且 `elapsed < TTL`** 才算成功。
4. **计算有效时间**：`validity_time = TTL - elapsed - clock_drift`（`clock_drift` 为时钟漂移补偿，官方建议 TTL 的 1% 加少量毫秒）。业务须在 `validity_time` 内完成。
5. **失败立即清理**：未达多数派或超时，必须向**所有 N 个实例**发送按 token 匹配的 Lua 解锁脚本——超时实例可能其实已执行成功加锁，不清理会残留锁干扰后续竞争。

释放锁时同样向所有 N 个实例并发发送 Lua 解锁脚本，不依赖单实例结果。

### 3. 重试机制与安全边界

加锁失败后的重试必须加**随机延迟抖动**，避免多个客户端同节奏重试造成活锁（livelock），并设重试次数与总等待上限。

RedLock 的安全性强依赖三个假设：各节点时钟基本同步（NTP 跳跃有界）；客户端拿锁后不会被长时间冻结（GC、CPU 饥饿）；网络传输延迟有上界。一旦假设被打破，多数派持有关系就可能在客户端不知情时瓦解。

### 4. Martin Kleppmann 与 antirez 之争

2016 年 Martin Kleppmann 发表《How to do distributed locking》，核心批评点：

- **时钟与无界停顿破坏租约假设**：算出 `validity_time` 后若客户端发生 40 秒 Full GC，醒来时锁早已过期、他人已持锁。任何假设“业务一定在 TTL 内跑完”的租约算法都抗不住无界进程暂停。
- **网络延迟不可控**：慢请求可能在客户端判定超时放弃后才到达某节点并创建锁，失败全量清理请求本身也可能被延迟或丢失。
- **缺少 Fencing Token**：没有单调递增令牌交给共享存储做最终防线，就无法彻底保证互斥。他主张追求效率用单 Redis + 幂等即可；追求强一致用 ZooKeeper/etcd 配合递增 zxid/revision 做 fencing。

antirez 随后发表《Is Redlock safe?》反驳，认为在单调时钟与有界时钟漂移假设下，多数派存活与 TTL 衰减逻辑在部分同步模型中成立。业界务实共识：普通业务用单主 + 看门狗足够；关键互斥场景选 etcd/ZooKeeper 或加 Fencing Token，而不是堆 5 个 Redis 节点却忽略 GC 停顿。

## 关键对比或命令示例

| 方案 | 节点拓扑 | 互斥依赖 | 故障切换丢锁风险 | 运维复杂度 |
| --- | --- | --- | --- | --- |
| 单实例 Redis 锁 | 1 个 Redis | 单线程原子命令 | 进程重启丢数据（若无 AOF 持久化） | 最低 |
| 主从/哨兵 Redis 锁 | 1 主 + N 从 | 主节点内存状态 | 主宕机异步复制丢锁，切主可能双持 | 中（常规架构） |
| Redis Cluster 锁 | 多主多从分片 | key 所在 slot 主节点 | 同 slot 主从切换丢锁 | 低（复用集群） |
| RedLock | N 个独立无主从实例 | 多数派（quorum）持有 | 少数派节点宕机不影响多数派锁状态 | 高（需独立部署维护 N 套实例） |
| etcd / ZooKeeper 锁 | Raft / ZAB 一致性集群 | 一致性日志 + 临时顺序节点 + fencing | 会话超时自动释放，fencing 防脑裂双写 | 中高（引入新组件） |

```bash
# RedLock 在每个独立实例上加锁的命令与单机完全相同（各实例独立部署，不开 replicaof）
# 客户端按顺序并发/串行发出，统计成功数量与总耗时
SET lock:resource:xyz <random-20-bytes-token> NX PX 10000

# 释放时必须对每个实例执行（哪怕当初该实例超时返回失败，锁也可能已落上去）
# EVAL "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end" 1 lock:resource:xyz <token>
```

## 面试高频追问与避坑点

1. **N=5 时为什么必须至少成功 3 个？** 必须严格过半（`floor(N/2)+1`）。若只要 2 个，两个客户端可能在分区两侧各拿 2 个节点同时成功；4 个虽满足多数派但 1 个节点故障即不可用。多数派的核心性质是**任意两个多数派必有交集**，只要交集节点上的锁未过期，新竞争者就凑不齐多数派。
2. **RedLock 中的 5 个节点能不能是同一个 Redis Cluster 的不同 master？** 算法思想可以借用，但 Redis 官方 RedLock 定义要求 N 个 master **相互独立、不共享复制数据**且故障域尽量独立。若用同一 Cluster 的不同 slot，它们可能共享物理机、网络甚至主从拓扑，故障相关性高；而且 RedLock 的 Lua 解锁是逐节点单 key 操作，无需管 Cluster slot 路由，但部署上官方推荐独立实例而非从同一 Cluster 抽 slot。
3. **RedLock 失败后为什么还要给返回失败的节点发 DEL？** 因为“客户端收到失败/超时”不等于“服务端没执行成功”。网络超时常见于请求已到达 Redis 并执行了 `SET NX PX`，但响应包回程丢失或延迟。如果不清理，这个漏网的锁会残留到 TTL 结束，可能导致其他客户端因为凑不齐多数派而频繁失败，甚至在极端边界下放大并发窗口。
4. **Redisson 里用 RedLock 要注意什么？** Redisson 通过 `new RedissonRedLock(...)`（或 `redissonClient.getRedLock(...)` 聚合多把锁）支持 RedLock，但不同版本对 `leaseTime`、看门狗与重试的实现细节有差异。若依赖看门狗无限续期，实际上已经偏离了经典 RedLock 的固定 TTL 预算模型，使用前务必核对所用版本源码。
5. **面试中如何一句话总结 RedLock 的取舍？** RedLock 用 N 个独立实例的多数派降低“主从异步复制切主丢锁”的概率，解决了部分可用性/容错问题，但没有消除进程暂停与网络延迟带来的租约失效本质风险；成本是部署维护复杂、延迟随多数派 RTT 上升，关键一致性写入仍需数据库乐观锁或 Fencing Token 兜底。
