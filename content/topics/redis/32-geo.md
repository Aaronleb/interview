---
title: "Redis 中的 Geo 数据结构是什么？"
order: 32
difficulty: "中等"
frequency: "中频"
summary: "解析 Geo 基于 ZSET 与 52 位 GeoHash 的实现本质、邻域网格查询原理，掌握 GEOSEARCH 与 6.2 命令演进。"
---

## 核心结论

Redis 的 **Geo 不是独立的底层数据类型**，而是基于 **Sorted Set（ZSET）** 的空间索引封装：`TYPE` 返回 `zset`，`member` 存位置名称/ID，`score` 存经纬度编码后的 **52 位整数 GeoHash**。借助 ZSET 跳表的有序 score 区间扫描，Redis 先快速圈出目标位置周围候选网格内的点，再精确计算球面距离做过滤。核心命令为 `GEOADD`、`GEODIST`、`GEOPOS`、`GEOHASH` 和查询主力 **`GEOSEARCH`**（Redis 6.2 起主推；旧命令 `GEORADIUS`、`GEORADIUSBYMEMBER` 从 6.2 起标记废弃）。典型应用：附近的人/门店、打车派单找最近司机、骑手位置追踪。注意参数顺序是**先经度、后纬度**，删除成员直接用 **`ZREM`**。

## 底层原理 / 机制

### 1. GeoHash 编码：二维变一维整数分数

GeoHash 的思想是“空间递归二分 + 经纬位交替穿插”：

1. 经度范围 `[-180°, 180°]`，纬度限制在 **`[-85.05112878°, 85.05112878°]`**（Web 墨卡托投影边界），超出范围 `GEOADD` 直接报错。
2. 从经度开始交替对经度区间、纬度区间二分：落在左/下记 0，右/上记 1，把每次结果按顺序拼成二进制位串。二维相邻区域共享的位前缀多，转成整数后数值也接近。
3. Redis 内部经度、纬度各取 **26 位**，交错拼成 **52 位无符号整数**作为 ZSET score。`2^52 ≈ 4.5×10^15` 小于 double 精确整数上限 `2^53 ≈ 9.007×10^15`，因此分数每一位都精确无损。

经度 26 位对应地面分辨率约 `40075016.68m / 2^26 ≈ 0.6m`，即定位理论精度约 **0.6 米**。`GEOHASH` 命令把它转成标准 Base32 字符串返回；官方文档注明因内部按 52 位编码，返回字符串末位可能与外部纯标准工具略有差异，属正常情况。

### 2. 边界问题与邻域网格搜索

GeoHash 的短板是**分格边界突变**：两个物理距离仅几米的点若恰好处在网格分界线两侧，高位前缀可能完全不同，在 ZSET score 上相隔很远。因此查“周围 3km”不能只扫描中心分数加减一个固定偏移。

Redis 内部处理流程：

1. 计算中心 GeoHash，找出所在网格及**周围相邻 8 个网格（9 宫格）**；
2. 将各网格换算为 ZSET **score min~max 区间**，用跳表捞出候选 member（约 O(log N + M)，无需全表扫描）；
3. 对候选点精确计算球面距离或判断是否落矩形内，**剔除方形网格角上超出圆半径的点**，再排序并截取 `COUNT`。

### 3. 统一查询命令 GEOSEARCH（Redis 6.2+）

- **圆心**：`FROMLONLAT lon lat` 指定经纬度，或 `FROMMEMBER member` 以已有成员位置为中心。
- **范围**：`BYRADIUS radius unit` 圆形，或 `BYBOX width height unit` 矩形（先宽后高）；`unit` 支持 `m`（默认）、`km`、`ft`、`mi`。
- **返回内容**：默认只返回 member 列表；`WITHDIST` 附距离（单位同查询单位），`WITHCOORD` 附经纬度，`WITHHASH` 附内部 52 位 score。
- **排序与截断**：`ASC`（由近到远）/`DESC`，`COUNT n` 最多返回 n 条；可追加 **`ANY`**（`COUNT n ANY`）——不加 `ANY` 会尽量找齐候选精确排序后取最近 n 个；加 `ANY` 凑够 n 条即提前停止返回，延迟更低但**不保证是最近的 n 个**，只适合泛推荐不适合精确就近派单。
- **`GEOSEARCHSTORE dest source ...`**：把结果写入目标 key（存为 ZSET；加 `STOREDIST` 则 score 存米制距离），方便缓存区域结果做二次处理。

### 4. 与 ZSET 的关系及增删细节

- `GEOADD key lon lat member ...` 支持批量；member 已存在时直接用新坐标覆盖（底层 `ZADD` 改 score），司机移动上报直接重复 `GEOADD` 即可。
- `GEODIST key m1 m2 [unit]` 算两点球面距离，member 不存在返回 nil；`GEOPOS` 批量取坐标，不存在的对应位置为 nil。
- 没有 `GEODEL` 命令，删除直接 **`ZREM key member`**；统计位置总数用 `ZCARD`，全量遍历用 `ZSCAN`（大 key 别用 `ZRANGE 0 -1` 一把拉完）。Geo 的持久化与主从同步也直接走 ZSET/String 通用的 RDB/AOF 机制。

## 关键对比或命令示例

| 命令 | 作用 | Redis 6.2 状态与备注 |
| --- | --- | --- |
| `GEOADD key lon lat member` | 添加/覆盖位置 | 先经度后纬度；纬度上限约 ±85.05° |
| `GEODIST key m1 m2 km` | 两点球面距离 | 默认单位 m，可选 km/ft/mi |
| `GEOPOS key member` | 查询经纬度 | 不存在返回 nil |
| `GEOHASH key member` | 返回 Base32 GeoHash 串 | 按内部 52 位编码转换 |
| `GEOSEARCH` | 圆/矩形统一搜索 | **6.2+ 推荐主力查询命令** |
| `GEORADIUS` / `GEORADIUSBYMEMBER` | 旧半径查询 | **6.2 起废弃（deprecated）**，仅兼容保留 |
| `ZREM` / `ZCARD` | 删除位置 / 统计总数 | 直接复用 ZSET 命令，无 GEODEL |

```bash
# 录入门店坐标（经度在前，纬度在后）
GEOADD shop:geo 116.397128 39.916527 "shop:tiananmen" \
                116.407526 39.904030 "shop:wangfujing" \
                116.321378 39.894912 "shop:xizhimen"

GEODIST shop:geo "shop:tiananmen" "shop:wangfujing" km
GEOPOS shop:geo "shop:tiananmen"

# 查天安门 3km 内最近 5 家门店，附距离和坐标
GEOSEARCH shop:geo FROMLONLAT 116.397128 39.916527 \
          BYRADIUS 3 km ASC COUNT 5 WITHDIST WITHCOORD

# 以某成员为中心查 5km x 5km 矩形
GEOSEARCH shop:geo FROMMEMBER "shop:tiananmen" BYBOX 5 5 km ASC

ZREM shop:geo "shop:xizhimen"
TYPE shop:geo    # -> zset
```

```python
# redis-py 客户端示例
r.geoadd("shop:geo", [116.397128, 39.916527, "shop:tiananmen",
                      116.407526, 39.904030, "shop:wangfujing"])
res = r.geosearch(
    "shop:geo", longitude=116.397128, latitude=39.916527,
    radius=3, unit="km", sort_order="ASC", count=5,
    withdist=True, withcoord=True,
)
dist_km = r.geodist("shop:geo", "shop:tiananmen", "shop:wangfujing", unit="km")
r.zrem("shop:geo", "shop:xizhimen")   # Geo 底层是 ZSET，删除用 zrem
```

## 面试高频追问与避坑点

1. **Geo 底层用的是 R-Tree 或四叉树吗？** 都不是，是 **ZSET 跳表 + 52 位 GeoHash 编码**，直接复用 ZSET 索引与持久化；局限是只支持圆形和矩形查询，不支持复杂多边形。
2. **经纬度顺序写反会发生什么？** `GEOADD` 参数是 `lon lat`。若把纬度 39.91 和经度 116.40 颠倒传成 `39.91 116.40`，纬度变成 116.40 超出 ±85.05° 会直接报 `ERR invalid longitude,latitude pair`；若两个数值都碰巧在合法范围内则不报错但坐标错位，查询结果全偏。开发和评审时优先核对参数顺序。
3. **`COUNT 10` 和 `COUNT 10 ANY` 怎么选？** 不带 `ANY` 会搜遍相关候选网格算出精确最近 10 个，延迟稍高但结果准；`COUNT 10 ANY` 凑够 10 个即返回，可能跳过更近但位于后续网格的点。“附近随便看看”可用 `ANY` 降负载，“就近派单给最近司机”绝不能加 `ANY`。
4. **海量司机高频上报位置怎么优化？** 只保留“在线可接单”司机、下线即 `ZREM`；按移动距离阈值（如超 30 米）上报减少无效写；超大热点城市可按行政区拆多个 Geo key 分散 slot，查询时并发查周边 2–3 个 key 在应用层归并。
5. **`GEODIST` 算的距离为什么和地图 App 显示的驾车距离不同？** Redis Geo 用理想球面模型计算**两点间球面大圆距离（直线球面距离）**，与地图软件的椭球模型有千分之几微小差异，更不是考虑道路路网、红绿灯的导航里程。做“附近 N 公里筛选”足够准确，但导航里程和 ETA 必须调高德/百度等地图服务接口。
