---
title: "Redis 中的内存碎片化是什么？如何进行优化？"
order: 46
difficulty: "中等"
frequency: "中频"
summary: "区分分配器碎片、COW 与 Swap 导致的 RSS 膨胀，掌握 mem_fragmentation_ratio 诊断与主动内存整理方法。"
---

## 核心结论

Redis 内存碎片化是指进程常驻物理内存（RSS）明显大于数据集实际有效分配，或分配器中存在大量因空洞而无法回收的小块内存。常用观测指标是 `mem_fragmentation_ratio = used_memory_rss / used_memory`：在数据量较大的稳态运行中持续明显大于 1（如长期 1.5+ 且绝对碎片字节数大）提示碎片偏高；比值**小于 1** 往往不是碎片低，而是内存被 Swap 换出，反而更危险。优化前必须先区分 jemalloc 分配器碎片、fork 持久化的写时复制（COW）与 Swap/THP 问题，再分别采用主动内存整理、数据编码优化、关闭 THP/Swap 或滚动重启，不能一见比值高就重启实例。

## 底层原理 / 机制

### 1. `used_memory` 与 `used_memory_rss` 的口径差异

- `used_memory`：Redis 分配器统计的逻辑已分配内存，覆盖键值对象和大部分内部结构，但不完整反映 fork 后父进程写页产生的额外物理页。
- `used_memory_rss`：操作系统报告的进程常驻物理页总和，包含 jemalloc 尚未归还的空闲页、分配器元数据、线程栈等，也可能受 fork 后共享页口径影响。
- `mem_fragmentation_ratio` 是两者比值，`mem_fragmentation_bytes` 是差值。刚启动的空实例或刚加载小数据集时，程序本体和预分配 arena 会让比值天然偏高，单看比值意义不大，要结合 `used_memory` 基数与差值。

Linux 上官方构建通常使用 **jemalloc**（`INFO memory` 中 `allocator` 字段可见 `jemalloc-...`）。jemalloc 按 size class 管理 slab/extent：只有同规格的空闲块容易互相复用。大小不同的 key/value 反复增删后，一个 extent 里只剩少量零散存活对象，其余空间虽然空着，也被这些存活对象“钉住”无法归还 OS，形成典型的外部碎片。逻辑删除（过期、`DEL`、淘汰）让 `used_memory` 下降，但 jemalloc 会把回收页先标为 dirty 留作复用，RSS 不会同步立刻回落。

### 2. 三种容易混淆的非碎片现象

1. **fork COW 抬升 RSS**：`BGSAVE`/AOF rewrite 期间父进程写页触发复制，COW 私页使 RSS 短期飙升，子进程退出后回落；根因是快照期写流量，应错峰持久化而非整理碎片。
2. **Swap 导致 ratio < 1**：冷页被换出磁盘，访问时主线程触发缺页中断卡顿。应关闭 Swap，并设置 `vm.overcommit_memory=1` 保障 fork。
3. **THP 放大**：透明大页为 `always` 时以 2MB 页触发 COW 和回收抖动，官方建议设为 `madvise` 或 `never`。

### 3. Active Defrag（主动碎片整理）原理与参数

Redis 4.0 起在 jemalloc 构建下支持主动碎片整理，核心不是把整个堆一把重排，而是分小片搬移对象：

- 后台扫描碎片率较高的内存区（如 slab/extent），把存活的 SDS、RedisObject 或聚合内部元素复制到紧凑位置并修正引用。
- 任务在事件循环间隙增量执行；复制时新旧内存短暂共存，消耗额外 CPU 和少量瞬时内存。
- 聚合对象内部扫描受 `active-defrag-max-scan-fields` 限制，避免百万字段大 Key 在一轮内被全量扫描而阻塞。

主要参数（Redis 6/7）：

- `activedefrag`：是否启用，支持动态 `CONFIG SET`（前提分配器支持）。
- `active-defrag-ignore-bytes`：碎片字节数低于该阈值不启动（默认约 100MB）。
- `active-defrag-threshold-lower` / `active-defrag-threshold-upper`：开始整理和按最大强度整理的碎片率阈值（默认 10 和 100）。
- `active-defrag-cycle-min` / `active-defrag-cycle-max`：整理占用 CPU 周期的最小/最大百分比（默认 1 和 25）。碎片越接近 upper，分配的时间片越接近 max。
- `active-defrag-max-scan-fields`：单轮处理集合元素的最大扫描数（默认 1000）。

若实例编译链接的是 glibc `libc malloc`，Redis 不支持这套 jemalloc 主动整理。主动整理也无法把 ratio 精确变成 1.000：保留少量空闲页供分配器快速复用是正常行为，且 jemalloc 页归还本身有惰性。

### 4. 工程优化优先级

生产上先监控 `used_memory`、碎片字节数、`latest_fork_usec`、Swap 和 P99 延迟确认归因；低峰开启 `activedefrag` 并限制 `active-defrag-cycle-max`（如先从 5%–10% 试起）。业务侧可用紧凑 Hash 聚合小对象、避免大小悬殊对象混杂并拆 Big Key；若分配器不支持整理或碎片长期不收敛，采用**副本先重启重建再切换**释放整段堆，避免直接重启主库。

## 关键对比或命令示例

| 现象 | 更可能的根因 | 优先动作 | 主动整理是否对症 |
| --- | --- | --- | --- |
| 稳态 ratio 长期 >1.5 且碎片字节数大 | jemalloc 外部碎片、size class 空洞 | 低峰开 `activedefrag`，限制周期 CPU | 是 |
| `BGSAVE` 期间 RSS 尖峰、结束回落 | fork COW 页复制 | 错峰快照、削峰、优化慢盘 | 否 |
| ratio 明显 <1，宿主机 Swap 增长 | 内存页被换出 | 消除 Swap、排查宿主内存压力 | 否 |
| 使用 libc malloc | 非 jemalloc 构建 | 换官方/标准 jemalloc 构建或滚动重建 | 不支持 |
| 大 Hash/Set 很多且整理效果慢 | 扫描受 `max-scan-fields` 保护节流 | 拆分超大 Key，调低单轮扫描量保延迟 | 部分受限 |

```bash
# 查看内存口径、分配器、碎片和主动整理统计
redis-cli INFO memory | egrep 'used_memory:|used_memory_rss:|mem_fragmentation|allocator|active_defrag'
redis-cli CONFIG GET active-defrag-*

# 开启主动整理并限制最大 CPU 周期占比
redis-cli CONFIG SET activedefrag yes
redis-cli CONFIG SET active-defrag-cycle-max 10
redis-cli CONFIG SET active-defrag-max-scan-fields 500

# MEMORY PURGE：让 jemalloc 尝试回收 dirty 页，但不搬移对象合并空洞
redis-cli MEMORY PURGE

# 检查 fork、THP 与 overcommit（系统侧）
cat /sys/kernel/mm/transparent_hugepage/enabled
sysctl vm.overcommit_memory
```

## 面试高频追问与避坑点

1. **`mem_fragmentation_ratio` 小于 1 是好事吗？** 通常不是。在 Redis 分配器口径下 RSS 小于 `used_memory` 往往意味着部分内存页已被 Swap 换出，一旦访问到就是毫秒级甚至更高的磁盘缺页延迟。要立刻检查宿主机 Swap 使用与内存压力。
2. **`MEMORY PURGE` 和 `activedefrag` 有什么区别？** `MEMORY PURGE` 只请求 jemalloc 尽快清理并归还已空闲的 dirty 页，不移动存活对象；`activedefrag` 会复制搬移存活对象来合并被零散对象占住的 extent。前者释放“已经空但未还”的页，后者解决“死活不空”的洞。
3. **为什么 `BGSAVE` 时碎片率突然升高，不用开主动整理？** 因为 fork 后 COW 私页增加的是 RSS 中的额外快照期页副本，子进程退出后就会释放；此时搬移对象还会产生更多写入和 COW，雪上加霜。应降低快照期写放大并检查磁盘吞吐。
4. **重启 Redis 是治理碎片的银弹吗？** 重启加载 RDB/AOF 确实能按紧凑顺序重建堆，但对主库直接重启有可用性和缓存击穿风险。更稳妥是先在从库重启重建、确认同步追平后再主从切换；同时若业务分配模式不变，碎片还会慢慢积累。
5. **主动碎片整理会导致数据不一致或丢数据吗？** 正常实现下不会：它在 Redis 主线程可控的事件循环调度点执行对象替换，搬移的是进程内对象存储地址并同步更新引用，不涉及改变键值语义；真正的代价是 CPU 占用、短暂额外内存和潜在的尾延迟波动，所以要控制 cycle 预算。
