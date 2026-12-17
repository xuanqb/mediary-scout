import { episodeCode, type EpisodeState, type TrackedSeason } from "./domain.js";
import { seasonStartEpisode } from "./domain.js";

/**
 * 洗版 (Wash) — a season-level, one-off full take: register a season to be washed,
 * wait until the whole season has aired (全季播完), then replace every in-scope
 * episode with a new file (episodes with no file and not in Emby are acquired then).
 * Design: docs/adr/0004-season-wash.md.
 */

/** waiting = 等完结期间完全静止；pending = 已全季播完，待替换/重试中。 */
export type SeasonWashStage = "waiting" | "pending";

export interface SeasonWash {
  accountId: string;
  /** connected_storage_id; "" when the work has no bound drive (same as user messages). */
  drive: string;
  /** Media title id (e.g. tmdb_tv_283428). */
  titleKey: string;
  trackedSeasonId: string;
  seasonNumber: number;
  stage: SeasonWashStage;
  /** In-scope episodes already replaced by a wash run this request (progress). */
  washedEpisodes: string[];
  /** Last TMDB sync while waiting/pending — drives the progress display and trigger. */
  totalEpisodes: number;
  latestAiredEpisode: number;
  requestedAt: string;
  /** This season was tracked ONLY for this wash (registered on an untracked season):
   *  cancelling the wash with no obtained files untracks the season again. */
  createdTracking: boolean;
  /** First time 全季播完 was observed; null while waiting. */
  triggeredAt: string | null;
  lastAttemptAt: string | null;
}

export interface SeasonWashKey {
  accountId: string;
  drive: string;
  trackedSeasonId: string;
}

/** Persistence port, implemented by all repositories. */
export interface SeasonWashStore {
  /** Insert a wash for the season unless one already exists (idempotent). */
  createSeasonWash(input: {
    accountId: string;
    drive: string;
    titleKey: string;
    trackedSeasonId: string;
    seasonNumber: number;
    totalEpisodes: number;
    latestAiredEpisode: number;
    stage: SeasonWashStage;
    createdTracking?: boolean;
    now: string;
  }): Promise<SeasonWash>;
  /** Cross-account: the patrol scans every account's washes. */
  listSeasonWashes(): Promise<SeasonWash[]>;
  getSeasonWash(key: SeasonWashKey): Promise<SeasonWash | null>;
  updateSeasonWash(
    input: SeasonWashKey & {
      patch: Partial<Pick<SeasonWash, "stage" | "washedEpisodes" | "totalEpisodes" | "latestAiredEpisode" | "triggeredAt" | "lastAttemptAt">>;
    },
  ): Promise<SeasonWash | null>;
  deleteSeasonWash(key: SeasonWashKey): Promise<boolean>;
  /** Untrack cleanup: drops washes of the work, optionally limited to some seasons. */
  deleteSeasonWashes(input: {
    accountId: string;
    drive: string;
    titleKey: string;
    trackedSeasonIds?: string[];
  }): Promise<number>;
}

/** 全季播完 (Fully Aired): every episode of the season has aired, TMDB-wise. */
export function isSeasonFullyAired(input: { totalEpisodes: number; latestAiredEpisode: number }): boolean {
  return input.totalEpisodes > 0 && input.latestAiredEpisode >= input.totalEpisodes;
}

/**
 * Episodes a wash still has to handle: the subscription range start..total,
 * excluding episodes already replaced and episodes only present in Emby (ADR 0001:
 * an Emby episode is not searched again).
 */
export function seasonWashTargetEpisodes(input: {
  season: Pick<TrackedSeason, "seasonNumber" | "totalEpisodes" | "startEpisode">;
  episodes: readonly EpisodeState[];
  washedEpisodes: readonly string[];
}): string[] {
  const start = seasonStartEpisode(input.season);
  const washed = new Set(input.washedEpisodes);
  const inEmby = new Set(
    input.episodes.filter((episode) => episode.availableInEmby === true).map((episode) => episode.episodeCode),
  );
  const out: string[] = [];
  for (let number = start; number <= input.season.totalEpisodes; number += 1) {
    const code = episodeCode(input.season.seasonNumber, number);
    if (inEmby.has(code) || washed.has(code)) continue;
    out.push(code);
  }
  return out;
}

/** True when the season's wash has replaced every target episode. */
export function seasonWashIsComplete(input: {
  was: SeasonWash;
  targetEpisodes: readonly string[];
}): boolean {
  const washed = new Set(input.was.washedEpisodes);
  return input.targetEpisodes.every((code) => washed.has(code));
}

/** Row shape of season_washes in both SQL engines. */
export interface SeasonWashRow {
  account_id: string;
  drive: string;
  title_key: string;
  tracked_season_id: string;
  season_number: number | string;
  stage: string;
  washed_episodes: string | null;
  total_episodes: number | string;
  latest_aired_episode: number | string;
  requested_at: string;
  created_tracking?: boolean | number;
  triggered_at: string | null;
  last_attempt_at: string | null;
}

function parseWashedEpisodes(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function seasonWashFromRow(row: SeasonWashRow): SeasonWash {
  return {
    accountId: String(row.account_id),
    drive: String(row.drive ?? ""),
    titleKey: String(row.title_key),
    trackedSeasonId: String(row.tracked_season_id),
    seasonNumber: Number(row.season_number),
    stage: row.stage === "pending" ? "pending" : "waiting",
    washedEpisodes: parseWashedEpisodes(row.washed_episodes),
    totalEpisodes: Number(row.total_episodes),
    latestAiredEpisode: Number(row.latest_aired_episode),
    requestedAt: String(row.requested_at),
    createdTracking: row.created_tracking === true || row.created_tracking === 1,
    triggeredAt: row.triggered_at ?? null,
    lastAttemptAt: row.last_attempt_at ?? null,
  };
}
