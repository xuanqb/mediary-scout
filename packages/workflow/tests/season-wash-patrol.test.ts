import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  createEpisodeStates,
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  runScheduledType3Monitoring,
  type MediaTitle,
  type TrackedSeason,
} from "../src/index.js";

const NOW = "2026-12-17T08:00:00.000Z";
const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function throwingModel() {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("agent model must not run for a washing season");
    },
  });
}

function fixture(totalEpisodes: number, latestAiredEpisode: number) {
  const title: MediaTitle = { id: "tmdb_tv_42", tmdbId: 42, type: "tv", title: "Show", originalTitle: "Show", year: 2026, aliases: [] };
  const season: TrackedSeason = {
    id: "tmdb_tv_42_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "dir_s1",
    totalEpisodes,
    latestAiredEpisode,
    latestAiredSource: "metadata",
  };
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes,
    latestAiredEpisode,
  }).map((ep) => ({ ...ep, obtained: ep.airStatus === "aired" }));
  return { title, season, episodes };
}

async function seed(repo: InMemoryWorkflowRepository, input: ReturnType<typeof fixture>, stage: "waiting" | "pending" = "waiting") {
  await repo.saveWorkflowRunSnapshot({
    accountId: "acct_default",
    connectedStorageId: "cs_1",
    title: input.title,
    season: input.season,
    workflowRun: {
      id: "seed_1",
      kind: "type2_init",
      status: "succeeded",
      trackedSeasonId: input.season.id,
      startedAt: NOW,
      finishedAt: NOW,
      auditEvents: [],
    },
    episodes: input.episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await repo.createSeasonWash({
    accountId: "acct_default",
    drive: "cs_1",
    titleKey: input.title.id,
    trackedSeasonId: input.season.id,
    seasonNumber: 1,
    totalEpisodes: input.season.totalEpisodes,
    latestAiredEpisode: input.season.latestAiredEpisode,
    stage,
    now: NOW,
  });
}

function deps(
  repo: InMemoryWorkflowRepository,
  sync: { totalEpisodes: number; latestAiredEpisode: number; lastAiredDate?: string | null } | null,
) {
  return {
    repository: repo,
    resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
    storage: new FakeStorageExecutor(),
    model: throwingModel(),
    storageParentDirectoryId: "library_root",
    now: () => NOW,
    createWorkflowRunId: () => "run_wash_queued",
    syncSeasonMetadata: async () => sync,
  };
}

describe("patrol — season wash", () => {
  it("a fully aired washing season is synced, flipped to pending and its season_wash run queued; no ordinary patrol runs", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(2, 1);
    await seed(repo, f);
    const outcomes = await runScheduledType3Monitoring(deps(repo, { totalEpisodes: 2, latestAiredEpisode: 2 }));
    expect(outcomes).toEqual([]);
    const wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("pending");
    expect(wash?.triggeredAt).toBe(NOW);
    expect(wash?.totalEpisodes).toBe(2);
    expect(wash?.latestAiredEpisode).toBe(2);
    const active = await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_1" });
    expect(active.map((run) => run.workflowRun.kind)).toEqual(["season_wash"]);
    expect(active[0]?.workflowRun.status).toBe("queued");
  });

  it("a repeated sweep does not queue a second season_wash run while one is active", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(2, 1);
    await seed(repo, f);
    const sync = { totalEpisodes: 2, latestAiredEpisode: 2 };
    await runScheduledType3Monitoring(deps(repo, sync));
    await runScheduledType3Monitoring(deps(repo, sync));
    const active = await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_1" });
    expect(active.map((run) => run.workflowRun.kind)).toEqual(["season_wash"]);
  });

  it("a still-airing washing season stays waiting, shows synced progress and never runs the ordinary patrol", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(4, 2);
    await seed(repo, f);
    const outcomes = await runScheduledType3Monitoring(deps(repo, { totalEpisodes: 4, latestAiredEpisode: 2 }));
    expect(outcomes).toEqual([]);
    const wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("waiting");
    expect(wash?.triggeredAt).toBeNull();
    expect(await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_1" })).toEqual([]);
  });

  it("the 1-day cooldown keeps a premiere-day full sync waiting until the day after", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(1, 1);
    await seed(repo, f);
    // TMDB reports 1/1 on premiere day — must not flip to pending (nor search).
    await runScheduledType3Monitoring(deps(repo, { totalEpisodes: 1, latestAiredEpisode: 1, lastAiredDate: "2026-12-17" }));
    let wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("waiting");
    expect(wash?.triggeredAt).toBeNull();
    expect(await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_1" })).toEqual([]);

    // Next day the same air date has aged one day → pending + queued.
    await runScheduledType3Monitoring({
      ...deps(repo, { totalEpisodes: 1, latestAiredEpisode: 1, lastAiredDate: "2026-12-17" }),
      now: () => "2026-12-18T08:00:00.000Z",
    });
    wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("pending");
    expect(wash?.triggeredAt).toBe("2026-12-18T08:00:00.000Z");
    const active = await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_1" });
    expect(active.map((run) => run.workflowRun.kind)).toEqual(["season_wash"]);
  });

  it("writes fresh TMDB progress back to the season row and its episode bucket", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(2, 1);
    await seed(repo, f);
    await runScheduledType3Monitoring(deps(repo, { totalEpisodes: 4, latestAiredEpisode: 2, lastAiredDate: "2026-12-10" }));
    const scope = { accountId: "acct_default", connectedStorageId: "cs_1" };
    const wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("waiting");
    expect(wash?.totalEpisodes).toBe(4);
    expect(wash?.latestAiredEpisode).toBe(2);
    const state = await repo.getTrackedSeasonState(f.season.id, scope);
    expect(state?.season.totalEpisodes).toBe(4);
    expect(state?.season.latestAiredEpisode).toBe(2);
    expect(state?.episodes.map((episode) => episode.episodeCode)).toEqual([
      "S01E01",
      "S01E02",
      "S01E03",
      "S01E04",
    ]);
    // S01E01 stays obtained; the newly listed episodes are unaired gaps, not obtained.
    expect(state?.episodes.find((episode) => episode.episodeCode === "S01E01")?.obtained).toBe(true);
    expect(state?.episodes.find((episode) => episode.episodeCode === "S01E03")?.obtained).toBe(false);
  });

  it("flips a pending wash back to waiting when TMDB grows the season", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(2, 2);
    await seed(repo, f, "pending");
    await runScheduledType3Monitoring(deps(repo, { totalEpisodes: 4, latestAiredEpisode: 2, lastAiredDate: "2026-12-10" }));
    const wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("waiting");
    expect(wash?.triggeredAt).toBeNull();
    expect(wash?.totalEpisodes).toBe(4);
    expect(wash?.latestAiredEpisode).toBe(2);
    expect(await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_1" })).toEqual([]);
    const state = await repo.getTrackedSeasonState(f.season.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_1",
    });
    expect(state?.season.totalEpisodes).toBe(4);
    expect(state?.season.latestAiredEpisode).toBe(2);
  });

  it("a failed or unreachable sync leaves the stage and the season row alone", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(2, 2);
    await seed(repo, f, "pending");
    const scope = { accountId: "acct_default", connectedStorageId: "cs_1" };
    await runScheduledType3Monitoring(deps(repo, null));
    let wash = await repo.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: f.season.id });
    expect(wash?.stage).toBe("pending");
    expect(wash?.triggeredAt).toBe(NOW);
    // Pending still queues its wash run; the season row keeps its stored numbers.
    expect(
      (await repo.listActiveWorkflowRuns(scope)).map((run) => run.workflowRun.kind),
    ).toEqual(["season_wash"]);
    expect((await repo.getTrackedSeasonState(f.season.id, scope))?.season.totalEpisodes).toBe(2);

    // A throwing sync behaves the same for a waiting season: stays waiting, no run.
    const repo2 = new InMemoryWorkflowRepository();
    const g = fixture(4, 2);
    await seed(repo2, g);
    await runScheduledType3Monitoring({
      ...deps(repo2, null),
      syncSeasonMetadata: async () => {
        throw new Error("tmdb down");
      },
    });
    wash = await repo2.getSeasonWash({ accountId: "acct_default", drive: "cs_1", trackedSeasonId: g.season.id });
    expect(wash?.stage).toBe("waiting");
    expect(wash?.triggeredAt).toBeNull();
    expect(await repo2.listActiveWorkflowRuns(scope)).toEqual([]);
    expect((await repo2.getTrackedSeasonState(g.season.id, scope))?.season.latestAiredEpisode).toBe(2);
  });

  it("blocks ordinary patrol on another drive holding the same washing season", async () => {
    const repo = new InMemoryWorkflowRepository();
    const f = fixture(4, 2);
    // Wash is registered on cs_1 (still waiting for full season air).
    await seed(repo, f, "waiting");
    // Cross-drive fallback also created a tracked row for the SAME season on cs_2
    // with aired missing episodes — ordinary patrol must skip cs_2 too.
    const cs2Episodes = createEpisodeStates({
      trackedSeasonId: f.season.id,
      seasonNumber: 1,
      totalEpisodes: 4,
      latestAiredEpisode: 2,
    }).map((ep) => ({ ...ep, obtained: ep.episodeCode === "S01E01" }));
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_2",
      title: f.title,
      season: f.season,
      workflowRun: {
        id: "seed_cs2",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: f.season.id,
        startedAt: NOW,
        finishedAt: NOW,
        auditEvents: [],
      },
      episodes: cs2Episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const searched: string[] = [];
    const baseProvider = new FakeResourceProvider({ keywordResults: {} });
    const outcomes = await runScheduledType3Monitoring({
      ...deps(repo, { totalEpisodes: 4, latestAiredEpisode: 2, lastAiredDate: "2026-12-10" }),
      resourceProvider: {
        search: async (input) => {
          searched.push(input.keyword);
          return baseProvider.search(input);
        },
      },
    });
    expect(outcomes).toEqual([]);
    expect(searched).toEqual([]);
    expect(await repo.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "cs_2" })).toEqual([]);
  });
});
