import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { repo, resolveLandedStoragePath, refreshEmbyForAccount } = vi.hoisted(() => {
  const settings = new Map<string, string>();
  const storages: Array<Record<string, unknown>> = [];
  return {
    repo: {
      settings,
      storages,
      async getAccountSetting(accountId: string, key: string) {
        return settings.get(`${accountId}:${key}`) ?? null;
      },
      async setAccountSetting(accountId: string, key: string, value: string) {
        settings.set(`${accountId}:${key}`, value);
      },
      async listAccounts() {
        return [{ id: "acct" }];
      },
      async listConnectedStorages(accountId: string) {
        return storages.filter((row) => row.accountId === accountId);
      },
      async upsertConnectedStorage(row: Record<string, unknown>) {
        const index = storages.findIndex(
          (item) => item.provider === row.provider && item.providerUid === row.providerUid,
        );
        if (index >= 0) storages[index] = row;
        else storages.push(row);
      },
    },
    resolveLandedStoragePath: vi.fn(
      async (..._args: unknown[]): Promise<{ storagePath: string; taskName: string } | null> => ({
        storagePath: "/quark/影视/电影/示例影片 (2026) {tmdb-1}",
        taskName: "quark_电影",
      }),
    ),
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
  clearOpenListTokenCache,
  enqueueSmartStrmForLandings,
  flushDueSmartStrmWebhooks,
  openListRefreshPaths,
  parseSmartStrmConfig,
  readSmartStrmConfig,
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
  repo.storages.length = 0;
  resolveLandedStoragePath.mockReset();
  resolveLandedStoragePath.mockResolvedValue({
    storagePath: "/quark/影视/电影/示例影片 (2026) {tmdb-1}",
    taskName: "quark_电影",
  });
  refreshEmbyForAccount.mockReset();
  refreshEmbyForAccount.mockResolvedValue(undefined);
  clearOpenListTokenCache();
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
      openlistUrl: "",
      openlistUsername: "",
      openlistPassword: "",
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

  it("ignores the obsolete global taskNames key", () => {
    const config = parseSmartStrmConfig(JSON.stringify({ taskNames: { tv: "剧集任务" } }));
    expect("taskNames" in config).toBe(false);
  });
});

describe("readSmartStrmConfig legacy task-name migration", () => {
  function drive(overrides: Record<string, unknown> = {}) {
    return {
      id: "drive-quark",
      accountId: "acct",
      provider: "quark",
      providerUid: "uid-1",
      label: "夸克",
      payload: {
        cookie: "c",
        libraryDirs: { smartStrm: true, mountPrefix: "/quark" },
      },
      rootCid: "r",
      moviesCid: "m",
      tvCid: "t",
      varietyCid: "v",
      animeCid: "a",
      createdAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    };
  }

  it("copies legacy global names onto enabled drives once and strips the old key", async () => {
    repo.settings.set(
      `acct:${SMARTSTRM_CONFIG_SETTING_KEY}`,
      JSON.stringify({
        enabled: true,
        url: "http://smartstrm/webhook/t",
        taskNames: { movies: "夸克电影", tv: "夸克剧集", variety: "综艺", anime: "" },
      }),
    );
    repo.storages.push(
      drive(),
      drive({
        id: "drive-115",
        provider: "pan115",
        providerUid: "uid-2",
        payload: { cookie: "c", libraryDirs: { smartStrm: false, mountPrefix: "/115" } },
      }),
    );

    const config = await readSmartStrmConfig("acct");

    expect(config.url).toBe("http://smartstrm/webhook/t");
    // Enabled drive got explicit overrides (variety 综艺 differs from derived quark_综艺).
    expect(
      (repo.storages[0]!.payload as { libraryDirs: { taskNames?: Record<string, string> } })
        .libraryDirs.taskNames,
    ).toEqual({ movies: "夸克电影", tv: "夸克剧集", variety: "综艺" });
    // Disabled drive untouched.
    expect(
      (repo.storages[1]!.payload as { libraryDirs: { taskNames?: unknown } }).libraryDirs.taskNames,
    ).toBeUndefined();
    // Legacy key stripped so it only migrates once.
    const saved = JSON.parse(repo.settings.get(`acct:${SMARTSTRM_CONFIG_SETTING_KEY}`) ?? "{}");
    expect("taskNames" in saved).toBe(false);
  });

  it("leaves legacy names equal to the derived default blank", async () => {
    repo.settings.set(
      `acct:${SMARTSTRM_CONFIG_SETTING_KEY}`,
      JSON.stringify({
        enabled: true,
        url: "http://smartstrm/webhook/t",
        taskNames: { movies: "quark_电影", tv: "剧集" },
      }),
    );
    repo.storages.push(drive());

    await readSmartStrmConfig("acct");

    expect(
      (repo.storages[0]!.payload as { libraryDirs: { taskNames?: Record<string, string> } })
        .libraryDirs.taskNames,
    ).toEqual({ tv: "剧集" });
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
    expect(pending[0]!.taskName).toBe("quark_电影");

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

  it("skips a drive that has not opted in to SmartStrm triggering", async () => {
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
      if (storageId === "drive-115") return null; // 未勾选触发 → 不触发
      return {
        storagePath: "/quark/影视/电视剧/示例剧 (2026) {tmdb-2}",
        taskName: "quark_电视剧",
      };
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
    expect(pending[0]!.taskName).toBe("quark_电视剧");
    expect(pending[0]!.storagePath).toBe("/quark/影视/电视剧/示例剧 (2026) {tmdb-2}");
  });

  it("queues each landed drive with its own task name", async () => {
    saveConfig();
    resolveLandedStoragePath.mockImplementation(async (args: unknown) => {
      const { storageId } = args as { storageId: string };
      return storageId === "drive-115"
        ? { storagePath: "/115/影视/电影/示例影片 (2026) {tmdb-1}", taskName: "115_电影" }
        : { storagePath: "/quark/影视/电影/示例影片 (2026) {tmdb-1}", taskName: "夸克电影" };
    });
    await enqueueSmartStrmForLandings({
      accountId: "acct",
      entries: [
        {
          connectedStorageId: null,
          report: { ...report, landedStorageIds: ["drive-115", "drive-quark"] },
        },
      ],
    });
    const pending = readPending();
    expect(pending.map((task) => [task.storageId, task.taskName])).toEqual([
      ["drive-115", "115_电影"],
      ["drive-quark", "夸克电影"],
    ]);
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

  describe("OpenList directory cache refresh", () => {
    function enableOpenList() {
      saveConfig({
        openlistUrl: "http://openlist:5244/",
        openlistUsername: "admin",
        openlistPassword: "secret",
      });
      repo.storages.push({
        id: "drive-quark",
        accountId: "acct",
        provider: "quark",
        providerUid: "uid-1",
        label: "夸克",
        payload: { cookie: "c", libraryDirs: { smartStrm: true, mountPrefix: "/quark" } },
        rootCid: "r",
        moviesCid: "m",
        tvCid: "t",
        varietyCid: "v",
        animeCid: "a",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }

    function stubOpenListFetch(options: {
      listStatus?: (path: string) => number;
      loginFail?: boolean;
    } = {}) {
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith("/api/auth/login")) {
          return options.loginFail
            ? new Response(JSON.stringify({ code: 401, message: "bad credentials" }), { status: 200 })
            : new Response(JSON.stringify({ code: 200, data: { token: "ol-token" } }), { status: 200 });
        }
        if (url.endsWith("/api/fs/list")) {
          const body = JSON.parse(String(init?.body)) as { path: string };
          const status = options.listStatus?.(body.path) ?? 200;
          return status === 200
            ? new Response(JSON.stringify({ code: 200, data: { content: [], total: 0 } }), { status: 200 })
            : new Response(JSON.stringify({ code: 401, message: "token expired" }), { status: 401 });
        }
        return new Response('{"code":0}', { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      return calls;
    }

    it("refreshes the OpenList directory chain top-down before firing a_task", async () => {
      enableOpenList();
      queuePending("2026-11-04T09:59:00.000Z");
      const calls = stubOpenListFetch();

      expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(1);

      const urls = calls.map((call) => call.url);
      expect(urls).toEqual([
        "http://openlist:5244/api/auth/login",
        "http://openlist:5244/api/fs/list",
        "http://openlist:5244/api/fs/list",
        "http://openlist:5244/api/fs/list",
        "http://openlist:5244/api/fs/list",
        "http://smartstrm:8024/webhook/t",
      ]);
      const listBodies = calls
        .filter((call) => call.url.endsWith("/api/fs/list"))
        .map((call) => JSON.parse(String(call.init?.body)));
      expect(listBodies.map((body) => body.path)).toEqual([
        "/quark",
        "/quark/影视",
        "/quark/影视/电影",
        "/quark/影视/电影/示例影片 (2026) {tmdb-1}",
      ]);
      for (const body of listBodies) expect(body.refresh).toBe(true);
      expect((calls[1]!.init?.headers as Record<string, string>).Authorization).toBe("ol-token");
    });

    it("does not fire a_task when the refresh fails, and retries the task", async () => {
      enableOpenList();
      queuePending("2026-11-04T09:59:00.000Z");
      stubOpenListFetch({
        listStatus: (path) => (path === "/quark/影视/电影" ? 500 : 200),
      });

      expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(0);

      const pending = readPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]!.attempts).toBe(1);
      const deliveries = await readSmartStrmDeliveries("acct");
      expect(deliveries).toHaveLength(0);
    });

    it("logs a failed delivery with the refresh error once retries are exhausted", async () => {
      enableOpenList();
      repo.settings.set(`acct:${SMARTSTRM_CONFIG_SETTING_KEY}`, JSON.stringify({
        enabled: true,
        url: "http://smartstrm:8024/webhook/t",
        retries: 0,
        openlistUrl: "http://openlist:5244",
        openlistUsername: "admin",
        openlistPassword: "secret",
      }));
      queuePending("2026-11-04T09:59:00.000Z");
      stubOpenListFetch({ loginFail: true });

      expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(0);

      expect(readPending()).toEqual([]);
      const deliveries = await readSmartStrmDeliveries("acct");
      expect(deliveries[0]).toMatchObject({ status: "failed", taskName: "电影" });
      expect(deliveries[0]!.detail).toContain("OpenList 登录失败");
    });

    it("reuses one OpenList login across tasks in the same flush", async () => {
      enableOpenList();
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
            dueAt: "2026-11-04T09:59:00.000Z",
            attempts: 0,
          },
          {
            id: "task-2",
            storageId: "drive-quark",
            category: "tv",
            title: "示例剧",
            year: 2026,
            tmdbId: 2,
            taskName: "电视剧",
            storagePath: "/quark/影视/电视剧/示例剧 (2026) {tmdb-2}",
            firstAt: "2026-11-04T10:00:00.000Z",
            dueAt: "2026-11-04T09:59:00.000Z",
            attempts: 0,
          },
        ]),
      );
      const calls = stubOpenListFetch();

      expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(2);
      expect(calls.filter((call) => call.url.endsWith("/api/auth/login"))).toHaveLength(1);
    });

    it("logs in again once when the cached token is rejected", async () => {
      enableOpenList();
      queuePending("2026-11-04T09:59:00.000Z");
      let listAttempts = 0;
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          calls.push(url);
          if (url.endsWith("/api/auth/login")) {
            return new Response(JSON.stringify({ code: 200, data: { token: `t-${calls.length}` } }), {
              status: 200,
            });
          }
          if (url.endsWith("/api/fs/list")) {
            listAttempts += 1;
            if (listAttempts === 1) {
              return new Response(JSON.stringify({ code: 401, message: "token expired" }), { status: 401 });
            }
            return new Response(JSON.stringify({ code: 200, data: { content: [] } }), { status: 200 });
          }
          return new Response('{"code":0}', { status: 200 });
        }),
      );

      expect(await flushDueSmartStrmWebhooks(Date.parse("2026-11-04T10:00:00.000Z"))).toBe(1);
      expect(calls.filter((url) => url.endsWith("/api/auth/login"))).toHaveLength(2);
    });
  });
});

describe("openListRefreshPaths", () => {
  it("walks from the mount prefix down to the title folder", () => {
    expect(openListRefreshPaths("/quark/影视/电影/示例 (2026)", "/quark")).toEqual([
      "/quark",
      "/quark/影视",
      "/quark/影视/电影",
      "/quark/影视/电影/示例 (2026)",
    ]);
  });

  it("handles nested mount prefixes, blank mounts and mismatched prefixes", () => {
    expect(openListRefreshPaths("/openlist/quark/影视/电影/示例", "/openlist/quark")).toEqual([
      "/openlist/quark",
      "/openlist/quark/影视",
      "/openlist/quark/影视/电影",
      "/openlist/quark/影视/电影/示例",
    ]);
    expect(openListRefreshPaths("/影视/电影/示例", "")).toEqual([
      "/影视",
      "/影视/电影",
      "/影视/电影/示例",
    ]);
    expect(openListRefreshPaths("/quark/影视/电影/示例", "/other")).toEqual([
      "/quark",
      "/quark/影视",
      "/quark/影视/电影",
      "/quark/影视/电影/示例",
    ]);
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
