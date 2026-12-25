# 架构速览

网页端只负责入队；常驻的 worker 驱动一个沙盒里的 agent。agent 只有少量、会被记录的权限，所有真正改动网盘的动作都由确定的流程执行，做完再读回网盘上的真实状态来验证。

```mermaid
flowchart LR
    UI["网页<br/>(Next.js)"] -->|入队| Q["Postgres / SQLite<br/>队列 + 任务状态"]
    Q --> W["进程内 worker"]
    W --> AG["沙盒 agent"]
    AG -->|搜索| SRC["PanSou / Prowlarr"]
    AG -->|转存| DR["115 / 夸克"]
    AG -->|读回| DR
    EMBY["Emby"] -->|已有集 / 电影| AG
    AG -->|落盘后扫描| EMBY
    AG -->|验证并标记| Q
    Q -->|实时| UI
    CRON["定时巡检"] -->|只补缺集| Q
```

- 状态存在 **Postgres**（Docker 部署；SQLite 仅用于开发与测试），worker 重启后任务能接着跑：agent 按网盘和数据库里的真实状态重来，不靠缓存的对话记录。
- 影视信息来自 **TMDB**（内置代理兜底，开箱即用）；资源搜索用 **PanSou**，可选再接 **Prowlarr**（磁力 / 种子索引器）。

更细的模块拆解见 [架构深度分析](architecture-deep-dive.md)（2026-06 的快照，部分细节已变；改代码前以本页下方的代码地图为准）。

## 代码地图

按「要改什么」找入口：

| 任务 | 主要文件 | 容易漏掉的接线 |
|---|---|---|
| 巡检 / 定时扫描 | `packages/workflow/src/worker.ts`（`runScheduledType3Monitoring`：先扫留言、待换、洗版，再入队） | 冻结盘跳过（`onFrozenDrive`）、作品级互斥（同一作品的同类 run 只能有一个）、等待态季跳过普通巡检 |
| 加一种 run 类型（`WorkflowKind`） | `packages/workflow/src/domain.ts`（联合类型）→ `repository.ts`（`KIND_HAS_QUEUE_CLAIMER` / `KIND_OWNS_TRACKING` 两张表）→ `worker.ts` 或独立文件（`runQueuedXxx` 执行）→ `apps/web/lib/workflow-runtime.ts`（`runNextQueuedWorkflowNow` 按 kind 分发） | 每个按 kind 分支的表/特判：`staging-janitor.ts` 的 `TITLE_BLOCK_KINDS`、`repository.ts` / `sqlite.ts` / `postgres.ts` 的断点恢复与 untrack 特判（搜 `"replace_request"` 可见全部）、`worker.ts` 失败重试时是否保留集状态（`keepEpisodes`）、UI 文案表（`run-trace.tsx`、`activity-feed.tsx`、`activity-season-label.ts`） |
| 季/集获取 run（含换源、洗版） | `runner-v2.ts`（包装 v2 调用与落盘）→ `acquisition-v2/orchestrator.ts`（主流程）→ `acquisition-v2/sandbox.ts`（工具与权限边界，旧文件保护）→ `acquisition-v2/workflow-v2-bridge.ts`（状态推导、通知文案） | 提示词/工具注册在 `agent-loop.ts`、`task-agents.ts`、`user-request-block.ts`；通知组装在 `notification-report.ts`；洗版入口与目标集在 `season-wash.ts` / `season-wash-run.ts`；洗版触发时机（已播完的季登记后立即入队，等待中的季由巡检在全季播完后触发；冷却期 1 天、登记前实时同步、pending 可退回 waiting、目标集上界为已播集数）以 ADR 0004 / 0005 与 `docs/usapi-ingest-integration.md` 为准，改触发逻辑时三处一起同步；洗版中的季不参与普通巡检，进度由洗版 pass 经 `updateTrackedSeasonProgress` 回写季行（季行是已播/总集数唯一口径） |
| 持久化（Postgres / SQLite / InMemory） | `repository.ts`（端口 + InMemory 实现）、`sqlite.ts`、`postgres.ts`（建表 DDL 在各自 `ensureSchema`） | 每加一个 Store 方法要同步三端，并把行为写进 `packages/workflow/tests/repository-contract.ts`——同一份契约在 InMemory、SQLite、真实 Postgres（CI）上跑；不写进去，Postgres SQL 就没有自动验证。每加一种领域状态（如 `season_washes`）也要检查 `untrackTitle` 的清理 |
| 季/集状态与「全季播完」「已完结」判定 | `domain.ts` 的 `seasonFullyCovered`（覆盖 = `obtained ∪ availableInEmby`，见 [ADR 0006](adr/0006-completion-by-coverage.md)） | 四处共用同一规则：`acquisition-v2/workflow-v2-bridge.ts`（唯一写 `season.status`）、`notification-report.ts`、`apps/web/lib/title-hub.ts`、`search-view.ts`；Emby 查询失败时 `worker.ts` 的 `embyEpisodesForRun` 保留已存 `availableInEmby` 标记 |
| 详情页 / 媒体库展示与操作 | `apps/web/app/show/[tmdbId]/page.tsx`、`apps/web/lib/title-hub.ts`（聚合季/集/洗版/待换/留言状态） | Server action 在 `apps/web/app/actions.ts`，入队走 `apps/web/lib/workflow-runtime.ts`（如 `queueSeasonWash` / `cancelSeasonWash`）；留言组件 `apps/web/components/user-message-thread.tsx`；洗版季的已播/总集数统一走 `title-aggregate.ts` 的 `reconcileWashProgress`（媒体库卡片、详情页、搜索摘要共用），「追更中」用 `seasonStillAiring` 只判未播集 |
| 跨服务交付（USAPI 接盘） | `docs/usapi-ingest-integration.md`（交付目录、staging、验收约定） | USAPI 在相邻仓库 `../universal-service-api`，115 watcher 在 `app/services/p115.py`：只忽略路径含 `staging-` 的临时目录，文件一落入 `Season NN` 等交付目录就立刻识别并搬到 `/115/影视/...`。所以巡影不能假设落入季目录的文件在复核时还在——洗版/换源的落地证据以 `moveToSeason` 的读回为准（`acquisition-v2/sandbox.ts` 的 `landedInTarget`） |

## 验证命令（与 CI 一致）

改动 `packages/workflow` 后先 `npm run build:workflow`（`apps/web` 通过 `@media-track/workflow` 引用的是 `dist/`）。

```bash
npm run build:workflow   # 生成 workflow dist，web 的类型检查依赖它
npm run lint
npm run typecheck        # 依次跑 packages / apps/web / workers/tmdb-proxy 三个 tsc 项目
npm test                 # vitest 全量
npm run build:web        # Next 生产构建（无数据库也能编过）
npm run check            # = build:workflow + lint + typecheck + build:web（空库）+ test
```

- 单测失败时用 `npx vitest run <文件>` 复跑；要程序化看失败名单用 `--reporter=json --outputFile=...`，不要反复全量重跑。
- `.github/workflows/ci.yml` 额外带 Postgres 服务并设置 `MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL` 跑 `*.pg.test.ts`；本地没有 Postgres 时这些测试会静默跳过，要验证 Postgres 实现需先起 `docker-compose` 里的数据库并设置该变量。
- 有未处理换源留言 / 待换集时禁止洗版登记、洗版中的季暂停换源留言、取消洗版保留旧文件等规则见 [ADR 0004](adr/0004-season-wash.md)；术语见根目录 `GLOSSARY.md`。
