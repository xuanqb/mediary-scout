import { seasonAiredInScope } from "@media-track/workflow";

export type TitleAggregateState = "untracked" | "tracking" | "partial" | "complete";

/**
 * The minimal per-season facts needed to decide a title's aggregate state.
 * `TitleHubSeason` satisfies this structurally.
 */
export interface AggregateSeasonInput {
  tracked: boolean;
  status: "active" | "completed" | null;
  /** Obtained episodes INSIDE the subscription range (see startEpisode). */
  obtainedCount: number;
  /** Aired episodes present in Emby only — covered for the missing-badge, but
   *  still not drive-obtained. */
  inEmbyCount?: number;
  latestAiredEpisode: number;
  totalEpisodes: number;
  /** First episode the subscription covers (absent = 1). */
  startEpisode?: number;
}

/** Aired episodes that SHOULD be in storage for this season (subscription range). */
function airedEpisodes(season: AggregateSeasonInput): number {
  return seasonAiredInScope(season);
}

export type SeasonBadgeState = "untracked" | "missing" | "airing" | "complete";

/**
 * The single source of truth for "how complete is this one season".
 *
 * A season is fully in storage only when its obtained count reaches its aired
 * count — the SAME aired-vs-obtained test the library wall and search surface
 * use (`obtained < aired`). Do NOT decide completeness from materialized
 * episode states (e.g. missingAiredCount): a failed or never-materialized
 * acquisition leaves a "completed" season with 0 episode states, which reads
 * as "nothing missing" and falsely reports 已全部入库/已完结 for a 0/N show.
 * Both the title aggregate and the per-season row badge derive from this, so
 * the bug cannot recur on one surface while another is fixed.
 */
export function seasonBadgeState(season: AggregateSeasonInput): SeasonBadgeState {
  if (!season.tracked) {
    return "untracked";
  }
  if (season.obtainedCount + (season.inEmbyCount ?? 0) < airedEpisodes(season)) {
    return "missing";
  }
  return season.status === "active" ? "airing" : "complete";
}

/**
 * Reconcile a tracked season's stored progress with its wash record (ADR 0004).
 * While a season is being washed the wash pass keeps the season row fresh
 * (进度归属), but a row written before that fix — or one the pass has not
 * reached yet — can still lag behind the wash record's last TMDB sync. Every
 * display reads the pair through this helper so the card numbers can never
 * disagree with the wash badge on the same card.
 */
export function reconcileWashProgress(
  season: { totalEpisodes: number; latestAiredEpisode: number },
  wash: { totalEpisodes: number; latestAiredEpisode: number } | null | undefined,
): { totalEpisodes: number; latestAiredEpisode: number } {
  if (!wash) {
    return { totalEpisodes: season.totalEpisodes, latestAiredEpisode: season.latestAiredEpisode };
  }
  const totalEpisodes = Math.max(season.totalEpisodes, wash.totalEpisodes);
  const latestAiredEpisode = Math.min(
    totalEpisodes,
    Math.max(season.latestAiredEpisode, wash.latestAiredEpisode),
  );
  return { totalEpisodes, latestAiredEpisode };
}

/**
 * Does this season still have episodes yet to air? `aired < total`; an unknown
 * total (0) counts as still airing — unknown must not read as finished.
 */
export function seasonStillAiring(season: { latestAiredEpisode: number; totalEpisodes: number }): boolean {
  return season.totalEpisodes <= 0 || season.latestAiredEpisode < season.totalEpisodes;
}

export type LibraryWallStateValue = "reserved" | "tracking" | "complete" | "partial";

/**
 * The poster-wall card state for a whole title. `reserved` (未上映电影) is a
 * first-class state that takes precedence: a reserved movie's anchor season reads
 * aired=1/obtained=0, which would otherwise fall into `partial` (有缺集 ⚠️) and
 * misrepresent a film that simply hasn't released yet. The released-title logic
 * mirrors the per-season test (`obtained < aired` ⇒ behind).
 */
export function libraryWallState(input: {
  obtained: number;
  aired: number;
  anyAiring: boolean;
  unreleased: boolean;
}): LibraryWallStateValue {
  if (input.unreleased) {
    return "reserved";
  }
  if (input.obtained < input.aired) {
    return "partial";
  }
  return input.anyAiring ? "tracking" : "complete";
}

/**
 * Is the title still releasing new episodes? True when ANY tracked season still
 * has unaired episodes (see seasonStillAiring) — a fully aired season with gaps
 * (e.g. one being washed) is 缺集 but NOT 追更中. This is ORTHOGONAL to
 * completeness: a 缺集 (partial) title whose latest season is still airing is
 * both — so the card/detail draw the ⚠️ AND the 追更中 badge instead of letting
 * 缺集 swallow the still-updating signal (达顿牧场 vs 斗破苍穹). A finished title
 * (no unaired episodes) is not airing.
 */
export function aggregateAiring(seasons: AggregateSeasonInput[]): boolean {
  return seasons.some((season) => season.tracked && seasonStillAiring(season));
}

/**
 * The poster-wall counterpart of {@link aggregateAiring}, fed the already-reduced
 * `anyAiring`. A reserved (unreleased) movie is never "airing" — it simply hasn't
 * come out — so the dual badge can't appear on it.
 */
export function libraryWallAiring(input: { anyAiring: boolean; unreleased: boolean }): boolean {
  return input.anyAiring && !input.unreleased;
}

export function aggregateStateFromSeasons(seasons: AggregateSeasonInput[]): TitleAggregateState {
  const states = seasons.map(seasonBadgeState);
  if (states.every((state) => state === "untracked")) {
    return "untracked";
  }
  if (states.some((state) => state === "untracked" || state === "missing")) {
    return "partial";
  }
  return states.some((state) => state === "airing") ? "tracking" : "complete";
}
