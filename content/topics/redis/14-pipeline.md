---
title: "Redis 的 Pipeline 功能是什么？如何使用？"
order: 14
difficulty: "中等"
frequency: "中频"
summary: "解析 Redis Pipeline 减少网络往返 RTT 的原理、与原生批量命令及事务的区别和客户端使用示例。"
---

## 核心结论

Redis Pipeline（管道）是一种**客户端—服务端通信优化技术**：客户端把多条命令一次性打包通过同一 TCP 连接发给 Redis，不等单条回复就继续发下一批；服务端按序执行后把回复依次缓冲并批量回传。核心价值是**大幅降低网络往返时间（RTT）和系统调用次数**——执行 N 条命令的耗时从约 `N × RTT + N × 执行耗时` 降到接近 `1 × RTT + N × 执行耗时`（跨机房 RTT 1ms 时，1000 条命令可从 1 秒以上降到几毫秒）。必须牢记：**Pipeline 本身不是事务，不保证原子执行，多条命令之间可能插入其他客户端命令，也不支持出错整体回滚**。

## 底层原理 / 机制

### 1. 没有 Pipeline 时的瓶颈

Redis 单条简单命令执行通常是微秒级，但普通同步客户端是“发一条 -> 阻塞等回复 -> 再发下一条”。跨可用区 RTT 0.5~2ms 时，99% 的时间花在等网络往返，且每次 socket `read`/`write` 都有用户态/内核态切换成本。

Pipeline 在协议层**不需要新命令或服务端开关**：Redis 的 RESP 协议本身是流式全双工解析的，服务端收到连续字节流会逐条拆出完整命令依次执行，把回复 append 到客户端输出缓冲区，到事件循环可写时一次性写回。Pipeline 本质是**客户端 SDK 改变了发送与读取回复的节奏**：先连续写一批命令字节，再循环读 N 次响应。

### 2. 顺序保证、隔离性与错误处理

- **顺序对应**：服务端严格按收到顺序执行并返回回复，结果数组下标与命令发送顺序一一对应。某条报错（如 `WRONGTYPE`）只在其对应位置返回错误对象，**不影响后续命令执行**，客户端需逐项判断是否为异常。
- **无原子隔离**：主线程把该连接输入缓冲中的命令批次处理完后，会回到事件循环处理其他客户端请求（除非用 `MULTI/EXEC` 包裹）。其他客户端完全可能插在 Pipeline 第 10 条与第 11 条之间执行写命令。
- **与 MULTI 组合**：`MULTI` 把后续命令放入队列，到 `EXEC` 才统一执行。Pipeline 与 `MULTI` 一起用（如 redis-py `transaction=True` 默认行为、Lettuce 事务批处理），可既省网络往返又保证 `EXEC` 内部执行不被其他客户端穿插，但仍无失败回滚。

### 3. 客户端攒批与服务端输出缓冲

客户端实现通常有两种策略：一是**攒批模式**，`pipe.set()` 先存内存列表，`execute()` 才一次性写 socket 并读全部回复；二是**分块 flush 模式**，一次十万条命令时分批（如每 1000 条）发送并消费回复，避免客户端列表和服务端缓冲膨胀。

服务端侧需注意 `client-output-buffer-limit normal`（默认 0，不限制普通客户端输出缓冲）。如果 Pipeline 里放大量大结果命令（如几千个 `HGETALL` 大 Hash），服务端会在内存中攒下巨大回复等客户端读取，推高 `used_memory` 并挤占带宽。大结果集批量读必须控制单批大小。

### 4. Redis Cluster 中的 Pipeline

Cluster 下单条 `MGET`/`MSET` 要求所有 key 同槽（否则 `CROSSSLOT`），而 Pipeline 只是一批独立命令的打包，key 可以落在不同槽和节点——但前提是**客户端 SDK 支持按槽分组并发 Pipeline**（如 Lettuce 高级批量接口、JedisCluster/Redisson 批量操作）：SDK 把逻辑 Pipeline 拆成发往多个节点的小 Pipeline 并行执行再合并结果。若用普通单连接客户端直连 Cluster 某个节点发跨槽 key，会收到 `MOVED` 或 `CROSSSLOT` 错误。跨节点 Pipeline 各分组之间无原子性。

## 关键对比或命令示例

| 对比维度 | Pipeline | 原生批量命令（MGET/MSET） | MULTI/EXEC 事务 | Lua 脚本 |
| --- | --- | --- | --- | --- |
| 本质 | 网络通信批量打包 | 服务端单条多参数命令 | 服务端事务队列 | 服务端脚本执行 |
| 能否混合不同命令 | 可以任意混合 | 只能同类操作 | 可以混合 | 可以混合且带分支 |
| 执行不被穿插 | 否 | 是（单条命令） | 是（EXEC 阶段） | 是 |
| Cluster 跨槽 | 由支持分组的 SDK 拆到多节点执行 | 所有 key 必须同槽 | 所有 key 必须同槽 | 访问的 key 必须同槽 |

```python
# Python redis-py：transaction=False 关闭隐式 MULTI，分块发送防缓冲过大
import redis
r = redis.Redis(host='127.0.0.1', port=6379, decode_responses=True)

with r.pipeline(transaction=False) as pipe:
    pipe.set('user:1:name', 'Alice')
    pipe.hset('user:1:profile', mapping={'age': '30', 'city': 'Hangzhou'})
    pipe.hgetall('user:1:profile')
    results = pipe.execute(raise_on_error=False)
    # [True, 2, {'age': '30', 'city': 'Hangzhou'}]，单项报错时返回异常实例
```

```java
// Lettuce 异步模式手动批处理实现高效 Pipeline
RedisAsyncCommands<String, String> async = conn.async();
async.setAutoFlushCommands(false); // 先攒批不自动 flush

List<RedisFuture<?>> futures = new ArrayList<>();
for (int i = 0; i < 1000; i++) {
    futures.add(async.set("key:" + i, "value:" + i));
}
async.flushCommands(); // 一次性写出批量命令，只花约一次 RTT

for (RedisFuture<?> f : futures) {
    f.get(2, TimeUnit.SECONDS); // 逐个收取结果
}
async.setAutoFlushCommands(true);
```

## 面试高频追问与避坑点

1. **Pipeline 能完全替代 `MGET`/`MSET` 吗？** 不能。`MGET`/`MSET` 是单条命令，服务端原子执行（不存在中间被其他写插入），AOF/复制只记一条紧凑命令；Pipeline 是客户端打包多条独立命令，服务端逐条执行，无整体原子性。但 Cluster 下 key 分散时 `MGET` 会报 CROSSSLOT，支持分片的 Pipeline 跨节点并发读取反而更灵活。
2. **Pipeline 里一条失败，后面的会执行吗？会回滚吗？** 后续正常命令照常执行，已成功的命令**也不会回滚**；出错项在结果数组对应位置是错误对象（如 `ResponseError`）。读取时可用 `raise_on_error=False` 避免第一条错就中断遍历结果，然后逐项处理异常。
3. **Pipeline 是不是批越大越好？** 不是。批太小（5~10 条）摊薄 RTT 收益有限；批太大（10 万条或每条返回几 MB）会导致客户端长时间阻塞、服务端输出缓冲区内存暴涨、单批执行期间其他客户端延迟毛刺。普通小 KV 命令每批经验值控制在 500~5000 条，结合内网 RTT 压测调整。
4. **用了 Pipeline QPS 为什么提升不明显？** 先确认瓶颈是否在 RTT：同机部署 RTT 极短、或命令本身很重（如大集合 `SMEMBERS`），耗时大头在服务端执行与序列化，Pipeline 收益自然小。另外检查连接池是否打满、网卡带宽是否跑满，以及 Redis 主线程 CPU 是否已到 100%——CPU 打满时减少 RTT 无法提升总吞吐。
5. **Pipeline 和 Redis 6.0 多线程 I/O 是什么关系？** 正交关系。Pipeline 是应用层打包多条命令减少网络包数；Redis 6.0 多线程 I/O 是服务端用多个线程并行做 socket 读写与 RESP 解析，命令执行仍由主线程串行完成。两者可叠加生效，Pipeline 在开启多线程 I/O 后依然有效降低系统调用与包处理开销。
