---
title: "数据库的三大范式是什么？"
order: 53
difficulty: "简单"
frequency: "高频"
summary: "讲清 1NF 原子性、2NF 消除部分依赖、3NF 消除传递依赖及其与反范式的权衡。"
---

## 核心结论

数据库三大范式是关系模型减少数据冗余、消除插入/更新/删除异常的设计准则，层层递进、后者以前者为基础：

1. **第一范式（1NF）**：每个列（属性）的值必须是**原子不可再分**的，不能在一个单元格里塞多个值或嵌套结构（例如把 `'语文,数学'` 拼在一个 `courses` 字段里就违反 1NF）。
2. **第二范式（2NF）**：在满足 1NF 的前提下，**非主属性必须完全依赖于整个候选键（主键）**，不能出现“部分依赖”——即只依赖复合主键中的一部分列。比如主键是 `(student_id, course_id)`，而 `student_name` 只依赖 `student_id`，就违反 2NF。若主键是单列主键（业务键或自增代理键），不存在部分依赖，自动满足 2NF。
3. **第三范式（3NF）**：在满足 2NF 的前提下，**非主属性之间不能存在传递依赖**，即非主属性不能依赖于另一个非主属性。比如表里已有 `dept_id` 又存了 `dept_name`，主键是 `emp_id`，则 `emp_id → dept_id → dept_name` 形成传递依赖，部门改名要改几千行员工记录，违反 3NF。

一句话记忆：**“字段不可分（1NF）→ 非主属性全靠主键（2NF，消除部分依赖）→ 非主属性只直接依赖主键（3NF，消除传递依赖）”**。工程实践中还要掌握**反范式（Denormalization）**——为了读性能和业务正确性主动、有控制地冗余。

## 底层原理 / 机制

### 1. 为什么需要范式？——三种数据异常

不规范的扁平大宽表（常见于 Excel 导出、单表大 SQL 拼报表）会带来三类维护灾难：

- **插入异常（Insertion Anomaly）**：想插入一个新部门的信息，却因为还没有员工入职，导致主键不完整（如 `emp_id` 是主键一部分但不能为空）插不进去。
- **更新异常（Update Anomaly）**：某门课程的名称或学分改了，选课表里 500 条选了这门课的学生记录全部都要改；漏改一行，数据就出现不一致。
- **删除异常（Deletion Anomaly）**：某门课最后一个学生退选了，把那条选课记录删掉后，连“这门课叫什么、学分多少”的信息也跟着从数据库里消失了。

拆表遵循范式的本质，就是把“**多个独立变化的业务实体/事实**”放到各自的表里，通过外键或逻辑关联键连接，让每类事实只存一份（单一事实来源，Single Source of Truth）。

### 2. 函数依赖与键的术语铺垫

理解 2NF 和 3NF 必须先把两个概念说清楚：

- **主属性 vs 非主属性**：包含在任意一个**候选键**里的属性叫主属性（例如 `student_id`、`course_id` 或它们的组合）；不包含在任何候选键里的属性叫非主属性（如 `student_name`、`course_name`）。
- **部分依赖**：非主属性只依赖候选键的一个真子集（前提是候选键由多列组成）。这就是 2NF 针对的场景。注意：如果表里同时存在两个独立候选键（如 `(student_id, course_id)` 和 `enroll_no` 报名单号都能唯一确定一行），2NF 要求对**所有候选键**都不存在部分依赖。
- **传递依赖**：若存在 `X → Y`，`Y → Z`，且 `Y` 不是候选键、`Y ↛ X`（严格 Boyce-Codd 定义），则 `Z` 对 `X` 存在传递依赖。通俗地说就是 `主键 → 非主属性 A → 非主属性 B`。

### 3. 用选课案例逐步拆解

原始大表：`选课记录(student_id, student_name, student_dept, course_id, course_name, credit, teacher_name, enroll_date)`，联合主键 `(student_id, course_id)`。

- **违反 1NF 的例子**：如果一个学生同一门课选了多个学期，字段里存 `'2026春,2026秋'` 或直接一个单元格存多个课程 JSON 数组当关系字段用，违反 1NF。注意：**在关系列里存 JSON 字符串本身不一定违反 1NF**（现代 MySQL 有原生 JSON 类型且能查内部字段），1NF 批判的是“你在关系模型查询里还要把单个字段当集合拆开来关联，破坏属性不可分假设”的建模方式；工程上 JSON 列用于弱模式扩展属性完全可以接受，只是不能拿它替代高频关联的外键关系。
- **消除部分依赖 → 达到 2NF**：`student_name`、`student_dept` 只依赖 `student_id`；`course_name`、`credit` 只依赖 `course_id`；只有 `enroll_date` 真正依赖完整的 `(student_id, course_id)`。拆成三张表：
  - `学生表(student_id PK, student_name, student_dept)`
  - `课程表(course_id PK, course_name, credit)`
  - `选课表(student_id, course_id, enroll_date, PRIMARY KEY(student_id, course_id))`
- **消除传递依赖 → 达到 3NF**：上面拆出的 `学生表` 里，`student_id → student_dept`，如果 `student_dept` 旁边又存了 `dept_leader`（系主任）和 `dept_location`（系办公地点），则 `student_id → dept_id → dept_location`，系主任一换就要批量刷所有学生行。继续把系信息拆出去：
  - `学生表(student_id PK, student_name, dept_id)`
  - `系表(dept_id PK, dept_name, dept_leader, dept_location)`
  此时非主属性都只直接依赖各自主键，达到 3NF。

补充延伸（面试加分项）：**BCNF（巴斯-科德范式）** 是比 3NF 更强的范式——要求所有函数依赖的决定因素都必须是候选键（3NF 允许主属性依赖于部分非主属性这类极小概率边角依赖）。绝大多数业务做到 3NF 已经足够，不用在面试里把 4NF（消除多值依赖）、5NF 硬背成三大范式之一。

### 4. 反范式（Denormalization）与业务快照：什么时候该“故意违反范式”？

严格 3NF 不是银弹，生产系统里常见合理冗余：

- **读性能驱动（空间换时间）**：一个订单列表页要展示商品标题、店铺名，如果严格 3NF 每页 20 条要 JOIN 4~5 张表甚至回表放大，高并发下延迟和 DB 压力都会上升。适度在订单表/订单明细表冗余 `product_title`、`shop_name`（快照字段）可以把查询收敛到单表或一次简单 JOIN。但代价是写放大与一致性维护成本（商品改标题时，历史订单到底该不该跟着变？）。
- **业务快照语义（必须冗余，不算坏味道）**：订单明细里保存**下单时的商品名称、成交单价、商品规格快照**，本来就不是违反范式的“脏冗余”——因为历史订单价格不应该随商品当前价格表修改而变化！这里的“价格事实”本来就在订单发生时刻独立成立。区分“冗余当前可变状态”与“固化历史事实快照”是架构师思维与普通背八股的分水岭。
- **同步冗余的手段**：应用双写（需保证一致性/事务消息）、binlog CDC 同步（如 Canal/Debezium 到宽表或 ES）、数据库触发器（慎用，逻辑黑盒难维护）。

## 关键对比或 SQL 示例

| 范式 | 核心约束 | 解决的问题（消除的依赖类型） | 典型反例与后果 | 违反时的拆分方向 |
| --- | --- | --- | --- | --- |
| 1NF | 列值原子不可再分 | 属性不可分性（非原子值） | `tags` 存 `'mysql,java'`，用 `FIND_IN_SET` 或 LIKE 查询无法走索引、关联极慢 | 拆成标签明细子表或关联表（一行一个标签） |
| 2NF | 满足 1NF + 非主属性完全依赖整个候选键 | 非主属性对复合候选键的**部分依赖** | `(student_id, course_id)` 主键下存 `course_name`，改课程名要更新 N 行 | 按部分键把属性拆到独立实体表（如课程表） |
| 3NF | 满足 2NF + 非主属性不传递依赖于候选键 | 非主属性之间的**传递依赖** | 员工表存 `dept_id` 和 `dept_name`，部门改名漏改部分员工导致同部门两名 | 抽离被传递依赖的属性成维表，主表只留外键 `dept_id` |

```sql
-- 违反 3NF 的设计：dept_name 依赖 dept_id，而 dept_id 依赖主键 emp_id
CREATE TABLE bad_employee (
    emp_id BIGINT PRIMARY KEY,
    emp_name VARCHAR(50) NOT NULL,
    dept_id BIGINT NOT NULL,
    dept_name VARCHAR(100) NOT NULL,       -- 传递依赖：改名需批量刷员工表，易不一致
    salary DECIMAL(10,2) NOT NULL
);

-- 符合 3NF 的设计：拆分部门维表，员工表通过外键引用
CREATE TABLE department (
    dept_id BIGINT PRIMARY KEY,
    dept_name VARCHAR(100) NOT NULL UNIQUE  -- 部门名称本身也可作为业务候选键考虑
);

CREATE TABLE employee (
    emp_id BIGINT PRIMARY KEY,
    emp_name VARCHAR(50) NOT NULL,
    dept_id BIGINT NOT NULL,
    salary DECIMAL(10,2) NOT NULL,
    CONSTRAINT fk_emp_dept FOREIGN KEY (dept_id) REFERENCES department(dept_id)
);

-- 合理反范式 + 业务快照示例：订单明细固化下单时价格与标题，同时保留商品 ID 关联
CREATE TABLE order_item (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_id BIGINT NOT NULL,
    product_id BIGINT NOT NULL,            -- 关联当前商品（用于跳转商品详情）
    product_title VARCHAR(200) NOT NULL,   -- 下单时快照（历史事实，不随商品改名变化）
    unit_price DECIMAL(10,2) NOT NULL,     -- 成交单价快照（不是 product 表实时价）
    quantity INT NOT NULL,
    KEY idx_order_id (order_id)
);
```

## 面试高频追问与避坑点

1. **自增 ID 做单列主键的表，是不是天然满足 2NF 甚至 3NF？** **只天然满足 2NF，不自动满足 3NF！** 因为单列主键不存在“复合键的一部分”，所以不可能有部分依赖，满足 2NF；但如果非主属性之间还有传递依赖（如 `id → city_id → city_name`，表里同时存了 `city_id` 和 `city_name`），依然违反 3NF。
2. **主键是 `(order_id, product_id)`，但业务规定一张订单里同一商品只能出现一次（若允许多规格需加 sku_id），这时判断 2NF 看哪个候选键？** 看**真实业务候选键**，不能只看代码里写的 PRIMARY KEY 定义。如果 `order_id + product_id` 实际上不唯一而需要加 `sku_id`，那主键声明本身就有业务 Bug，谈范式前要先纠正键定义。
3. **MySQL 里 `VARCHAR` 存逗号分隔 ID（如 `1,2,3`）然后用 `FIND_IN_SET` 查询，到底错在哪？** 它是违反 1NF 最典型实例。后果不只是“看着不规范”：一是无法利用 B+ 树索引，`FIND_IN_SET(tag_id, tag_ids)` 只能全表逐行函数计算，O(N) 慢查询；二是更新某个标签时要重写整串，无唯一约束与关联完整性保护；三是分页、计数、按标签聚合极其痛苦。应建 `article_tag(article_id, tag_id, PRIMARY KEY(article_id, tag_id))` 关联表。
4. **三大范式是最越高越好吗？** 不是。范式主要优化**写入一致性、消除修改异常并节省存储**；代价是表变多、查询 JOIN 变多。OLTP 核心交易表一般遵循 3NF 保证强一致和可维护性；而 OLAP 数仓、报表宽表、BI 星型/雪花模型（星型模型维度表本身常常故意只拆到轻度反范式）为了分析查询少 JOIN，会**主动反范式化**。一句话总结：**OLTP 重范式，OLAP 重反范式与宽表；交易保一致，分析求快。**
5. **外键约束和范式是一回事吗？** 不是一回事。范式是**逻辑模型规范**（属性该放哪张表、依赖关系如何），外键约束（FOREIGN KEY）是**数据库强制完整性的物理实现手段**。满足 3NF 的表逻辑上 `dept_id` 指向部门表，但你可以选择不在 MySQL 建物理外键（高并发互联网常为了分库分片与减少锁耦合，用逻辑外键 + 应用/异步一致性校验来保证），逻辑上它依然符合 3NF。
