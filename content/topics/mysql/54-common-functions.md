---
title: "在 MySQL 中，你使用过哪些函数？"
order: 54
difficulty: "简单"
frequency: "中频"
summary: "按字符串、日期、数值、条件聚合、JSON 与窗口函数分类盘点常用函数及 NULL 与索引陷阱。"
---

## 核心结论

回答这类题切忌零散背函数名，应该**按业务场景分类，每类挑 2~4 个核心函数说出具体用途，并主动带出 1~2 个生产踩坑点**（这是和背八股选手拉开差距的关键）。面试官真正想考察的是：你是否用 SQL 在库里直接完成过数据加工，以及你是否知道**对索引列套函数会导致索引失效、NULL 传播会让计算结果整行变 NULL、聚合查询受 `ONLY_FULL_GROUP_BY` 约束、无界窗口与 GROUP_CONCAT 长度截断**等实战细节。核心分类包括：**字符串函数**（`CONCAT`、`SUBSTRING`、`LENGTH` vs `CHAR_LENGTH`、`REPLACE`）、**日期时间函数**（`NOW`、`DATE_FORMAT`、`DATEDIFF`、`DATE_ADD/SUB`、`TIMESTAMPDIFF`）、**数值函数**（`ROUND`、`CEILING`、`FLOOR`）、**条件函数**（`IF`、`IFNULL`/`COALESCE`、`CASE WHEN`）、**聚合函数**（`COUNT` 各变体、`SUM`、`GROUP_CONCAT`）、**JSON 函数**（`JSON_EXTRACT` 或 `->>`）以及 MySQL 8.0 的**窗口函数**（`ROW_NUMBER()`、`RANK()`、`DENSE_RANK()`）。

## 底层原理 / 机制

### 1. 字符串函数（处理文本清洗与拼接）

- `CONCAT(str1, str2, ...)`：拼接字符串。**最大坑：只要有一个参数为 `NULL`，整个结果就是 `NULL`！** 拼接可能为空的字段（如中间名、备注、手机尾号）时，应先包一层 `IFNULL(col, '')` 或使用 `CONCAT_WS`。
- `CONCAT_WS(separator, str1, str2, ...)`：带分隔符拼接（With Separator）。注意它的 NULL 规则与 `CONCAT` **正好相反**：**自动跳过为 NULL 的参数**（但分隔符本身为 NULL 则整体为 NULL）。比如拼接省市区 `CONCAT_WS('-', province, city, district)`，某区为 NULL 时不会出现多余的分隔符。
- `CHAR_LENGTH(str)` vs `LENGTH(str)`：**`CHAR_LENGTH` 返回字符数**（一个汉字算 1 个字符），**`LENGTH` 返回字节数**（utf8mb4 下一个汉字通常 3 字节，生僻 emoji 4 字节）。按数据库字段 `VARCHAR(50)` 限制算长度时应看字符数，而不是字节数。
- `SUBSTRING(str, pos, len)`（或 `SUBSTR`）：MySQL 下标**从 1 开始**（和 Java/Python 从 0 开始不同），也支持负数下标从字符串末尾往前取（如 `SUBSTRING('abcdef', -3)` 返回 `'def'`）。
- 其他高频：`REPLACE(str, from, to)` 全替换、`TRIM` / `LTRIM` / `RTRIM` 去空格、`LEFT(str, n)` / `RIGHT(str, n)`、`UPPER` / `LOWER`、`INSTR(str, substr)` 或 `LOCATE(substr, str)` 查位置、`FORMAT(num, 2)` 格式化千分位小数（返回字符串，且受 locale 影响千分位符，不建议直接当金额存储计算用）。

### 2. 日期与时间函数

- 当前时间：`NOW()` / `CURRENT_TIMESTAMP`（带日期时间的当前时刻，返回 DATETIME；`NOW(3)` 可带毫秒）vs `CURDATE()`（只返回年月日 `YYYY-MM-DD`）vs `CURTIME()`（只返回时分秒）。`SYSDATE()` 与 `NOW()` 的区别：`NOW()` 返回语句开始执行时的固定时间戳，同一语句多次调用结果一致；`SYSDATE()` 返回函数被调用那一刻的真实时间（复制到从库若按 statement 格式记录可能有微秒差异风险）。
- `DATE_FORMAT(date, format)`：把日期格式化成字符串，如 `DATE_FORMAT(create_time, '%Y-%m-%d')`、`'%Y-%m'` 按月统计订单量必用。
- `STR_TO_DATE(str, format)`：把字符串解析成日期（`DATE_FORMAT` 的逆操作），如 `STR_TO_DATE('20261223', '%Y%m%d')`；格式不匹配返回 NULL 并产生 warning。
- `DATEDIFF(expr1, expr2)`：计算两个日期相差天数（`expr1 - expr2`），**只看日期部分忽略时分秒**！例如 `'2026-12-23 00:01:00'` 和 `'2026-12-22 23:59:00'` 相差 1 天，而实际只差 2 分钟。要算精确小时/分钟/秒差用 `TIMESTAMPDIFF(unit, begin, end)`（支持 `SECOND`、`MINUTE`、`HOUR`、`DAY`、`MONTH`、`YEAR`，单位写常量字符串不用引号）。
- `DATE_ADD(date, INTERVAL expr unit)` / `DATE_SUB`：日期加减，如 `DATE_ADD(NOW(), INTERVAL 7 DAY)`、`DATE_SUB('2026-12-23', INTERVAL 1 MONTH)`。
- 陷阱提醒：**`WHERE DATE_FORMAT(create_time, '%Y-%m-%d') = '2026-12-23'` 会导致 `create_time` 上的索引失效**（索引里存的是原始 DATETIME 有序值，套了格式化函数后无法做 B+ 树范围查找）。正确写法是范围比较：`WHERE create_time >= '2026-12-23' AND create_time < '2026-12-24'`。

### 3. 条件流程控制函数

- `IF(expr, true_val, false_val)`：三元逻辑，如 `IF(status = 1, '有效', '无效')`。
- `IFNULL(expr1, expr2)`：两参数，第一个为 NULL 时返回第二个（只支持两个参数，多参数判空用 `COALESCE(v1, v2, v3)`，COALESCE 返回第一个非 NULL 值）。它在数据清洗和防 NULL 拼接报错里极高频。
- `NULLIF(expr1, expr2)`：两者相等时返回 NULL，否则返回 expr1。**经典神用法：防止除零报错！** `SELECT total / NULLIF(count_num, 0) FROM t;` 当分母为 0 时返回 NULL 而不是报错（非严格模式下返回 NULL，严格模式下 UPDATE/INSERT 中可能报错，用 NULLIF 兜住后返回 NULL 更可控）。
- `CASE WHEN cond1 THEN res1 WHEN cond2 THEN res2 ELSE default END`：多分支行转列（报表透视统计）神器，常与 `SUM(CASE WHEN ... THEN 1 ELSE 0 END)` 配合做条件聚合，比多次子查询高效得多。

### 4. 聚合函数与 `GROUP BY` 约束

- `COUNT(*)` vs `COUNT(col)` vs `COUNT(DISTINCT col)`：`COUNT(*)` 统计所有行（含 NULL 行）；`COUNT(col)` **忽略 col 为 NULL 的行**（所以给 LEFT JOIN 右表列用 `COUNT(col)` 才不会把未匹配行算成 1）；`COUNT(DISTINCT col)` 去重计数。InnoDB 没有表行数的内存缓存，全表 `COUNT(*)` 要扫索引树。
- `SUM` / `AVG` / `MAX` / `MIN`：同样忽略 NULL；`AVG` 分母是**非 NULL 值的个数**，不是总行数！算某指标平均值时若某些行是 NULL 被跳过，均值会偏高/失真，需要决定 NULL 是否应当视为 0 用 `AVG(IFNULL(col, 0))`。
- `GROUP_CONCAT(col)`：把每组多行合并成一行字符串，支持 `GROUP_CONCAT(DISTINCT col ORDER BY col SEPARATOR ',')`。两大坑：一是默认最大长度受 **`group_concat_max_len`** 限制（默认 **1024** 字节），超出部分**静默截断**不报错！二是分组数据量大时拼出超长字符串消耗内存。
- `ONLY_FULL_GROUP_BY`：MySQL 5.7.5+ 默认 `sql_mode` 开启该项，要求 `SELECT` 列表中非聚合列必须出现在 `GROUP BY` 中（或者对 GROUP BY 列函数依赖可识别，如按主键分组时其他非聚合列功能上依赖主键，MySQL 5.7.5+ 能识别这种函数依赖从而允许）。

### 5. JSON 与窗口函数（现代 MySQL 必会）

- JSON（MySQL 5.7+ 原生 JSON 类型）：
  - `col -> '$.path'`：等价于 `JSON_EXTRACT(col, '$.path')`，**返回带引号的 JSON 值**（字符串结果是 `"tom"` 带双引号）；
  - `col ->> '$.path'`：等价于 `JSON_UNQUOTE(JSON_EXTRACT(col, '$.path'))`，**返回去掉引号的纯文本 SQL 字符串**（`'tom'`），业务取值展示一般用这个；
  - `JSON_CONTAINS(doc, candidate)`、`JSON_LENGTH`、`JSON_KEYS`、`JSON_ARRAYAGG`（MySQL 5.7.22+ 聚合行成 JSON 数组）也很常用。
  - 性能坑：直接 `WHERE json_col ->> '$.id' = 123` 无法直接走普通 B+ 树索引，应对 JSON 内字段建**生成列（Generated Column）并在生成列上建索引**，或建多值索引（Multi-Valued Index，MySQL 8.0.17+ 针对 JSON 数组）。
- 窗口函数（MySQL 8.0.2+，不会改变行数，在 GROUP BY 之后计算）：
  - `ROW_NUMBER()`：无并列连续序号 1,2,3,4；
  - `RANK()`：有并列跳名次 1,1,3（100 分并列第一，下一名直接第三名）；
  - `DENSE_RANK()`：有并列不跳名次 1,1,2；
  - 经典场景：`ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY create_time DESC) AS rn` 取每个用户最新的一条记录（比相关子查询高效得多）；`SUM(amount) OVER (ORDER BY create_time)` 做累计求和；`LAG`/`LEAD` 做同比环比。

## 关键对比或 SQL 示例

| 函数类别 | 代表函数 | 核心作用 | 最容易踩的坑 |
| --- | --- | --- | --- |
| 字符串拼接 | `CONCAT` / `CONCAT_WS` | 普通拼接 / 带分隔符且跳过 NULL | `CONCAT` 遇任一 NULL 整体变 NULL |
| 长度测量 | `CHAR_LENGTH` / `LENGTH` | 字符数 / 字节数 | utf8mb4 中文用 `LENGTH` 算出来是 3 倍 |
| 日期格式化 | `DATE_FORMAT` | 转可读字符串用于分组或展示 | `WHERE` 里对索引列使用导致全表扫描 |
| 日期差计算 | `DATEDIFF` / `TIMESTAMPDIFF` | 相差天数 / 精确指定单位时间差 | `DATEDIFF` 忽略时分秒只按日期边界算 |
| 空值处理 | `IFNULL` / `COALESCE` / `NULLIF` | 空值兜底 / 多值取首个非空 / 相等转 NULL | `SUM`、`AVG`、`COUNT(col)` 自动忽略 NULL |
| 分组拼接 | `GROUP_CONCAT` | 将组内多行值拼成一列 | 默认超 1024 字节静默截断（`group_concat_max_len`） |
| 窗口排名 | `ROW_NUMBER` / `RANK` / `DENSE_RANK` | 组内排序编号 | 需 MySQL 8.0+；不加 `PARTITION BY` 则全表一组 |

```sql
-- 1. 综合字符串 + NULL 处理 + 格式化（防 NULL 污染拼接结果）
SELECT id,
       CONCAT_WS('-', province, city, IFNULL(district, '')) AS full_region,
       CHAR_LENGTH(name) AS char_len,
       LENGTH(name) AS byte_len,
       CONCAT(UPPER(LEFT(phone, 3)), '****', RIGHT(phone, 4)) AS masked_phone
FROM users;

-- 2. 按月统计近一年有效订单指标（CASE WHEN 条件聚合做报表列转行，避免多表子查询）
SELECT DATE_FORMAT(pay_time, '%Y-%m') AS month,
       COUNT(*) AS total_orders,
       SUM(CASE WHEN status = 2 THEN 1 ELSE 0 END) AS paid_orders,
       ROUND(SUM(IF(status = 2, amount, 0)), 2) AS paid_gmv,
       AVG(TIMESTAMPDIFF(MINUTE, create_time, pay_time)) AS avg_pay_minutes
FROM orders
WHERE pay_time >= DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL 12 MONTH), '%Y-%m-01') -- 左侧无函数，可走索引
GROUP BY DATE_FORMAT(pay_time, '%Y-%m')
ORDER BY month;

-- 3. GROUP_CONCAT 指定分隔符和去重排序，并演示查看默认截断长度
SHOW VARIABLES LIKE 'group_concat_max_len';
SELECT order_id, GROUP_CONCAT(DISTINCT tag_name ORDER BY tag_name SEPARATOR '/') AS tags
FROM order_tags
GROUP BY order_id;

-- 4. JSON 取值对比：-> 返回 JSON（带双引号），->> 返回纯字符串
SELECT id,
       extra_info -> '$.channel' AS json_val,     -- 输出如 "app"
       extra_info ->> '$.channel' AS text_val      -- 输出如 app
FROM user_profile
WHERE extra_info ->> '$.vip_level' = '3';

-- 5. 窗口函数：查询每个用户最近一次登录记录（MySQL 8.0+）
SELECT user_id, login_time, device_id
FROM (
    SELECT user_id, login_time, device_id,
           ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY login_time DESC) AS rn
    FROM user_login_log
) t
WHERE rn = 1;
```

## 面试高频追问与避坑点

1. **`WHERE` 和 `HAVING` 在过滤聚合函数时有什么区别？** `WHERE` 在分组聚合**之前**过滤原始行，**不能直接用聚合函数**（如 `WHERE COUNT(*) > 5` 直接报语法错误）；`HAVING` 在 `GROUP BY` 聚合**之后**过滤分组结果，可以用聚合函数。性能上能用 `WHERE` 提前过滤的绝不用 `HAVING`，因为先筛掉无关行能减少参与分组排序的数据量。
2. **MySQL 执行除法 `/` 和 `DIV` 有什么区别？整数除法如何取整？** `/` 是精确小数除法（结果默认保留多位小数），而 `DIV` 是**整数除法**（直接截断取整，例如 `SELECT 5 DIV 2;` 返回 2，不会四舍五入）。做比例计算时注意分母是整数也要先确认 `/` 的行为（MySQL `/` 会自动转小数，不像某些语言整数除整数得整数，但如果前面用了 `DIV` 就提前截断了）。
3. **`IFNULL` 包在 WHERE 条件列上会不会让索引失效？** 会！`WHERE IFNULL(phone, '') = '138...'` 一样对列做了函数运算，优化器无法直接走普通 B+ 树查找（除非有特殊函数索引或生成列索引）。正确做法是把列定义为 `NOT NULL DEFAULT ''` 从源头杜绝 NULL，或者改写为 `WHERE phone = '138...' OR phone IS NULL`（可走索引合并 index_merge）。
4. **字符串比较默认区分大小写吗？受什么控制？** 取决于列的**排序规则（Collation）**。utf8mb4 默认常见的 `utf8mb4_general_ci` 或 `utf8mb4_0900_ai_ci` 结尾 `_ci` 表示 Case Insensitive（不区分大小写），`'abc' = 'ABC'` 为真；若用 `utf8mb4_bin`（二进制排序规则）则区分大小写和重音。所以 `BINARY` 关键字可强制按字节比较：`WHERE BINARY name = 'Tom'`。
5. **怎么查看当前会话的 `sql_mode`？为什么说上线迁移数据要关注它？** `SELECT @@SESSION.sql_mode;`。`sql_mode` 决定 MySQL 处理非法日期（如 `'0000-00-00'`）、零值、类型溢出、严格模式（`STRICT_TRANS_TABLES`）以及 `ONLY_FULL_GROUP_BY` 的行为。同一条 `INSERT` 在宽松模式下只给警告自动截断或填零日期，在严格模式下直接报错回滚，不同环境 `sql_mode` 不一致是数据迁移翻车的常见原因。
