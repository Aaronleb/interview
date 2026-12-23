---
title: "MySQL 中 DATETIME 和 TIMESTAMP 类型的区别是什么？"
order: 52
difficulty: "简单"
frequency: "高频"
summary: "从时区转换、取值范围（2038 年问题）、存储字节数与自动初始化特性全面对比。"
---

## 核心结论

两者最核心的区别是**“是否受时区影响”和“存储时间范围”**：`TIMESTAMP` 存的是** UTC 时间戳**，写入时把会话时区时间转成 UTC 存储，读取时再按当前会话时区转回本地时间显示，因此跨时区展示会自动换算，但它的取值范围只有 **1970-01-01 00:00:01 UTC 到 2038-01-19 03:14:07 UTC**（存在经典的 **2038 年问题**），基础存储占 **4 字节**；`DATETIME` 存的是**字面日期时间**（年月日时分秒），不做任何时区转换，写进去什么读出来就是什么，范围从 **1000-01-01 00:00:00 到 9999-12-31 23:59:59**，基础存储占 **5 字节**。简单选型原则：**业务时间会跨时区（如国际化产品的订单创建时间、App 全球用户事件时间）优先 TIMESTAMP；范围超大（如历史档案、出生日期、远期预约）或希望时间值本身固定不随服务器时区漂移的用 DATETIME**（很多团队为避开 2038 问题和对时区配置敏感，全库统一用 DATETIME，由应用层统一传北京时间字符串）。

## 底层原理 / 机制

### 1. 时区转换机制（最容易踩坑的地方）

- **DATETIME**：MySQL 直接按 YYYY-MM-DD HH:MM:SS 原样存二进制编码（日期和时间拆分为整数位编码），**完全不理解也不关心时区**。比如会话时区 `+08:00` 写入 `'2026-12-23 12:00:00'`，之后把 `time_zone` 改成 `+00:00` 再查，读出来还是 `'2026-12-23 12:00:00'`。
- **TIMESTAMP**：底层存的是一个**距 1970-01-01 00:00:00 UTC 的秒数差值**（整型秒）。写入时 MySQL 先读取会话变量 `time_zone`（默认跟随全局 `system_time_zone` / `SYSTEM` 或配置偏移量），把字面时间从当前会话时区换算成 UTC 再存；读取时按**查询当前时刻的连接时区**把 UTC 秒数换算成本地时间字符串。
- **跨时区实战坑**：某条 TIMESTAMP 记录在北京时间 `12:00` 写入，存的是对应 UTC `04:00`；若夏令时规则变化（中国目前无夏令时，但欧美有）或 DBA 改了服务器 `time_zone` 配置，不同时区的连接查出来的字面时间不同。反过来，如果应用服务器与 DB 会话时区不一致（例如 JDBC 连接串没指定 `serverTimezone` 或连接默认 `time_zone` 不对），TIMESTAMP 存进去就会偏 8 小时。DATETIME 只要应用和 DB 约定传同一时区的字符串就不会有偏差，但一旦换时区解释历史数据则需要业务层自行换算。
- **TIMESTAMP 的隐式时区转换也影响索引比较**：比较 TIMESTAMP 列与字面时间字符串时，字面量也会按会话时区解释，正常走索引没有问题；但若对 TIMESTAMP 列套 `CONVERT_TZ()` 等函数，索引会失效。

### 2. 存储空间与小数秒精度（MySQL 5.6.4+）

两者都支持 0~6 位小数秒（微秒精度），如 `DATETIME(6)`、`TIMESTAMP(3)`，额外字节数规则相同：

| 小数秒精度位数（fsp） | 额外占用字节数 |
| --- | --- |
| 0（无小数） | 0 字节 |
| 1 ~ 2 | 1 字节 |
| 3 ~ 4 | 2 字节 |
| 5 ~ 6 | 3 字节 |

基础部分 `DATETIME` 为 5 字节、`TIMESTAMP` 为 4 字节（早期 MySQL 5.6.4 之前 DATETIME 固定 8 字节、TIMESTAMP 4 字节）。所以在高频大表上，`DATETIME` 平均每行比 `TIMESTAMP` 多 1 字节（算上 InnoDB 页内记录头开销，这 1 字节在二级索引页行密度上影响极小，选型时不该因为 1 字节空间差异而硬用 TIMESTAMP，准确性和业务语义远比这 1 字节重要）。

### 3. 2038 年问题与取值边界

- `TIMESTAMP` 最大值是 UTC `'2038-01-19 03:14:07'`，对应 32 位有符号整数最大秒数 `2147483647`（2^31 - 1）。到 2038-01-19 03:14:08 UTC 之后就会溢出（32 位 signed time_t 翻转成负数回到 1901 年）。这是操作系统和数据库 32 位时间戳历史遗留问题。插入超出此范围（例如 `'2040-01-01 00:00:00'`）的值会报 `Incorrect DATETIME/TIMESTAMP value`（错误码 1292）或越界错误。对于带小数秒精度的 `TIMESTAMP(fsp)`，上限对应的最后一秒为 `2038-01-19 03:14:07` UTC（含小数部分上限为 `2038-01-19 03:14:07.999999` UTC），工程上记住“2038-01-19 03:14:07 即天花板”即可。
- `DATETIME` 支持 `'1000-01-01 00:00:00'` 到 `'9999-12-31 23:59:59'`，对生产日期、生日、合同有效期、百年企业级系统毫无压力。

### 4. 自动初始化与自动更新（`DEFAULT CURRENT_TIMESTAMP`）

很多人误以为只有 TIMESTAMP 支持自动填充当前时间——**从 MySQL 5.6.5 开始，DATETIME 和 TIMESTAMP 都支持 `DEFAULT CURRENT_TIMESTAMP` 和 `ON UPDATE CURRENT_TIMESTAMP`**。5.6.5 之前确实只有 TIMESTAMP 可以自动初始化，这也是旧资料造成认知偏差的原因。

另外，TIMESTAMP 还受系统参数 **`explicit_defaults_for_timestamp`** 影响（该参数用于兼容/废弃旧版非标准行为）：

- 当该参数为 **OFF**（传统模式）：表中**第一个**未显式声明 `NOT NULL` 且无 `DEFAULT` 的 TIMESTAMP 列，会自动隐式加上 `DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`；且向允许 NULL 的 TIMESTAMP 列插入 `NULL` 时，MySQL 不会存 NULL，而是**自动改成当前时间戳**！
- 当该参数为 **ON**（标准行为）：TIMESTAMP 列不再有任何特殊隐式默认值魔法，和 DATETIME 一样，声明 `NOT NULL` 就是拒绝 NULL，想默认当前时间必须显式写 `DEFAULT CURRENT_TIMESTAMP`。
- 显式把列定义为 `TIMESTAMP NULL` 时，无论参数如何，`NULL` 都可以正常插入（因为显式指定了 NULL 属性）。**避坑建议：永远显式写全 `NULL/NOT NULL` 和 `DEFAULT` 子句，不依赖隐式规则。**

## 关键对比或 SQL 示例

| 对比维度 | DATETIME | TIMESTAMP |
| --- | --- | --- |
| 本质含义 | 字面日历时间（年月日时分秒） | UTC 秒数偏移量（时间点） |
| 是否随 `time_zone` 转换 | 否，原样存取 | 是，写入转 UTC、读取转会话时区 |
| 取值范围 | 1000-01-01 00:00:00 ~ 9999-12-31 23:59:59 | 1970-01-01 00:00:01 UTC ~ 2038-01-19 03:14:07 UTC |
| 2038 年溢出问题 | 无 | 有（32 位有符号秒数上限） |
| 基础存储空间 | 5 字节 | 4 字节 |
| 小数秒精度 | 支持 0~6 位（额外 0~3 字节） | 支持 0~6 位（额外 0~3 字节） |
| 自动初始化/更新 | 5.6.5+ 支持 `DEFAULT CURRENT_TIMESTAMP` / `ON UPDATE CURRENT_TIMESTAMP` | 支持；旧参数模式下首列还有隐式默认规则 |
| 索引效率 | 两者都是定长数值类编码，范围扫描与排序效率基本相当 | 同左 |

```sql
-- 建表：两者都支持显式默认当前时间与自动更新（MySQL 5.6.5+）
CREATE TABLE t_time (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    created_dt DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    updated_dt DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    created_ts TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
    updated_ts TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);

-- 验证时区差异：插入同一个字面时间，切换会话时区后读取
SET time_zone = '+08:00';
INSERT INTO t_time (created_dt, created_ts) VALUES ('2026-12-23 12:00:00', '2026-12-23 12:00:00');
SELECT created_dt, created_ts FROM t_time ORDER BY id DESC LIMIT 1;

SET time_zone = '+00:00';
SELECT created_dt, created_ts FROM t_time ORDER BY id DESC LIMIT 1;
-- created_dt 仍为 12:00:00；created_ts 变为 04:00:00（同一 UTC 时刻在不同时区的显示）

-- 查看与修改时区及 explicit_defaults_for_timestamp 参数
SHOW VARIABLES LIKE 'time_zone';
SHOW VARIABLES LIKE 'explicit_defaults_for_timestamp';
SET GLOBAL time_zone = '+08:00';  -- 只影响新建立的连接；已有连接需 SET SESSION time_zone = '+08:00';

-- 时区转换函数（注意：对索引列直接套函数会导致索引失效）
SELECT CONVERT_TZ('2026-12-23 12:00:00', '+08:00', '+00:00');
```

## 面试高频追问与避坑点

1. **为什么我把服务器系统时区从 UTC 改成了北京时间，历史 DATETIME 没变，TIMESTAMP 显示变了？** 如果改的是“系统时区”且数据库 `time_zone` 设置的是 `SYSTEM`（默认就是 SYSTEM），那么连接的默认会话时区会跟着系统走。DATETIME 存的是字面值所以显示不变；TIMESTAMP 存的是 UTC 秒数，按新会话时区重新换算显示，字面时间自然跟着变了（但对真实“时刻”来说它其实没变，反而是修正了时区表达）。如果 DBA 在 `my.cnf` 里写死了 `default-time-zone = '+08:00'`，系统时区改动则不会影响会话时区。
2. **JDBC / MyBatis 项目里用 DATETIME 和 TIMESTAMP 要配 `serverTimezone` 吗？** 建议显式在 JDBC URL 配置 `serverTimezone=Asia/Shanghai`（或使用连接初始化 SQL 设置 `time_zone='+08:00'`）。尤其是新版 Connector/J（8.0+）默认时区探测可能与服务器不一致，用 `java.util.Date` / `LocalDateTime` 读写 TIMESTAMP 时若客户端和会话时区不一致，最容易出现保存后查出来差 8 小时的问题。用 `LocalDateTime` 映射 DATETIME 配合统一时区约定，通常最省心。
3. **什么场景绝对不能用 TIMESTAMP？** 需要存 2038 年之后的未来时间（如长期债券到期日、世纪预约、远期合同）、1970 年之前的历史时间（如历史人物的生日、历史事件），或者业务要求“时间字符串本身永不因时区配置改变而改变”的固定时刻，这些场景必须用 DATETIME。
4. **`ON UPDATE CURRENT_TIMESTAMP` 一定会在每次 UPDATE 时刷新吗？** 不一定！如果 UPDATE 语句**没有改变该行任何列的实际值**（即新旧值完全相同），InnoDB 认为该行未发生变更，`ON UPDATE CURRENT_TIMESTAMP` **不会触发更新**；但如果 UPDATE 显式修改了其他值，它会自动更新为当前时间（如果该列在 UPDATE 语句里被显式赋了值，则以显式赋值为准）。需要显式更新时间时可写 `SET col = CURRENT_TIMESTAMP`。
5. **存 Unix 时间戳（整数秒或毫秒）用 BIGINT 对比 DATETIME/TIMESTAMP 怎么样？** 存 BIGINT 毫秒/秒时间戳完全不涉及时区和 2038 问题（64 位整数），应用计算方便，缺点是 SQL 里可读性差、直接用 SQL 按日期范围筛选需要 `FROM_UNIXTIME()` 或人工换算，且无法直接利用 DATETIME 丰富的日期函数。如果选整数方案，团队必须在“统一秒还是毫秒”上强约束（`TIMESTAMP` 只有 4 字节，而用 BIGINT 存毫秒要 8 字节）。
