---
title: "Redis 的 Lua 脚本功能是什么？如何使用？"
order: 13
difficulty: "中等"
frequency: "中频"
summary: "讲解 Redis Lua 脚本的原子执行、EVAL/EVALSHA 与缓存机制、错误回滚边界、确定性及集群同槽约束。"
---

## 核心结论

Redis 的 Lua 脚本功能允许客户端把一段包含多次读写和条件分支的 Lua 代码发到服务端**一次性原子执行**。它解决两类核心问题：一是减少多次网络往返（RTT）并在服务端实现“**读—判断—写**”的复合原子操作，典型如扣库存、令牌桶限流、分布式锁安全释放（先比对 value 再 `DEL`）；二是替代有冲突重试开销的 `WATCH/MULTI/EXEC` 乐观锁方案。必须牢记三条红线：**脚本执行期间阻塞整个 Redis 主线程**、**脚本运行报错不会回滚已执行的写操作**、**Redis Cluster 下脚本访问的所有 key 必须落在同一哈希槽（用 `{tag}` 保证）**。

## 底层原理 / 机制

### 1. 原子执行与沙箱环境

Redis 内嵌 Lua 解释器（主流版本基于 Lua 5.1），注入 `redis.call` 和 `redis.pcall` 两个核心函数：

- `redis.call(cmd, ...)`：执行 Redis 命令，命令返回错误会直接在 Lua 中**抛出异常**中断脚本，错误返回给客户端。
- `redis.pcall(cmd, ...)`：执行命令但不抛异常，把错误作为 Lua table（如 `{err = "..."}`）返回，允许脚本捕获错误后分支处理。

脚本在主线程同步跑完，期间**不穿插其他客户端命令**，天然原子隔离。脚本运行在沙箱中，禁访问文件系统与执行系统命令，保证安全。Redis 7.0 还新增 **Functions（`FUNCTION LOAD` + `FCALL`/`FCALL_RO`）**，支持命名函数、持久化到 RDB/AOF 和库级管理，可作为 Lua 脚本的企业级补充。

### 2. EVAL 与 EVALSHA：脚本缓存机制

每次 `EVAL` 传整段脚本浪费带宽。更高效方式是用脚本缓存：

1. 执行 `SCRIPT LOAD script`，服务端计算脚本正文的 **SHA1 摘要（40 位十六进制）** 并把编译后脚本存入脚本缓存字典。
2. 后续调用 `EVALSHA sha1 numkeys key... arg...` 只传摘要和参数；找不到时返回 `NOSCRIPT` 错误，客户端应自动降级用 `EVAL` 发送完整脚本（或先 `SCRIPT LOAD` 再重试）。
3. 脚本缓存**只增不减**，直到 `SCRIPT FLUSH` 或重启。因此不要把时间戳/随机数或参数直接拼进脚本正文源码，否则会产生无限多个不同 SHA1 的脚本撑爆内存；**可变参数一律走 `KEYS[]` 和 `ARGV[]` 传入**。

### 3. 持久化、复制与确定性

脚本执行结束后，写效果要落到 AOF 和从节点：

- Redis 5.0 之前采用**整段脚本原样（verbatim）复制**，把脚本发给从库重放。这要求脚本必须**确定性可重现**：不能依赖未做隔离的随机数、系统时间、`TIME` 命令等，否则主从重放结果不同。Redis 对 Lua `math.random` 做了确定性处理，并限制脚本内执行非确定性命令。
- **Redis 5.0 起默认开启“按效果复制”（script effects replication）**：脚本执行过程中把实际产生数据变更的写命令收集到复制缓冲区，脚本结束后将这些写命令作为效果写入 AOF 并传播给从节点，而不再依赖整段脚本原样重放。无论哪种模式，整批写效果在 AOF/复制流中都有事务边界包裹，重放时不被普通命令穿插。

### 4. 执行超时与 `SCRIPT KILL` 限制

`lua-time-limit`（默认 5000 毫秒）**不是脚本超时自动杀死的硬熔断**，只是判定长脚本的预警阈值。脚本跑满该时间后，服务端对其他客户端新命令返回 `BUSY` 错误，但脚本本身继续运行：

- 若脚本**尚未执行任何写命令**，可用 `SCRIPT KILL` 终止，无副作用。
- 若脚本**已执行过写操作**，`SCRIPT KILL` 会被拒绝（怕造成部分写不一致），只能执行 `SHUTDOWN NOSAVE` 强杀进程，代价极大。因此脚本内禁止 `KEYS *` 或无界大循环，必须保证 O(1) 或小批量有界操作。

## 关键对比或命令示例

| 对比维度 | Lua 脚本（EVAL/EVALSHA） | WATCH + MULTI/EXEC | Pipeline |
| --- | --- | --- | --- |
| 执行不穿插原子性 | 是 | 仅 EXEC 阶段不穿插 | 否（只省网络往返） |
| 失败回滚 | 无（报错不回滚已写） | 无（运行错继续执行） | 无 |
| 条件冲突处理 | 服务端串行判断，无需重试 | 高并发同 key 重试率高 | 不支持条件判断 |
| 阻塞风险 | 脚本复杂或循环大时极高 | 队列过长时短暂阻塞 | 大批大结果查询累积阻塞 |

Lua 实现安全的分布式锁释放：

```lua
-- KEYS[1] 锁 key，ARGV[1] 客户端唯一 token
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
else
    return 0
end
```

命令行与 Java 调用：

```bash
redis-cli SCRIPT LOAD "return redis.call('GET', KEYS[1])"
redis-cli EVALSHA <40位sha1> 1 user:name:1
# 也可直接 EVAL 原子扣库存：
redis-cli EVAL "local c = tonumber(redis.call('GET', KEYS[1]) or '0'); if c >= tonumber(ARGV[1]) then redis.call('DECRBY', KEYS[1], ARGV[1]); return 1 else return 0 end" 1 stock:sku:88 3
# Redis 7.0+ 只读脚本（可路由到从节点执行）
redis-cli EVAL_RO "return redis.call('GET', KEYS[1])" 1 user:name:1
```

```java
// Jedis 示例：EVALSHA 命中缓存，捕获 NOSCRIPT 后回退 EVAL
String script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
try {
    jedis.evalsha(sha1, List.of("lock:order:100"), List.of("token-uuid-123"));
} catch (JedisNoScriptException e) {
    sha1 = jedis.scriptLoad(script);
    jedis.evalsha(sha1, List.of("lock:order:100"), List.of("token-uuid-123"));
}
```

## 面试高频追问与避坑点

1. **Lua 脚本报错中断，前面已执行的 `SET` 会回滚吗？** 不会。Redis 没有为脚本提供 undo 日志，报错只中止后续 Lua 语句，之前写进数据库的效果保留（按效果复制时也会把出错前的写效果刷出以保证副本一致）。所以脚本应**先做全部校验，写操作放最后**。
2. **Redis Cluster 下 Lua 为什么常报 `CROSSSLOT`？怎么解决？** 脚本要访问多个 key，Cluster 按 `CRC16(key) % 16384` 分槽，单个节点无法直接读写其他节点的 key。用哈希标签让相关 key 同槽，如 `order:{1001}:stock` 和 `order:{1001}:lock`（只取花括号内子串算槽）。业务 key 天然分散时不要强用跨节点脚本，改在应用层分步处理。
3. **Lua 里能调用 `BLPOP` 阻塞等数据吗？** 不能。阻塞命令在脚本里以非阻塞方式立即返回（拿不到就返回 nil），因为脚本在主线程同步执行，若真阻塞等待外部推送，整个 Redis 进程都会卡死。同理脚本内也不能 `SUBSCRIBE`。
4. **客户端执行 Lua 超时断开了，脚本会中止吗？** 不会。执行中的脚本会继续跑完，只是回复写不出去。涉及扣款/扣库存的脚本必须保证**幂等性**（例如用 `req_id` 在脚本内先查去重标记再执行写），不能假设客户端超时等于服务端没执行。
5. **脚本执行中能直接返回 Redis 的所有数据类型吗？** 返回值会按 Lua 类型转 RESP：Lua number 转整数回复（小数部分截断，需浮点结果要自己转成字符串返回）、string 转 bulk string、`true`/`false` 转整数 1/0 或空 bulk、Lua table 转数组回复、`redis.error_reply` 和 `redis.status_reply` 可显式构造错误与状态回复。注意 Lua table 遇到 nil 空洞时的序列化行为，构造数组返回建议用连续下标。
