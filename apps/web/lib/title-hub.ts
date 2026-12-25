import {
  createTmdbMetadataProvider,
  episodeNumberFromCode,
  getStorageBrand,
  getTrackedSeasonStatusView,
  isMovieUnreleased,
  isRegisteredStorageProvider,
  isUserVisibleWorkflowKind,
  libraryCategoryOf,
  prepareSeriesTarget,
  userMessageDrive,
  queueSeriesInitialization,
  queueTrackingInitialization,
  seasonAiredInScope,
  seasonEpisodesInScope,
  seasonStartEpisode,
  type EpisodeStatusCell,
  type LibraryCategory,
  type MediaTitle,
  type PreparedSeriesTarget,
} from "@media-track/workflow";
import { findDemoCandidateByTmdbId } from "./demo-candidates";
import {
  aggregateAiring,
  aggregateStateFromSeasons,
  libraryWallAiring,
  libraryWallState,
  reconcileWashProgress,
  seasonStillAiring,
  type LibraryWallStateValue,
  type TitleAggregateState,
} from "./title-aggregate";
import { createTtlMemo } from "./series-target-memo";
import { InMemoryJsonCache, PostgresMediaSearchCache, type DurableJsonCache } from "./tmdb-cache";
import {
  ensureDemoSeeded,
  frozenDriveMessage,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getTmdbAccesses,
  getWorkflowRepository,
  movieTargetFromTmdbId,
  postgresConnectionString,
  queueCandidateTracking,
  resolveQueueStorage,
  type CandidateTrackingRequestResult,
} from "./workflow-runtime";

export interface EpisodeDriveBadge {
  storageId: string;
  label: string;
  sizeBytes: number | null;
  quality: string | null;
}

export interface TitleHubSeason {
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
  /** First episode this subscription covers (1 when unset). Earlier episodes
   *  are out of scope and render 未订阅. */
  startEpisode: number;
  tracked: boolean;
  /** TrackedSeason status when tracked. */
  status: "active" | "completed" | null;
  obtainedCount: number;
  missingAiredCount: number;
  /** Aired episodes present in Emby only (not drive-obtained). */
  inEmbyCount: number;
  trackedSeasonId: string | null;
  episodes: Array<EpisodeStatusCell & { driveBadges?: EpisodeDriveBadge[] }>;
  /** Active season wash (ADR 0004), when this season is being washed. */
  wash: {
    stage: "waiting" | "pending";
    washedCount: number;
    totalEpisodes: number;
    latestAiredEpisode: number;
  } | null;
}

export type { TitleAggregateState };

export interface TitleHubView {
  kind: "tv";
  tmdbId: number;
  /** Persisted media title id (`tmdb_tv_<id>`) — the manual-shelf override key. */
  titleId: string;
  libraryCategory: LibraryCategory;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  aggregate: TitleAggregateState;
  /** Orthogonal to `aggregate`: any tracked season still airing. A partial title
   *  that is also airing shows BOTH 部分入库 and 追更中. */
  airing: boolean;
  seasons: TitleHubSeason[];
  untrackedSeasonNumbers: number[];
  /** A queued/running acquisition for this title — disables all acquire buttons. */
  acquiring: boolean;
}

/** A movie has no seasons — its detail page is a single status, not a season grid. */
export interface MovieHubView {
  kind: "movie";
  tmdbId: number;
  /** Persisted media title id (`tmdb_movie_<id>`) — the manual-shelf override key. */
  titleId: string;
  libraryCategory: LibraryCategory;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  /** acquired=已入库, in_emby=Emby 已有, reserved=未上映已预定, acquiring=获取中,
   *  missing=已上映未获取, untracked=未追踪. */
  state: "acquired" | "in_emby" | "reserved" | "acquiring" | "missing" | "untracked";
  acquiring: boolean;
  /** The film's file is in the library. Not the same as state "acquired": while a run
   *  of the film is queued or running (a user's replace request keeps the old file)
   *  the state reads 获取中. */
  obtained: boolean;
  /** Connected drives holding a copy of this movie (populated when obtained). */
  driveBadges?: EpisodeDriveBadge[];
}

export type DetailView = TitleHubView | MovieHubView;

const SERIES_TARGET_TTL_MS = 6 * 60 * 60 * 1000;
/** A miss (unknown id, or TMDB timed out) must not be retried on the refresh
 *  that follows the load which just learned it. Short on purpose: a real
 *  outage should not hide season metadata for the success TTL. */
const SERIES_TARGET_MISS_TTL_MS = 60_000;
// L2: durable Postgres cache, so the season list + artwork survive restarts and
// the page renders from the DB instead of re-hitting TMDB on every cold load.
let durableTargetCache: DurableJsonCache | null = null;
function getDurableTargetCache(): DurableJsonCache {
  if (durableTargetCache) {
    return durableTargetCache;
  }
  // Desktop (SQLite) build has no Postgres — calling postgresConnectionString()
  // would throw, so the durable L2 degrades to an in-memory JSON cache (a lost
  // cache on restart is fine; L1 already resets per process).
  durableTargetCache = process.env.MEDIA_TRACK_SQLITE_PATH?.trim()
    ? new InMemoryJsonCache()
    : new PostgresMediaSearchCache({ connectionString: postgresConnectionString() });
  return durableTargetCache;
}

/** Live TMDB read, then a best-effort durable write. A write failure is logged
 *  and the prepared target is still returned, so the in-process memo can keep it. */
export async function loadSeriesTargetWithCache(
  tmdbId: number,
  durable: DurableJsonCache,
  fetchTarget: (tmdbId: number) => Promise<PreparedSeriesTarget | null>,
): Promise<PreparedSeriesTarget | null> {
  const fromDb = await durable.getJson<PreparedSeriesTarget>(`series-target:${tmdbId}`);
  if (fromDb) return fromDb;
  let value: PreparedSeriesTarget | null;
  try {
    value = await fetchTarget(tmdbId);
  } catch {
    return null;
  }
  try {
    await durable.setJson(`series-target:${tmdbId}`, value, SERIES_TARGET_TTL_MS);
  } catch (error) {
    console.error(
      `[media-track] series-target cache write failed for ${tmdbId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return value;
}

async function loadSeriesTarget(tmdbId: number): Promise<PreparedSeriesTarget | null> {
  return loadSeriesTargetWithCache(tmdbId, getDurableTargetCache(), async (id) =>
    prepareSeriesTarget({
      tmdbId: id,
      qualityPreference: "4K",
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(await getCurrentAccountId()))),
    }),
  );
}

const seriesTargetMemo = createTtlMemo<PreparedSeriesTarget>({
  successTtlMs: SERIES_TARGET_TTL_MS,
  failureTtlMs: SERIES_TARGET_MISS_TTL_MS,
  load: loadSeriesTarget,
});

/**
 * Season metadata + artwork for a title, independent of tracking state.
 * Live TMDB when configured (cached 6h per title). A miss is remembered for a
 * minute so refresh does not wait on it again. A refetch that fails keeps the
 * last successful payload instead of blanking the season list. A durable-cache
 * write failure does not discard a live result. Demo candidates otherwise;
 * null when the title was never known.
 */
async function seriesTargetFor(tmdbId: number): Promise<PreparedSeriesTarget | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    return seriesTargetMemo(tmdbId);
  }

  const candidate = findDemoCandidateByTmdbId(tmdbId);
  if (!candidate || candidate.mediaType !== "tv") {
    return null;
  }
  const title: MediaTitle = {
    id: `tmdb_tv_${candidate.tmdbId}`,
    tmdbId: candidate.tmdbId,
    type: "tv",
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    aliases:
      candidate.originalTitle && candidate.originalTitle !== candidate.title
        ? [candidate.originalTitle]
        : [],
    posterPath: candidate.posterPath,
    backdropPath: candidate.backdropPath,
    overview: candidate.overview,
  };
  return {
    title,
    seasons: candidate.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.episodeCount,
      latestAiredEpisode: season.latestAiredEpisode,
    })),
    keyword: candidate.title.trim(),
  };
}

function driveBadgeLabel(provider: string | undefined, fallbackLabel?: string | null): string {
  if (fallbackLabel && fallbackLabel.trim().length > 0) {
    return fallbackLabel.trim();
  }
  if (provider && isRegisteredStorageProvider(provider)) {
    return getStorageBrand(provider).label.replace(/\s*网盘$/, "");
  }
  return provider ?? "网盘";
}

export async function getTitleHubView(tmdbId: number, storageId?: string): Promise<TitleHubView | null> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const trackedStates = (await repository.listTrackedSeasonStates(scope)).filter(
    // tv AND anime are season-shaped detail pages; only movies are excluded.
    (state) => state.title.tmdbId === tmdbId && state.title.type !== "movie",
  );
  const target = await seriesTargetFor(tmdbId);
  if (trackedStates.length === 0 && target === null) {
    return null;
  }

  const storages = await repository.listConnectedStorages(scope.accountId);
  const storageMetaById = new Map(
    storages.map((s) => [s.id, { provider: s.provider, label: s.label }]),
  );

  const dbTitle = trackedStates[0]?.title;
  const meta = {
    title: dbTitle?.title ?? target?.title.title ?? `TMDB ${tmdbId}`,
    originalTitle: dbTitle?.originalTitle ?? target?.title.originalTitle ?? "",
    year: dbTitle?.year ?? target?.title.year ?? 0,
    overview: dbTitle?.overview ?? target?.title.overview ?? "",
    posterPath: dbTitle?.posterPath ?? target?.title.posterPath ?? null,
    backdropPath: dbTitle?.backdropPath ?? target?.title.backdropPath ?? null,
  };

  // Deduplicate tracked states by seasonNumber: when multiple drives track the same
  // season, getTrackedSeasonStatusView with scope.connectedStorageId === null merges
  // their obtained episodes across drives via obtainedEpisodesForSeason.
  const trackedBySeason = new Map<number, (typeof trackedStates)[number]>();
  const statesBySeason = new Map<number, typeof trackedStates>();
  for (const state of trackedStates) {
    const list = statesBySeason.get(state.season.seasonNumber) ?? [];
    list.push(state);
    statesBySeason.set(state.season.seasonNumber, list);
    const prev = trackedBySeason.get(state.season.seasonNumber);
    if (!prev || state.season.latestAiredEpisode > prev.season.latestAiredEpisode) {
      trackedBySeason.set(state.season.seasonNumber, state);
    }
  }
  const seasonNumbers = [
    ...new Set([
      ...(target?.seasons.map((season) => season.seasonNumber) ?? []),
      ...trackedStates.map((state) => state.season.seasonNumber),
    ]),
  ].sort((a, b) => a - b);

  const titleKey = dbTitle?.id ?? target?.title.id ?? `tmdb_tv_${tmdbId}`;
  const driveFilter = scope.connectedStorageId === null ? null : userMessageDrive(scope.connectedStorageId);
  const washBySeasonId = new Map(
    (await repository.listSeasonWashes())
      .filter(
        (wash) =>
          wash.accountId === scope.accountId &&
          wash.titleKey === titleKey &&
          (driveFilter === null || wash.drive === driveFilter),
      )
      .map((wash) => [wash.trackedSeasonId, wash] as const),
  );

  const seasons: TitleHubSeason[] = [];
  for (const seasonNumber of seasonNumbers) {
    const tracked = trackedBySeason.get(seasonNumber);
    const targetSeason = target?.seasons.find((season) => season.seasonNumber === seasonNumber);
    if (tracked) {
      const seasonGroup = statesBySeason.get(seasonNumber) ?? [tracked];
      const wash = seasonGroup.map((state) => washBySeasonId.get(state.season.id)).find((w) => w !== undefined);
      const view = await getTrackedSeasonStatusView({
        repository,
        trackedSeasonId: tracked.season.id,
        scope,
      });
      const episodesWithBadges = (view?.episodes ?? []).map((ep) => {
        const driveBadges: EpisodeDriveBadge[] = (ep.drives ?? []).map((d) => {
          const metaInfo = storageMetaById.get(d.storageId);
          return {
            storageId: d.storageId,
            label: driveBadgeLabel(metaInfo?.provider, metaInfo?.label),
            sizeBytes: d.sizeBytes,
            quality: d.quality,
          };
        });
        return driveBadges.length > 0 ? { ...ep, driveBadges } : ep;
      });
      const { totalEpisodes, latestAiredEpisode } = reconcileWashProgress(tracked.season, wash);
      const startEpisode = seasonStartEpisode(tracked.season);
      const airedCount = seasonAiredInScope({ ...tracked.season, totalEpisodes, latestAiredEpisode });
      // view.obtainedCount is already restricted to the subscription range.
      const obtainedCount = view?.obtainedCount ?? 0;
      // Coverage = drive-obtained ∪ Emby (mirrors seasonFullyCovered / bridge
      // graduation): an Emby-only episode must not leave a finished season active.
      const coveredCount = obtainedCount + (view?.inEmbyCount ?? 0);
      const allAiredCovered = totalEpisodes > 0 && latestAiredEpisode >= totalEpisodes && coveredCount >= airedCount;
      const allCompleted = seasonGroup.every((s) => s.season.status === "completed");
      seasons.push({
        seasonNumber,
        totalEpisodes,
        latestAiredEpisode,
        startEpisode,
        tracked: true,
        status: allCompleted || allAiredCovered ? "completed" : "active",
        obtainedCount,
        missingAiredCount: view?.missingAiredCount ?? 0,
        inEmbyCount: view?.inEmbyCount ?? 0,
        trackedSeasonId: tracked.season.id,
        episodes: episodesWithBadges,
        wash: wash
          ? {
              stage: wash.stage,
              washedCount: wash.washedEpisodes.length,
              totalEpisodes,
              latestAiredEpisode,
            }
          : null,
      });
    } else if (targetSeason) {
      seasons.push({
        seasonNumber,
        totalEpisodes: targetSeason.totalEpisodes,
        latestAiredEpisode: targetSeason.latestAiredEpisode,
        startEpisode: 1,
        tracked: false,
        status: null,
        obtainedCount: 0,
        missingAiredCount: 0,
        inEmbyCount: 0,
        trackedSeasonId: null,
        episodes: [],
        wash: null,
      });
    }
  }

  const untrackedSeasonNumbers = seasons
    .filter((season) => !season.tracked)
    .map((season) => season.seasonNumber);
  const aggregate = aggregateStateFromSeasons(seasons);
  const airing = aggregateAiring(seasons);

  const acquiring = (await repository.listActiveWorkflowRuns(scope)).some(
    (snapshot) => snapshot.title.tmdbId === tmdbId && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );

  return {
    kind: "tv",
    tmdbId,
    titleId: dbTitle?.id ?? target?.title.id ?? `tmdb_tv_${tmdbId}`,
    libraryCategory: libraryCategoryOf(dbTitle ?? target?.title ?? { type: "tv" }),
    ...meta,
    aggregate,
    airing,
    seasons,
    untrackedSeasonNumbers,
    acquiring,
  };
}

/**
 * The detail entry the title page calls: a movie returns a single-status
 * MovieHubView (fixing the "没有找到这部剧" dead end for films), everything else
 * the season-shaped TitleHubView. Tracked movies resolve from the DB with no
 * TMDB round-trip; an untracked title falls through to the TV hub, then to a
 * TMDB movie lookup.
 *
 * `typeHint` is AUTHORITATIVE, not a tie-breaker: it comes from the card the
 * user clicked. TMDB's movie and tv ids are separate namespaces that collide
 * (tv 137726 = 毛雪汪, movie 137726 = 出发), so once the card says "tv" a missing
 * tv record must never resolve to the movie with the same number — and vice
 * versa. Cross-namespace fallback is only for legacy links with no hint.
 */
export async function getDetailView(
  tmdbId: number,
  storageId?: string,
  typeHint?: "movie" | "tv" | "anime",
): Promise<DetailView | null> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();

  const trackedForTitle = (await repository.listTrackedSeasonStates(scope)).filter(
    (state) =>
      state.title.tmdbId === tmdbId &&
      // A tracked state from the OTHER namespace sharing this numeric id is an
      // unrelated work, never this title.
      (typeHint === undefined ||
        (typeHint === "movie") === (state.title.type === "movie")),
  );
  const movieStates = trackedForTitle.filter((state) => state.title.type === "movie");
  if (movieStates.length > 0) {
    const movieState = movieStates[0]!;
    const acquiring = (await repository.listActiveWorkflowRuns(scope)).some(
      (snapshot) => snapshot.title.tmdbId === tmdbId && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
    );
    let obtained = movieStates.some((s) => s.episodes.some((episode) => episode.obtained));
    const driveBadges: EpisodeDriveBadge[] = [];
    if (repository.obtainedEpisodesForSeason) {
      const storages = await repository.listConnectedStorages(scope.accountId);
      const storageMetaById = new Map(
        storages.map((s) => [s.id, { provider: s.provider, label: s.label }]),
      );
      const union = await repository.obtainedEpisodesForSeason(movieState.season.id, scope.accountId);
      if (scope.connectedStorageId === null && union.some((c) => c.obtained)) {
        obtained = true;
      }
      for (const row of union) {
        if (!row.obtained) continue;
        for (const d of row.drives) {
          if (scope.connectedStorageId !== null && d.storageId !== scope.connectedStorageId) continue;
          if (driveBadges.some((b) => b.storageId === d.storageId)) continue;
          const metaInfo = storageMetaById.get(d.storageId);
          driveBadges.push({
            storageId: d.storageId,
            label: driveBadgeLabel(metaInfo?.provider, metaInfo?.label),
            sizeBytes: d.sizeBytes,
            quality: d.quality,
          });
        }
      }
    }
    const reserved = isMovieUnreleased(movieState.title.releaseDate, now);
    const inEmby = !obtained && movieStates.some((s) => s.episodes.some((episode) => episode.availableInEmby));
    const state = acquiring
      ? "acquiring"
      : reserved
        ? "reserved"
        : obtained
          ? "acquired"
          : inEmby
            ? "in_emby"
            : "missing";
    return movieHubViewFromTitle(movieState.title, state, acquiring, obtained, driveBadges);
  }

  // Untracked title: TMDB's movie/tv id namespaces collide (movie 278 ≠ tv 278).
  // The card carries `typeHint`; when it says movie, resolve the MOVIE namespace
  // — the season-shaped hub's TMDB tv lookup would spuriously match an unrelated
  // show with the same numeric id.
  const untrackedMovie = async (): Promise<DetailView | null> => {
    const movieTarget = await movieTargetFromTmdbId(tmdbId);
    if (!movieTarget) {
      return null;
    }
    // Untracked stays untracked even if unreleased — `reserved` means tracked + waiting.
    return movieHubViewFromTitle(movieTarget.title, "untracked", false, false);
  };

  if (typeHint === "movie") {
    // No tv fallback: a film id with no film record must read 没有找到, not open
    // an unrelated series that happens to carry the same number.
    return untrackedMovie();
  }

  // Season-shaped (tv/anime) hub — same drive scope. Covers tracked tv + TMDB tv target.
  const tv = await getTitleHubView(tmdbId, storageId);
  if (tv) {
    return tv;
  }
  if (typeHint !== undefined) {
    // Same rule as the movie branch: honour the card's namespace, never fall
    // back to a same-numbered film when the tv lookup misses or fails.
    return null;
  }

  // Legacy link with no type hint: last resort, a movie known to TMDB.
  return untrackedMovie();
}

function movieHubViewFromTitle(
  title: MediaTitle,
  state: MovieHubView["state"],
  acquiring: boolean,
  obtained: boolean,
  driveBadges?: EpisodeDriveBadge[],
): MovieHubView {
  return {
    kind: "movie",
    tmdbId: title.tmdbId,
    titleId: title.id,
    libraryCategory: libraryCategoryOf(title),
    title: title.title,
    originalTitle: title.originalTitle,
    year: title.year,
    overview: title.overview ?? "",
    posterPath: title.posterPath ?? null,
    backdropPath: title.backdropPath ?? null,
    releaseDate: title.releaseDate ?? null,
    state,
    acquiring,
    obtained,
    ...(driveBadges && driveBadges.length > 0 ? { driveBadges } : {}),
  };
}

export async function queueSeasonTracking(
  tmdbId: number,
  seasonNumber: number,
  storageId?: string,
  startEpisode?: number,
): Promise<CandidateTrackingRequestResult> {
  const scope = await getActiveWorkspaceScope(storageId);
  return queueCandidateTracking(
    `tmdb_tv_${tmdbId}_s${seasonNumber}`,
    scope.connectedStorageId,
    startEpisode,
  );
}

/**
 * "获取剩余": series initialization scoped to the seasons that have no
 * tracking state yet. Already-tracked seasons stay owned by their own
 * lifecycle (Type 3 for active ones); the reconcile step makes any
 * resource overlap harmless.
 */
export async function queueRemainingSeasons(
  tmdbId: number,
  storageId?: string,
): Promise<CandidateTrackingRequestResult> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const target = await seriesTargetFor(tmdbId);
  if (!target) {
    return { status: "unsupported", message: "无法获取该剧的季信息。" };
  }
  const trackedSeasonNumbers = new Set(
    (await repository.listTrackedSeasonStates(scope))
      .filter((state) => state.title.tmdbId === tmdbId && state.title.type !== "movie")
      .map((state) => state.season.seasonNumber),
  );
  const remaining = target.seasons.filter(
    (season) => !trackedSeasonNumbers.has(season.seasonNumber),
  );
  if (remaining.length === 0) {
    return {
      status: "already_tracked",
      workflowRunId: null,
      trackedSeasonId: `tmdb_tv_${tmdbId}_s${target.seasons[0]?.seasonNumber ?? 1}`,
    };
  }
  const queueWorkspace = await resolveQueueStorage(scope.accountId, scope.connectedStorageId);
  if (queueWorkspace.unknown) {
    return { status: "unsupported", message: "网盘工作区不可用（未找到或暂时无法访问），请刷新后重试。" };
  }
  if (queueWorkspace.frozen) {
    return { status: "unsupported", message: frozenDriveMessage(queueWorkspace.provider, "获取") };
  }
  const request = await queueSeriesInitialization({
    title: target.title,
    seasons: remaining,
    keyword: target.keyword,
    repository,
    accountId: scope.accountId,
    connectedStorageId: queueWorkspace.id,
  });
  return {
    status: request.status === "queued" ? "queued" : request.status,
    workflowRunId: request.workflowRunId,
    trackedSeasonId: `tmdb_tv_${tmdbId}_s${remaining[0]?.seasonNumber ?? 1}`,
  };
}

export interface LibraryWallEntry {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  /** The shelf this title belongs to (电影/电视剧/综艺/动漫). A 综艺 title is a
   *  `tv` media type, so grouping by `type` alone would hide the 综艺 shelf. */
  libraryCategory: LibraryCategory;
  posterPath: string | null;
  seasonCount: number;
  obtainedEpisodes: number;
  totalAiredEpisodes: number;
  /** Full season episode count (sum across seasons) — the "9" in 已获取/已播/共 6/6/9. */
  totalEpisodes: number;
  /** Set for an unreleased (reserved) movie; drives the 预定 badge + air date. */
  releaseDate: string | null;
  state: LibraryWallStateValue;
  /** Orthogonal to `state`: still releasing. A `partial` + `airing` card shows
   *  both ⚠️有缺集 and 追更中. */
  airing: boolean;
  /** Any season of this title is being washed (洗版中, ADR 0004). */
  washing?: boolean;
  washStage?: "waiting" | "pending" | null;
  washLatestAired?: number;
  washTotalEpisodes?: number;
}

export interface LibraryTypeCounts {
  movie: number;
  tv: number;
  variety: number;
  anime: number;
}

/** Poster-wall view of every tracked title. */
export async function getLibraryWall(storageId?: string): Promise<LibraryWallEntry[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();
  const states = await repository.listTrackedSeasonStates(scope);
  const byTitle = new Map<number, typeof states>();
  const washDriveFilter = scope.connectedStorageId === null ? null : userMessageDrive(scope.connectedStorageId);
  const washBySeasonId = new Map(
    (await repository.listSeasonWashes())
      .filter((wash) => wash.accountId === scope.accountId && (washDriveFilter === null || wash.drive === washDriveFilter))
      .map((wash) => [wash.trackedSeasonId, wash] as const),
  );
  for (const state of states) {
    const list = byTitle.get(state.title.tmdbId) ?? [];
    list.push(state);
    byTitle.set(state.title.tmdbId, list);
  }

  const entries: LibraryWallEntry[] = [];
  /** Title → newest "entered the library" timestamp (ISO). Legacy rows without
   *  timestamps stay empty and sort after timestamped ones. */
  const recencyByTitle = new Map<number, string>();
  for (const [tmdbId, titleStates] of byTitle) {
    const title = titleStates[0]!.title;
    let posterPath = title.posterPath ?? null;
    if (posterPath === null) {
      // Titles tracked before artwork persistence landed: enrich lazily
      // (cached 6h); future runs persist the poster with the title itself.
      // Movies and series resolve through different TMDB endpoints — routing a
      // movie id through the series resolver 404s, leaving the card blank.
      posterPath =
        title.type === "movie"
          ? (await movieTargetFromTmdbId(tmdbId))?.title.posterPath ?? null
          : (await seriesTargetFor(tmdbId))?.title.posterPath ?? null;
    }
    let obtained = 0;
    /** Drive-obtained + Emby-only. Completeness/有缺集 uses this, exactly like the
     *  detail page's season badge (`obtainedCount + inEmbyCount`): an episode the
     *  acquisition deliberately skipped because Emby already has it must not keep
     *  the card pinned to 有缺集 forever. `obtained` stays drive-only for display. */
    let covered = 0;
    let aired = 0;
    let total = 0;
    let anyAiring = false;
    // Group by seasonNumber so a season split across multiple drives is counted once,
    // with its obtained episodes unioned across drives.
    const bySeasonNum = new Map<number, typeof titleStates>();
    for (const state of titleStates) {
      const list = bySeasonNum.get(state.season.seasonNumber) ?? [];
      list.push(state);
      bySeasonNum.set(state.season.seasonNumber, list);
    }
    for (const seasonStates of bySeasonNum.values()) {
      const primary = seasonStates.reduce((best, cur) =>
        cur.season.latestAiredEpisode > best.season.latestAiredEpisode ? cur : best,
      );
      // A washing season's row can still lag behind its wash record (ADR 0004):
      // read the pair through the shared helper so the card numbers can never
      // disagree with the wash badge on the same card.
      const wash = seasonStates
        .map((s) => washBySeasonId.get(s.season.id))
        .find((w) => w !== undefined);
      const reconciled = reconcileWashProgress(primary.season, wash);
      const season = { ...primary.season, ...reconciled };
      // Count only the subscription range: a 从第 N 集起 season's earlier
      // episodes are not progress and must not read as 有缺集.
      const startEpisode = seasonStartEpisode(season);
      const seasonAired = seasonAiredInScope(season);
      const seasonTotal = seasonEpisodesInScope(season);
      aired += seasonAired;
      total += seasonTotal;
      const obtainedCodes = new Set<string>();
      const embyOnlyCodes = new Set<string>();
      for (const s of seasonStates) {
        for (const ep of s.episodes) {
          if (episodeNumberFromCode(ep.episodeCode) < startEpisode) continue;
          if (ep.obtained) obtainedCodes.add(ep.episodeCode);
          else if (ep.availableInEmby) embyOnlyCodes.add(ep.episodeCode);
        }
      }
      const seasonObtained = obtainedCodes.size;
      const seasonCovered = new Set([...obtainedCodes, ...embyOnlyCodes]).size;
      obtained += seasonObtained;
      covered += seasonCovered;
      // 追更中 means there are still unaired episodes — a fully aired season
      // with gaps (e.g. one being washed) is 有缺集 but not 追更中.
      if (seasonStillAiring(reconciled)) {
        anyAiring = true;
      }
    }
    // 最近入库优先: the newest obtained-episode stamp across this title's seasons.
    // `trackedAt` is the fallback for a subscription that has not landed anything yet.
    recencyByTitle.set(
      tmdbId,
      titleStates.reduce((latest, state) => {
        const at = state.season.lastObtainedAt ?? state.season.trackedAt ?? "";
        return at > latest ? at : latest;
      }, ""),
    );
    let washStage: "waiting" | "pending" | null = null;
    let washLatestAired = 0;
    let washTotalEpisodes = 0;
    for (const seasonStates of bySeasonNum.values()) {
      for (const s of seasonStates) {
        const wash = washBySeasonId.get(s.season.id);
        if (!wash) continue;
        washStage = washStage === "pending" || wash.stage === "pending" ? "pending" : "waiting";
        const reconciled = reconcileWashProgress(s.season, wash);
        washLatestAired = Math.max(washLatestAired, reconciled.latestAiredEpisode);
        washTotalEpisodes = Math.max(washTotalEpisodes, reconciled.totalEpisodes);
      }
    }
    // An unreleased movie is 预定 (reserved), not 有缺集 — its anchor reads aired=1
    // but it simply hasn't come out yet.
    const unreleased = title.type === "movie" && isMovieUnreleased(title.releaseDate, now);
    entries.push({
      tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      libraryCategory: libraryCategoryOf(title),
      posterPath,
      seasonCount: bySeasonNum.size,
      obtainedEpisodes: obtained,
      totalAiredEpisodes: aired,
      totalEpisodes: total,
      releaseDate: title.releaseDate ?? null,
      state: libraryWallState({ obtained: covered, aired, anyAiring, unreleased }),
      airing: libraryWallAiring({ anyAiring, unreleased }),
      washing: washStage !== null,
      washStage,
      ...(washStage === null ? {} : { washLatestAired, washTotalEpisodes }),
    });
  }
  return entries.sort((a, b) => {
    const byRecency = (recencyByTitle.get(b.tmdbId) ?? "").localeCompare(
      recencyByTitle.get(a.tmdbId) ?? "",
    );
    // Newest first; same moment (or both legacy) falls back to title pinyin.
    return byRecency !== 0 ? byRecency : a.title.localeCompare(b.title, "zh-Hans-CN");
  });
}

export interface InProgressTitle {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  /** Shelf, so a 综艺 acquisition surfaces under 综艺 rather than 电视剧. */
  libraryCategory: LibraryCategory;
  posterPath: string | null;
}

/**
 * Titles with an acquisition run still queued/running — they surface in the
 * library as non-clickable "获取中" poster placeholders until the run finishes
 * and the title materializes as a real card. A replace_request run is not one:
 * its title is already in the library, and those runs queue last and pile up
 * after each sweep — the card must still open the page, where the user edits or
 * withdraws the message (design §1 G2).
 */
export async function getInProgressTitles(storageId?: string): Promise<InProgressTitle[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  const active = (await repository.listActiveWorkflowRuns(scope)).filter(
    (snapshot) =>
      snapshot.workflowRun.kind !== "replace_request" &&
      snapshot.workflowRun.kind !== "season_wash" &&
      isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );
  const byTmdb = new Map<number, InProgressTitle>();
  for (const snapshot of active) {
    const title = snapshot.title;
    if (byTmdb.has(title.tmdbId)) {
      continue;
    }
    let posterPath = title.posterPath ?? null;
    if (posterPath === null) {
      posterPath =
        title.type === "movie"
          ? (await movieTargetFromTmdbId(title.tmdbId))?.title.posterPath ?? null
          : (await seriesTargetFor(title.tmdbId))?.title.posterPath ?? null;
    }
    byTmdb.set(title.tmdbId, {
      tmdbId: title.tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      libraryCategory: libraryCategoryOf(title),
      posterPath,
    });
  }
  return [...byTmdb.values()];
}

/** Get count of each shelf in the library. */
export function getLibraryTypeCounts(entries: LibraryWallEntry[]): LibraryTypeCounts {
  const count = (category: LibraryCategory) =>
    entries.filter((entry) => entry.libraryCategory === category).length;
  return {
    movie: count("movies"),
    tv: count("tv"),
    variety: count("variety"),
    anime: count("anime"),
  };
}
