---
title: "MySQL 中 TEXT 类型最大可以存储多长的文本？"
order: 55
difficulty: "中等"
frequency: "中频"
summary: "区分 TEXT 家族四种上限的字节与字符口径、行内行外存储机制及前缀索引限制。"
---

## 核心结论

单纯说“TEXT 最大存多少”而不指明具体子类型是不准确的。TEXT 是一个类型家族，按容量从小到大分为四档，**单位是字节（Bytes），不是字符数**：`TINYTEXT` 最大 **255 字节（2^8 − 1）**，普通 `TEXT` 最大 **65,535 字节（2^16 − 1，即 64 KiB）**，`MEDIUMTEXT` 最大 **16,777,215 字节（2^24 − 1，即 16 MiB − 1）**，`LONGTEXT` 最大 **4,294,967,295 字节（2^32 − 1，约 4 GiB − 1）**。如果面试官问的是默认的 `TEXT`（不带任何前缀），标准答案就是 **65,535 字节**；换算成 `utf8mb4` 下的汉字数：由于 utf8mb4 一个汉字最多占 3 字节（生僻字和 emoji 4 字节），纯中文最多约 **21,845 个汉字**（全 4 字节字符则约 16,383 个），而不是 65,535 个汉字！真正写入多大还要受 `max_allowed_packet` 网络包上限和 InnoDB 行格式约束，超长报文会在入库前被直接拒绝。

## 底层原理 / 机制

### 1. 四档 TEXT 与对应 BLOB 类型对照

TEXT 系列和 BLOB 系列共享完全相同的最大容量档位，区别只在于**字符集与排序规则（Collation）**：TEXT 是字符类型（`BLOB` 是二进制字节串，不区分大小写规则而按字节比较；TEXT 默认跟随列或表的字符集排序规则，如 `utf8mb4_general_ci` 比较时不区分大小写，做 `=` 或 `GROUP BY` 时 `'A'` 和 `'a'` 可能被视为相同）。另外 `TINYTEXT`/`TEXT` 等也对应 `TINYBLOB`/`BLOB`/`MEDIUMBLOB`/`LONGBLOB`。

每种 TEXT 类型前面都有隐藏的**长度前缀字节**用来记录当前值的真实字节长度，分别为 1、2、3、4 字节：

| 类型 | 长度前缀占用 | 最大字节数（含容量上限公式） | 约合容量 | utf8mb4 下纯中文（3 字节/字）约可存字数 |
| --- | --- | --- | --- | --- |
| `TINYTEXT` | 1 字节 | 255（2^8 − 1） | 255 B | 85 个汉字 |
| `TEXT` | 2 字节 | 65,535（2^16 − 1） | 64 KiB | 21,845 个汉字 |
| `MEDIUMTEXT` | 3 字节 | 16,777,215（2^24 − 1） | 16 MiB − 1 | 约 559 万汉字 |
| `LONGTEXT` | 4 字节 | 4,294,967,295（2^32 − 1） | 4 GiB − 1 | 约 14.3 亿汉字 |

注意：上面的容量限制是**字段值本身的字节数上限**，长度前缀字节不计入 65535 里（即 `TEXT` 存满时是 65535 字节正文 + 2 字节长度前缀 = 65537 字节开销）。

### 2. InnoDB 是怎么存 TEXT 的？—— 行格式与溢出页（Off-page Storage）

面试官顺着 TEXT 往下挖，往往就是考 InnoDB 行存储：

- InnoDB 数据页默认大小是 **16 KB**。为了防止一行过大导致一个数据页放不下几条记录，`COMPACT` 和 `REDUNDANT` 行格式对单条记录所有字段在行内的总大小有限制（约 **8126 字节**的半页限制，包含行内其他列）。
- 现代 MySQL 5.7+ / 8.0 默认行格式是 **`DYNAMIC`**（`innodb_default_row_format` 默认 DYNAMIC）。DYNAMIC 对可变长字段（VARCHAR、TEXT、BLOB）采用**完全行外存储（Off-page）**：如果 TEXT 值太长导致行超阈值，InnoDB 只在该行内保留一个 **20 字节的指针**指向溢出页（LOB 页链），正文全部存到独立的溢出数据页中；而旧的 `COMPACT` 行格式则会在行内保留前 **768 字节的前缀**，再加 20 字节指针。
- 即使 TEXT 只有几百字节（比如 300 字节文本，根本没触发行溢出阈值），它依然存放在数据页行内。所以并不是说“TEXT 一律存行外”——**短的 TEXT 存在行内，长的才溢出到行外页**。这也是为什么给 `SELECT *` 带上超大 TEXT 列会显著增加 Buffer Pool 页读取压力的原因。

### 3. `max_allowed_packet` 与写入报错

单条 SQL 语句（包括里面的字符串字面量或二进制协议传参）的最大通信包大小受 `max_allowed_packet` 限制（MySQL 8.0 默认 **64 MB**，老版本默认 4 MB）。如果客户端试图一次性写入一个超过该值的 `MEDIUMTEXT`/`LONGTEXT` 内容，还没轮到列长度上限报错，就会先触发 `Packet for query is too large` 或连接断开错误。服务端和客户端（如 JDBC `maxAllowedPacket`）各自都有自己的包限制，修改时需两端一致并 `SET GLOBAL` 后重连验证。

### 4. TEXT 在索引、默认值与排序上的特殊限制

- **默认值限制**：普通常量默认值（`DEFAULT 'abc'`）不允许直接写在 TEXT/BLOB 上（`VARCHAR` 可以）。补充：从 **MySQL 8.0.13** 起支持**表达式默认值**，写 `DEFAULT ('abc')`（带括号）可以给 TEXT/BLOB 设置默认表达式，但直接写不带括号的字面量仍会报 `BLOB, TEXT, GEOMETRY or JSON column can't have a default value`。
- **索引必须指定前缀长度**：不能对 TEXT 列直接建完整 B+ 树索引（`CREATE INDEX idx ON t(content)` 报错 1170：`BLOB/TEXT column used in key specification without a key length`），必须指定前缀长度，例如 `KEY idx_title (title(100))`，前缀长度以字符数计。前缀索引无法直接实现**覆盖索引**（Extra 不会出现单纯的 `Using index` 覆盖全部列），也不能保证索引序与全字段排序一致（`ORDER BY` 含前缀索引列时仍可能需要 filesort）。
- **字符集与大小写**：TEXT 建表时若不指定字符集则继承表默认字符集。大文本比较和排序（COLLATE 排序）比 VARCHAR 开销更大，而且 TEXT 列参与 `ORDER BY` / `GROUP BY` 时很容易触发内存临时表溢出转为磁盘临时表（MySQL 8.0 内部 TempTable 引擎对 BLOB/TEXT 支持在 8.0.28+ 有变化，大数据量最终落 InnoDB 磁盘临时表）。

## 关键对比或 SQL 示例

| 需求场景 | 推荐类型 | 原因分析 |
| --- | --- | --- |
| 短标签、备注短语（几十到一两百字） | `VARCHAR(255)` 或 `VARCHAR(500)`（注意 utf8mb4 下单列索引长度限制通常 3072 字节） | 可建完整索引、支持普通 DEFAULT、存取效率高于 TEXT 前缀索引 |
| 文章摘要、评论正文、常规详情描述（几千字内） | `TEXT`（64 KiB 上限） | 容量足够覆盖 2 万汉字以上正文，满足常规内容页 |
| 富文本详情、HTML 源码、接口报文留存（百 KB 级） | `MEDIUMTEXT`（16 MiB） | 突破 64 KiB 限制，容纳复杂富文本和图文混排 HTML |
| 大 JSON 报文归档、超长日志全文、HTML 快照（MB 级） | `MEDIUMTEXT` 或 `LONGTEXT`（或二进制 `MEDIUMBLOB`/`LONGBLOB`） | 突破 16 MB 限制；若纯结构化 JSON 且需按字段检索，优先考虑原生 `JSON` 类型 |

```sql
-- 建表验证 TEXT 四档长度及前缀索引、默认值写法
CREATE TABLE article (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    title VARCHAR(200) NOT NULL DEFAULT '',
    summary TINYTEXT,                              -- 最大 255 字节
    content TEXT NOT NULL,                         -- 最大 65,535 字节（不能写普通 DEFAULT ''）
    html_detail MEDIUMTEXT,                        -- 最大 16,777,215 字节
    raw_payload LONGTEXT,                          -- 最大 4,294,967,295 字节
    KEY idx_title_prefix (title)                   -- VARCHAR 可整列索引
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

-- 单独给 TEXT 建前缀索引：100 表示按前 100 个字符建索引
CREATE INDEX idx_content_prefix ON article (content(100));

-- 查看当前行格式、最大允许包大小、默认行格式
SHOW VARIABLES LIKE 'innodb_default_row_format';
SHOW VARIABLES LIKE 'max_allowed_packet';
SHOW TABLE STATUS LIKE 'article';

-- 验证超长插入：向 TEXT 插入 65536 个 ASCII 字符，严格 sql_mode 下直接报错
-- ERROR 1406 (22001): Data too long for column 'content' at row 1
-- INSERT INTO article (content) VALUES (REPEAT('a', 65536));
-- 非严格模式则会报 warning 并截断为 65535 字节（可能截断在多字节汉字中间造成乱码风险，生产禁用非严格模式）
```

## 面试高频追问与避坑点

1. **`TEXT` 最大能存多少汉字？是不是 65535 个？** 不能笼统回答 65535。65535 是**字节数**。在 `utf8mb4` 下常用汉字占 3 字节，所以最多 `floor(65535 / 3) = 21845` 个纯中文汉字；`latin1` 单字节编码下才能存 65535 个拉丁字符；中文 `gbk` 双字节编码下最多约 32767 个汉字。计算容量时一定要把**当前列的字符集编码字节宽度**乘进去。
2. **`VARCHAR(65535)` 和 `TEXT` 哪个大？VARCHAR 最大能声明到 65535 吗？** 不能轻易声明 `VARCHAR(65535)` 并正常建表。InnoDB 有**单行所有列总大小限制**（不含溢出列指针的半页限制），且 `VARCHAR(N)` 声明的是**字符数**，utf8mb4 下 `VARCHAR(65535)` 理论最大字节达 262140 字节，建表时直接报 `Row size too large`。另外 MySQL 内部单层长度限制下，utf8mb4 的 `VARCHAR` 单列最大理论字符数约为 `(65535 - 2) / 4`（约 16383，还要扣除行内其他列和行头开销，实测 utf8mb4 无其他大字段时最大约 16383 甚至更低）。所以大文本就该用 TEXT 家族，不要硬撑 VARCHAR 上限。
3. **给 TEXT 建了前缀索引 `content(100)`，查询 `WHERE content LIKE 'abc%'` 能走索引吗？`LIKE '%abc'` 呢？** `'abc%'`（后缀通配、前缀固定）且前缀在 100 字符范围内**可以走前缀索引范围扫描**；`'%abc'`（前导通配）**无法走 B+ 树索引**，只能全表扫描逐行匹配。另外前缀索引在 `ORDER BY content` 时不能直接用索引序（因为只存前 100 字符的序），需要回表排序。
4. **把大段 JSON 存成 TEXT 和存成原生 JSON 类型有什么区别？** TEXT 只是字符串：没有格式合法性校验（非法 JSON 也能插）、取出后想用 SQL 查内部字段得调字符串解析函数（慢且无法有效走索引）、没有 JSON 二进制存储格式优化。原生 `JSON` 类型入库时强制校验语法并转二进制格式存储，支持 `->>`、`JSON_EXTRACT` 及生成列/多值索引加速查询，也有最大 JSON 文档长度限制（受 `max_allowed_packet` 和 `JSON` 底层 4GB/列定义约束，实际常受网络包 64MB 默认限制）。存业务交互参数 JSON 用原生 JSON，纯粹留存日志字符串才用 TEXT。
5. **查询列表页时 `SELECT *` 把 TEXT 大字段一起查出来有什么问题？** 一是网络传输量和反序列化开销大；二是如果 TEXT 触发了行外溢出存储，取它要**额外访问溢出页链**（增加随机读 I/O）；三是如果 SQL 同时带 `GROUP BY` 或 `ORDER BY` 触发临时表，带上 TEXT 大列会让临时表内存占用和磁盘溢出概率大增（MySQL 内部临时表使用 BLOB/TEXT 列时可能更快转磁盘临时表）。列表查询只 `SELECT` 需要的普通列，详情页再单独按主键查 TEXT 正文。
