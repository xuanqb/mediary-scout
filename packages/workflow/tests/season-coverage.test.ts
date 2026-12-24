import { describe, expect, it } from "vitest";
import { createEpisodeStates, seasonFullyCovered } from "../src/domain.js";

function build(input: {
  totalEpisodes: number;
  latestAiredEpisode: number;
  startEpisode?: number;
  obtained?: number[];
  inEmby?: number[];
}) {
  const season = {
    ...(input.startEpisode === undefined ? {} : { startEpisode: input.startEpisode }),
    totalEpisodes: input.totalEpisodes,
    latestAiredEpisode: input.latestAiredEpisode,
  };
  const obtained = new Set(input.obtained ?? []);
  const inEmby = new Set(input.inEmby ?? []);
  const episodes = createEpisodeStates({
    trackedSeasonId: "s1",
    seasonNumber: 1,
    totalEpisodes: input.totalEpisodes,
    latestAiredEpisode: input.latestAiredEpisode,
  }).map((episode) => {
    const number = Number(/E(\d+)$/.exec(episode.episodeCode)![1]);
    return {
      ...episode,
      obtained: obtained.has(number),
      ...(inEmby.has(number) ? { availableInEmby: true } : {}),
    };
  });
  return { season, episodes };
}

describe("seasonFullyCovered — completion is full airing + coverage (Obtained ∪ Emby)", () => {
  it("all aired and all obtained → true", () => {
    expect(seasonFullyCovered(build({ totalEpisodes: 3, latestAiredEpisode: 3, obtained: [1, 2, 3] }))).toBe(true);
  });

  it("Emby-only episodes count as coverage (诛仙 S4 shape: some Emby, some obtained) → true", () => {
    expect(
      seasonFullyCovered(
        build({ totalEpisodes: 3, latestAiredEpisode: 3, obtained: [3], inEmby: [1, 2] }),
      ),
    ).toBe(true);
  });

  it("still airing (aired < total) → false even if everything so far is covered", () => {
    expect(
      seasonFullyCovered(build({ totalEpisodes: 3, latestAiredEpisode: 2, obtained: [1, 2] })),
    ).toBe(false);
  });

  it("an aired episode neither obtained nor in Emby → false", () => {
    expect(
      seasonFullyCovered(build({ totalEpisodes: 3, latestAiredEpisode: 3, obtained: [1], inEmby: [2] })),
    ).toBe(false);
  });

  it("startEpisode subscription: pre-start episodes are out of scope", () => {
    expect(
      seasonFullyCovered(
        build({ totalEpisodes: 5, latestAiredEpisode: 5, startEpisode: 3, obtained: [3], inEmby: [4, 5] }),
      ),
    ).toBe(true);
    // Emby-only pre-start episodes must not be counted toward in-scope coverage.
    expect(
      seasonFullyCovered(
        build({
          totalEpisodes: 5,
          latestAiredEpisode: 5,
          startEpisode: 3,
          obtained: [3],
          inEmby: [1, 2, 4],
        }),
      ),
    ).toBe(false);
  });
});
