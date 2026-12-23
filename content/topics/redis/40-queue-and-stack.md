---
title: "如何在 Redis 中实现队列和栈数据结构？"
order: 40
difficulty: "中等"
frequency: "高频"
summary: "用 List 双端命令实现 FIFO 队列与 LIFO 栈，讲解可靠队列 BLMOVE+LREM 模式、Lua 有界队列及与 Streams 的取舍。"
---

## 核心结论

用 Redis List 实现栈和队列只需记住**双端方向规则**：**同端进同端出是栈（LIFO）**，如 `LPUSH` + `LPOP`；**一端进另一端出是队列（FIFO）**，如 `LPUSH` + `RPOP`（生产左推、消费右弹），配阻塞消费用 `LPUSH` + `BRPOP`。面试加分项是指出普通 List 队列的局限：**消费者弹出后宕机会丢消息（无 ACK 重投）、只能给整个 key 设 TTL 不能给单条消息设过期、无消费组与消息回溯**。可靠队列用 `BLMOVE` + processing 列表 + `LREM` 确认实现；严肃 MQ 语义（消费组、ACK、堆积回溯、自动裁剪）推荐 Redis 5.0+ 的 **Streams** 或专业消息队列。

## 底层原理 / 机制

### 1. FIFO 队列与多消费者竞争

`LPUSH queue value` 入队、`RPOP queue` 出队（或 `RPUSH` + `LPOP`，保持方向统一即可）。多个消费者并发 `RPOP` 时服务端原子弹出保证一条消息只被一个消费者拿走，天然支持**多消费者竞争消费**。

非阻塞 `RPOP` 空转轮询会产生大量无效请求与 CPU 消耗，生产环境应改用 `BRPOP queue 5` 阻塞等待：有数据立即返回 `[key, value]`，超时 5 秒返回 `nil` 让客户端循环重新检查或响应优雅停机信号。相比 `timeout=0` 永久阻塞，带超时的轮询更利于应用重启时线程正常退出。

### 2. 可靠队列：解决弹出即丢问题

`BRPOP` 在弹出瞬间就把消息从 Redis 删除了，消费者若拿到消息后未处理完就崩溃，消息永久丢失（at-most-once 语义）。实现**至少一次（at-least-once）可靠队列**的标准模型用两个列表：

1. 生产：`LPUSH queue:ready <taskId:payload>`。
2. 消费端原子领取：`BLMOVE queue:ready queue:processing RIGHT LEFT 5`（Redis 6.2+；低版本用 `BRPOPLPUSH`）。它原子地把消息从 ready 右端移到 processing 左端，消费者随后宕机消息仍在 processing 中。
3. 业务处理成功后确认：`LREM queue:processing 1 <原始消息值>`。`LREM` 按值匹配与位置无关，不受其他消费者并发删除影响；为防止队列中两条内容完全相同的消息误删，消息体里应拼入**全局唯一 taskId**。
4. 超时兜底回收：由定时看门任务定期扫描 processing，把超时未确认的消息搬回 ready。纯 List 无法直接看元素停留时长，工程上可同时在 ZSet（如 `inflight`，score 为开始处理时间戳）登记在途任务，超时后用 Lua 原子执行 `ZREM` + 搬回 List 防止重复回收竞争。

### 3. LIFO 栈、有界队列与延迟队列

- **栈**：`LPUSH stack v` 压栈、`LPOP stack` 弹栈（同端进出后进先出）。典型场景：最近访问足迹、Undo 撤销历史栈、浏览器前进后退双栈（两个 List 分别存 back/forward）。
- **有界队列/栈（只留最新 N 条）**：`LPUSH` + `LTRIM key 0 N-1`。两条命令分开执行非原子，推荐用 **Lua 脚本**在服务端一次执行，保证并发写入下长度严格受限且不被外部命令穿插。
- **延迟队列**：List 的 `BLPOP` 只是按超时秒数唤醒，不能按消息到期时间触发。延迟队列常用 **ZSet**（score = 到期毫秒时间戳）存消息，消费者取 `score <= now` 的元素并用 Lua 原子 `ZREM` 认领后投递到 List；Redisson 的 `RDelayedQueue` 已成熟封装这套机制。
- **与 Pub/Sub、Streams、Redisson 对比**：Pub/Sub 即发即弃、消息不落地、订阅者离线或输出缓冲超限直接丢消息，不能当可靠队列。Streams（5.0+）用 `XADD`/`XREADGROUP`/`XACK`/`XPENDING`/`XAUTOCLAIM`（7.0+）原生支持消费组、未确认消息（PEL）追踪、重试与 `MAXLEN` 自动裁剪，是 List 之外更完善的 Redis 队列方案。Java 项目也可直接用 Redisson 的 `RBlockingQueue`、`RBlockingDeque` 省去手写阻塞循环。

## 关键对比或命令示例

| 模式 | 写入 | 读取/弹出 | 消费语义与场景 |
| --- | --- | --- | --- |
| 普通 FIFO 队列 | `LPUSH q v` | `BRPOP q timeout` | 简单异步任务，允许极小概率丢失 |
| LIFO 栈 | `LPUSH st v` | `LPOP st` | 最近操作、撤销栈（同端进出） |
| 可靠队列 | `LPUSH ready v` | `BLMOVE ready doing RIGHT LEFT t` | 至少一次，配 `LREM` ACK 与幂等 |
| 有界最新 N 队列 | Lua：`LPUSH`+`LTRIM 0 N-1` | `LRANGE q 0 N-1` | 最新日志、最近 N 条记录 |
| 延迟队列 | `ZADD zdelay execAtMs v` | Lua 到期 `ZREM` 后投 List | 订单超时取消、定时任务 |

```lua
-- 原子有界队列：保留最新 N 条（调用：EVAL script 1 q:latest 100 "msg-1"）
redis.call('LPUSH', KEYS[1], ARGV[2])
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[1]) - 1)
return redis.call('LLEN', KEYS[1])
```

```bash
# 栈演示：后进先出
redis-cli LPUSH stack:undo step1
redis-cli LPUSH stack:undo step2
redis-cli LPOP stack:undo         # 返回 step2

# 可靠队列演示（6.2+）
redis-cli LPUSH q:ready "task-1"
redis-cli BLMOVE q:ready q:processing RIGHT LEFT 2   # 返回 task-1
redis-cli LREM q:processing 1 "task-1"               # 处理成功后 ACK
```

```java
// Redisson 封装好的阻塞队列与双端栈（Deque）
RBlockingQueue<String> queue = redisson.getBlockingQueue("order:queue");
queue.offer("order-1001");
String task = queue.poll(5, TimeUnit.SECONDS); // 带超时阻塞拉取

RBlockingDeque<String> deque = redisson.getBlockingDeque("user:stack");
deque.push("page-A");                          // 栈顶压入
String top = deque.pollFirst(5, TimeUnit.SECONDS); // 栈顶弹出 LIFO
```

## 面试高频追问与避坑点

1. **能给 List 里的每条消息单独设置 TTL 吗？** 不能，`EXPIRE` 只作用于整个 List key，到期会把整个列表连同未消费新消息一起删掉。要实现消息级过期，可在消息体里写入 `expireAt` 字段，消费弹出后检查已过期则直接丢弃并记录日志。
2. **可靠队列为什么用 `LREM processing 1 value` 而不按下标删？** 多个消费者共享 processing 列表，元素下标随其他消费者删除不断变化，按下标删会删错；按值 `LREM` 与位置无关，但要求消息值唯一（拼 taskId）。
3. **消费者业务执行完了、执行 `LREM` 前宕机，会丢消息吗？** 不会丢，但会导致**消息被再次投递、重复消费一次**。这是 at-least-once 的必然代价，因此消费端业务必须**幂等**（如以 taskId 做数据库唯一键或 `SET NX` 去重标记）。
4. **List 队列消费停滞，消息会一直堆积吗？有什么保护？** 会无限增长直到触及实例 `maxmemory`，若内存满且 `noeviction` 则整库写报错。保护手段：队列实例与缓存实例物理隔离、监控 `LLEN` 告警、定期 `LTRIM` 兜底上限或切 Streams `MAXLEN` 自动裁剪。
5. **如何用 Redis 实现带优先级的队列？** List 只按先进先出，不支持按优先级插队。简单方案是开多条不同优先级的 List（如 `q:high`、`q:normal`、`q:low`），消费者先 `RPOP q:high` 为空再查低一级（需控制权重防低优先级饥饿）；若要求按数值分值严格排序，直接用 ZSet（`ZPOPMIN` 或 6.2+ `BZPOPMIN`）更合适。
