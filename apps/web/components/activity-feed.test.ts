import { describe, expect, it } from "vitest";
import { cancelCopy, formatCompletedAt } from "./activity-feed";

describe("cancelCopy — what cancelling a queued run says it does", () => {
  it("an acquisition goes with its title: 取消并移出", () => {
    expect(cancelCopy("type2_init")).toEqual({ action: "取消获取", confirm: "取消并移出", note: null });
    expect(cancelCopy("movie_init")).toEqual({ action: "取消获取", confirm: "取消并移出", note: null });
  });

  it("a replace run only drops this attempt: the library stays and the swap waits for the next patrol", () => {
    // A patrol-queued replace run may carry only 待换 episodes and no message at all,
    // so the note speaks of the swap, not of a message.
    expect(cancelCopy("replace_request")).toEqual({
      action: "取消这次换源",
      confirm: "取消这次换源",
      note: "等下次巡检再换",
    });
  });
});

describe("formatCompletedAt — history row timestamps in China time", () => {
  const now = "2026-12-29T04:30:00.000Z"; // 2026-12-29 12:30 Asia/Shanghai

  it("shows 今天 HH:mm without duplicating the time", () => {
    expect(formatCompletedAt("2026-12-29T04:23:04.000Z", now)).toBe("今天 12:23");
  });

  it("appends HH:mm for previous days so runs on different days are unmistakable", () => {
    expect(formatCompletedAt("2026-12-28T04:22:32.000Z", now)).toBe("昨天 12:22");
    expect(formatCompletedAt("2026-12-27T04:27:34.000Z", now)).toBe("2 天前 12:27");
    expect(formatCompletedAt("2026-12-20T04:38:54.000Z", now)).toBe("12月20日 12:38");
  });

  it("returns empty string for invalid timestamps", () => {
    expect(formatCompletedAt("not-a-date", now)).toBe("");
  });
});
