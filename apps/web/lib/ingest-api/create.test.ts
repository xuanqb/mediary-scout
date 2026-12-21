import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, queueTrackingInitialization, userMessageDrive } from "@media-track/workflow";

const TMDB_ID = 171802;
const ACCOUNT = "acct_default";
const STORAGE = "cs_test";
const SCOPE = { accountId: ACCOUNT, connectedStorageId: STORAGE };

let show = { totalEpisodes: 8, airedEpisodes: 8 };

function tvDetails() {
  return {
    id: TMDB_ID,
    name: "银翼杀手2099",
    original_name: "Blade Runner 2099",
    first_air_date: "2026-11-25",
    number_of_episodes: show.totalEpisodes,
    overview: "",
    poster_path: null,
    backdrop_path: null,
    genres: [18, 10765],
    origin_country: ["US"],
    seasons: [{ season_number: 1, episode_count: show.totalEpisodes }],
    last_episode_to_air: { season_number: 1, episode_number: show.airedEpisodes },
  };
}

function seasonDetails() {
  return {
    season_number: 1,
    episodes: Array.from({ length: show.totalEpisodes }, (_, index) => ({
      episode_number: index + 1,
      air_date: index < show.airedEpisodes ? "2026-11-25" : "2027-06-01",
    })),
  };
}

const fakeMetadataProvider = {
  getTvDetails: async () => tvDetails(),
  getTvSeason: async () => seasonDetails(),
};

function seriesBody(requestId: string) {
  return {
    request_id: requestId,
    media: { tmdb_id: String(TMDB_ID), type: "series", season_number: 1, year: 2026, title: "银翼杀手2099" },
    options: { acquisition: "auto" },
  };
}

describe("createIngestTask — wait_complete queues a fully-aired season immediately", () => {
  let repo: InMemoryWorkflowRepository;
  let service: typeof import("./service");

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    show = { totalEpisodes: 8, airedEpisodes: 8 };
    vi.resetModules();
    vi.doMock("../workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
      return {
        ...actual,
        getWorkflowRepository: () => repo,
        getAccountScopedSettings: () => ({}),
        getTmdbAccesses: async () => [],
        resolveAccountEmbyConfig: async () => ({
          baseUrl: "http://emby.test",
          apiKey: "k",
          libraryNames: { movies: "电影", tv: "电视剧", variety: "综艺", anime: "动漫" },
        }),
        resolveQueueStorage: async () => ({ id: STORAGE, frozen: false, unknown: false, provider: "115" }),
      };
    });
    vi.doMock("../agent-api/owner", () => ({ getOwnerAccountId: async () => ACCOUNT }));
    vi.doMock("../emby-client", async () => {
      const actual = await vi.importActual<typeof import("../emby-client")>("../emby-client");
      return { ...actual, episodesInEmby: async () => [], movieInEmby: async () => false };
    });
    vi.doMock("@media-track/workflow", async () => {
      const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
      return { ...actual, createTmdbMetadataProvider: () => fakeMetadataProvider };
    });
    service = await import("./service");
  });

  it("fully-aired auto create returns following with a queued season_wash run the worker can claim", async () => {
    const { task, created } = await service.createIngestTask(seriesBody("usapi-test-aired"));
    expect(created).toBe(true);
    expect(task.status).toBe("following");
    expect(task.acquisition).toBe("wait_complete");
    expect(task.message).toBe("已受理，开始整季获取");
    expect(task.workflowRunId).not.toBeNull();

    const active = await repo.listActiveWorkflowRuns(SCOPE);
    const washRuns = active.filter((run) => run.workflowRun.kind === "season_wash");
    expect(washRuns).toHaveLength(1);
    expect(washRuns[0]?.workflowRun.status).toBe("queued");
    expect(washRuns[0]?.workflowRun.id).toBe(task.workflowRunId);
    expect(washRuns[0]?.season.providerMode).toBe(true);

    const wash = await repo.getSeasonWash({
      accountId: ACCOUNT,
      drive: userMessageDrive(STORAGE),
      trackedSeasonId: task.trackedSeasonId!,
    });
    expect(wash?.stage).toBe("pending");
    expect(wash?.lastAttemptAt).not.toBeNull();

    const claimed = await repo.claimNextQueuedWorkflowRun({ kind: "season_wash", now: new Date().toISOString() });
    expect(claimed?.workflowRun.id).toBe(task.workflowRunId);
  });

  it("still-airing auto create keeps only the reserved anchor and queues nothing", async () => {
    show = { totalEpisodes: 8, airedEpisodes: 5 };
    const { task } = await service.createIngestTask(seriesBody("usapi-test-airing"));
    expect(task.status).toBe("following");
    expect(task.acquisition).toBe("wait_complete");
    expect(task.message).toBe("已受理，等待全季播完");
    expect(task.workflowRunId).toBeNull();
    expect(await repo.listActiveWorkflowRuns(SCOPE)).toEqual([]);

    const wash = await repo.getSeasonWash({
      accountId: ACCOUNT,
      drive: userMessageDrive(STORAGE),
      trackedSeasonId: task.trackedSeasonId!,
    });
    expect(wash?.stage).toBe("waiting");
    expect(wash?.lastAttemptAt).toBeNull();
  });

  it("already_washing + pending enqueues once and skips idempotently while a run is active", async () => {
    const first = await service.createIngestTask(seriesBody("usapi-test-dup-1"));
    expect(first.task.workflowRunId).not.toBeNull();

    const second = await service.createIngestTask(seriesBody("usapi-test-dup-2"));
    expect(second.task.status).toBe("following");
    expect(second.task.message).toBe("已受理，正在整季获取/换新");
    expect(second.task.workflowRunId).toBeNull();

    const washRuns = (await repo.listActiveWorkflowRuns(SCOPE)).filter(
      (run) => run.workflowRun.kind === "season_wash",
    );
    expect(washRuns.map((run) => run.workflowRun.id)).toEqual([first.task.workflowRunId]);
  });

  it("keeps already_running as a retryable TEMPORARY_FAILURE when the title has an active run", async () => {
    await queueTrackingInitialization({
      title: {
        id: `tmdb_tv_${TMDB_ID}`,
        tmdbId: TMDB_ID,
        type: "tv",
        title: "银翼杀手2099",
        originalTitle: "Blade Runner 2099",
        year: 2026,
        aliases: [],
      },
      season: {
        id: `tmdb_tv_${TMDB_ID}_s2`,
        mediaTitleId: `tmdb_tv_${TMDB_ID}`,
        seasonNumber: 2,
        status: "active",
        qualityPreference: "4K",
        storageDirectoryId: "",
        totalEpisodes: 8,
        latestAiredEpisode: 8,
        latestAiredSource: "metadata",
      },
      keyword: "银翼杀手2099",
      repository: repo,
      accountId: ACCOUNT,
      connectedStorageId: STORAGE,
    });

    const { task } = await service.createIngestTask(seriesBody("usapi-test-busy"));
    expect(task.status).toBe("failed");
    expect(task.error).toMatchObject({ code: "TEMPORARY_FAILURE", retryable: true });
    expect(
      (await repo.listActiveWorkflowRuns(SCOPE)).filter((run) => run.workflowRun.kind === "season_wash"),
    ).toEqual([]);
  });

  it("retains tasks for 365 days and never prunes following tasks", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const daysAgo = (n: number) => new Date(now - n * day).toISOString();
    const base = {
      accountId: ACCOUNT,
      tmdbId: TMDB_ID,
      mediaType: "series" as const,
      acquisition: "wait_complete" as const,
      seasonNumber: 1,
      year: 2026,
      title: "银翼杀手2099",
      message: "ok",
      alreadyExists: false,
      reason: null,
      error: null,
      workflowRunId: null,
      trackedSeasonId: null,
      connectedStorageId: STORAGE,
      payloadSignature: "sig",
    };
    await repo.createIngestTask({
      ...base,
      id: "t_60d_done",
      requestId: "r_60d_done",
      status: "completed",
      createdAt: daysAgo(60),
      updatedAt: daysAgo(60),
      finishedAt: daysAgo(60),
    });
    await repo.createIngestTask({
      ...base,
      id: "t_400d_done",
      requestId: "r_400d_done",
      status: "completed",
      createdAt: daysAgo(400),
      updatedAt: daysAgo(400),
      finishedAt: daysAgo(400),
    });
    await repo.createIngestTask({
      ...base,
      id: "t_400d_following",
      requestId: "r_400d_following",
      status: "following",
      createdAt: daysAgo(400),
      updatedAt: daysAgo(400),
      finishedAt: null,
    });

    await service.createIngestTask(seriesBody("usapi-test-prune"));
    expect(await repo.getIngestTask("t_60d_done")).not.toBeNull();
    expect(await repo.getIngestTask("t_400d_done")).toBeNull();
    expect(await repo.getIngestTask("t_400d_following")).not.toBeNull();
  });
});
