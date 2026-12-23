---
title: "Redis 中如何实现分布式锁？"
order: 22
difficulty: "中等"
frequency: "高频"
summary: "掌握 SET NX PX 原子加锁、唯一 token 配合 Lua 安全解锁、看门狗续期与 Redisson 可重入锁的完整实现。"
---

## 核心结论

Redis 分布式锁的标准基础形态是 `SET key token NX PX 30000`：`NX`（仅键不存在时创建）保证互斥，`PX` 设置过期时间防止客户端崩溃死锁，value 存唯一 token（如 UUID）标识持有者；解锁必须用 **Lua 脚本原子地“比对 token 再删除”**，绝不能先 `GET` 再 `DEL`。生产通常直接用 **Redisson `RLock`**，它额外提供可重入、看门狗续期、发布订阅唤醒等待等能力。主从异步复制下故障切换存在丢锁风险，关键业务需配合幂等兜底。

## 底层原理 / 机制

### 1. 为什么必须 SET NX PX 一条命令完成

早期写法 `SETNX key 1` 后再 `EXPIRE key 30` 是两条独立命令：若客户端在 `SETNX` 后宕机或网络中断导致 `EXPIRE` 未送达，key 将永不过期形成死锁。`SET key value NX PX ms`（Redis 2.6.12 起）将“不存在才写入”与“设置毫秒级 TTL”合并为单次原子操作，成功返回 `OK`，锁已存在返回 nil。

过期时间是锁的**租约（lease）**：TTL 到期 key 被删除，其他客户端即可抢锁。TTL 太短会导致业务没完锁先丢，太长则持锁者崩溃后阻塞面扩大。常见做法是按 P99 业务耗时上浮设定初始 TTL（如 10–30 秒），再配合看门狗续期。

### 2. 唯一 token 与 Lua 原子解锁

若锁 value 固定写 `"1"`，客户端 A 业务超时导致锁过期，客户端 B 获得锁后，A 执行完业务调用 `DEL lock_key` 就会**误删 B 持有的锁**。给每个加锁请求生成唯一 `requestId`（或线程 ID 组合 UUID）作为 value，解锁脚本伪代码为：

```lua
if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
else
    return 0
end
```

Lua 脚本在 Redis 主线程中原子执行，GET 与 DEL 之间不会被其他客户端命令插入。返回 1 表示确实由自己释放，返回 0 说明锁已过期或易主，此时不应盲目重试删除，而应告警或记录“锁提前失效”指标，提示业务可能发生了并发交错执行。

### 3. 阻塞等待与羊群效应控制

`SET NX PX` 抢锁失败立即返回，客户端若用固定 `while(true) { tryLock(); sleep(10ms); }` 自旋，高并发下会产生大量无效 Redis 请求（惊群/羊群效应），解锁瞬间大批线程同时被唤醒又只有一人成功。优化思路有两种：

- **随机退避 + 最大等待上限**：自旋间隔加随机抖动，限制总等待时间，超时快速失败或降级，适合短临界区与低吞吐场景；
- **发布订阅唤醒**：Redisson 默认采用此方式。未抢到锁的客户端订阅该锁对应的 channel，并设置带超时（如 `tryLock(waitTime, leaseTime, unit)`）的信号量等待；持锁方 `DEL` 锁时发布解锁消息（或锁过期触发键空间通知机制兜底），订阅者收到通知后再竞争锁。这样既避免频繁空转打爆 Redis，又避免订阅消息丢失导致永久挂起（超时后会重新尝试）。

### 4. 可重入锁的数据结构（Redisson Hash）

可重入要求同一线程多次加锁累加计数、释放时递减，减到 0 才真正 `DEL`。Redisson 用 Hash 存储锁状态：`field` 是 `UUID:threadId`（客户端 UUID 区分实例，线程 ID 区分进程内线程），`value` 是重入次数。加锁 Lua 核心逻辑：

- `exists key == 0` 或 `hexists key field == 1`：`hincrby key field 1` 并 `pexpire key ttl`，返回 nil（加锁成功）；
- 否则 `pttl key` 返回剩余存活毫秒数，客户端据此进入等待。

解锁时先判断 `hexists`：field 不存在则抛 `IllegalMonitorStateException`；计数减 1 后仍大于 0 则续期返回；减到 0 才删除 Hash 并发布解锁消息。生产建议用 `EVALSHA` 预加载脚本减少带宽，并处理 `NOSCRIPT` 回退。

## 关键对比或命令示例

| 对比维度 | 裸 SET NX PX + Lua | Redisson RLock | RedLock（多独立节点） |
| --- | --- | --- | --- |
| 加锁原子性 | 单命令原子 | Lua 脚本原子（Hash 计数） | 客户端顺序向 N 个独立节点加锁，多数派成功 |
| 可重入 | 需自行实现 | 原生支持（线程级） | 官方 Java 实现一般不强调可重入 |
| 自动续期 | 需自行写定时任务 | 默认开启看门狗（30s 初始，10s 续一次） | 官方实现不含看门狗，依赖剩余 TTL 预算 |
| 等待机制 | 自旋或自定义 | 发布订阅 + 超时唤醒 | 快速失败/轮询重试多实例 |
| 故障切换风险 | 主从异步复制下可能丢锁 | 同左（主从模式） | 独立无复制实例降低单点切换风险，但有争议 |

```bash
# 非阻塞加锁：成功返回 OK，锁已存在返回 (nil)
SET lock:order:1001 7f3a9c2e-uuid NX PX 30000

# 查看剩余过期时间（毫秒），用于诊断锁是否即将到期
PTTL lock:order:1001
```

```java
// Redisson 实战：显式 leaseTime 会关闭看门狗，需谨慎
RLock lock = redisson.getLock("lock:order:" + orderId);
boolean acquired = false;
try {
    // 最多等 3 秒拿锁；不传 leaseTime 时启用看门狗自动续期
    acquired = lock.tryLock(3, TimeUnit.SECONDS);
    if (!acquired) {
        // 获取失败：限流降级、快速失败或走排队补偿，切勿直接执行业务写库
        return Result.busy();
    }
    doBusinessWithIdempotency(orderId);
} catch (InterruptedException e) {
    Thread.currentThread().interrupt();
} finally {
    // isHeldByCurrentThread 防重入计数不匹配时误删抛异常
    if (acquired && lock.isHeldByCurrentThread()) {
        lock.unlock();
    }
}
```

## 面试高频追问与避坑点

1. **锁 key 要不要设置永不过期或过期时间设很久？** 绝对不要设永不过期，除非有外部可靠守护进程在客户端全部死亡后清理，否则一次断电就会造成永久死锁。TTL 也不建议无限调大来“保证不超期”，正确方向是合理初始 TTL + 自动续期 + 缩短临界区耗时。
2. **finally 里 unlock 前为什么要判断 `isHeldByCurrentThread`？** 当业务抛异常耗时过长导致锁已过期被 Redis 删除、且看门狗因实例失联未能续上时，锁可能已被别的客户端获取。不加判断直接 `unlock` 对不存在的 field 会抛 `IllegalMonitorStateException` 掩盖原始业务异常（Redisson 对非持有者的解锁会报错而非像裸 DEL 那样静默）。
3. **Redis Cluster 下锁 key 有什么特殊要求？** 单 key 锁（如 `lock:order:1001`）会被 CRC16 路由到固定 slot，加锁、续期、解锁都在同一个主节点执行，不存在跨 slot 原子性问题。但若自己实现“批量锁多个订单”的 Hash 多 key Lua，必须用 hash tag（如 `lock:{order}:1001`）保证同一 slot，否则会报 `CROSSSLOT` 错误。
4. **主从架构下 Redis 宕机切换会发生什么？** 默认异步复制：客户端 A 在主节点写入锁成功，主节点尚未把命令同步给从节点就宕机，哨兵把从节点提升为新主，锁 key 丢失，客户端 B 在新主上加锁成功，出现双持锁。`WAIT 1 100` 可要求至少 1 个副本确认后再返回，缩小窗口但不能彻底消除（且降低吞吐）。对强一致要求极高的资金场景，应配合数据库唯一约束/状态机乐观锁兜底。
5. **为什么不用 synchronized 而要分布式锁？** JVM 锁只在单进程内有效，多实例微服务跨机器竞争同一资源（订单防重、定时任务单点执行）必须由外部共享存储提供互斥信号。且分布式锁只解决“互斥调度”，不能替代数据库唯一索引与幂等约束。
