import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  InMemoryWorkflowRepository,
  queueReplaceRequest,
  type MediaTitle,
  type TrackedSeason,
  type WorkflowKind,
  type WorkflowStatus,
} from "@media-track/workflow";

// tmdb-cache (imported by title-hub) marks itself server-only; plain Node has no such package.
// @ts-expect-error Vitest's runtime supports virtual mocks, but its v4 typings omit the option.
vi.mock("server-only", () => ({}), { virtual: true });

const NOW = "2026-09-27T08:00:00.000Z";
const scope = { accountId: "acct_1", connectedStorageId: "cs_primary" };

const title = (tmdbId: number, name: string): MediaTitle => ({
  id: `tmdb_tv_${tmdbId}`,
  tmdbId,
  type: "tv",
  title: name,
  originalTitle: name,
  year: 2026,
  aliases: [],
  // A stored poster: no TMDB lookup in the test.
  posterPath: `/p${tmdbId}.jpg`,
});

function season(t: MediaTitle, seasonNumber: number): TrackedSeason {
  return {
    id: `${t.id}_s${seasonNumber}`,
    mediaTitleId: t.id,
    seasonNumber,
    status: "completed",
    qualityPreference: "4K",
    storageDirectoryId: `dir_${t.id}_s${seasonNumber}`,
    totalEpisodes: 2,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata",
  };
}

async function saveRun(repo: InMemoryWorkflowRepository, t: MediaTitle, s: TrackedSeason, run: { id: string; kind: WorkflowKind; status: WorkflowStatus; obtained: boolean }) {
  await repo.saveWorkflowRunSnapshot({
    ...scope,
    title: t,
    season: s,
    workflowRun: {
      id: run.id,
      kind: run.kind,
      status: run.status,
      trackedSeasonId: s.id,
      startedAt: NOW,
      finishedAt: run.status === "succeeded" ? NOW : null,
      auditEvents: [],
    },
    episodes: createEpisodeStates({ trackedSeasonId: s.id, seasonNumber: s.seasonNumber, totalEpisodes: 2, latestAiredEpisode: 2 }).map((e) => ({ ...e, obtained: run.obtained })),
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

/** The library's 获取中 placeholders: non-clickable cards for titles still being fetched. */
describe("getInProgressTitles", () => {
  let repo: InMemoryWorkflowRepository;
  let hub: typeof import("./title-hub");

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return { ...actual, getWorkflowRepository: () => repo, getActiveWorkspaceScope: async () => scope };
    });
    hub = await import("./title-hub");
  }, 30_000);

  it("a title whose only active run is a replace request stays a normal, clickable library card", async () => {
    // In the library already; the user's message queued a replace run (they queue last
    // and pile up after each sweep). The card must still open the page, to edit or
    // withdraw the message.
    const owned = title(42, "Owned");
    await saveRun(repo, owned, season(owned, 1), { id: "seed_42", kind: "type2_init", status: "succeeded", obtained: true });
    const work = { accountId: scope.accountId, drive: scope.connectedStorageId, titleKey: owned.id };
    await repo.createUserMessage({ ...work, body: "第 1 集发蓝", episodeTags: ["S01E01"], now: NOW });
    expect((await queueReplaceRequest({ repository: repo, work })).status).toBe("queued");
    expect((await repo.listActiveWorkflowRuns(scope)).map((r) => r.workflowRun.kind)).toEqual(["replace_request"]);

    expect(await hub.getInProgressTitles()).toEqual([]);
  });

  it("a staging recovery is not a 获取中 card and does not mark the show page acquiring", async () => {
    const owned = title(42, "Owned");
    await saveRun(repo, owned, season(owned, 1), { id: "seed_42", kind: "type2_init", status: "succeeded", obtained: true });
    await saveRun(repo, owned, season(owned, 1), { id: "rec_42", kind: "staging_recovery", status: "running", obtained: true });

    expect(await hub.getInProgressTitles()).toEqual([]);
    const view = await hub.getTitleHubView(42);
    expect(view?.acquiring).toBe(false);
  });

  it("a title still being fetched is 获取中 — also when a replace run of it is queued too", async () => {
    const fresh = title(7, "Fresh");
    await saveRun(repo, fresh, season(fresh, 1), { id: "run_7", kind: "type2_init", status: "queued", obtained: false });
    const both = title(9, "Both");
    await saveRun(repo, both, season(both, 1), { id: "seed_9", kind: "type2_init", status: "succeeded", obtained: true });
    await saveRun(repo, both, season(both, 2), { id: "run_9_s2", kind: "type2_init", status: "running", obtained: false });
    await saveRun(repo, both, season(both, 1), { id: "run_9_swap", kind: "replace_request", status: "queued", obtained: true });

    const inProgress = await hub.getInProgressTitles();

    expect(inProgress.map((t) => t.tmdbId).sort()).toEqual([7, 9]);
    expect(inProgress.find((t) => t.tmdbId === 7)).toMatchObject({ title: "Fresh", posterPath: "/p7.jpg" });
  });
});

describe("getLibraryWall — Emby-covered gaps", () => {
  let repo: InMemoryWorkflowRepository;
  let hub: typeof import("./title-hub");

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return { ...actual, getWorkflowRepository: () => repo, getActiveWorkspaceScope: async () => scope };
    });
    hub = await import("./title-hub");
  }, 30_000);

  async function seedSeason(t: MediaTitle, s: TrackedSeason, embyCodes: string[], obtainedCodes: string[]) {
    await repo.saveWorkflowRunSnapshot({
      ...scope,
      title: t,
      season: s,
      workflowRun: {
        id: `seed_${t.id}_s${s.seasonNumber}`,
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: s.id,
        startedAt: NOW,
        finishedAt: NOW,
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: s.id,
        seasonNumber: s.seasonNumber,
        totalEpisodes: s.totalEpisodes,
        latestAiredEpisode: s.latestAiredEpisode,
      }).map((episode) => ({
        ...episode,
        obtained: obtainedCodes.includes(episode.episodeCode),
        availableInEmby: embyCodes.includes(episode.episodeCode),
      })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
  }

  it("does not pin a title to 有缺集 when the only gap is already in Emby", async () => {
    const covered = title(42, "EmbyCovered");
    await seedSeason(covered, season(covered, 1), ["S01E02"], ["S01E01"]);

    const entry = (await hub.getLibraryWall()).find((item) => item.tmdbId === 42)!;

    expect(entry.state).toBe("complete");
    // Still drive-only: Emby presence is not "已获取".
    expect(entry.obtainedEpisodes).toBe(1);
    expect(entry.totalAiredEpisodes).toBe(2);
  });

  it("still reports a real gap (not in Emby) as 有缺集", async () => {
    const gap = title(43, "RealGap");
    await seedSeason(gap, season(gap, 1), [], ["S01E01"]);

    expect((await hub.getLibraryWall()).find((item) => item.tmdbId === 43)?.state).toBe("partial");
  });

  it("counts only the subscription range of a 从第 N 集起 season", async () => {
    const scoped = title(44, "Scoped");
    const scopedSeason: TrackedSeason = {
      ...season(scoped, 1),
      totalEpisodes: 4,
      latestAiredEpisode: 4,
      startEpisode: 3,
    };
    await seedSeason(scoped, scopedSeason, [], ["S01E03", "S01E04"]);

    const entry = (await hub.getLibraryWall()).find((item) => item.tmdbId === 44)!;

    // E01/E02 are out of scope: 2/2 in-scope episodes, not 2/4 — and complete.
    expect(entry).toMatchObject({
      obtainedEpisodes: 2,
      totalAiredEpisodes: 2,
      totalEpisodes: 2,
      state: "complete",
      airing: false,
    });
  });
});

describe("getLibraryWall — 最近入库优先", () => {
  let repo: InMemoryWorkflowRepository;
  let hub: typeof import("./title-hub");

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return { ...actual, getWorkflowRepository: () => repo, getActiveWorkspaceScope: async () => scope };
    });
    hub = await import("./title-hub");
    vi.useFakeTimers();
  }, 30_000);

  afterEach(() => {
    vi.useRealTimers();
  });

  async function seed(t: MediaTitle, s: TrackedSeason, obtainedCodes: string[]) {
    await repo.saveWorkflowRunSnapshot({
      ...scope,
      title: t,
      season: s,
      workflowRun: {
        id: `seed_${t.id}_s${s.seasonNumber}`,
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: s.id,
        startedAt: NOW,
        finishedAt: NOW,
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: s.id,
        seasonNumber: s.seasonNumber,
        totalEpisodes: 2,
        latestAiredEpisode: 2,
      }).map((episode) => ({ ...episode, obtained: obtainedCodes.includes(episode.episodeCode) })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
  }

  const wallIds = async () => (await hub.getLibraryWall()).map((entry) => entry.tmdbId);

  it("newest obtained first, and a re-save that obtains nothing does not bump it", async () => {
    const alpha = title(101, "Alpha");
    const beta = title(102, "Beta");
    vi.setSystemTime(new Date("2026-09-20T08:00:00.000Z"));
    await seed(alpha, season(alpha, 1), ["S01E01"]);
    vi.setSystemTime(new Date("2026-09-28T08:00:00.000Z"));
    await seed(beta, season(beta, 1), ["S01E01"]);
    // Beta is newer despite Alpha winning the pinyin tie-break.
    expect(await wallIds()).toEqual([102, 101]);

    // A patrol-style re-save with the SAME obtained set must not promote Alpha.
    vi.setSystemTime(new Date("2026-09-30T08:00:00.000Z"));
    await seed(alpha, season(alpha, 1), ["S01E01"]);
    expect(await wallIds()).toEqual([102, 101]);

    // Alpha actually obtains a new episode → it becomes the newest.
    vi.setSystemTime(new Date("2026-10-02T08:00:00.000Z"));
    await seed(alpha, season(alpha, 1), ["S01E01", "S01E02"]);
    expect(await wallIds()).toEqual([101, 102]);
  });
});

describe("getDetailView — the card's type hint owns the TMDB namespace", () => {
  let repo: InMemoryWorkflowRepository;
  let hub: typeof import("./title-hub");
  let movieLookup: ((tmdbId: number) => Promise<{ title: MediaTitle; keyword: string } | null>) | null;

  const movieTitle = (tmdbId: number, name: string): MediaTitle => ({
    id: `tmdb_movie_${tmdbId}`,
    tmdbId,
    type: "movie",
    title: name,
    originalTitle: name,
    year: 1967,
    aliases: [],
    posterPath: `/m${tmdbId}.jpg`,
  });

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    movieLookup = null;
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return {
        ...actual,
        getWorkflowRepository: () => repo,
        getActiveWorkspaceScope: async () => scope,
        movieTargetFromTmdbId: (...args: [number]) =>
          movieLookup ? movieLookup(...args) : Promise.resolve(null),
      };
    });
    hub = await import("./title-hub");
  }, 30_000);

  it("a tv hint never resolves to the same-numbered movie (tv 137726 毛雪汪 ≠ movie 137726 出发)", async () => {
    movieLookup = async (tmdbId) => ({ title: movieTitle(tmdbId, "出发"), keyword: "出发" });

    // No tracked state and the (offline-test) tv lookup misses → 没有找到, never 出发.
    expect(await hub.getDetailView(137726, undefined, "tv")).toBeNull();
  });

  it("a movie hint never resolves to a same-numbered tracked tv show", async () => {
    const show = title(278, "Nightline");
    await saveRun(repo, show, season(show, 1), {
      id: "seed_278",
      kind: "type2_init",
      status: "succeeded",
      obtained: true,
    });

    expect(await hub.getDetailView(278, undefined, "movie")).toBeNull();
  });

  it("a tv hint ignores a tracked movie that collides on this id", async () => {
    const film = movieTitle(278, "肖申克的救赎");
    await saveRun(repo, film, season(film, 1), {
      id: "seed_movie_278",
      kind: "movie_init",
      status: "succeeded",
      obtained: true,
    });

    expect(await hub.getDetailView(278, undefined, "tv")).toBeNull();
  });

  it("still resolves the movie when the movie hint matches a real movie", async () => {
    movieLookup = async (tmdbId) => ({ title: movieTitle(tmdbId, "出发"), keyword: "出发" });

    const view = await hub.getDetailView(137726, undefined, "movie");

    expect(view).toMatchObject({ kind: "movie", tmdbId: 137726, title: "出发", state: "untracked" });
  });

  it("legacy links without a hint keep the old tv-then-movie fallback", async () => {
    movieLookup = async (tmdbId) => ({ title: movieTitle(tmdbId, "出发"), keyword: "出发" });

    expect(await hub.getDetailView(137726)).toMatchObject({ kind: "movie", title: "出发" });
  });
});

describe("getLibraryWall — wash progress reconciliation", () => {
  let repo: InMemoryWorkflowRepository;
  let hub: typeof import("./title-hub");

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return { ...actual, getWorkflowRepository: () => repo, getActiveWorkspaceScope: async () => scope };
    });
    hub = await import("./title-hub");
  }, 30_000);

  async function seedWashingSeason(t: MediaTitle, row: { total: number; latest: number }, wash: { total: number; latest: number; stage: "waiting" | "pending" }) {
    const s: TrackedSeason = {
      ...season(t, 1),
      status: "active",
      totalEpisodes: row.total,
      latestAiredEpisode: row.latest,
    };
    await repo.saveWorkflowRunSnapshot({
      ...scope,
      title: t,
      season: s,
      workflowRun: {
        id: `seed_${t.tmdbId}`,
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: s.id,
        startedAt: NOW,
        finishedAt: NOW,
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: s.id,
        seasonNumber: 1,
        totalEpisodes: row.total,
        latestAiredEpisode: row.latest,
      }).map((ep, index) => ({ ...ep, obtained: index === 0 })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.createSeasonWash({
      accountId: scope.accountId,
      drive: scope.connectedStorageId,
      titleKey: t.id,
      trackedSeasonId: s.id,
      seasonNumber: 1,
      totalEpisodes: wash.total,
      latestAiredEpisode: wash.latest,
      stage: wash.stage,
      now: NOW,
    });
  }

  it("a still-airing washing season shows the fresher wash numbers on the card", async () => {
    const t = title(88, "Washing Show");
    await seedWashingSeason(t, { total: 1, latest: 1 }, { total: 18, latest: 6, stage: "waiting" });

    const [entry] = await hub.getLibraryWall();

    expect(entry).toMatchObject({
      tmdbId: 88,
      totalAiredEpisodes: 6,
      totalEpisodes: 18,
      washing: true,
      washStage: "waiting",
      washLatestAired: 6,
      washTotalEpisodes: 18,
      airing: true,
    });
  });

  it("a fully aired washing season with gaps is 有缺集, not 追更中", async () => {
    const t = title(89, "Finished Washing");
    await seedWashingSeason(t, { total: 2, latest: 2 }, { total: 18, latest: 18, stage: "pending" });

    const [entry] = await hub.getLibraryWall();

    expect(entry).toMatchObject({
      tmdbId: 89,
      totalAiredEpisodes: 18,
      totalEpisodes: 18,
      washing: true,
      washStage: "pending",
      state: "partial",
      airing: false,
    });
  });
});
