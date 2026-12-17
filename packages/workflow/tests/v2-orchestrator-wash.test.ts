import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runAcquisitionV2, type RunAcquisitionV2Request } from "../src/acquisition-v2/orchestrator.js";
import type { ResourceProvider } from "../src/ports.js";
import type { ResourceCandidate, VerifiedFile } from "../src/domain.js";
import { FakeStorageExecutor } from "../src/fakes.js";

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
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] });

const NOW = "2026-12-17T08:00:00.000Z";
const OLD_SIZE = Math.round(1.3 * 1024 ** 3);
const NEW_SIZE = Math.round(2.1 * 1024 ** 3);

function seasonFiles(): VerifiedFile[] {
  return [
    { id: "old01", storageDirectoryId: "season", name: "Show - 01 [CR 1080p].mkv", sizeBytes: OLD_SIZE, episodeCode: "S01E01", providerFileId: "old01" },
    { id: "old02", storageDirectoryId: "season", name: "Show - 02 [CR 1080p].mkv", sizeBytes: OLD_SIZE, episodeCode: "S01E02", providerFileId: "old02" },
  ];
}

function provider(): ResourceProvider {
  return {
    search: async ({ keyword }) => {
      const snapshotId = `snap_${keyword}`;
      const candidates: ResourceCandidate[] =
        keyword === "Show"
          ? [
              { id: "cand_pack", snapshotId, index: 0, title: "Show Complete 4K [2.1G]", type: "magnet", source: "pansou", providerPayload: { url: `magnet:?xt=urn:btih:${"a".repeat(40)}` } },
              { id: "cand_ep02", snapshotId, index: 1, title: "Show 02 4K [2.1G]", type: "magnet", source: "pansou", providerPayload: { url: `magnet:?xt=urn:btih:${"b".repeat(40)}` } },
            ]
          : [];
      return { id: snapshotId, provider: "pansou", keyword, candidates, createdAt: NOW };
    },
  };
}

function executor() {
  return new FakeStorageExecutor({
    directories: { staging: [], season: seasonFiles() },
    transferOutcomes: {
      cand_pack: {
        status: "succeeded",
        providerMessage: "ok",
        files: [
          { id: "new01", storageDirectoryId: "staging", name: "Show - 01 [4K].mkv", sizeBytes: NEW_SIZE, episodeCode: "S01E01", providerFileId: "new01" },
          { id: "new02", storageDirectoryId: "staging", name: "Show - 02 [4K].mkv", sizeBytes: NEW_SIZE, episodeCode: "S01E02", providerFileId: "new02" },
        ],
      },
      cand_ep02: {
        status: "succeeded",
        providerMessage: "ok",
        files: [{ id: "new02b", storageDirectoryId: "staging", name: "Show 02 [4K].mkv", sizeBytes: NEW_SIZE, episodeCode: "S01E02", providerFileId: "new02b" }],
      },
    },
  });
}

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

describe("runAcquisitionV2 — season wash", () => {
  it("washes a full season pack onto the old files without rejecting them; old files stay on record", async () => {
    const exec = executor();
    const systems: string[] = [];
    let searchAliases: string[] = [];
    let i = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        systems.push(JSON.stringify(options.prompt.find((m) => m.role === "system") ?? ""));
        i += 1;
        if (i === 1) return tool("inspectTargetDir", { season: 1 }, i);
        if (i === 2) return tool("searchResources", { keyword: "Show" }, i);
        if (i === 3) {
          const search = lastToolOutput(options.prompt, "searchResources");
          searchAliases = (search.snapshot.candidates as Array<{ id: string; title: string }>).map((c) => c.id);
          return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: searchAliases[0] }, i);
        }
        if (i === 4) return tool("moveToSeason", { moves: [{ season: 1, files: [{ fileId: "new01", episodeCodes: ["S01E01"] }, { fileId: "new02", episodeCodes: ["S01E02"] }] }] }, i);
        if (i === 5) return tool("markObtained", { codes: ["S01E01", "S01E02"] }, i);
        if (i === 6) {
          return tool(
            "reportReplacement",
            {
              results: [
                { episode: "S01E01", outcome: "replaced", candidateId: searchAliases[0], fileIds: ["new01"], note: "整季包 4K" },
                { episode: "S01E02", outcome: "replaced", candidateId: searchAliases[0], fileIds: ["new02"], note: "整季包 4K" },
              ],
            },
            i,
          );
        }
        if (i === 7) return tool("finish", {}, i);
        return text("done");
      },
    });
    const request: RunAcquisitionV2Request = {
      provider: provider(),
      executor: exec,
      model,
      workflowRunId: "run-wash",
      target: { kind: "tv", title: "Show", aliases: [], seasons: [1], missingEpisodes: [], qualityPreference: "4K", tmdbId: 42 },
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 1: "season" },
      userRequest: {
        requestedEpisodes: ["S01E01", "S01E02"],
        wash: { seasonNumber: 1 },
        prompt: {
          messages: [],
          rejected: [],
          pending: [],
          wash: { seasonNumber: 1, totalEpisodes: 2, episodes: ["S01E01", "S01E02"] },
        },
        rejectedStore: { list: async () => [], add: async () => {} },
      },
    };
    const result = await runAcquisitionV2(request);
    expect(systems[0]).toContain("SEASON WASH");
    expect(result.replacement?.results.map((r) => [r.episode, r.outcome])).toEqual([
      ["S01E01", "replaced"],
      ["S01E02", "replaced"],
    ]);
    expect(result.replacement?.oldFiles).toEqual(["Season 01/Show - 01 [CR 1080p].mkv", "Season 01/Show - 02 [CR 1080p].mkv"]);
    expect(result.replacement?.rejected).toEqual([]);
  });
});
