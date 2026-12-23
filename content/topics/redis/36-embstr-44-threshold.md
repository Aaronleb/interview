---
title: "Redis 中 EMBSTR 对象的阈值设置为何为 44？其调整历史是什么？"
order: 36
difficulty: "困难"
frequency: "中频"
summary: "推导 EMBSTR 44 字节阈值的内存布局与 jemalloc 分配档位，梳理从 39 到 44 的 SDS v2 调整历史及编码转换细节。"
---

## 核心结论

`EMBSTR` 的 44 字节阈值是由 **64 位下 `redisObject` 结构体大小、SDS v2 头部大小和 jemalloc 小对象尺寸档位（64 字节档）共同决定的工程常数**。公式为：`sizeof(robj)` **16 字节** + `sizeof(sdshdr8)` **3 字节**（`len` 1B、`alloc` 1B、`flags` 1B）+ 末尾 `'\0'` **1 字节** + 内容 **44 字节** = **64 字节**。调整历史：**Redis 3.2 之前（旧版 SDS）阈值是 39 字节**（`16 + 8 + 1 + 39 = 64`）；Redis 3.2 引入 SDS v2 后 `sdshdr8` 头部从 8 字节缩小到 3 字节，节省了 5 字节，于是宏 `OBJ_ENCODING_EMBSTR_SIZE_LIMIT` 从 39 上调到 **44**，同样占满 64 字节分配档且不跨档浪费内存。

## 底层原理 / 机制

### 1. `redisObject` 的 16 字节布局

```c
typedef struct redisObject {
    unsigned type:4;          // 数据类型，与 encoding 合占第 1 字节
    unsigned encoding:4;
    unsigned lru:24;          // LRU 时钟或 LFU 计数，占第 2~4 字节
    int refcount;             // 4 字节引用计数
    void *ptr;                // 64 位下 8 字节指针对齐，偏移 8~15
} robj;
```

位域合计 4 字节、`refcount` 4 字节、`ptr` 8 字节按 8 字节对齐，总大小恰为 **16 字节**。该结果对应 64 位指针架构（32 位下指针和大小不同，但源码阈值宏是写死常量，不按平台动态计算）。

### 2. 从旧 SDS 的 39 到 `sdshdr8` 的 44

旧 SDS 只有一个 `sdshdr`，用两个 `unsigned int` 存 `len` 和 `free`，头部固定 **8 字节**（加 `\0` 共 9 字节开销）。当时宏 `REDIS_ENCODING_EMBSTR_SIZE_LIMIT` 定为 **39**，`16 + 8 + 39 + 1 = 64` 正好填满 64 字节内存块。

Redis 3.2 重写 SDS（SDS v2），按容量分档使用不同宽度的头。短字符串对应 `sdshdr8`：

```c
struct __attribute__ ((__packed__)) sdshdr8 {
    uint8_t len;             // 1 字节
    uint8_t alloc;           // 1 字节
    unsigned char flags;     // 1 字节
    char buf[];
};
```

`__attribute__((__packed__))` 保证无编译器对齐填充，头部严格 **3 字节**。省下的 5 字节让出了内容空间，阈值调整为 **44**：`16 (robj) + 3 (sdshdr8) + 44 + 1 (\0) = 64`。`sdshdr8` 的 `len`/`alloc` 是 `uint8_t` 最大 255，44 远在安全范围内。

### 3. 为什么卡在 jemalloc 64 字节档

jemalloc 按小对象尺寸档位（size class，如 8、16、32、48、64、80、96…，具体边界随版本略有差异）分配内存：

- **一次分配 + 64 字节档**：EMBSTR 用一次 `zmalloc` 同时分配 `robj` 和 `sdshdr8`，总尺寸 ≤64 字节刚好落进 64 字节 bin；若超过 64 就跳到下一档（如 80 或 96 字节），每个小 key 都多付额外内存开销，失去紧凑红利。
- **CPU 缓存局部性**：64 字节通常恰好是一条 CPU cache line 的大小，对象头与字符串数据同处一块连续内存甚至一条缓存行，`GET` 时 `robj` 加载后数据就在旁边，相比 `raw` 还要二次解引用跳转到独立 SDS 内存快得多。
- **减少 malloc 次数与碎片**：EMBSTR 每键只分配/释放 1 次，`raw` 需分开分配 `robj` 和 `sds` 两块内存（2 次分配），小块分配多了碎片率更高。

### 4. `int`、`embstr`、`raw` 决策与单向转换

创建字符串对象时的分支规则：

1. 内容能解析为 64 位 `long` 整数（`string2l` 成功）→ 编码 **`int`**，`ptr` 直接存 8 字节整数值，不分配 SDS（特定条件下小整数可复用共享整数对象）。
2. 非整数且长度 **≤44** → 编码 **`embstr`**，`createEmbeddedStringObject` 一次分配 `16 + 3 + len + 1` 字节，`robj->ptr` 指向紧跟其后的 `sdshdr8.buf`。
3. 长度 **>44** → 编码 **`raw`**，`robj` 与独立分配的 SDS 分开存放，支持预分配扩容。

关键细节：**EMBSTR 是只读优化**。凡是对 embstr 做原地修改的命令（如 `APPEND`、`SETRANGE` 等，内部经 `dbUnshareStringValue`）都会把它拷贝转换成 **`raw`** 编码——**即使转换后长度仍 ≤44 字节也不会转回 embstr**。而执行 `SET key newval` 覆盖式写入会销毁旧对象、创建新对象，新值 ≤44 字节时仍是 `embstr`。

## 关键对比或命令示例

| 对比项 | int | embstr | raw |
| --- | --- | --- | --- |
| 触发条件 | 内容为 64 位可表示整数 | 非整数且新建时长度 ≤44B | 长度 >44B 或 embstr 原地修改后 |
| SDS 位置 | 无 SDS，值存 `ptr` | 与 robj 同块连续分配（sdshdr8） | 独立 SDS（按长度选 sdshdr8/16/32） |
| 内存分配 | 无额外 SDS 分配 | 1 次分配 | 2 次分配（robj、sds 分开） |
| 可修改性 | 支持 INCR/DECR | 修改即转 raw，单向不可逆 | 原地扩容，支持预分配 |

```bash
redis-cli SET s44 "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
redis-cli OBJECT ENCODING s44   # embstr（44B）
redis-cli SET s45 "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
redis-cli OBJECT ENCODING s45   # raw（45B）

# 原地修改后即使 <=44B 也变 raw，SET 覆盖才重新创建对象
redis-cli SET s40 "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
redis-cli APPEND s40 "bb"
redis-cli STRLEN s40
redis-cli OBJECT ENCODING s40   # raw（42B 但已是 raw）
redis-cli SET s40 "short"
redis-cli OBJECT ENCODING s40   # embstr（重新 SET 覆盖）
```

## 面试高频追问与避坑点

1. **39 和 44 到底哪个对？分别对应什么版本？** 两个都对：Redis 3.2 之前旧 `sdshdr` 头 8 字节，宏 `REDIS_ENCODING_EMBSTR_SIZE_LIMIT` 为 **39**；Redis 3.2 起 `sdshdr8` 头 3 字节，宏 `OBJ_ENCODING_EMBSTR_SIZE_LIMIT` 为 **44**。面试重点是讲出 SDS v2 省 5 字节头部带来的 5 字节阈值上调。
2. **44 是字符数还是字节数？中文怎么算？** 是 **SDS 的字节数 `len`**。UTF-8 下一个汉字通常 3 字节：14 个汉字 42 字节进 embstr，15 个汉字 45 字节就进 raw；emoji 一般 4 字节同理按字节算。
3. **为什么不把阈值定成 50 或 64 让内容装更多？** 超过 44 后总分配就突破 64 字节（44 时刚好 64），进入 jemalloc 下一个尺寸档位，多出的空间被分配器档位填充浪费；且 EMBSTR 硬编码使用 `sdshdr8`，盲目把宏改到 240 以上还会让长度头容量接近溢出边界，破坏源码不变量。
4. **`embstr` 对 `OBJECT ENCODING` 有哪些限制场景？** 它只出现在**顶层 String 类型**的值对象上；Hash 的 field/value 存在 Hash 内部编码（listpack/hashtable）里不会标 `embstr`。另外纯数字字符串优先判 `int`，不会被标记为 `embstr`。
5. **EMBSTR 能省多少内存？** 相比同等内容的 `raw`，它省掉了一次独立 SDS 分配的分配器元数据（jemalloc 块头/对齐损耗）和多余指针跳转，把 `robj + sds + buf` 合并为刚好 64 字节一块，配合共享小整数内存，百万级小 String 键累计可省下可观内存并降低碎片。
