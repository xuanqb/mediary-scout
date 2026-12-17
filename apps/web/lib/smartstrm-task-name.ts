import type { LibraryCategory } from "@media-track/workflow";

/**
 * Per-drive media tree layout and SmartStrm task-name rules. Client-safe (no
 * server imports) so the drive settings form can render the derived default
 * placeholder live while typing the mount prefix / shelf directory names.
 */

export const LIBRARY_CATEGORIES: readonly LibraryCategory[] = [
  "movies",
  "tv",
  "variety",
  "anime",
];

export const CATEGORY_DIR_KEY = {
  movies: "moviesName",
  tv: "tvName",
  variety: "varietyName",
  anime: "animeName",
} as const;

/** The four-shelf names used when a drive has no custom layout. */
export const DEFAULT_LIBRARY_DIR_NAMES = {
  rootName: "影视",
  moviesName: "电影",
  tvName: "电视剧",
  varietyName: "综艺",
  animeName: "动漫",
} as const;

/** Explicit SmartStrm task names per shelf; blank/absent → derived default. */
export type SmartStrmTaskNames = Partial<Record<LibraryCategory, string>>;

/** Per-drive media tree layout, persisted in `payload.libraryDirs`. Blank names
 *  fall back to the defaults (影视 / 电影 / 电视剧 / 综艺 / 动漫). */
export interface LibraryDirNames {
  rootName?: string;
  moviesName?: string;
  tvName?: string;
  varietyName?: string;
  animeName?: string;
  /** Where this drive is mounted inside SmartStrm (e.g. `/quark`). Blank → the
   *  drive's root (some AList setups mount at `/`). Only used to build paths. */
  mountPrefix?: string;
  /** Whether this drive's landings trigger SmartStrm. Absent/false → never. */
  smartStrm?: boolean;
  /** Explicit SmartStrm task name overrides per shelf. Blank → derived default. */
  taskNames?: SmartStrmTaskNames;
}

export function categoryDirNameOf(names: LibraryDirNames, category: LibraryCategory): string {
  const key = CATEGORY_DIR_KEY[category];
  return names[key]?.trim() || DEFAULT_LIBRARY_DIR_NAMES[key];
}

/** Default SmartStrm task name: `<挂载前缀>_<分类目录名>` (e.g. `quark_电影`).
 *  A blank mount prefix (drive mounted at the root) yields just the shelf name. */
export function deriveSmartStrmTaskName(
  mountPrefix: string | undefined,
  categoryDirName: string,
): string {
  const prefix = (mountPrefix ?? "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/+/g, "_");
  return prefix ? `${prefix}_${categoryDirName}` : categoryDirName;
}

/** The task name actually sent to SmartStrm for this drive × shelf: the saved
 *  override if present, otherwise the derived default. */
export function effectiveSmartStrmTaskName(
  names: LibraryDirNames,
  category: LibraryCategory,
): string {
  const explicit = names.taskNames?.[category]?.trim();
  if (explicit) return explicit;
  return deriveSmartStrmTaskName(names.mountPrefix, categoryDirNameOf(names, category));
}

export function libraryDirNamesFromPayload(payload: unknown): LibraryDirNames {
  const raw = (payload as { libraryDirs?: unknown } | null)?.libraryDirs;
  if (!raw || typeof raw !== "object") return {};
  const source = raw as Record<string, unknown>;
  const names: LibraryDirNames = {};
  for (const key of [
    "rootName",
    "moviesName",
    "tvName",
    "varietyName",
    "animeName",
    "mountPrefix",
  ] as const) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) names[key] = value.trim();
  }
  if (source.smartStrm === true) names.smartStrm = true;
  const taskRaw = source.taskNames;
  if (taskRaw && typeof taskRaw === "object") {
    const taskNames: SmartStrmTaskNames = {};
    for (const category of LIBRARY_CATEGORIES) {
      const value = (taskRaw as Record<string, unknown>)[category];
      if (typeof value === "string" && value.trim()) taskNames[category] = value.trim();
    }
    if (Object.keys(taskNames).length > 0) names.taskNames = taskNames;
  }
  return names;
}

export function withLibraryDirNames(payload: unknown, names: LibraryDirNames): unknown {
  const base = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  return { ...base, libraryDirs: names };
}
