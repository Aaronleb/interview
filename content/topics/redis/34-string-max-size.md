---
title: "Redis 字符串类型的最大值大小是多少？"
order: 34
difficulty: "简单"
frequency: "高频"
summary: "明确 Redis String 512MB 上限及其字节定义、SDS 内部编码与预分配策略，分析大 Value 对性能与内存的影响。"
---

## 核心结论

Redis String 类型单个 value 的最大容量是 **512MB**，即 **512 × 1024 × 1024 = 536,870,912 字节**（按二进制 MiB 口径，不是十进制的 500MB，也不是 512M 个字符——UTF-8 中文通常 3 字节，实际能存的汉字数量还要除以对应字节数）。这个上限是协议与对象层共同限制的硬上限，受配置项 `proto-max-bulk-len`（默认即为 512MB）约束且不能超过 512MB 字符串上限。生产实践中绝不应真的把 String 写到几百 MB：即使 10KB–100KB 以上就应该警惕，因为 Redis 命令执行与主从传播依赖网络 IO 和单线程主循环，超大 Value 会同时引发带宽占用、阻塞延迟、内存碎片与慢删除问题。

## 底层原理 / 机制

### 1. 512MB 上限的边界与相关命令限制

String 的 512MB 上限针对**字符串字节长度**。涉及长度扩展的命令在写入前都会检查目标总长度：

- `SET key value`：value 字节数超过上限会返回 `ERR string exceeds maximum allowed size (proto-max-bulk-len)` 类似错误；
- `APPEND key value` 和 `SETRANGE key offset value`：追加或覆盖后的最终长度（包括中间补齐的 `\0` 空洞）不能超过上限；`SETRANGE` 的 `offset` 本身也不能达到或超过 512MB，否则报 `offset is out of range`；
- 批量命令 `MSET` 每个 value 同样受此上限约束，且 `MSET` 在参数或内存校验失败时整批不执行。

注意区分 **key 的长度**和 **value 的长度**：key 本身也是 Redis 字符串对象（SDS），同样不能超过 512MB，但生产上 key 一般控制在几十到一两百字节以内，过长会浪费内存并降低哈希与比较效率。另外 Bitmaps、HyperLogLog（内部以特殊头部编码存储在 String 对象中）也都在 String 的 512MB 容量范围内，例如 Bitmap 偏移量最大支持到约 2^32-1（对应 512MB）。

### 2. SDS 结构与内存开销

Redis 没有直接用 C 语言 `\0` 结尾字符数组存 String，而是使用 **SDS（Simple Dynamic String）**。SDS 结构包含：

- `len`：已使用字节数（所以能存二进制安全的任意字节，包括中间嵌 `\0`）；
- `alloc`：底层 `buf` 数组已分配的总容量（不含头部和终止符），用于判断是否需要扩容；
- `flags`：标记当前 SDS 头部类型；
- `buf[]`：柔性数组成员，末尾固定多分配 1 字节存 `\0` 兼容 C 字符串函数。

为适配不同大小的字符串减少内存浪费，SDS 有多种头部：`sdshdr5`（仅用于内部某些场景，字符串键值对象主要用 `sdshdr8` 起步）、`sdshdr8`（头部 `len` 1B + `alloc` 1B + `flags` 1B = 3B，适合 ≤255B）、`sdshdr16`（头部 5B）、`sdshdr32`（头部 9B）、`sdshdr64`（头部 17B）。`len` 与 `alloc` 分开存储使得长度获取复杂度为 O(1)，也支持“先扣除 `alloc - len` 可用空间，不够再扩容”的免频繁重分配 `APPEND` 操作。

### 3. SDS 预分配（惰性空间释放与空间预分配）策略

当 SDS 扩容且新长度超过现有 `alloc` 时，Redis 不仅分配新长度，还会做预分配以减少连续追加时的内存重分配次数（经典策略在 sds.c 中延续至今）：

- 新长度小于 **1MB（`SDS_MAX_PREALLOC`）** 时，`alloc` 通常直接翻倍分配为新长度的 2 倍；
- 新长度大于等于 1MB 时，`alloc` 只额外多分配 **1MB** 空间，避免超大字符串每次翻倍导致内存翻倍浪费。

预分配后多余空间不会自动还给操作系统（即惰性释放），只有执行 `SDSTRIM`（内部使用）或删除重建等场景才收缩。这也是大 String 经多次覆盖缩短后 `MEMORY USAGE` 看起来偏大的原因（如 `GETSET`/`SETRANGE` 不会自动按新值收缩已有 SDS 容量，而普通 `SET` 会替换整个对象）。

### 4. String 的底层对象编码：int、embstr、raw

String 虽然是逻辑类型，但底层 `redisObject.encoding` 分三种：

- `int`：字符串内容能解析为 64 位有符号整数（`long` 范围）时，`ptr` 直接存整数值（8 字节），不分配 SDS。执行 `INCR/DECR` 也基于此操作；
- `embstr`：短字符串（非整数且长度 **≤44 字节**，Redis 3.2 起阈值）采用 `redisObject` 与 `sdshdr8` 一次连续内存分配（jemalloc 64 字节档位内），节省一次 malloc 并提升缓存命中；embstr 只读，原地修改（如 `APPEND`、`SETRANGE`）会转成 `raw`；
- `raw`：长度 >44 字节或从 embstr 转换而来，单独持有 SDS 指针，动态扩容。

## 关键对比或命令示例

| 项目 | 规格 / 行为 | 说明 |
| --- | --- | --- |
| String value 最大字节数 | 512MB = 536,870,912 B | 硬上限，二进制口径 |
| 编码阈值 | `int` 整数；`embstr` ≤44B；其余 `raw` | Redis 3.2+ embstr 阈值 44（更早版本为 39） |
| SDS 预分配阈值 | 1MB（1MB 内翻倍，之上每次 +1MB） | 减少连续 APPEND 重分配 |
| 命令复杂度特点 | `GET/SET` 主要按字节长度拷贝，`STRLEN` O(1) | 大 Value 单次网络与内存拷贝成本高 |

```bash
# 验证编码与最大边界（注意 45 字节触发 raw，44 字节保持 embstr）
redis-cli SET str:44 "12345678901234567890123456789012345678901234"
redis-cli OBJECT ENCODING str:44   # 输出 embstr

redis-cli SET int:1 "123456"
redis-cli OBJECT ENCODING int:1    # 输出 int

# 查看实际占用内存（含对象头与分配器开销）
redis-cli MEMORY USAGE str:44

# 制造/检查大 key 与字符串长度（STRLEN 返回字节数而非字符数）
redis-cli APPEND big:str "$(head -c 1048576 /dev/zero | tr '\0' 'a')"
redis-cli STRLEN big:str

# 查找大 key（redis-cli 自带采样扫描，不阻塞单个大 key 值读取）
redis-cli --bigkeys
```

## 面试高频追问与避坑点

1. **既然支持 512MB，是不是可以直接把图片或 PDF 存进 Redis String？** 技术上可以（二进制安全），但架构上强烈不建议。数百 MB 的对象写入会长时间占用网络带宽并推高复制流字节量，读取时触发大内存分配与拷贝，删除还会引起单线程卡顿；图片/文件应放对象存储，Redis 只存元数据或带短 TTL 的访问 URL。
2. **`GET` 一个 200MB 的 String 时，耗时主要花在哪里？** 主要不是查找（哈希表定位 O(1)），而是协议序列化拷贝、内核 socket 缓冲区到客户端网卡的传输、以及主线程同步写 socket（非阻塞写出缓冲积压时还会占用 `client-output-buffer-limit` 额度），期间可能挤占其他正常请求的响应时间。
3. **Value 缩短后 `MEMORY USAGE` 为什么没变小？** 对 SDS 原地修改（`SETRANGE`、`APPEND` 后再覆盖等）只改 `len` 不收缩 `alloc`；执行普通 `SET key newval` 会释放旧对象创建新对象从而重置容量。此外 jemalloc 内存碎片也可能使实际驻留内存高于逻辑长度。
4. **删除一个几十 MB 的大 String 也会阻塞吗？** 相比大 List/Hash（要逐个释放成千上万个元素），String 只有一块主数据内存释放，删除通常较快；但键名长、客户端输出缓冲大或频繁百万级大 key 删除时仍有开销，统一推荐 `UNLINK`（异步线程释放内存）替代 `DEL`。
5. **`SETRANGE` 从很大 offset 写入会发生什么？** 比如当前长度只有 10 字节却执行 `SETRANGE key 100000000 x`，Redis 会分配约 100MB 的空间并在中间填充大量 `\0` 零字节，极易瞬间撑大内存；业务上应把稀疏偏移存储改用 Bitmap 或分片 String 方案。
