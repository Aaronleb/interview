---
title: "Redis 的 ListPack 数据结构是什么？"
order: 45
difficulty: "中等"
frequency: "中频"
summary: "解析 ListPack 的紧凑内存布局、backlen 反向编码与级联更新消除机制，掌握其应用场景和版本差异。"
---

## 核心结论

ListPack 是 Redis 5.0 引入的**紧凑连续内存编码**，最初用于 Stream，Redis 7.0 起取代 ziplist 成为小 Hash、小 ZSet 和 quicklist 节点的默认紧凑编码。它取消了 ziplist 中记录“前一个元素长度”的 `prevlen` 字段，改为在每个 entry 尾部保存编码自身长度的 `backlen`，因此前面元素变长不会引起后续元素的 `prevlen` 连锁扩宽，从结构上消除了**级联更新**。ListPack 靠连续内存减少对象头和指针开销，但元素访问本质上仍是线性扫描，只适合小而短的集合；超过阈值后会单向升级为哈希表或跳表编码。

## 底层原理 / 机制

### 1. 整体字节布局

ListPack 是一段连续内存，结构如下：

```text
+------------------+----------------+-----------------------+-----+
| total-bytes (4B) | num-elems (2B) | entry 1 ... entry N   | EOF |
+------------------+----------------+-----------------------+-----+
  uint32 小端总长度   uint16 元素数      每个 entry 自带编码和 backlen  0xFF
```

- `total-bytes`：整个 listpack 的总字节数（含头部和 EOF），用于扩容、尾部定位和边界检查。
- `num-elems`：头部记录的元素个数。2 字节字段在数量达到 65535 时用特殊标记表示“数量很大或等于边界值”，此时精确计数需遍历到 EOF，不能简单认为所有计数场景都 O(1)。
- `EOF`：固定字节 `0xFF`，与总长度配合校验迭代终点。

### 2. Entry 格式与 backlen 反向解码

每个 entry 紧凑排列：

```text
+---------------------+----------------+
| encoding + data     | backlen        |
+---------------------+----------------+
```

`encoding` 同时描述值类型和长度，可直接内嵌小整数（如小范围无符号整数）或指定不同位宽的整数编码（13/16/24/32/64 位等），字符串则保存长度前缀加字节内容，避免为每个元素分配独立 SDS 对象头和指针。

`backlen` 编码的是**当前 entry 的 `encoding + data` 字节长度**（不含 backlen 自身），使用变长编码：长度小于 128 时占 1 字节，更大时占 2–5 字节。反向遍历时，从当前位置往前识别 `backlen` 的编码字节数并解出前一个 entry 的长度 `L`，再向前跳过 `L` 字节，即落在前一个 entry 起点。由于每个 `backlen` 只描述**自己所在的 entry**，修改前面 entry A 的长度只改变 A 和 A 的 `backlen`，后面 entry B 的 `backlen` 描述的是 B 自己，完全不用跟着变宽。

对比 ziplist：ziplist 的 `prevlen` 小于 254 时用 1 字节、否则用 5 字节。中间插入一个大 entry 后，下一个 entry 的 `prevlen` 从 1B 变 5B，导致该 entry 总长度增加，又可能把更下一个 entry 的 `prevlen` 撑到 5B，最坏连续触发 O(N) 次扩张，产生 O(N²) 的字节搬移。ListPack 没有这种跨 entry 的长度耦合：中间插入仍要移动后续字节（连续数组固有成本），但只有一次线性内存移动和局部重编码。

### 3. Redis 6/7 应用范围与转换阈值

版本差异要分清：

- **Redis 5.0–6.x**：ListPack 主要用于 **Stream**（rax 树每个节点挂一个存放 stream entry 的 listpack）。小 Hash、小 ZSet 仍默认用 ziplist，List 是 quicklist（节点内为 ziplist），对应旧配置 `hash-max-ziplist-entries`、`zset-max-ziplist-entries` 等。
- **Redis 7.0+**：ListPack 替代 ziplist 成为小 Hash、小 ZSet 的紧凑编码，quicklist 的节点内部也改用 listpack。默认关键参数为：
  - `hash-max-listpack-entries 128`、`hash-max-listpack-value 64`：Hash 字段数与单个 field/value 字节长度不超过阈值时保持 `listpack`。
  - `zset-max-listpack-entries 128`、`zset-max-listpack-value 64`：ZSet 成员数与成员字符串长度满足条件时保持 `listpack`，否则转为 `skiplist`（内部同时维护 dict 和 skiplist）。
  - `list-max-listpack-size 128`：quicklist 单节点 listpack 的大小约束。List 执行 `OBJECT ENCODING` 显示的是 `quicklist`，因为外层是双向链表串多个 listpack 节点，避免整个大 List 共用一块连续数组。

编码升级通常在写入使字段数/成员长度超限时触发，且是**单向转换**：之后删除到阈值以下也不会自动降回 listpack。listpack 内按 field 查值、按 member 查分数都需要顺序扫描（O(N)），优势是 N 小且数据连续 cache 友好，而不是访问算法是 O(1)。

### 4. 安全校验与内存开销

`listpack.c` 在迭代器移动和解码 `backlen` 时检查 `total-bytes` 与 `EOF` 边界，RDB 加载时也做完整性校验，防止畸形编码造成越界。它省去 per-entry 指针和内存分配头开销，但访问是线性扫描，阈值不宜盲目放大。

## 关键对比或命令示例

| 维度 | ziplist（Redis 6 小集合常用） | ListPack（Redis 7 小集合主力） |
| --- | --- | --- |
| 反向定位字段 | `prevlen`（前一个 entry 长度，1B/5B） | `backlen`（当前 entry 长度，变长编码） |
| 级联更新 | 存在字段宽度连锁扩张风险 | 无跨 entry 字段扩张，只需单次内存移动 |
| 头部元数据 | zlbytes / zltail / zllen 等 | `total-bytes` / `num-elems` / `EOF` |
| Redis 7 典型位置 | 新小对象默认不再使用 | 小 Hash、小 ZSet、Stream、quicklist 节点 |
| 查找复杂度 | 顺序遍历 O(N) | 顺序遍历 O(N)，连续内存 cache 友好 |

```bash
# Redis 7 中小 Hash 默认编码为 listpack
redis-cli HSET user:1001 name alice age 18
redis-cli OBJECT ENCODING user:1001     # listpack

# 查看当前版本 listpack 阈值（7.0 命名）
redis-cli CONFIG GET hash-max-listpack-entries
redis-cli CONFIG GET hash-max-listpack-value

# value 长度超过 64 字节后升级为 hashtable
redis-cli HSET user:1001 bio "$(printf 'a%.0s' {1..100})"
redis-cli OBJECT ENCODING user:1001     # hashtable

# 查看 quicklist 单节点 listpack 配置（List 外层编码仍是 quicklist）
redis-cli CONFIG GET list-max-listpack-size
redis-cli LPUSH mylist a b c
redis-cli OBJECT ENCODING mylist        # quicklist
```

## 面试高频追问与避坑点

1. **ListPack 消除了插入时的所有内存拷贝吗？** 没有。它消除的是 ziplist `prevlen` 变宽引起的级联重编码；作为连续数组，中间插入删除仍需 `realloc` 和 `memmove` 搬移后续字节，时间复杂度仍是 O(N)，但成本从最坏平方级降到单次线性。
2. **小 Hash 编码为 listpack 时，`HGET` 是 O(1) 吗？** 不是。listpack 没有哈希索引，`HGET` 顺序扫描 field 匹配，最坏 O(N)。默认 128 个 entry 内常数极小且 cache 友好，所以很快；把阈值调到几千后，大字段遍历会阻塞 Redis 主线程。
3. **为什么 Redis 7 的 List 内部用了 listpack，`OBJECT ENCODING` 却是 `quicklist`？** quicklist 是外层双向链表，每个节点挂一个 listpack。这样既保持小节点连续紧凑，又避免大 List 所有元素挤在同一块数组里频繁整体搬移。
4. **删除元素使集合重新满足阈值后，会自动转回 listpack 吗？** 一般不会。Redis 只在写入等路径检查是否超出紧凑阈值并升级编码，不做自动降级，避免频繁反复重编码。
5. **Stream 用 listpack 是否意味着 `XREAD` 查一条消息永远要全表扫描？** 不是。Stream 外层先用 **rax（基数树）按 entry ID 定位到对应的 listpack 宏节点**，只在命中的一个小 listpack 内顺序找 entry，再按 ID 继续遍历后续宏节点，是“外层树索引 + 内层紧凑块”的组合。
