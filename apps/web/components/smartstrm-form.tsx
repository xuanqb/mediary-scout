"use client";

import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, LoaderCircle } from "lucide-react";
import type { SmartStrmConfig, SmartStrmDelivery } from "../lib/smartstrm-webhook";
import { saveSmartStrmConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";

/** The external SmartStrm instance a landed run pokes to generate .strm files.
 *  One global address; per-drive SmartStrm task names live on each drive card. */
export function SmartStrmForm({
  initial,
  authorizationSet,
  openlistPasswordSet,
  deliveries,
}: {
  initial: SmartStrmConfig;
  authorizationSet: boolean;
  openlistPasswordSet: boolean;
  deliveries: SmartStrmDelivery[];
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [url, setUrl] = useState(initial.url);
  const [authorization, setAuthorization] = useState("");
  const [openlistUrl, setOpenlistUrl] = useState(initial.openlistUrl);
  const [openlistUsername, setOpenlistUsername] = useState(initial.openlistUsername);
  const [openlistPassword, setOpenlistPassword] = useState("");
  const [quietSeconds, setQuietSeconds] = useState(String(initial.quietSeconds));
  const [maxWaitSeconds, setMaxWaitSeconds] = useState(String(initial.maxWaitSeconds));
  const [retries, setRetries] = useState(String(initial.retries));
  const [incremental, setIncremental] = useState(initial.incremental);
  const [dirTimeCheck, setDirTimeCheck] = useState(initial.dirTimeCheck);
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);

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
              quietSeconds: Number(quietSeconds),
              maxWaitSeconds: Number(maxWaitSeconds),
              retries: Number(retries),
              incremental,
              dirTimeCheck,
              delaySeconds: initial.delaySeconds,
              embyRefreshSeconds: initial.embyRefreshSeconds,
              openlistUrl,
              openlistUsername,
              openlistPassword,
            },
          }),
        (message) => flash(`❌ ${message}`),
      );
      if (!r.ok) return;
      if (r.value.success) {
        setAuthorization("");
        setOpenlistPassword("");
        flash("✅ 已保存");
        router.refresh();
      } else {
        flash(`❌ ${r.value.message ?? "保存失败"}`);
      }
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
      <div className="push-field">
        <label className="push-label">OpenList 地址（可选 · 触发前刷新目录缓存）</label>
        <input
          type="text"
          className="setting-control"
          value={openlistUrl}
          onChange={(event) => setOpenlistUrl(event.target.value)}
          placeholder="形如 http://host:5244；留空则不刷新"
          aria-label="OpenList 地址"
        />
      </div>
      <div className="push-field">
        <label className="push-label">OpenList 用户名</label>
        <input
          type="text"
          className="setting-control"
          value={openlistUsername}
          onChange={(event) => setOpenlistUsername(event.target.value)}
          placeholder="需要目标路径的读写权限（刷新目录要求写权限）"
          aria-label="OpenList 用户名"
          autoComplete="off"
        />
      </div>
      <div className="push-field">
        <label className="push-label">OpenList 密码</label>
        <input
          type="password"
          className="setting-control"
          value={openlistPassword}
          onChange={(event) => setOpenlistPassword(event.target.value)}
          placeholder={openlistPasswordSet ? "已设置（留空保持不变）" : "OpenList 登录密码"}
          aria-label="OpenList 密码"
          autoComplete="off"
        />
      </div>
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
        {note ? <span className="panel-note">{note}</span> : null}
      </div>
      <p className="panel-note">
        这里是唯一的 SmartStrm 地址；每块网盘用哪个 SmartStrm 任务名在网盘卡的「媒体库目录」里配置（留空用
        「挂载前缀_分类目录名」）。只对勾选了「触发 SmartStrm 自动入库」的网盘生效；挂载前缀留空表示该盘在
        SmartStrm 里挂在根目录。投递成功后会自动再扫一次 Emby 库（默认延迟{" "}
        {initial.embyRefreshSeconds} 秒），否则 .strm 生成了 Emby 也不知道。
        SmartStrm 任务走 OpenList 驱动时请填上面的 OpenList 地址与账号：巡影直连网盘落盘，
        OpenList 的目录缓存（过期时间可能设得很长）看不到新文件，每次触发前会沿
        「挂载前缀 → 影视 → 分类 → 标题目录」逐级强制刷新缓存，刷新失败会按投递失败重试。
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
