---
title: "Redis 的虚拟内存（VM）机制是什么？"
order: 47
difficulty: "困难"
frequency: "低频"
summary: "梳理 Redis 2.x 历史 VM 磁盘换页机制及其废弃原因，区分操作系统虚拟内存、Swap 与现代磁盘扩展方案。"
---

## 核心结论

面试中“Redis 的虚拟内存（VM）机制”特指 **Redis 2.0 引入、2.2 标记废弃、2.4 正式移除**的应用层磁盘换页机制：把冷 value 序列化换出到 Redis 自己维护的 swap 文件，所有 key 和对象元数据留在内存，访问冷 value 时再异步换入。它**不存在于 Redis 6/7**，在 6/7 执行 `CONFIG GET vm-enabled` 返回空。现代 Redis 内存治理依靠 `maxmemory` 与淘汰策略、Cluster 分片或外部冷热存储架构，绝不能把历史 `vm-*` 参数写进新配置。答题还必须区分 Linux 操作系统虚拟内存/Swap、Redis RDB/AOF 持久化和商业版 Redis on Flash，避免概念混为一谈。

## 底层原理 / 机制

### 1. 设计目标与历史配置

早期内存昂贵，Redis 希望按 value 冷热做比 OS 4KB 页更精准的换出，以支持超过物理内存的数据集。该功能默认关闭，历史参数如下（**Redis 2.4+ 已删除，仅供原理参考**）：

- `vm-enabled`：是否启用 VM。
- `vm-swap-file`：交换文件路径（如 `/tmp/redis.swap`）。
- `vm-max-memory`：内存数据量控制阈值，达到后倾向把 value 换出。
- `vm-page-size`：交换页大小（例如 32 字节，而不是 OS 页大小）。
- `vm-pages`：交换文件页数，交换空间上限约为 `vm-page-size × vm-pages`。
- `vm-max-threads`：处理换入/换出磁盘 I/O 的工作线程数。

### 2. key 常驻内存、value 按交换页换出

VM 最核心的布局决策是：**所有 key 的字典项、key 名称、过期信息等元数据始终留在内存，只把 value 内容换出到磁盘**。这样判断 key 是否存在、查 TTL、按键空间操作都无需磁盘寻址；代价是海量小 key 场景中 key 和元数据本身仍吃掉大量内存，VM 省下的只是 value 部分。

交换文件被划分成固定大小的小页，并用位图等结构管理占用状态：

- **换出（swap out）**：内存压力触发换出时，Redis 选择候选对象的 value 序列化后写入一个或多个交换页，在内存对象中记录磁盘页号/位置与长度，标记对象已换出，再释放 value 的内存。
- **页内组织**：小对象可能只占一页的一部分，大对象占连续多页。小页粒度灵活但带来页内碎片、跨页拼接、位图分配回收和 swap 文件空洞增长问题。
- **换入（swap in）**：请求命中已换出的 value 时，主线程若直接同步读盘会冻结所有客户端。VM 把读盘任务交给 `vm-max-threads` 控制的工作线程池，主线程将请求挂起后继续处理其他不依赖该 value 的请求；I/O 完成后反序列化 value 回内存，再恢复执行被挂起的命令。

“主线程不直接 read 磁盘”不代表请求没有磁盘延迟：客户端仍然要等线程调度、磁盘 I/O 和反序列化完成。如果内存不足导致热 value 频繁换出又立即访问，就会形成 **thrashing（抖动/颠簸）**，大量请求排队等盘，吞吐急剧坍塌。

### 3. 与修改、持久化、淘汰的冲突

- **写前必须换入**：对已换出的 List 执行 `LPUSH` 需先读回整个 value 再修改，可能再次写盘，写放大明显。
- **不是持久化**：swap 页位置动态变化且有空洞，重启仍需靠 RDB/AOF 恢复，不能直接挂载旧 swap 文件启动。
- **策略冲突**：`maxmemory` 要删除 key 腾内存，VM 要保留 key 只挪 value；叠加过期、复制和持久化后状态组合急剧膨胀。

### 4. 为什么在 Redis 2.4 被彻底移除

antirez 和社区在 2.4 直接删掉 VM，原因是收益远抵不上复杂度：**随机磁盘 I/O 破坏微秒级延迟模型**，冷热点稍混就抖动；key、dictEntry 和对象头常驻内存，海量小 key 省不下多少 RAM；自研页分配、位图碎片整理、I/O 线程队列及与过期/复制/持久化的交互维护成本极高。更简单的替代方案是 `maxmemory` 淘汰保证内存有界、水平分片扩容量，冷数据交给外部存储。

商业产品 Redis Enterprise 后来的 **Redis on Flash / Redis Flex** 基于现代 SSD 存储引擎做冷热分层，并不是这套历史页交换 VM 的回归；开源 Redis 6/7 也没有它。

### 5. 现代语境下的概念辨析

- **OS Swap**：内核把进程 4KB 页换到 swap 分区，主线程访问换出页时触发缺页中断直接阻塞事件循环。生产应关闭 Swap，监控碎片率小于 1 和 `vmstat` 的 `si/so`。
- **`vm.overcommit_memory=1`**：Linux 内核内存过度承诺参数，避免 fork 做 RDB/AOF 时被保守策略拒绝地址空间分配；名字中的 `vm` 属于内核虚拟内存子系统，与 Redis 历史 VM 无关。
- **RDB/AOF**：用于重启恢复的快照/命令日志，不是按需读取单个 key 的在线换页文件。

## 关键对比或命令示例

| 机制 | 版本/层级 | 换出或存放内容 | 冷访问行为 | 是否现代 Redis 在线扩容手段 |
| --- | --- | --- | --- | --- |
| 历史 Redis VM | Redis 2.0–2.3，2.4 移除 | value 写入自有 swap 页，key 留内存 | 线程池读盘，请求挂起等待换入 | 否，已删除 |
| OS Swap | Linux 内核 | 进程物理页（含内部碎片） | 主线程缺页中断，直接卡事件循环 | 否，生产应规避 |
| RDB / AOF | Redis 全版本 | 快照 / 命令日志 | 重启时加载，不参与在线换页 | 属于持久化，非容量扩展 |
| `maxmemory` + 淘汰 | Redis 6/7 | 超限时删除整个 key | 未命中回源数据库并回填缓存 | 是（缓存场景） |
| Redis Cluster 分片 | Redis 3.0+ | 槽位数据分布到多主节点 | 内存内命中 | 是（分布式容量扩展） |

```bash
# Redis 6/7 验证历史 VM 配置已不存在（返回空列表）
redis-cli CONFIG GET vm-enabled
redis-cli CONFIG GET vm-swap-file

# 现代缓存容量治理：4GB 上限 + 全键 LRU 淘汰
redis-cli CONFIG SET maxmemory 4gb
redis-cli CONFIG SET maxmemory-policy allkeys-lru
redis-cli CONFIG GET maxmemory-policy

# Linux 参数（属于 OS sysctl，不是 redis.conf 的 VM 功能）
sysctl vm.overcommit_memory
sysctl vm.swappiness
```

## 面试高频追问与避坑点

1. **Redis VM 为什么只换出 value、不换出 key？** 保留全部 key 能让键存在性判断和 TTL 检查不访问磁盘，降低索引查找成本；但 key 字符串、dictEntry 和对象元数据仍占 RAM，所以海量小 key 场景收益有限。
2. **把历史 VM swap 文件留着，重启时能从里面恢复数据吗？** 不能。它是动态页分配的外存暂存区，存在跨页、空洞和运行状态依赖，不是一致性快照或命令日志；持久化必须依靠 RDB/AOF。
3. **OS Swap 是不是就是现代版的 Redis VM？** 不是。OS 不知道 Redis 对象边界和键级冷热，按 4KB 页换出，主线程访问时直接缺页阻塞；历史 VM 至少按对象换出并用工作线程读盘、主线程挂起单个请求。但两者在生产上都该避免依赖。
4. **Redis 6 的多线程和后台 BIO 线程能实现磁盘换页吗？** 不能。6.0 多线程只并行 socket 读写解析，命令执行仍在主线程；BIO 后台线程负责异步释放内存（`UNLINK`）、AOF fsync/文件关闭等任务，没有 value 外存页管理功能。
5. **业务数据确实达到几十 GB 且大部分是冷数据，现代方案怎么选？** 如果允许丢弃冷数据，用 `maxmemory` 配合 LRU/LFU 类策略并优化缓存命中率；如果数据不可丢，用 Redis Cluster 分片扩容并把冷数据下沉到 SSD 存储（如 MySQL/RocksDB 类 KV），通过 Cache-Aside 只把热数据放 Redis，而不是寻找已删除的 VM。
