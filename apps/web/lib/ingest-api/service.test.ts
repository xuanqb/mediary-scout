import { describe, expect, it } from "vitest";
import { TmdbHttpError, TmdbNotFoundError } from "@media-track/workflow";
import { IngestRequestError, parseIngestCreate, taskErrorForCreate } from "./service";

const movieBody = {
  request_id: "usapi-20261106-8f3c2a",
  media: { tmdb_id: "278", type: "movie", year: 1994, title: "肖申克的救赎" },
  options: { quality: "best" },
};

const seriesBody = {
  request_id: "usapi-20261106-a91d7b",
  media: { tmdb_id: "275297", type: "series", season_number: 2, year: 2026, title: "走马上任" },
};

describe("parseIngestCreate", () => {
  it("parses a movie request", () => {
    expect(parseIngestCreate(movieBody)).toEqual({
      requestId: "usapi-20261106-8f3c2a",
      tmdbId: 278,
      mediaType: "movie",
      seasonNumber: null,
      year: 1994,
      title: "肖申克的救赎",
      quality: "best",
      acquisition: "auto",
    });
  });

  it("parses a series request and defaults an unknown quality to best", () => {
    const parsed = parseIngestCreate({ ...seriesBody, options: { quality: "8k" } });
    expect(parsed.seasonNumber).toBe(2);
    expect(parsed.quality).toBe("best");
    expect(parsed.acquisition).toBe("auto");
  });

  it("accepts explicit acquisition modes and rejects unknown ones", () => {
    expect(
      parseIngestCreate({ ...seriesBody, options: { acquisition: "wait_complete" } }).acquisition,
    ).toBe("wait_complete");
    expect(
      parseIngestCreate({ ...seriesBody, options: { acquisition: "track_ongoing" } }).acquisition,
    ).toBe("track_ongoing");
    expect(() =>
      parseIngestCreate({ ...seriesBody, options: { acquisition: "weekly" } }),
    ).toThrow(IngestRequestError);
  });

  it("rejects a missing request_id", () => {
    expect(() => parseIngestCreate({ ...movieBody, request_id: "" })).toThrow(IngestRequestError);
  });

  it("rejects a series without a season number", () => {
    const { season_number: _season, ...media } = seriesBody.media;
    expect(() => parseIngestCreate({ ...seriesBody, media })).toThrow(IngestRequestError);
  });

  it("rejects an unsupported media type", () => {
    expect(() =>
      parseIngestCreate({ ...movieBody, media: { ...movieBody.media, type: "anime" } }),
    ).toThrow(IngestRequestError);
  });

  it("rejects a non-numeric tmdb id", () => {
    expect(() =>
      parseIngestCreate({ ...movieBody, media: { ...movieBody.media, tmdb_id: "tt0111161" } }),
    ).toThrow(IngestRequestError);
  });
});

describe("taskErrorForCreate", () => {
  it("maps a TMDB 404 to a non-retryable not-found code", () => {
    expect(taskErrorForCreate(new TmdbNotFoundError("TMDB returned HTTP 404 for movie/999999999"), "movie")).toMatchObject({
      code: "MEDIA_NOT_FOUND",
      retryable: false,
    });
    expect(taskErrorForCreate(new TmdbNotFoundError("TMDB returned HTTP 404 for tv/1/season/99"), "series")).toMatchObject({
      code: "SEASON_NOT_FOUND",
      retryable: false,
    });
  });

  it("maps transport and TMDB-side failures to the retryable TEMPORARY_FAILURE", () => {
    expect(taskErrorForCreate(new TypeError("fetch failed"), "movie")).toMatchObject({
      code: "TEMPORARY_FAILURE",
      retryable: true,
    });
    expect(taskErrorForCreate(new TmdbHttpError("TMDB HTTP 503", 503), "movie")).toMatchObject({
      code: "TEMPORARY_FAILURE",
      retryable: true,
    });
  });
});
