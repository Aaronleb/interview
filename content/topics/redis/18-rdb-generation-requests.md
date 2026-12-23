---
title: "Redis 在生成 RDB 文件时如何处理请求？"
order: 18
difficulty: "中等"
frequency: "中频"
summary: "解析 BGSAVE fork 子进程期间主进程处理读写请求的 COW 机制、内存放大、SAVE 差异及并发持久化互斥。"
---

## 核心结论

Redis 生成 RDB 文件时如何处理在线请求，取决于触发方式：

- **`BGSAVE`（含主从全量同步触发的后台 RDB）**：`fork()` 出**子进程**负责写快照，**主进程继续处理客户端读写请求**。父子进程共享 fork 时刻的内存页表，借助**写时复制（Copy-On-Write，COW）**保证子进程看到的是 fork 瞬间的一致性快照。因此 `BGSAVE` 不阻塞常规读写，但并非零影响：fork 有短暂停顿，写请求触发 COW 会造成内存占用上涨与尾延迟抖动。
- **`SAVE`**：在主进程内**同步**生成快照，期间**阻塞所有客户端读写请求**直到文件写完，生产环境一般禁止高峰期执行。

此外还有并发持久化任务互斥/延后，以及 `stop-writes-on-bgsave-error` 在 RDB 持续失败时拒绝写入的保护规则。回答时应覆盖“是否阻塞、一致性视图、内存开销、失败保护”四个层面。

## 底层原理 / 机制

### 1. BGSAVE 执行时间线

1. **前置检查**：若已有 RDB 子进程在跑（`rdb_child_pid != -1`），再次 `BGSAVE` 返回 `ERR Background save already in progress`；若 AOF 重写正在进行，`BGSAVE` 也会报冲突错误请稍后重试（避免两个重内存任务并发）。反向地，`BGREWRITEAOF` 遇到 RDB 子进程运行时通常会标记 `aof_rewrite_scheduled` 延后调度执行。
2. **fork 子进程**：主进程调用 `fork()`，内核复制页表并设置共享页写保护。页表复制耗时与实例虚拟内存映射规模成正比（`INFO stats` 的 `latest_fork_usec` 记录最近一次 fork 微秒耗时），这期间主线程短暂停顿。
3. **子进程生成快照**：子进程按 fork 时刻视图遍历各库，把键值对象编码压缩（`rdbcompression`）并附 CRC64 校验写入临时 RDB 文件，完成后 `fsync`/关闭并原子 `rename()` 替换正式 `dump.rdb`。
4. **主进程继续处理请求与 COW**：
   - **读请求**：只读操作不改 value 内存（少量对象头时钟、过期惰性删除除外），几乎不触发 value 页复制，正常快速响应。
   - **写请求**：主进程修改某内存页时触发写保护缺页异常，内核分配新物理页把该 4KB 页（未关 THP 时可能是 2MB）复制给主进程写，子进程仍读原页，这就是 COW。
5. **收尾**：子进程退出后，主进程回收子进程并检查退出状态：成功则更新 `lastsave`（`LASTSAVE` 可查）和 RDB 成功状态，清理临时资源；失败则记录 `rdb_last_bgsave_status:err`。

### 2. COW 对写性能与内存的实际影响

“BGSAVE 期间完全不影响写请求”是常见面试误区，真实影响有三点：

- **缺页异常开销**：每次写触发 COW 都要内核介入分配物理页、复制 4KB（或 2MB）数据并改页表，比纯内存操作慢得多。快照期间若大量分散内存页被修改，成千上万个缺页异常叠加会推高写请求的 p99/p999 延迟。
- **内存放大**：理论上若快照期间所有页都被写过一遍，物理内存最多接近翻倍；实际取决于快照持续时长与写入修改的页覆盖率。若宿主机内存余量不足，可能触发 OOM Killer 或 fork/内存分配失败。
- **CPU 与缓存争用**：子进程全量遍历内存做序列化，主进程同时处理高并发写，两者争抢 CPU 核、LLC 缓存和内存带宽，整体吞吐下降、读延迟也可能毛刺升高。

### 3. 主从全量同步场景的特殊处理

从节点全量同步触发主节点生成 RDB 时，除正常客户端读写外还有额外机制：

- **从库输出缓冲承接增量写**：主进程 fork 后执行的写命令除正常传播外，还会写入正在同步从节点的**输出缓冲区（replica output buffer）**。RDB 传完并从库加载后，主节点把缓冲区里的增量命令补发给从节点追赶。若同步太慢导致缓冲超限（`client-output-buffer-limit replica`），主库会断开该从节点导致同步重试。
- **无盘复制（`repl-diskless-sync yes`）**：子进程不写本地 RDB 文件，直接把 RDB 字节流通过 socket 发给从节点（`repl-diskless-sync-delay` 默认等待几秒让多个新从库共享同一次快照），省主库磁盘 I/O，但 fork 与 COW 内存放大机制完全一样。

### 4. 失败保护配置与系统参数

- **`stop-writes-on-bgsave-error yes`（默认）**：上次 BGSAVE 失败后（常见磁盘满、无写权限），Redis 拒绝新的写命令返回 `MISCONF` 错误，读正常。修复磁盘并成功执行一次 BGSAVE 后自动恢复写；紧急情况可临时设为 `no` 放开写入（但失去持久化告警保护）。
- **内核参数配合**：`vm.overcommit_memory=1` 避免内核因保守估算拒绝 fork；关闭 Transparent Huge Pages（THP）避免 2MB 大页让一次小修改复制 2MB 内存，放大 COW 开销和延迟。

## 关键对比或命令示例

| 触发方式 | 执行位置 | 快照期间读写处理 | COW 开销 | 适用场景 |
| --- | --- | --- | --- | --- |
| `SAVE` | 主进程同步 | 完全阻塞读写 | 无 | 离线维护、停机落盘 |
| `BGSAVE` | fork 子进程 | 正常读写（受 COW 影响） | 有，写密集时上涨 | 日常快照备份 |
| 全量同步（无盘模式） | fork 子进程写 socket | 正常读写 + 输出缓冲追赶 | COW 仍有，省磁盘 I/O | 主从同步 |

```bash
# 查看持久化进度、fork 耗时与内存指标
redis-cli INFO persistence
# 关注 rdb_bgsave_in_progress、rdb_current_bgsave_time_sec、
# rdb_last_bgsave_time_sec、rdb_last_bgsave_status

redis-cli INFO stats | grep latest_fork_usec
redis-cli INFO memory | grep -E "used_memory_human|used_memory_rss_human"

# 手动后台快照与保护参数
redis-cli BGSAVE
redis-cli LASTSAVE
redis-cli CONFIG GET stop-writes-on-bgsave-error
redis-cli CONFIG GET repl-diskless-sync
redis-cli CONFIG GET repl-diskless-sync-delay

# 宿主机内核检查（非 redis-cli）
cat /proc/sys/vm/overcommit_memory
cat /sys/kernel/mm/transparent_hugepage/enabled
```

## 面试高频追问与避坑点

1. **fork 后主进程新写入的数据会进本次 RDB 吗？** 不会。子进程读的是 fork 瞬间的独立页表视图，主进程后续修改落在 COW 复制出的新页上。RDB 是严格的时间点快照；fork 后的新写靠从库输出缓冲补发给从节点，或靠 AOF 补齐，不会混进这份 RDB。
2. **`BGSAVE` 跑着的时候执行 `SAVE` 会怎样？** `SAVE` 在主进程同步执行快照且**不会排队等 BGSAVE 子进程结束**——它会立刻阻塞主进程再写一份快照，与后台子进程争抢磁盘和内存带宽，完成后主进程才恢复响应。运维严禁混用。
3. **RDB 为什么要先写临时文件再 `rename`？** `rename` 在同一文件系统内是原子的。子进程先写临时文件，完整写完再替换正式 `dump.rdb`，中途断电或子进程崩溃时，旧的 `dump.rdb` 依然完好可用，只需清理残留临时文件。
4. **快照期间读请求为什么也会变慢？明明读不改数据？** fork 复制页表本身暂停主线程；子进程遍历压缩争抢 CPU 和内存带宽、挤占 CPU 缓存；另外读请求若命中已过期 key 触发惰性删除、或更新 LRU/LFU 元数据，也会写少量内存页触发 COW。这些因素叠加会让读延迟出现毛刺。
5. **磁盘写满导致 BGSAVE 失败，结果业务写请求全报 MISCONF 怎么应急？** 先用 `df -h` 和 `INFO persistence` 定位根因。若写可用性优先且已有 AOF 持久化兜底，可先临时 `CONFIG SET stop-writes-on-bgsave-error no` 恢复写流量，同时清理无关文件释放磁盘空间，再手动 `BGSAVE` 验证快照成功生成，最后按需要恢复保护开关。
