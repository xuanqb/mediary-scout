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

async function seed(repo: InMemoryWorkflowRepository, input: ReturnType<typeof fixture>) {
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
    stage: "waiting",
    now: NOW,
  });
}

function deps(repo: InMemoryWorkflowRepository, sync: { totalEpisodes: number; latestAiredEpisode: number }) {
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
});
