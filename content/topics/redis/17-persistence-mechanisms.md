---
title: "Redis 的持久化机制有哪些？"
order: 17
difficulty: "中等"
frequency: "高频"
summary: "对比 RDB 快照与 AOF 日志的底层机制、fsync 策略、AOF 重写与 Redis 7 多部分 AOF 混合持久化。"
---

## 核心结论

Redis 提供两大持久化机制：**RDB（Redis Database）快照**与 **AOF（Append Only File）追加日志**，可同时开启或混合使用。

- **RDB** 生成某时间点内存数据的紧凑二进制快照，恢复加载快、文件小、日常运行期开销小，但**两次快照之间的写会在宕机时丢失**。
- **AOF** 记录所有修改数据集的写命令（RESP 协议格式），按 `appendfsync` 策略刷盘，安全性更高（`everysec` 通常最多丢约 1 秒数据），但文件更大、需要定期 **AOF 重写（BGREWRITEAOF）** 清除历史冗余命令。

重启时若开启 AOF 则**优先加载 AOF** 恢复，否则加载 RDB。Redis 5.0 起默认开启混合持久化 `aof-use-rdb-preamble yes`（AOF 基础部分用 RDB 二进制格式加速加载，尾部接增量命令）；Redis 7.0 进一步引入**多部分 AOF（Multi-Part AOF）** 机制。

## 底层原理 / 机制

### 1. RDB 快照机制

- **触发方式**：`SAVE`（主进程同步生成，期间完全阻塞读写，生产慎用）；`BGSAVE`（`fork` 子进程生成，主进程继续服务）；配置文件 `save <秒> <修改次数>` 规则自动触发（Redis 7 默认 `save 3600 1 300 100 60 10000`）；主从全量同步时主库自动触发。
- **一致性与原子替换**：子进程利用操作系统写时复制（COW）读取 fork 时刻的内存视图，先写临时 RDB 文件，完整写完后通过 `rename` 原子覆盖 `dump.rdb`，避免半截损坏文件。
- **成本**：`fork` 复制页表有短暂停顿（`latest_fork_usec` 可见），快照期间写请求触发 COW 页复制使物理内存上涨。
- **优缺点**：二进制紧凑（`rdbcompression`、`rdbchecksum`）、重启加载速度远快于重放命令日志；缺点是 RPO 粗（丢数分钟到数小时数据），备份间隔长则窗口大。

### 2. AOF 日志与 appendfsync 策略

开启 `appendonly yes` 后，每次执行完改变数据的写命令，会把命令编码为 RESP 文本追加到内存 AOF 缓冲区（`aof_buf`），事件循环结束时统一 `write()` 到 OS 页缓存，并按 `appendfsync` 决定何时 `fsync`：

- `no`：只 `write()`，由操作系统定期刷盘（通常约 30 秒）。性能最好，服务器断电可能丢几十秒数据。
- `everysec`（默认推荐）：每秒由后台 BIO 线程 `fsync()` 一次。性能接近 `no`，正常宕机最多丢约 1 秒数据（若上一次 fsync 未完成，极端延迟下可能丢约 2 秒，不能绝对承诺严格 1 秒）。
- `always`：每条写命令都 `fsync` 后才回复客户端。安全性最高，但受磁盘 IOPS 限制写 QPS 骤降，高并发基本不用。

细节：传播到 AOF 的过期命令会被重写为绝对时间（如 `EXPIRE` 转成 `PEXPIREAT`），避免重放时过期时刻偏移。

### 3. AOF 重写与 Redis 7 多部分 AOF

AOF 不断追加会让旧 `SET` 和被 `DEL` 的 key 历史一直残留。**AOF 重写**基于**当前内存真实数据集**生成最小命令集的新文件（遍历内存而非重读旧 AOF 文本；一个大集合可能用一条带多参数的写命令表示），已删除的 key 不再出现。

- **传统重写缓冲区（Redis 7 之前）**：重写期间主进程继续接写，新写命令同时写入旧 AOF 缓冲区和内存中的 AOF 重写缓冲区。子进程写完基础文件后，父进程把重写缓冲区增量追加到新文件尾部并原子切换。重写越久，内存中积压的重写缓冲越多。
- **Redis 7 多部分 AOF**：引入 `appendonlydir` 目录与 `appendonly.aof.manifest` 清单文件，把 AOF 拆成 **base（基础文件，格式由 `aof-use-rdb-preamble` 决定为 RDB 或 AOF 格式）+ 若干 incr（增量文件）+ manifest**。重写时主进程直接切到一个新的增量 AOF 文件接写新命令，不再堆积巨大的内存重写缓冲；切换时原子替换 manifest 即可，旧文件后台安全回收。
- **触发条件**：`auto-aof-rewrite-percentage 100`（较上次重写后体积增长超 100%）且达到 `auto-aof-rewrite-min-size 64mb`，或手动 `BGREWRITEAOF`。

### 4. 混合持久化与加载优先级

`aof-use-rdb-preamble yes`（默认）让重写生成的 base 文件直接用 RDB 二进制快照，重放时前半段像 RDB 一样秒级载入内存，再重放极少量尾部增量命令，兼顾恢复速度和数据安全。加载顺序上：只要 `appendonly yes`，Redis 优先读 AOF（manifest 或单文件），否则读 RDB。

## 关键对比或命令示例

| 对比维度 | RDB | AOF（everysec） |
| --- | --- | --- |
| 数据形态 | 时间点二进制快照 | 写命令日志 + RDB 格式 base |
| 文件体积与恢复速度 | 小，恢复快 | 较大，混合持久化后恢复大幅加快 |
| 数据丢失窗口（RPO） | 高（距上次快照的全部写） | 低（通常秒级以内） |
| 运行期开销 | 触发时 fork + COW | 写缓冲追加 + 每秒 fsync；重写时 fork |
| 典型用途 | 定时冷备份、异地灾备、主从全量同步 | 日常崩溃恢复实时持久化 |

```bash
# redis.conf 推荐配置
appendonly yes
appendfsync everysec
appenddirname appendonlydir
aof-use-rdb-preamble yes
auto-aof-rewrite-percentage 100
auto-aof-rewrite-min-size 64mb
save 900 1
save 300 10
stop-writes-on-bgsave-error yes

# 手动触发与状态观测
redis-cli BGSAVE
redis-cli BGREWRITEAOF
redis-cli LASTSAVE
redis-cli INFO persistence
# 关注 rdb_bgsave_in_progress、aof_rewrite_in_progress、rdb_last_bgsave_status、
# aof_last_bgrewrite_status、aof_delayed_fsync

# 离线检查工具（对备份副本执行）
redis-check-rdb /var/lib/redis/dump.rdb
redis-check-aof --fix /path/to/appendonly.aof
```

## 面试高频追问与避坑点

1. **开了 AOF `everysec`，为什么宕机重启还是丢了几秒数据？** `everysec` 的 fsync 由后台线程每秒做一次，主进程只写内存缓冲和 OS 页缓存，服务器掉电时最近 1~2 秒未刷盘的命令会丢；此外主从异步复制下，若主库宕机切换，从库还没收到的写也会丢，这与 AOF 无关。
2. **同时开了 RDB 和 AOF，只拷一份新 `dump.rdb` 覆盖旧目录重启，为什么数据没变？** 因为 `appendonly yes` 时启动优先加载旧 AOF 而忽略 RDB！这是恢复数据最常见的坑。正确做法是在停服后同时隔离/清理旧 AOF 目录（含 manifest）再放进 RDB（或临时关 AOF 加载后按需开启）。
3. **AOF 重写会读取并解析旧 AOF 文件来筛选有效命令吗？** 不会。重写子进程直接**遍历当前内存数据库**生成最简命令文件，内存当前状态就是真相，已被覆盖或删除的历史命令根本不会出现，效率远高于解析旧文件。
4. **BGSAVE 或 AOF 重写时主进程最担心什么？** fork 瞬间页表复制的停顿，以及写密集时 COW 导致物理内存暴涨。若 Linux `vm.overcommit_memory=0` 内存余量不足会 fork 失败；且 `stop-writes-on-bgsave-error yes`（默认）会在 BGSAVE 持续失败时**拒绝写命令**保护数据，恢复 BGSAVE 成功后自动解除。
5. **生产上如何做异地灾备持久化？** 以 RDB 为主：在低峰期触发 BGSAVE 生成一致性快照后拷贝静态文件到异地（或用 `redis-cli --rdb backup.rdb` 远程拉取快照而不落本地磁盘），配合 `redis-check-rdb` 校验；同时保留主库 AOF 做日常故障恢复。两者职责不同，AOF 保证单节点少丢数据，RDB 便于跨机房冷备。
