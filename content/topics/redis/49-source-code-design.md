---
title: "Redis 源码中有哪些巧妙的设计，举几个典型的例子？"
order: 49
difficulty: "困难"
frequency: "中频"
summary: "从 SDS、字典渐进式 rehash、动态对象编码、事件循环与惰性释放等源码机制剖析 Redis 的设计巧思。"
---

## 核心结论

Redis 源码（C 语言）的巧妙之处不在于用了多复杂的算法，而在于**用简单的数据结构精准匹配内存模型、单线程事件循环和渐进式工作量摊销**。典型例子包括：头部内嵌、O(1) 取长且二进制安全的 SDS；双哈希表渐进式 rehash 避免一次性迁移所有桶的卡顿；按数据规模自动升降级的对象编码（listpack/intset/quicklist/skiplist 等）在空间与查询效率间动态折中；基于 I/O 多路复用的事件循环配合定时任务实现无锁执行；以及 `UNLINK`/惰性删除把大对象的内存释放甩给后台 BIO 线程。读源码时建议结合 `sds.c`、`dict.c`、`object.c`、`ae.c`、`lazyfree.c` 理解这些权衡。

## 底层原理 / 机制

### 1. SDS：头部内嵌与空间预分配

SDS（`sds.h`/`sds.c`）布局为 `[ sdshdr(len, alloc, flags) ][ buf ... ][ \0 ]`，返回给调用者的 `sds` 指针直接指向 `buf`：

- 根据容量选 `sdshdr8/16/32/64`（`len`/`alloc` 为 1/2/4/8 字节），`flags` 低 3 位标记类型，读 `s[-1]` 后向前偏移即可拿到头部，省掉额外 type 指针，短串最小头仅 3 字节。
- `len` 使求长度 O(1)，二进制安全（内容可含 `\0`）；末尾保留 `\0` 兼容 C 库函数。
- `sdsMakeRoomFor` 扩容时小串翻倍（`SDS_MAX_PREALLOC` 默认 1MB），超过 1MB 后每次固定多预留约 1MB，摊薄 `APPEND` 分配次数；空闲空间 `alloc - len` 不立即收缩，避免边删边缩抖动。
- 若期间发生 `realloc`，旧 `buf` 指针会失效，源码函数内修改 sds 后需重新使用返回的新 sds 指针。

### 2. Dict 渐进式 Rehash 与反向二进制游标

`dict`（`dict.c`）同时维护 `ht[2]` 两张表和游标 `rehashidx`，避免大哈希扩容一次搬完所有桶造成秒级停顿：

1. 分配新表 `ht[1]`，令 `rehashidx = 0`。
2. 双表期读/删/查同时查两表，**新增一律写 `ht[1]`**，使 `ht[0]` 只减不增；每条相关命令或周期任务顺手迁移若干非空桶，把 O(N) 搬移摊到日常操作中。
3. `ht[0]` 清空后释放并交换两表指针，复位 `rehashidx`。代价只是 rehash 期间多占一张表和查找时可能查两次。

`dictScan` 游标不用 `+1`，而用**二进制位反转递增**：桶数翻倍或缩半时，遍历顺序满足新旧桶“前缀包含”关系，不另存全量 key 快照也能不漏掉扫描期间始终存在的键；代价是分裂桶和并发插入下**可能重复返回**，调用方需去重。

### 3. 一套逻辑 type，透明切换多种 encoding

`redisObject`（`object.c`）把逻辑类型 `type` 和物理编码 `encoding` 分离：Hash 小用 listpack、大用 hashtable，ZSet 小用 listpack、大用 dict+skiplist（`OBJ_ENCODING_SKIPLIST`），List 用 quicklist，Set 小整数集合可用 intset。写入时按 `*-max-listpack-*` 等阈值检查，超阈值即升级编码。这样小集合省掉 per-entry 指针与 malloc 元数据、吃连续内存 cache 红利；大集合又保证 O(1)/O(log N) 查询修改。升级一般**不自动降回**，避免反复重编码。此外还有共享小整数对象（经典预建 0–9999）和 `embstr`/`raw` 字符串优化，减少小对象分配。

### 4. 事件循环抽象与 BIO 惰性释放

`ae.c` 用统一接口封装 Linux epoll、BSD/macOS kqueue、Solaris evport、select 多路复用，底层只需条件编译选一个实现（`ae_epoll.c` 等）。`aeMain` 每轮调用 `aeProcessEvents`：先收集文件事件（可读/可写 socket）和最近到期的**时间事件**（如 `serverCron` 周期任务），计算 `poll` 超时时间取“最近时间事件剩余时间”和立即执行需要的最小值。Redis 6.0 引入 I/O 线程后，主线程可在事件循环前后阶段把客户端读解析/写回任务分给 I/O 线程并行做，但**命令执行本身仍在主线程**，所以核心数据结构操作天然免锁。`beforeSleep`/`afterSleep` 钩子则在阻塞 `epoll_wait` 前后集中处理 AOF 刷盘、复制传播、主动过期、主动 rehash、客户端回复聚合等杂务，避免每个命令里散落调用。

针对 `DEL` 一个几百 MB 大 Key 时释放内存耗时的问题，`UNLINK`（以及 `lazyfree-*` 配置的异步删除策略）把对象从数据库字典中**先摘除**（主线程逻辑上立即不可见，只花字典摘链时间），再把释放任务交给 BIO 后台线程（`lazyfree.c`/`bio.c`）慢慢 `free` 对象子树。对 Skiplist/Dict 内部小块内存的释放完全可以并行于主线程后续请求，避免阻塞。主动碎片整理（active defrag）也在主循环受控分片执行，思路同样是“绝不一次性做不可控的 O(N) 大活”。

## 关键对比或命令示例

| 设计 | 核心源码文件 | 解决的痛点 | 代价/边界 |
| --- | --- | --- | --- |
| SDS 头内嵌 + 预分配 | `sds.h`、`sds.c` | C 串 O(N) 取长、频繁 realloc | 头部占字节；realloc 使旧 buf 指针失效 |
| `ht[2]` 渐进式 rehash | `dict.c` | 大哈希一次扩容搬桶卡顿 | 双表期内存上升、查找最多查两表 |
| `dictScan` 反向二进制游标 | `dict.c` | 扫描期间扩缩容不漏键 | 可能重复，调用方去重 |
| type 与 encoding 分离 | `object.c`、`t_*.c` | 小集合省内存、大集合保复杂度 | 跨阈值重编码消耗 CPU |
| 事件循环 + BIO 惰性释放 | `ae.c`、`lazyfree.c` | 多连接复用与大对象释放不卡主线程 | 慢命令仍卡全局；释放内存异步回落 |

```bash
# 查看编码转换与异步释放效果
redis-cli HSET h1 f1 v1
redis-cli OBJECT ENCODING h1          # Redis 7 小 Hash 为 listpack
redis-cli UNLINK bigkey1 bigkey2      # 主线程先摘除 key，后台 BIO 线程释放对象
redis-cli CONFIG GET lazyfree-lazy-*
```

## 面试高频追问与避坑点

1. **渐进式 rehash 期间新键为什么必须写 `ht[1]`？** 这样 `ht[0]` 只减不增，迁移游标不断推进就一定能搬完。若继续往 `ht[0]` 插新键，高写入下 rehash 可能永远追不完。
2. **`dictScan` 能保证完全不漏不重吗？** 能保证扫描全程都存在的老键不漏（反向二进制游标满足新旧桶前缀包含关系），但扫描期间的增删和桶分裂会导致重复返回，客户端必须幂等或去重。
3. **命令执行单线程，Redis 进程里还需要锁吗？** 需要。I/O 线程任务队列、BIO 后台释放与主线程交互、部分共享引用计数等跨线程状态仍需同步；只是主线程执行普通键值命令本身不持数据锁。
4. **`UNLINK` 返回成功后 `used_memory` 为什么没立刻下降？** key 先从数据库字典摘除使其逻辑不可见，`UNLINK` 随即返回；对象子树的内存释放在 BIO 后台队列排队完成，所以内存统计稍后回落，队列堆积时延迟更明显。
5. **为什么不直接用 C++ STL 的 string/unordered_map？** 通用容器要兼顾迭代器、异常和通用接口，难以提供 Redis 要求的字节级内存密度、SDS 内嵌头与二进制安全、确定性扩容节奏和紧凑编码自动转换；自研核心容器能精确控制内存布局和每次拷贝。

