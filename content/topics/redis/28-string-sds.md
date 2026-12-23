---
title: "Redis String 类型的底层实现是什么？（SDS）"
order: 28
difficulty: "中等"
frequency: "高频"
summary: "解析 SDS 头部结构、空间预分配与惰性释放、二进制安全及 String 的 int/embstr/raw 三种编码。"
---

## 核心结论

Redis String 的底层字符串结构**不是直接用 C 语言裸字符数组 `char*`**，而是自研的 **SDS（Simple Dynamic String，简单动态字符串）**。SDS 在结构体头部显式记录已用长度 `len`、分配容量 `alloc` 和类型标志 `flags`，后面紧跟柔性数组 `buf[]` 存放字节并在末尾保留 `\0`。由此获得四大优势：**O(1) 获取长度（`STRLEN`）**、**防止缓冲区溢出**、**空间预分配减少 `realloc` 拷贝（配合惰性空间释放）**、**二进制安全**（可存图片、序列化对象等含 `\0` 的任意字节）。外层 String 值对象包装在 `redisObject` 中，按内容和长度选择 `int`、`embstr`（≤44 字节）或 `raw` 三种编码。

## 底层原理 / 机制

### 1. SDS 结构体与五种头部

Redis 3.2 起将 SDS 拆成按长度区间定制的多种 header（`sds.h`）：

```c
struct __attribute__ ((__packed__)) sdshdr8 {
    uint8_t len;         /* 已使用字节数（不含结尾 \0） */
    uint8_t alloc;       /* buf 已分配总容量（不含 \0 和头部） */
    unsigned char flags; /* 低 3 位存 SDS 类型标识 */
    char buf[];          /* 柔性数组，存放实际字节 */
};
```

按 `len`/`alloc` 字段位宽分为五档：

- `sdshdr8`：头仅 3 字节，用于长度 < 256（`2^8`）的字符串；
- `sdshdr16`：头 5 字节，用于 < 64KB（`2^16`）；
- `sdshdr32`：头 9 字节，用于 < 4GB（`2^32`）；
- `sdshdr64`：头 17 字节，支持超大字符串或内部缓冲（Redis 单 String 值上限为 512MB，SDS 内部也用于 AOF 缓冲等场景）；
- `sdshdr5`：布局较特殊（1 字节拆出高位存长度），**现代 Redis 的 `sdsnewlen` 新分配最小直接用 `sdshdr8`，`sdshdr5` 基本仅保留定义兼容**，避免超小字符串一扩容就要换 header 类型。

结构体用 `__attribute__((__packed__))` **禁止编译器对齐填充**，保证 `sdshdr16` 严格为 `2+2+1=5` 字节、`buf` 紧跟 `flags`。通过 `flags & SDS_TYPE_MASK` 识别 header 类型查出 `hdrlen`，即可定位 `buf`。

### 2. 空间预分配与惰性空间释放

C 字符串每次拼接都要重新分配内存并拷贝旧数据（O(N)），SDS 用**空间预分配**摊薄扩容成本。`sdsMakeRoomFor` 扩容时（Redis 6/7 源码规则）：

- 新长度 `newlen` **小于 1MB（`SDS_MAX_PREALLOC = 1024*1024`）**：额外预分配与 `newlen` 等大的空闲容量，即总容量 `alloc = newlen * 2`（翻倍策略，后续追加大概率直接命中剩余空间）；
- `newlen` **≥ 1MB**：不再翻倍（否则 200MB 字符串要分配 400MB），固定额外预分配 1MB，即 `alloc = newlen + 1MB`。

**惰性空间释放**：截短字符串（如覆盖成更短内容或 `sdsrange` 截断）时只减小 `len`、保留 `alloc` 不变，不立即调 `realloc` 缩小内存，让下次 `APPEND` 直接复用尾部空闲字节；确需回收时可显式调用 `sdsRemoveFreeSpace` 收缩。

### 3. 二进制安全与兼容 C 字符串

SDS 以 `len` 而非 `\0` 判定内容边界，因此 value 中间包含 `\0`（如图片片段、Java 序列化字节、protobuf）也能完整存储和读取，`STRLEN` 返回真实字节数。同时它在 `buf[len]` 位置额外写一个 `'\0'`，使纯文本场景下可直接把 `s->buf` 传给按 `\0` 结尾的部分 C 标准库函数（如 `printf`），兼顾二进制安全与部分 C 库兼容。注意 `alloc` **不包含**这 1 个 `\0` 字节，一块 SDS 实际堆内存大小约为 `headerSize + alloc + 1`（再经 jemalloc 按档位向上取整）。

### 4. String 对象编码：int、embstr 与 raw

所有键值都包一层 16 字节的 `redisObject`（含 `type`、`encoding`、24 位 `lru/lfu`、`refcount`、`ptr`），String 的 `encoding` 分三种：

- **`int`**：字符串内容能严格解析为 64 位有符号整数（如 `"12345"`、`"-20"`，不含前导零如 `"0123"` 或超范围数）时，`ptr` 直接存整数值，不分配 SDS，省内存且 `INCR/DECR` 直接操作数值。
- **`embstr`**：非纯整数且长度 **≤ 44 字节**（Redis 3.2+）时，**只调用一次 `zmalloc`** 将 16B `redisObject` 和 SDS 连续分配在同一内存块。算式：`64 - 16(redisObject) - 4(sdshdr8 头 3B + \0 1B) = 44`，恰好填满 jemalloc 64B 内存档位。优点是分配/释放仅一次、CPU 缓存局部性好；缺点是**不支持原地扩容**——一旦 `APPEND` 使其超长或执行 `INCR` 转成 `int` 以外形态，会升级为 `raw`（且转 raw 后即使内容再缩短也**不会退回 embstr**）。
- **`raw`**：长度 > 44 字节的非整数字符串使用，`redisObject` 与 SDS 是两块独立内存，需要两次内存分配，但底层 SDS 支持预分配与原地 `realloc` 扩容。

## 关键对比或命令示例

| 维度 | C 原生 char* | Redis SDS | 说明 |
| --- | --- | --- | --- |
| 获取长度 | 遍历到 `\0`，O(N) | 读 `len` 字段，O(1) | `STRLEN` 为 O(1) |
| 拼接安全 | `strcat` 易缓冲区溢出 | 自动检查 `alloc-len` 并扩容 | 空间预分配摊销扩容 |
| 二进制安全 | 遇 `\0` 截断 | 按 `len` 读写任意字节 | 可存图片/序列化对象 |
| 头部内存开销 | 无 | 3B~17B（packed 紧凑无对齐填充） | 另有末尾 1B `\0` |

```bash
# 查看 String 实际底层编码
SET a "hello"          # 长度 5 <= 44
OBJECT ENCODING a      # embstr

APPEND a "1234567890123456789012345678901234567890"  # 拼接后超过 44 字节
OBJECT ENCODING a      # raw（升级不可逆）

SET n "10086"
OBJECT ENCODING n      # int（严格整数字面量）
STRLEN a               # O(1) 返回 SDS 的 len
```

## 面试高频追问与避坑点

1. **embstr 阈值为什么是 44 字节？39 字节又是什么？** 现代 64 位 Redis 3.2+ 中 `redisObject` 16B + `sdshdr8` 头 3B + `\0` 1B = 20B，`64 - 20 = 44`，恰好填满 jemalloc 64B 档位。39 字节是 Redis 2.6–3.0 旧版 `sdshdr` 头占 8B 时的算法，面试以 44 为准并提一句版本演进即可。
2. **有了 `len` 字段，为什么还留着末尾 `\0`？** 为了在内容纯文本（不含内嵌 `\0`）时能直接兼容部分 C 标准库字符串函数，无需额外拷贝加结束符；而 Redis 自身的 `strlen`、`sdscmp`、切片拼接等全部按 `len` 处理，不影响二进制安全和 O(1) 长度查询。
3. **SDS 惰性释放空间会不会导致内存永久浪费？** 持续增长型字符串（反复 `APPEND`）预分配的空间很快会被后续数据填满，几乎不浪费；但“曾经很长、后来频繁截短成小串”的 key，`alloc - len` 的空闲内存会保留在堆中造成放大。单 key 更新模式稳定时影响可控，极端情况可用 `MEMORY USAGE key` 排查并重建 key 释放冗余。
4. **`INCR` 对 embstr 和 int 编码分别怎么工作？** 若编码已是 `int`，直接在对象层把数值加 1（若对象可共享或引用计数大于 1 则先复制解共享再改）；若原来是存 `"123"` 的 `embstr`，`INCR` 后会重编码为 `int`（因为值变成新整数），而不是在 SDS 字节尾部改字符。若字符串不是合法整数则报 `ERR value is not an integer or out of range`。
5. **SDS 真的绝对 O(1) 取长度、修改都 O(1) 吗？** `STRLEN`（`sdslen`）读 `len` 字段确实是 O(1)。但 `APPEND` 只有在剩余空间 `alloc - len` 足够时才是拷贝新数据的 O(M)（M 为追加长度）；空间不足触发 `realloc` 时仍需拷贝原有 `len` 字节（O(N)），只是预分配把触发频率大幅摊薄了。面试说“摊还复杂度低”比绝对说“永远 O(1)”更准确。
