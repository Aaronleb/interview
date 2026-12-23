---
title: "从 MySQL 获取数据，是从磁盘读取的吗？（buffer pool）"
order: 43
difficulty: "中等"
frequency: "高频"
summary: "揭秘 InnoDB Buffer Pool 的数据页缓存机制、改良 LRU 淘汰算法与脏页刷盘流程。"
---

## 核心结论

**不一定。InnoDB 存储引擎查询数据时，优先访问内存中的 Buffer Pool（缓冲池）**。InnoDB 是按 **页（Page）** 为单位管理数据的（默认页大小 16KB，`innodb_page_size` 决定），查询一行数据时，InnoDB 先把该行所在的**整个数据页**从磁盘读入 Buffer Pool（若已在内存中则直接读取内存页，这叫逻辑读/缓存命中），再从内存页中定位并返回记录。只有当**目标页不在 Buffer Pool 里**时，才会触发磁盘物理读（Physical Read）从磁盘加载页。写入数据（INSERT/UPDATE/DELETE）时同样先修改 Buffer Pool 中的页（修改后未落盘的页称为**脏页 Dirty Page**），先写 redo log 保证崩溃安全，至于脏页何时真正刷回磁盘数据文件，由后台刷脏线程异步完成。因此 **Buffer Pool 是 InnoDB 性能的核心，其容量大小和命中率直接决定数据库处理磁盘 I/O 瓶颈的能力**。

## 底层原理 / 机制

### 1. Buffer Pool 里存的是什么？

Buffer Pool 是 InnoDB 在启动时向操作系统申请的一大块连续虚拟内存区域（由 `innodb_buffer_pool_size` 配置），内部被切分成无数个与数据页等大的缓存页（Frame + Page 控制块），主要包含：

- **数据页与索引页**：聚簇索引 B+ 树的叶子页（存整行数据）和非叶子页（存主键路由值）、二级索引页。
- **自适应哈希索引（AHI, Adaptive Hash Index）**：InnoDB 根据热点索引页的查询模式自动为热点页建立的哈希索引，存于 Buffer Pool 中，加速等值查询（如 `WHERE id = ?` 在热点页上无需再走 B+ 树多层查找）。
- **Change Buffer（变更缓冲）**：缓存对不在内存中的非唯一二级索引页的插入/删除标记变更。
- **锁信息与数据字典缓存**：部分锁结构与元数据缓存也驻留于此内存池。

### 2. 页在 Buffer Pool 中的三种状态与核心链表

Buffer Pool 不是简单的一堆页面，而是由后台和查询线程共同维护的精密链表结构：

- **Free List（空闲链表）**：管理尚未装载数据的空闲缓存页。读入新数据页时从 Free List 拿一个页框；Free List 为空时，需要从 LRU List 淘汰旧页。
- **LRU List（最近最少使用链表）**：存放正在使用的缓存页，并按“热度”排序。热页靠近头部，冷页靠近尾部，满了从尾部淘汰。
- **Flush List（刷脏链表）**：存放所有**脏页**（在内存中被修改但磁盘上还是旧版本的页）。关键细节：**Flush List 是按脏页最早修改时的 LSN（日志序列号，`oldest_modification`）升序排列的**。Checkpoint（检查点）机制只需从 Flush List 头部找到最老的 LSN，就能把 redo log 之前可以安全覆盖的日志空间推进（redo log 循环写空间回收必须确保对应脏页已刷盘）。一个页既可能同时挂在 LRU List 又挂在 Flush List 中（在内存热但又是脏页）。

### 3. 改良版 LRU：防止 Buffer Pool 污染

如果直接用朴素 LRU（每次读入新页放链表头、访问到的页移到链表头），一个偶尔执行的**全表扫描（大表 1 亿行）**就会把全库热点缓存页全部挤到尾部淘汰掉，这就是 **Buffer Pool 污染**。InnoDB 的改良策略：

1. **分代 LRU（Young / Old 两个区域）**：LRU 链表被划分为两部分——前部是 **New Sublist（Young 区，热端）**，后部是 **Old Sublist（老年代区，冷端）**。Old 区占总容量的比例由 `innodb_old_blocks_pct` 控制（默认 37，即约 3/8）。
2. **预热停留时间（`innodb_old_blocks_time`）**：新读入磁盘的数据页**初次只插入到 Young 区和 Old 区的交界处（midpoint，中点插入策略）**，放在 Old 区的头部。页面被再次访问时，只有距离它第一次被加载进 Buffer Pool 超过 `innodb_old_blocks_time`（默认 1000 毫秒，1 秒）的时间，才会被提升到 Young 区头部。
3. **效果**：一次 500ms 内跑完的全表扫描，页都在 Old 区里被反复扫描（或者扫完就丢），只有 1 秒后还被访问的页才晋升为真正的 Young 热页；全表扫描结束后 Old 区很快被后续新页替换，而 Young 区的核心业务热数据毫发无损。

### 4. 预读（Read-Ahead）机制

InnoDB 还能预测即将读取的页，提前异步把相邻页加载进 Buffer Pool：
- **线性预读**：如果顺序访问了某个区的多个页（由 `innodb_read_ahead_threshold` 控制，默认 56，表示一个 extent 56 个页中顺序访问达到该阈值时，预读下一个 extent），适合顺序扫描。
- **随机预读**：通过 `innodb_random_read_ahead` 控制（默认 OFF，因效果不稳定容易带来无效预读），当非连续访问某 extent 大量页时预读剩余页。

### 5. 脏页刷盘与 Checkpoint

脏页不能无限留在内存里（redo log 容量有限，且断电时未刷盘数据需靠 redo 恢复）。触发刷脏的场景：
- **Free List 不足**：用户线程要读新页发现没有空闲页，触发 LRU 尾部淘汰——如果尾部淘汰的恰好是脏页，必须**先刷脏页落盘才能腾出页框**，这会导致用户查询线程同步等待磁盘 I/O（严重的性能尖刺）。所以后台 `page_cleaner` 线程会提前异步刷脏维持空闲页水位（`innodb_max_dirty_pages_pct` 等参数控制脏页比例目标，InnoDB 会根据 redo log 容量自适应计算刷脏速率 `innodb_adaptive_flushing`）。
- **Checkpoint 推进**：为了保证 redo log 循环空间不被脏页卡死而主动刷一批脏页。
- **数据库正常关闭（shutdown）**：触发完整刷脏（`innodb_fast_shutdown=0` 时做 full purge 和 merge insert buffer 及刷脏）。

## 关键对比或 SQL 示例

| 指标 / 概念 | 含义 | 高或低的意义 |
| --- | --- | --- |
| 逻辑读（Logical Read） | 从 Buffer Pool 内存页读取数据 | 越大越好占比，速度快（微秒级） |
| 物理读（Physical Read） | 页不在内存，从磁盘加载到 Buffer Pool | 占比高说明内存不足或冷数据访问多，响应慢 |
| `Innodb_buffer_pool_read_requests` | 逻辑读总次数（状态变量） | 用于计算 Buffer Pool 命中率 |
| `Innodb_buffer_pool_reads` | 物理读次数（状态变量） | 与上一项比值反映磁盘 I/O 依赖程度 |
| 脏页（Dirty Page） | 内存已改、磁盘未刷的页 | 占比过高易引发同步刷脏抖动和崩溃恢复慢 |

```sql
-- 查看 Buffer Pool 核心配置（如 16GB）
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW VARIABLES LIKE 'innodb_buffer_pool_instances';
SHOW VARIABLES LIKE 'innodb_old_blocks_pct';
SHOW VARIABLES LIKE 'innodb_old_blocks_time';

-- 查看 Buffer Pool 命中率统计（自实例启动或上次 FLUSH STATUS 以来累计）
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool%';

-- 计算实时命中率（注意 FLUSH STATUS 会清零部分状态变量，生产别乱执行）
SHOW GLOBAL STATUS LIKE 'Uptime';
-- 命中率公式（通常要求 > 99% 对于 OLTP 热业务）：
-- 命中率 = (1 - Innodb_buffer_pool_reads / Innodb_buffer_pool_read_requests) * 100%

-- 动态调整 Buffer Pool 大小（在线调整，无需重启；单位字节）
SET GLOBAL innodb_buffer_pool_size = 17179869184;  -- 16GB
-- 观察动态调整进度（chunk 为单位分阶段调整）
SELECT * FROM information_schema.INNODB_BUFFER_POOL_STATS\G

-- 查看 InnoDB 内部 buffer pool 页面状态概览（innodb 引擎状态输出包含 LRU/Flush/Free 页数）
SHOW ENGINE INNODB STATUS\G
```

## 面试高频追问与避坑点

1. **既然数据在内存里读，那更新数据后立刻断电，数据会不会丢？** 只要 InnoDB 的 redo log 刷盘策略正确（`innodb_flush_log_at_trx_commit = 1` 且 `sync_binlog = 1`），就不会丢！更新流程是“改 Buffer Pool 内存页 → 写 redo log（WAL 预写日志机制，先写日志再落数据）→ 事务提交时 redo log fsync 到磁盘”。即使脏页还没刷到 .ibd 文件断电了，重启时 InnoDB 会回放 redo log，把那些已提交但还没落盘的脏页修改重新应用到数据页上恢复出来。
2. **Buffer Pool 是不是越大越好？** 理论上把热数据全部装进内存最好（推荐独占物理机上分配物理内存的 50%~70%，因为还要给 OS 页缓存、连接线程栈、排序缓冲、join buffer、Linux 本身留内存）。给得过大导致系统 OOM 触发 Linux OOM Killer 杀掉 `mysqld` 进程就是严重生产事故了；此外 Buffer Pool 过大时如果有大量脏页崩溃恢复，重启恢复时间和关闭时间也会拉长。
3. **`innodb_buffer_pool_instances` 有什么用？** 把一个大 Buffer Pool 拆成多个独立实例（每个实例有自己的链表和互斥锁 mutex），减少高并发下多核 CPU 同时争抢同一个 LRU List 锁造成的内部线程争用（hotspot contention）。MySQL 5.7/8.0 中当 `innodb_buffer_pool_size >= 1GB` 时默认 8 个实例，小内存默认 1 个。一般建议每个 instance 至少 1GB 以上。
4. **为什么 InnoDB 不直接从操作系统 page cache 读，还要自己做 Buffer Pool？** InnoDB 需要精确掌控数据页的**生命周期、脏页刷盘顺序（WAL 与 LSN 协调）、页锁与 latch 并发控制、预读策略**。操作系统 page cache 对 InnoDB 是透明的块设备缓存，InnoDB 无法知道哪页是脏页、该按什么 LSN 顺序刷盘。所以 InnoDB 数据文件和日志文件通常以 `O_DIRECT` 方式直接写磁盘（`innodb_flush_method = O_DIRECT`），绕过 OS page cache 避免双重缓存浪费内存。
5. **Buffer Pool 命中率很高但磁盘 I/O 依然很繁忙，正常吗？** 正常！命中率只统计了**读**，没统计后台**脏页刷盘写入**、redo log 刷盘、doublewrite 写入以及 binlog 写入带来的磁盘写 I/O。如果脏页比例设置很高且写入量大，即使读 100% 命中内存，磁盘写入依然可能跑满。