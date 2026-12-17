"use client";

import { LoaderCircle, Sparkles, X } from "lucide-react";
import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { cancelSeasonWashAction, requestSeasonWashAction } from "../app/actions";
import { runAction } from "../lib/run-action";

export interface SeasonWashBadgeView {
  stage: "waiting" | "pending";
  washedCount: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
}

/**
 * 洗版 (ADR 0004) control on a season row: 「洗版」/「等完结洗版」 to register,
 * 「取消洗版」 while registered; the badge reads 洗版中 · 等完结（已播 X/Y 集） or
 * 洗版中 · 待替换. Never rendered for movies (a movie has no seasons).
 */
export function SeasonWashButton({
  tmdbId,
  seasonNumber,
  storageId,
  tracked,
  wash,
  blockedHint = null,
}: {
  tmdbId: number;
  seasonNumber: number;
  storageId: string | undefined;
  tracked: boolean;
  wash: SeasonWashBadgeView | null;
  /** Pending 换源 message/待换集: registering a wash is refused until handled. */
  blockedHint?: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState<string | null>(null);

  if (wash) {
    return (
      <span className="season-wash season-wash-active">
        <button
          type="button"
          className="season-wash-button is-ghost"
          disabled={pending}
          onClick={() => {
            startTransition(async () => {
              const r = await runAction(
                () => cancelSeasonWashAction({ tmdbId, seasonNumber, storageId }),
                () => setNotice("取消洗版失败，请稍后重试。"),
              );
              if (r.ok) {
                setNotice(r.value.message);
                router.refresh();
              }
            });
          }}
        >
          {pending ? <LoaderCircle size={12} className="spin" aria-hidden /> : <X size={12} aria-hidden />}
          取消洗版
        </button>
        {notice ? <span className="season-wash-hint">{notice}</span> : null}
      </span>
    );
  }

  const disabled = pending || blockedHint !== null;
  return (
    <span className="season-wash">
      <button
        type="button"
        className="season-wash-button"
        disabled={disabled}
        title={blockedHint ?? (tracked ? "等全季播完后整季换新（旧文件保留）" : "追踪本季，等全季播完后整季获取并替换")}
        onClick={() => {
          startTransition(async () => {
            const r = await runAction(
              () => requestSeasonWashAction({ tmdbId, seasonNumber, storageId }),
              () => setNotice("登记洗版失败，请稍后重试。"),
            );
            if (r.ok) {
              setNotice(r.value.message);
              if (r.value.status === "queued") {
                router.refresh();
              }
            }
          });
        }}
      >
        {pending ? <LoaderCircle size={12} className="spin" aria-hidden /> : <Sparkles size={12} aria-hidden />}
        {tracked ? "洗版" : `等完结洗版第 ${seasonNumber} 季`}
      </button>
      {notice ? <span className="season-wash-hint">{notice}</span> : null}
    </span>
  );
}
