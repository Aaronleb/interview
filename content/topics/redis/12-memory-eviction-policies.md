---
title: "Redis 中有哪些内存淘汰策略？"
order: 12
difficulty: "中等"
frequency: "高频"
summary: "梳理 Redis 8 种 maxmemory 淘汰策略、近似 LRU/LFU 抽样算法、TTL 与分母范围差异及配置实践。"
---

## 核心结论

当 Redis 实际内存达到 `maxmemory` 上限（且仍在写入新数据）时，会根据 `maxmemory-policy` 执行内存淘汰，避免进程被操作系统 OOM Killer 直接杀掉。Redis 共提供 **8 种策略**，核心区分两个维度：一是**候选池范围**（`allkeys-*` 在所有键中选，`volatile-*` 只在设置了过期时间的键中选，`noeviction` 不淘汰直接拒写）；二是**淘汰依据**（LRU 最近最少使用、LFU 最少频率使用、随机、或剩余 TTL 最短）。面试核心加分点是讲清：**`volatile-*` 遇到没有设 TTL 的 key 时不会淘汰它们，可能照样写不进去**；Redis 的 LRU/LFU 是**基于随机抽样的近似算法**，不是维护全量链表或精确计数。

## 底层原理 / 机制

### 1. 八种策略与范围差异

- **`noeviction`（默认）**：不淘汰任何 key，内存超限后读请求正常处理，但大多数写命令（`SET`、`LPUSH`、`INCR` 等申请内存的命令）返回 `OOM command not allowed` 错误。删除命令仍可执行。
- **`allkeys-lru` / `volatile-lru`**：优先淘汰最久未被访问的键。前者面向全量缓存最常用，后者只在带 TTL 的键里挑。
- **`allkeys-random` / `volatile-random`**：随机挑选键淘汰。
- **`volatile-ttl`**：只在带 TTL 的键中，优先淘汰剩余生存时间（TTL）最短的键（同样是在抽样候选集里挑最短，非全局精确扫描）。
- **`allkeys-lfu` / `volatile-lfu`**（Redis 4.0 引入）：优先淘汰访问频率最低的键。相比 LRU，LFU 能更快淘汰“刚被批量扫过一次但之后不再访问”的冷数据，抗缓存污染能力更强。

### 2. 近似 LRU：随机抽样与淘汰池

Redis 的 `redisObject` 里有 24 位 `lru` 字段（复用对象头位域）。LRU 模式下存对象最近一次被访问时的时钟秒数（低 24 位），`lookupKey` 命中时更新，`OBJECT IDLETIME key` 可查看空闲秒数。

每次淘汰时，Redis 不遍历整个哈希表找全局最久未使用的 key，而是调用淘汰池逻辑：

1. 随机抽取 `maxmemory-samples`（默认 5，调大可更精确但 CPU 更高）个候选 key；
2. 放进固定大小（通常为 16 个槽位）的**淘汰池（Eviction Pool）**，池中按空闲时间从短到长排序；
3. 从池中挑当前最差（最久未使用）的候选驱逐，空位在后续抽样中补充。

抽样数越大越接近真实全局 LRU，但每驱逐一批 key 都要做更多随机哈希查找，CPU 成本越高。

### 3. LFU 的实现：24 位字段复用与对数计数器

LFU 复用同一个 24 位 `lru` 字段，拆成两部分：

- **高 16 位**：上一次访问时间（分钟级），用于衰减；
- **低 8 位**：对数概率计数器 `counter`（0~255），**不是线性加 1**。

访问时 counter 是否加 1 取决于当前 counter 值与 `lfu-log-factor`（默认 10）：counter 越大，加 1 概率越低，所以 8 位上限可对应百万级访问频次而不溢出。同时按 `lfu-decay-time`（默认 1 分钟）做时间衰减：距上次访问每经过一段折算分钟数，counter 减去对应值，让长期不访问的旧热 key 热度降下来。分数用 `OBJECT FREQ key` 查看，淘汰时同样结合抽样淘汰池按分数挑低分者。

### 4. 触发链路与主从传播

命令执行前会检查内存限制并执行 `freeMemoryIfNeeded`：循环挑选 victim key、释放内存直到腾出足够空间（或达到单次循环限制），每淘汰一个 key 就传播 `DEL`（或 `UNLINK`）到 AOF/从节点，因此主库淘汰会同步清掉从节点对应数据。Redis 7 中从节点默认 `replica-ignore-maxmemory yes`，收到来自主库的键不因从库自身 `maxmemory` 主动驱逐，避免与主库淘汰流冲突；生产上仍应主要监控主库内存压力。

## 关键对比或命令示例

| 策略 | 候选 key 范围 | 排序依据 | 适用场景 |
| --- | --- | --- | --- |
| `noeviction` | 不淘汰 | 无 | 队列/持久化存储，宁拒写也不丢数据 |
| `allkeys-lru` | 所有 key | 最近访问时间 | 通用缓存（最常用） |
| `volatile-lru` | 仅带 TTL 的 key | 最近访问时间 | 部分持久、部分可缓存 |
| `allkeys-lfu` | 所有 key | 访问频率（含时间衰减） | 存在周期性冷扫描、需抗缓存污染 |
| `volatile-lfu` | 仅带 TTL 的 key | 访问频率 | 带 TTL 的细粒度热度缓存 |
| `allkeys-random` | 所有 key | 随机 | 键访问概率均匀分布 |
| `volatile-random` | 仅带 TTL 的 key | 随机 | 带 TTL 的均匀随机淘汰 |
| `volatile-ttl` | 仅带 TTL 的 key | 剩余 TTL 最短 | 希望短生命周期数据先让位 |

```bash
# 查看与动态调整内存上限和策略
redis-cli CONFIG GET maxmemory
redis-cli CONFIG GET maxmemory-policy
redis-cli CONFIG SET maxmemory 4gb
redis-cli CONFIG SET maxmemory-policy allkeys-lfu

# LFU / 近似 LRU 精细参数
redis-cli CONFIG SET maxmemory-samples 10
redis-cli CONFIG SET lfu-log-factor 10
redis-cli CONFIG SET lfu-decay-time 1

# 观察对象热度与内存
redis-cli OBJECT FREQ hot:item:1
redis-cli OBJECT IDLETIME hot:item:1
redis-cli MEMORY USAGE hot:item:1 SAMPLES 5
redis-cli INFO stats | grep evicted_keys
```

## 面试高频追问与避坑点

1. **配了 `volatile-lru`，为什么写入还是报 OOM？** `volatile-*` 只在 `expires` 字典（设了过期时间的 key）里挑淘汰对象。如果库里大部分 key 是 `SET` 不带 TTL 写入的，候选池为空，无 key 可删，照样返回 OOM 拒写。通用缓存优先用 `allkeys-lru`/`allkeys-lfu`。
2. **Redis 的 LRU 是精确的全量链表 LRU 吗？** 不是。它用对象头部 `lru` 时间戳加随机抽样和淘汰池近似实现，不维护双向链表（避免每次 GET 移动节点的写开销与指针内存）。调大 `maxmemory-samples` 能提升精度，但会增加淘汰时的哈希查找开销。
3. **LFU 相比 LRU 解决了什么问题？** 假设运营后台一次性全表扫了一批冷 key：LRU 会把这批冷 key 时间戳刷成最新，把真正的热 key 挤出去（缓存污染）；LFU 看访问频次，被扫过一次的冷 key counter 只有个位数，下一轮淘汰依然优先清它们。同时 LFU 靠衰减机制防止老热 key 永久霸榜。
4. **大批量淘汰会影响延迟和复制吗？** 会。瞬间灌入超大流量导致内存逼近上限时，`freeMemoryIfNeeded` 循环驱逐要做哈希查找和内存释放，占用主线程时间造成延迟抖动；淘汰产生的 `DEL`/`UNLINK` 还会进入 AOF 与复制流，增加网络压力。
5. **Docker/K8s 里设了 `maxmemory`，为什么 Redis 还是被 OOM Kill？** 一是 `maxmemory` 设成等于容器 limit，忽略了客户端输出缓冲、复制 backlog、AOF 缓冲、线程栈和分配器碎片（这些不受 `maxmemory` 约束）；二是主从全量同步 fork 的 COW 期间物理内存瞬时大涨，来不及靠淘汰回收。`maxmemory` 应给容器 limit 预留 20%~30% 以上余量。
