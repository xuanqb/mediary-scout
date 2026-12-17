import type { LibraryCategory, NotificationReport } from "@media-track/workflow";
import { getWorkflowRepository, refreshEmbyForAccount, resolveLandedStoragePath } from "./workflow-runtime";
import {
  LIBRARY_CATEGORIES,
  categoryDirNameOf,
  deriveSmartStrmTaskName,
  libraryDirNamesFromPayload,
  withLibraryDirNames,
  type LibraryDirNames,
  type SmartStrmTaskNames,
} from "./smartstrm-task-name";

/**
 * SmartStrm automation: a run that actually landed files pokes an EXTERNAL
 * SmartStrm instance, which generates .strm files so Emby ingests the new
 * title. 巡影 itself never writes strm files.
 *
 * Only drives the user switched SmartStrm on for take part, so a drive Emby
 * already mounts directly (e.g. 115) stays untouched — that per-drive opt-in is
 * the switch, not a brand rule. The mount prefix only shapes the path.
 */

/** Settings keys (account-scoped; pending/log deliberately have no global fallback). */
export const SMARTSTRM_CONFIG_SETTING_KEY = "smartstrm_config";
export const SMARTSTRM_PENDING_SETTING_KEY = "smartstrm_pending";
export const SMARTSTRM_DELIVERIES_SETTING_KEY = "smartstrm_deliveries";
/** When the next post-.strm Emby library scan is due (ISO). Restart-safe. */
export const SMARTSTRM_EMBY_REFRESH_SETTING_KEY = "smartstrm_emby_refresh_at";

export interface SmartStrmConfig {
  enabled: boolean;
  /** SmartStrm webhook URL (`.../webhook/<token>`). The single global address. */
  url: string;
  /** Forwarded verbatim as the `authorization` header (the one SmartStrm/its
   *  gateway actually checks). Blank → no header. */
  authorization: string;
  /** Quiet window: wait this long after the last landing for the same directory. */
  quietSeconds: number;
  /** Hard cap on debounce: send at most this long after the first landing. */
  maxWaitSeconds: number;
  /** Extra attempts after the first failure. */
  retries: number;
  /** `incremental` / `dir_time_check` forwarded to SmartStrm's a_task. */
  incremental: boolean;
  dirTimeCheck: boolean;
  delaySeconds: number;
  /** Re-scan the Emby library this many seconds after a successful send, so the
   *  freshly generated .strm files are actually discovered. 0 = never. */
  embyRefreshSeconds: number;
}

export const DEFAULT_SMARTSTRM_CONFIG: SmartStrmConfig = {
  enabled: false,
  url: "",
  authorization: "",
  quietSeconds: 15,
  maxWaitSeconds: 120,
  retries: 3,
  incremental: true,
  dirTimeCheck: false,
  delaySeconds: 0,
  embyRefreshSeconds: 30,
};

const MAX_QUIET_SECONDS = 3600;
const MAX_WAIT_SECONDS = 7200;
const MAX_RETRIES = 10;
const MAX_DELAY_SECONDS = 3600;
const MAX_EMBY_REFRESH_SECONDS = 3600;
const LOG_LIMIT = 50;

function intInRange(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function parseSmartStrmConfig(raw: string | null | undefined): SmartStrmConfig {
  const base: SmartStrmConfig = { ...DEFAULT_SMARTSTRM_CONFIG };
  if (!raw) return base;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object") return base;
    parsed = value as Record<string, unknown>;
  } catch {
    return base;
  }
  const quietSeconds = intInRange(parsed.quietSeconds, base.quietSeconds, 1, MAX_QUIET_SECONDS);
  return {
    enabled: boolValue(parsed.enabled, base.enabled),
    url: typeof parsed.url === "string" ? parsed.url.trim() : base.url,
    authorization:
      typeof parsed.authorization === "string" ? parsed.authorization.trim() : base.authorization,
    quietSeconds,
    maxWaitSeconds: Math.max(
      quietSeconds,
      intInRange(parsed.maxWaitSeconds, base.maxWaitSeconds, 1, MAX_WAIT_SECONDS),
    ),
    retries: intInRange(parsed.retries, base.retries, 0, MAX_RETRIES),
    incremental: boolValue(parsed.incremental, base.incremental),
    dirTimeCheck: boolValue(parsed.dirTimeCheck, base.dirTimeCheck),
    delaySeconds: intInRange(parsed.delaySeconds, base.delaySeconds, 0, MAX_DELAY_SECONDS),
    embyRefreshSeconds: intInRange(
      parsed.embyRefreshSeconds,
      base.embyRefreshSeconds,
      0,
      MAX_EMBY_REFRESH_SECONDS,
    ),
  };
}

interface LegacyTaskNames {
  hadKey: boolean;
  taskNames: SmartStrmTaskNames;
}

/** Before 2026-12-17 the four task names lived on the global SmartStrm config.
 *  They now live per drive × shelf; this detects the legacy shape so it can be
 *  copied to the drives that had triggering switched on, once. */
function legacyTaskNamesOf(raw: string | null | undefined): LegacyTaskNames {
  const empty: LegacyTaskNames = { hadKey: false, taskNames: {} };
  if (!raw) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const source = parsed as Record<string, unknown>;
  if (!("taskNames" in source)) return empty;
  const taskNames: SmartStrmTaskNames = {};
  const input = source.taskNames;
  if (input && typeof input === "object") {
    for (const category of LIBRARY_CATEGORIES) {
      const value = (input as Record<string, unknown>)[category];
      if (typeof value === "string" && value.trim()) taskNames[category] = value.trim();
    }
  }
  return { hadKey: true, taskNames };
}

async function migrateLegacyTaskNames(
  accountId: string,
  legacy: SmartStrmTaskNames,
): Promise<void> {
  const repository = getWorkflowRepository();
  if (
    typeof repository.listConnectedStorages !== "function" ||
    typeof repository.upsertConnectedStorage !== "function"
  ) {
    return;
  }
  if (Object.keys(legacy).length === 0) return;
  const drives = await repository.listConnectedStorages(accountId);
  for (const drive of drives) {
    const names = libraryDirNamesFromPayload(drive.payload);
    if (names.smartStrm !== true) continue;
    const taskNames: SmartStrmTaskNames = { ...(names.taskNames ?? {}) };
    let changed = false;
    for (const category of LIBRARY_CATEGORIES) {
      const value = legacy[category];
      if (!value || taskNames[category]) continue;
      // Equal to the new derived default → leave blank so it keeps following.
      const derived = deriveSmartStrmTaskName(names.mountPrefix, categoryDirNameOf(names, category));
      if (value === derived) continue;
      taskNames[category] = value;
      changed = true;
    }
    if (!changed) continue;
    const next: LibraryDirNames = { ...names, taskNames };
    await repository.upsertConnectedStorage({
      id: drive.id,
      accountId,
      provider: drive.provider,
      providerUid: drive.providerUid,
      label: drive.label,
      payload: withLibraryDirNames(drive.payload, next),
      rootCid: drive.rootCid,
      moviesCid: drive.moviesCid,
      tvCid: drive.tvCid,
      varietyCid: drive.varietyCid,
      animeCid: drive.animeCid,
      createdAt: drive.createdAt,
    });
  }
}

export async function readSmartStrmConfig(accountId: string): Promise<SmartStrmConfig> {
  const repository = getWorkflowRepository();
  const raw = await repository.getAccountSetting(accountId, SMARTSTRM_CONFIG_SETTING_KEY);
  const config = parseSmartStrmConfig(raw);
  const legacy = legacyTaskNamesOf(raw);
  if (legacy.hadKey) {
    try {
      await migrateLegacyTaskNames(accountId, legacy.taskNames);
    } catch (error) {
      // Keep the legacy raw so the migration is retried on the next read.
      console.warn(
        `[smartstrm] legacy task-name migration failed for ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return config;
    }
    // Strip the obsolete key so the migration runs only once.
    await repository.setAccountSetting(accountId, SMARTSTRM_CONFIG_SETTING_KEY, JSON.stringify(config));
  }
  return config;
}

export async function saveSmartStrmConfig(
  accountId: string,
  config: SmartStrmConfig,
): Promise<void> {
  await getWorkflowRepository().setAccountSetting(
    accountId,
    SMARTSTRM_CONFIG_SETTING_KEY,
    JSON.stringify(config),
  );
}

export interface SmartStrmTaskPayload {
  event: "a_task";
  delay: number;
  task: {
    name: string;
    storage_path: string;
    dir_time_check: boolean;
    incremental: boolean;
  };
}

/** The exact contract SmartStrm's `/webhook/<token>` accepts (see usapi's
 *  SupportAlistStrm.SMARTSTRM_MODE). */
export function buildSmartStrmPayload(
  config: Pick<SmartStrmConfig, "incremental" | "dirTimeCheck" | "delaySeconds">,
  taskName: string,
  storagePath: string,
): SmartStrmTaskPayload {
  return {
    event: "a_task",
    delay: config.delaySeconds,
    task: {
      name: taskName,
      storage_path: storagePath,
      dir_time_check: config.dirTimeCheck,
      incremental: config.incremental,
    },
  };
}

/** SmartStrm answers a_task with a JSON body. Acceptance follows the exact rule
 *  USAPI's SupportAlistStrm uses, so the two callers agree on what "sent" means:
 *  HTTP 2xx AND `code` absent/0/200. A non-JSON body is a failure, not a pass. */
function acceptedBySmartStrm(status: number, body: string): { ok: boolean; detail: string } {
  const ok2xx = status >= 200 && status < 300;
  if (!ok2xx) return { ok: false, detail: body };
  if (!body.trim()) return { ok: true, detail: "" };
  let code: unknown;
  try {
    const parsed = JSON.parse(body) as unknown;
    code = parsed && typeof parsed === "object" ? (parsed as { code?: unknown }).code : undefined;
  } catch {
    return { ok: false, detail: body };
  }
  const ok = code === undefined || code === null || code === 0 || code === 200;
  return { ok, detail: body };
}

interface SendResult {
  ok: boolean;
  status: number;
  body: string;
  error?: string;
}

async function postSmartStrm(
  url: string,
  authorization: string,
  payload: SmartStrmTaskPayload,
): Promise<SendResult> {
  const body = JSON.stringify(payload);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body,
      // Short: the flush is serial and the worker ticks every few seconds.
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text().catch(() => "");
    const verdict = acceptedBySmartStrm(response.status, text);
    return { ok: verdict.ok, status: response.status, body: verdict.detail.slice(0, 500) };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface PendingTask {
  id: string;
  storageId: string;
  category: LibraryCategory;
  title: string;
  year: number | null;
  tmdbId: number;
  taskName: string;
  storagePath: string;
  firstAt: string;
  dueAt: string;
  attempts: number;
}

export interface SmartStrmDelivery {
  id: string;
  at: string;
  storagePath: string;
  taskName: string;
  status: "sent" | "failed";
  httpStatus?: number;
  detail?: string;
}

async function readJsonArray<T>(accountId: string, key: string): Promise<T[]> {
  const raw = await getWorkflowRepository().getAccountSetting(accountId, key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

async function writeJson(accountId: string, key: string, value: unknown): Promise<void> {
  await getWorkflowRepository().setAccountSetting(accountId, key, JSON.stringify(value));
}

/** Serialize read-modify-write cycles across the in-process worker and server actions. */
let mutationChain: Promise<unknown> = Promise.resolve();
function withMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = mutationChain.then(fn, fn);
  mutationChain = next.catch(() => undefined);
  return next;
}

/** A report only reaches SmartStrm on statuses that mean files are on disk. */
const LANDED_STATUSES = new Set(["acquired", "complete", "airing", "partial", "replaced"]);

export interface LandingInput {
  connectedStorageId: string | null;
  report: NotificationReport | undefined;
}

function categoryOf(report: NotificationReport): LibraryCategory {
  return (
    report.libraryCategory ??
    (report.mediaType === "movie" ? "movies" : report.mediaType === "anime" ? "anime" : "tv")
  );
}

/** Queue one SmartStrm task per (landed drive × title folder), debounced by path. */
export async function enqueueSmartStrmForLandings(input: {
  accountId: string;
  entries: LandingInput[];
}): Promise<number> {
  const config = await readSmartStrmConfig(input.accountId);
  if (!config.enabled || !config.url) return 0;
  return withMutation(async () => {
    const pending = await readJsonArray<PendingTask>(input.accountId, SMARTSTRM_PENDING_SETTING_KEY);
    const now = Date.now();
    let queued = 0;
    for (const entry of input.entries) {
      const report = entry.report;
      if (!report || !LANDED_STATUSES.has(report.status)) continue;
      // A patrol no-op or an Emby-only skip carries a landed-looking status but
      // wrote nothing this run — scanning SmartStrm would be pure noise.
      if (report.landed !== true) continue;
      if (!report.tmdbId) continue;
      const category = categoryOf(report);
      const storageIds =
        report.landedStorageIds && report.landedStorageIds.length > 0
          ? report.landedStorageIds
          : entry.connectedStorageId
            ? [entry.connectedStorageId]
            : [];
      for (const storageId of new Set(storageIds)) {
        // Null = this drive did not opt in to SmartStrm triggering.
        const target = await resolveLandedStoragePath({
          accountId: input.accountId,
          storageId,
          category,
          title: report.titleName,
          year: report.year ?? null,
          tmdbId: report.tmdbId,
        });
        if (!target) continue;
        const { storagePath, taskName } = target;
        const existing = pending.find((task) => task.storagePath === storagePath);
        const quietUntil = now + config.quietSeconds * 1000;
        if (existing) {
          const maxWait = Date.parse(existing.firstAt) + config.maxWaitSeconds * 1000;
          existing.dueAt = new Date(Math.min(quietUntil, maxWait)).toISOString();
          existing.taskName = taskName;
          continue;
        }
        pending.push({
          id: `smartstrm_${now}_${Math.random().toString(36).slice(2, 8)}`,
          storageId,
          category,
          title: report.titleName,
          year: report.year ?? null,
          tmdbId: report.tmdbId,
          taskName,
          storagePath,
          firstAt: new Date(now).toISOString(),
          dueAt: new Date(quietUntil).toISOString(),
          attempts: 0,
        });
        queued += 1;
      }
    }
    if (queued > 0 || pending.length > 0) {
      await writeJson(input.accountId, SMARTSTRM_PENDING_SETTING_KEY, pending);
    }
    return queued;
  });
}

function retryDelayMs(attempts: number): number {
  return Math.min(60_000, 5_000 * 2 ** attempts);
}

/** Send every pending task whose debounce window has elapsed, and run the
 *  post-.strm Emby scan when its delay is up. Called by the background worker;
 *  survives process restarts because both the queue and the scan time are
 *  persisted. Single-instance only (see ADR-0002): nothing here takes a
 *  cross-process lock, so two app instances would each flush the same queue. */
export async function flushDueSmartStrmWebhooks(now = Date.now()): Promise<number> {
  return withMutation(async () => {
    const repository = getWorkflowRepository();
    const accounts = await repository.listAccounts();
    let sent = 0;
    for (const account of accounts) {
      const config = await readSmartStrmConfig(account.id);
      // The Emby scan is checked even when triggering was switched off afterwards:
      // the .strm files were already generated and still need discovering.
      const refreshAt = await repository.getAccountSetting(
        account.id,
        SMARTSTRM_EMBY_REFRESH_SETTING_KEY,
      );
      if (refreshAt && Date.parse(refreshAt) <= now) {
        // Clear BEFORE scanning: a slow/failing scan must not be retried every tick.
        await repository.setAccountSetting(account.id, SMARTSTRM_EMBY_REFRESH_SETTING_KEY, "");
        try {
          await refreshEmbyForAccount(account.id);
        } catch (error) {
          console.warn(
            `[smartstrm] Emby rescan after .strm failed for ${account.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (!config.enabled || !config.url) continue;
      const pending = await readJsonArray<PendingTask>(account.id, SMARTSTRM_PENDING_SETTING_KEY);
      if (pending.length === 0) continue;
      const due = pending.filter((task) => Date.parse(task.dueAt) <= now);
      if (due.length === 0) continue;
      const remaining = pending.filter((task) => !due.includes(task));
      const log = await readJsonArray<SmartStrmDelivery>(account.id, SMARTSTRM_DELIVERIES_SETTING_KEY);
      let deliveredNow = 0;
      for (const task of due) {
        const result = await postSmartStrm(
          config.url,
          config.authorization,
          buildSmartStrmPayload(config, task.taskName, task.storagePath),
        );
        if (result.ok) {
          sent += 1;
          deliveredNow += 1;
          log.unshift({
            id: task.id,
            at: new Date(now).toISOString(),
            storagePath: task.storagePath,
            taskName: task.taskName,
            status: "sent",
            httpStatus: result.status,
            ...(result.body ? { detail: result.body } : {}),
          });
          continue;
        }
        if (task.attempts < config.retries) {
          remaining.push({
            ...task,
            attempts: task.attempts + 1,
            dueAt: new Date(now + retryDelayMs(task.attempts)).toISOString(),
          });
          continue;
        }
        log.unshift({
          id: task.id,
          at: new Date(now).toISOString(),
          storagePath: task.storagePath,
          taskName: task.taskName,
          status: "failed",
          httpStatus: result.status,
          detail: result.error ?? result.body,
        });
      }
      await writeJson(account.id, SMARTSTRM_PENDING_SETTING_KEY, remaining);
      await writeJson(account.id, SMARTSTRM_DELIVERIES_SETTING_KEY, log.slice(0, LOG_LIMIT));
      if (deliveredNow > 0 && config.embyRefreshSeconds > 0) {
        // The run's own Emby refresh happened BEFORE these .strm files existed;
        // one delayed scan after the last delivery is what makes the library
        // actually pick them up. Latest delivery wins (one scan per batch).
        await repository.setAccountSetting(
          account.id,
          SMARTSTRM_EMBY_REFRESH_SETTING_KEY,
          new Date(now + config.embyRefreshSeconds * 1000).toISOString(),
        );
      }
    }
    return sent;
  });
}

export async function readSmartStrmDeliveries(accountId: string): Promise<SmartStrmDelivery[]> {
  return (await readJsonArray<SmartStrmDelivery>(accountId, SMARTSTRM_DELIVERIES_SETTING_KEY)).slice(0, 20);
}

/** One-off send used by the settings test button. Never queued or logged. */
export async function testSmartStrmWebhook(input: {
  url: string;
  authorization: string;
  taskName: string;
  storagePath: string;
  config?: Partial<SmartStrmConfig>;
}): Promise<{ success: boolean; message: string }> {
  const url = input.url.trim();
  if (!/^https?:\/\//i.test(url)) {
    return { success: false, message: "Webhook 地址需以 http:// 或 https:// 开头。" };
  }
  const config = { ...DEFAULT_SMARTSTRM_CONFIG, ...(input.config ?? {}) };
  const result = await postSmartStrm(
    url,
    input.authorization.trim(),
    buildSmartStrmPayload(config, input.taskName.trim() || "测试", input.storagePath),
  );
  if (result.ok) {
    return {
      success: true,
      message: `HTTP ${result.status}${result.body ? ` · ${result.body}` : ""}`,
    };
  }
  return {
    success: false,
    message: result.error ? `请求失败：${result.error}` : `HTTP ${result.status}${result.body ? ` · ${result.body}` : ""}`,
  };
}
