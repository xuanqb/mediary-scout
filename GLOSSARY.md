# Glossary

## 媒体与库

**MediaTitle**：
一部电影、电视剧或动漫的持久身份，通常由 TMDB ID 确定。
_Avoid_: 媒体条目、影片记录

**MediaType**：
内容的 TMDB 语义类型：`movie`、`tv`、`anime`。它决定搜索与获取判断，不直接决定落盘货架。
_Avoid_: 分类、库类型

**LibraryCategory**：
媒体在网盘与 Emby 中的货架分类：电影、电视剧、综艺、动漫。一个 `MediaType` 为 `tv` 的作品可以是电视剧，也可以是综艺。
_Avoid_: 媒体类型、盘目录

**TrackedSeason**：
持续追踪与覆盖判断的单元，属于某个账户，而不是某块网盘。
_Avoid_: 订阅、任务

**全季播完（Fully Aired）**：
该季每一集都已到播出日；TMDB 口径下为已播集数追平总集数（且总集数大于 0）。它是洗版的触发条件，不等于「全部已获取」。
_Avoid_: 完结、completed

**Obtained**：
某一集或某部电影已经在**本系统追踪的网盘**中被验证为真实存在。它带有网盘归属。
_Avoid_: 已入库、已下载

**AvailableInEmby**：
媒体已经在 Emby 的任意媒体库中存在。它满足覆盖判断并阻止再次搜索，但**不是** `Obtained`，也不产生网盘副本记录。
_Avoid_: 已获取、Emby 已下载

**Covered（覆盖）**：
获取范围内某一集已有归属：网盘 `Obtained` 或 Emby `AvailableInEmby` 之一。它决定缺集与完结判断，不等于 `Obtained`。
_Avoid_: 已获取、已入库

**已完结（Completed）**：
`TrackedSeason` 的生命周期终点：该季全季播完且订阅范围内每一集都 Covered；不再被巡检追踪。
_Avoid_: 完结（易与全季播完混淆）

**DriveLibraryRoot**：
某块已连接网盘上，某一 `LibraryCategory` 的根路径。不同网盘可以配置不同的根路径。
_Avoid_: 保存目录、下载路径

**Unsupported Storage**：
品牌已不再受支持的已连接网盘。它被冻结并隐藏，不再参与获取，但历史记录保留。
_Avoid_: 已删除网盘、失效网盘

## 命名与识别

**Episode Key（集号键）**：
一集在文件名中的规范身份，形如 `S01E199`，由 agent 对资源的判断映射到 `TrackedSeason` 的季与集。
_Avoid_: 集数、集号片段

**Parseable Name（可解析名）**：
单看文件名就能恢复出 `Episode Key` 的名字；Emby 与 MoviePilot 不依赖目录上下文也能识别。
_Avoid_: 原文件名、合法文件名

**Library Filename（库文件名）**：
按库命名模板渲染出的最终视频文件名，例如 `凡人修仙传 - S01E199 - 第 199 集 - 2160p.mp4`；它必须包含 `Episode Key`。
_Avoid_: 规范名、重命名结果

**Canonical Rename（规范改名）**：
把本次落盘的非电影视频改成 `Library Filename` 的过程；既有文件与电影不在其列。
_Avoid_: 视频重命名、文件整理

## 搜索与候选

**Candidate Note（候选备注）**：
搜索源随候选下发的自由文本，补充标题无法表达的覆盖范围、字幕语言、发布组等信息。它是候选的说明，不是候选的身份，系统不做结构化解析。
_Avoid_: 集号、结构化集信息、副标题

## 洗版

**洗版（Wash）**：
对某一季的一次整季重取：登记后等该季全季播完，再把覆盖范围内每一集换成新资源；尚无文件的集在播完后一并获取。它是季级的一次性请求，区别于用户投诉驱动的换源。
_Avoid_: 换源、重下、替换

**洗版中**：
已登记洗版、尚未完成的季的状态：等完结期间该季完全静止、不参与普通获取；已全季播完的季登记后立即入队执行，等待中的季由巡检在全季播完后触发，失败后每轮巡检继续尝试，直到覆盖范围内每一集都换到新文件或用户取消洗版。
_Avoid_: 洗版任务、待洗

## 获取策略

**获取策略（Acquisition Policy）**：
入库请求为某一季选择的取得行为：等完结洗版（`wait_complete`）或正常追更（`track_ongoing`）。缺省按该季的货架分类决定：电视剧货架默认等完结洗版；综艺货架（含纪录片、新闻、真人秀、脱口秀）与动漫货架默认正常追更。请求可显式指定覆盖默认；它是请求级选择，不是季的持久状态。
_Avoid_: 模式、获取方式、订阅策略

**正常追更（Track Ongoing）**：
按常规巡检持续追踪该季，新集播出后逐集补齐缺集，不等待全季播完；与等完结洗版相对。
_Avoid_: 追更模式、订阅、轮询

## 工作流与通知

**WorkflowRun**：
一次获取、初始化或巡检的持久执行记录，具有明确的状态与审计事件。
_Avoid_: 任务、作业

**Patrol**：
按计划触发的一轮巡检，会入队若干 `type3_monitor` 运行；它不是一种独立的工作流类型。
_Avoid_: 定时任务、监控

**Notification**：
面向人的推送消息，例如企业微信群机器人。
_Avoid_: Webhook、事件

**SmartStrm Trigger（自动入库触发）**：
某块网盘上的 `Landed` 事实所触发的对外调用：按该盘的挂载前缀与媒体目录拼出标题文件夹路径，用该盘该分类的 **SmartStrm Task Name** 请外部 SmartStrm 生成 `.strm`。是否触发由**盘级开关**决定，与是否填了挂载前缀无关（前缀留空表示该盘挂在 SmartStrm/AList 的根目录）；全局只有一个 SmartStrm 地址。
_Avoid_: 同步、入库、扫描

**SmartStrm Task Name（任务名）**：
巡影触发 SmartStrm 时指定的、SmartStrm 里已存在的任务名字，按「网盘 × 分类」配置，缺省为 `挂载前缀_分类目录名`（如 `quark_电影`）；留空即用缺省，不从 SmartStrm 自动读取。
_Avoid_: 任务、任务标识

**OpenList 目录缓存刷新**：
在发出 `a_task` 之前，按「挂载前缀 → 媒体根目录 → 分类目录 → 标题目录」逐级调用 OpenList 的 `/api/fs/list`（`refresh: true`），绕过其目录列表缓存。原因是巡影直连网盘 API 落盘、不经过 OpenList，而 OpenList 存储的缓存过期时间可能设得很长，SmartStrm 的 `a_task` 也不会像 QAS 联动那样强制刷新——不刷新就会扫不到新文件。全局在「SmartStrm 自动入库」配置 OpenList 地址与账号，留空则不刷新。
_Avoid_: 同步、重扫

**Emby Rescan（补扫）**：
`.strm` 生成之后，为让 Emby 发现新文件而补做的一次库扫描。它不改变任何 `Obtained` 判断，只是让 Emby 追上已经落盘的事实。
_Avoid_: 重新获取、刷新元数据

## 约束

**Snapshot-bound**：
只能操作本次运行中实际观察过的资源快照与候选。
_Avoid_: 缓存结果、上次搜索

**Force-reread**：
写操作完成后必须重新读取网盘真实状态，以读回结果作为事实。
_Avoid_: 接口成功、转存成功

**Drive-verified**：
只有在本系统追踪的网盘中读到真实文件，才能记为 `Obtained`。
_Avoid_: Emby 存在、接口返回成功

**Landed**：
一次运行真正写入了新文件（新集入库或替换成功）；巡检无变化、或仅因 Emby 已有而跳过，都不算。
_Avoid_: 运行成功、有资源

