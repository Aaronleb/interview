---
title: "MySQL 的 Doublewrite Buffer 是什么？它有什么作用？"
order: 44
difficulty: "简单"
frequency: "中频"
summary: "解析页半写问题成因与 Doublewrite Buffer 两次写保障机制。"
---

## 核心结论

Doublewrite Buffer（双写缓冲区）是 InnoDB 用来**解决数据页“部分写失败 / 页断裂”（Partial Page Write，俗称半写或 torn page 问题）**的可靠性保护机制。InnoDB 的数据页大小默认是 **16KB**，而底层操作系统文件系统和磁盘扇区原子写入单位通常只有 **4KB**（或 512B 扇区的整数倍）。刷脏页时要把 16KB 写到磁盘，意味着拆成多个小块写入；如果写到一半服务器突然断电或宕机，磁盘上的这个页就会出现**前半截是新数据、后半截还是旧数据**的撕裂状态。此时即便有 redo log 也无法直接恢复，因为 redo log 是**基于一个完整、正确的旧页面版本之上做增量物理重放**的日志。Doublewrite 的做法是：**刷脏页时不直接写目标数据文件位置，而是先把这批脏页完整写到一块共享的双写磁盘区域并落盘（fsync），成功后再把这些页写到各自真正的表空间位置**。宕机恢复时若发现目标页损坏，先从双写区域找出完好的页副本覆盖回去，再重放 redo log。

## 底层原理 / 机制

### 1. 为什么 redo log 单独解决不了半写问题？

这是理解 Doublewrite 的核心。redo log 记录的是“在某个表空间的某个页号的偏移 X 处，把值从 A 改成 B”这类**物理页内修改记录**（Mini-transaction 级别物理逻辑日志）。它的设计前提是：被恢复的那个页本身是一个**合法、未撕裂的页**（页面头部 LSN、校验和 checksum、页内槽位结构都是自洽的）。

如果断电造成 16KB 页半写：
- 页面头部的 LSN 和末尾 checksum 可能对不上（checksum 校验失败），甚至页中间结构已经错乱。
- 即便 redo log 想重放，把基于旧结构的字节偏移修改套用到一半新一半旧的错乱字节流上，会得到一个更离谱的损坏页（或者重放直接报错失败）。
- **redo log 擅长恢复“已经完整落盘的页之上丢失的修改”，但无法把“物理上写坏了一半的页”修复成完整页**。

### 2. 完整写入流程：两次写磁盘

当一个或多个脏页需要从 Buffer Pool 刷回表空间（如 `orders.ibd`）时：

1. 刷脏线程从 Flush List 挑选一批相邻的脏页（InnoDB 喜欢按表空间/连续区 extent 聚合一批页一起刷，方便后续合并成一次大的顺序写）。
2. 把这些脏页**先复制写入到 Doublewrite Buffer 的磁盘存储区**（早期在共享表空间 `ibdata1` 中预留连续的双写区域；MySQL 8.0.20 起改为独立的专用双写文件，默认放在数据目录下 `#innodb_dblwr` 目录中的 `dblwr` 文件）。
3. 调用 `fsync()`，**强制确保这批页在双写区域完整落盘**。双写区域在磁盘上是连续空间，批量页一次性写 + 一次 fsync，是顺序 I/O，速度很快。
4. 再把这批脏页逐个写到它们各自在 `.ibd` 表空间文件中的真实位置，并再次触发 fsync 落盘。
5. 双写区域里的副本在下次循环写入时可被直接覆盖（双写区就是一个循环复用的中转站，平时不长期累积保留）。

**性能开销为什么可控？** 虽然逻辑上数据写了两次，但第一次写入双写区是**合并连续页的批量顺序写 + 一次 fsync**，而不是每个 16KB 页随机写一次 fsync 一次。相比随机写数据文件的多次 I/O，双写引入的额外 I/O 放大通常只有几个百分点（视负载模式约 5%~15%），换来的却是数据页物理损坏防护，因此生产环境**强烈建议保持开启（默认 `innodb_doublewrite = ON`）**。

### 3. 崩溃恢复时怎么用它？

MySQL 重启进入崩溃恢复（Crash Recovery）阶段时，顺序如下：

1. **先做 Doublewrite 恢复（早于或结合 redo 恢复阶段检查页完整性）**：扫描双写区中记录的页副本，检查目标数据文件中对应页的页头/页尾 LSN 一致性和 checksum。如果发现目标数据页损坏（checksum 不匹配或页头页尾标记不一致），就用**双写区里那份完好的 16KB 完整页副本**覆盖写回目标 `.ibd` 文件中的位置，把撕裂页修复成某个历史一致版本的完整页。
2. **再执行 redo log 前滚（Crash Recovery Redo Apply）**：对修复后的完整页（以及其他正常落盘的页）重放 redo log 中记录的增量修改，把页内容推进到宕机前的最新事务提交状态。
3. 如果双写区里的副本自己也不完整（例如第一次写双写区还没 fsync 成功就断电了），没关系——因为断电发生在双写完成之前，**真正的目标数据文件页根本还没开始被写，所以原目标页依然是完好的旧版本**！直接丢弃双写区里写了一半的副本即可，照样靠 redo log 从旧页重放到最新状态。这正是“先写副本、落盘后再写正本”的精妙之处：两个写步骤无论在哪一步断电，总能找到一个完整无损的页版本。

## 关键对比或 SQL 示例

| 对比维度 | 开启 Doublewrite（默认推荐） | 关闭 Doublewrite（`innodb_doublewrite=OFF`） |
| --- | --- | --- |
| 防半写/页撕裂能力 | 有，宕机可从双写副本恢复完整页 | 无，半写损坏页只能靠备份+binlog 重建恢复 |
| redo log 恢复前提 | 页结构完整，重放安全 | 遇到撕裂页可能恢复失败或数据静默损坏 |
| 磁盘写入开销 | 多一次连续批量写双写区（顺序 I/O 成本低） | 少一次双写写盘，略省 I/O |
| 生产适用性 | 金融、电商等所有对数据可靠性有要求的场景 | 仅限临时测试、或底层存储已提供 16KB 原子写保证的特殊文件系统（需谨慎验证） |
| 对应参数 | `innodb_doublewrite = ON`（1） | `innodb_doublewrite = OFF`（0） |

```sql
-- 查看双写功能是否开启
SHOW VARIABLES LIKE 'innodb_doublewrite';

-- 确保开启（动态参数，但强烈建议在 my.cnf 中也显式配置持久化）
SET GLOBAL innodb_doublewrite = ON;

-- 查看双写相关的性能统计（写盘页数、写盘次数等）
SHOW GLOBAL STATUS LIKE 'Innodb_dblwr%';
-- 输出字段说明：
-- Innodb_dblwr_pages_written : 已写入双写缓冲的页数
-- Innodb_dblwr_writes       : 双写落盘执行的次数（次数远小于页数，说明批量合并写生效）

-- MySQL 8.0.20+ 独立双写文件相关配置（通常默认即可，无需修改）
SHOW VARIABLES LIKE 'innodb_doublewrite_files';
SHOW VARIABLES LIKE 'innodb_doublewrite_dir';
SHOW VARIABLES LIKE 'innodb_doublewrite_batch_size';
```

## 面试高频追问与避坑点

1. **Doublewrite Buffer 在内存里吗？它的名字是不是误导人？** 名字确实容易让人误解！它**既有 Buffer Pool 中的内存缓冲结构，也有磁盘上对应的持久化存储区域**，核心保护作用依赖的是**磁盘上的双写副本**（先 fsync 落盘到双写区，再写真实页）。只存在内存里的话断电照样丢，起不到防半写作用。
2. **有了 Doublewrite，是不是就不需要 redo log 了？** 完全相反，两者缺一不可且互补：Doublewrite 保证的是“**数据页物理结构不被写坏**”（不撕裂）；redo log 保证的是“**已提交事务的修改不会因脏页没落盘而丢失**”（持久性 D）。Doublewrite 恢复后只能得到一个旧的一致页面，如果没有 redo log 重放，双写落盘到目标页写入之间、以及更早还未刷盘的已提交修改就全丢了。
3. **为什么 MySQL 8.0.20 要把 Doublewrite 从 ibdata1 里拆出来？** 以前双写区放在共享表空间 `ibdata1` 内，高并发刷脏时会争抢 `ibdata1` 的写入与空间管理，不利于 IO 隔离。MySQL 8.0.20 起引入独立的专用双写文件（存放在 `innodb_doublewrite_dir` 指定的位置，默认在 `#innodb_dblwr` 目录下），解耦了系统表空间，减少元数据锁争用并支持更灵活的配置（如 `innodb_doublewrite_files`、`innodb_doublewrite_batch_size`）。
4. **生产上为了性能可以关掉 `innodb_doublewrite` 吗？** 强烈不建议。某些云盘或专有存储虽然号称支持原子写，但一旦底层是 4KB 块写入（16KB 页跨 4 个块），断电半写风险就真实存在。关掉省下的那点随机写 I/O 开销，远不够一次生产数据文件页损坏、被迫停库从备份恢复 + binlog 追数的业务损失。
5. **Doublewrite 和 redo log、binlog 的刷盘顺序在事务提交和脏页刷盘中是怎样的？** 事务提交时：先写 redo log 并 fsync（`innodb_flush_log_at_trx_commit=1`），binlog 也按组提交刷盘（`sync_binlog=1`），此时数据页完全可以还没刷盘；后台刷脏时才触发 Doublewrite 流程（先双写区 fsync，再真实表空间页 fsync）。注意 redo log 中记录 LSN 与页内 LSN 配合，InnoDB 还会避免把比当前 redo 可恢复点更“超前”不一致状态的页直接刷出——脏页刷盘依据的是 Checkpoint 和 LSN 关系，与双写配合保证崩溃一致性。