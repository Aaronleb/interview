---
title: "在 MySQL 中存储金额数据，应该使用什么数据类型？"
order: 57
difficulty: "简单"
frequency: "高频"
summary: "阐明金额必须用 DECIMAL 精确小数或 BIGINT 存最小货币单位，杜绝浮点精度丢失。"
---

## 核心结论

在 MySQL 中存储金额，标准答案是**使用精确小数类型 `DECIMAL`（例如 `DECIMAL(18, 2)` 或 `DECIMAL(19, 4)`），绝对不要使用 `FLOAT` 或 `DOUBLE`**；另一种在大型支付/清结算系统中极其流行的工程方案是**用 `BIGINT` 存储最小货币单位（如“分”）的整数值**，在应用层负责元与分的换算和展示格式化。原因只有一个核心：**`FLOAT` 和 `DOUBLE` 是 IEEE 754 二进制浮点数（近似值类型），无法精确表示十进制小数 `0.1`、`0.01` 等，参与加减乘除会出现精度丢失和舍入误差**（例如 `0.1 + 0.2` 变成 `0.30000000000000004`），在账务对账时会导致总分不平、资金差一分钱；而 `DECIMAL` 是**精确值类型（Exact-value）**，内部按十进制数字分组编码存储，小数运算严格遵循十进制四则运算规则，永不丢失十进制精度。选择 `DECIMAL(18,2)` 存元还是 `BIGINT` 存分，取决于团队习惯、汇率精度需求和计算规模，但两者都远胜于浮点类型。

## 底层原理 / 机制

### 1. 为什么 FLOAT/DOUBLE 会算错钱？

人类日常记账用十进制（基数 10），计算机 CPU 浮点运算单元用二进制（基数 2）。十进制里很简单的分数 `0.1`（1/10），转成二进制是**无限循环小数** `0.0001100110011...`，IEEE 754 双精度只能截取前 52 位尾数保存，本身就带了舍入偏差。单笔计算看不出来，但如果在 SQL 里做 `SUM(amount)` 或按利率批量计算利息，误差就会累积，最经典的现象是对账 SQL 里写：

```sql
SELECT SUM(total_price) FROM orders;  -- 若 total_price 是 DOUBLE，结果可能是 199999.99999987654
```

此时用 `SUM(total_price) = 200000` 判断是否对账平衡会返回 **FALSE**！而用 `DECIMAL` 存金额时，`SUM` 返回的也是精确的 `DECIMAL` 值（例如 `200000.00`），等值判断准确无误。

`FLOAT` 占 4 字节（约 7 位十进制有效精度），`DOUBLE` 占 8 字节（约 15~16 位十进制有效精度）。如果一定要对浮点列求和或比较，必须包 `ROUND(..., 2)` 并容忍近似误差，但这属于治标不治本，直接从建模源头禁用浮点存钱才是正道。

### 2. `DECIMAL` 的底层存储与参数规则

`DECIMAL(M, D)`（等价于 `NUMERIC(M, D)`，MySQL 中二者是同义词）：
- `M`（精度/总位数）：表示该数值最多有多少个**十进制有效数字**，范围 **1 ~ 65**（默认未指定时为 `DECIMAL(10, 0)`，这是个坑——不写 D 会把小数部分四舍五入抹掉！）。
- `D`（小数位数/标度）：小数点后的位数，范围 **0 ~ 30**，且 `D <= M`；小数点前的最大整数位数就是 `M - D`。例如 `DECIMAL(18, 2)` 最大可存 `9999999999999999.99`（16 位整数 + 2 位小数）。
- **存储方式与空间**：MySQL 不把 DECIMAL 当字符串存，而是把十进制数按**每 9 个十进制位一组**打包成 4 字节二进制整数来存，剩余的零头位数按 0/1/2/3/4 等字节数紧凑存放。整数部分和小数部分分开各自按 9 位分组打包，再加上符号位。所以 DECIMAL 相比 BIGINT（8 字节）存储略紧凑或相近，相比 DOUBLE 在特定精度下稍费 CPU 解码，但对金融准确性来说是完全值得的开销。
- **算术与舍入规则**：
  - `DECIMAL` 加、减、乘的结果标度精确扩展（如 `DECIMAL(5,2)` 相乘按规则保留小数位），除法 `/` 默认增加 `div_precision_increment`（默认 4）位小数精度。
  - MySQL 的 `ROUND()` 对**精确值数值（DECIMAL）**采用**“四舍五入、半数远离零”（round half away from zero，即 `ROUND(2.5)` = 3，`ROUND(-2.5)` = -3）**；而对**近似值数值（FLOAT/DOUBLE）**采用**“银行家舍入/半数取偶”（round to nearest even）**策略。这一点在金融利息计算、发票含税拆分里非常关键：银行/税务要求的舍入规则可能与程序默认 `ROUND()` 不完全一致，复杂场景建议在应用层用 Java `BigDecimal` 明确指定 `RoundingMode`（如 `HALF_UP` 四舍五入或 `HALF_EVEN` 银行家舍入）计算好再落库。
- **越界与截断**：当插入数值整数位超过 `M - D`（如往 `DECIMAL(5,2)` 插 `12345.67`）时：
  - 开启严格模式（`STRICT_TRANS_TABLES`，生产推荐默认开启）：直接报错 `ERROR 1264 (22003): Out of range value for column` 拒绝写入；
  - 非严格模式：自动截断钳制为最大边界值（如 `999.99`）并只给一条 Warning，**钱被悄悄改小**！小数位超出 `D`（如往 `DECIMAL(5,2)` 插 `1.239`）时会被四舍五入成 `1.24`（严格模式下小数位截断属于数据截断告警还是报错视版本和模式而定，生产务必在入库前由应用层统一保留好小数位，不依赖 DB 自动四舍五入业务金额）。

### 3. `DECIMAL` 存元 vs `BIGINT` 存分怎么选？

| 方案 | 典型定义 | 优点 | 缺点/适用边界 |
| --- | --- | --- | --- |
| `DECIMAL` 存元 | `DECIMAL(18, 2)`（结算常用 `(19,4)` 防中间精度损失） | SQL 语义直观，查出来就是 123.45 元，可读性极高；直接 `SUM` 就是精确金额 | 若涉及外币汇率换算或单价计算（如万分之几费率），D=2 不够，需要扩到 D=4 或更高 |
| `BIGINT` 存最小单位 | `BIGINT` 存“分”（或某些币种最小辅币单位） | 纯整数加减，性能高且绝无小数舍入歧义；跨语言传输不会丢精度 | SQL 直接看是 12345 不直观（需 `/100` 格式化）；应用层每个出口必须记得除以 100，接口漏转换就造成百倍金额事故 |

工程建议：常规互联网业务（电商订单、账户余额展示元）用 `DECIMAL(18, 2)` 或 `DECIMAL(19, 4)` 最省心、最少出低级换算 bug；如果是**清结算、支付渠道对接、内部账务记账系统**且上下游全部以“分”为单位交互，`BIGINT` 存分是极佳实践，前提是团队代码规范强约束（字段命名统一带 `_cent` / `amount_fen` 后缀）。**绝对不要用 `VARCHAR` 存金额**（无法直接做数值比较和求和，字符串 `'100' < '20'` 字典序比较是错的）。

### 4. 关联计算的隐式转换坑

即使列用了 `DECIMAL`，写 SQL 时混进浮点常量或浮点列也可能破坏精确性：
- `DECIMAL` 与 `DECIMAL` / 整型计算：走精确小数运算；
- `DECIMAL` 与 `FLOAT/DOUBLE` 列或浮点字面量混合（例如 `amount * 0.95` 中的 `0.95` 在 SQL 里如果不带类型后缀，MySQL 对未加引号带小数的字面量默认按 **DECIMAL** 处理，这点很好；但如果是 `DOUBLE` 类型的列或 `1.1e0` 科学计数法字面量，MySQL 会按浮点规则处理，结果转为 `DOUBLE`），一旦表达式涉及 `DOUBLE`，最终结果又变近似值。所以计算费率尽量用定点小数常量或应用层 `BigDecimal` 预计算。

## 关键对比或 SQL 示例

| 数据类型 | 底层存储本质 | 十进制 0.1 精确度 | 典型空间占用 | 是否适合存金额 |
| --- | --- | --- | --- | --- |
| `DECIMAL(M, D)` | 十进制分组压缩二进制编码（精确值类型） | 精确等于 0.1 | 随 M、D 而变（每 9 位约 4 字节 + 零头） | **强烈推荐**（标准方案） |
| `BIGINT` | 64 位二进制整数 | 只能存整数（存“分”后精确） | 固定 8 字节 | **推荐**（以最小货币单位存储） |
| `DOUBLE` / `DOUBLE PRECISION` | IEEE 754 双精度二进制浮点 | 近似值（`0.10000000000000000555...`） | 固定 8 字节 | **严禁**（累计舍入误差导致对账不平） |
| `FLOAT` | IEEE 754 单精度二进制浮点 | 近似值（精度仅约 7 位有效数字） | 固定 4 字节 | **严禁**（误差更大） |
| `VARCHAR` | 字符串 | 字面精确但无算术语义 | 按字符数 + 长度字节 | **不推荐**（无法直接求和，比较按字典序） |

```sql
-- 建表示例：金额用 DECIMAL，费率/单价需要更高精度单独设标度，禁止浮点列
CREATE TABLE account_balance (
    account_id BIGINT PRIMARY KEY,
    currency VARCHAR(3) NOT NULL DEFAULT 'CNY',
    balance DECIMAL(18, 2) NOT NULL DEFAULT 0.00,          -- 元为单位，两位小数
    exchange_rate DECIMAL(18, 6) DEFAULT 1.000000,          -- 汇率保留 6 位小数
    CHECK (balance >= 0)                                    -- MySQL 8.0.16+ CHECK 约束真正生效
) ENGINE = InnoDB;

-- 验证 DECIMAL 与 DOUBLE 的精度差异
SELECT 0.1 + 0.2;                          -- DECIMAL 字面量运算：结果 0.3（精确）
SELECT CAST(0.1 AS DOUBLE) + CAST(0.2 AS DOUBLE); -- DOUBLE 运算：0.30000000000000004
SELECT 2.5 AS dec_round_input, ROUND(2.5) AS dec_round_result; -- ROUND(2.5) = 3

-- 对账汇总：DECIMAL 的 SUM 结果仍然是精确 DECIMAL，可直接判等
SELECT order_id, SUM(item_amount) AS order_total
FROM order_items
GROUP BY order_id;

-- 用 BIGINT 存分时的查询换算：SQL 展示层转元
SELECT account_id, amount_cent, ROUND(amount_cent / 100, 2) AS amount_yuan
FROM wallet_transaction;

-- 防止金额溢出的检查：DECIMAL(10,2) 最大只能存 99999999.99
CREATE TABLE demo_decimal (amt DECIMAL(10, 2));
-- INSERT INTO demo_decimal VALUES (123456789.00);  -- 严格模式下报 ERROR 1264 Out of range value
```

## 面试高频追问与避坑点

1. **为什么 `DECIMAL` 明明很好，有些支付公司却坚持用 `BIGINT` 存分？** 一是整数运算比任意精度十进制库（BigDecimal）快得多，且 CPU 原生支持 64 位整数加减，不需要处理小数对齐；二是跨系统接口传输（尤其 RPC、JSON 序列化、前端 JS Number）传整数 `199` 永远不会出现小数点精度和格式化歧义；三是记账系统核心是借贷平衡校验（`SUM(debit_cent) = SUM(credit_cent)`），整数加减一眼就能核对清楚。
2. **Java 代码里用 `float`/`double` 接收数据库查出来的 DECIMAL 金额行不行？** **绝对不行！** 数据库用 DECIMAL 存准了，Java 里如果用 `double` 接，内存里一转又变成近似二进制浮点，再做加减和 `.equals()` 比较全都会出问题（Java 里 `Double.equals` 比较 `0.1+0.2` 与 `0.3` 是 false）。Java 侧必须全程使用 **`java.math.BigDecimal`**，并且比较两个金额是否相等用 **`a.compareTo(b) == 0`** 而不是 `a.equals(b)`（因为 `new BigDecimal("10.0").equals(new BigDecimal("10.00"))` 是 false，scale 不同！）。实体类可以用 String 传给前端展示金额，进一步规避前端 JS 精度问题。
3. **MySQL 的 `DECIMAL(10, 2)` 默认值不写精度（只写 `DECIMAL`）会怎么样？** MySQL 会把它当成 `DECIMAL(10, 0)`——**0 位小数**！插入 `12.34` 会被四舍五入存成 `12`，直接造成资金丢失且不易察觉。所以 `DECIMAL` 后面必须**显式写全 `(M, D)` 参数**。
4. **钱存在负数（欠款、退款、账户透支）怎么办？`DECIMAL` 能存负数吗？** 能，`DECIMAL` 本身支持正负号，不要用 `UNSIGNED` 限制死（账户余额/退款差额经常需要负数表示欠款或红冲方向），业务上靠借贷方向字段（`direction`: DEBIT/CREDIT）或正负金额约定配合数据库 `CHECK` 约束来规范管理。
5. **存量表的金额列已经是 DOUBLE 了，怎么安全迁移到 DECIMAL？** 不能直接跑一条 `ALTER TABLE` 完事不管，因为原 DOUBLE 里可能已经积累了类似 `99.99999999999` 的脏值。迁移步骤建议：先用 SQL 评估哪些行的 `amount != ROUND(amount, 2)`（找出精度有残差的记录人工或按规则清洗核对），然后低峰期把列类型改为目标 `DECIMAL(M, D)`（让 MySQL 做一次精确十进制四舍五入），同时 Java 代码灰度切换读写类型，做好对账校验后再切流量。
