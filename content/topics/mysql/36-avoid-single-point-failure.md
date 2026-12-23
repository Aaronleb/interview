---
title: "如何在 MySQL 中避免单点故障？"
order: 36
difficulty: "中等"
frequency: "高频"
summary: "对比 MHA、InnoDB Cluster、MGR 等高可用方案与防脑裂切换机制。"
---

## 核心结论

避免 MySQL 单点故障的核心思路是**消除单实例依赖：通过冗余部署多个数据库节点 + 基于主从复制同步数据 + 具备自动故障检测与切换能力的高可用组件 + 故障后的数据一致性与防脑裂保障**。基础的一主一从复制本身只解决“有备份数据”的问题，**没有自动切换就不能算完整的高可用方案**。生产级方案通常要求：主库故障时能在秒级到分钟级内选出数据最新、最完整的新主库，应用连接能自动重定向到新主库，且旧主库恢复后不会以“双主”身份同时接受写入（脑裂）。同时还要区分**实例级高可用**（主备/集群切换）与**机房级高可用**（跨可用区/跨地域容灾）。

## 底层原理 / 机制

### 1. 高可用闭环的四个关键环节

1. **数据冗余与复制**：通过 binlog 主从复制将数据同步到从库。异步复制性能最好但主库宕机可能丢最后未传事务；半同步复制（`rpl_semi_sync` 插件，5.5+）在主库收到至少一个从库 ACK 后才向客户端返回提交成功（取决于 `rpl_semi_sync_master_wait_point` 是 `AFTER_SYNC` 还是 `AFTER_COMMIT`），大幅降低丢数据概率。
2. **故障检测（Failure Detection）**：监控探活不能只看 TCP 端口通不通，还要检查实例是否可读写、是否挂起、复制线程是否存活，并结合多节点投票或租约机制避免网络抖动造成误判（误判切换往往比短暂故障更危险）。
3. **选主与提升（Failover / Switchover）**：计划内切换叫 Switchover（先停写旧主、确认从库追平 relay log、再提升从库，数据零丢失）；计划外故障叫 Failover（需从候选从库中挑选 binlog/relay log 位点或 GTID 集合最靠前、与旧主差异最小的节点，并尽可能补齐缺失事务）。
4. **流量切换与防脑裂（Fencing）**：通过 VIP（虚拟 IP 漂移）、DNS 切换、代理层路由（ProxySQL/MyCat 等）或注册中心通知应用变更数据源。旧主若未真正宕死（如网络隔离），必须通过 STONITH（断电/重启）、网关隔离或设置 `read_only`/`super_read_only` 阻止其继续写入，防止双主数据冲突。

### 2. 主流高可用方案对比

- **Keepalived + VIP + 主从**：轻量常见。Keepalived 通过 VRRP 把 VIP 漂到新主，需配合外部脚本完成 MySQL 主从角色提升。缺点是依赖二层网络（跨网段/云环境受限）、双机脑裂防护较弱、不自动处理多从库位点对齐。
- **MHA（Master High Availability Manager）**：经典 Perl 方案，管理节点监控主库，故障时从多个从库中选择最新 relay log 最全者提升为主，并通过 binlog 补偿让其他从库对齐新主。MHA 本身也有单点问题（需部署 Manager 高可用），且对 GTID 新特性适配和长期维护状态不佳，新项目逐渐减少采用。
- **Orchestrator（GitHub 开源）**：拓扑感知强，支持自动/手动恢复、伪 GTID 或 GTID 位点匹配、跨机房拓扑，自带 Web UI 和 raft 高可用，曾是很多大厂选择。
- **MySQL InnoDB Cluster / InnoDB ReplicaSet**：官方集成方案。InnoDB ReplicaSet 基于异步复制 + MySQL Router 路由；InnoDB Cluster 基于组复制 MGR（Group Replication），提供多节点一致性保障与自动故障检测选主，搭配 MySQL Shell（AdminAPI）和 MySQL Router 管理连接。InnoDB ClusterSet 进一步支持跨地域的集群级容灾（主集群故障时手动/受控切换到灾备集群）。
- **MGR（MySQL Group Replication）**：支持单主模式（Single-Primary，默认推荐）和多主模式。基于 Paxos 变体（XCom）做组内成员表决与事务共识，多数派存活才能继续写入，天然具备防脑裂能力，但要求网络延迟低、节点数建议奇数（如 3 节点容忍 1 节点故障），对跨地域高延迟网络不友好。
- **云厂商 RDS 高可用版**：底层通常为一主一备/一主多备跨可用区部署，结合本地盘或共享存储（云盘/ PolarFS 类架构）与云平台管控自动切换，业务只需使用固定连接地址。

## 关键对比或 SQL 示例

| 方案 | 切换触发 | 防脑裂能力 | 数据丢失风险 | 适用场景 |
| --- | --- | --- | --- | --- |
| 主从 + Keepalived VIP | 脚本探测 + VIP 漂移 | 较弱（依赖脚本隔离） | 异步复制下可能丢未同步事务 | 小型业务、单机房低成本高可用 |
| MHA / Orchestrator | 管理节点/raft 集群自动判断 | 中等（依赖外部隔离） | 尽力补齐 relay log，旧主 binlog 未传部分仍可能丢 | 自建多从库传统机房架构 |
| MGR 单主模式 | 组内多数派自动选主 | 强（多数派投票机制） | 可配置事务认证与持久化级别控制 | 对一致性要求高、低延迟网络集群 |
| 云 RDS 多可用区 | 云管控平台自动切换 | 云厂商封装保障 | 跨 AZ 强同步/半同步下极低 | 希望免运维、标准化 SLA 的业务 |

```sql
-- 检查复制与只读状态（主库只读、从库严格只读）
SELECT @@global.read_only, @@global.super_read_only;
SELECT @@global.gtid_mode, @@global.enforce_gtid_consistency;

-- 主库启用半同步复制插件（主库插件名为 rpl_semi_sync_master，文件 semisync_master.so）
INSTALL PLUGIN rpl_semi_sync_master SONAME 'semisync_master.so';
-- 从库对应安装 rpl_semi_sync_slave，文件 semisync_slave.so（需先在主库设置 rpl_semi_sync_master_enabled=ON）

-- 查看从库复制状态关键字段（8.0.22+ 推荐 SHOW REPLICA STATUS，旧版用 SHOW SLAVE STATUS）
SHOW REPLICA STATUS\G
-- 重点观察：Replica_IO_Running、Replica_SQL_Running、Seconds_Behind_Source、Retrieved_Gtid_Set、Executed_Gtid_Set

-- 提升从库为主前的手动检查：先停止接收业务写、确认 relay log 应用完毕再放开读写
STOP REPLICA IO_THREAD;
SHOW PROCESSLIST;
SET GLOBAL read_only = OFF;
SET GLOBAL super_read_only = OFF;
```

## 面试高频追问与避坑点

1. **主从复制能避免单点故障吗？** 只能避免“数据没有第二份副本”，不能避免“服务不可用”。如果应用连接串写死主库 IP，主库宕机后从库不会自动变主、应用也不会自动连过去，业务照样中断。
2. **主库宕机后如何尽量减少数据丢失？** 优先采用半同步复制（`AFTER_SYNC` 级别）并配置超时后降级策略；若用异步复制，故障恢复时应先尝试拉起旧主抢救 binlog（或从 binlog 备份恢复缺失事务），再让其他从库追齐 GTID。MHA 的亮点之一就是尝试从崩溃的旧主抢救 binlog 尾部。
3. **什么是脑裂，怎么防？** 旧主因网络分区未收到客户端断开、新主已被提升并写入，导致两边数据分叉。防范手段包括：多节点 quorum/多数派共识（MGR/etcd 类协调器）、第三方仲裁节点、STONITH 强制隔离旧主、网络层封禁旧主 3306 写流量，以及应用侧写前校验拓扑。
4. **为什么高可用方案常要求奇数个节点？** 对于基于投票共识的组件（MGR、Orchestrator/raft、etcd），3 节点容忍 1 节点故障、5 节点容忍 2 节点故障；4 节点同样只能容忍 1 个故障，相比 3 节点多占一台机器却不提升容错能力，所以奇数节点性价比更高。
5. **从库升级为新主后，其他从库直接指向新主会不会报错？** 如果直接从库接收过旧主已执行但新主尚未执行的事务，GTID 集合会产生冲突（“从库执行了主库没有的事务”）。需要通过 `RESET REPLICA ALL` 配合重新 provisioning（克隆/备份恢复）或高可用工具自动做事务跳过/位点补偿来解决。