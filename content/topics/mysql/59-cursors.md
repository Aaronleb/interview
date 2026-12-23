---
title: "什么是数据库的游标？"
order: 59
difficulty: "中等"
frequency: "低频"
summary: "解析数据库游标的逐行处理机制、存储过程用法、性能瓶颈与替代方案。"
---

## 核心结论

数据库游标（Cursor）是一种**在结果集上逐行定位、遍历和处理数据的数据库对象**。普通 SQL 查询是面向集合的操作：一条 SELECT 把整张结果集交给客户端，数据库内部处理完毕即结束；而游标把结果集看作一个“有序的行序列”，通过声明（DECLARE）、打开（OPEN）、提取（FETCH）和关闭（CLOSE）四步，允许存储过程或触发器在循环中一次取出一行，基于当前行执行复杂的条件判断、多表写入或嵌套计算。游标的主要价值是**支持过程化、逐行状态依赖的业务处理**；它的代价是破坏集合操作优势、频繁上下文切换、持锁时间长且内存/临时表开销大，因此在现代 MySQL 应用开发中通常只在存储过程内部使用，且能用一条 SQL 或批量语句解决的场景坚决不用游标。

## 底层原理 / 机制

### 1. 游标的生命周期

在 MySQL 存储过程中，游标必须严格遵循以下顺序，且所有游标的 `DECLARE` 必须放在存储过程内所有局部变量声明之后、任何可执行语句（如 `SET`）之前：

1. **DECLARE cursor_name CURSOR FOR select_statement**：绑定一个 SELECT 语句，此时只定义结果集来源，不真正执行查询或分配大量资源。注意游标关联的 SELECT 不能包含 `INTO` 子句。
2. **OPEN cursor_name**：执行关联查询，建立结果集（MySQL 存储过程游标是**只读、不可滚动、不敏感**的，结果集通常是物化后的快照，打开游标相当于隐式创建临时表保存结果，或者基于执行计划迭代）。
3. **FETCH cursor_name INTO var1, var2 ...**：把当前指针指向的行字段写入局部变量，并将指针后移一行。抓取完毕不会报错，而是触发 SQLSTATE 为 `'02000'` 的 `NOT FOUND` 条件。
4. **CLOSE cursor_name**：释放游标占用的内存和临时表资源，未关闭的游标在存储过程退出时也会被回收，但显式关闭更安全。

### 2. 游标与 NOT FOUND 异常处理

使用游标最经典的 bug 是死循环或最后一行重复处理多次。标准做法是在游标声明之后声明条件处理器：

```sql
DECLARE done INT DEFAULT FALSE;
DECLARE v_id BIGINT;
DECLARE cur CURSOR FOR SELECT id FROM orders WHERE status = 0;
DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = TRUE;
```

当 FETCH 读不到行时，处理器把 `done` 置为 TRUE，循环以 `UNTIL done DO` 或 `LOOP ... LEAVE` 退出。必须保证处理器声明在游标声明之后（MySQL 要求条件处理器引用局部变量时已声明，而游标处理器引用游标变量也要求游标先声明），否则会报声明顺序错误。

### 3. 只读、不敏感、不可滚动特性

MySQL 存储过程中的游标有三个明确特性：

- **只读（Read-only）**：不能通过游标执行 `UPDATE ... WHERE CURRENT OF cursor` 或 `DELETE ... WHERE CURRENT OF cursor` 直接修改当前行（这点与 Oracle、SQL Server 的可更新游标不同），想改数据只能另外写一条按主键更新的 SQL。
- **不敏感（Insensitive）**：游标打开后看到的结果集是打开时刻的物化快照，存储过程内后续对其他连接或当前过程写入的修改不会反映到游标结果集中。
- **不可滚动（Non-scrollable）**：只能向前 FETCH NEXT，不能往回跳或定位到绝对行号。

### 4. 性能开销来源

- **逐行上下文切换与循环开销**：N 行数据意味着 N 次 FETCH、N 次循环判断、以及循环体内每条 DML SQL 的解析（或缓存后执行）、执行、加锁和写 redo/undo log。集合 SQL 在存储引擎内部一次完成，省去大量 SQL 层与存储引擎层之间的交互。
- **结果集物化**：MySQL 存储过程游标在 OPEN 时会把结果集拷贝到内部临时表，数据量大时临时表可能超过 `tmp_table_size` / `max_heap_table_size`（内存临时表上限，注意是 min(两者) 规则）而转存磁盘临时表（MySQL 5.7+ 默认使用 InnoDB 临时表空间 ibtmp1），造成磁盘 I/O 膨胀。
- **长事务与锁堆积**：如果游标循环里还在更新业务表，整个存储过程通常包裹在一个大事务里，直到过程结束或显式 COMMIT 才释放行锁，容易阻塞线上业务甚至引发死锁。
- **隔离性差异**：游标结果集物化时的读一致性受隔离级别影响，而在游标循环内执行的普通 SQL 每次读取又遵循各自语句的快照或当前读规则，混合使用容易踩一致性坑。

## 关键对比或 SQL 示例

| 对比维度 | 游标（Cursor） | 集合操作（单条 SQL / 批量 SQL） | 应用层流式读取（JDBC useCursorFetch / ServerCursor） |
| --- | --- | --- | --- |
| 执行位置 | 数据库内部（存储过程/函数/触发器） | 数据库内部 | 应用服务器（Java 等） |
| 处理粒度 | 一次一行 | 面向整个结果集 | 按批次拉取（如每次 1000 行） |
| 事务与锁 | 容易形成大事务、长持锁 | 单条语句原子完成，锁时间可控 | 由应用层分批事务控制，灵活 |
| 网络开销 | 无（库内处理） | 无或极低 | 有，需跨网络传输 |
| 适用场景 | 简单的库内批处理、数据修复脚本 | 绝大多数增删改查业务 | 超大结果集导出、复杂 Java 业务编排 |

```sql
-- 完整示例：将未处理订单逐批归档到历史表并更新状态
DELIMITER //
CREATE PROCEDURE archive_orders()
BEGIN
    DECLARE done INT DEFAULT FALSE;
    DECLARE v_id BIGINT;
    DECLARE v_amount DECIMAL(10,2);
    DECLARE cur CURSOR FOR
        SELECT id, amount FROM orders WHERE status = 1 ORDER BY id LIMIT 1000;
    DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = TRUE;

    OPEN cur;
    read_loop: LOOP
        FETCH cur INTO v_id, v_amount;
        IF done THEN
            LEAVE read_loop;
        END IF;
        INSERT INTO orders_archive (id, amount) VALUES (v_id, v_amount);
        UPDATE orders SET status = 2 WHERE id = v_id;
    END LOOP;
    CLOSE cur;
END //
DELIMITER ;

-- 同等需求的集合操作写法：无需游标，一条 SQL 搞定
INSERT INTO orders_archive (id, amount)
SELECT id, amount FROM orders WHERE status = 1 LIMIT 1000;
```

## 面试高频追问与避坑点

1. **为什么存储过程里游标声明放在 SET 语句之后会报错？** MySQL 存储过程的声明顺序是强制的：局部变量和条件声明 → 游标声明 → 处理器（HANDLER）声明 → 可执行语句。游标若写在 SET 之后会报语法错误。
2. **游标会导致死循环吗？如何防止？** 会。常见原因是忘记声明 `NOT FOUND` 处理器、忘记在循环内 FETCH，或者循环体内执行了其他 SELECT 语句且也抛出了 `NOT FOUND`（SQLSTATE `02000`）导致同一个 CONTINUE HANDLER 被误触发把 `done` 提前置 TRUE（注意：反之若处理器用 NOT FOUND 全局捕获，循环内单条 SELECT ... INTO 查不到数据也会把 done 置 TRUE 提前退出循环！这是极隐蔽的坑）。规避方法是循环内查询加上 `LIMIT 1` 配合变量判断，或缩小处理器范围。
3. **MySQL 游标能更新当前行吗？** 不能。MySQL 存储过程游标只读，不能写 `WHERE CURRENT OF`。如需更新，要在游标 SELECT 中查出主键，再执行 `UPDATE ... WHERE id = v_id`。
4. **业务代码里如何避免客户端游标把内存撑爆？** JDBC（MySQL Connector/J）默认会把结果集全部拉进内存，应设置连接参数 `useCursorFetch=true` 配合 `statement.setFetchSize(1000)`（或 `fetchSize=Integer.MIN_VALUE` 走流式 RowData Streaming），让 MySQL 服务端游标/流式按批返回，避免 OOM。
5. **能用 SQL 改写为什么还要用游标？** 如果逻辑只是“满足某条件则更新 A，否则更新 B”，一条 `UPDATE ... CASE WHEN ...` 或 `INSERT ... SELECT ... ON DUPLICATE KEY UPDATE` 往往更快更安全。游标只保留给确实需要复杂过程化判断、调用外部过程或非集合化算法的场景。
