# SmartStrm / OpenList 外部契约笔记（2026-12-18）

> 记录「代码里查不到、只能查外部文档/源码」的事实，避免每次重新网页调研。
> 核对日期 2026-12-18；SmartStrm 闭源，只记录官方文档/更新日志明确写的；OpenList 对照一手源码（OpenListTeam/OpenList `main`）。
>
> **引用外部文档下结论时的口径**：结论要带清楚适用事件/上下文（见下方「刷新只保证哪些事件」），文档没承诺的按「未验证」处理。

## SmartStrm Webhook（`a_task`）

- 文档：<https://smartstrm.github.io/settings/webhook>；FAQ：<https://smartstrm.github.io/help/faq>；更新日志：<https://github.com/Cp0204/SmartStrm/blob/main/VERSION.md>
- 唯一全局地址：`http://host:8024/webhook/<token>`（系统设置 → Webhook，token 可重置）。
- 开发者接口只有 `a_task`；任务名必须是 SmartStrm 里已存在的任务，**没有任务列表查询接口**（管理端未公开）。
- 请求体字段：

| 字段 | 说明 |
|---|---|
| `event` | 固定 `a_task` |
| `task.name` | 已存在的任务名（仅单个） |
| `task.storage_path` | 可选，必须是该任务的路径或其子路径 |
| `task.dir_time_check` | 可选，启用目录时间检查 |
| `task.incremental` | 可选，增量生成 |
| `task.keep_local_asset` | 可选 |
| `task.plugins` | 可选，插件参数字典 |
| `delay` | 可选，延迟执行秒数 |
| `debounce` | 可选，同任务同路径防抖秒数（v0.5.1 新增） |
| `strm` | 可选，STRM 设置字典 |

- 成功判定（对齐 USAPI `SupportAlistStrm`）：HTTP 2xx **且** JSON `code` 为缺省/null/0/200；2xx 但非 JSON 视为失败。
- FAQ 已知坑：新存入文件不生成，先关「目录时间检查」（深层子目录变化不会改上层目录 mtime，增量索引下不去）。

## 刷新只保证哪些事件

- 「SmartStrm 会使 OpenList 强制刷新目录，无需再用 alist 插件刷新」这句话写在 **QAS / CloudSaver / 网页转存**联动小节里（这些事件带网盘类型、保存路径与 `xlist_path_fix` 路径映射，如 `qas_strm`、`cs_strm`、`web_save`）。
- 更新日志 v0.0.9：「优化 OpenList 目录刷新逻辑，解决新转存目标路径获取失败问题」——同样是**转存路径反查任务**场景。
- **`a_task` 没有路径映射字段，官方文档没有承诺它扫描时会带 `refresh=true` 刷 OpenList 目录缓存。** SmartStrm 任务只接 OpenList 驱动时，调用方需要自己先刷（本仓库在 `apps/web/lib/smartstrm-webhook.ts` 的 `flushDueSmartStrmWebhooks` 里做）。

## OpenList API（源码核对）

- 登录：`POST /api/auth/login`，body `{username, password}`（明文，服务端做 StaticHash）→ `{code:200, data:{token}}`；`/api/auth/login/hash` 接收已哈希密码。
- 鉴权：`Authorization: <token>`（直接放 token，无 `Bearer ` 前缀）。
- 列目录：`POST /api/fs/list`，body `{path, password, page, per_page, refresh}`；成功 `{code:200, data:{content,total,...}}`。
  - `refresh: true`：跳过 OpenList 目录缓存（`Cache.dirCache`）直接调驱动重列，并把新结果写回缓存（TTL = 存储的 `CacheExpiration`，用户可能设成几个月）。
  - **`refresh` 要求对目标路径有写权限**，否则 403 `Refresh without permission`（只读/guest 账号不行）。
  - `dirCache` 默认 5 分钟，但实际 TTL 取存储配置 `CacheExpiration` / `CustomCachePolicies`。
- **必须自顶向下刷新**：`fs.List(path, refresh=true)` 内部先 `Get` 目标目录对象，而 `Get` 用**父目录的 `dirCache`** 按名字查找；父目录缓存陈旧时找不到新建的子目录（直接刷子目录会 `object not found`）。所以顺序是：挂载前缀（存储根）→ 媒体根目录 → 分类目录 → 标题目录。
- `fs/get` 没有 `refresh` 参数；`fs/dirs` 也不刷新。
- 夸克驱动（`drivers/quark_uc`）：`List(ctx, dir)` 按 `dir.GetID()` 取文件，无自己的路径缓存；路径解析依赖 OpenList 层。

## 本仓库对应位置

- 实现：`apps/web/lib/smartstrm-webhook.ts`（`openListRefreshPaths` / `refreshOpenListForStoragePath` / `flushDueSmartStrmWebhooks`）。
- 决策：`docs/adr/0002-smartstrm-per-directory-debounce.md`（2026-12-18 修订）。
- 术语：`GLOSSARY.md`「OpenList 目录缓存刷新」。
