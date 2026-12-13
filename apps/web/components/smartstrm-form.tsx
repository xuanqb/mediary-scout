"use client";

import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, LoaderCircle, Send } from "lucide-react";
import type { SmartStrmConfig, SmartStrmDelivery } from "../lib/smartstrm-webhook";
import { saveSmartStrmConfigAction, testSmartStrmWebhookAction } from "../app/actions";
import { runAction } from "../lib/run-action";

const TASK_FIELDS: Array<{ key: keyof SmartStrmConfig["taskNames"]; label: string }> = [
  { key: "movies", label: "电影任务名" },
  { key: "tv", label: "电视剧任务名" },
  { key: "variety", label: "综艺任务名" },
  { key: "anime", label: "动漫任务名" },
];

/** The external SmartStrm instance a landed run pokes to generate .strm files.
 *  Only drives with a SmartStrm mount prefix take part (see the drive card). */
export function SmartStrmForm({
  initial,
  authorizationSet,
  deliveries,
}: {
  initial: SmartStrmConfig;
  authorizationSet: boolean;
  deliveries: SmartStrmDelivery[];
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [url, setUrl] = useState(initial.url);
  const [authorization, setAuthorization] = useState("");
  const [taskNames, setTaskNames] = useState(initial.taskNames);
  const [quietSeconds, setQuietSeconds] = useState(String(initial.quietSeconds));
  const [maxWaitSeconds, setMaxWaitSeconds] = useState(String(initial.maxWaitSeconds));
  const [retries, setRetries] = useState(String(initial.retries));
  const [incremental, setIncremental] = useState(initial.incremental);
  const [dirTimeCheck, setDirTimeCheck] = useState(initial.dirTimeCheck);
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  // The test send is NOT a dry run: it makes SmartStrm scan the whole movie
  // folder. Two clicks, so nobody discovers that after the fact.
  const [confirmTest, setConfirmTest] = useState(false);

  const flash = (message: string) => {
    setNote(message);
    setTimeout(() => setNote(null), 5000);
  };

  const save = () => {
    startTransition(async () => {
      const r = await runAction(
        () =>
          saveSmartStrmConfigAction({
            config: {
              enabled,
              url,
              authorization,
              taskNames,
              quietSeconds: Number(quietSeconds),
              maxWaitSeconds: Number(maxWaitSeconds),
              retries: Number(retries),
              incremental,
              dirTimeCheck,
              delaySeconds: initial.delaySeconds,
              embyRefreshSeconds: initial.embyRefreshSeconds,
            },
          }),
        (message) => flash(`❌ ${message}`),
      );
      if (!r.ok) return;
      if (r.value.success) {
        setAuthorization("");
        flash("✅ 已保存");
        router.refresh();
      } else {
        flash(`❌ ${r.value.message ?? "保存失败"}`);
      }
    });
  };

  const test = () => {
    if (!confirmTest) {
      setConfirmTest(true);
      flash("⚠️ 测试发送会真的让 SmartStrm 扫描该盘的「电影」目录，再点一次确认");
      return;
    }
    setConfirmTest(false);
    startTransition(async () => {
      const r = await runAction(
        () =>
          testSmartStrmWebhookAction({
            url,
            authorization,
            taskName: taskNames.movies || "测试",
          }),
        (message) => flash(`❌ ${message}`),
      );
      if (!r.ok) return;
      flash(r.value.success ? `✅ 已发送 · ${r.value.message ?? ""}` : `❌ ${r.value.message ?? "发送失败"}`);
    });
  };

  return (
    <div className="push-form">
      <div className="push-field">
        <label className="push-label" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            aria-label="启用 SmartStrm 自动入库"
          />
          启用自动入库（新落盘后触发 SmartStrm 生成 .strm）
        </label>
      </div>
      <div className="push-field">
        <label className="push-label">SmartStrm Webhook 地址</label>
        <input
          type="text"
          className="setting-control"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="形如 http://host:port/webhook/<token>"
          aria-label="SmartStrm Webhook 地址"
        />
      </div>
      <div className="push-field">
        <label className="push-label">authorization 请求头（可选）</label>
        <input
          type="password"
          className="setting-control"
          value={authorization}
          onChange={(event) => setAuthorization(event.target.value)}
          placeholder={authorizationSet ? "已设置（留空保持不变）" : "形如 Bearer xxx；网关不校验就留空"}
          aria-label="SmartStrm authorization 头"
          autoComplete="off"
        />
      </div>
      {TASK_FIELDS.map((field) => (
        <div className="push-field" key={field.key}>
          <label className="push-label">{field.label}</label>
          <input
            type="text"
            className="setting-control"
            value={taskNames[field.key]}
            placeholder="留空则该分类不触发"
            onChange={(event) =>
              setTaskNames((previous) => ({ ...previous, [field.key]: event.target.value }))
            }
            aria-label={field.label}
          />
        </div>
      ))}
      <div className="push-field">
        <label className="push-label">合并窗口（秒）· 同一目录多次落盘合并成一次扫描</label>
        <div className="setting-row">
          <input
            type="number"
            min={1}
            className="setting-control"
            value={quietSeconds}
            onChange={(event) => setQuietSeconds(event.target.value)}
            aria-label="合并窗口秒数"
          />
          <input
            type="number"
            min={1}
            className="setting-control"
            value={maxWaitSeconds}
            onChange={(event) => setMaxWaitSeconds(event.target.value)}
            aria-label="最长等待秒数"
          />
          <input
            type="number"
            min={0}
            className="setting-control"
            value={retries}
            onChange={(event) => setRetries(event.target.value)}
            aria-label="失败重试次数"
          />
        </div>
        <p className="panel-note">依次为：静默窗口 / 最长等待 / 失败重试次数。</p>
      </div>
      <div className="push-field">
        <label className="push-label" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <input
            type="checkbox"
            checked={incremental}
            onChange={(event) => setIncremental(event.target.checked)}
            aria-label="增量扫描"
          />
          增量扫描（incremental）
          <input
            type="checkbox"
            checked={dirTimeCheck}
            onChange={(event) => setDirTimeCheck(event.target.checked)}
            aria-label="按目录时间检查"
            style={{ marginLeft: 12 }}
          />
          按目录时间检查（dir_time_check）
        </label>
      </div>
      <div className="service-actions">
        <button type="button" className="primary-button" disabled={isPending} onClick={save}>
          {isPending ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : (
            <Check size={14} aria-hidden />
          )}
          保存
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={isPending}
          onClick={test}
        >
          <Send size={14} aria-hidden />
          {confirmTest ? "确认：会真的扫描电影目录" : "测试发送"}
        </button>
        {note ? <span className="panel-note">{note}</span> : null}
      </div>
      <p className="panel-note">
        只对在网盘卡「媒体库目录」里勾选了「触发 SmartStrm 自动入库」的网盘生效；挂载前缀留空表示该盘在
        SmartStrm 里挂在根目录。投递成功后会自动再扫一次 Emby 库（默认延迟{" "}
        {initial.embyRefreshSeconds} 秒），否则 .strm 生成了 Emby 也不知道。
      </p>
      <div className="push-field">
        <label className="push-label">最近投递</label>
        {deliveries.length === 0 ? (
          <p className="panel-note" style={{ margin: 0 }}>
            还没有投递记录。任务名写错、地址不通都会在这里留下 ❌。
          </p>
        ) : (
          <ul className="panel-note" style={{ margin: 0, paddingLeft: 18 }}>
            {deliveries.slice(0, 8).map((delivery) => (
              <li
                key={delivery.id}
                className={delivery.status === "failed" ? "tone-amber-text" : undefined}
              >
                {delivery.status === "sent" ? "✅" : "❌"} {delivery.at.slice(5, 16).replace("T", " ")} ·{" "}
                {delivery.taskName} · {delivery.storagePath}
                {delivery.detail ? ` · ${delivery.detail}` : ""}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
