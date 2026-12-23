---
title: "Redis 事务与关系型数据库事务的主要区别是什么？"
order: 43
difficulty: "中等"
frequency: "高频"
summary: "围绕原子性、隔离性、持久性、并发冲突与集群约束系统对比 Redis MULTI/EXEC/WATCH/Lua 与关系型事务差异。"
---

## 核心结论

Redis 支持 `MULTI/EXEC/DISCARD/WATCH`，但它**不是关系型数据库那种带 ACID 回滚的事务**。核心区别：**Redis 事务保证的是进入 `EXEC` 阶段后队列内命令按序连续执行、不被其他客户端普通命令穿插；它没有 undo log，运行期某条命令失败不会回滚已执行命令，也不提供 MVCC 快照隔离或数据库锁隔离级别**。Redis 并发一致性依赖单线程串行执行加 `WATCH` 乐观锁（CAS）；持久性取决于 AOF/RDB 策略而非单次 commit 刷日志；Cluster 下多键事务要求所有 key 在同一哈希槽。多步写入要求“同成同败”时，裸 `MULTI/EXEC` 通常不够，需用 Lua 前置校验或补偿/数据库兜底。

## 底层原理 / 机制

### 1. 原子性：执行不中断 vs 失败回滚

InnoDB 通过 **undo log（回滚日志）** 保证严格 All-or-Nothing 原子性：SQL 失败、`ROLLBACK` 或死锁回滚都能沿 undo 链把本事务已改数据恢复原貌。Redis `MULTI/EXEC` 分两种阶段：

- **入队阶段错误（命令名不存在、参数个数不对等语法错误）**：入队时即被识别，连接标记 `CLIENT_DIRTY_EXEC`，执行 `EXEC` 直接返回 `EXECABORT` 并**拒绝执行整个队列**，一条命令都不跑。这只是执行前整体放弃，不是运行回滚。
- **执行阶段错误（运行期类型错误如 `WRONGTYPE`、对非整数 `INCR`）**：入队语法合法，执行到该条才报错，Redis **跳过这条继续执行后续命令，前面已成功的写永久生效**。`EXEC` 返回数组里成功项和错误对象混杂，调用方若不逐项检查错误就会把部分失败当成功。

Lua 脚本（`EVAL/EVALSHA`）与 Redis 7 函数（`FCALL`）同样不被穿插，也**无错误自动回滚**。优势是可分支判断，**先读数据做全部前置校验，通过后再统一写**，把业务错误挡在写副作用之前。

### 2. 隔离性：MVCC/锁 vs 串行执行 + WATCH

- **执行与并发模型**：InnoDB 多事务在时间线上重叠执行，靠行锁/间隙锁（next-key lock）或 MVCC（ReadView + undo 版本链）实现读未提交、读已提交、可重复读、串行化四种隔离级别，并可能出现锁等待与死锁（由死锁检测回滚代价小者）。Redis 核心命令在**单一主线程串行执行**，`EXEC` 相当于一条大命令被一口气跑完，外部普通命令插不进来；事务内部不会互相持锁死锁（但在 `MULTI` 中放 `BLPOP` 等阻塞命令不会真正等待，而是按非阻塞立即返回）。
- **MULTI 到 EXEC 的窗口**：`MULTI` 后命令只是入队（返回 `QUEUED`），到 `EXEC` 之前其他客户端可以自由修改这些 key。默认不做冲突检查，极易出现“读-改-写丢失更新”。
- **WATCH 乐观锁（CAS）**：`WATCH key` 后任何其他写操作（`SET`、`DEL`、覆盖、过期删除等）改动该 key 会把本连接的 CAS 脏标志 `CLIENT_DIRTY_CAS` 置位。`EXEC` 前检查发现脏标志则**整批放弃执行并返回空回复（nil）**，自动清除所有 WATCH。客户端需重新 WATCH → 重读最新值 → MULTI/EXEC 重试。它不像数据库 `FOR UPDATE` 那样阻塞其他写者，而是“别人改我就放弃重来”，热点键竞争激烈时重试率高。

### 3. 持久性、恢复与主从切换

InnoDB `COMMIT` 在 redo log 刷盘成功后才返回（双 1 配置下），保证已提交事务持久。Redis `EXEC` 返回 OK 只代表写进了主库内存：

- **AOF 策略决定丢失窗口**：默认 `appendfsync everysec` 断电/OS 崩溃时最多丢约 1 秒写入（仅 Redis 进程崩而 OS 存活时 page cache 尚在，通常不丢）；`always` 每写刷盘吞吐大降。
- **AOF 事务边界完整**：AOF 以 `MULTI ... EXEC` 包裹事务，断电尾部残缺时重启截断到最后一个完整 `EXEC`（默认 `aof-load-truncated yes`），避免只重放半个事务。
- **异步复制丢写**：主库 `EXEC` 成功返回后尚未同步到从库就宕机，Sentinel 把从库升主后这部分写会丢失（`min-replicas-to-write` 或 `WAIT` 可缩小窗口，但不是数据库式强同步提交）。

### 4. 一致性约束与集群边界

关系型数据库有主键、唯一索引、外键、CHECK 由引擎强制；Redis 无 Schema 和外键约束，脏数据无底层回滚保护，一致性全靠业务或 Lua 维护。Cluster 下 `MULTI` 和 Lua 涉及的所有 key 必须在**同一哈希槽**（可用 `{tag}` 绑定），跨槽报 `CROSSSLOT`。原生不支持跨分片多键事务（无 XA/2PC），跨节点只能按实体聚合分片或应用层 Saga/TCC 补偿。

## 关键对比或命令示例

| 维度 | 关系型事务（InnoDB） | Redis 事务（MULTI/EXEC/WATCH） |
| --- | --- | --- |
| 原子性实现 | undo log 整体/SAVEPOINT 部分回滚 | 无回滚；入队错整批弃，运行错跳过继续 |
| 隔离性实现 | MVCC + 行/间隙锁，四种隔离级别 | 单线程串行跑完 EXEC；跨请求靠 WATCH CAS |
| 冲突处理 | 悲观锁等待，死锁回滚一方 | WATCH 冲突返回 nil 客户端重试，无锁死 |
| 持久性 | commit 刷 redo log，已提交不易丢 | 看 AOF 刷盘策略（everysec 可丢约 1s）与异步复制 |
| 一致性约束 | 外键、唯一键等引擎强制 | 无内置约束，靠业务/Lua 保证 |
| 跨分片事务 | XA/2PC（有阻塞与性能成本） | 必须同哈希槽，无原生跨节点事务 |

```bash
# WATCH 乐观锁：监视后读余额，再开启事务扣减（命令行演示，生产应用代码里用单连接顺序执行）
redis-cli WATCH balance:u1
redis-cli GET balance:u1
redis-cli MULTI
redis-cli DECRBY balance:u1 30
redis-cli INCRBY balance:u2 30
redis-cli EXEC
# 若 WATCH 后 balance:u1 被他人改过，EXEC 返回 (nil)，队列所有命令都未执行
```

```lua
-- 更稳妥的做法：Lua 先校验后写，避免运行期失败留下半提交脏数据
-- KEYS[1]=stock:sku1, ARGV[1]=扣减数量
local stock = tonumber(redis.call('GET', KEYS[1]) or '-1')
local n = tonumber(ARGV[1])
if stock < n then
    return {err = 'insufficient stock or missing key'} -- 尚未写入任何数据
end
redis.call('DECRBY', KEYS[1], n)
redis.call('INCR', 'sold:sku1')
return 'OK'
```

## 面试高频追问与避坑点

1. **Redis 官方说事务有原子性，为什么又说不能回滚？** 语义歧义：Redis 的原子性强调**执行过程不可分割**（要么整批连续执行不被插入，要么 EXECABORT/WATCH 冲突整批不执行）；数据库 ACID 原子性强调**要么全生效要么撤销所有副作用**。运行期 `WRONGTYPE` 出现部分成功部分失败时，就不满足数据库原子性定义。
2. **秒杀单 key 扣库存用 `WATCH + MULTI` 为什么性能差？** 库存 key 是热点，几百个客户端同时 WATCH 并改同一 key，第一个 `EXEC` 提交后其余全部 CAS 失效返回 nil 进入重试，高冲突导致大量重试 RTT 浪费甚至长时间饥饿。单 key 条件扣减直接用 **Lua 原子判断扣减**或单命令 `DECRBY` 处理结果，无需 WATCH。
3. **既然 EXEC 和 Lua 执行隔离性一样，为什么还说 Lua 通常更好用？** `MULTI` 队列参数在入队时必须已确定，无法先根据队列内前一条命令的返回值决定后一条怎么写（除非提前 `GET` 加 WATCH）。Lua 能在服务端当场 `GET`、当场分支计算再写，省掉 WATCH 冲突与额外网络往返。
4. **在 `MULTI` 里执行 `BLPOP` 会发生什么？** 不会阻塞等待外部生产者。`EXEC` 连续执行时若列表为空立即返回 nil，否则立即弹出。因为主线程正执行整个事务批块，挂起等待还没被调度的外部命令会死锁。
5. **Lua 报错想实现“类似回滚”怎么办？** ① 脚本分两段：先全部校验再统一写，把预期内失败拦在写之前；② 用 `pcall(redis.call, ...)` 捕获执行错误，在脚本内手动执行反向补偿命令再返回错误（注意补偿本身也可能失败且进程崩溃无法执行）；③ 强资金一致性放在支持 ACID 的数据库账本中完成，Redis 只做缓存/前置拦截。
