---
title: "Redis 中的 Ziplist 和 Quicklist 数据结构的特点是什么？"
order: 41
difficulty: "中等"
frequency: "中频"
summary: "解析 Ziplist 紧凑布局与连锁更新、Listpack 改进机制，以及 Quicklist 分块压缩结构的参数与版本演进。"
---

## 核心结论

**Ziplist 是把多个元素紧凑编码在一块连续内存里的结构，省指针省内存，但有“连锁更新”缺陷；Quicklist 是“双向链表 + 小压缩容器节点”的折中结构，用少量指针开销换取受控的块大小与低成本修改。** 演进关系要记清：Redis 3.2 到 6.2 的 List 底层是 Quicklist，每个节点挂 **Ziplist**；Redis 5.0 引入 **Listpack**（用每个元素自带 `backlen` 替代 `prevlen` 彻底消除连锁更新），并在 **Redis 7.0** 全面替代 Ziplist（Hash、ZSet 与 Quicklist 节点内的压缩容器均换成 Listpack，Quicklist 进入 v2 形态）。讲清“Ziplist/Listpack 是紧凑容器，Quicklist 是外层链式容器”是面试核心。

## 底层原理 / 机制

### 1. Ziplist 布局与连锁更新

Ziplist（`ziplist.c`）单块连续内存布局：

- **整体头部 10B + 结束符 1B（`0xFF`）**：`zlbytes`（uint32，4B，总字节数）、`zltail`（uint32，4B，尾元素偏移便于定位尾部）、`zllen`（uint16，2B，元素数；值为 `65535` 时表示数量较大需遍历统计真实个数）。
- **每个 entry = `prevlen` + `encoding` + `content`**：`encoding` 支持 int16/int32/int64/int24 以及编进头部 4 位的 0～12 小整数编码（整数直接二进制存，不存十进制字符串省空间）；字符串编码头按长度分 1B（≤63B）、2B（≤16KB）、5B。
- **`prevlen`（前驱长度）**：前一个元素长度 **<254B** 时用 **1B**；前一个元素 **≥254B** 时用 **5B**（首字节 `0xFE` 标记 + 4B 长度），用于支持从尾向头反向遍历。

**优点**：无每节点前后指针（双向链表仅指针就 16B）和分配器碎片，内存极紧凑、CPU 缓存友好。

**缺点——连锁更新**：假设一串相邻 entry 长度都在 **250～253B** 之间（`prevlen` 均 1B），此时头部插入一个 **≥254B** 的元素，第二个 entry 的 `prevlen` 被迫从 1B 扩为 5B，导致第二个 entry 自身总长也变成 **≥254B**（250+4=254），又迫使第三个 entry 的 `prevlen` 扩 4B……级联向后 `memmove` 挪动整个尾部内存，单次插入最坏触发 O(N) 级联移动，反复插入累计可趋近 O(N²)。此外整块连续内存扩容依赖 `realloc` 整体拷贝，频繁写入成本高。

### 2. Listpack 如何根治连锁更新

Listpack（`listpack.c`）核心改动是**删掉 `prevlen`，在每个元素末尾存它自己的长度 `backlen`**：

- 头部缩为 **7B**：4B 总字节数 + 2B 元素数 + 1B 结束符 `0xFF`（去掉 `zltail`）。
- 元素结构为 `<encoding + data> + <backlen>`：`backlen` 记录**当前元素自身的字节总长**（含 backlen 自身，1～5B 变长编码，首字节最高位表示是否延续下一字节）。
- 正向遍历靠 `encoding` 解析长度；反向遍历读前驱末尾的 `backlen` 往回跳。

因为每个元素只记录自己的长度，前驱变长不影响后继自身长度，修改局部元素**不再引发后续元素 `prevlen` 连锁扩张**，彻底根治连锁更新。Listpack 在 Redis 5.0 先用于 Streams，**Redis 7.0** 才在 Hash、ZSet 和 Quicklist 中全面取代 Ziplist（如配置 `hash-max-ziplist-entries` 在 7.0 更名为 `hash-max-listpack-entries`，旧名保留兼容别名）。

### 3. Quicklist 的折中设计与参数

Quicklist 用双向链表把 List 切成多个节点（`quicklistNode`），每个节点存一块小 Ziplist（≤6.2）或小 Listpack（≥7.0），节点记录字节数 `sz` 和元素数 `count`：

- **折中收益**：相比纯双向链表（每元素 1 节点），把几十个元素打包进一个小容器省掉绝大部分指针和 malloc 开销；相比单个大 Ziplist，块大小受参数限制，头插尾插只在首尾块内操作（块满则新建链表节点，删除空块则释放），最坏修改只局限在一个小容器内，复杂度可控。
- **块大小配置**：Redis 6 用 `list-max-ziplist-size`（默认 **`-2`**，即每节点 ≤8KB）；Redis 7 用 `list-max-listpack-size`（默认 **`128`**，按目标元素数限制）。数值含义：正数 N 为目标元素个数上限参考，负数 `-1`～`-5` 对应大小上限 **4KB、8KB、16KB、32KB、64KB**。
- **LZF 冷数据压缩**：`list-compress-depth` 默认 0 不压缩；设为正数 N 表示首尾各 N 个节点保持不压缩（供热点 `LPOP/RPUSH` 直接访问），中间冷节点用 LZF 压缩省内存，读取中间深部数据时临时解压消耗 CPU。
- **编码不可降级性**：List 的 `OBJECT ENCODING` 恒为 `quicklist`。而 Hash/ZSet 紧凑编码有严格阈值（Redis 6 Hash 默认 `hash-max-ziplist-entries 512`、单值 `hash-max-ziplist-value 64`；ZSet 默认 `128` 元素、值 `64` 字节），一旦元素数或值字节超限就升级为 `hashtable`/`skiplist`，**即使之后删除多余元素也不会自动降回紧凑编码**。

## 关键对比或命令示例

| 结构 | 内存形态 | 反向遍历依据 | 连锁更新 | 应用与版本 |
| --- | --- | --- | --- | --- |
| Ziplist | 单块连续内存，prevlen 1/5B | 前驱长度 prevlen | 有（1B 扩 5B） | Hash/ZSet（≤6.x）；Quicklist 节点（≤6.x） |
| Listpack | 单块连续内存，自带 backlen | 元素自身 backlen | 无 | Hash/ZSet/List 节点（7.0+ 全面接管） |
| Quicklist | 双向链表 + 每节点小压缩容器 | 节点 prev/next + 容器回溯 | 块内受大小参数约束 | List 底层唯一编码（3.2+） |

```bash
redis-cli RPUSH mylist a b c
redis-cli OBJECT ENCODING mylist      # quicklist（List 不会返回 ziplist/listpack）

redis-cli HSET myhash f1 "short"
redis-cli OBJECT ENCODING myhash      # Redis 6: ziplist；Redis 7: listpack

# 单 value 超过默认 64B 触发永久升级为 hashtable
redis-cli HSET myhash f2 "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
redis-cli OBJECT ENCODING myhash      # hashtable

redis-cli CONFIG GET list-max-ziplist-size
redis-cli CONFIG GET list-max-listpack-size
redis-cli CONFIG GET list-compress-depth
```

## 面试高频追问与避坑点

1. **Ziplist 有连锁更新缺陷，为什么 Redis 之前还大量用它？** 连锁更新触发条件苛刻（需连续大量 entry 卡在 250～253B 临界区间且反复头插大元素），而省内存收益非常显著（小 Hash 用 ziplist 比 hashtable 省一半以上内存），收益大于极端概率风险；但官方后来仍用 Listpack 彻底消除了该理论隐患。
2. **Quicklist 开了节点 LZF 压缩后，`LPOP/RPOP` 会变慢吗？** 首尾各 `list-compress-depth` 个节点默认不压缩，队列两端操作落在解压态节点上几乎不受影响；主要变慢的是 `LRANGE` 大范围、`LINDEX` 深下标等触及中间压缩节点的读取操作。
3. **为什么 List 不直接用一块 Listpack，还要套 Quicklist？** 单块连续内存结构在频繁头插 `LPUSH` 时仍需移动后续数据或整块 `realloc`，超长列表连续内存分配困难且修改成本线性增长。Quicklist 分块后头尾插入最多只影响首尾一个小块，兼顾内存紧凑和修改性能。
4. **`zllen` 只有 2 字节，是不是 Ziplist 最多只能存 65535 个元素？** 不是。`zllen == 65535` 是特殊标记，代表真实元素数达到或超过 65535、需遍历统计。另外 Quicklist 外层链表本身维护了全局 `count` 字段，所以 List 的 `LLEN` 直接读 Quicklist 外层计数，复杂度始终是 O(1)。
5. **怎么查看 Quicklist 每个节点占多大、压缩了几个节点？** 普通 `OBJECT ENCODING` 只看类型编码；Redis 4+ 可用只读诊断命令 `MEMORY USAGE key` 看总内存，需要查看 Quicklist 内部填充率/压缩细节时可在非生产环境或受控环境用 `DEBUG QUICKLIST key`（输出各节点 `sz`、`count`、`recompress` 等统计，生产慎用 DEBUG 权限受限命令）。
