import { describe, expect, it } from "vitest";
import { createEpisodeStates, type MediaTitle, type TrackedSeason } from "./domain.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { isSeasonFullyAired, seasonWashIsComplete, seasonWashTargetEpisodes } from "./season-wash.js";

const NOW = "2026-12-17T08:00:00.000Z";

function season(overrides: Partial<TrackedSeason> = {}): TrackedSeason {
  return {
    id: "tmdb_tv_42_s1",
    mediaTitleId: "tmdb_tv_42",
    seasonNumber: 1,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "dir",
    totalEpisodes: 4,
    latestAiredEpisode: 4,
    latestAiredSource: "metadata",
    ...overrides,
  };
}

describe("season wash helpers", () => {
  it("全季播完 follows TMDB total vs latest aired", () => {
    expect(isSeasonFullyAired({ totalEpisodes: 12, latestAiredEpisode: 12 })).toBe(true);
    expect(isSeasonFullyAired({ totalEpisodes: 12, latestAiredEpisode: 11 })).toBe(false);
    expect(isSeasonFullyAired({ totalEpisodes: 0, latestAiredEpisode: 0 })).toBe(false);
  });

  it("全季播完 waits out the cooldown after the last episode's air date", () => {
    const base = { totalEpisodes: 12, latestAiredEpisode: 12, today: "2026-12-17" };
    // Aired today: TMDB may still be filling the episode list (e.g. a premiere reporting 1/1).
    expect(isSeasonFullyAired({ ...base, lastAiredDate: "2026-12-17" })).toBe(false);
    // Aired yesterday or earlier: cooldown passed.
    expect(isSeasonFullyAired({ ...base, lastAiredDate: "2026-12-16" })).toBe(true);
    expect(isSeasonFullyAired({ ...base, lastAiredDate: "2026-12-10" })).toBe(true);
    // Not fully aired is false regardless of how old the last episode is.
    expect(
      isSeasonFullyAired({ totalEpisodes: 12, latestAiredEpisode: 11, lastAiredDate: "2026-12-01", today: "2026-12-17" }),
    ).toBe(false);
    // Unknown air date / missing today fall back to the plain aired-vs-total test.
    expect(isSeasonFullyAired({ ...base, lastAiredDate: null })).toBe(true);
    expect(isSeasonFullyAired({ ...base })).toBe(true);
    expect(isSeasonFullyAired({ totalEpisodes: 12, latestAiredEpisode: 12, lastAiredDate: "2026-12-17" })).toBe(true);
  });

  it("target episodes are capped at the latest aired episode", () => {
    const s = season({ totalEpisodes: 18, latestAiredEpisode: 6 });
    const episodes = createEpisodeStates({
      trackedSeasonId: s.id,
      seasonNumber: 1,
      totalEpisodes: 18,
      latestAiredEpisode: 6,
    });
    expect(seasonWashTargetEpisodes({ season: s, episodes, washedEpisodes: [] })).toEqual([
      "S01E01",
      "S01E02",
      "S01E03",
      "S01E04",
      "S01E05",
      "S01E06",
    ]);
    // Nothing aired yet → nothing to search.
    expect(
      seasonWashTargetEpisodes({
        season: { ...s, latestAiredEpisode: 0 },
        episodes,
        washedEpisodes: [],
      }),
    ).toEqual([]);
    // latestAired beyond total is clamped to total.
    expect(
      seasonWashTargetEpisodes({
        season: { ...s, totalEpisodes: 2, latestAiredEpisode: 6 },
        episodes,
        washedEpisodes: [],
      }),
    ).toEqual(["S01E01", "S01E02"]);
  });

  it("target episodes exclude already-washed, Emby-only episodes and out-of-scope start", () => {
    const s = season({ totalEpisodes: 4, startEpisode: 2 });
    const episodes = createEpisodeStates({
      trackedSeasonId: s.id,
      seasonNumber: 1,
      totalEpisodes: 4,
      latestAiredEpisode: 4,
    }).map((ep) => (ep.episodeCode === "S01E03" ? { ...ep, availableInEmby: true } : ep));
    expect(seasonWashTargetEpisodes({ season: s, episodes, washedEpisodes: ["S01E04"] })).toEqual(["S01E02"]);
    expect(
      seasonWashIsComplete({
        was: {
          accountId: "acct_default",
          drive: "cs_1",
          titleKey: "tmdb_tv_42",
          trackedSeasonId: s.id,
          seasonNumber: 1,
          stage: "pending",
          washedEpisodes: ["S01E02"],
          totalEpisodes: 4,
          latestAiredEpisode: 4,
          requestedAt: NOW,
          createdTracking: false,
          triggeredAt: NOW,
          lastAttemptAt: null,
        },
        targetEpisodes: ["S01E02"],
      }),
    ).toBe(true);
  });
});

describe("InMemory season wash store", () => {
  it("creates idempotently, updates progress and deletes by season/title", async () => {
    const repo = new InMemoryWorkflowRepository();
    const key = { accountId: "acct_default", drive: "cs_1", trackedSeasonId: "tmdb_tv_42_s1" };
    const first = await repo.createSeasonWash({
      ...key,
      titleKey: "tmdb_tv_42",
      seasonNumber: 1,
      totalEpisodes: 12,
      latestAiredEpisode: 5,
      stage: "waiting",
      now: NOW,
    });
    expect(first.stage).toBe("waiting");
    expect(first.createdTracking).toBe(false);
    // Idempotent: a second registration returns the stored row unchanged.
    await repo.createSeasonWash({
      ...key,
      titleKey: "tmdb_tv_42",
      seasonNumber: 1,
      totalEpisodes: 12,
      latestAiredEpisode: 12,
      stage: "pending",
      now: NOW,
    });
    expect((await repo.getSeasonWash(key))?.stage).toBe("waiting");

    const updated = await repo.updateSeasonWash({
      ...key,
      patch: { stage: "pending", triggeredAt: NOW, washedEpisodes: ["S01E01", "S01E01", "S01E02"] },
    });
    expect(updated?.stage).toBe("pending");
    expect(updated?.washedEpisodes).toEqual(["S01E01", "S01E02"]);

    const other = { ...key, trackedSeasonId: "tmdb_tv_42_s2" };
    await repo.createSeasonWash({
      ...other,
      titleKey: "tmdb_tv_42",
      seasonNumber: 2,
      totalEpisodes: 8,
      latestAiredEpisode: 8,
      stage: "pending",
      createdTracking: true,
      now: NOW,
    });
    expect((await repo.listSeasonWashes()).length).toBe(2);
    expect(await repo.deleteSeasonWashes({ accountId: "acct_default", drive: "cs_1", titleKey: "tmdb_tv_42", trackedSeasonIds: [key.trackedSeasonId] })).toBe(1);
    expect(await repo.getSeasonWash(key)).toBeNull();
    expect(await repo.getSeasonWash(other)).not.toBeNull();
    expect(await repo.deleteSeasonWash(other)).toBe(true);
    expect(await repo.listSeasonWashes()).toEqual([]);
  });

  it("untracking a season drops its wash record", async () => {
    const repo = new InMemoryWorkflowRepository();
    const title: MediaTitle = { id: "tmdb_tv_42", tmdbId: 42, type: "tv", title: "Show", originalTitle: "Show", year: 2026, aliases: [] };
    const s = season();
    const episodes = createEpisodeStates({ trackedSeasonId: s.id, seasonNumber: 1, totalEpisodes: 4, latestAiredEpisode: 4 });
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_1",
      title,
      season: s,
      workflowRun: { id: "seed_1", kind: "type2_init", status: "succeeded", trackedSeasonId: s.id, startedAt: NOW, finishedAt: NOW, auditEvents: [] },
      episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.createSeasonWash({
      accountId: "acct_default",
      drive: "cs_1",
      titleKey: title.id,
      trackedSeasonId: s.id,
      seasonNumber: 1,
      totalEpisodes: 4,
      latestAiredEpisode: 4,
      stage: "pending",
      now: NOW,
    });
    const result = await repo.untrackTitle(42, { accountId: "acct_default", connectedStorageId: "cs_1" }, "tv", 1);
    expect(result.status).toBe("untracked");
    expect(await repo.listSeasonWashes()).toEqual([]);
  });
});
