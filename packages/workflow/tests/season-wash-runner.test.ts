import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  createEpisodeStates,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  runQueuedSeasonWash,
  type MediaTitle,
  type ResourceCandidate,
  type ResourceProvider,
  type TrackedSeason,
  type VerifiedFile,
} from "../src/index.js";

const NOW = "2026-12-17T08:00:00.000Z";
const DRIVE = "cs_drive_1";
const ACCOUNT = "acct_1";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;
const tool = (name: string, input: unknown, i: number) => ({
  content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
  usage: USAGE,
  warnings: [],
});
const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  finishReason: { unified: "stop" as const, raw: "stop" as const },
  usage: USAGE,
  warnings: [],
});

function lastToolOutput(prompt: unknown, toolName: string): any {
  const messages = prompt as Array<{ role: string; content: unknown }>;
  for (let m = messages.length - 1; m >= 0; m--) {
    const message = messages[m]!;
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<{ type: string; toolName?: string; output?: { value?: unknown } }>) {
      if (part.type === "tool-result" && part.toolName === toolName) return part.output?.value;
    }
  }
  return undefined;
}

function provider(): ResourceProvider {
  return {
    search: async ({ keyword }) => {
      const snapshotId = `snap_${keyword}`;
      const candidates: ResourceCandidate[] = keyword.startsWith("Show")
        ? [
            {
              id: "cand_pack",
              snapshotId,
              index: 0,
              title: "Show Complete 4K [3.9G]",
              type: "magnet",
              source: "pansou",
              providerPayload: { url: `magnet:?xt=urn:btih:${"c".repeat(40)}` },
            },
          ]
        : [];
      return { id: snapshotId, provider: "pansou", keyword, candidates, createdAt: NOW };
    },
  };
}

function verifiedFile(directoryId: string, id: string, code: string): VerifiedFile {
  return { id, storageDirectoryId: directoryId, name: `Show.${code}.mkv`, sizeBytes: 1_000_000_000, episodeCode: code, providerFileId: id };
}

function trackedFixture() {
  const title: MediaTitle = { id: "tmdb_tv_42", tmdbId: 42, type: "tv", title: "Show", originalTitle: "Show", year: 2026, aliases: [] };
  const season: TrackedSeason = {
    id: "tmdb_tv_42_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "completed",
    qualityPreference: "4K",
    storageDirectoryId: "dir_s1",
    totalEpisodes: 2,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata",
  };
  return { title, season };
}

describe("runQueuedSeasonWash", () => {
  it("washes the un-washed episodes beside the old files, records progress → completed, and notifies", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    const episodes = createEpisodeStates({
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: 2,
      latestAiredEpisode: 2,
    }).map((ep) => ({ ...ep, obtained: true }));
    await repository.saveWorkflowRunSnapshot({
      accountId: ACCOUNT,
      connectedStorageId: DRIVE,
      title,
      season,
      workflowRun: { id: "seed_1", kind: "type2_init", status: "succeeded", trackedSeasonId: season.id, startedAt: NOW, finishedAt: NOW, auditEvents: [] },
      episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repository.createSeasonWash({
      accountId: ACCOUNT,
      drive: DRIVE,
      titleKey: title.id,
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: 2,
      latestAiredEpisode: 2,
      stage: "pending",
      now: NOW,
    });
    const storage = new FakeStorageExecutor({
      transferOutcomes: {
        cand_pack: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            { id: "new01", storageDirectoryId: "staging", name: "Show 01 4K.mkv", sizeBytes: 2_000_000_000, episodeCode: "S01E01", providerFileId: "new01" },
            { id: "new02", storageDirectoryId: "staging", name: "Show 02 4K.mkv", sizeBytes: 2_000_000_000, episodeCode: "S01E02", providerFileId: "new02" },
          ],
        },
      },
    });
    const showDir = await storage.createDirectory({ name: `${title.title} (${title.year})`, parentId: "library_root" });
    const seasonDir = await storage.createDirectory({ name: "Season 01", parentId: showDir });
    storage.seedDirectoryFiles(seasonDir, [verifiedFile(seasonDir, "present_S01E01", "S01E01"), verifiedFile(seasonDir, "present_S01E02", "S01E02")]);
    const reservation = await repository.reserveWorkflowRun({
      accountId: ACCOUNT,
      connectedStorageId: DRIVE,
      title,
      season,
      workflowRun: {
        id: "run_wash",
        kind: "season_wash",
        status: "queued",
        trackedSeasonId: season.id,
        startedAt: NOW,
        finishedAt: null,
        auditEvents: [{ type: "season_wash_queued", message: "Queued season wash run_wash" }],
      },
      episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
      blockIfTitleHasActiveRun: true,
      requireTrackedSeason: true,
      keepCurrentEpisodes: true,
    });
    expect(reservation.status).toBe("reserved");

    let i = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) return tool("inspectTargetDir", { season: 1 }, i);
        if (i === 2) return tool("searchResources", { keyword: "Show" }, i);
        if (i === 3) {
          const search = lastToolOutput(options.prompt, "searchResources");
          const alias = (search.snapshot.candidates as Array<{ id: string }>)[0]!.id;
          return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: alias }, i);
        }
        if (i === 4) {
          return tool(
            "moveToSeason",
            { moves: [{ season: 1, files: [{ fileId: "new01", episodeCodes: ["S01E01"] }, { fileId: "new02", episodeCodes: ["S01E02"] }] }] },
            i,
          );
        }
        if (i === 5) return tool("markObtained", { codes: ["S01E01", "S01E02"] }, i);
        if (i === 6) {
          const search = lastToolOutput(options.prompt, "searchResources");
          const alias = (search.snapshot.candidates as Array<{ id: string }>)[0]!.id;
          return tool(
            "reportReplacement",
            {
              results: [
                { episode: "S01E01", outcome: "replaced", candidateId: alias, fileIds: ["new01"], note: "整季包 4K" },
                { episode: "S01E02", outcome: "replaced", candidateId: alias, fileIds: ["new02"], note: "整季包 4K" },
              ],
            },
            i,
          );
        }
        if (i === 7) return tool("finish", {}, i);
        return text("done");
      },
    });

    const result = await runQueuedSeasonWash({
      repository,
      resourceProvider: provider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      agentMemory: false,
      now: () => NOW,
    });
    expect(result).toEqual({ status: "ran", workflowRunId: "run_wash", workflowStatus: "succeeded" });

    // Wash complete → the registration is removed; old + new files coexist.
    expect(await repository.listSeasonWashes()).toEqual([]);
    expect((await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId).sort()).toEqual([
      "new01",
      "new02",
      "present_S01E01",
      "present_S01E02",
    ]);
    const run = await repository.getWorkflowRunSnapshot("run_wash", { accountId: ACCOUNT, connectedStorageId: DRIVE });
    expect(run?.workflowRun).toMatchObject({ kind: "season_wash", status: "succeeded" });
    expect(run?.notifications).toHaveLength(1);
    expect(run?.notifications[0]?.kind).toBe("wash_done");
    expect(run?.notifications[0]?.report?.status).toBe("replaced");
    expect(run?.notifications[0]?.report?.lines.join("\n")).toContain("整季洗版完成");
    expect(run?.notifications[0]?.report?.lines.join("\n")).toContain("旧文件保留");
    expect(await repository.listActiveWorkflowRuns({ accountId: ACCOUNT, connectedStorageId: DRIVE })).toEqual([]);
  });
});
