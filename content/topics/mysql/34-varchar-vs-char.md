---
title: "MySQL 中 varchar 和 char 有什么区别？"
order: 34
difficulty: "简单"
frequency: "高频"
summary: "对比 char 定长补空格与 varchar 变长加长度前缀的存储差异、尾部空格规则与适用场景。"
---

## 核心结论

`CHAR` 和 `VARCHAR` 都是用来存储字符串的列类型，`括号里的 M` **代表的最大字符数（不是字节数）**。核心区别有三点：

1. **存储长度是否固定**：`CHAR(M)` 是**定长**，无论实际存入 1 个还是 M 个字符，逻辑上固定占 M 个字符的宽度（不足部分在存储时用空格在**右侧补齐**）；`VARCHAR(M)` 是**变长**，按实际字符串长度存储，并在每个值前面额外加 **1 或 2 字节的长度前缀**（声明最大字节数 ≤255 用 1 字节，>255 用 2 字节）。
2. **长度上限范围**：`CHAR` 的 M 只能是 **0~255**；`VARCHAR` 的 M 理论上是 **0~65535**，但实际最大值受**字符集单字符最大字节数**和 **InnoDB/MySQL 单行最大字节限制（65535 字节）**约束（例如 `utf8mb4` 单列 VARCHAR 理论最大字符数是 `(65535 - 2) / 4 = 16383` 个字符，若整行还有其他列还要更小）。
3. **尾部空格的保留与比较差异**：`VARCHAR` **保留**你存入字符串末尾的空格；`CHAR` 取出值时 MySQL 通常会去掉右侧补齐的空格（但比较规则与字符集 collation 的 PAD SPACE / NO PAD 属性强相关，MySQL 8.0 默认的 `utf8mb4_0900_ai_ci` 是 NO PAD，尾部空格比较敏感）。选型原则：**长度基本固定且很短的标识列（如国家码 2 位、固定 32 位 MD5、固定 18 位编码）适合 CHAR；长度变化较大的业务文本（姓名、标题、地址、URL）适合 VARCHAR**。

## 底层原理 / 机制

### 1. 存储字节计算与长度前缀

假设在 `utf8mb4`（单字符最大 4 字节）字符集下，分别往 `CHAR(10)` 和 `VARCHAR(10)` 里存入字符串 `'abc'`（3 个 ASCII 字符，实际 UTF-8 编码仅 3 字节）：

- **`VARCHAR(10)`**：存储的实际内容是 `'abc'` 的 3 个字节 + **2 字节的长度前缀**（因为 VARCHAR(10) 在 utf8mb4 下最大可能字节数是 `10*4=40` 字节，**注意长度前缀按声明的最大字节数还是实际最大可能字节算？精确规则：MySQL 判断 VARCHAR 使用 1 还是 2 字节前缀，看的是列声明的最大可能字节长度（M × 字符集最大字节长）是否超过 255，而不是实际字符串长度！** 例如 `VARCHAR(10)` 最大 40 字节 ≤255 用 **1 字节**前缀；而 `VARCHAR(100)` 在 utf8mb4 下最大 400 字节 >255，哪怕你只存 `'a'`，前缀也固定占 **2 字节**）。所以 `'abc'` 在 `VARCHAR(10)`（utf8mb4）里占 `3 + 1 = 4` 字节；在 `VARCHAR(100)`（utf8mb4）里占 `3 + 2 = 5` 字节。
- **`CHAR(10)`**：存储时右侧补 7 个空格填满 10 个字符位，以 `latin1` 存储占 10 字节；在 InnoDB 中若表字符集是 `utf8mb4` 这类变长字符集，InnoDB 内部为了减少存储膨胀，对 CHAR 列的物理页存储做了优化（按实际字节加定长处理或变长紧凑处理），但**逻辑语义上 CHAR 始终是定长 M 字符、带右侧空格填充语义**。讨论面试标准答案时，抓住逻辑层“定长、右侧补空格”即可，了解 InnoDB 物理优化作为加分项。

另外，**`VARCHAR` 超出 M 字符限制的规则**：在严格 SQL 模式（默认开启 `STRICT_TRANS_TABLES`）下，插入超过 M 个字符的字符串会报错 `ERROR 1406 (22000): Data too long for column`，非严格模式下会被静默截断并给出 Warning（有事务的 InnoDB 中部分非严格情况也会导致插入截断异常或警告）。**注意单位是“字符”不是“字节”**：`VARCHAR(5)` 可以存下 `'你好世界啊'` 这 5 个汉字（虽然 utf8mb4 下它们占了 20 个字节），因为限制的是字符数 5。

### 2. 单行大小与 InnoDB 行格式限制（建表报 ERROR 1118 的原理）

如果你在建表语句里写一个 `VARCHAR(65535)`，MySQL 会报：

`ERROR 1118 (42000): Row size too large. The maximum row size for the used table type, not counting BLOBs, is 65535...`

这是因为 **MySQL 服务器层规定单张表所有非 BLOB/TEXT 列声明的最大字节数总和不能超过 65,535 字节**（注意这里按 VARCHAR 声明的最大可能字节数累加计算，不管你实际存多短；`BLOB/TEXT` 列只按它们在行内指针的大小 9~12 字节计入这个 65535 上限，真实数据存到行外溢出页）。同时 InnoDB 存储页大小默认是 16KB（16384 字节），**`COMPACT` / `REDUNDANT` 行格式下单条记录在行内本地存储部分还有约 8126 字节的页内硬上限**（超过就会触发页内空间不足报 1118），而现代默认的 `DYNAMIC`（8.0 默认）行格式会把过长的 VARCHAR 字段整体放到**溢出页（Off-page Storage）**中，原行里只留 20 字节的指针。溢出页虽然能存大 VARCHAR，但**每次查询读取该字段都要多一次磁盘页读取**，会导致 select * 变慢、Buffer Pool 命中率降低。

### 3. 尾部空格、比较规则与索引（最容易踩坑的细节）

- **存储尾部空格**：`VARCHAR` 把末尾空格原样存下来，原样返回（比如存 `'abc   '`（3 个空格），`LENGTH` / `CHAR_LENGTH` 算出来是 6 个字符）。而 `CHAR` 在检索返回时，逻辑上会去除填充的尾部空格（存 `'abc   '` 进 CHAR(10)，`CHAR_LENGTH` 往往只算 `'abc'` 的 3，具体取决于版本和空格来源是填充还是原带，面试标准表述：CHAR 检索时会移除尾随空格，VARCHAR 保留）。
- **比较时空格怎么处理（`=` 与 `LIKE` 不同，且受 Collation 影响）**：
  - MySQL 传统非二进制排序规则（如 `utf8_general_ci`、`utf8mb4_general_ci`）是 **PAD SPACE** 属性：用 `=` 比较字符串时会忽略右侧尾部空格（`'a' = 'a '` 结果为 1 真）！
  - **MySQL 8.0 默认排序规则 `utf8mb4_0900_ai_ci` 是 NO PAD**：用 `=` 比较时**不再忽略尾部空格**（`'a' = 'a '` 结果为 0 假）！这意味着如果列存了带尾巴空格的 VARCHAR，一个按 `'a'` 查、一个按 `'a '` 查，可能查不到同一条记录，或者建唯一索引时 `'a'` 和 `'a '` 是否冲突取决于 collation 是否忽略尾部空格（`utf8mb4_general_ci` 下唯一索引插 `'a'` 和 `'a '` 会冲突报 `Duplicate entry`！而 NO PAD 下不冲突）。
  - **`LIKE` 模糊匹配对尾部空格始终敏感**：无论哪种 PAD 规则，`'a' LIKE 'a '` 结果都是 0（假）。所以用 `=` 能查出来的数据，换成 `LIKE '精确字符串'` 却查不到，往往就是尾部空格在作怪。
- **索引 Key Len 差异**：给 `CHAR(10)`（utf8mb4）建普通索引，`key_len` 固定是 `10*4 = 40` 字节（若可 NULL 则 +1 为 41）；给 `VARCHAR(10)` 建索引，`key_len` 是 `10*4 + 2 = 42` 字节（多了变长长度前缀 2 字节，若可 NULL 则 +1 为 43）。索引条目大小直接影响索引 B+ 树体积，索引页同样 16KB，CHAR 的索引项略微紧凑一点点，VARCHAR 索引项多了 2 字节前缀。
- **更新开销**：如果一个 `CHAR` 列内容变长（如从 `'a'` 更新成 `'abcd'` 都在 CHAR(10) 内），它在记录里的位置长度固定，不会引起行内后续字段位置平移（在 InnoDB 定长字段实现中更新非常规整）；而 `VARCHAR` 如果更新后长度增加较多，可能导致当前 InnoDB 数据页剩余空间不足，触发**页分裂（Page Split）**或行记录重排，写放大更明显。

## 关键对比或 SQL 示例

| 对比维度 | CHAR(M) | VARCHAR(M) |
| --- | --- | --- |
| 存储特性 | 定长（逻辑固定 M 字符宽，不足右补空格） | 变长（按实际内容存，额外加 1~2 字节长度前缀） |
| M 的范围与含义 | 0 ~ 255，字符数硬上限 | 0 ~ 65535 范围内但受整行 65535 字节限制；字符数硬上限 |
| 长度前缀 | 无 | 最大字节数 ≤255 为 1 字节；>255 为 2 字节 |
| 尾部空格存储/读取 | 存储补空格，检索时通常去除尾随空格 | 完整保留存入的尾部空格 |
| 更新写入开销 | 位置固定，不易引起行内偏移和页分裂 | 长度频繁变长可能触发行重排或页分裂 |
| 索引 `key_len` 计算（以 utf8mb4 为例） | `M × 4` 字节（不含长度前缀） | `M × 4 + 2` 字节（含长度前缀，若可 NULL 各再加 1） |
| 典型适用场景 | 固定长度编码：2 位国家码、18 位身份证编码、32 位 MD5 哈希、36 位 UUID | 长度不一的文本：姓名 `VARCHAR(64)`、用户名、标题、邮箱、手机号 `VARCHAR(20)` |

```sql
-- 建表验证存储与尾部空格行为（注意看字符集 collation）
CREATE TABLE t_str (
    c CHAR(10) NOT NULL,
    v VARCHAR(10) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 插入带 3 个尾随空格的字符串（'a' 后面跟 3 个空格）
INSERT INTO t_str (c, v) VALUES ('a   ', 'a   ');

-- 查看 CHAR_LENGTH（逻辑字符数）与 LENGTH（字节数）
SELECT
    CHAR_LENGTH(c) AS c_char_len,   -- c 为 CHAR，检索去除尾随空格，通常为 1
    CHAR_LENGTH(v) AS v_char_len,   -- v 为 VARCHAR，保留 3 个空格，结果为 4
    v,                              -- 显示仍为带尾空格的字符串
    v = 'a' AS v_eq_a,              -- 在 utf8mb4_general_ci（PAD SPACE）下，结果为 1（相等）
    v LIKE 'a' AS v_like_a          -- LIKE 对尾部空格敏感，结果为 0（不相等）！
FROM t_str;

-- 演示 utf8mb4_0900_ai_ci（MySQL 8.0 默认 NO PAD 规则）下 = 比较不忽略空格：
SELECT 'a' = 'a ' COLLATE utf8mb4_general_ci AS eq_general,   -- 1
       'a' = 'a ' COLLATE utf8mb4_0900_ai_ci AS eq_0900;       -- 0（MySQL 8.0 才有 utf8mb4_0900_ai_ci）

-- 演示 VARCHAR 长度按“字符数”而非字节数计算（utf8mb4 下 5 个汉字 = 20 字节）：
CREATE TABLE t_cn (name VARCHAR(5) NOT NULL) ENGINE=InnoDB CHARSET=utf8mb4;
INSERT INTO t_cn (name) VALUES ('我爱北京城');  -- 5 个汉字，正常插入成功！
SELECT name, CHAR_LENGTH(name) AS chars_cnt, LENGTH(name) AS bytes_cnt FROM t_cn; -- 5 字符，15 字节

-- 演示超出字符上限报错（严格 SQL 模式默认开启时）：
INSERT INTO t_cn (name) VALUES ('我爱北京天安门'); -- 7 个汉字 > VARCHAR(5)，报 ERROR 1406 Data too long

-- 演示 VARCHAR 声明过大导致整行超过 65535 字节报错（ERROR 1118）：
-- utf8mb4 下 16384 个字符最大需要 16384*4 = 65536 字节，加 2 字节前缀直接超限
CREATE TABLE t_too_long (s VARCHAR(16384) NOT NULL) ENGINE=InnoDB CHARSET=utf8mb4;

-- 查看 EXPLAIN 中 char 与 varchar 索引的 key_len 差异
CREATE INDEX idx_c ON t_str(c);
CREATE INDEX idx_v ON t_str(v);
EXPLAIN SELECT * FROM t_str WHERE c = 'a';
EXPLAIN SELECT * FROM t_str WHERE v = 'a';
```

## 面试高频追问与避坑点

1. **手机号字段应该用 `CHAR(11)` 还是 `VARCHAR(11)` 还是 `INT`？** 面试官问这个不是考唯一答案，而是考权衡：① **不能用 INT/BIGINT 存手机号**（手机号是标识符不是数字，不需要加减运算，且 `+86` 国际前缀、前导 0 等规则导致数值类型不合适；如果一定要大数要 11 位也要考虑未来号码扩容）；② 国内纯 11 位手机号格式极其固定，`CHAR(11)` 与 `VARCHAR(11)` 都可以，主流更推荐 `VARCHAR(11)` 或 `VARCHAR(20)`（预留 `+86` 等国际区号兼容），并且加上**正则或应用层格式校验 + 唯一索引**。如果用 `CHAR(11)`，录入时务必先 `TRIM` 去空格，防止 CHAR 补空格与比较规则引发脏数据。
2. **`CHAR(10)` 在 `utf8mb4` 下存 `'abc'` 和 `VARCHAR(10)` 存 `'abc'`，InnoDB 物理上到底谁更省空间？** 标准逻辑答案说“CHAR 定长补空格、VARCHAR 更省空间”即可过关，但补充一句严谨细节很加分：InnoDB 对 **utf8mb4 这类多字节变长字符集下的 CHAR(N)** 在数据页内做了紧凑存储优化（按实际字节数 + 短长度信息或内联编码存放，并不真的为纯 ASCII 字符把 4 倍宽度全部浪费在页内，检索出逻辑时补空格语义），而 `latin1` 等单字节定长字符集下 CHAR 才是真正的严格定长字节分配。所以实测空间占用不要只凭括号字面臆断，对绝大多数业务选型来说这点差异远小于索引设计和查询模式的影响。
3. **为什么查询 VARCHAR 列时会莫名出现“唯一索引冲突”或者“明明有数据却查不到”？** 90% 是尾部空格或不可见字符（如 `\t`、`\n`、零宽空格）在作怪。如果 collation 是 PAD SPACE（如 `utf8mb4_general_ci`），`'abc'` 和 `'abc   '` 被视为相同值：普通 `=` 查询能匹配它们，但建唯一索引时插第二条会报重复键冲突；而在 NO PAD（`utf8mb4_0900_ai_ci`）下，唯一索引允许两者共存，但你代码里传参少了尾空格就只查出其中一条。解决手段：入库前统一在代码层或触发器前做 `TRIM()` 规范化，或者用 `BINARY` 精确比对定位真实字节内容（`SELECT * FROM t WHERE BINARY v = 'abc'` 可绕过 PAD SPACE 规则，不过 BINARY 会导致普通索引失效全表扫，排查数据时可临时用）。
4. **能用 `VARCHAR` 就不要用 `TEXT` 吗？二者界限在哪？** 需要简短说明：`VARCHAR` 受整行 65535 字节逻辑限制，而 `TEXT` 系列（`TINYTEXT` 255 字节、`TEXT` 65,535 字节、`MEDIUMTEXT` 16MB、`LONGTEXT` 4GB）设计初衷就是存大文本，内容主要存放在**行外溢出页**中，不占聚簇索引主记录页空间；代价是 `TEXT` 建普通索引**必须指定前缀长度**（如 `KEY idx (content(100))`），部分版本对默认值有限制（8.0.13 前不允许非 NULL 默认值，之后支持表达式默认值），且跨行读取大字段时网络传输和内存临时表容易爆（临时表含 TEXT/BLOB 老版本更容易落磁盘临时表，8.0 TempTable 对 BLOB/TEXT 超限也直接转磁盘 InnoDB 临时表）。经验法则：长度可能超过几百到上千字符的长内容（文章内容、富文本 HTML、大 JSON）直接用合适的 `TEXT`/`MEDIUMTEXT` 或拆副表/对象存储，别硬塞超大 `VARCHAR`；短字段用 `VARCHAR`。
5. **`CHAR` 和 `VARCHAR` 做关联条件或 `WHERE` 条件时，索引性能有差别吗？** 只要列上有合适索引、`key` 能命中，两者走 B+ 树查找的速度非常接近。真正拖慢性能的是**两张表关联列类型不一致**（比如一张表用 `VARCHAR(32)` utf8mb4，另一张表用 `VARCHAR(32)` utf8 或 `CHAR(32)`，字段类型和字符集/collation 不同会导致比较时发生隐式转换，造成关联索引失效或无法走哈希/高效索引查找）。所以比纠结 CHAR 还是 VARCHAR 更重要的工程规范是：**关联列的数据类型、长度和字符集排序规则必须完全一致**。
