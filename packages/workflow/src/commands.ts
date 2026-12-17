import {
  createEpisodeStates,
  episodeNumberFromCode,
  movieAnchorSeason,
  seasonStartEpisode,
  type AcquisitionSeasonScope,
  type EpisodeState,
  type MediaTitle,
  type NotificationEvent,
  type TrackedSeason,
  type WorkflowStatus,
} from "./domain.js";
import {
  ensureMediaLibraryDirectory,
  legacyMediaLibraryFolderName,
} from "./media-library-folder.js";
import type { StorageExecutor } from "./ports.js";
import type { WorkflowRepository } from "./repository.js";
import { isSeasonFullyAired } from "./season-wash.js";
import { userMessageDrive } from "./user-requests.js";

export type TrackingInitializationRequestStatus = "already_running" | "already_tracked" | "queued" | "completed";

export interface EpisodeProgressSummary {
  totalEpisodes: number;
  latestAiredEpisode: number;
  obtainedEpisodes: string[];
  providerAheadEpisodes: string[];
  missingAiredEpisodes: string[];
}

export interface TrackingInitializationRequestResult {
  status: TrackingInitializationRequestStatus;
  titleId: string;
  trackedSeasonId: string;
  workflowRunId: string | null;
  workflowStatus: WorkflowStatus | null;
  notification: NotificationEvent | null;
  progress: EpisodeProgressSummary;
}

export async function queueTrackingInitialization(input: {
  title: MediaTitle;
  season: TrackedSeason;
  keyword: string;
  repository: WorkflowRepository;
  /** Owning account (§7). Omitted → default account (single-user). */
  accountId?: string;
  /** Owning connected storage (tree model). Omitted → null (single-drive). */
  connectedStorageId?: string | null;
  createWorkflowRunId?: () => string;
  now?: () => string;
  staleActiveRunTimeoutMs?: number;
  /** USAPI provider task: run Emby reads fail-closed and skip Emby refresh. */
  providerMode?: boolean;
}): Promise<TrackingInitializationRequestResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
  const queuedAt = now();
  const staleActiveRunStartedBefore = staleStartedBefore(queuedAt, input.staleActiveRunTimeoutMs);
  const season = input.providerMode === true ? { ...input.season, providerMode: true } : input.season;
  const initialEpisodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: season.seasonNumber,
    totalEpisodes: season.totalEpisodes,
    latestAiredEpisode: season.latestAiredEpisode,
  });

  const reservation = await input.repository.reserveWorkflowRun({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season,
    workflowRun: {
      id: workflowRunId,
      kind: "type2_init",
      status: "queued",
      trackedSeasonId: season.id,
      startedAt: queuedAt,
      finishedAt: null,
      auditEvents: [
        {
          type: "workflow_reserved",
          message: `Reserved tracking initialization workflow ${workflowRunId}`,
        },
        {
          type: "tracking_request_queued",
          message: `Queued tracking initialization workflow ${workflowRunId}`,
          data: { keyword: input.keyword },
        },
      ],
    },
    episodes: initialEpisodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    blockIfEpisodeStatesExist: true,
    blockIfTitleHasActiveRun: true,
    ...(staleActiveRunStartedBefore
      ? {
          staleActiveRunStartedBefore,
          staleFinishedAt: queuedAt,
        }
      : {}),
  });

  if (reservation.status === "already_active") {
    return {
      status: "already_running",
      titleId: input.title.id,
      trackedSeasonId: season.id,
      workflowRunId: reservation.snapshot.workflowRun.id,
      workflowStatus: reservation.snapshot.workflowRun.status,
      notification: reservation.snapshot.notifications[0] ?? null,
      progress: summarizeEpisodeProgress(season, reservation.snapshot.episodes),
    };
  }
  if (reservation.status === "already_has_episode_state") {
    return {
      status: "already_tracked",
      titleId: input.title.id,
      trackedSeasonId: season.id,
      workflowRunId: null,
      workflowStatus: null,
      notification: null,
      progress: summarizeEpisodeProgress(season, reservation.episodes),
    };
  }

  return {
    status: "queued",
    titleId: input.title.id,
    trackedSeasonId: season.id,
    workflowRunId,
    workflowStatus: "queued",
    notification: null,
    progress: summarizeEpisodeProgress(season, initialEpisodes),
  };
}

export type SeasonWashRegistrationStatus =
  | "queued"
  | "already_washing"
  | "blocked"
  | "already_running"
  | "target_unavailable";

export interface SeasonWashRegistrationResult {
  status: SeasonWashRegistrationStatus;
  trackedSeasonId: string | null;
  /** Wash stage for queued/already_washing results. */
  stage: "waiting" | "pending" | null;
}

/**
 * Register a season wash (ADR 0004) without UI/session concerns. Shared by the
 * web action entrypoint and the USAPI ingest provider (ADR 0005 wait_complete).
 * An untracked season is tracked via a `reserved` season_wash anchor (no agent
 * run); an already-tracked season just gets the wash record.
 */
export async function registerSeasonWash(input: {
  tmdbId: number;
  seasonNumber: number;
  accountId: string;
  connectedStorageId: string;
  repository: WorkflowRepository;
  /** Called only when the season is not tracked yet — prepared season metadata
   *  (caller may carry providerMode / providerQuality on the season). */
  prepareTarget?: () => Promise<{ title: MediaTitle; season: TrackedSeason } | null>;
  now?: () => string;
  createWorkflowRunId?: () => string;
}): Promise<SeasonWashRegistrationResult> {
  const nowIso = (input.now ?? (() => new Date().toISOString()))();
  const repository = input.repository;
  const accountId = input.accountId;
  const connectedStorageId = input.connectedStorageId;
  const drive = userMessageDrive(connectedStorageId);
  const seasonNumber = input.seasonNumber;

  const states = (await repository.listTrackedSeasonStates({ accountId, connectedStorageId })).filter(
    (state) =>
      state.title.tmdbId === input.tmdbId &&
      state.title.type !== "movie" &&
      state.season.seasonNumber === seasonNumber,
  );
  const existingState = states[0];
  if (existingState) {
    const existing = await repository.getSeasonWash({ accountId, drive, trackedSeasonId: existingState.season.id });
    if (existing) {
      return { status: "already_washing", trackedSeasonId: existingState.season.id, stage: existing.stage };
    }
    // 未处理的换源留言 / 待换集存在时不能登记洗版：先让用户处理或撤回。
    const titleKey = existingState.title.id;
    const messages = await repository.listUserMessages({ accountId, drive, titleKey });
    const hasOpenMessage = messages.some((message) => message.status === "pending" || message.status === "processing");
    const pending = (await repository.listPendingReplacements({ accountId, drive, titleKey })).filter((pending) =>
      pending.episode.startsWith(`S${String(seasonNumber).padStart(2, "0")}E`),
    );
    if (hasOpenMessage || pending.length > 0) {
      return { status: "blocked", trackedSeasonId: existingState.season.id, stage: null };
    }
    const totalEpisodes = existingState.season.totalEpisodes;
    const latestAiredEpisode = existingState.season.latestAiredEpisode;
    const stage = isSeasonFullyAired({ totalEpisodes, latestAiredEpisode }) ? "pending" : "waiting";
    await repository.createSeasonWash({
      accountId,
      drive,
      titleKey,
      trackedSeasonId: existingState.season.id,
      seasonNumber,
      totalEpisodes,
      latestAiredEpisode,
      stage,
      createdTracking: false,
      now: nowIso,
    });
    return { status: "queued", trackedSeasonId: existingState.season.id, stage };
  }

  const target = input.prepareTarget ? await input.prepareTarget() : null;
  if (!target) {
    return { status: "target_unavailable", trackedSeasonId: null, stage: null };
  }
  const { title, season } = target;
  const totalEpisodes = season.totalEpisodes;
  const latestAiredEpisode = season.latestAiredEpisode;
  const stage = isSeasonFullyAired({ totalEpisodes, latestAiredEpisode }) ? "pending" : "waiting";
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber,
    totalEpisodes,
    latestAiredEpisode,
  });
  const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
  const reservation = await repository.reserveWorkflowRun({
    accountId,
    connectedStorageId,
    title,
    season,
    workflowRun: {
      id: workflowRunId,
      kind: "season_wash",
      status: "reserved",
      trackedSeasonId: season.id,
      startedAt: nowIso,
      finishedAt: null,
      auditEvents: [{ type: "season_wash_reserved", message: "Reserved season wash tracking" }],
    },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    blockIfEpisodeStatesExist: true,
    blockIfTitleHasActiveRun: true,
  });
  if (reservation.status === "already_active") {
    return { status: "already_running", trackedSeasonId: season.id, stage: null };
  }
  const alreadyTrackedNow = reservation.status === "already_has_episode_state";
  if (alreadyTrackedNow) {
    const existing = await repository.getSeasonWash({
      accountId,
      drive,
      trackedSeasonId: season.id,
    });
    if (existing) {
      return { status: "already_washing", trackedSeasonId: season.id, stage: existing.stage };
    }
  }
  await repository.createSeasonWash({
    accountId,
    drive,
    titleKey: title.id,
    trackedSeasonId: season.id,
    seasonNumber,
    totalEpisodes,
    latestAiredEpisode,
    stage,
    createdTracking: !alreadyTrackedNow,
    now: nowIso,
  });
  return { status: "queued", trackedSeasonId: season.id, stage };
}

function staleStartedBefore(nowIso: string, timeoutMs: number | undefined): string | null {
  if (timeoutMs === undefined) {
    return null;
  }
  if (timeoutMs <= 0) {
    throw new Error("staleActiveRunTimeoutMs must be positive");
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`now() must return an ISO timestamp when stale recovery is enabled: ${nowIso}`);
  }
  return new Date(nowMs - timeoutMs).toISOString();
}

function summarizeEpisodeProgress(season: TrackedSeason, episodes: EpisodeState[]): EpisodeProgressSummary {
  const startEpisode = seasonStartEpisode(season);
  return {
    totalEpisodes: season.totalEpisodes,
    latestAiredEpisode: season.latestAiredEpisode,
    obtainedEpisodes: episodes
      .filter((episode) => episode.obtained)
      .map((episode) => episode.episodeCode),
    providerAheadEpisodes: episodes
      .filter((episode) => episode.obtained && episode.metadataStatus === "provider_ahead")
      .map((episode) => episode.episodeCode),
    missingAiredEpisodes: episodes
      .filter(
        (episode) =>
          episode.airStatus === "aired" &&
          !episode.obtained &&
          episodeNumberFromCode(episode.episodeCode) >= startEpisode,
      )
      .map((episode) => episode.episodeCode),
  };
}

export interface SeriesInitializationRequestResult {
  status: "queued" | "already_running" | "already_tracked";
  titleId: string;
  workflowRunId: string | null;
}

/**
 * "获取全剧" entrypoint. Reserves one queued type1_package_init run keyed on
 * season 1 (idempotency lock for the whole title) carrying the series need
 * set in its audit data; the worker claims it and runs title-level
 * initialization for every season.
 */
export async function queueSeriesInitialization(input: {
  title: MediaTitle;
  seasons: AcquisitionSeasonScope[];
  keyword: string;
  repository: WorkflowRepository;
  /** Owning account (§7). Omitted → default account (single-user). */
  accountId?: string;
  /** Owning connected storage (tree model). Omitted → null (single-drive). */
  connectedStorageId?: string | null;
  createWorkflowRunId?: () => string;
  now?: () => string;
  staleActiveRunTimeoutMs?: number;
}): Promise<SeriesInitializationRequestResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
  const queuedAt = now();
  const staleActiveRunStartedBefore = staleStartedBefore(queuedAt, input.staleActiveRunTimeoutMs);
  const firstSeason = input.seasons[0];
  if (firstSeason === undefined) {
    throw new Error("Series initialization needs at least one season");
  }
  const lockSeason: TrackedSeason = {
    id: `${input.title.id}_s${firstSeason.seasonNumber}`,
    mediaTitleId: input.title.id,
    seasonNumber: firstSeason.seasonNumber,
    // Enqueue-time lock row: nothing obtained yet → "active" even for a 完结
    // series. The bridge grades it "completed" only once fully obtained; grading
    // it completed on airing alone would leave a failed/pre-bridge run stuck
    // completed-with-gaps and the patrol would skip it forever.
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "",
    totalEpisodes: firstSeason.totalEpisodes,
    latestAiredEpisode: firstSeason.latestAiredEpisode,
    latestAiredSource: "metadata",
    ...(firstSeason.startEpisode === undefined ? {} : { startEpisode: firstSeason.startEpisode }),
  };

  const reservation = await input.repository.reserveWorkflowRun({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season: lockSeason,
    workflowRun: {
      id: workflowRunId,
      kind: "type1_package_init",
      status: "queued",
      trackedSeasonId: lockSeason.id,
      startedAt: queuedAt,
      finishedAt: null,
      auditEvents: [
        {
          type: "series_init_queued",
          message: `Queued series initialization workflow ${workflowRunId}`,
          data: { keyword: input.keyword, seasons: input.seasons },
        },
      ],
    },
    episodes: [],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    blockIfEpisodeStatesExist: true,
    blockIfTitleHasActiveRun: true,
    ...(staleActiveRunStartedBefore
      ? { staleActiveRunStartedBefore, staleFinishedAt: queuedAt }
      : {}),
  });
  if (reservation.status === "already_active") {
    return {
      status: "already_running",
      titleId: input.title.id,
      workflowRunId: reservation.snapshot.workflowRun.id,
    };
  }
  if (reservation.status === "already_has_episode_state") {
    return { status: "already_tracked", titleId: input.title.id, workflowRunId: null };
  }
  return { status: "queued", titleId: input.title.id, workflowRunId };
}

export interface MovieAcquisitionRequestResult {
  status: "queued" | "already_running" | "already_tracked";
  titleId: string;
  workflowRunId: string | null;
}

/**
 * "获取电影" entrypoint. Reserves one queued movie_init run on the movie's
 * single-season anchor (title lock prevents overlapping acquisitions of the
 * same film); the worker claims it and runs the movie acquisition workflow.
 */
export async function queueMovieAcquisition(input: {
  title: MediaTitle;
  keyword: string;
  repository: WorkflowRepository;
  /** Owning account (§7). Omitted → default account (single-user). */
  accountId?: string;
  /** Owning connected storage (tree model). Omitted → null (single-drive). */
  connectedStorageId?: string | null;
  createWorkflowRunId?: () => string;
  now?: () => string;
  staleActiveRunTimeoutMs?: number;
  /** USAPI provider task: run Emby reads fail-closed and skip Emby refresh. */
  providerMode?: boolean;
  /** Per-request quality preference from the ingest API. */
  providerQuality?: "high" | "medium";
}): Promise<MovieAcquisitionRequestResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
  const queuedAt = now();
  const staleActiveRunStartedBefore = staleStartedBefore(queuedAt, input.staleActiveRunTimeoutMs);
  const anchor = movieAnchorSeason({
    titleId: input.title.id,
    qualityPreference: "4K",
    storageDirectoryId: "",
  });
  const season =
    input.providerMode === true || input.providerQuality !== undefined
      ? {
          ...anchor,
          ...(input.providerMode === true ? { providerMode: true } : {}),
          ...(input.providerQuality === undefined ? {} : { providerQuality: input.providerQuality }),
        }
      : anchor;

  const reservation = await input.repository.reserveWorkflowRun({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season,
    workflowRun: {
      id: workflowRunId,
      kind: "movie_init",
      status: "queued",
      trackedSeasonId: season.id,
      startedAt: queuedAt,
      finishedAt: null,
      auditEvents: [
        {
          type: "movie_init_queued",
          message: `Queued movie acquisition workflow ${workflowRunId}`,
          data: { keyword: input.keyword },
        },
      ],
    },
    episodes: [],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    blockIfEpisodeStatesExist: true,
    blockIfTitleHasActiveRun: true,
    ...(staleActiveRunStartedBefore
      ? { staleActiveRunStartedBefore, staleFinishedAt: queuedAt }
      : {}),
  });
  if (reservation.status === "already_active") {
    return { status: "already_running", titleId: input.title.id, workflowRunId: reservation.snapshot.workflowRun.id };
  }
  if (reservation.status === "already_has_episode_state") {
    return { status: "already_tracked", titleId: input.title.id, workflowRunId: null };
  }
  return { status: "queued", titleId: input.title.id, workflowRunId };
}

export interface MovieReservationResult {
  status: "reserved" | "already_running" | "already_tracked";
  titleId: string;
  workflowRunId: string | null;
}

/**
 * "预定电影" entrypoint for an UNRELEASED film. Tracks the movie (title + anchor,
 * carrying its release date) under a `reserved` run that the worker NEVER claims
 * and that is not an active run — so the acquisition agent does NOT run before
 * release. The daily patrol's air-time gate (isMovieUnreleased) runs the MOVIE
 * agent once the release date arrives ("点预定 → 上映后巡检自然收"). Idempotent:
 * already-tracked (reserved or acquired) and already-acquiring are no-ops.
 */
export async function reserveMovie(input: {
  title: MediaTitle;
  repository: WorkflowRepository;
  /** Owning account (§7). Omitted → default account (single-user). */
  accountId?: string;
  /** Owning connected storage (tree model). Omitted → null (single-drive). */
  connectedStorageId?: string | null;
  createWorkflowRunId?: () => string;
  now?: () => string;
}): Promise<MovieReservationResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
  const reservedAt = now();
  const season = movieAnchorSeason({
    titleId: input.title.id,
    qualityPreference: "4K",
    storageDirectoryId: "",
  });
  // A single unaired, unobtained anchor episode — so the title reads as TRACKED
  // (not re-requestable) and the patrol/UI can tell reserved from acquired.
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes: 1,
    latestAiredEpisode: 0,
  });

  const reservation = await input.repository.reserveWorkflowRun({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season,
    workflowRun: {
      id: workflowRunId,
      kind: "movie_init",
      status: "reserved",
      trackedSeasonId: season.id,
      startedAt: reservedAt,
      finishedAt: null,
      auditEvents: [
        {
          type: "movie_reserved",
          message: `Reserved unreleased movie ${workflowRunId}`,
          data: { releaseDate: input.title.releaseDate ?? null },
        },
      ],
    },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    blockIfEpisodeStatesExist: true,
    blockIfTitleHasActiveRun: true,
  });
  if (reservation.status === "already_active") {
    return { status: "already_running", titleId: input.title.id, workflowRunId: reservation.snapshot.workflowRun.id };
  }
  if (reservation.status === "already_has_episode_state") {
    return { status: "already_tracked", titleId: input.title.id, workflowRunId: null };
  }
  return { status: "reserved", titleId: input.title.id, workflowRunId };
}

export interface ForeignWorkImportResult {
  movieDirectoryId: string;
  movedFileIds: string[];
}

/**
 * User-confirmed import of foreign-work files quarantined in staging. The
 * recognition agent only FLAGS a file as belonging to a different title;
 * naming the destination and pulling the trigger is the user's decision.
 * Deterministic execution: find-or-create `Title (Year)` under the movies
 * parent and move the files in. The video's ORIGINAL name is kept untouched —
 * the identity is the `Title (Year)` wrapper directory, not the filename, so
 * there is no need to rename (and renaming only invites `(1)` collisions).
 */
export async function importForeignWorkAsMovie(input: {
  storage: StorageExecutor;
  providerFileIds: string[];
  movieTitle: string;
  year: number;
  moviesParentDirectoryId: string;
  /** When known, folder becomes `Title (Year) {tmdb-N}`; otherwise legacy name. */
  tmdbId?: number;
}): Promise<ForeignWorkImportResult> {
  if (input.providerFileIds.length === 0) {
    throw new Error("FOREIGN_WORK_IMPORT_EMPTY: no files to import");
  }
  const movieDirectoryId =
    input.tmdbId != null
      ? await ensureMediaLibraryDirectory({
          executor: input.storage,
          parentId: input.moviesParentDirectoryId,
          title: input.movieTitle,
          year: input.year,
          tmdbId: input.tmdbId,
        })
      : await input.storage.createDirectory({
          name: legacyMediaLibraryFolderName({ title: input.movieTitle, year: input.year }),
          parentId: input.moviesParentDirectoryId,
        });
  const { moved } = await input.storage.moveFiles({
    fileIds: input.providerFileIds,
    targetDirectoryId: movieDirectoryId,
  });
  if (moved.length === 0) {
    throw new Error("FOREIGN_WORK_IMPORT_NOTHING_MOVED: none of the requested files could be moved");
  }

  return { movieDirectoryId, movedFileIds: moved };
}
