import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  enqueuePendingSeasonWash,
  queueTrackingInitialization,
  registerSeasonWash,
  type MediaTitle,
  type TrackedSeason,
} from "../src/index.js";

const NOW = "2026-12-17T08:00:00.000Z";

const tvTitle: MediaTitle = {
  id: "tmdb_tv_275297",
  tmdbId: 275297,
  type: "tv",
  libraryCategory: "tv",
  title: "走马上任",
  originalTitle: "走马上任",
  year: 2026,
  aliases: [],
};

function seasonOf(totalEpisodes: number, latestAiredEpisode: number, seasonNumber = 2): TrackedSeason {
  return {
    id: `tmdb_tv_275297_s${seasonNumber}`,
    mediaTitleId: tvTitle.id,
    seasonNumber,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "",
    totalEpisodes,
    latestAiredEpisode,
    latestAiredSource: "metadata",
    providerMode: true,
    providerQuality: "high",
  };
}

async function register(
  repository: InMemoryWorkflowRepository,
  season: TrackedSeason,
  connectedStorageId = "cs_test",
) {
  return registerSeasonWash({
    tmdbId: tvTitle.tmdbId,
    seasonNumber: season.seasonNumber,
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId,
    repository,
    prepareTarget: async () => ({ title: tvTitle, season }),
  });
}

const scope = { accountId: DEFAULT_ACCOUNT_ID, connectedStorageId: "cs_test" };
const washKey = (trackedSeasonId: string) => ({
  accountId: DEFAULT_ACCOUNT_ID,
  drive: "cs_test",
  trackedSeasonId,
});

describe("registerSeasonWash — tracked season judges on live TMDB progress", () => {
  async function seedTracked(repository: InMemoryWorkflowRepository, season: TrackedSeason) {
    const result = await queueTrackingInitialization({
      title: tvTitle,
      season,
      keyword: tvTitle.title,
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
    });
    expect(result.status).toBe("queued");
  }

  function registerWithSync(
    repository: InMemoryWorkflowRepository,
    seasonNumber: number,
    syncProgress: () => Promise<{ totalEpisodes: number; latestAiredEpisode: number; lastAiredDate?: string | null } | null>,
  ) {
    return registerSeasonWash({
      tmdbId: tvTitle.tmdbId,
      seasonNumber,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      repository,
      now: () => NOW,
      syncProgress,
    });
  }

  it("a stale 1/1 row is refreshed to 6/18 and registered as waiting, with the season row written back", async () => {
    const repository = new InMemoryWorkflowRepository();
    const stale = seasonOf(1, 1);
    await seedTracked(repository, stale);
    const registration = await registerWithSync(repository, 2, async () => ({
      totalEpisodes: 18,
      latestAiredEpisode: 6,
      lastAiredDate: "2026-12-10",
    }));
    expect(registration).toEqual({ status: "queued", trackedSeasonId: stale.id, stage: "waiting" });
    const wash = await repository.getSeasonWash(washKey(stale.id));
    expect(wash?.stage).toBe("waiting");
    expect(wash?.totalEpisodes).toBe(18);
    expect(wash?.latestAiredEpisode).toBe(6);
    const state = await repository.getTrackedSeasonState(stale.id, scope);
    expect(state?.season.totalEpisodes).toBe(18);
    expect(state?.season.latestAiredEpisode).toBe(6);
    expect(state?.episodes).toHaveLength(18);
    expect(state?.episodes.find((episode) => episode.episodeCode === "S02E06")?.airStatus).toBe("aired");
    expect(state?.episodes.find((episode) => episode.episodeCode === "S02E07")?.airStatus).toBe("unaired");
  });

  it("applies the 1-day cooldown when registering a tracked season", async () => {
    const repository = new InMemoryWorkflowRepository();
    const stale = seasonOf(1, 1);
    await seedTracked(repository, stale);
    // Aired today → still waiting even though TMDB reports 1/1.
    const registration = await registerWithSync(repository, 2, async () => ({
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      lastAiredDate: "2026-12-17",
    }));
    expect(registration.stage).toBe("waiting");

    const repository2 = new InMemoryWorkflowRepository();
    const aired = seasonOf(12, 12);
    await seedTracked(repository2, aired);
    // Aired yesterday or earlier → pending.
    const airedRegistration = await registerWithSync(repository2, 2, async () => ({
      totalEpisodes: 12,
      latestAiredEpisode: 12,
      lastAiredDate: "2026-12-16",
    }));
    expect(airedRegistration.stage).toBe("pending");
  });

  it("a failed sync registers a tracked season as waiting, never pending from a stale row", async () => {
    const repository = new InMemoryWorkflowRepository();
    const stale = seasonOf(1, 1);
    await seedTracked(repository, stale);
    const registration = await registerWithSync(repository, 2, async () => {
      throw new Error("tmdb down");
    });
    expect(registration).toEqual({ status: "queued", trackedSeasonId: stale.id, stage: "waiting" });
    expect((await repository.getSeasonWash(washKey(stale.id)))?.stage).toBe("waiting");
    // The season row is left as stored.
    expect((await repository.getTrackedSeasonState(stale.id, scope))?.season.totalEpisodes).toBe(1);

    const repository2 = new InMemoryWorkflowRepository();
    await seedTracked(repository2, stale);
    const nullSync = await registerWithSync(repository2, 2, async () => null);
    expect(nullSync.stage).toBe("waiting");
  });
});

describe("enqueuePendingSeasonWash — immediate season_wash run (ADR 0005)", () => {
  it("queues a claimable season_wash run for a fully-aired season right after registration", async () => {
    const repository = new InMemoryWorkflowRepository();
    const aired = seasonOf(8, 8);
    const registration = await register(repository, aired);
    expect(registration).toEqual({ status: "queued", trackedSeasonId: aired.id, stage: "pending" });

    const queued = await enqueuePendingSeasonWash({
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      trackedSeasonId: aired.id,
      now: () => NOW,
      createWorkflowRunId: () => "run_wash_1",
    });
    expect(queued).toEqual({ status: "queued", workflowRunId: "run_wash_1" });

    const wash = await repository.getSeasonWash(washKey(aired.id));
    expect(wash?.stage).toBe("pending");
    expect(wash?.lastAttemptAt).toBe(NOW);

    // The queue worker can claim it immediately; the tracked season keeps providerMode.
    const claimed = await repository.claimNextQueuedWorkflowRun({ kind: "season_wash", now: NOW });
    expect(claimed?.workflowRun.id).toBe("run_wash_1");
    expect(claimed?.season.providerMode).toBe(true);
    expect(claimed?.season.providerQuality).toBe("high");
  });

  it("leaves a still-airing (waiting) wash untouched: only the reserved anchor exists", async () => {
    const repository = new InMemoryWorkflowRepository();
    const airing = seasonOf(8, 3);
    const registration = await register(repository, airing);
    expect(registration).toEqual({ status: "queued", trackedSeasonId: airing.id, stage: "waiting" });

    const queued = await enqueuePendingSeasonWash({
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      trackedSeasonId: airing.id,
    });
    expect(queued).toEqual({ status: "not_pending", workflowRunId: null });
    expect(await repository.listActiveWorkflowRuns(scope)).toEqual([]);
    expect((await repository.getSeasonWash(washKey(airing.id)))?.stage).toBe("waiting");
    expect((await repository.getSeasonWash(washKey(airing.id)))?.lastAttemptAt).toBeNull();
  });

  it("enqueues an already_washing pending season once and skips while the run is active", async () => {
    const repository = new InMemoryWorkflowRepository();
    const aired = seasonOf(8, 8);
    await register(repository, aired);

    const first = await enqueuePendingSeasonWash({
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      trackedSeasonId: aired.id,
      now: () => NOW,
      createWorkflowRunId: () => "run_wash_1",
    });
    expect(first).toEqual({ status: "queued", workflowRunId: "run_wash_1" });

    // A second create for the same season lands on already_washing + pending; the
    // active run makes the enqueue an idempotent no-op.
    const registration = await register(repository, aired);
    expect(registration).toEqual({ status: "already_washing", trackedSeasonId: aired.id, stage: "pending" });
    const second = await enqueuePendingSeasonWash({
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      trackedSeasonId: aired.id,
      now: () => NOW,
      createWorkflowRunId: () => "run_wash_2",
    });
    expect(second).toEqual({ status: "already_active", workflowRunId: "run_wash_1" });
    const active = await repository.listActiveWorkflowRuns(scope);
    expect(active.map((run) => run.workflowRun.id)).toEqual(["run_wash_1"]);
  });

  it("skips when the title already has an active run and registerSeasonWash reports already_running", async () => {
    const repository = new InMemoryWorkflowRepository();
    const aired = seasonOf(8, 8, 2);
    await register(repository, aired);

    // Another season of the same title already has a queued run.
    const other = await queueTrackingInitialization({
      title: tvTitle,
      season: seasonOf(8, 3, 3),
      keyword: tvTitle.title,
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
    });
    expect(other.status).toBe("queued");

    const enqueued = await enqueuePendingSeasonWash({
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      trackedSeasonId: aired.id,
      now: () => NOW,
      createWorkflowRunId: () => "run_wash_1",
    });
    expect(enqueued).toEqual({ status: "already_active", workflowRunId: other.workflowRunId });

    // A brand-new season of a busy title still fails the registration as before.
    const blocked = await register(repository, seasonOf(8, 8, 4));
    expect(blocked.status).toBe("already_running");
  });

  it("drops an orphan pending wash whose season is no longer tracked", async () => {
    const repository = new InMemoryWorkflowRepository();
    const orphanId = "tmdb_tv_275297_s9";
    await repository.createSeasonWash({
      accountId: DEFAULT_ACCOUNT_ID,
      drive: "cs_test",
      titleKey: tvTitle.id,
      trackedSeasonId: orphanId,
      seasonNumber: 9,
      totalEpisodes: 8,
      latestAiredEpisode: 8,
      stage: "pending",
      now: NOW,
    });
    const result = await enqueuePendingSeasonWash({
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
      trackedSeasonId: orphanId,
    });
    expect(result).toEqual({ status: "not_tracked", workflowRunId: null });
    expect(await repository.getSeasonWash(washKey(orphanId))).toBeNull();
  });
});
