# wait_complete 入库任务创建后未立即开始整季获取（已修复）

- 提出方：USAPI 侧（2026-12-17 联调烟测发现）
- 接收方：巡影（mediary-scout）
- 关联文档：`docs/usapi-ingest-integration.md` v1.2 §2.3 / §4、`docs/adr/0005-ingest-acquisition-policy.md`
- 状态：已实现（2026-12-17）

> 实现记录：新增共用命令 `queueSeasonWashRun` / `enqueuePendingSeasonWash`（`packages/workflow/src/commands.ts`）；`wait_complete` 分支与 Web `queueSeasonWash` 在 `stage === "pending"` 时立即入队；巡检洗版 pass 改为复用 `queueSeasonWashRun`；`usapi-ingest-integration.md` 升至 v1.2、ADR 0005 同步。测试：`packages/workflow/tests/season-wash-queue.test.ts`、`apps/web/lib/ingest-api/create.test.ts`、`packages/workflow/tests/season-wash-patrol.test.ts`。

## 1. 问题一句话

`POST /api/v1/ingest/tasks` 的 `wait_complete` 分支在「创建时该季已全季播完」的情况下，只登记了洗版记录和 `reserved` 占位 run，没有立即创建可执行的 `queued` run；实际整季获取要等到下一个每日巡检 slot 才开始，与创建响应里的 `message: "已受理，开始整季获取"` 不符。

## 2. 现象与复现（2026-12-17 烟测）

- `request_id=usapi-smoke-20261217-acq01`
- `task_id=ingest_b6930fed6a424e6bac365b3ce2a90bf6`
- 媒体：TMDB `171802` 第 1 季，`options.acquisition: "auto"`（电视剧货架解析为 `wait_complete`）
- 创建返回 `202` + `following` + `acquisition: "wait_complete"` + `message: "已受理，开始整季获取"`，但实际没有立刻搜索/转存；要等下一个巡检 slot 才创建 `queued` 的 `season_wash` run，任务状态才推进到「已全季播完，正在整季获取/换新（已处理 0/N 集）」。
- 对比：`track_ongoing` 路径的 `queueTrackingInitialization` 创建时直接写 `queued` run，后台 worker 轮询（`apps/web/lib/background-worker.ts`，默认 3s）马上领取执行。
- 另外，Web 手动登记洗版 `queueSeasonWash`（`apps/web/lib/workflow-runtime.ts`）也有同样的延后，文案写的是「下一轮巡检开始执行」。

## 3. 现状代码链路

| 环节 | 位置 | 行为 |
|---|---|---|
| 创建入口 | `apps/web/lib/ingest-api/service.ts` 的 `queueTask`（`wait_complete` 分支，约 413–457 行） | 调 `registerSeasonWash`，然后直接返回 `following`（`workflowRunId: null`） |
| 洗版登记 | `packages/workflow/src/commands.ts` 的 `registerSeasonWash`（约 162–285 行） | 未追踪的季：创建一条 `status: "reserved"` 的 `season_wash` workflow run 占位（仅作追踪锚点，不执行）+ `season_washes` 记录（`stage` 为 `pending` 或 `waiting`）；已追踪但未洗版的季：只补 `season_washes` 记录。返回 `{ status: "queued" \| "already_washing" \| "blocked" \| "already_running" \| "target_unavailable", trackedSeasonId, stage }` |
| 真正入队 | `packages/workflow/src/worker.ts` 的 `runScheduledType3Monitoring` 洗版 pass（约 868–954 行） | 对 `stage === "pending"` 的洗版记录 `reserveWorkflowRun` 创建 `kind: "season_wash"`、`status: "queued"` 的 run（`blockIfTitleHasActiveRun: true`、`requireTrackedSeason: true`、`keepCurrentEpisodes: true`），并 `updateSeasonWash(lastAttemptAt)`；`not_tracked` 时清理洗版记录 |
| 巡检触发 | `apps/web/lib/workflow-runtime.ts` 的 `runScheduledType3Now`（约 2326 行） | 按 `daily_sweep_times` 的 slot 触发，默认只有北京时间 `06:00` 一个 slot（最多 6 个/天） |

要点：

- `reserved` 不属于 active 状态（`isActiveWorkflowStatus` 只认 `queued` / `running`），所以「登记完立刻再 reserve 一个 `queued` 的 `season_wash` run」不会被自己的 `reserved` 锚点阻塞；与巡检 pass 的做法一致。
- `registerSeasonWash` 目前不返回可执行 run 的信息，未追踪季路径返回的 `trackedSeasonId` 也没有带回 `state.season` / `state.episodes`；新命令需要重新读取该季的 tracked state（或让 `registerSeasonWash` 一并返回）。
- ingest 侧 season 上带有 `providerMode: true` 与可选 `providerQuality`（`queueTask` 里构造），巡检 pass 用的就是 `state.season` / `state.episodes`，复用同一条路径即可保留 providerMode 约束。

## 4. 期望行为

1. **创建时该季已全季播完（`stage = pending`）**：登记后立即创建 `queued` 的 `season_wash` run，让队列 worker 马上执行，不等巡检；`已受理，开始整季获取` 文案才名副其实。
2. **创建时仍在连载（`stage = waiting`）**：保持现状——不搜索、不转存，全季播完检测仍由巡检同步 TMDB 负责（不要求创建时立刻搜索）。
3. **已存在 wash 记录且 `stage = pending`**（`already_washing` + pending，如上次未跑或失败待重试）：也应触发一次立即入队；已有 active run 时保持幂等跳过（不报错、不重复创建）。
4. **Web 手动登记洗版** `queueSeasonWash` 在 `stage = pending` 时同样立即入队，对应文案改为「已全季播完，已开始整季洗版」之类（不再写「下一轮巡检开始执行」）。

## 5. 实现建议

- 把 `worker.ts` 洗版 pass 中「reserve `queued` 的 `season_wash` run + `updateSeasonWash(lastAttemptAt)` + `not_tracked` 清理」抽成共用命令（如 `queueSeasonWashRun`，放在 `packages/workflow/src/commands.ts` 或 `season-wash.ts`），在 `ingest-api/service.ts` 的 `wait_complete` 分支拿到 `stage === "pending"` 后立即调用；Web `queueSeasonWash` 同样调用。
  - 参数与巡检 pass 保持一致：`blockIfTitleHasActiveRun: true`、`requireTrackedSeason: true`、`keepCurrentEpisodes: true`，审计事件 `season_wash_queued`。
  - 返回值区分「已入队（含 workflowRunId）」「已有 active run（幂等跳过）」「未追踪（清理洗版记录）」。
- 或让 `registerSeasonWash` 在 `stage === "pending"` 时直接创建 `queued` run；但需保留现有 `reserved` 锚点语义，并确保 `blocked`（未处理换源留言/待换集）、`already_running`（该作品有 active run → ingest 返回 `failed` + `TEMPORARY_FAILURE` 可重试）行为不变，不要引入新的失败模式。
- `ingest` 的 `wait_complete` 分支：
  - `registration.stage === "pending"` 且 `status` 为 `queued` 或 `already_washing` 时调用共用命令；入队成功后 `followingTask` 可带上新的 `workflowRunId`（当前是 `null`）。
  - `already_washing` + pending 但作品已有 active run：保持幂等跳过，仍返回 `following`，不要变成 `failed`。
  - `blocked`、`already_running`、`target_unavailable` 的错误映射保持不变。
- 巡检洗版 pass 保留，继续负责 waiting→pending 翻转、失败重试和兜底；重复 sweep 由 `reserveWorkflowRun` 的 active-run 阻塞保证幂等。
- 保持 providerMode 约束（不触发 Emby 扫描、不发通知等）；LLM/115 凭证异常时 run 正常转 `failed`，由现有状态推导上报。

## 6. 需同步的文档

- `docs/usapi-ingest-integration.md`（升至 v1.2 或勘误）：
  - §2.3「等完结洗版」：把「播完后由巡检整季获取」「已全季播完的季登记后，下一轮巡检直接进入获取」改为「已全季播完的季登记后立即入队整季获取；等待中的季全季播完后由巡检触发」。
  - §4「任务生命周期」中「全季播完后由巡影内部触发整季获取」相应补充「已播完的季在登记时即入队」。
  - 验收用例 27：「登记后下一轮巡检直接整季获取」→「登记后立即整季获取」。
- `docs/adr/0005-ingest-acquisition-policy.md`「决策 · 执行」段同样改为「已全季播完的季登记后立即入队整季获取；等待中的季全季播完后由巡检触发」。
- 改完请告知 USAPI 侧，由 USAPI 同步其 `docs/media-ingest-provider-api.md` 对应表述。

## 7. 验收标准

**单测**（可放在 `apps/web/lib/ingest-api/service.test.ts`、`packages/workflow/tests/season-wash-patrol.test.ts`、`packages/workflow/tests/ingest-tasks.test.ts`）：

- 已全季播完 + `auto` 创建后，存在 `status: "queued"` 的 `season_wash` run（或 worker 可立即 claim）；
- `waiting` 分支仍只有 `reserved` 锚点、无 `queued` run；
- `already_washing` + pending 会入队；已有 active run 时幂等跳过；
- 作品有 active run 时仍返回 `already_running` / `TEMPORARY_FAILURE`；
- `blocked`（换源留言/待换集）行为不变；
- 验证命令：`npx vitest run apps/web/lib/ingest-api/service.test.ts packages/workflow/tests/season-wash-patrol.test.ts packages/workflow/tests/ingest-tasks.test.ts`，全量 `npm run check`。

**手工**：

- 用新 `request_id` 创建一部已播完的电视剧（如 TMDB `171802` 第 1 季），不点巡检；查询任务应很快从「已全季播完，正在整季获取/换新（已处理 0/N 集）」推进到 `completed`。
- 创建一部仍在连载的电视剧：仍为 `following` + 「等全季播完（已播 X/Y 集）」，无 `queued` run，无搜索/转存。
