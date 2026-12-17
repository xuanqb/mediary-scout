"use client";

import { Fragment, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, LoaderCircle, Send } from "lucide-react";
import type { LibraryCategory } from "@media-track/workflow";
import {
  CATEGORY_DIR_KEY,
  DEFAULT_LIBRARY_DIR_NAMES,
  deriveSmartStrmTaskName,
  type LibraryDirNames,
} from "../lib/smartstrm-task-name";
import { saveDriveLibraryDirsAction, testSmartStrmWebhookAction } from "../app/actions";
import { runAction } from "../lib/run-action";

type TextDirField = "rootName" | "moviesName" | "tvName" | "varietyName" | "animeName" | "mountPrefix";

const TOP_FIELDS: Array<{ key: "rootName" | "mountPrefix"; label: string; fallback: string }> = [
  { key: "rootName", label: "媒体库根目录（可多级）", fallback: "影视 或 影音/影视" },
  { key: "mountPrefix", label: "SmartStrm 挂载前缀（留空 = 盘根目录）", fallback: "/quark" },
];

const CATEGORY_ROWS: Array<{
  category: LibraryCategory;
  label: string;
  dirKey: (typeof CATEGORY_DIR_KEY)[LibraryCategory];
  dirFallback: string;
}> = [
  { category: "movies", label: "电影", dirKey: "moviesName", dirFallback: DEFAULT_LIBRARY_DIR_NAMES.moviesName },
  { category: "tv", label: "电视剧", dirKey: "tvName", dirFallback: DEFAULT_LIBRARY_DIR_NAMES.tvName },
  { category: "variety", label: "综艺", dirKey: "varietyName", dirFallback: DEFAULT_LIBRARY_DIR_NAMES.varietyName },
  { category: "anime", label: "动漫", dirKey: "animeName", dirFallback: DEFAULT_LIBRARY_DIR_NAMES.animeName },
];

/** Per-drive media tree layout, SmartStrm trigger switch and per-shelf task
 *  names (blank → derived default `挂载前缀_分类目录名`). Values are single
 *  directory names; blank keeps the built-in default. Saving only resolves/
 *  creates dirs when a directory name or mount prefix changed — old tracked
 *  seasons keep pointing at their existing directories. */
export function DriveLibraryDirsForm({
  storageId,
  initial,
}: {
  storageId: string;
  initial: LibraryDirNames;
}) {
  const router = useRouter();
  const [values, setValues] = useState<Record<TextDirField, string>>(() => ({
    rootName: initial.rootName ?? "",
    moviesName: initial.moviesName ?? "",
    tvName: initial.tvName ?? "",
    varietyName: initial.varietyName ?? "",
    animeName: initial.animeName ?? "",
    mountPrefix: initial.mountPrefix ?? "",
  }));
  const [taskNames, setTaskNames] = useState<Record<LibraryCategory, string>>(() => ({
    movies: initial.taskNames?.movies ?? "",
    tv: initial.taskNames?.tv ?? "",
    variety: initial.taskNames?.variety ?? "",
    anime: initial.taskNames?.anime ?? "",
  }));
  const [smartStrm, setSmartStrm] = useState(initial.smartStrm === true);
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  const [confirmTest, setConfirmTest] = useState(false);

  const derivedTaskName = (row: (typeof CATEGORY_ROWS)[number]) =>
    deriveSmartStrmTaskName(values.mountPrefix, values[row.dirKey]?.trim() || row.dirFallback);

  const save = () => {
    startTransition(async () => {
      const r = await runAction(
        () =>
          saveDriveLibraryDirsAction({
            storageId,
            dirs: {
              ...values,
              smartStrm,
              taskNames: {
                movies: taskNames.movies.trim(),
                tv: taskNames.tv.trim(),
                variety: taskNames.variety.trim(),
                anime: taskNames.anime.trim(),
              },
            },
          }),
        (message) => setNote(`❌ ${message}`),
      );
      if (!r.ok) return;
      if (r.value.success) {
        setNote("✅ 已保存");
        router.refresh();
      } else {
        setNote(`❌ ${r.value.message ?? "保存失败"}`);
      }
      setTimeout(() => setNote(null), 4000);
    });
  };

  // Real a_task: SmartStrm will actually scan the saved 电影 folder for this
  // drive. Two clicks, so nobody discovers that after the fact.
  const test = () => {
    if (!confirmTest) {
      setConfirmTest(true);
      setNote("⚠️ 测试发送会真的让 SmartStrm 扫描该盘的「电影」目录（使用已保存的地址与任务名），再点一次确认");
      return;
    }
    setConfirmTest(false);
    startTransition(async () => {
      const r = await runAction(
        () => testSmartStrmWebhookAction({ storageId }),
        (message) => setNote(`❌ ${message}`),
      );
      if (!r.ok) return;
      setNote(
        r.value.success ? `✅ 已发送 · ${r.value.message ?? ""}` : `❌ ${r.value.message ?? "发送失败"}`,
      );
    });
  };

  return (
    <details className="drive-library-dirs">
      <summary>媒体库目录</summary>
      <div className="push-form">
        {TOP_FIELDS.map((field) => (
          <div className="push-field" key={field.key}>
            <label className="push-label">{field.label}</label>
            <input
              type="text"
              className="setting-control"
              value={values[field.key] ?? ""}
              placeholder={field.fallback}
              onChange={(event) =>
                setValues((previous) => ({ ...previous, [field.key]: event.target.value }))
              }
              aria-label={field.label}
            />
          </div>
        ))}
        <div className="push-field">
          <label className="push-label" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={smartStrm}
              onChange={(event) => setSmartStrm(event.target.checked)}
              aria-label="触发 SmartStrm 自动入库"
            />
            触发 SmartStrm 自动入库（落盘后生成 .strm）
          </label>
        </div>
        <div className="drive-category-fields">
          <span className="drive-category-head" aria-hidden />
          <span className="drive-category-head">分类目录名</span>
          <span className="drive-category-head">SmartStrm 任务名（留空用默认）</span>
          {CATEGORY_ROWS.map((row) => {
            const derived = derivedTaskName(row);
            return (
              <Fragment key={row.category}>
                <span className="drive-category-name">{row.label}</span>
                <input
                  type="text"
                  className="setting-control"
                  value={values[row.dirKey] ?? ""}
                  placeholder={row.dirFallback}
                  onChange={(event) =>
                    setValues((previous) => ({ ...previous, [row.dirKey]: event.target.value }))
                  }
                  aria-label={`${row.label}目录名`}
                />
                <input
                  type="text"
                  className="setting-control"
                  value={taskNames[row.category]}
                  placeholder={derived}
                  onChange={(event) =>
                    setTaskNames((previous) => ({ ...previous, [row.category]: event.target.value }))
                  }
                  aria-label={`${row.label} SmartStrm 任务名（留空使用 ${derived}）`}
                  title={`留空使用默认任务名：${derived}`}
                />
              </Fragment>
            );
          })}
        </div>
        <div className="service-actions">
          <button type="button" className="primary-button" disabled={isPending} onClick={save}>
            {isPending ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <Check size={14} aria-hidden />
            )}
            保存目录
          </button>
          <button type="button" className="secondary-button" disabled={isPending} onClick={test}>
            <Send size={14} aria-hidden />
            {confirmTest ? "确认：会真的扫描电影目录" : "测试发送（电影）"}
          </button>
        </div>
        <p className="panel-note">
          路径形如「根目录/分类」；根目录可填多级，如「影音/影视」，程序会逐级创建；
          分类目录仍是单层。留空使用默认值。已入库的旧剧集不会被移动。
          挂载前缀是这块盘在 SmartStrm（AList）里的挂载点，只用于拼自动入库的路径，
          留空表示它挂在根目录。SmartStrm 任务名留空使用默认的「挂载前缀_分类目录名」，
          填了则覆盖；改挂载前缀或分类目录名时，仍是默认值的任务名会自动跟着变。
          测试发送使用已保存的地址、目录与任务名。
        </p>
        {note ? <p className="panel-note">{note}</p> : null}
      </div>
    </details>
  );
}
