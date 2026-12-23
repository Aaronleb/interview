---
title: "说说 Redisson 分布式锁的原理?"
order: 50
difficulty: "中等"
frequency: "高频"
summary: "拆解 Redisson 可重入锁的 Hash+Lua 加锁解锁、Pub/Sub 阻塞唤醒、看门狗续期与 Redis 故障切换边界。"
---

## 核心结论

Redisson 的 `RLock`（普通可重入分布式锁）本质上是**用 Redis 的 Hash 结构记录锁持有者和重入次数，用 Lua 脚本保证“检查+修改+设置过期时间”原子执行，配合 Redis Pub/Sub 订阅解锁通知实现高效阻塞等待，并依靠客户端看门狗（watchdog）在默认租约到期前自动续期**。锁 Hash 的 field 通常是 `客户端UUID:线程ID`，value 是重入次数，key 本身的 TTL 就是锁租约。它解决了手写 `SET NX` 常见的非可重入、误删别人锁、锁过期后无续期、忙轮询消耗 CPU 等问题；但底层仍依赖 Redis 主从异步复制，主节点宕机切换可能丢锁，不能把普通 `RLock` 当成绝对强一致互斥或 fencing token。

## 底层原理 / 机制

### 1. 锁的数据结构：Hash 天然支持可重入计数

普通 `SET key uuid NX PX 30000` 只能存一个字符串值，同一客户端内不同线程或多个重入层级难以区分计数。Redisson 对单个锁名 `mylock` 在 Redis 里建一个 Hash（key 即锁名），结构类似：

```text
Key:  mylock                    (TTL = 锁租约，例如看门狗默认 30000ms)
Hash:
  field = "<clientUUID>:<threadId>"   value = 1 (重入次数，每重入一次 +1)
```

每个 RedissonClient 实例有一个唯一 UUID，field 加上当前 Java `threadId` 后，既能区分不同应用进程，也能区分同进程不同线程。线程 1 持锁时，线程 2 对同一 field 做 `HEXISTS` 会失败，只能等待；同线程再次 `lock()` 则对同一 field 执行 `HINCRBY 1` 并刷新 TTL。锁是否存在的判据是 Hash key 是否存在（当重入次数减到 0 时删除整个 key）。

### 2. 加锁流程：Lua 原子执行 + Pub/Sub 唤醒

`tryLock()`/`lock()` 底层用 Lua 一次原子完成三种分支：锁 key 不存在则 `HINCRBY field 1` 并 `PEXPIRE` 设置租约，返回 `nil` 表示成功；锁已存在且 `HEXISTS field == 1`（自己重入）则计数加 1 并重置 TTL；否则不改数据，返回锁剩余时间 `PTTL`。

首次未抢到锁时，Redisson 不靠高频自旋刷 Redis，而是：

- 订阅该锁的内部解锁 Pub/Sub 频道，在本地用 `Semaphore`/`CompletableFuture` 挂起当前线程；
- 单次等待上限取 `waitTime` 剩余时间与锁剩余 TTL（含少量保护逻辑）中的较小值，避免对方锁过期后还傻等通知；
- 收到解锁消息被唤醒后重新执行加锁 Lua，多人同时醒来只有一个 Lua 成功，失败者再次订阅等待。

这样把“无效轮询流量”变成“事件通知 + 到期兜底重试”，拿到锁或超时退出后取消订阅，防止连接资源泄漏。

### 3. 租约时间与看门狗：两种模式分界清晰

`RLock` 是否续期取决于有没有传 `leaseTime`：

- **不传 `leaseTime`**（`lock()`、`tryLock()`、`tryLock(waitTime, unit)`）：内部 `leaseTime = -1`，**启用看门狗**，以 `lockWatchdogTimeout`（默认 30s）作为锁 TTL，默认约每 `30s/3 = 10s` 运行一次 Lua：确认 `HEXISTS field` 属于自己后 `PEXPIRE` 重置回 30s。
- **显式传 `leaseTime`**（`lock(10, SECONDS)`、`tryLock(3, 10, SECONDS)`）：**关闭看门狗**，固定到 10 秒过期。很多线上“锁提前失效”就是误传了三参 `tryLock`。

解锁 Lua 校验 field 属于自己后 `HINCRBY field -1`：大于 0 说明还在重入，只续 TTL；等于 0 则 `DEL` 锁 key 并 `PUBLISH` 唤醒订阅者，同时客户端取消续期任务。若不是自己持有，Redisson 抛 `IllegalMonitorStateException`。

### 4. 特殊锁变体与一致性边界

- **`getFairLock`（公平锁）**：用额外队列与超时结构按到达先后排队，防后来者插队导致饥饿，吞吐略低于非公平锁；另有 `getReadWriteLock` 支持读写锁。
- **`getRedLock`（RedLock）**：向多个相互独立（非主从互备）的 Redis 节点分别加锁，超过半数成功且在有效租约内才算成功；它跨独立节点容错，延迟和运维成本更高。
- **故障切换丢锁与 fencing**：普通 `RLock` 的 Hash 写是异步复制到从库，主宕机未同步就切主会丢锁，副本升主后别人可再拿锁。并且 `RLock` 不提供自动递增的 fencing token：进程长 GC 暂停导致锁过期、新客户端拿到锁后，旧客户端恢复仍可能写共享资源。因此金融/库存等强约束场景仍需数据库唯一约束、版本号或下游 fencing token 校验兜底。

## 关键对比或命令示例

| API 示例 | 锁租约 | 看门狗续期 | 含义 |
| --- | --- | --- | --- |
| `lock()` | 默认 30s | 是，约每 10s 续到 30s | 持有多久尽量续多久，进程死最多残留一个 TTL |
| `tryLock(5, SECONDS)` | 默认 30s | 是 | 最多等 5s 抢锁，持锁时长不限 |
| `lock(10, SECONDS)` | 固定 10s | 否 | 10s 自动过期，业务未完也失效 |

```lua
-- 加锁 Lua 核心分支简化（KEYS[1]=锁 key，ARGV[1]=租约ms，ARGV[2]=field）
if redis.call('exists', KEYS[1]) == 0 then
    redis.call('hincrby', KEYS[1], ARGV[2], 1)
    redis.call('pexpire', KEYS[1], tonumber(ARGV[1]))
    return nil                       -- 返回 nil 表示加锁成功
end
if redis.call('hexists', KEYS[1], ARGV[2]) == 1 then
    redis.call('hincrby', KEYS[1], ARGV[2], 1)
    redis.call('pexpire', KEYS[1], tonumber(ARGV[1]))
    return nil                       -- 可重入成功
end
return redis.call('pttl', KEYS[1])   -- 返回剩余 TTL 供客户端等待
```

```java
Config config = new Config();
config.useSingleServer().setAddress("redis://127.0.0.1:6379");
config.setLockWatchdogTimeout(30_000); // 默认 30s
RedissonClient client = Redisson.create(config);
RLock lock = client.getLock("order:lock:10086");
boolean locked = false;
try {
    locked = lock.tryLock(3, TimeUnit.SECONDS); // 不传 leaseTime，带看门狗
    if (!locked) throw new IllegalStateException("获取锁超时");
    // 执行业务逻辑（仍需业务幂等）
} catch (InterruptedException e) {
    Thread.currentThread().interrupt();
} finally {
    if (locked && lock.isHeldByCurrentThread()) lock.unlock();
}
```

## 面试高频追问与避坑点

1. **Redisson 为什么用 Hash 存锁而不是 String？** Hash 的 field 存 `clientUUID:threadId`、value 存重入计数，天然支持“区分持有线程 + 原子增减次数”；`HEXISTS`/`HINCRBY` 组合简洁清晰。
2. **传了固定 `leaseTime` 为什么没看门狗？** Redisson 的明确契约是只有 `leaseTime == -1` 才启动看门狗；显式指定租约代表调用方接受到期自动释放。面试只说“Redisson 会自动续期”是不严谨的。
3. **Pub/Sub 解锁消息丢了，等待线程会不会永远睡死？** 不会。等待端使用带超时的信号量/Future，超时上限还参考锁剩余 TTL 和 `waitTime`；到点会主动重试加锁 Lua，消息丢失最多多等一小段超时，不会永久挂死。
4. **主从切换后锁丢了，Redisson 单实例锁怎么兜底？** 单靠它兜不住，副本升主后锁 Hash 不存在。可评估跨独立节点的 RedLock（有时钟与性能争议），或改用 ZooKeeper/etcd 强一致锁，业务层必须保留幂等和唯一约束。
5. **解锁抛 `IllegalMonitorStateException` 说明什么？** 锁在 Redis 中已不存在或不属于当前线程，常见于固定租约到期、长 GC/网络分区导致看门狗续期失败、人为 `DEL` 或重复 unlock。说明互斥保护此前已经失效，而不只是“解锁姿势不对”。

