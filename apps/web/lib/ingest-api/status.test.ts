import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  queueMovieAcquisition,
  queueTrackingInitialization,
  userMessageDrive,
  type IngestTask,
  type MediaTitle,
  type PersistedWorkflowRunSnapshot,
  type TrackedSeason,
  type WorkflowStatus,
} from "@media-track/workflow";
import { IngestRequestError, cancelIngestWashTask, resolveTaskStatus } from "./service";

const movieTitle: MediaTitle = {
  id: "tmdb_movie_278",
  tmdbId: 278,
  type: "movie",
  title: "肖申克的救赎",
  originalTitle: "The Shawshank Redemption",
  year: 1994,
  aliases: [],
};

function tvTitle(tmdbId: number): MediaTitle {
  return {
    id: `tmdb_tv_${tmdbId}`,
    tmdbId,
    type: "tv",
    title: `剧 ${tmdbId}`,
    originalTitle: `剧 ${tmdbId}`,
    year: 2026,
    aliases: [],
  };
}

function seasonOf(title: MediaTitle, total: number, aired: number): TrackedSeason {
  return {
    id: `${title.id}_s2`,
    mediaTitleId: title.id,
    seasonNumber: 2,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "",
    totalEpisodes: total,
    latestAiredEpisode: aired,
    latestAiredSource: "metadata",
    providerMode: true,
  };
}

function taskOf(overrides: Partial<IngestTask>): IngestTask {
  return {
    id: "ingest_t",
    requestId: "req_t",
    accountId: DEFAULT_ACCOUNT_ID,
    tmdbId: 278,
    mediaType: "movie",
    acquisition: null,
    seasonNumber: null,
    year: 1994,
    title: "肖申克的救赎",
    status: "following",
    message: null,
    alreadyExists: false,
    reason: null,
    error: null,
    workflowRunId: null,
    trackedSeasonId: null,
    connectedStorageId: null,
    payloadSignature: "",
    createdAt: "2026-11-06T12:30:00.000Z",
    updatedAt: "2026-11-06T12:30:00.000Z",
    finishedAt: null,
    ...overrides,
  };
}

async function finishRun(
  repository: InMemoryWorkflowRepository,
  snapshot: PersistedWorkflowRunSnapshot,
  status: WorkflowStatus,
  options: { obtained?: boolean; failureMessage?: string } = {},
): Promise<void> {
  await repository.saveWorkflowRunSnapshot({
    ...snapshot,
    workflowRun: {
      ...snapshot.workflowRun,
      status,
      finishedAt: "2026-11-07T00:00:00.000Z",
      ...(options.failureMessage
        ? {
            auditEvents: [
              ...snapshot.workflowRun.auditEvents,
              { type: "workflow_failed", message: options.failureMessage },
            ],
          }
        : {}),
    },
    episodes: snapshot.episodes.map((episode) =>
      options.obtained === true ? { ...episode, obtained: true } : episode,
    ),
  });
}

describe("resolveTaskStatus", () => {
  it("completes a movie once the run obtained it", async () => {
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueMovieAcquisition({
      title: movieTitle,
      keyword: movieTitle.title,
      repository,
      providerMode: true,
    });
    const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
    await finishRun(repository, snapshot, "succeeded", { obtained: true });

    const task = taskOf({ workflowRunId: queued.workflowRunId });
    const resolved = await resolveTaskStatus(task, repository);
    expect(resolved.status).toBe("completed");
  });

  it("reports no_resource and releases tracking for a movie with no coverage", async () => {
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueMovieAcquisition({
      title: movieTitle,
      keyword: movieTitle.title,
      repository,
      providerMode: true,
    });
    const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
    await finishRun(repository, snapshot, "no_coverage");

    const task = taskOf({ workflowRunId: queued.workflowRunId, connectedStorageId: snapshot.connectedStorageId });
    const resolved = await resolveTaskStatus(task, repository);
    expect(resolved.status).toBe("no_resource");
    expect(resolved.reason).toBe("NO_RESOURCE");
    expect(await repository.listTrackedSeasonStates(DEFAULT_ACCOUNT_ID)).toHaveLength(0);
  });

  it("keeps an ongoing series following and completes it when fully obtained", async () => {
    const title = tvTitle(1001);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 4, 2),
      keyword: title.title,
      repository,
    });
    const task = taskOf({
      tmdbId: title.tmdbId,
      mediaType: "series",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
    });

    expect((await resolveTaskStatus(task, repository)).status).toBe("following");
  });

  it("completes a fully aired series whose aired episodes are all obtained", async () => {
    const title = tvTitle(1002);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 2, 2),
      keyword: title.title,
      repository,
    });
    const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
    await finishRun(repository, snapshot, "succeeded", { obtained: true });

    const task = taskOf({
      tmdbId: title.tmdbId,
      mediaType: "series",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
    });
    const resolved = await resolveTaskStatus(task, repository);
    expect(resolved.status).toBe("completed");
  });

  it("reports wait_complete progress while a wash is waiting", async () => {
    const title = tvTitle(1004);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 8, 3),
      keyword: title.title,
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
    });
    await repository.createSeasonWash({
      accountId: DEFAULT_ACCOUNT_ID,
      drive: userMessageDrive("cs_test"),
      titleKey: title.id,
      trackedSeasonId: `${title.id}_s2`,
      seasonNumber: 2,
      totalEpisodes: 8,
      latestAiredEpisode: 3,
      stage: "waiting",
      createdTracking: true,
      now: "2026-12-17T08:00:00.000Z",
    });
    const task = taskOf({
      tmdbId: title.tmdbId,
      mediaType: "series",
      acquisition: "wait_complete",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
      connectedStorageId: "cs_test",
    });
    const resolved = await resolveTaskStatus(task, repository);
    expect(resolved.status).toBe("following");
    expect(resolved.message).toBe("等全季播完（已播 3/8 集）");
  });

  it("does not complete a wait_complete season while its pending wash remains", async () => {
    const title = tvTitle(1005);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 2, 2),
      keyword: title.title,
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
    });
    const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
    await finishRun(repository, snapshot, "succeeded", { obtained: true });
    const key = {
      accountId: DEFAULT_ACCOUNT_ID,
      drive: userMessageDrive("cs_test"),
      trackedSeasonId: `${title.id}_s2`,
    };
    await repository.createSeasonWash({
      ...key,
      titleKey: title.id,
      seasonNumber: 2,
      totalEpisodes: 2,
      latestAiredEpisode: 2,
      stage: "pending",
      createdTracking: false,
      now: "2026-12-17T08:00:00.000Z",
    });
    const task = taskOf({
      tmdbId: title.tmdbId,
      mediaType: "series",
      acquisition: "wait_complete",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
      connectedStorageId: "cs_test",
    });
    const pending = await resolveTaskStatus(task, repository);
    expect(pending.status).toBe("following");
    expect(pending.message).toBe("已全季播完，正在整季获取/换新（已处理 0/2 集）");

    await repository.deleteSeasonWash(key);
    const completed = await resolveTaskStatus(task, repository);
    expect(completed.status).toBe("completed");
  });

  it("surfaces EMBY_UNAVAILABLE from a failed provider run", async () => {
    const title = tvTitle(1003);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 4, 2),
      keyword: title.title,
      repository,
    });
    const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
    await finishRun(repository, snapshot, "failed", {
      failureMessage: "EMBY_UNAVAILABLE: network error while querying Emby (down)",
    });

    const task = taskOf({
      tmdbId: title.tmdbId,
      mediaType: "series",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
    });
    const resolved = await resolveTaskStatus(task, repository);
    expect(resolved.status).toBe("failed");
    expect(resolved.error?.code).toBe("EMBY_UNAVAILABLE");
    expect(resolved.error?.retryable).toBe(true);
  });

  it("maps season_wash_cancelled runs to non-retryable SEASON_WASH_CANCELLED", async () => {
    const title = tvTitle(1006);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 4, 4),
      keyword: title.title,
      repository,
    });
    const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
    await repository.saveWorkflowRunSnapshot({
      ...snapshot,
      workflowRun: {
        ...snapshot.workflowRun,
        status: "failed",
        finishedAt: "2026-12-21T02:00:00.000Z",
        auditEvents: [
          ...snapshot.workflowRun.auditEvents,
          { type: "season_wash_cancelled", message: "Wash cancelled before start" },
        ],
      },
      keepCurrentEpisodes: true,
    });

    const task = taskOf({
      tmdbId: title.tmdbId,
      mediaType: "series",
      acquisition: "wait_complete",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
    });
    const resolved = await resolveTaskStatus(task, repository);
    expect(resolved.status).toBe("failed");
    expect(resolved.message).toBe("已手动取消洗版");
    expect(resolved.error).toEqual({
      code: "SEASON_WASH_CANCELLED",
      message: "已手动取消洗版",
      retryable: false,
    });
  });
});

describe("cancelIngestWashTask", () => {
  async function seedWaitingWash(options: {
    tmdbId: number;
    stage?: "waiting" | "pending";
    createdTracking?: boolean;
    obtained?: boolean;
    washedEpisodes?: string[];
  }) {
    const title = tvTitle(options.tmdbId);
    const repository = new InMemoryWorkflowRepository();
    const queued = await queueTrackingInitialization({
      title,
      season: seasonOf(title, 8, options.stage === "pending" ? 8 : 3),
      keyword: title.title,
      repository,
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_test",
    });
    if (options.obtained) {
      const snapshot = (await repository.getWorkflowRunSnapshot(queued.workflowRunId!))!;
      await finishRun(repository, snapshot, "succeeded", { obtained: true });
    }
    const wash = await repository.createSeasonWash({
      accountId: DEFAULT_ACCOUNT_ID,
      drive: userMessageDrive("cs_test"),
      titleKey: title.id,
      trackedSeasonId: `${title.id}_s2`,
      seasonNumber: 2,
      totalEpisodes: 8,
      latestAiredEpisode: options.stage === "pending" ? 8 : 3,
      stage: options.stage ?? "waiting",
      createdTracking: options.createdTracking ?? true,
      now: "2026-12-17T08:00:00.000Z",
    });
    if (options.washedEpisodes?.length) {
      await repository.updateSeasonWash({
        accountId: DEFAULT_ACCOUNT_ID,
        drive: userMessageDrive("cs_test"),
        trackedSeasonId: wash.trackedSeasonId,
        patch: { washedEpisodes: options.washedEpisodes },
      });
    }
    const task = taskOf({
      id: `ingest_${options.tmdbId}`,
      requestId: `req_${options.tmdbId}`,
      tmdbId: options.tmdbId,
      mediaType: "series",
      acquisition: "wait_complete",
      seasonNumber: 2,
      workflowRunId: queued.workflowRunId,
      trackedSeasonId: `${title.id}_s2`,
      connectedStorageId: "cs_test",
    });
    await repository.createIngestTask(task);
    return { repository, task, wash, title };
  }

  it("cancels a waiting wash with no files in auto mode and untracks createdTracking seasons", async () => {
    const { repository, task, wash } = await seedWaitingWash({ tmdbId: 2001 });

    const result = await cancelIngestWashTask(task.id, { mode: "auto", repository });

    expect(result.cancelled).toBe(true);
    expect(result.alreadyCancelled).toBe(false);
    expect(result.untracked).toBe(true);
    expect(result.task.status).toBe("failed");
    expect(result.task.error).toEqual({
      code: "SEASON_WASH_CANCELLED",
      message: "已自动取消洗版",
      retryable: false,
    });
    expect(
      await repository.getSeasonWash({
        accountId: DEFAULT_ACCOUNT_ID,
        drive: wash.drive,
        trackedSeasonId: wash.trackedSeasonId,
      }),
    ).toBeNull();
    expect(await repository.listTrackedSeasonStates(DEFAULT_ACCOUNT_ID)).toHaveLength(0);

    // 幂等重复取消
    const second = await cancelIngestWashTask(task.id, { mode: "auto", repository });
    expect(second.cancelled).toBe(false);
    expect(second.alreadyCancelled).toBe(true);
  });

  it("rejects auto cancel with 409 when wash is pending or has obtained files", async () => {
    const pendingCase = await seedWaitingWash({ tmdbId: 2002, stage: "pending" });
    await expect(
      cancelIngestWashTask(pendingCase.task.id, { mode: "auto", repository: pendingCase.repository }),
    ).rejects.toMatchObject({
      status: 409,
      code: "WASH_NOT_CANCELLABLE_AUTO",
      retryable: false,
    });

    const obtainedCase = await seedWaitingWash({ tmdbId: 2003, obtained: true });
    await expect(
      cancelIngestWashTask(obtainedCase.task.id, { mode: "auto", repository: obtainedCase.repository }),
    ).rejects.toMatchObject({
      status: 409,
      code: "WASH_NOT_CANCELLABLE_AUTO",
      retryable: false,
    });
  });

  it("allows manual cancel even when pending or files obtained, preserving tracking and files", async () => {
    const { repository, task, wash } = await seedWaitingWash({
      tmdbId: 2004,
      stage: "pending",
      obtained: true,
      createdTracking: true,
    });

    const result = await cancelIngestWashTask(task.id, { mode: "manual", repository });

    expect(result.cancelled).toBe(true);
    expect(result.untracked).toBe(false);
    expect(result.task.status).toBe("failed");
    expect(result.task.error).toEqual({
      code: "SEASON_WASH_CANCELLED",
      message: "已手动取消洗版",
      retryable: false,
    });
    expect(
      await repository.getSeasonWash({
        accountId: DEFAULT_ACCOUNT_ID,
        drive: wash.drive,
        trackedSeasonId: wash.trackedSeasonId,
      }),
    ).toBeNull();
    expect(await repository.listTrackedSeasonStates(DEFAULT_ACCOUNT_ID)).toHaveLength(1);
  });

  it("returns 404 for unknown task and 409 for already completed or non-wash tasks", async () => {
    const repository = new InMemoryWorkflowRepository();
    await expect(
      cancelIngestWashTask("missing", { repository }),
    ).rejects.toBeInstanceOf(IngestRequestError);

    const completed = taskOf({
      id: "ingest_done",
      requestId: "req_done",
      status: "completed",
      finishedAt: "2026-12-20T00:00:00.000Z",
    });
    await repository.createIngestTask(completed);
    await expect(
      cancelIngestWashTask(completed.id, { repository }),
    ).rejects.toMatchObject({ status: 409, code: "TASK_ALREADY_TERMINAL" });

    const ongoing = taskOf({
      id: "ingest_ongoing",
      requestId: "req_ongoing",
      mediaType: "series",
      acquisition: "track_ongoing",
      seasonNumber: 1,
    });
    await repository.createIngestTask(ongoing);
    await expect(
      cancelIngestWashTask(ongoing.id, { repository }),
    ).rejects.toMatchObject({ status: 409, code: "WASH_NOT_FOUND" });
  });
});
