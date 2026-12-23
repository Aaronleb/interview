---
title: "你在项目中使用的 Redis 客户端是什么？"
order: 33
difficulty: "简单"
frequency: "高频"
summary: "对比 Jedis、Lettuce 与 Redisson 的线程模型、连接管理与分布式能力，说明生产选型、参数配置与常见踩坑点。"
---

## 核心结论

Java 生态主流 Redis 客户端对比是高频送分题，核心记住三者的定位：**Jedis 是同步阻塞 BIO 客户端，单实例非线程安全、靠连接池复用；Lettuce 基于 Netty NIO，连接线程安全、支持异步与响应式编程，是 Spring Boot 2.x 起默认的 Redis 客户端；Redisson 同样基于 Netty，但定位是分布式对象框架，直接封装 `RLock` 分布式锁、`RRateLimiter` 限流器等高级组件**。选型建议：普通缓存读写用 Lettuce（Spring 集成省心）或池化 Jedis（调试直观）；需要开箱即用的分布式锁与同步工具用 Redisson。面试不能只说名字，要讲清线程安全、连接管理、超时和阻塞命令处理。

## 底层原理 / 机制

### 1. Jedis：同步 BIO 与连接池

Jedis 底层是阻塞 `Socket`：发命令后阻塞读响应直到 socket 超时。单个 `Jedis` 实例的输入输出缓冲、事务和 Pipeline 状态**非线程安全**，多线程共享会出现响应串包或协议错乱。因此传统用法必须配合 `JedisPool`（基于 Commons Pool2）借还连接，用 `try (Jedis jedis = pool.getResource())` 确保归还；Jedis 4/5 的 `JedisPooled` 则内部自动借还封装。

关键参数：`maxTotal`（最大连接数）、`maxIdle`、`maxWaitMillis`（借连接最大等待时间，建议显式设置防止无限等待拖垮业务线程池），以及 `connectTimeout` 和 `socketTimeout`（可用 `DefaultJedisClientConfig` 设置）。

### 2. Lettuce：Netty NIO 与多路复用

Lettuce 基于 Netty `EventLoop` 处理 IO，连接**线程安全**，多线程可共享同一个 `StatefulRedisConnection` 并发发送，利用 RESP 请求-响应顺序匹配把响应分发给对应的 `RedisFuture`。默认自动合并连续写入（类似自动 pipelining），高并发下吞吐高。它提供 `sync()`、`async()`（返回 `RedisFuture`/`CompletableFuture`）和 `reactive()`（返回 Reactor `Mono/Flux`）三种 API。

注意：同步 API 的阻塞发生在业务调用线程；**在 Netty EventLoop 或响应式链路线程里调用 `.block()` 或 `sync()` 会卡死事件循环**。另外 `BLPOP` 等长阻塞命令或 `SUBSCRIBE` 订阅会独占连接，必须使用独立创建的专用连接，不能占用共享连接。

### 3. Redisson：分布式对象与看门狗

Redisson 把命令组合成分布式组件：`RLock`、`RReadWriteLock`、`RSemaphore`、`RBlockingQueue`、`RDelayedQueue`、`RRateLimiter` 等，默认支持 Jackson、Kryo、StringCodec 等编解码。`RLock` 底层用 Lua 实现可重入计数，解锁通过发布订阅唤醒等待者减少空转；**不指定租约时间时使用看门狗**（`lockWatchdogTimeout` 默认 30 秒，每约 10 秒续期一次），显式指定 `lock(10, TimeUnit.SECONDS)` 则不续期、到期自动释放。

### 4. 序列化与协议细节

客户端多使用 RESP2，RESP3（Redis 6+）支持推送失效消息等能力，开启前需确认客户端与代理兼容性。Spring Data Redis 默认 `JdkSerializationRedisSerializer` 会让 key/value 带 `\xac\xed` 字节头，导致 `redis-cli` 肉眼难读、跨语言解析困难，生产通常改为 `StringRedisSerializer` 或 JSON 序列化器。

## 关键对比或命令示例

| 维度 | Jedis | Lettuce | Redisson |
| --- | --- | --- | --- |
| IO 模型 | BIO 阻塞 Socket | Netty NIO 事件循环 | Netty NIO |
| 实例线程安全 | 否，需连接池 | 是，可共享连接 | 是，Client 全局共享 |
| 异步/响应式 | 同步为主 | 原生支持 | 原生支持 |
| 核心优势 | 轻量直观 | Spring 默认、高并发复用 | 分布式锁/限流等开箱即用 |
| 典型风险 | 连接未归还泄漏、池打满 | EventLoop 内阻塞、共享连接被阻塞命令占用 | 显式 leaseTime 不续期、编解码跨语言不兼容 |

```java
// Jedis 5：JedisPooled 内部自动借还连接
JedisPooled pool = new JedisPooled("127.0.0.1", 6379);
pool.set("k", "v");

// Lettuce：共享线程安全连接，异步执行不阻塞业务线程
StatefulRedisConnection<String, String> conn =
        RedisClient.create("redis://127.0.0.1:6379").connect();
conn.async().set("order:1001", "ok").thenAccept(v -> { /* 回调 */ });

// Redisson：不指定 leaseTime，走 30s 看门狗自动续期
RLock lock = redisson.getLock("lock:stock:1001");
if (lock.tryLock(3, TimeUnit.SECONDS)) {
    try {
        // 临界区业务
    } finally {
        if (lock.isHeldByCurrentThread()) lock.unlock();
    }
}
```

## 面试高频追问与避坑点

1. **Lettuce 连接线程安全，Pipeline 和事务也能跨线程共用吗？** 普通异步命令可以；但显式开启 `openPipeline()` 后连接进入特殊缓冲模式，事务 `MULTI/EXEC` 期间连接也处于事务状态，应使用独立连接或保证单线程闭环，避免多线程交错发命令污染结果。
2. **Jedis 报 `Could not get a resource from the pool` 怎么排查？** 优先查连接泄漏（未 `close()` 归还导致 `active` 长期顶满 `maxTotal`），其次看慢查询/大 key 是否让连接迟迟无法归还，以及突发并发下 `maxWaitMillis` 设置是否过短。可用 `CLIENT LIST` 查看客户端连接的 `idle` 和 `cmd` 辅助定位。
3. **Redisson 看门狗在什么情况下失效？** 显式传入 `leaseTime` 时不启动看门狗，到期即释放；客户端长时间 Full GC 停顿超过 30 秒可能导致锁过期；主从异步复制下锁刚写入主库主库就宕机，副本升主后锁不存在，其他线程可再次加锁成功。
4. **超时时间设置越短越好吗？** 不是。`connectTimeout` 可较短（1～2 秒）配合快速失败；`socketTimeout`/命令超时太短会在网络抖动或大 Value 正常读取时误杀请求并触发重试风暴，应参考 `SLOWLOG` 的 P99 延迟设置，且只重试幂等命令。
5. **Spring Boot 用 Lettuce 默认还需要配连接池吗？** 普通读写不需要，Lettuce 单个共享原生连接就能支撑高并发多路复用；只有阻塞命令、事务隔离连接等特殊场景才需要独立连接或连接池。
