---
title: "Redis List 类型的常见操作命令有哪些？"
order: 39
difficulty: "中等"
frequency: "高频"
summary: "系统梳理 Redis List 的推入弹出、区间查询、阻塞与移动命令，标明时间复杂度与 Redis 6.2/7.0 版本差异。"
---

## 核心结论

Redis List 是有序双端队列结构（底层为 Quicklist），支持两端 O(1) 推入弹出，可同时表达队列、栈、有界日志。命令按功能分四组：**推入弹出**（`LPUSH/RPUSH`、`LPOP/RPOP` 及仅对已存在列表生效的 `LPUSHX/RPUSHX`）、**区间与索引修改**（`LLEN`、`LRANGE`、`LINDEX`、`LSET`、`LINSERT`、`LREM`、`LTRIM`、`LPOS`）、**阻塞弹出**（`BLPOP/BRPOP`）以及 **6.2+ 原子移动与批量弹出**（`LMOVE/BLMOVE`、`LPOP key count`，7.0 新增 `LMPOP/BLMPOP`）。面试必须带复杂度：两端 O(1)，而 `LINDEX`、`LSET`、`LINSERT`、`LREM` 按位置扫描为 O(N)，大 List 深部操作会阻塞主线程。

## 底层原理 / 机制

### 1. 推入与弹出家族

- `LPUSH key element [element ...]`：从**左端**插入，多个值依次从头部推入，所以 `LPUSH l a b c` 后列表为 `c, b, a`；`RPUSH` 从右端插入得到 `a, b, c`。
- `LPUSHX` / `RPUSHX`：**仅当 key 已存在且为 List 时才插入**，key 不存在不创建、返回 0（返回值是成功插入后的长度或 0，不是布尔值）。
- `LPOP` / `RPOP key [count]`：从左/右端弹出一个元素返回，空列表返回 `nil`；传可选 `count` 一次弹出最多 count 个并以数组返回（**`count` 参数为 Redis 6.2 新增**，Redis 5/6.0 只支持单弹）。

注意：List 中最后一个元素被弹出后，**Redis 会自动删除该 key**，不存在常驻的“空 List key”。因此 `LLEN` 对不存在 key 返回 0，`EXISTS` 则返回 0。

### 2. 区间与修改命令细节

- `LLEN key`：返回长度，O(1)。
- `LRANGE key start stop`：`start`、`stop` **都是闭区间包含两端**，负数下标 `-1` 表示最后一个元素，`0 -1` 即取全量。越界下标自动截断，不报错；起始下标大于结束下标返回空数组。复杂度 O(S+N)（S 为偏移定位成本，N 为返回个数）。
- `LINDEX key index`：按下标取值（支持负数），越界返回 `nil`，复杂度 O(N)（按从近的一端遍历节点步数计）。
- `LSET key index element`：替换指定下标元素，越界返回 `ERR index out of range` 错误（区别于 `LINDEX` 越界返回 nil），key 不存在报 `no such key`。
- `LINSERT key BEFORE|AFTER pivot element`：在**第一个等于 pivot** 的元素前/后插入。key 不存在返回 0；pivot 未找到返回 `-1` 且不插入；成功返回插入后列表长度。复杂度 O(N)（需扫描找 pivot）。
- `LREM key count element`：按值删除，返回删除个数。`count > 0` 从头往尾最多删 count 个；`count < 0` 从尾往头删最多 `|count|` 个；**`count == 0` 删除所有匹配元素**。复杂度 O(N)。
- `LTRIM key start stop`：只保留闭区间 `[start, stop]` 内元素，其余删除，返回 OK。常用于 `LPUSH` + `LTRIM` 保留最新 N 条记录。
- `LPOS key element [RANK rank] [COUNT n] [MAXLEN len]`：**Redis 6.0.5+** 新增，返回匹配下标（找不到为 nil）。`RANK` 找第几次匹配（负数从后往前），`COUNT 0` 返回所有匹配下标，`MAXLEN` 限制最大扫描元素数防止长列表全扫拖慢主线程。

### 3. 阻塞与移动命令

- `BLPOP key [key ...] timeout` / `BRPOP key [key ...] timeout`：列表非空立即弹出；为空则客户端阻塞，直到被推入元素或超时（`timeout` 单位秒、支持小数如 `0.5`，**`0` 表示永久阻塞**）。返回二元数组 `[key, value]`，超时返回 `nil`。监听多 key 时按参数顺序优先检查靠前的非空列表；多客户端同时阻塞时按先来先服务（FIFO）唤醒。
- `LMOVE source dest <LEFT|RIGHT> <LEFT|RIGHT>` 与 `BLMOVE ... timeout`（**Redis 6.2+**）：**原子**从 source 一端弹出并推入 dest 指定端（可同可异），返回被移动的值。官方从 6.2 起将 `RPOPLPUSH`/`BRPOPLPUSH` 标记废弃，分别由 `LMOVE src dst RIGHT LEFT` 和 `BLMOVE src dst RIGHT LEFT timeout` 替代。
- `LMPOP numkeys key [key ...] <LEFT|RIGHT> [COUNT n]` 与 `BLMPOP timeout numkeys ...`（**Redis 7.0 新增**）：从多个 key 中第一个非空列表一次弹出最多 `COUNT` 个元素，返回包含 key 名与元素数组。
- 事务注意：在 `MULTI/EXEC` 中执行 `BLPOP` **不会阻塞等待**，而是立即返回结果或 nil，没有实用意义。

### 4. 底层编码与配置演进

Redis 3.2 起 List 的 `OBJECT ENCODING` 恒为 **`quicklist`**（即使只有 1 个元素也不会返回 `ziplist`/`listpack`）。Quicklist 是双向链表挂多个小压缩容器：

- Redis 6.x 节点内为 Ziplist，参数 `list-max-ziplist-size` 默认 `-2`（每节点大小 ≤8KB）；
- Redis 7.0 节点内改为 Listpack（Quicklist v2），参数更名为 `list-max-listpack-size`（旧名保留兼容别名），默认 `128`（按目标元素个数控制）。正数限制每节点元素数，负数 `-1`～`-5` 分别对应 4KB、8KB、16KB、32KB、64KB 上限。
- `list-compress-depth` 默认 0 不压缩；设为 N 时中间节点用 LZF 压缩，首尾各留 N 个节点不压缩，访问深部数据需解压耗 CPU。

## 关键对比或命令示例

| 命令 | 作用 | 时间复杂度 | 边界/版本要点 |
| --- | --- | --- | --- |
| `LPUSH` / `RPUSH` | 左/右插入可变参数 | O(1) 每次 | 不存在则创建 |
| `LPUSHX` / `RPUSHX` | 仅列表存在时插入 | O(1) | 不存在返回 0 不创建 |
| `LPOP` / `RPOP` | 左/右弹出 | O(1) | 6.2 起支持 count |
| `LRANGE key 0 -1` | 闭区间查询 | O(S+N) | stop 包含在内，支持负下标 |
| `LREM key 0 val` | 按值删除 | O(N) | count=0 全删，>0 头删，<0 尾删 |
| `BLPOP key timeout` | 阻塞左弹 | 弹出 O(1) | 返回 [key,val]，0 永不超时 |
| `LMOVE s d RIGHT LEFT` | 原子右弹左推 | O(1) | 6.2+，替代 RPOPLPUSH |
| `LMPOP` / `BLMPOP` | 多 key（阻塞）批弹 | O(N) | 7.0+ |

```bash
redis-cli LPUSH demo a b c        # 列表内部: c b a，返回 3
redis-cli LRANGE demo 0 1         # 返回 c, b（闭区间）
redis-cli LRANGE demo -2 -1       # 返回 b, a

# 终端 A 阻塞等待 5 秒，终端 B 推入后被唤醒
redis-cli BLPOP task:q 5          # 终端 B: redis-cli LPUSH task:q job-123

# 可靠任务队列原子领取（6.2+）：从 ready 右弹移入 processing 左端
redis-cli BLMOVE queue:pending queue:processing RIGHT LEFT 3
redis-cli LREM queue:processing 1 job-123   # 业务处理成功后确认移除 1 条

# 有界最新 1000 条日志（两条命令放 Lua 里更稳妥）
redis-cli LPUSH logs:api "line-1"
redis-cli LTRIM logs:api 0 999
```

## 面试高频追问与避坑点

1. **`LRANGE key 0 -1` 为什么代表全部？生产能用吗？** 负下标按 `长度 + 下标` 换算且 `stop` 是闭区间，所以 `0` 到 `-1` 覆盖全部元素。但大 List 上全量 `LRANGE 0 -1` 是典型慢查询，应指定小范围分页或控制单次返回条数。
2. **List 弹空后再执行 `LPUSHX` 能成功吗？** 不能。最后一个元素弹出后 key 已被 Redis 删除，`LPUSHX` 判断 key 不存在直接返回 0 不创建，必须用普通 `LPUSH` 才会重建。
3. **为什么 `BRPOP` 返回两个元素而 `RPOP` 只返回一个？** `BRPOP` 支持同时监听多个 key（如 `BRPOP q1 q2 5`），返回 `[key, value]` 是为了告诉客户端数据来自哪个队列；单 key 时也保持这个二元数组格式。
4. **多个客户端同时 `BLPOP` 同一个队列，来一条消息会广播给所有客户端吗？** 不会。阻塞弹出是**竞争消费**，一条消息只唤醒并交给一个阻塞客户端（按等待先后 FIFO），其余客户端继续阻塞。需要广播要用 Pub/Sub 或 Streams 消费组。
5. **`LMOVE` 源为空或目标类型冲突时数据会丢吗？** 不会。源不存在/为空返回 `nil` 不做任何写入（`BLMOVE` 超时也返回 `nil`）；源非空但目标 key 是非 List 类型时返回 `WRONGTYPE` 错误，因移动在服务端原子执行，源元素不会被弹出丢失。
