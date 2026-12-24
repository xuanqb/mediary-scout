/**
 * Public TMDB web page for a title, for the detail page's "在 TMDB 查看" link.
 *
 * `language=zh-CN` keeps the external page in the same language as the data
 * this instance pulls from TMDB (the site redirects to the slug form and keeps
 * the query param).
 */
export type TmdbTitleKind = "movie" | "tv";

export function tmdbTitleUrl(kind: TmdbTitleKind, tmdbId: number): string {
  const segment = kind === "movie" ? "movie" : "tv";
  return `https://www.themoviedb.org/${segment}/${tmdbId}?language=zh-CN`;
}
