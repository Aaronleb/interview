---
title: "Redis 中原生批处理命令（MSET、MGET）与 Pipeline 的区别是什么？"
order: 37
difficulty: "中等"
frequency: "高频"
summary: "从原子性、网络往返、错误处理与集群跨槽约束对比 MSET/MGET 和 Pipeline，并说明与 MULTI、Lua 的适用边界。"
---

## 核心结论

**MSET/MGET 是 Redis 服务端原生单命令，Pipeline 是客户端层面的协议批量发送机制（服务端没有 PIPELINE 命令）**。核心差异三点：① **原子性**——MSET/MGET 作为单命令在主线程不可分割执行，不会被其他客户端命令穿插；Pipeline 只是打包发送多条独立命令，执行间隙**允许其他客户端命令穿插**，不保证原子性。② **错误处理**——MSET 在参数或内存预检失败时整批不执行；Pipeline 中每条命令独立执行、独立返回结果，一条报错不影响其他命令。③ **集群跨槽**——Cluster 下 MSET/MGET 要求所有 key 在**同一哈希槽**（否则报 `CROSSSLOT`），Pipeline 发的是多条普通命令，可由客户端跨槽跨节点分发。

## 底层原理 / 机制

### 1. MSET/MGET 的执行模型

- **单 RTT、单次命令分发**：`MSET k1 v1 k2 v2` 一次网络写入，服务端只走一次命令分发和内存预检，内部循环调用底层写入/查找，最后统一返回 `+OK` 或值数组。相比循环发 N 次 `SET/GET`，省去 N-1 次网络往返与命令查表开销。
- **原子性与传播**：主线程串行执行单条命令，MSET 中间不会被其他客户端插入，外部要么看到全部新值要么看不到。传播给 AOF 和从节点时 MSET 也是**一条紧凑命令**（相比 `MULTI/EXEC` 包多条 SET 省去事务包裹与多条命令分发）。
- **预检失败整批不执行**：MSET 参数必须为非空偶数个 key-value，参数个数错误在执行前直接报错，一条都不写；触发 `maxmemory` OOM 保护时也整体拒绝。注意这里不涉及运行期类型错误跳过（value 全是字符串，可互相覆盖任意类型 key）。
- **Cluster 哈希槽限制**：服务端执行前校验所有 key 槽位一致，不同槽直接返回 `CROSSSLOT`，一条不执行。跨槽想批量只能客户端按槽分组，每组内分别调 MSET。

### 2. Pipeline 的原理与内存边界

Pipeline 利用 RESP 协议的全双工流水线能力：客户端把 N 条命令编码拼入发送缓冲，**一次或少数几次 TCP 写**发出，不逐条等回复；服务端从连接输入缓冲读命令依次执行，回复连续写入该连接的输出缓冲，客户端最后统一读取 N 个回复。它把 N 次 RTT 压缩为约 1 次 RTT 网络等待，并减少 socket 系统调用与上下文切换，跨机房高 RTT 场景收益巨大。

但要注意三点：

- **服务端不保证整批连续执行**：Redis 从 socket 读输入缓冲时，单次事件循环处理单个连接的输入有批量上限（如按字节数或命令批次上限，经典为每次读入缓冲或处理 16 条左右批量阈值后让出事件循环），因此中途仍可能处理其他连接的命令，这就是“Pipeline 不原子”的实现原因。
- **输出缓冲积压**：若一次 Pipeline 塞几十万条大 `MGET` 或 `GET`，客户端不及时读回复，服务端该连接的输出缓冲（`client-output-buffer-limit normal`，默认硬限制 1GB）会膨胀直至被服务端**主动断开连接**，未读结果全丢。工程上建议每批 **100～1000 条**切分。
- **错误逐条独立**：`EXEC`/`Pipeline` 返回的回复数组中每项对应一条命令结果（成功值或错误对象），客户端必须逐项检查，不能只看连接有没有抛异常。

### 3. 与 MULTI/EXEC、Lua 的关系

Pipeline 配合 `MULTI` + `EXEC`（把 `MULTI`、N 条命令、`EXEC` 一起用 Pipeline 一次发出）可同时获得**单 RTT**和**事务不被穿插**的特性，但仍无回滚。Lua 脚本（`EVAL/EVALSHA`）则是单 RTT + 原子执行 + 服务端逻辑判断，同样错误不回滚，且要避免大循环卡主线程。

## 关键对比或命令示例

| 对比维度 | MSET / MGET | Pipeline（批量 SET/GET 等） |
| --- | --- | --- |
| 本质 | 服务端原生单命令 | 客户端批量发送命令的协议机制 |
| 网络往返 | 1 次 RTT | 约 1 次 RTT（按批计） |
| 原子性 | 原子执行，不穿插其他客户端命令 | 非原子，其他客户端命令可穿插 |
| 错误影响 | 预检失败整批不执行 | 单条报错只影响自身，后续照常执行 |
| 返回值 | `+OK` 或单个数组（错误则整体报错） | 回复列表，每项独立为值或错误对象 |
| Redis Cluster | 必须同哈希槽，否则 CROSSSLOT | 可跨槽（客户端按节点分发或应用分组） |

```bash
redis-cli MSET user:1 a user:2 b user:3 c
redis-cli MGET user:1 user:999 user:3
# 返回: 1) "a"  2) (nil)  3) "c" —— 不存在的 key 以 nil 占位，顺序与请求严格一致
```

```java
try (Jedis jedis = jedisPool.getResource()) {
    // MSET：单命令原子；Cluster 下可用 "u:{1}:name" 这类 hashtag 保证同槽
    jedis.mset("u:1:name", "Tom", "u:1:age", "18");

    // Pipeline：一次往返发送异构命令；结果需逐项检查异常
    Pipeline p = jedis.pipelined();
    p.set("order:1001", "paid");
    p.incr("stat:paid:count");       // 混入非幂等命令时切勿整批盲目重试
    p.get("order:1001");
    List<Object> results = p.syncAndReturnAll();
    for (Object r : results) {
        if (r instanceof JedisDataException) {
            // 只针对该条失败做处理，其他命令已执行成功
        }
    }
}
```

## 面试高频追问与避坑点

1. **同样写 1000 个 String，MSET 和 Pipeline SET 哪个服务端开销更小？** 通常 **MSET 更小**：只有一次命令分发、一次参数数组处理和更紧凑的 AOF/复制传播。Pipeline SET 的优势在于混发不同命令类型（如 SET、EXPIRE、HSET）或需要跨槽分发、逐条容错。
2. **Pipeline 里的命令在服务端真的可能被别人插队吗？** 会。单次事件循环读连接输入缓冲有批量处理上限，超大批次 Pipeline 会被拆成多个事件循环片段执行，两段之间主线程可以处理其他就绪客户端，因此严格来说 Pipeline 不提供隔离性。
3. **MGET 遇到某个 key 不是 String 类型会怎样？** MGET 对不存在的 key 返回 `nil`，对非 String 类型的 key 在结果数组对应位置返回一个错误项（客户端按驱动解析，有的抛转换异常或对应位置为错误对象），**不影响其他正确 key 的返回与整体执行**。
4. **Pipeline 失败后把整批重发一遍安全吗？** 不安全。报错那条之前和之后的命令可能都已执行成功，若含 `INCR`、扣库存等非幂等命令会造成重复扣减。必须解析逐项响应，仅对失败项做幂等补偿或重试。
5. **跨槽场景想要原子批量写怎么办？** 三种思路：① 用 `{userId}` 哈希标签把相关 key 固定到同一槽再用 MSET/Lua；② 用 Lua 脚本（同样要求所有 key 同槽，否则 Cluster 下 Lua 也报跨槽错误）；③ 必须跨节点时放弃强原子，改用业务补偿或消息队列保证最终一致。
