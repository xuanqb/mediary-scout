import type { LanguageModel } from "ai";
import type { EpisodeState, TrackedSeason, WorkflowStatus } from "./domain.js";
import type { JevJudge } from "./jev-judge.js";
import type { TitleResearchOptions } from "./acquisition-v2/title-research.js";
import type { AcquisitionDriveContext, ResourceProvider, StorageExecutor } from "./ports.js";
import { claimNextQueuedRun, type QueueClaimOptions, type WorkflowRepository } from "./repository.js";
import { runReplaceRequestV2AndPersist } from "./runner-v2.js";
import { seasonWashTargetEpisodes, type SeasonWash } from "./season-wash.js";
import { userMessageDrive, type UserMessageScope } from "./user-requests.js";
import {
  handleWorkflowRunFailure,
  requireCategoryParent,
  resolveWorkerDeps,
  storageParentForTitle,
  type AccountWorkerContext,
  type QueuedType2WorkerResult,
  type ResolveAccountWorkerContext,
} from "./worker.js";

type UserRequest = NonNullable<Parameters<typeof runReplaceRequestV2AndPersist>[0]["userRequest"]>;

/**
 * The season_wash run (ADR 0004): wait until the season fully aired, then replace
 * every remaining target episode with a NEW file beside the old one. Queued by the
 * patrol once `全季播完` is observed; per-episode progress lives on the wash record,
 * so a retry only asks for the episodes not yet replaced.
 */
export async function runQueuedSeasonWash(
  input: AccountWorkerContext & {
    repository: WorkflowRepository;
    resourceProvider: ResourceProvider;
    storage: StorageExecutor;
    model: LanguageModel;
    storageParentDirectoryId: string;
    animeStorageParentDirectoryId?: string;
    varietyStorageParentDirectoryId?: string;
    moviesParentDirectoryId?: string;
    syncSeasonMetadata?: (input: { tmdbId: number; seasonNumber: number }) => Promise<{
      totalEpisodes: number;
      latestAiredEpisode: number;
    } | null>;
    now?: () => string;
    resolveAccountContext?: ResolveAccountWorkerContext;
    onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
    claim?: QueueClaimOptions;
  },
): Promise<QueuedType2WorkerResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const repository = input.repository;
  const claimed = await claimNextQueuedRun(repository, "season_wash", now(), input.claim);
  if (!claimed) return { status: "idle" };
  const runId = claimed.workflowRun.id;
  const drive = userMessageDrive(claimed.connectedStorageId);
  const washKey = { accountId: claimed.accountId, drive, trackedSeasonId: claimed.season.id };
  let finishLockRun: (() => Promise<void>) | undefined;
  let resolvedLlmConfig: { baseURL?: string; modelId?: string } | undefined;

  try {
    const wash = await repository.getSeasonWash(washKey);
    if (!wash) {
      // Cancelled after the run was queued: finish quietly, nothing to do.
      await repository.saveWorkflowRunSnapshot({
        accountId: claimed.accountId,
        connectedStorageId: claimed.connectedStorageId,
        title: claimed.title,
        season: claimed.season,
        workflowRun: {
          ...claimed.workflowRun,
          status: "failed",
          finishedAt: now(),
          auditEvents: [...claimed.workflowRun.auditEvents, { type: "season_wash_cancelled", message: "Wash cancelled before start" }],
        },
        episodes: [],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
        keepCurrentEpisodes: true,
      });
      return { status: "ran", workflowRunId: runId, workflowStatus: "failed" };
    }

    const deps = await resolveWorkerDeps(
      input.resolveAccountContext,
      claimed.accountId,
      claimed.connectedStorageId,
      input,
      { providerMode: claimed.season.providerMode === true },
    );
    resolvedLlmConfig = deps.llmConfig;

    const season: TrackedSeason = {
      ...claimed.season,
      totalEpisodes: Math.max(claimed.season.totalEpisodes, wash.totalEpisodes),
      latestAiredEpisode: Math.min(
        Math.max(claimed.season.totalEpisodes, wash.totalEpisodes),
        Math.max(claimed.season.latestAiredEpisode, wash.latestAiredEpisode),
      ),
    };
    const episodes = extendEpisodesForSeason(claimed.season, season, claimed.episodes);
    const targetEpisodes = seasonWashTargetEpisodes({ season, episodes, washedEpisodes: wash.washedEpisodes });
    if (targetEpisodes.length === 0) {
      // Nothing left to wash (all in Emby or already done): complete the request.
      await repository.deleteSeasonWash(washKey);
      await repository.saveWorkflowRunSnapshot({
        accountId: claimed.accountId,
        connectedStorageId: claimed.connectedStorageId,
        title: claimed.title,
        season,
        workflowRun: {
          ...claimed.workflowRun,
          status: "succeeded",
          finishedAt: now(),
          auditEvents: [...claimed.workflowRun.auditEvents, { type: "season_wash_nothing_to_do", message: "No episode left to wash" }],
        },
        episodes,
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
        keepCurrentEpisodes: true,
      });
      return { status: "ran", workflowRunId: runId, workflowStatus: "succeeded" };
    }

    // The rejected list is account + work scoped and filters every run's search.
    const rejected = await repository.listRejectedResources({ accountId: claimed.accountId, titleKey: claimed.title.id }).catch(() => []);
    const work: UserMessageScope = { accountId: claimed.accountId, drive, titleKey: claimed.title.id };
    const userRequest: UserRequest = {
      requestedEpisodes: targetEpisodes,
      wash: { seasonNumber: season.seasonNumber },
      prompt: {
        messages: [],
        rejected: rejected.map((r) => ({ episode: r.episode, label: r.label, sizeBytes: r.sizeBytes, reason: r.reason })),
        pending: [],
        wash: { seasonNumber: season.seasonNumber, totalEpisodes: season.totalEpisodes, episodes: targetEpisodes },
      },
      rejectedStore: {
        list: async () =>
          (await repository.listRejectedResources({ accountId: work.accountId, titleKey: work.titleKey })).map((r) => ({
            episode: r.episode,
            linkKey: r.linkKey,
            label: r.label,
            sizeBytes: r.sizeBytes,
          })),
        add: (rows) =>
          repository.addRejectedResources({
            accountId: work.accountId,
            titleKey: work.titleKey,
            now: now(),
            items: rows.map((r) => ({ ...r, messageId: null })),
          }),
      },
    };
    const notice = {
      trigger: wash.requestedAt === wash.triggeredAt ? ("user" as const) : ("scheduled" as const),
      routineIfNothingReplaced: false,
    };
    const result = await runReplaceRequestV2AndPersist({
      title: claimed.title,
      categoryParentId: requireCategoryParent(
        storageParentForTitle(claimed.title, {
          tv: deps.storageParentDirectoryId,
          anime: deps.animeStorageParentDirectoryId,
          variety: deps.varietyStorageParentDirectoryId,
          movies: deps.moviesParentDirectoryId,
        }),
      ),
      seasons: [{ season, episodes }],
      lockSeasonNumber: season.seasonNumber,
      lockAuditEvents: claimed.workflowRun.auditEvents,
      resourceProvider: deps.resourceProvider,
      storage: deps.storage,
      model: deps.model,
      repository,
      accountId: claimed.accountId,
      connectedStorageId: claimed.connectedStorageId,
      ...(deps.preferredLanguage === undefined ? {} : { preferredLanguage: deps.preferredLanguage }),
      ...(deps.qualityPreference === undefined ? {} : { qualityPreference: deps.qualityPreference }),
      ...(deps.storageProvider === undefined ? {} : { storageProvider: deps.storageProvider }),
      ...(deps.assrtToken === undefined ? {} : { assrtToken: deps.assrtToken }),
      ...(deps.jevJudge === undefined ? {} : { jevJudge: deps.jevJudge }),
      ...(deps.agentMemory === undefined ? {} : { agentMemory: deps.agentMemory }),
      ...(deps.titleResearch === undefined ? {} : { titleResearch: deps.titleResearch }),
      ...(deps.drives === undefined ? {} : { drives: deps.drives }),
      userRequest,
      notice,
      workflowRun: { id: runId, startedAt: claimed.workflowRun.startedAt, finishedAt: null },
      holdLockOpen: true,
      now,
    });
    finishLockRun = result.finishLockRun;

    // Record per-episode progress; a retry only asks for the episodes not yet replaced.
    const latestWash = await repository.getSeasonWash(washKey);
    if (latestWash) {
      const replaced = (result.replacement?.results ?? [])
        .filter((r) => r.outcome === "replaced")
        .map((r) => r.episode);
      const washed = [...new Set([...latestWash.washedEpisodes, ...replaced])];
      const remaining = targetEpisodes.filter((episode) => !washed.includes(episode));
      if (remaining.length === 0) {
        await repository.deleteSeasonWash(washKey);
      } else {
        await repository.updateSeasonWash({
          ...washKey,
          patch: { washedEpisodes: washed, lastAttemptAt: now() },
        });
      }
    }
    // The terminal run record (status + notification) is the last write, after the
    // wash progress, so a failure above still finishes the run through the catch path.
    const finish = finishLockRun;
    finishLockRun = undefined;
    await finish?.().catch(() => finish?.());
    return { status: "ran", workflowRunId: runId, workflowStatus: result.status };
  } catch (error) {
    try {
      const handled = await handleWorkflowRunFailure({
        claimed: {
          ...claimed,
          workflowRun: { ...claimed.workflowRun, status: "running", finishedAt: null },
        },
        error,
        repository,
        now,
        ...(resolvedLlmConfig === undefined ? {} : { llmConfig: resolvedLlmConfig }),
        ...(input.onAuthErrorFreeze === undefined ? {} : { onAuthErrorFreeze: input.onAuthErrorFreeze }),
      });
      return handled.status === "auto_requeued"
        ? { status: "ran", workflowRunId: handled.workflowRunId, workflowStatus: "queued" }
        : { status: "failed", workflowRunId: handled.workflowRunId, errorMessage: handled.errorMessage };
    } finally {
      await finishLockRun?.().catch(() => finishLockRun?.());
    }
  }
}

/** Episodes covering the synced season (the stored bucket may predate TMDB growth). */
function extendEpisodesForSeason(previousSeason: TrackedSeason, season: TrackedSeason, episodes: EpisodeState[]): EpisodeState[] {
  if (season.totalEpisodes <= previousSeason.totalEpisodes) return episodes;
  const existing = new Set(episodes.map((episode) => episode.episodeCode));
  const out = [...episodes];
  const prefix = `S${String(season.seasonNumber).padStart(2, "0")}E`;
  for (let number = 1; number <= season.totalEpisodes; number += 1) {
    const code = `${prefix}${String(number).padStart(2, "0")}`;
    if (existing.has(code)) continue;
    out.push({
      trackedSeasonId: season.id,
      episodeCode: code,
      airDate: null,
      title: code,
      airStatus: number <= season.latestAiredEpisode ? "aired" : "unaired",
      obtained: false,
      metadataStatus: "confirmed",
      verifiedFileIds: [],
    });
  }
  return out;
}
