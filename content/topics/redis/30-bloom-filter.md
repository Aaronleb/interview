---
title: "如何使用 Redis 快速实现布隆过滤器？"
order: 30
difficulty: "中等"
frequency: "中频"
summary: "对比 RedisBloom 模块、原生 BitMap+Lua 与 Redisson 实现布隆过滤器，掌握容量计算、误判率与维护要点。"
---

## 核心结论

布隆过滤器（Bloom Filter）是用极小内存判断“**某元素一定不存在，或可能存在**”的概率型结构，常用于在缓存和 DB 前拦截不存在的 ID 防穿透。Redis 里有三种实现：

1. **RedisBloom 模块（属 Redis Stack）**：用 `BF.RESERVE`、`BF.ADD`、`BF.EXISTS` 等命令。**开源版 Redis 6/7 核心本身不带 `BF.*` 命令**，未装模块执行会报 `unknown command`。
2. **原生 BitMap（`SETBIT`/`GETBIT`）+ Lua**：在 m 个比特位上映射 k 个哈希位置，任何纯净 Redis 都能跑。
3. **Redisson `RBloomFilter`**：Java 客户端封装，底层同样是 Redis BitMap。

核心特性：**有误判（假阳性）无漏判、不支持直接删单元素、容量需提前规划**。

## 底层原理 / 机制

### 1. 位数组与 k 个哈希函数

底层是长度为 `m` 的 bit 数组（初始全 0）加 `k` 个独立哈希函数：

- **插入 x**：算出 k 个位置 `p1...pk`（范围 `0 ~ m-1`），对应 bit 全置 1。不同元素的位可以重叠，重复添加幂等。
- **查询 y**：算出 k 个位置查 bit，**只要有任一位是 0，则 y 一定没被添加过**；若 k 位全为 1，只能说 y **可能存在**——因为这些 1 可能是其他若干元素碰巧叠加置上的（假阳性）。

**为什么不能删除**：把 x 对应的位清 0 时，这些位可能也是另一个已存在元素 y 的映射位，清零会让 y 查询时看到 0，产生假阴性破坏结构承诺。必须支持删除时可改用**计数布隆过滤器**（每格存计数器，删除减 1，内存大数倍且需防溢出）或 **RedisBloom 布谷鸟过滤器（`CF.*`，支持 `CF.DEL`，但容量满踢桶可能失败）**。

### 2. 容量与误判率计算

设预计插入 `n` 个元素、期望误判率 `p`，则：

- 位数 `m = -(n * ln p) / (ln 2)^2`（每个元素约需 `-1.44 * ln p` 个 bit）；
- 最优哈希次数 `k = (m / n) * ln 2`，近似误判率公式 `p ≈ (1 - e^(-k*n/m))^k`。

经验值：**误判率 `p = 1%` 时每元素约需 9.585 bit（约 1.2 字节），最优 `k ≈ 7`**。1000 万个商品 ID 用布隆过滤器只需约 12MB；若用 Redis Set 存 1000 万个字符串 ID（含 dictEntry、SDS 等开销）往往要几百 MB 甚至近 1GB。注意：若实际插入量超过预设 `n`（非扩展模式），位 1 密度饱和，误判率会急剧恶化，因此规划容量需留余量。

### 3. 三种实现的关键细节

- **RedisBloom 模块**：服务端 C 实现性能最好。`BF.RESERVE key error_rate capacity` 建过滤器（可带 `EXPANSION` 指定子过滤器扩展倍数；若指定 `NONSCALING` 则容量满拒绝继续插入报错）。批量插入用 `BF.MADD` 或 `BF.INSERT`；查询用 `BF.EXISTS` 或批量 `BF.MEXISTS`；`BF.INFO` 看容量与已插入数量。RDB/AOF 支持持久化。
- **原生 BitMap + Lua**：单 BitMap 上限 `2^32` bit（512MB String 上限）。用 **Kirsch–Mitzenmacher 双重哈希** `h_i(x) = (h1(x) + i*h2(x)) mod m` 两次哈希即可推出 k 个位置，省去在 Lua 跑重型哈希的开销。写入把 k 次 `SETBIT` 放进一段 Lua 原子执行；只读查询可用 `EVAL_RO`（Redis 7+）在只读副本分流。重建时先写新 key 再 `RENAME` 原子切换。
- **Redisson `RBloomFilter`**：`RBloomFilter<String> bf = redisson.getBloomFilter("bf:user"); bf.tryInit(10000000L, 0.01);` 后直接用 `add`/`contains`。注意 `tryInit` 仅首次生效，**改参数重复调用不会重建**，调整容量需换 key 或先删旧结构。

### 4. 生产同步与重建策略

新增合法 ID 在 DB 事务提交后同步 `BF.ADD` 或经 binlog/MQ 异步写入。因普通布隆无法可靠单删，需清理下架数据时采用**全量重建 + 原子切换**：定时任务把 MySQL 有效 ID 灌入 `bloom:user:new`，完成后原子切换读取 key（或 `RENAME` 覆盖），业务无感且结构干净。

## 关键对比或命令示例

| 方案 | 依赖 | 核心命令/API | 优点 | 局限 |
| --- | --- | --- | --- | --- |
| RedisBloom | 需装 RedisBloom 模块 | `BF.RESERVE`、`BF.ADD`、`BF.MEXISTS` | 原生 C 实现最快、支持多元素与扩展配置 | 纯净开源 Redis 默认无此模块 |
| 原生 BitMap + Lua | 任意 Redis 6/7 | `SETBIT`/`GETBIT` + Lua | 零模块依赖、完全可控 | 自维护哈希/扩容，删除麻烦 |
| Redisson RBloomFilter | Java + Redisson | `tryInit`/`add`/`contains` | Java 开箱即用、无需装服务端模块 | 底层 k 次 GETBIT，删除受限 |
| 布谷鸟过滤器（CF.*） | RedisBloom 模块 | `CF.ADD`、`CF.EXISTS`、`CF.DEL` | 支持删除元素 | 容量满插入可能失败、有踢桶开销 |

```bash
# 方式一：RedisBloom 命令（需服务端已加载模块）
BF.RESERVE bloom:product 0.01 10000000
BF.ADD bloom:product 10086          # 返回 1 表示本次改变了位状态；0 表示对应位此前已全 1
BF.MADD bloom:product 10087 10088
BF.EXISTS bloom:product 999999999   # 0 = 一定不存在；1 = 可能存在
BF.MEXISTS bloom:product 10086 999999999
BF.INFO bloom:product

# 原生位图基础命令
SETBIT bf:bitmap:0 12345678 1
GETBIT bf:bitmap:0 12345678
```

```lua
-- 方式二：原生 BitMap 布隆过滤器查询脚本（k 次哈希用双重哈希公式推导）
-- KEYS[1] 位图 key；ARGV[1] 元素；ARGV[2] 位数 m；ARGV[3] 哈希次数 k
-- 返回 1 表示可能存在，返回 0 表示一定不存在
local data, m, k = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local h1, h2 = 5381, 52711
for i = 1, #data do
    local b = string.byte(data, i)
    h1 = (h1 * 33 + b) % 2147483647
    h2 = (h2 * 31 + b + i) % 2147483646 + 1
end
for i = 0, k - 1 do
    if redis.call("GETBIT", KEYS[1], (h1 + i * h2) % m) == 0 then
        return 0
    end
end
return 1
```

## 面试高频追问与避坑点

1. **为什么布隆过滤器“判不存在”绝对可信，“判存在”却可能骗人？** 元素插入时把 k 个位都置 1 后，同一元素再查这 k 个位必然都是 1（前提是不被别人删改或清 0），所以“有一位是 0”就能铁证它没插入过。而全 1 可能是其他多个元素共同置出来的组合，因此全 1 存在假阳性。防穿透时 1% 漏网误判最终去 DB 查一次空结果，不会出错。
2. **业务删了商品，布隆过滤器怎么删？** 普通布隆不能单删。删除很少的场景可以让已删 ID 留在里面（仅多放行一次查空库，无害）；删除频繁或要求回收误判时，用支持删除的布谷鸟过滤器 `CF.DEL`，或者定期按存活数据全量重建新过滤器并原子切换。
3. **用布隆过滤器防穿透，会不会把刚入库的新数据误拦（假阴性）？** 算法本身对已写入元素不漏判，但**工程上异步同步延迟或双写失败**会让新入库数据还没进过滤器就被判“不存在”拦截！对策：写库成功后先同步写布隆过滤器（或本地事务消息可靠投递），或对刚写入几分钟内的新 ID 加一个短 TTL 旁路 Set/缓存做兜底放行，兼顾防穿透与新数据立即可见。
4. **查布隆过滤器本身也是一次 Redis 请求，有什么意义？** 它只是一次亚毫秒纯内存位检查，判“不存在”即终止流程，省掉了昂贵的 DB 连接与回表查询，也避免海量垃圾 ID 写空值缓存挤爆 Redis 内存。极致场景还可在应用本地放只读布隆副本先挡一道。
5. **原生 BitMap 位偏移 `pos` 有没有限制？** `SETBIT`/`GETBIT` offset 范围是 `0 ~ 2^32-1`（最大 512MB 位图），超出报 `ERR bit offset is not an integer or out of range`，计算 `m` 时需保证不超上限。
