import { describe, expect, it } from "vitest";
import { tmdbTitleUrl } from "./tmdb-url";

describe("tmdbTitleUrl", () => {
  it("points movies at the /movie namespace", () => {
    expect(tmdbTitleUrl("movie", 278)).toBe(
      "https://www.themoviedb.org/movie/278?language=zh-CN",
    );
  });

  it("points tv (including anime) at the /tv namespace", () => {
    expect(tmdbTitleUrl("tv", 1399)).toBe(
      "https://www.themoviedb.org/tv/1399?language=zh-CN",
    );
  });
});
