---
title: "Redisson 看门狗（watch dog）机制了解吗？"
order: 53
difficulty: "中等"
frequency: "高频"
summary: "解析 Redisson 看门狗的触发条件、三分之一周期续期、Lua 持锁校验及进程暂停与主从切换下的失效边界。"
---

## 核心结论

Redisson 看门狗解决“业务耗时不可预估、固定租约可能提前过期”的问题：**未显式传 `leaseTime`（内部为 `-1`）** 时，锁 key 初始 TTL 取 `lockWatchdogTimeout`（默认 30 秒），客户端 Netty 时间轮约每 **租约的 1/3（默认 10 秒）** 执行 Lua，确认当前线程仍持锁后把 TTL 续回 30 秒。进程崩溃或彻底失联后续期停止，锁最多残留一个租约周期即自动释放。但看门狗跑在**客户端 JVM** 里而非 Redis 服务端：长 GC、网络隔离、主从异步切换都可能让锁中途失效，续期成功也不等于互斥绝对安全。

## 底层原理 / 机制

### 1. 触发条件：只有 `leaseTime == -1` 才有看门狗

Redisson 锁的超时参数由 `lockWatchdogTimeout`（可通过 `Config.setLockWatchdogTimeout` 设置，单位毫秒，默认 30000）控制。调用 API 时最容易混淆的是 `tryLock` 的重载：

- `lock()`、`tryLock()`、`tryLock(waitTime, unit)`：不传固定租约，内部 `leaseTime = -1`，**启用看门狗**，`waitTime` 只是排队抢锁最长等多久，不是持锁最长时间。
- `lock(leaseTime, unit)`、`tryLock(waitTime, leaseTime, unit)`：显式指定租约（如 `tryLock(3, 10, SECONDS)` 表示最多等 3 秒，拿到后租约固定 10 秒），内部 `leaseTime != -1`，**不启动看门狗续期**。

加锁 Lua 第一次写入 Hash（field 为 `clientUUID:threadId`，value 为重入次数）时执行 `PEXPIRE key leaseTime`。若 `leaseTime = -1`，传入 Lua 的实际 TTL 参数会被替换为 `internalLockLeaseTime`（即 `lockWatchdogTimeout`），加锁成功后客户端在本地调度第一次续期任务。

### 2. 续期调度：Netty 时间轮 + 三分之一周期

Redisson 复用客户端内部的 Netty **HashedWheelTimer** 调度续期，不需要为每把锁起一个 Java 线程：

- **续期表与重入管理**：客户端用续期映射表保存 `ExpirationEntry`（记录持有锁的线程集合和 `Timeout` 任务）。重入/多线程持有引用未归零前持续续期；最后一个持有线程 unlock 后才移除 entry 并取消定时器。
- **链式自调度**：加锁成功后调用 `scheduleExpirationRenewal`，安排一个延迟为 `internalLockLeaseTime / 3`（默认 30s/3 = 10s）的 `Timeout`；到期执行续期 Lua，只有成功后才注册下一次 10 秒后的任务。
- **续期 Lua 先验 owner**：执行 `HEXISTS key field` 为 1（锁在且 `clientUUID:threadId` 是自己的）才 `PEXPIRE key 30000` 并返回成功；否则返回 false。这样它**不会误续期别人后来拿到的锁**。
- **停止条件与 1/3 的意义**：续期 Lua 返回 false（锁已消失或不属于自己）或失败时不再安排下一次续期（续期表项随后在释放等路径清理），业务虽还在跑但锁已经丢了。取 1/3 周期而非 29 秒才续，是为了一次网络抖动续期失败后，在 TTL 耗尽前还有窗口补续，同时频率又不至于太高。

### 3. 解锁、重入与异常生命周期

解锁 Lua 校验 field 后将重入计数减 1：大于 0 只刷新 TTL，等于 0 才 `DEL` 并 `PUBLISH` 解锁消息。客户端侧对应取消续期 entry：

- 多次重入必须对应次数 `unlock()`，只解一层计数未归零，看门狗会继续续。
- **最危险的漏解锁**：业务异常分支漏了 `finally` 里的 `unlock()`，只要 JVM 活着且看门狗正常跑，锁会被**无限续下去**；反而进程 `kill -9` 会让看门狗停掉、靠 TTL 自动释放。所以必须在 `finally` 中检查 `isHeldByCurrentThread()` 后释放。
- `unlock()` 抛 `IllegalMonitorStateException` 说明锁已过期或不归自己，互斥保护在报错前早已失效。

### 4. 看门狗保护不了哪些场景

| 异常场景 | 看门狗表现 | 锁的最终状态与后果 |
| --- | --- | --- |
| 进程 `kill -9` / 断电 | JVM 定时器停止 | 最迟一个 `lockWatchdogTimeout` 后自动过期 |
| Full GC / 宿主机休眠超租约 | 暂停期间无法续期 | Redis 到期删锁，新客户端拿锁；旧线程苏醒后继续写破坏互斥 |
| 到 Redis 网络分区超租约 | 续期 Lua 超时/失败 | 锁到期释放，恢复网络后旧业务线程可能还在跑 |
| 业务死循环但不 `unlock` | 进程正常，持续续期 | 锁一直不过期，其他客户端长期抢不到 |
| Redis 主宕机丢异步写 | 新主没有锁 key | 其他客户端能再拿锁，原客户端看门狗即使还在续也会因 `HEXISTS` 失败而停止 |

因此看门狗只是租约延长手段。强互斥场景还需数据库唯一索引、乐观锁版本号或 **fencing token**（单调递增令牌，让下游拒绝旧持有者写入；普通 `RLock` 本身不自动生成）兜底。`lockWatchdogTimeout` 也不应设得比常见 GC 停顿还短（如 1–2 秒极易自己丢锁）。

## 关键对比或命令示例

```lua
-- 续期 Lua 示意：只有锁仍归当前 field 持有才延长 TTL
-- KEYS[1]=锁 key, ARGV[1]=lockWatchdogTimeout(ms), ARGV[2]=clientUUID:threadId
if redis.call('hexists', KEYS[1], ARGV[2]) == 1 then
    return redis.call('pexpire', KEYS[1], tonumber(ARGV[1]))
else
    return 0
end
```

```java
Config config = new Config();
config.useSingleServer().setAddress("redis://127.0.0.1:6379");
config.setLockWatchdogTimeout(30_000); // 30s 租约，约每 10s 续期
RedissonClient redisson = Redisson.create(config);

RLock lock = redisson.getLock("payment:lock:order-1001");
boolean acquired = false;
try {
    acquired = lock.tryLock(2, TimeUnit.SECONDS); // 只传 waitTime，启用看门狗
    if (!acquired) throw new IllegalStateException("锁被占用");
    doBusiness(); // 即使执行 50s，也会每 ~10s 把 TTL 刷回 30s
} catch (InterruptedException e) {
    Thread.currentThread().interrupt();
} finally {
    if (acquired && lock.isHeldByCurrentThread()) lock.unlock(); // 释放并取消续期任务
}
// 反例：lock.tryLock(2, 20, TimeUnit.SECONDS) 固定 20s 过期，不启动看门狗
```

```bash
# 另开终端观察 TTL 是否周期性回到 ~30000ms 而不是一路减到 0
redis-cli PTTL 'payment:lock:order-1001'
redis-cli HGETALL 'payment:lock:order-1001'
```

## 面试高频追问与避坑点

1. **看门狗是 Redis 服务端帮忙续期的吗？** 不是。它是 Redisson 客户端 JVM 里的 Netty 定时器，定期向 Redis 发 `PEXPIRE` Lua。客户端宕机或卡死定时器就停，服务端只按 key 的 TTL 到期删除。
2. **为什么每 10s 续到 30s，而不是 29s 再续？** 留多次容错窗口：第 10s 因网络抖动续不上，后面还有约两个 1/3 周期可在 TTL 耗尽前补续，避免一次瞬时抖动直接丢锁。
3. **业务死循环不释放锁，看门狗会造成永久锁吗？** 进程活着且看门狗正常跑时会一直续期，其他客户端一直抢不到（需靠超时熔断和业务超时治理）；但客户端进程一旦崩溃或断网停止续期，锁最多残留一个租约就会过期，不会永久死锁。
4. **开着看门狗，锁还会中途丢掉吗？** 会。Full GC/宿主机休眠超过 30s、到 Redis 网络中断超过 30s、主从异步复制切换丢锁 key，这三类情况都会导致锁失效，而原业务线程可能还在继续执行。
5. **把 `lockWatchdogTimeout` 调到 1 小时避免丢锁可行吗？** 不建议。虽然降低短暂抖动丢锁率，但一旦客户端真宕机，锁最长残留近 1 小时无法释放。通常设 30 秒到几分钟，结合业务超时、GC 监控、幂等与 fencing 兜底更合理。

