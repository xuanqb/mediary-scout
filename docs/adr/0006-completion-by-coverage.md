# 0006 — 季的完结按「覆盖」判定，Emby 已有算覆盖

- 状态：已采纳
- 日期：2026-12-24

## 背景

诛仙（2022）第 4 季 26 集已全季播完，E01–E10 在 Emby、E11–E26 在网盘 `Obtained`，26 集全部有归属，但详情页一直显示「追更中」：毕业判定要求范围内每一集都是 `obtained`，而 ADR 0001 规定 Emby 命中只写 `availableInEmby`、不写 `Obtained`，所以永远 `active`。同时巡检把 Emby 命中算作已有（`have = obtained ∪ emby`），缺集为空直接走 no-op，永远补不出网盘副本，形成死锁；通知报告与聚合视图也各自重复了一份只数 `obtained` 的判定，口径互不一致。

## 决策

- 引入统一的「覆盖（Covered）」：获取范围内某一集是 `Obtained` 或 `AvailableInEmby` 之一即算覆盖。`Obtained` 仍只认网盘验证（ADR 0001 不变），Emby 命中不写 `Obtained`、不产生网盘副本。
- 季在「全季播完 且 订阅范围内每一集都 Covered」时毕业为 `completed`；只要还有已播未覆盖的集就保持 `active`。`bridgeSeason` 仍是 `season.status` 的唯一写者，按覆盖事实重算。
- 毕业判定（bridge）、通知报告、详情页聚合、搜索页「已获取」标签共用同一个 `seasonFullyCovered` 规则；巡检把 no-op 结果照常落库，存量季在下一次运行自然毕业。

## 考虑过的替代方案

- **坚持必须全部网盘 `obtained` 才完结**：详情页得另造一个「已覆盖」状态并停掉追更中/重试入口，把矛盾藏起来，巡检死锁依旧。
- **让 Emby-only 的集也去网盘补一份**：与 ADR 0001「Emby 已有就不再搜索」冲突，需要另开显式策略。

## 后果

- 只在 Emby 有副本的已播集不再让季卡在「追更中」，也不再被巡检反复扫。
- 完结（Covered）与「全季播完（Fully Aired）」、`Obtained` 是三个不同概念：完结仍要求全季播完，Emby 存在仍不等于网盘已获取。
- Emby 查询失败（fail-open，ADR 0001 的「不知道」）时沿用该季已存的 `availableInEmby` 标记：不新增、不清除，也不把这些集当缺集去搜；只有 Emby 正常应答且确实没有这些集时才会清掉。未配置 Emby 不算失败（不存在 Emby 库，按空处理）。
- `completed` 是巡检终态：巡检跳过非 `active` 季，不再同步其 TMDB/Emby；TMDB 后续追加集数只在主动 run（重新入库/重试/换源/洗版）经 bridge 重算时才会退回 `active`，巡检本身不会重新打开已完结的季。
