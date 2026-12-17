import { describe, expect, it } from "vitest";
import {
  deriveSmartStrmTaskName,
  effectiveSmartStrmTaskName,
  libraryDirNamesFromPayload,
} from "./smartstrm-task-name";

describe("deriveSmartStrmTaskName（默认任务名 = 挂载前缀_分类目录名）", () => {
  it("joins the mount prefix and shelf directory name", () => {
    expect(deriveSmartStrmTaskName("/quark", "电影")).toBe("quark_电影");
    expect(deriveSmartStrmTaskName("quark/", "电视剧")).toBe("quark_电视剧");
  });

  it("drops a blank / root-only prefix to the shelf name alone", () => {
    expect(deriveSmartStrmTaskName("", "动漫")).toBe("动漫");
    expect(deriveSmartStrmTaskName(undefined, "综艺")).toBe("综艺");
    expect(deriveSmartStrmTaskName("/", "电影")).toBe("电影");
  });

  it("flattens multi-segment prefixes with underscores", () => {
    expect(deriveSmartStrmTaskName("/openlist/quark", "电影")).toBe("openlist_quark_电影");
  });
});

describe("effectiveSmartStrmTaskName", () => {
  it("uses the derived default when the field is blank", () => {
    expect(
      effectiveSmartStrmTaskName({ mountPrefix: "/quark", moviesName: "电影" }, "movies"),
    ).toBe("quark_电影");
    expect(effectiveSmartStrmTaskName({ mountPrefix: "/quark" }, "tv")).toBe("quark_电视剧");
  });

  it("prefers a saved override per shelf", () => {
    const names = {
      mountPrefix: "/quark",
      moviesName: "电影",
      taskNames: { movies: "夸克电影", tv: "  " },
    };
    expect(effectiveSmartStrmTaskName(names, "movies")).toBe("夸克电影");
    expect(effectiveSmartStrmTaskName(names, "tv")).toBe("quark_电视剧");
  });
});

describe("libraryDirNamesFromPayload", () => {
  it("reads explicit task-name overrides and drops blanks", () => {
    const names = libraryDirNamesFromPayload({
      libraryDirs: {
        mountPrefix: "/quark",
        smartStrm: true,
        taskNames: { movies: "夸克电影", tv: "  ", bogus: "x" },
      },
    });
    expect(names.taskNames).toEqual({ movies: "夸克电影" });
    expect(names.smartStrm).toBe(true);
    expect(names.mountPrefix).toBe("/quark");
  });
});
