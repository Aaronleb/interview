---
title: "如何使用 Redis 快速实现排行榜？"
order: 29
difficulty: "中等"
frequency: "高频"
summary: "利用 ZSET 跳表与哈希结构实现实时排行榜，掌握同分复合分数设计、排名分页与多周期榜单方案。"
---

## 核心结论

Redis 排行榜首选 **Sorted Set（ZSET）**：`member` 存用户 ID，`score` 存积分/热度。ZSET 内部数据量大时采用**跳表（skiplist）+ 哈希表（dict）**，天然按 score 排序，加分/改分 O(log N)，查前 N 名或查某人名次接近 O(log N + M)。核心命令：`ZADD` 设置/覆盖分数、`ZINCRBY` 原子加分、`ZREVRANGE`（或 Redis 6.2+ 统一用 `ZRANGE ... REV`）取高分榜、`ZREVRANK` 查名次。面试必答深水区：**score 相同时默认按 member 字典序排**，若业务要求“同分先到者靠前”，需设计不超出 double 整数精度上限的复合 score；同时还要考虑深分页、周/月榜切换与数据持久化重建。

## 底层原理 / 机制

### 1. ZSET 底层编码与查询效率

ZSET 同时维护两份索引：**dict（哈希表）**负责 O(1) 查分与定位改分；**skiplist（跳表）**按 `(score, member)` 排序，靠节点 `span`（跨度）指针以平均 O(log N) 定位名次与范围边界。

编码阈值：元素少且短小时用紧凑列表编码（Redis 7.0 前为 `ziplist`，**7.0 起改为 `listpack`**），受 `zset-max-listpack-entries`（默认 128）和 `zset-max-listpack-value`（默认 64 字节）控制；超限自动转为 `skiplist` 编码。百万级榜单必然是 skiplist，但要严禁 `ZRANGE rank 0 -1` 一次拉出全量成员阻塞 Redis 主线程，只取 Top N 或分页区间。

### 2. 同分规则与复合 score 设计

ZSET 先按 score 数值升序排，**score 相同时按 member 字符串的二进制字典序升序排**。因此用逆序命令（`ZREVRANGE`/`REV`）取榜时，同分下 member 字典序大的反而靠前（如字符串 `"99"` 排在 `"100"` 前），通常不符合业务预期。

实现“同分先达成者靠前”常用**复合 score**：注意 ZSET 的 score 是 IEEE 754 double，整数精确上限为 `2^53 - 1`（约 `9.007×10^15`），**不能直接用“积分 × 10^13 + 13 位毫秒时间戳”**（轻松超 `10^16` 丢精度）。安全公式示例：

`compositeScore = points * 10^10 - elapsedSeconds`（其中 `elapsedSeconds = nowSec - activityStartSec` 为活动开始后的秒数，远小于 `10^10`）。当整数积分 `points` 不超过 80 万时，乘积最大 `8×10^15 < 9.007×10^15`，仍在 double 精确整数范围内。同分情况下越早达成 `elapsedSeconds` 越小，减去的值越小，复合 score 越大，`REV` 查询自然越靠前。若希望“每次加分只更新时间项、达到新积分再刷新时间”，可用 Lua 脚本或额外 Hash 记录该积分段首次达成秒数后重算 `ZADD`（纯数值累加无时间因子时直接用 `ZINCRBY` 最省事）。

### 3. 分页、名次统计与多周期榜单

- **查排名**：`ZREVRANK` 返回 0 起的下标，展示需 `+1`；成员不在榜返回 nil。批量查分用 `ZMSCORE`（6.2+）减少往返。
- **分页**：第 `p` 页每页 `size` 条用 `ZRANGE rank (p-1)*size p*size-1 REV WITHSCORES`。跳表能按 span 跳到附近，但仍需顺序跨过分页偏移节点，**深分页（如第 10 万页）成本随 offset 上升**。建议限制最大翻页深度、用游标（拿上一页末位分数 `ZRANGE key maxScore minScore BYSCORE REV LIMIT 0 size`）或对固定 Top 100/1000 结果直接缓存到 String/本地缓存。
- **“我超过了多少人”**：总人数 `total = ZCARD`，名次下标 `r = ZREVRANK`，超过人数即 `total - r - 1`；按分数段统计人数用 `ZCOUNT key 500 +inf`。
- **日/周/月榜**：key 按周期命名如 `rank:daily:20261223`，加分时同时 `ZINCRBY` 日榜、周榜、总榜（放一段 Lua 里原子执行更佳），日/周榜设略长于周期的 TTL（如多留 7 天供查看历史）。跨榜聚合可用 `ZUNIONSTORE`，但全量聚合大榜成本高，实时场景优先增量双写。

## 关键对比或命令示例

| 需求 | 命令（Redis 6/7） | 平均复杂度 | 备注 |
| --- | --- | --- | --- |
| 初始化/覆盖分数 | `ZADD rank 100 uid:1001` | O(log N) | 同 member 已存在则直接覆盖 score |
| 原子加分 | `ZINCRBY rank 10 uid:1001` | O(log N) | 并发安全，无需先 GET 再 SET |
| 高分前 10 名 | `ZRANGE rank 0 9 REV WITHSCORES` | O(log N + 10) | 等价旧写法 `ZREVRANGE` |
| 我的名次 | `ZREVRANK rank uid:1001` | O(log N) | 返回 0 起下标，展示 +1 |
| 指定分数段逆序查 | `ZRANGE rank 500 +inf BYSCORE REV` | O(log N + M) | 6.2 起统一 ZRANGE 语法 |
| 统计 ≥ 某分人数 | `ZCOUNT rank 500 +inf` | O(log N) | 常用于段位分布 |

```bash
ZADD game:rank 100 "u:1001" 95 "u:1002" 120 "u:1003"
ZINCRBY game:rank 30 "u:1002"              # u:1002 变为 125
ZRANGE game:rank 0 1 REV WITHSCORES        # 返回 u:1002(125)、u:1003(120)
ZREVRANK game:rank "u:1001"                # 返回 2（第 3 名）
ZMSCORE game:rank "u:1001" "u:9999"        # 批量查分，不存在返回 nil
ZCARD game:rank                            # 榜单总人数 3
```

```lua
-- 复合 score 原子加分：同分保留首次达成当前积分的时间，且避免浮点精度溢出
-- KEYS[1]=ZSET 榜单, KEYS[2]=Hash 达成时间记录；ARGV[1]=uid, ARGV[2]=加分增量, ARGV[3]=当前秒, ARGV[4]=活动起始秒
local uid, inc = ARGV[1], tonumber(ARGV[2])
local nowSec, startSec = tonumber(ARGV[3]), tonumber(ARGV[4])
local base = 10000000000
local oldComp = tonumber(redis.call("ZSCORE", KEYS[1], uid) or "0")
local newPoints = math.floor(oldComp / base) + inc
local tkey = uid .. ":" .. newPoints
local reachSec = redis.call("HGET", KEYS[2], tkey)
if not reachSec then
    reachSec = nowSec - startSec
    redis.call("HSET", KEYS[2], tkey, reachSec)
end
local comp = newPoints * base - tonumber(reachSec)
redis.call("ZADD", KEYS[1], comp, uid)
return {newPoints, comp}
```

## 面试高频追问与避坑点

1. **ZSET 的 score 用浮点数存，精度上限是多少？** IEEE 754 double 精确整数上限是 `2^53 - 1`（约 9.007×10^15）。普通积分直接用完全够；但把“积分 + 毫秒时间戳”拼成超大整数 score 时极易超精度导致低位舍入、同分乱序，必须控制乘数或改用 Hash 存时间 + 应用层排序。
2. **`ZADD` 和 `ZINCRBY` 并发加分该用哪个？** 纯数值累加一律用 `ZINCRBY`，它原子读改写且不用管旧分。若用应用层“`ZSCORE` 读出 → 加 N → `ZADD` 写回”三步，高并发下会发生丢失更新（两个请求读到同一个旧分，后写覆盖先写）；若必须复合算分再写回，就把逻辑放进 Lua 脚本保证服务端原子执行。
3. **排行榜存 Redis，宕机数据丢了怎么办？** ZSET 是内存数据，即使开主从也有异步复制丢数窗口。生产中积分通常以 MySQL 积分流水/订单为权威账本，Redis 只做实时加速榜：开启 AOF（everysec）与主从降低丢失概率，极端故障时通过后台任务扫 DB 流水批量 `ZADD` 重建榜单。
4. **千万级榜单为什么要限制深翻页？** 跳表虽有 span 加速，跨过 offset 后的候选节点仍需沿链表逐个跳过，页码越深扫描成本越高。App 通常只展示前几百名，更深需求提供“我的排名 + 我前后几名”（以我的下标 `r` 取 `[r-5, r+4]`）体验更好。
5. **好友排行榜也建 ZSET 吗？** 不要给每个用户维护一个全量好友 ZSET 并每次互相同步（写放大和 key 数量爆炸）。好友数一般几十到几百，可以查全量总榜用 `ZMSCORE` 批量拿这些好友的分数，在应用内存里排序（几百个元素排序微秒级完成），既简单又不产生大量冗余 key。
