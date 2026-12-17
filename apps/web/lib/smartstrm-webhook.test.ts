import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { repo, resolveLandedStoragePath, refreshEmbyForAccount } = vi.hoisted(() => {
  const settings = new Map<string, string>();
  return {
    repo: {
      settings,
      async getAccountSetting(accountId: string, key: string) {
        return settings.get(`${accountId}:${key}`) ?? null;
      },
      async setAccountSetting(accountId: string, key: string, value: string) {
        settings.set(`${accountId}:${key}`, value);
      },
      async listAccounts() {
        return [{ id: "acct" }];
      },
    },
    resolveLandedStoragePath: vi.fn(async (..._args: unknown[]): Promise<string | null> => "/quark/影视/电影/示例影片 (2026) {tmdb-1}"),
    refreshEmbyForAccount: vi.fn(async (_accountId: string) => undefined),
  };
});

vi.mock("./workflow-runtime", () => ({
  getWorkflowRepository: () => repo,
  resolveLandedStoragePath: (...args: unknown[]) => resolveLandedStoragePath(...args),
  refreshEmbyForAccount: (...args: unknown[]) => refreshEmbyForAccount(...(args as [string])),
}));

import {
  SMARTSTRM_CONFIG_SETTING_KEY,
  SMARTSTRM_DELIVERIES_SETTING_KEY,
  SMARTSTRM_EMBY_REFRESH_SETTING_KEY,
  SMARTSTRM_PENDING_SETTING_KEY,
  buildSmartStrmPayload,
  enqueueSmartStrmForLandings,
  flushDueSmartStrmWebhooks,
  parseSmartStrmConfig,
  readSmartStrmDeliveries,
  testSmartStrmWebhook,
} from "./smartstrm-webhook";

function saveConfig(overrides: Record<string, unknown> = {}) {
  repo.settings.set(
    `acct:${SMARTSTRM_CONFIG_SETTING_KEY}`,
    JSON.stringify({ enabled: true, url: "http://smartstrm:8024/webhook/t", ...overrides }),
  );
}

function readPending() {
  return JSON.parse(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`) ?? "[]") as Array<{
    storagePath: string;
    taskName: string;
    dueAt: string;
    firstAt: string;
    attempts: number;
    storageId: string;
  }>;
}

const report = {
  titleName: "示例影片",
  seasonLabel: null,
  status: "acquired" as const,
  lines: [],
  newlyObtained: [],
  realMissing: [],
  tmdbId: 1,
  year: 2026,
  mediaType: "movie" as const,
  libraryCategory: "movies" as const,
  landed: true,
};

beforeEach(() => {
  repo.settings.clear();
  resolveLandedStoragePath.mockReset();
  resolveLandedStoragePath.mockResolvedValue("/quark/影视/电影/示例影片 (2026) {tmdb-1}");
  refreshEmbyForAccount.mockReset();
  refreshEmbyForAccount.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("parseSmartStrmConfig", () => {
  it("returns the defaults for empty / garbage", () => {
    expect(parseSmartStrmConfig(null)).toMatchObject({
      enabled: false,
      url: "",
      quietSeconds: 15,
      maxWaitSeconds: 120,
      retries: 3,
      incremental: true,
      dirTimeCheck: false,
      taskNames: { movies: "电影", tv: "电视剧", variety: "综艺", anime: "动漫" },
    });
    expect(parseSmartStrmConfig("not json").enabled).toBe(false);
  });

  it("clamps numbers and keeps maxWait >= quiet", () => {
    const config = parseSmartStrmConfig(
      JSON.stringify({ quietSeconds: 500, maxWaitSeconds: 10, retries: 99 }),
    );
    expect(config.quietSeconds).toBe(500);
    expect(config.maxWaitSeconds).toBe(500);
    expect(config.retries).toBe(10);
  });

  it("keeps per-shelf task names, trimming blanks", () => {
    const config = parseSmartStrmConfig(JSON.stringify({ taskNames: { tv: "  剧集任务 ", anime: "" } }));
    expect(config.taskNames.tv).toBe("剧集任务");
    expect(config.taskNames.anime).toBe("");
    expect(config.taskNames.movies).toBe("电影");
  });
});

describe("SmartStrm contract", () => {
  it("builds the a_task payload usapi uses", () => {
    expect(
      buildSmartStrmPayload(
        { incremental: true, dirTimeCheck: false, delaySeconds: 0 },
        "电影",
        "/quark/影视/电影/示例 (2026)",
      ),
    ).toEqual({
      event: "a_task",
      delay: 0,
      task: {
        name: "电影",
        storage_path: "/quark/影视/电影/示例 (2026)",
        dir_time_check: false,
        incremental: true,
      },
    });
  });

  it("forwards the configured authorization header verbatim", async () => {
    saveConfig({ authorization: "Bearer token-123" });
    repo.settings.set(
      `acct:${SMARTSTRM_PENDING_SETTING_KEY}`,
      JSON.stringify([
        {
          id: "task-1",
          storageId: "drive-1",
          category: "movies",
          title: "示例影片",
          year: 2026,
          tmdbId: 1,
          taskName: "电影",
          storagePath: "/quark/影视/电影/示例影片 (2026) {tmdb-1}",
          firstAt: "2026-11-04T10:00:00.000Z",
          dueAt: "2026-11-04T09:59:00.000Z",
          attempts: 0,
        },
      ]),
    );
    const fetchMock = vi.fn(async () => new Response('{"code":0}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"));
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer token-123");
  });

  it("treats a 2xx with a non-JSON body as a failure (SmartStrm answers JSON)", async () => {
    saveConfig();
    repo.settings.set(
      `acct:${SMARTSTRM_PENDING_SETTING_KEY}`,
      JSON.stringify([
        {
          id: "task-1",
          storageId: "drive-1",
          category: "movies",
          title: "示例影片",
          year: 2026,
          tmdbId: 1,
          taskName: "电影",
          storagePath: "/quark/影视/电影/示例影片 (2026) {tmdb-1}",
          firstAt: "2026-11-04T10:00:00.000Z",
          dueAt: "2026-11-04T09:59:00.000Z",
          attempts: 0,
        },
      ]),
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>proxy</html>", { status: 200 })));
    expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(0);
    expect(JSON.parse(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`) ?? "[]")).toHaveLength(1);
  });
});
describe("enqueueSmartStrmForLandings", () => {
  it("does nothing when disabled or no URL", async () => {
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [{ connectedStorageId: "drive-1", report }],
    });
    expect(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`)).toBeUndefined();
  });

  it("queues one task per landed path and debounces the same directory", async () => {
    saveConfig();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-04T10:00:00.000Z"));
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [{ connectedStorageId: "drive-1", report }],
    });
    let pending = readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.dueAt).toBe("2026-11-04T10:00:15.000Z");
    expect(pending[0]!.taskName).toBe("电影");

    vi.setSystemTime(new Date("2026-11-04T10:00:05.000Z"));
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [{ connectedStorageId: "drive-1", report }],
    });
    pending = readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.dueAt).toBe("2026-11-04T10:00:20.000Z");
  });

  it("skips notifications that did not land files", async () => {
    saveConfig();
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [{ connectedStorageId: "drive-1", report: { ...report, status: "no_coverage" } }],
    });
    expect(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`)).toBeUndefined();
  });

  it("ignores a landed-looking status that wrote nothing this run", async () => {
    saveConfig();
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [
        // Patrol no-op / Emby-only skip: status looks acquired, no landing marker.
        { connectedStorageId: "drive-1", report: { ...report, landed: false } },
      ],
    });
    expect(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`)).toBeUndefined();
  });

  it("skips a drive with no SmartStrm mount prefix", async () => {
    saveConfig();
    resolveLandedStoragePath.mockResolvedValue(null);
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [{ connectedStorageId: "drive-1", report }],
    });
    expect(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`)).toBeUndefined();
  });

  it("queues every landed drive (multi-drive) and skips opted-out ones", async () => {
    saveConfig();
    resolveLandedStoragePath.mockImplementation(async (args: unknown) => {
      const { storageId } = args as { storageId: string };
      if (storageId === "drive-115") return null; // 没有挂载前缀 → 不触发
      return "/quark/影视/电视剧/示例剧 (2026) {tmdb-2}";
    });
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [
        {
          connectedStorageId: null,
          report: {
            ...report,
            status: "airing",
            mediaType: "tv",
            libraryCategory: "tv",
            tmdbId: 2,
            landedStorageIds: ["drive-115", "drive-quark"],
          },
        },
      ],
    });
    const pending = readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.storageId).toBe("drive-quark");
    expect(pending[0]!.taskName).toBe("电视剧");
    expect(pending[0]!.storagePath).toBe("/quark/影视/电视剧/示例剧 (2026) {tmdb-2}");
  });

  it("does not queue a shelf whose task name is blank", async () => {
    saveConfig({ taskNames: { movies: "" } });
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [{ connectedStorageId: "drive-1", report }],
    });
    expect(repo.settings.get(`acct:${SMARTSTRM_PENDING_SETTING_KEY}`)).toBeUndefined();
  });
});

describe("flushDueSmartStrmWebhooks", () => {
  function queuePending(dueAt: string, attempts = 0) {
    repo.settings.set(
      `acct:${SMARTSTRM_PENDING_SETTING_KEY}`,
      JSON.stringify([
        {
          id: "task-1",
          storageId: "drive-quark",
          category: "movies",
          title: "示例影片",
          year: 2026,
          tmdbId: 1,
          taskName: "电影",
          storagePath: "/quark/影视/电影/示例影片 (2026) {tmdb-1}",
          firstAt: "2026-11-04T10:00:00.000Z",
          dueAt,
          attempts,
        },
      ]),
    );
  }

  it("sends a due task, clears it from the queue and logs the delivery", async () => {
    saveConfig();
    queuePending("2026-11-04T09:59:00.000Z");
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const sent = await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"));

    expect(sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://smartstrm:8024/webhook/t");
    expect(JSON.parse(String(init.body))).toMatchObject({
      event: "a_task",
      task: { name: "电影", storage_path: "/quark/影视/电影/示例影片 (2026) {tmdb-1}" },
    });
    expect(readPending()).toEqual([]);
    const log = await readSmartStrmDeliveries("acct");
    expect(log[0]).toMatchObject({ status: "sent", httpStatus: 200, taskName: "电影" });
  });

  it("keeps a failed task for a retry, then records the final failure", async () => {
    saveConfig({ retries: 1 });
    queuePending("2026-11-04T09:59:00.000Z");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );

    const sent = await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"));
    expect(sent).toBe(0);
    const pending = readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.attempts).toBe(1);
    expect(Date.parse(pending[0]!.dueAt)).toBeGreaterThan(Date.parse("2026-11-04T10:00:00.000Z"));

    // Retry due (attempts already 1 == retries) → log the failure instead of looping forever.
    repo.settings.set(
      `acct:${SMARTSTRM_PENDING_SETTING_KEY}`,
      JSON.stringify([{ ...pending[0]!, dueAt: "2026-11-04T10:00:00.000Z" }]),
    );
    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:01.000Z"));
    expect(readPending()).toEqual([]);
    const log = await readSmartStrmDeliveries("acct");
    expect(log[0]).toMatchObject({ status: "failed" });
  });

  it("leaves a task alone before its due time", async () => {
    saveConfig();
    queuePending("2026-11-04T10:00:15.000Z");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readPending()).toHaveLength(1);
  });

  it("sends nothing when the config was turned off", async () => {
    saveConfig({ enabled: false });
    queuePending("2026-11-04T09:59:00.000Z");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("schedules one delayed Emby scan after a successful delivery, then runs it", async () => {
    saveConfig({ embyRefreshSeconds: 30 });
    queuePending("2026-11-04T09:59:00.000Z");
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"code":0}', { status: 200 })));

    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"));
    const refreshAt = repo.settings.get(`acct:${SMARTSTRM_EMBY_REFRESH_SETTING_KEY}`);
    expect(refreshAt).toBe("2026-11-04T10:00:30.000Z");
    expect(refreshEmbyForAccount).not.toHaveBeenCalled();

    // Not due yet — the scan must not run early.
    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:10.000Z"));
    expect(refreshEmbyForAccount).not.toHaveBeenCalled();

    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:31.000Z"));
    expect(refreshEmbyForAccount).toHaveBeenCalledWith("acct");
    expect(repo.settings.get(`acct:${SMARTSTRM_EMBY_REFRESH_SETTING_KEY}`)).toBe("");
  });

  it("still runs a pending Emby scan after triggering was switched off", async () => {
    saveConfig({ enabled: false });
    repo.settings.set(`acct:${SMARTSTRM_EMBY_REFRESH_SETTING_KEY}`, "2026-11-04T09:00:00.000Z");
    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"));
    expect(refreshEmbyForAccount).toHaveBeenCalledWith("acct");
  });

  it("does not schedule an Emby scan when embyRefreshSeconds is 0", async () => {
    saveConfig({ embyRefreshSeconds: 0 });
    queuePending("2026-11-04T09:59:00.000Z");
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"code":0}', { status: 200 })));
    await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"));
    expect(repo.settings.get(`acct:${SMARTSTRM_EMBY_REFRESH_SETTING_KEY}`)).toBeUndefined();
  });
});

describe("testSmartStrmWebhook", () => {
  it("rejects a non-http URL", async () => {
    expect(
      await testSmartStrmWebhook({ url: "ftp://x", authorization: "", taskName: "电影", storagePath: "/x" }),
    ).toMatchObject({ success: false });
  });

  it("reports the HTTP status of the test send", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"code":0}', { status: 202 })),
    );
    const result = await testSmartStrmWebhook({
      url: "http://smartstrm/webhook/t",
      authorization: "",
      taskName: "电影",
      storagePath: "/quark/影视/电影/x",
    });
    expect(result).toEqual({ success: true, message: 'HTTP 202 · {"code":0}' });
  });
});

// Guard: the delivery log key is part of the persisted contract.
it("keeps the deliveries under its own setting key", () => {
  expect(SMARTSTRM_DELIVERIES_SETTING_KEY).toBe("smartstrm_deliveries");
});
