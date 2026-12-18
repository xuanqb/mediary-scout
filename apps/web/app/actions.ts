"use server";

import { revalidatePath } from "next/cache";
import { queueCandidateSeries, queueCandidateTracking, reserveCandidate } from "../lib/workflow-runtime";
import type { LibraryDirNames } from "../lib/workflow-runtime";
import { assertNotDemo } from "../lib/demo-mode";
import { userMessageDrive } from "@media-track/workflow";

/**
 * Acquire-time LLM pre-check (issue #52) — NARROWED with the shipped free preset:
 * 零配置时 resolveAgentModelConfig 回落 FREE_LLM_PRESET，不再拦截（开箱即用）；
 * acquireLlmPreflightError 只拦半截配置（baseURL/modelId 一空一非空）——那种
 * run 入队后会在 claim 前死于 llmConfigError 且无人收尸（ghost run），所以在
 * 点击时用同一条文案友好拦下（详见其注释）。
 */
async function acquireLlmNotConfigured(): Promise<RequestTrackingActionResult | null> {
  const { getCurrentAccountId, acquireLlmPreflightError } = await import("../lib/workflow-runtime");
  const message = await acquireLlmPreflightError(await getCurrentAccountId());
  return message ? { status: "llm_not_configured", message } : null;
}

export interface TestStorageConnectionResult {
  ok: boolean;
  status: "active" | "frozen";
  message: string;
}

/** Settings "测试连接": probe a drive's cookie. A dead cookie freezes the drive
 *  (no acquisition/patrol until re-bound); a healthy one reactivates it. */
export async function testStorageConnectionAction(
  storageId: string,
): Promise<TestStorageConnectionResult> {
  assertNotDemo();
  const { testConnection, getCurrentAccountId } = await import("../lib/workflow-runtime");
  const result = await testConnection(await getCurrentAccountId(), storageId);
  revalidatePath("/settings");
  return result;
}

export interface UnbindStorageActionResult {
  ok: boolean;
  message: string;
}

/** Settings「取消绑定」: hard-remove the drive from the account (frees the physical
 *  drive + drops its cookie), keeping tracking data so re-binding the same drive
 *  restores it. Refused while the drive has an in-flight acquisition. */
export async function unbindStorageAction(storageId: string): Promise<UnbindStorageActionResult> {
  assertNotDemo();
  const {
    requireAuthenticatedAccountId,
    getWorkflowRepository,
    clearPan115GlobalMirrorForUnboundDrive,
  } = await import("../lib/workflow-runtime");
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const repository = getWorkflowRepository();

  // Atomic ownership + active-run guard (closes TOCTOU between check and delete).
  const result = await repository.tryUnbindConnectedStorage(accountId, storageId);
  if (!result.ok) {
    if (result.reason === "active_runs") {
      return { ok: false, message: "该盘还有获取任务在进行，完成或取消后再取消绑定。" };
    }
    return { ok: false, message: "未找到该网盘。" };
  }

  if (result.storage.provider === "pan115") {
    // Best-effort: unbind already committed; mirror cleanup must not fail the action.
    try {
      await clearPan115GlobalMirrorForUnboundDrive(result.storage.providerUid, repository);
    } catch {
      // leave stale mirror; next bind/unbind or cookie probe can reconcile
    }
  }

  revalidatePath("/settings");
  revalidatePath("/");
  return { ok: true, message: "已取消绑定（追踪记录已保留，重新绑定同一块盘即可恢复）。" };
}

/** Settings「媒体库目录」: per-drive root + four shelf directory names. Saving
 *  re-resolves/creates the tree; existing tracked seasons keep their old dirs. */
export async function saveDriveLibraryDirsAction(input: {
  storageId: string;
  dirs: LibraryDirNames;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const { saveDriveLibraryDirs } = await import("../lib/workflow-runtime");
  try {
    await saveDriveLibraryDirs(input);
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : String(error) };
  }
  revalidatePath("/settings");
  return { success: true };
}

/** Settings「SmartStrm 自动入库」: the external SmartStrm instance a landed run
 *  pokes so it generates .strm for Emby. Disabling clears the pending queue (a
 *  debounced task must not fire minutes later after the user turned it off). */
export async function saveSmartStrmConfigAction(input: {
  config: {
    enabled: boolean;
    url: string;
    authorization: string;
    quietSeconds: number;
    maxWaitSeconds: number;
    retries: number;
    incremental: boolean;
    dirTimeCheck: boolean;
    delaySeconds: number;
    embyRefreshSeconds: number;
    openlistUrl: string;
    openlistUsername: string;
    openlistPassword: string;
  };
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    // 服务端会向用户填写的任意地址发 POST —— 与 PanSou 探活同一类 SSRF 面，
    // 因此同样只允许站主修改（多用户下非站主只读）。
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "只有站主可以修改自动入库配置。" };
    }
    const {
      parseSmartStrmConfig,
      readSmartStrmConfig,
      saveSmartStrmConfig,
      SMARTSTRM_PENDING_SETTING_KEY,
    } = await import("../lib/smartstrm-webhook");
    const { getWorkflowRepository, getCurrentAccountId } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    const existing = await readSmartStrmConfig(accountId);
    const next = parseSmartStrmConfig(
      JSON.stringify({
        ...input.config,
        // Blank in the form = "keep the saved one" (never echoed back).
        authorization: input.config.authorization.trim() || existing.authorization,
        openlistPassword: input.config.openlistPassword.trim() || existing.openlistPassword,
      }),
    );
    if (next.url && !/^https?:\/\//i.test(next.url)) {
      return { success: false, message: "Webhook 地址需以 http:// 或 https:// 开头。" };
    }
    if (next.enabled && !next.url) {
      return { success: false, message: "启用自动入库前请先填写 SmartStrm Webhook 地址。" };
    }
    if (next.openlistUrl && !/^https?:\/\//i.test(next.openlistUrl)) {
      return { success: false, message: "OpenList 地址需以 http:// 或 https:// 开头。" };
    }
    if (next.openlistUrl && (!next.openlistUsername || !next.openlistPassword)) {
      return { success: false, message: "配置 OpenList 目录刷新需同时填写地址、用户名和密码。" };
    }
    await saveSmartStrmConfig(accountId, next);
    if (!next.enabled) {
      await repository.setAccountSetting(accountId, SMARTSTRM_PENDING_SETTING_KEY, "");
    }
    revalidatePath("/settings");
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

/** Settings 网盘卡「测试发送」: one real a_task for that drive's 电影 shelf,
 *  using its effective task name (saved override or derived default) and path.
 *  Never queued or logged. */
export async function testSmartStrmWebhookAction(input: {
  storageId: string;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "只有站主可以测试自动入库 Webhook。" };
    }
    const { testSmartStrmWebhook, readSmartStrmConfig, refreshOpenListForStoragePath } =
      await import("../lib/smartstrm-webhook");
    const { getCurrentAccountId, getWorkflowRepository, resolveDriveSmartStrmTarget } = await import(
      "../lib/workflow-runtime"
    );
    const { libraryDirNamesFromPayload } = await import("../lib/smartstrm-task-name");
    const accountId = await getCurrentAccountId();
    const existing = await readSmartStrmConfig(accountId);
    if (!existing.url) {
      return {
        success: false,
        message: "请先在「巡检与通知 → SmartStrm 自动入库」保存 SmartStrm Webhook 地址。",
      };
    }
    const target = await resolveDriveSmartStrmTarget({
      accountId,
      storageId: input.storageId,
      category: "movies",
    });
    if (!target) {
      return {
        success: false,
        message: "该网盘未开启「触发 SmartStrm 自动入库」，请先勾选并保存。",
      };
    }
    if (existing.openlistUrl) {
      try {
        const drives = await getWorkflowRepository().listConnectedStorages(accountId);
        const drive = drives.find((item) => item.id === input.storageId);
        const mountPrefix = drive ? libraryDirNamesFromPayload(drive.payload).mountPrefix : undefined;
        await refreshOpenListForStoragePath(existing, target.storagePath, mountPrefix);
      } catch (error) {
        return {
          success: false,
          message: `OpenList 刷新目录缓存失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const result = await testSmartStrmWebhook({
      url: existing.url,
      authorization: existing.authorization,
      taskName: target.taskName,
      storagePath: target.storagePath,
    });
    return result.success
      ? { success: true, message: result.message }
      : { success: false, message: result.message };
  } catch (error) {
    return { success: false, message: `测试失败：${String(error)}` };
  }
}

/** Manual shelf override: 电影 / 电视剧 / 综艺 / 动漫. */
export async function setTitleLibraryCategoryAction(input: {
  titleId: string;
  category: string;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const categories = ["movies", "tv", "variety", "anime"] as const;
  const category = categories.find((item) => item === input.category);
  if (!category) {
    return { success: false, message: "未知的媒体库分类。" };
  }
  const { setTitleLibraryCategory } = await import("../lib/workflow-runtime");
  try {
    await setTitleLibraryCategory({ titleId: input.titleId, category });
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : String(error) };
  }
  revalidatePath("/show");
  return { success: true };
}

export interface ConnectQuarkActionResult {
  ok: boolean;
  message: string;
}

/** Settings "添加网盘 → 夸克": bind a pasted 夸克 cookie as a new drive. */
export async function connectQuarkAction(cookie: string): Promise<ConnectQuarkActionResult> {
  assertNotDemo();
  try {
    const { connectQuarkCookie } = await import("../lib/workflow-runtime");
    const { providerUid } = await connectQuarkCookie(cookie);
    revalidatePath("/settings");
    return { ok: true, message: `夸克网盘已连接（账号 ${providerUid.slice(0, 10)}…）。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export interface RequestTrackingActionResult {
  status:
    | "requested"
    | "already_tracked"
    | "active_workflow"
    | "reserved"
    | "unsupported"
    // Acquire-time LLM pre-check (issue #52): no live model configured, so nothing
    // was enqueued. The UI surfaces `message` and keeps the 获取 control clickable
    // (NOT flipped to 获取中/已请求) — it is a not-started result, like `unsupported`.
    | "llm_not_configured";
  message: string;
}

export async function requestTrackingAction(input?: {
  candidateId?: string;
  currentState?: "can_request" | "already_tracked" | "active_workflow" | "can_reserve" | "reserved";
  /** Tree model: the active workspace drive — acquisition lands HERE, not the primary. */
  storageId?: string;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  if (input?.currentState === "already_tracked") {
    return {
      status: "already_tracked",
      message: "已追踪，后台会继续按缺集状态检查。",
    };
  }

  if (input?.currentState === "active_workflow") {
    return {
      status: "active_workflow",
      message: "获取任务已在运行中，不会重复创建。",
    };
  }

  if (input?.currentState === "reserved") {
    return {
      status: "reserved",
      message: "已预定，上映后会自动获取并通知你。",
    };
  }

  // 预定 an unreleased film — track it without running the agent now.
  if (input?.currentState === "can_reserve" && input?.candidateId) {
    const request = await reserveCandidate(input.candidateId, input.storageId);
    if (request.status === "unsupported") {
      return { status: "unsupported", message: request.message };
    }
    if (request.status === "already_running") {
      return { status: "active_workflow", message: "获取任务已在运行中，不会重复创建。" };
    }
    if (request.status === "already_tracked") {
      return { status: "already_tracked", message: "已追踪，后台会继续按缺集状态检查。" };
    }
    revalidatePath("/");
    return { status: "reserved", message: "已预定，上映后会自动获取并通知你。" };
  }

  if (input?.candidateId) {
    const preflight = await acquireLlmNotConfigured();
    if (preflight) {
      return preflight;
    }
    const request = await queueCandidateTracking(input.candidateId, input.storageId);
    if (request.status === "already_tracked") {
      return {
        status: "already_tracked",
        message: "已追踪，后台会继续按缺集状态检查。",
      };
    }
    if (request.status === "already_running") {
      return {
        status: "active_workflow",
        message: "获取任务已在运行中，不会重复创建。",
      };
    }
    if (request.status === "unsupported") {
      return {
        status: "unsupported",
        message: request.message,
      };
    }

    revalidatePath("/");
    return {
      status: "requested",
      message: "已加入后台队列，完成后会通知你。",
    };
  }

  return {
    status: "requested",
    message: "已收到获取请求。",
  };
}

export async function requestSeriesAction(input: {
  candidateId: string;
  // Tree model: the active workspace drive — REQUIRED (value may be undefined =
  // primary) so a non-primary acquisition can't silently mis-route. See note on
  // requestSeasonAction.
  storageId: string | undefined;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const preflight = await acquireLlmNotConfigured();
  if (preflight) {
    return preflight;
  }
  const request = await queueCandidateSeries(input.candidateId, input.storageId);
  if (request.status === "already_tracked") {
    return { status: "already_tracked", message: "全剧已追踪，后台会继续按缺集状态检查。" };
  }
  if (request.status === "already_running") {
    return { status: "active_workflow", message: "全剧获取任务已在运行中。" };
  }
  if (request.status === "unsupported") {
    return { status: "unsupported", message: request.message };
  }
  revalidatePath("/");
  return { status: "requested", message: "全剧获取已加入后台队列。" };
}

export interface ForeignWorkImportActionResult {
  status: "imported" | "failed";
  message: string;
}

export async function importForeignWorkAction(input: {
  providerFileIds: string[];
  movieTitle: string;
  year: number;
}): Promise<ForeignWorkImportActionResult> {
  assertNotDemo();
  const movieTitle = input.movieTitle.trim();
  const year = Number(input.year);
  if (!movieTitle || !Number.isInteger(year) || year < 1880 || year > 2100) {
    return { status: "failed", message: "请填写有效的电影名称与年份。" };
  }
  if (input.providerFileIds.length === 0) {
    return { status: "failed", message: "没有可入库的文件。" };
  }
  const { importForeignWorkFiles } = await import("../lib/workflow-runtime");
  try {
    await importForeignWorkFiles({
      providerFileIds: input.providerFileIds,
      movieTitle,
      year,
    });
    revalidatePath("/notifications");
    return {
      status: "imported",
      message: `已入库到 ${movieTitle} (${year})。`,
    };
  } catch (error) {
    return { status: "failed", message: `入库失败：${String(error)}` };
  }
}

export async function requestSeasonAction(input: {
  tmdbId: number;
  seasonNumber: number;
  // Tree model: the active workspace drive — acquisition lands HERE, not the
  // primary. REQUIRED (value may be undefined = primary) so every call site must
  // consciously thread the workspace; an omitted storageId silently mis-routes a
  // non-primary (e.g. quark) acquisition to the primary drive and the run never
  // shows on the workspace the user is looking at.
  storageId: string | undefined;
  /** 1-based first episode to acquire for THIS season (absent = from E01). */
  startEpisode?: number;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const preflight = await acquireLlmNotConfigured();
  if (preflight) {
    return preflight;
  }
  const { queueSeasonTracking } = await import("../lib/title-hub");
  const request = await queueSeasonTracking(
    input.tmdbId,
    input.seasonNumber,
    input.storageId,
    input.startEpisode,
  );
  if (request.status === "already_tracked") {
    return { status: "already_tracked", message: "本季已追踪。" };
  }
  if (request.status === "already_running") {
    return { status: "active_workflow", message: "本季获取任务已在运行中。" };
  }
  if (request.status === "unsupported") {
    return { status: "unsupported", message: request.message };
  }
  revalidatePath(`/show/${input.tmdbId}`);
  revalidatePath("/");
  return { status: "requested", message: `第 ${input.seasonNumber} 季已加入后台队列。` };
}

export async function requestRemainingAction(input: {
  tmdbId: number;
  // Tree model: the active workspace drive — REQUIRED (value may be undefined =
  // primary) so a non-primary acquisition can't silently mis-route. See note on
  // requestSeasonAction.
  storageId: string | undefined;
}): Promise<RequestTrackingActionResult> {
  assertNotDemo();
  const preflight = await acquireLlmNotConfigured();
  if (preflight) {
    return preflight;
  }
  const { queueRemainingSeasons } = await import("../lib/title-hub");
  const request = await queueRemainingSeasons(input.tmdbId, input.storageId);
  if (request.status === "already_tracked") {
    return { status: "already_tracked", message: "所有季都已在追踪。" };
  }
  if (request.status === "already_running") {
    return { status: "active_workflow", message: "获取任务已在运行中。" };
  }
  if (request.status === "unsupported") {
    return { status: "unsupported", message: request.message };
  }
  revalidatePath(`/show/${input.tmdbId}`);
  revalidatePath("/");
  return { status: "requested", message: "剩余季已加入后台队列。" };
}

export interface SeasonWashRequestResult {
  status: "queued" | "already_washing" | "blocked" | "already_running" | "unsupported";
  message: string;
}

/** 登记洗版：已追踪季直接挂洗版记录；未追踪季先建追踪锚点。全季播完后由巡检执行。 */
export async function requestSeasonWashAction(input: {
  tmdbId: number;
  seasonNumber: number;
  storageId: string | undefined;
}): Promise<SeasonWashRequestResult> {
  assertNotDemo();
  const preflight = await acquireLlmNotConfigured();
  if (preflight) {
    return { status: "unsupported", message: preflight.message };
  }
  const { queueSeasonWash } = await import("../lib/workflow-runtime");
  const result = await queueSeasonWash(input.tmdbId, input.seasonNumber, input.storageId);
  if (result.status === "queued") {
    revalidatePath(`/show/${input.tmdbId}`);
    revalidatePath("/");
  }
  return result;
}

/** 取消洗版：保留已换好的文件；专为洗版才追踪且无文件时一并取消该季追踪。 */
export async function cancelSeasonWashAction(input: {
  tmdbId: number;
  seasonNumber: number;
  storageId: string | undefined;
}): Promise<{ status: "cancelled" | "not_found"; message: string }> {
  assertNotDemo();
  try {
    const { cancelSeasonWash } = await import("../lib/workflow-runtime");
    const result = await cancelSeasonWash(input.tmdbId, input.seasonNumber, input.storageId);
    revalidatePath(`/show/${input.tmdbId}`);
    revalidatePath("/");
    return result;
  } catch (error) {
    return { status: "not_found", message: `取消洗版失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function untrackTitleAction(input: {
  tmdbId: number;
  // Tree model: REQUIRED (value may be undefined = primary) so the active
  // workspace is always threaded — untrack must act on the drive being viewed.
  storageId: string | undefined;
  // Disambiguates TMDB's movie/tv id namespaces (same number can be both) so
  // untracking a series never deletes a movie with the same id, and vice versa.
  mediaKind: "movie" | "tv";
  seasonNumber?: number;
}): Promise<{ status: "untracked" | "not_found" | "in_flight"; message: string }> {
  assertNotDemo();
  const { untrackTrackedTitle } = await import("../lib/workflow-runtime");
  const result = await untrackTrackedTitle(
    input.tmdbId,
    input.storageId,
    input.mediaKind,
    input.seasonNumber,
  );
  revalidatePath("/");
  revalidatePath(`/show/${input.tmdbId}`);
  if (result.status === "in_flight") {
    return { status: "in_flight", message: "获取进行中，完成或在活动页取消后再取消追踪。" };
  }
  if (result.status === "not_found") {
    return { status: "not_found", message: "该剧未在当前网盘追踪。" };
  }
  return { status: "untracked", message: "已取消追踪（网盘文件已保留）。" };
}

export interface PushSettingsActionResult {
  success: boolean;
  message?: string;
  sentTo?: string[];
}

export async function savePushSettingsAction(
  settings: Record<string, string>,
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();

    const value = settings.wecom?.trim();
    // An empty field means "leave unchanged" — the saved webhook stays masked and
    // intact, never wiped. Per-account (the worker reads each account's push
    // config via the scoped facade: account → global → env).
    if (value) {
      await repository.setAccountSetting(accountId, "push_wecom", value);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

const PUSH_CHANNEL_KEYS = ["wecom"] as const;

/**
 * Wipe a saved push channel. Empty-on-save means "leave unchanged" (so a masked
 * key is never clobbered), which left no way to REMOVE a channel — this is that
 * affordance. Storing "" makes the channel read back as unconfigured.
 */
export async function clearPushChannelAction(key: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  if (!(PUSH_CHANNEL_KEYS as readonly string[]).includes(key)) {
    return { success: false, message: "未知的推送渠道" };
  }
  try {
    const { getWorkflowRepository, getCurrentAccountId } = await import("../lib/workflow-runtime");
    await getWorkflowRepository().setAccountSetting(await getCurrentAccountId(), `push_${key}`, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveDailySweepTimesAction(times: string[]): Promise<PushSettingsActionResult> {
  assertNotDemo();
  if (!Array.isArray(times) || times.length === 0) {
    return { success: false, message: "至少保留一个时间点" };
  }
  const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
  // trim 后逐项校验；任何一项非法就整体拒绝——静默丢弃会让「已保存」和实际
  // 存储不一致（自定义客户端发脏值时尤其误导）。
  const trimmed = times.map((t) => (typeof t === "string" ? t.trim() : ""));
  if (trimmed.some((t) => !HHMM.test(t))) {
    return { success: false, message: "时间格式应为 HH:MM" };
  }
  const clean = [...new Set(trimmed)].sort();
  try {
    const { getWorkflowRepository, DAILY_SWEEP_TIMES_SETTING_KEY, MAX_DAILY_SWEEP_TIMES } = await import(
      "../lib/workflow-runtime"
    );
    if (clean.length > MAX_DAILY_SWEEP_TIMES) {
      return { success: false, message: `最多 ${MAX_DAILY_SWEEP_TIMES} 个时间点` };
    }
    await getWorkflowRepository().setSetting(DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(clean));
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function savePatrolConcurrencyAction(value: number): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, PATROL_CONCURRENCY_SETTING_KEY, MAX_PATROL_CONCURRENCY } = await import(
      "../lib/workflow-runtime"
    );
    if (!Number.isInteger(value) || value < 1 || value > MAX_PATROL_CONCURRENCY) {
      return { success: false, message: `只能是 1 到 ${MAX_PATROL_CONCURRENCY}` };
    }
    await getWorkflowRepository().setSetting(PATROL_CONCURRENCY_SETTING_KEY, String(value));
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

/** 手动触发一次全量巡检（force：跑完整 sweep 但不认领定时 slot，run-now 不吞计划）。 */
export async function runPatrolNowAction(): Promise<PushSettingsActionResult & { checked?: number }> {
  assertNotDemo();
  try {
    const { runScheduledType3, workerHasConfiguredDrive } = await import("../lib/workflow-runtime");
    if (typeof workerHasConfiguredDrive === "function" && !(await workerHasConfiguredDrive())) {
      return { success: false, message: "尚未连接任何网盘，请先在「网盘连接」中绑定网盘后再巡检。" };
    }
    const result = await runScheduledType3({ force: true });
    return { success: true, checked: result.outcomes.length };
  } catch (error) {
    return { success: false, message: `巡检失败：${String(error)}` };
  }
}

export async function savePreferredLanguageAction(
  language: string,
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, PREFERRED_LANGUAGE_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    await repository.setAccountSetting(await getCurrentAccountId(), PREFERRED_LANGUAGE_SETTING_KEY, language.trim());
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function saveQualityPreferenceAction(
  quality: string,
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, QUALITY_PREFERENCE_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    await repository.setAccountSetting(await getCurrentAccountId(), QUALITY_PREFERENCE_SETTING_KEY, quality.trim());
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function saveLlmConfigAction(input: {
  baseURL: string;
  modelId: string;
  apiKey: string;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { normalizeLlmBaseUrl, sanitizeLlmApiKey } = await import("@media-track/workflow");
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      LLM_BASE_URL_SETTING_KEY,
      LLM_MODEL_ID_SETTING_KEY,
      LLM_API_KEY_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    // Normalize base URL (the provider appends /chat/completions itself) and
    // strip all whitespace/invisible chars from the key — paste contamination
    // would otherwise silently store a wrong value (大误会).
    const baseURL = normalizeLlmBaseUrl(input.baseURL);
    // 清空服务地址 = 放弃自定义配置：没有 baseURL 的 modelId 无意义，留着只会
    // 制造半截行 —— resolveAgentModelConfig 对「url/model 双空」回落出厂免费预设
    // （apiKey 不参与判定，见其注释），半截配置照原样返回、下游 llmConfigError
    // fail-fast。所以 baseURL 为空时把 modelId 一并写空（整行清空 → 解析层回落
    // Kilo 免费池，残留 key 也会被回落分支丢弃），让设置页「清空地址保存即恢复
    // 默认」的文案为真（免费态表单预填预设值，用户通常只清地址）。baseURL 非空
    // 时行为不变：modelId 照用户输入（trim）存。API Key 语义不动（blank-keep，
    // 见下）。
    await repository.setAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY, baseURL);
    await repository.setAccountSetting(accountId, LLM_MODEL_ID_SETTING_KEY, baseURL ? input.modelId.trim() : "");
    // Only overwrite the key when the user actually typed a new one — a blank
    // submit keeps the stored key (the form never echoes it back).
    const apiKey = sanitizeLlmApiKey(input.apiKey);
    if (apiKey) {
      await repository.setAccountSetting(accountId, LLM_API_KEY_SETTING_KEY, apiKey);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

/** 一键换回出厂免费模型：把 FREE_LLM_PRESET 写进本账号 settings（与
 *  saveLlmConfigAction 同一落点），让生效配置立即回到出厂免费档。已存的
 *  API Key 不动 —— 免费池无 key 直连用不到它，用户以后再换成自己的服务时
 *  key 还在（与 saveLlmConfigAction 的 blank-keep 语义一致）。 */
export async function restoreFreeLlmAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  // 覆盖前记旧值，用于失败时的补偿回滚：两次 setSetting（baseURL、modelId）之间
  // 若第二次失败，baseURL 已是 Kilo、modelId 仍旧值 —— 持续生效的混合配置，用户
  // 不重试就不会自愈。选补偿回滚而非 repository 事务：现有 repository 只有逐 key
  // setSetting，为这相邻两次写加批量事务 API 超出本 PR 范围；两次写之间失败概率
  // 极低，回滚已把后果从「持续混合配置」降为「无变化」。undefined = 连旧值都没
  // 读到（import/账号解析就失败，第一写从未发生）→ 没有可回滚的状态，别乱写库。
  let previousBaseUrl: string | null | undefined;
  try {
    const { FREE_LLM_PRESET, normalizeLlmBaseUrl } = await import("@media-track/workflow");
    const { getWorkflowRepository, getCurrentAccountId, LLM_BASE_URL_SETTING_KEY, LLM_MODEL_ID_SETTING_KEY } =
      await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    previousBaseUrl = await repository.getAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY);
    // baseURL 走与 saveLlmConfigAction 相同的 normalize，保证写库值与
    // resolveAgentModelConfig 回落形态逐字一致（isFreeLlmPreset 按此比较）。
    await repository.setAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY, normalizeLlmBaseUrl(FREE_LLM_PRESET.baseURL));
    await repository.setAccountSetting(accountId, LLM_MODEL_ID_SETTING_KEY, FREE_LLM_PRESET.modelId);
    return { success: true };
  } catch (error) {
    // 第一写之后失败 → best-effort 把 baseURL 写回旧值。旧值为 null（从未配置）
    // 时写空串：getLlmConfig 把空串归一为 undefined，与 null 等价（saveLlmConfigAction
    // 的「整行清空」同一语义）。回滚自身失败只进日志，绝不掩盖/替换原始错误。
    if (previousBaseUrl !== undefined) {
      try {
        const { getWorkflowRepository, getCurrentAccountId, LLM_BASE_URL_SETTING_KEY } = await import(
          "../lib/workflow-runtime"
        );
        await getWorkflowRepository().setAccountSetting(
          await getCurrentAccountId(),
          LLM_BASE_URL_SETTING_KEY,
          previousBaseUrl ?? "",
        );
      } catch (rollbackError) {
        console.error(
          `[restore-free-llm-action] rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    // 内部细节（DB 报错、堆栈、路径）不回传浏览器 —— 与 web 端 runAction 的
    // 泛化错误边界同一思路（那边也是刻意丢掉异常只给固定文案）。原始错误进
    // 服务端日志供排查。
    console.error(`[restore-free-llm-action] failed: ${error instanceof Error ? error.message : String(error)}`);
    return { success: false, message: "换回失败，请稍后重试" };
  }
}

export async function testLlmConnectionAction(): Promise<{ ok: boolean; message: string }> {
  try {
    assertNotDemo();
    const { getCurrentAccountId, getAccountScopedSettings, resolveAgentModelConfig } = await import(
      "../lib/workflow-runtime"
    );
    const accountId = await getCurrentAccountId();
    // Resolve EXACTLY as the worker does (account-scoped → env → 出厂免费预设回落).
    const cfg = await resolveAgentModelConfig(getAccountScopedSettings(accountId));
    const { createAgentModel, llmConfigError } = await import("@media-track/workflow");
    // BYO + agnostic: baseURL + 模型 are required; API Key is optional (keyless
    // local LLM). Surface the same actionable, model-agnostic message the agent uses.
    const configError = llmConfigError(cfg);
    if (configError) {
      return { ok: false, message: configError };
    }
    const { generateText } = await import("ai");
    const model = createAgentModel(cfg);
    // A tiny real call — proves the base_url/model (and key, if any) actually work,
    // killing the "stored a wrong value silently" 大误会.
    await generateText({ model, prompt: "ping" });
    return { ok: true, message: `连接正常 · ${cfg.modelId}` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `连接失败：${msg.slice(0, 200)}` };
  }
}

export async function saveTmdbApiKeyAction(apiKey: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, TMDB_API_KEY_SETTING_KEY } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    // Blank submit keeps the stored key (the form never echoes it back).
    const trimmed = apiKey.trim();
    if (trimmed) {
      await repository.setAccountSetting(await getCurrentAccountId(), TMDB_API_KEY_SETTING_KEY, trimmed);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearTmdbApiKeyAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, TMDB_API_KEY_SETTING_KEY } = await import("../lib/workflow-runtime");
    await getWorkflowRepository().setAccountSetting(await getCurrentAccountId(), TMDB_API_KEY_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveAssrtTokenAction(token: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, ASSRT_TOKEN_SETTING_KEY } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const trimmed = token.trim();
    if (trimmed) {
      await repository.setAccountSetting(await getCurrentAccountId(), ASSRT_TOKEN_SETTING_KEY, trimmed);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearAssrtTokenAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, ASSRT_TOKEN_SETTING_KEY } = await import("../lib/workflow-runtime");
    await getWorkflowRepository().setAccountSetting(await getCurrentAccountId(), ASSRT_TOKEN_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function savePanSouBaseUrlAction(baseURL: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    // 探活是服务端向调用者给的任意地址发请求（issue #366 SSRF）。这个设置影响
    // 整个实例的资源搜索走向，属于站主级配置：多用户下非站主账号不得写。单用户
    // (含匿名访客) 走 resolveCurrentIsOwner 的既有判定（哨兵账号非站主，一律拒绝）。
    const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return { success: false, message: "只有站主可以修改网盘搜索源。" };
    }
    const { getWorkflowRepository, getCurrentAccountId, PANSOU_BASE_URL_SETTING_KEY, PANSOU_HEALTH_SETTING_KEY } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    const trimmed = baseURL.trim();
    // Empty = clear the override → falls back to env / public default.
    // 清空是正当操作,不必探活;顺手把上次的探活结论也清掉,否则设置页会对着一个
    // 已经不存在的自建源继续告警。
    if (!trimmed) {
      await repository.setAccountSetting(accountId, PANSOU_BASE_URL_SETTING_KEY, "");
      await repository.setAccountSetting(accountId, PANSOU_HEALTH_SETTING_KEY, "");
      return { success: true };
    }
    // 先做便宜的格式校验再花 8s 探活:少了它,一个漏写 scheme 的地址会拿到
    // 「连不上」这种含糊回复,而真正的问题是格式。agent API 侧本来就有这条校验,
    // 两个入口理应一致。
    const { probePanSou, validatePanSouBaseUrlFormat } = await import("../lib/pansou-probe");
    const format = validatePanSouBaseUrlFormat(trimmed);
    if (!format.ok) {
      return { success: false, message: format.message };
    }
    // 存之前先真打一次。以前只校验 ^https?:// ,于是一个打不通的地址会被欣然
    // 保存,之后每次获取都静默失败并报成「未找到资源」——事故里这样活了 6 天。
    const probe = await probePanSou(trimmed);
    if (!probe.ok) {
      return { success: false, message: probe.message };
    }
    await repository.setAccountSetting(accountId, PANSOU_BASE_URL_SETTING_KEY, trimmed);
    await repository.setAccountSetting(accountId, PANSOU_HEALTH_SETTING_KEY, "ok");
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function saveEmbyConfigAction(input: {
  baseUrl: string;
  apiKey: string;
  libraryNames: Record<string, string>;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      EMBY_BASE_URL_SETTING_KEY,
      EMBY_API_KEY_SETTING_KEY,
      EMBY_LIBRARY_NAMES_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
    if (!baseUrl) {
      await repository.setAccountSetting(accountId, EMBY_BASE_URL_SETTING_KEY, "");
      await repository.setAccountSetting(accountId, EMBY_API_KEY_SETTING_KEY, "");
      await repository.setAccountSetting(accountId, EMBY_LIBRARY_NAMES_SETTING_KEY, "");
      return { success: true, message: "已关闭 Emby 联动" };
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      return { success: false, message: "Emby 地址需以 http:// 或 https:// 开头。" };
    }
    const existingKey = (await repository.getAccountSetting(accountId, EMBY_API_KEY_SETTING_KEY))?.trim();
    const apiKey = input.apiKey.trim() || existingKey || "";
    if (!apiKey) {
      return { success: false, message: "请填写 Emby API Key。" };
    }
    const { probeEmby } = await import("../lib/emby-client");
    const names: Record<string, string> = {};
    for (const key of ["movies", "tv", "variety", "anime"]) {
      const value = input.libraryNames[key]?.trim();
      if (value) names[key] = value;
    }
    const probe = await probeEmby({
      baseUrl,
      apiKey,
      libraryNames: {
        movies: names.movies ?? "电影",
        tv: names.tv ?? "电视剧",
        variety: names.variety ?? "综艺",
        anime: names.anime ?? "动漫",
      },
    });
    if (!probe.ok) {
      return { success: false, message: probe.message };
    }
    await repository.setAccountSetting(accountId, EMBY_LIBRARY_NAMES_SETTING_KEY, JSON.stringify(names));
    await repository.setAccountSetting(accountId, EMBY_BASE_URL_SETTING_KEY, baseUrl);
    await repository.setAccountSetting(accountId, EMBY_API_KEY_SETTING_KEY, apiKey);
    return { success: true, message: probe.message };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearEmbyConfigAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      EMBY_BASE_URL_SETTING_KEY,
      EMBY_API_KEY_SETTING_KEY,
      EMBY_LIBRARY_NAMES_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    await repository.setAccountSetting(accountId, EMBY_BASE_URL_SETTING_KEY, "");
    await repository.setAccountSetting(accountId, EMBY_API_KEY_SETTING_KEY, "");
    await repository.setAccountSetting(accountId, EMBY_LIBRARY_NAMES_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清空失败：${String(error)}` };
  }
}

export async function saveProwlarrConfigAction(input: {  baseURL: string;
  apiKey: string;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, PROWLARR_BASE_URL_SETTING_KEY, PROWLARR_API_KEY_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    await repository.setAccountSetting(accountId, PROWLARR_BASE_URL_SETTING_KEY, input.baseURL.trim());
    const apiKey = input.apiKey.trim();
    if (apiKey) {
      await repository.setAccountSetting(accountId, PROWLARR_API_KEY_SETTING_KEY, apiKey);
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearProwlarrConfigAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, PROWLARR_BASE_URL_SETTING_KEY, PROWLARR_API_KEY_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    await repository.setAccountSetting(accountId, PROWLARR_BASE_URL_SETTING_KEY, "");
    await repository.setAccountSetting(accountId, PROWLARR_API_KEY_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

/** 海搜官方 API（idatariver 项目 b9d1）。保存前先真打一次搜索，把
 *  「key 无效 / 没余额」在保存这一刻就告诉用户 —— 否则它会一路静默成
 *  「这个源没结果」，用户永远查不到原因。 */
export async function saveHaisouConfigAction(input: {
  apiKey: string;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const apiKey = input.apiKey.trim();
  if (!apiKey) {
    return { success: false, message: "请填入 API Key" };
  }
  try {
    const { HaisouResourceProvider } = await import("@media-track/workflow");
    const probe = new HaisouResourceProvider({ apiKey });
    const snapshot = await probe.search({ keyword: "沙丘" });
    if (snapshot.sourceHealth && snapshot.sourceHealth.status !== "healthy") {
      return { success: false, message: "API Key 无效或额度不足（上游返回失败码）" };
    }
    const { getWorkflowRepository, getCurrentAccountId, HAISOU_API_KEY_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    await getWorkflowRepository().setAccountSetting(await getCurrentAccountId(), HAISOU_API_KEY_SETTING_KEY, apiKey);
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearHaisouConfigAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, HAISOU_API_KEY_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    await getWorkflowRepository().setAccountSetting(await getCurrentAccountId(), HAISOU_API_KEY_SETTING_KEY, "");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

/** TgtoDrive（自建实例）的 OpenAPI。保存前用一次免费的 re0 搜索验证地址与 token；
 *  积分上限只写配置，探测绝不会调用 copy-link（那是唯一扣积分的接口）。 */
export async function saveTgtoConfigAction(input: {
  baseUrl: string;
  token: string;
  maxPoints: number;
  sources: string[];
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
  const typedToken = input.token.trim();
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { success: false, message: "请填入以 http:// 或 https:// 开头的地址" };
  }
  if (!Number.isInteger(input.maxPoints) || input.maxPoints < 0) {
    return { success: false, message: "积分上限必须是不小于 0 的整数（0 = 不自动扣分）" };
  }
  const sources = [...new Set(input.sources.map((s) => s.trim()).filter((s) => s.length > 0))];
  if (sources.length === 0) {
    return { success: false, message: "至少选择一个资源来源" };
  }
  const allowedSources = new Set(["re0", "guanying", "seedhub"]);
  if (sources.some((source) => !allowedSources.has(source))) {
    return { success: false, message: "资源来源只能是 re0 / guanying / seedhub" };
  }
  try {
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      TGTO_BASE_URL_SETTING_KEY,
      TGTO_API_TOKEN_SETTING_KEY,
      TGTO_MAX_POINTS_SETTING_KEY,
      TGTO_SOURCES_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    // 留空 token = 保留原值（与其它密码框一致的「留空不改」）。
    const token =
      typedToken || ((await repository.getAccountSetting(accountId, TGTO_API_TOKEN_SETTING_KEY))?.trim() ?? "");
    if (!token) {
      return { success: false, message: "请填入 API Token" };
    }
    const { TgtoClient } = await import("@media-track/workflow");
    const client = new TgtoClient({ baseUrl, token });
    await client.searchResources({ title: "沙丘", provider: "115", sources: ["re0"] });
    await repository.setAccountSetting(accountId, TGTO_BASE_URL_SETTING_KEY, baseUrl);
    await repository.setAccountSetting(accountId, TGTO_API_TOKEN_SETTING_KEY, token);
    await repository.setAccountSetting(accountId, TGTO_MAX_POINTS_SETTING_KEY, String(input.maxPoints));
    await repository.setAccountSetting(accountId, TGTO_SOURCES_SETTING_KEY, sources.join(","));
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearTgtoConfigAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      TGTO_BASE_URL_SETTING_KEY,
      TGTO_API_TOKEN_SETTING_KEY,
      TGTO_MAX_POINTS_SETTING_KEY,
      TGTO_SOURCES_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    for (const key of [
      TGTO_BASE_URL_SETTING_KEY,
      TGTO_API_TOKEN_SETTING_KEY,
      TGTO_MAX_POINTS_SETTING_KEY,
      TGTO_SOURCES_SETTING_KEY,
    ]) {
      await repository.setAccountSetting(accountId, key, "");
    }
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function saveJevConfigAction(input: {
  apiKey: string;
  baseUrl: string;
}): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      getAccountScopedSettings,
      getJevConfig,
      getJevInheritedBaseUrl,
      JEV_API_KEY_SETTING_KEY,
      JEV_BASE_URL_SETTING_KEY,
      JEV_HEALTH_SETTING_KEY,
      JEV_PREFILTER_ENABLED_SETTING_KEY,
      JEV_PROBED_FOR_SETTING_KEY,
      jevConfigFingerprint,
      JEV_MODEL_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const { probeJev, validateJevBaseUrlFormat } = await import("../lib/jev-probe");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    // 留空 = 沿用当前**生效**的配置(account → 全局 → env) —— 与表单上「已设置」
    // 占位符同一条规则。只读 account 行的话,一个存在于全局作用域或 env 的 key
    // 会在这里被判成「没有 key」;而 enabled/health 只有这个 action 会写,于是
    // 纯 env 部署永远激活不了。
    const scoped = getAccountScopedSettings(accountId, repository);
    const effective = await getJevConfig(scoped);
    const typedKey = input.apiKey.trim();
    const apiKey = typedKey || effective.apiKey || "";
    if (!apiKey) return { success: false, message: "需要 Jev API Key（OpenRouter 的 sk-or-… 或 TypeSafe 官方控制台的 Key 都可以）。" };
    const typedUrl = input.baseUrl.trim();
    // 自定义地址只配**本账号自己的** Key。key 可能继承自实例(全局行或 env):允许
    // 「只改地址」,等于让任一账号把共享 Key 发到它自己挑的服务器——探活发一次,之后
    // 每次搜索都发(多用户)。读取端(getJevConfig)对这种状态同样视为未测、零调用。
    const ownKey = typedKey || (await repository.getAccountSetting(accountId, JEV_API_KEY_SETTING_KEY))?.trim() || "";
    if (typedUrl && !ownKey) {
      return {
        success: false,
        message:
          "自定义 Base URL 需要同时填你自己的 Key：当前用的是实例共享的 Jev Key，它只会发往实例配置的地址。清空 Base URL，或填上你自己的 Key 再保存。未保存。",
      };
    }
    // 留空的 URL 会存成 ""(=去掉 account 覆盖),保存后真正生效的是 全局 → env → 默认。
    // 探活必须打**那个**地址:沿用 effective.baseUrl 会打到即将被清掉的旧覆盖,
    // 于是一个从没测过的端点被记成 healthy + enabled。
    const baseUrl = typedUrl || (await getJevInheritedBaseUrl(repository));
    // 先跑便宜的格式校验:漏写 scheme 的地址否则要耗满 8s 探活,再换回一句
    // 含糊的「连不上」,而真正的问题是格式(与 PanSou 同一条规则)。只校验用户这次
    // 输入的地址:继承来的(全局/env)是运营方的配置,不拿 http 规则去拦它。
    if (typedUrl) {
      const format = validateJevBaseUrlFormat(typedUrl);
      if (!format.ok) return { success: false, message: format.message };
    }
    // 存之前真打一次:一个打不通的 key 被保存后,预筛会在每次搜索上静默 fail-open,
    // 用户以为开了其实从没生效 —— 与 PanSou 自建源「活了 6 天」是同一种病。
    const probe = await probeJev({ apiKey, baseUrl });
    if (!probe.ok) return { success: false, message: probe.message };
    // 只写用户**这次真输入**的内容:留空的 key 不重写(全局/env 的 key 不会被
    // 复制进 account 行),留空的 URL 写 ""=无覆盖(同 Prowlarr),否则今天的默认
    // 端点会被冻进 DB,日后改 env JEV_BASE_URL 也推不动它。
    if (typedKey) await repository.setAccountSetting(accountId, JEV_API_KEY_SETTING_KEY, typedKey);
    await repository.setAccountSetting(accountId, JEV_BASE_URL_SETTING_KEY, typedUrl);
    await repository.setAccountSetting(accountId, JEV_HEALTH_SETTING_KEY, "ok");
    // 记下这次探活的是哪套 key/URL:之后 env 换了 key 或端点挪了,读取端就把 "ok"
    // 当成未测(见 getJevConfig),而不是顶着旧结论让每次搜索静默 fail-open。
    await repository.setAccountSetting(accountId, JEV_PROBED_FOR_SETTING_KEY, jevConfigFingerprint(apiKey, baseUrl));
    await repository.setAccountSetting(accountId, JEV_MODEL_SETTING_KEY, probe.model);
    await repository.setAccountSetting(accountId, JEV_PREFILTER_ENABLED_SETTING_KEY, "1");
    return { success: true, message: `已连通（${probe.model}）` };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function clearJevConfigAction(): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const {
      getWorkflowRepository,
      getCurrentAccountId,
      JEV_API_KEY_SETTING_KEY,
      JEV_BASE_URL_SETTING_KEY,
      JEV_HEALTH_SETTING_KEY,
      JEV_PREFILTER_ENABLED_SETTING_KEY,
      JEV_PROBED_FOR_SETTING_KEY,
      JEV_MODEL_SETTING_KEY,
    } = await import("../lib/workflow-runtime");
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    for (const key of [JEV_API_KEY_SETTING_KEY, JEV_BASE_URL_SETTING_KEY, JEV_HEALTH_SETTING_KEY, JEV_PROBED_FOR_SETTING_KEY, JEV_MODEL_SETTING_KEY]) {
      await repository.setAccountSetting(accountId, key, "");
    }
    // A blank account row means "inherit" (account → global): blanking `enabled` too
    // would hand this account back to an instance-wide config that the worker keeps
    // using while the form says 未配置. 清除 means this account's prefilter is off.
    await repository.setAccountSetting(accountId, JEV_PREFILTER_ENABLED_SETTING_KEY, "0");
    return { success: true };
  } catch (error) {
    return { success: false, message: `清除失败：${String(error)}` };
  }
}

export async function setJevPrefilterEnabledAction(enabled: boolean): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, getCurrentAccountId, JEV_PREFILTER_ENABLED_SETTING_KEY } = await import(
      "../lib/workflow-runtime"
    );
    const repository = getWorkflowRepository();
    const accountId = await getCurrentAccountId();
    await repository.setAccountSetting(accountId, JEV_PREFILTER_ENABLED_SETTING_KEY, enabled ? "1" : "0");
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function testPushNotificationAction(
  settings: Record<string, string>,
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { sendPushNotifications } = await import("@media-track/workflow");
    const { getAccountScopedSettings, getCurrentAccountId } = await import("../lib/workflow-runtime");

    // Per-account: read THIS account's saved webhook (account → global), and
    // send through the same scoped source so the test matches real delivery.
    const repository = getAccountScopedSettings(await getCurrentAccountId());
    const webhook = settings.wecom?.trim() || (await repository.getSetting("push_wecom"))?.trim() || "";
    if (!webhook) {
      return { success: false, message: "尚未配置企业微信 Webhook" };
    }

    const sentTo = await sendPushNotifications({
      repository,
      notification: {
        id: "test_" + Date.now(),
        workflowRunId: "test",
        kind: "test",
        title: "📢 Media Track 测试通知",
        body: "如果你收到这条消息，说明企业微信推送配置成功！",
        createdAt: new Date().toISOString(),
      },
      overrideConfig: { wecom: webhook },
    });
    if (sentTo.length === 0) {
      return { success: false, message: "尚未配置企业微信 Webhook" };
    }
    return { success: true, sentTo };
  } catch (error) {
    return { success: false, message: `测试失败：${String(error)}` };
  }
}

/** Self-service password change (multi-user). Verifies the current password,
 *  rotates the hash, revokes all sessions (caller must re-login). */
export async function changePasswordAction(
  current: string,
  next: string,
): Promise<{ ok: boolean; error?: string }> {
  assertNotDemo();
  const { getCurrentAccountId, changeOwnPassword } = await import("../lib/workflow-runtime");
  return changeOwnPassword(await getCurrentAccountId(), current, next);
}

/** Owner-only reset of another account's password. The owner check is enforced
 *  inside resetUserPassword (server-side, not just hidden UI). */
export async function resetUserPasswordAction(
  targetAccountId: string,
  newPassword: string,
): Promise<{ ok: boolean; error?: string }> {
  assertNotDemo();
  const { getCurrentAccountId, resetUserPassword } = await import("../lib/workflow-runtime");
  return resetUserPassword(await getCurrentAccountId(), targetAccountId, newPassword);
}

// ── Agent memory (work detail page + Settings → AI 模型) ──────────────────────
// Writes use requireAuthenticatedAccountId (like unbindStorageAction): an anonymous
// remote caller resolves to the shared acct_unauthenticated sentinel, and must not be
// able to change memory state for it. The throw lands in each action's catch → a
// failed result, nothing written.
type MemoryAddressInput = import("../lib/agent-memory-server").MemoryAddress;

export async function setAgentMemoryEnabledAction(enabled: boolean): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { AGENT_MEMORY_ENABLED_SETTING_KEY } = await import("../lib/agent-memory-server");
    await getWorkflowRepository().setAccountSetting(await requireAuthenticatedAccountId(), AGENT_MEMORY_ENABLED_SETTING_KEY, enabled ? "1" : "0");
    return { success: true };
  } catch (error) {
    return { success: false, message: `保存失败：${String(error)}` };
  }
}

export async function deleteAgentMemoryAction(address: MemoryAddressInput, name: string): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const { deleteMemoryFromUi } = await import("../lib/agent-memory-server");
    const result = await deleteMemoryFromUi(getWorkflowRepository(), await requireAuthenticatedAccountId(), address, name);
    return result.success ? { success: true } : { success: false, message: result.message };
  } catch (error) {
    return { success: false, message: `删除没成功：${String(error)}` };
  }
}

// ── User messages (work detail page) ─────────────────────────────────────────
// One sentence asking the agent to replace bad episodes, or a bad film. Same guards and
// result shape as the memory actions; the card refreshes the page itself afterwards, as
// the notes panel does. The work-level actions file under resolveMessageWork's work,
// the key the engine looks up — never a key derived from the page's storageId alone.
const MESSAGE_NOT_TRACKED = "这部作品没有在这块网盘上追踪";
const MESSAGE_ALREADY_TAKEN = "agent 已经开始处理这条留言了";

interface MessageWorkInput {
  tmdbId: number;
  mediaType: "movie" | "tv";
  // The page's workspace drive (undefined = primary), as for requestSeasonAction.
  storageId: string | undefined;
}

/** The caller's work for this title on the page's drive (null when it is not tracked
 *  there), and the page's workspace scope. Throws for an unauthenticated caller (→ the
 *  action's catch). */
async function messageWorkFor(input: MessageWorkInput) {
  const { getActiveWorkspaceScope, getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
  const { resolveMessageWorksWithStates } = await import("../lib/user-message-server");
  await requireAuthenticatedAccountId();
  const repo = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(input.storageId);
  const { works, states } = await resolveMessageWorksWithStates({ repo, scope, tmdbId: input.tmdbId, mediaType: input.mediaType });
  return { repo, scope, work: works[0] ?? null, works, states };
}

/** The message as it will be stored (body trimmed), checked before any lookup: the
 *  length limit applies to what is saved, and a bad message never costs a DB read.
 *  Null message = valid. */
async function checkMessageInput(input: { body: string; episodeTags: string[] }) {
  const { validateUserMessageInput } = await import("@media-track/workflow");
  // Whatever the client sent: only a string is trimmed, anything else goes to the validator as is.
  const body = typeof input.body === "string" ? input.body.trim() : input.body;
  return { body, message: validateUserMessageInput({ body, episodeTags: input.episodeTags }) };
}

export async function postUserMessageAction(
  input: MessageWorkInput & { body: string; episodeTags: string[] },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const checked = await checkMessageInput(input);
    if (checked.message) return { success: false, message: checked.message };
    const { repo, scope, work, works, states } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const { pickWorkForMessage } = await import("../lib/user-message-server");
    const targetWork = (await pickWorkForMessage({ repo, scope, works, states, episodeTags: input.episodeTags })) ?? work;
    // 洗版中的季暂停换源留言（ADR 0004）：该季播完后会统一更换；多季作品的其他季照常留言。
    {
      const workDrives = new Set(works.map((w) => w.drive));
      const washingSeasons = new Set(
        (await repo.listSeasonWashes())
          .filter(
            (wash) =>
              wash.accountId === scope.accountId &&
              wash.titleKey === work.titleKey &&
              workDrives.has(wash.drive),
          )
          .map((wash) => wash.seasonNumber),
      );
      const washBlockedMessage = "洗版中的季暂停换源留言，播完后会统一更换；如需现在换请先取消洗版。";
      const blockedTags = input.episodeTags.filter((tag) => {
        const match = /^S(\d+)E\d+$/.exec(tag);
        return match !== null && washingSeasons.has(Number(match[1]));
      });
      if (blockedTags.length > 0) {
        return { success: false, message: washBlockedMessage };
      }
      // Untagged message: refused only when EVERY tracked season of this work is washing.
      if (input.episodeTags.length === 0 && washingSeasons.size > 0) {
        const trackedSeasons = states.filter(
          (s) => s.title.id === work.titleKey && workDrives.has(userMessageDrive(s.connectedStorageId)),
        );
        if (trackedSeasons.length > 0 && trackedSeasons.every((s) => washingSeasons.has(s.season.seasonNumber))) {
          return { success: false, message: washBlockedMessage };
        }
      }
    }
    await repo.createUserMessage({ ...targetWork, body: checked.body, episodeTags: input.episodeTags, now: new Date().toISOString() });
    return { success: true };
  } catch (error) {
    return { success: false, message: `留言没发出去：${String(error)}` };
  }
}

/** Only while the message waits; once a run holds it the store refuses. */
export async function editUserMessageAction(input: { id: string; body: string; episodeTags: string[] }): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const checked = await checkMessageInput(input);
    if (checked.message) return { success: false, message: checked.message };
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const edited = await getWorkflowRepository().editUserMessage({
      accountId,
      id: input.id,
      body: checked.body,
      episodeTags: input.episodeTags,
      now: new Date().toISOString(),
    });
    return edited ? { success: true } : { success: false, message: MESSAGE_ALREADY_TAKEN };
  } catch (error) {
    return { success: false, message: `修改没成功：${String(error)}` };
  }
}

export async function withdrawUserMessageAction(input: { id: string }): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { getWorkflowRepository, requireAuthenticatedAccountId } = await import("../lib/workflow-runtime");
    const accountId = await requireAuthenticatedAccountId();
    const withdrawn = await getWorkflowRepository().withdrawUserMessage({ accountId, id: input.id, now: new Date().toISOString() });
    return withdrawn ? { success: true } : { success: false, message: MESSAGE_ALREADY_TAKEN };
  } catch (error) {
    return { success: false, message: `撤回没成功：${String(error)}` };
  }
}

/** What 「现在处理」 did. "queued": a replace run is queued for the work's waiting
 *  messages. "already_running": a run of this work is already queued or running — a
 *  queued replace run takes the messages along when it starts, otherwise they go right
 *  after the run in flight (the idle-queue scan), so the card says 「排队中 · 这次处理完
 *  接着处理」. "nothing_waiting": claimed or withdrawn since the page loaded. */
export type ProcessMessagesNowStatus = "queued" | "already_running" | "nothing_waiting";

/** 「现在处理」: the work's waiting messages skip the patrol. */
export async function processMessagesNowAction(
  input: MessageWorkInput,
): Promise<PushSettingsActionResult & { status?: ProcessMessagesNowStatus }> {
  assertNotDemo();
  try {
    const { repo, work, works } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    // Like every acquire entry point: never queue a run that can only fail in the worker.
    const preflight = await acquireLlmNotConfigured();
    if (preflight) return { success: false, message: preflight.message };
    const [storages, messageLists] = await Promise.all([
      repo.listConnectedStorages(work.accountId),
      Promise.all(works.map((candidateWork) => repo.listUserMessages(candidateWork))),
    ]);
    const worksWithPending = works.filter((_, index) =>
      messageLists[index]?.some((m) => m.status === "pending"),
    );
    const checkWorks = worksWithPending.length > 0 ? worksWithPending : [work];
    for (const candidateWork of checkWorks) {
      const drive = storages.find((s) => s.id === candidateWork.drive);
      if (drive?.status === "frozen") return { success: false, message: "这块网盘登录已失效，重新绑定后再处理" };
    }
    const { queueReplaceRequest } = await import("@media-track/workflow");
    const nowIso = new Date().toISOString();
    const markedCounts = await Promise.all(
      checkWorks.map((candidateWork) => repo.markUserMessagesUrgent({ ...candidateWork, now: nowIso })),
    );
    const targetWorks = checkWorks.filter((_, index) => (markedCounts[index] ?? 0) > 0);
    if (targetWorks.length === 0) {
      return { success: true, status: "nothing_waiting" };
    }
    const results = await Promise.all(
      targetWorks.map((targetWork) => queueReplaceRequest({ repository: repo, work: targetWork, origin: "user" })),
    );
    if (results.every((r) => r.status === "not_tracked")) {
      return { success: false, message: MESSAGE_NOT_TRACKED };
    }
    const status = results.some((r) => r.status === "queued") ? "queued" : "already_running";
    return { success: true, status };
  } catch (error) {
    return { success: false, message: `没能开始处理：${String(error)}` };
  }
}

/** 「不换了」: these episodes stay as they are; the patrol stops looking for them. Saved at
 *  once — the card's 撤销 calls restoreEpisodesToPendingAction. Refused while a replace run
 *  of the work is processing, as the card's button is — checked again here, since the page
 *  may not have seen the run start. */
export async function keepEpisodesAsIsAction(
  input: MessageWorkInput & { episodes: string[] },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { USER_MESSAGE_LIMITS } = await import("@media-track/workflow");
    const { repo, scope, work, works } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const { episodes } = input;
    if (!Array.isArray(episodes) || episodes.length > USER_MESSAGE_LIMITS.tagsMax || episodes.some((e) => typeof e !== "string")) {
      return { success: false, message: "集数不对" };
    }
    const { keepMustWait } = await import("../lib/user-message-server");
    if (await keepMustWait({ repo, scope, work, works })) {
      const { KEEP_BUSY_HINT } = await import("../lib/user-message-state");
      return { success: false, message: KEEP_BUSY_HINT };
    }
    await Promise.all(works.map((w) => repo.removePendingReplacements({ ...w, episodes })));
    return { success: true };
  } catch (error) {
    return { success: false, message: `没能保存：${String(error)}` };
  }
}

/** A 待换 row as the card got it (loadMessageThread): what 撤销 puts back. */
export interface PendingEpisodeInput {
  episode: string;
  messageId: string;
  requestedAt: string;
}

/** 撤销 after 「不换了」: the 待换 rows go back exactly as they were (the message that asked,
 *  and when), so the patrol looks for these episodes again. A row that is somehow still
 *  there is left alone. Only rows this work's own 待换 could have held are taken — its own
 *  messages, its own episodes, no future time — and one that is not refuses the whole call. */
export async function restoreEpisodesToPendingAction(
  input: MessageWorkInput & { episodes: PendingEpisodeInput[] },
): Promise<PushSettingsActionResult> {
  assertNotDemo();
  try {
    const { USER_MESSAGE_LIMITS } = await import("@media-track/workflow");
    const { parsePendingRows, pendingRowsFitWork } = await import("../lib/user-message-server");
    const rows = parsePendingRows(input.episodes, input.mediaType, USER_MESSAGE_LIMITS.tagsMax);
    if (!rows) return { success: false, message: "集数不对" };
    const { repo, scope, work, works, states } = await messageWorkFor(input);
    if (!work) return { success: false, message: MESSAGE_NOT_TRACKED };
    const workByMessageId = new Map<string, typeof work>();
    if (!(await pendingRowsFitWork({ repo, scope, work, works, states, workByMessageId, mediaType: input.mediaType, rows, now: new Date() }))) {
      return { success: false, message: "要恢复的集对不上这部作品" };
    }
    // addPendingReplacements takes one message and one time per call.
    const groups = new Map<string, { targetWork: typeof work; messageId: string; requestedAt: string; episodes: string[] }>();
    for (const row of rows) {
      const targetWork = workByMessageId.get(row.messageId) ?? work;
      const key = `${targetWork.drive} ${row.messageId} ${row.requestedAt}`;
      const group = groups.get(key) ?? { targetWork, messageId: row.messageId, requestedAt: row.requestedAt, episodes: [] };
      group.episodes.push(row.episode);
      groups.set(key, group);
    }
    await Promise.all(
      [...groups.values()].map((group) =>
        repo.addPendingReplacements({
          ...group.targetWork,
          episodes: group.episodes,
          messageId: group.messageId,
          now: group.requestedAt,
        }),
      ),
    );
    return { success: true };
  } catch (error) {
    return { success: false, message: `没能撤销：${String(error)}` };
  }
}

