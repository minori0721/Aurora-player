# 源码结构

[项目首页](../README.md) · [使用指南](usage.md) · [部署指南](deployment.md) · [技术说明](technical.md)

Aurora 采用原生 JavaScript 模块开发，由 esbuild 合并代码，再将样式、配置、固定版本第三方库和 Worker 源码内嵌进 `dist/index.html`。日常维护 `src/`，`dist/` 为自动生成并由 Git 忽略的产物。

## 修改入口

| 目录 / 文件 | 职责 |
| --- | --- |
| `src/app.js`、`src/account-lifecycle.js` | 组装模块、安排初始化顺序与账号切换时的任务清理 |
| `src/index.html` | 页面结构与动作标记 |
| `src/assets/` | 原创图标 SVG 母版与已导出的 32/48 像素透明 PNG，构建时内嵌 PNG |
| `src/audio/playback.js` | 统一播放状态、双引擎切换、完整准备、加载令牌与播放控制 |
| `src/audio/media.js` | 原生流式播放、缓冲查询、无进展检测和实例释放 |
| `src/audio/local.js`、`online.js` | 本地/在线音频加载，复用统一播放核心 |
| `src/audio/resource.js` | 文件指纹、云盘来源证据、实际音质、选档规则和短期资源记录 |
| `src/audio/recovery.js` | 自动回退下载与备用流交接、候选去重、共享等待预算和有限复查 |
| `src/audio/prefetch.js`、`transfer.js` | 下一首任务、大小预算、超时和音频传输 |
| `src/audio/loop.js`、`quality.js`、`mp3.js`、`metadata.js` | 循环设定、音频格式信息、MP3 文件头解析和标签应用 |
| `src/playlist/` | 原列表与临时点播计划、播放队列、目录导入、伴随文件配对、列表显示与视口封面调度 |
| `src/playlist/rows.js` | 歌曲行索引、长列表分组、筛选状态与可见数量，保留现有按钮和封面节点 |
| `src/playlist/fade.js` | 列表文字溢出判断、近屏渐隐准备、测量缓存与面板生命周期 |
| `src/playlist/file-picker.js` | Android 标准文件选择、取消保护和兼容入口分流 |
| `src/lyrics/` | LRC/YRC/JSON 解析、来源优先级、在线匹配和歌词显示 |
| `src/lyrics/timeline.js` | 普通与逐字歌词对齐、片段组合、翻译与罗马音附着，区分显示行、播放高亮索引和纠偏输入 |
| `src/lyrics/language.js`、`weight.js` | 判断原词与翻译语言，检测本机字体的字重表现，保护长句换行 |
| `src/lyrics/viewport.js`、`wrapping.js` | 应用本曲字体，测量分组折行，维护歌词跟随位置和手动浏览状态 |
| `src/lyrics/motion.js`、`word-motion.js` | 同步换句滚动与缩放，按音频时钟更新逐字高亮 |
| `src/lyrics/sync.js`、`sync-records.js`、`sync-notice.js` | 单曲偏移、检测偏好、校准记录分组与迁移、提示撤销 |
| `src/lyrics/sync-audio.js`、`sync-range.js` | 选段、音频缓存复用、流式分段读取与随播采样 |
| `src/lyrics/sync-worker.js`、`sync-confidence.js` | 音频特征提取、双段评分和建议分级 |
| `src/netease/` | API、登录、内容浏览、路由、歌单分页、下载 |
| `src/netease/song-details.js` | 歌曲详情前瞻、按 ID 共享请求、优先级提升与账号隔离 |
| `src/netease/match-sources.js` | 普通、无损、Hi-Res 和歌词校准参考源的独立优先顺序 |
| `src/netease/song-actions.js`、`song-action-errors.js`、`account-request.js` | 喜欢状态、收藏与核验、操作结果分类、账号写请求与业务响应校验 |
| `src/netease/my-playlists.js` | 我的歌单与收藏选择器共用的账号分页数据、在途请求与订阅生命周期 |
| `src/netease/cloud.js`、`cloud-preparation.js` | 云盘任务、直接导入、临时文件直传、入库核验及 Worker 生命周期 |
| `src/audio/cloud-tags.js`、`cloud-worker.js` | MP3/FLAC 元数据增补、最终文件 MD5、按需离线计算 |
| `src/netease/images.js` | 云音乐缩略图近屏加载、可见失败重试和迷你封面复用 |
| `src/analysis/algorithms.js` | 三档周期搜索、原采样率精修、滑动窗口复核和联合接缝选点 |
| `src/analysis/signal.js` | 低通降采样、局部响度归一化、FFT 相关曲线及多声道频谱特征 |
| `src/analysis/input.js` | A/B 局部声道窗口、原始采样位置映射与 Worker 数据准备 |
| `src/analysis/worker.js`、`controller.js` | Worker 消息处理、任务生命周期、分析面板 |
| `src/netease/filter.js` | 页内筛选、歌手搜索结果合并、歌单增量刷新时的输入状态 |
| `src/audio/listening.js`、`src/playlist/listening.js`、`src/storage/listening.js` | 播放计时、历史列表交互、记录去重和本地存储；独立于播放顺序模型 |
| `src/storage/` | 请求缓存、IndexedDB 事务、播放列表持久化与数据迁移 |
| `src/ui/storage.js`、`src/storage/backup.js`、`src/storage/backup-schema.js` | 存储设置、用量统计、备份字段校验与导入事务 |
| `src/ui/`、`src/styles/` | 页面元素、弹层、控件、封面、渲染调度与样式 |
| `src/ui/playback-view.js` | 将播放状态映射到主界面、迷你播放器、时间和缓冲指示，绑定播放方式选择器 |
| `src/ui/visual-clock.js`、`frame-monitor.js`、`debug.js` | 特效绘制与采样节奏、可选的帧间隔统计和日志展示；诊断不启动独立动画循环 |
| `src/ui/track-header.js` | 桌面多行标题位移、顶部工具栏间距与尺寸观察 |
| `src/ui/toolbar-visibility.js` | 顶部工具栏的闲置隐藏、交互唤醒与焦点保护 |
| `src/ui/bottom-sheet.js` | 手机智能分析、循环设定和设置面板共用的自由高度抽屉、边缘吸附、触摸与可视视口适配 |
| `src/ui/panel-info.js` | 匹配策略与歌词纠偏的悬浮说明；在滚动容器外定位，统一管理悬停、固定和关闭时的事件清理 |
| `src/ui/music-visuals.js` | 频谱分带、峰值回落和波浪响应 |
| `src/ui/visual-clock.js` | 特效刷新周期估计、动态分频与独立采样时钟 |
| `src/ui/background-field.js` | 封面空间采样、加权模糊、色调映射与 WebGL 网格 |
| `src/ui/background.js`、`background-thread.js`、`background-worker.js` | 背景绘制调度、主线程桥接、独立 Worker 与静态降级 |
| `src/vendor/` | 前端库的固定源码与原许可证 |
| `server/` | Cloudflare 同站下载入口、音频流转发与目标地址校验 |
| `scripts/`、`tests/` | 构建、配置注入、检查、开发服务、发布及测试 |
| `scripts/loop-benchmark/` | [智能循环基准](loop-benchmark.md)的输入生成、判分、逐例对比和参考结果 |
| `scripts/lyrics-benchmark.mjs` | 离线构造普通与逐字歌词对齐用例，检查句尾补全、误合并和原始字时间 |

## 状态与依赖

有状态模块通过 `createXxx()` 创建独立闭包。调用方通过具名操作提交意图，由持有状态的模块更新相关字段。

`src/shared/ports.js` 先创建稳定的接口句柄，再安装各模块，确认全部服务已安装后冻结接口结构。全部模块连接完成后执行事件绑定与启动任务。内部必需服务直接调用；浏览器可选能力、尚未创建的对象和外部数据在各自入口检查。

纯解析、规范化、路由和匹配算法使用命名导入/导出。UI 调用业务模块，网络请求、算法和缓存迁移分别由所属模块负责。HTML 的 `data-action` 由统一的委托事件处理器绑定。

有事件绑定或启动副作用的模块提供可重复调用的 `initialize()`，绑定和启动逻辑仅执行一次。异步操作提交结果前校验曲目身份、播放令牌、账号代数或导航令牌。

播放控制由 `playback.js` 维护。`playbackState` 是稳定的只读视图；本地与在线加载通过 `commitDecodedAudio()` 提交当前令牌的解码结果。键盘跳转调用 `seekAudio()` 保留播放状态，拖动进度条在松手时提交位置。精确功能共享完整准备任务，应用前校验曲目和操作版本。

加载器通过 `prepareTrackLoad(load)` 接管当前任务，失败时通过 `reportPlaybackFailure(token, message)` 通知核心。队列只报告等待分页、结束等待和队列就绪等事件，不直接设置状态。新增界面响应放在 `playbackView`，不要在音频核心中操作 DOM。

`queue.js` 通过 `replaceQueue()` 一次替换曲目、初选位置和导入身份。等待分页时保存歌单、曲目和暂停状态；新批次通知队列决定续播，手动切歌或替换队列清除等待。

`account.js` 维护登录身份、会员和账号代数。切换账号时，应用按顺序取消旧任务、清空账号缓存，再为新身份绑定当前歌曲。`metadata.js` 汇总音质，解码结果优先于流式文件头和接口信息。

`playlist/plan.js` 是独立的播放顺序模型，维护原列表、临时待播、实际历史和原列表续播位置；`queue.js` 负责把选择交给播放核心。播放投影复用曲目对象，原列表增删、重排和替换通过具名方法更新结构版本。歌单来源绑定时验证曲目，后续以原列表引用和结构版本确认归属。UI 通过队列接口操作列表，预取查询计划中的实际下一首。

预取状态由 `audio/prefetch.js` 持有。前台由渲染器传递剩余秒数，后台在线完整播放由预取模块按音频时钟定时检查。两者通过 `onPlaybackProgress()` 统一判断目标、阈值和重复请求。本地和在线加载分别通过 `takeLocalPreload()`、`takeNeteasePreload()` 接管结果。取消先作废状态再通知下游。歌词异常每轮渲染报告一次并暂停该轮更新，重建后恢复；网络、存储等失败由所属模块处理。

## 文档边界

- `README.md`：项目入口、核心功能、快速开始、重要限制和文档导航。
- `docs/usage.md`：面向操作的行为和常见问题。
- `docs/deployment.md`：环境、平台与公开地址配置。
- `docs/technical.md`：播放、预取、循环、歌词、背景、缓存和隐私机制；具体实现参数集中在此维护。
- 本文：源码职责、模块约束、构建检查和版本发布。
- `changelog.md`：每个版本一个日期，记录功能与修复。

## 单文件构建

`scripts/build.mjs` 分别打包循环分析和背景 Worker，再通过虚拟模块 `aurora:loop-worker`、`aurora:background-worker` 将源码字符串注入主程序，运行时通过 Blob 创建 Worker。循环分析的主线程回退导入同一份算法；背景 Worker 或离屏 WebGL 不可用时使用静态渐变。新增构建入口同样内嵌到单文件产物中。

歌曲详情由 `song-details.js` 按 ID 共享并调度，音频预取由 `audio/prefetch.js` 管理，歌词预取保存原始数据供正式播放使用。窗口、预算与生命周期见 [技术说明](technical.md)。

样式按原有顺序合并，标签和取色库作为独立内联脚本保留全局加载行为和许可证，最后内联主程序。`src/vendor/fft.mjs` 固定为 fft.js 4.0.4，适配 ESM 导出并保留 MIT 许可证，随分析模块打包进 Worker 和主线程回退。构建读取 `API_BASE_URL`、`DOWNLOAD_PROXY_URL` 两个公开地址，版本号从 `package.json` 注入模板中的 `{{VERSION}}`。

## 检查与发布

运行 `npm run check`、`npm test`、`npm run build`。静态检查验证未解析变量、模块导入环、外部脚本/样式、残留内联动作及版本占位符；测试覆盖纯函数、模拟播放状态、Worker 协议与构建产物。

`npm run check` 还会运行 `npm run typecheck`（`tsc --noEmit`）。按文件使用 `// @ts-check` 开启 JavaScript 类型检查，不要求全仓迁移到 TypeScript。首批覆盖服务装配、播放状态与媒体会话、预取、歌曲归一化、播放列表持久化及备份。新增服务时在 `src/services.d.ts` 中引用工厂返回类型；方法签名由实现推导。`tests/types/` 中的反例只在编译时验证，不打包进播放器。外部 API 和导入文件仍需运行时校验。

取消、释放已停止的音频节点、可选浏览器能力不支持等预期异常允许静默降级。异步任务失败要释放自己持有的状态，不覆盖后续任务。歌单恢复和旧账号缓存清理失败记录固定诊断信息，不把原始响应、存储内容或凭据写入日志。

用独立会话打开本地构建后，在仓库根目录运行 `playwright-cli -s=aurora-review run-code --filename=tests/browser/motion.js`，检查桌面和手机布局下的进度条悬停位置、缓冲裁剪、歌单快捷按钮退场、面板快速重开、焦点恢复与减少动态效果。

### 音源自动维护

自有目录取自 `minori0721/api-enhanced` 的 `vendor/unblockmusic-utils/modules/`。日检覆盖自有目录和当前名单的并集。自有目录不可用时只实测当前名单；普通、无损和 Hi-Res 各自在原名单内排序，歌词取样保留原名单及顺序。`MoeFurina/UnblockNeteaseMusic-utils` 的模块和 YAML 仅提供社区候选名称；缺失时单独标注。旧目录记录沿用相同的日期、站点、API 和样本校验。日检无结论或周报样本不足时 Actions 标红。周一即使当天采样失败也尝试汇总，只有有效结果才能生成更新提议。

采样步骤用 Actions 自带的只读 `GITHUB_TOKEN` 请求 GitHub 目录，不跟随重定向，不向音乐 API 或文件地址传递凭据。本地未配置时匿名读取。每个目录或 YAML 请求独立限时 15 秒；网络错误、超时、HTTP 408 或 5xx 等待 1 秒后只重试该项一次，限流、权限错误、404 和无效数据不反复请求。

日报将目录状态（`ok` 正常、`recovered` 重试恢复、`degraded` 降级、`unknown` 未取得结果）与采样结论分开。目录降级会产生 Actions 警告，有效采样仍可显示成功；日报和周报列出受影响的目录、错误类型和重试结果，不记录原始错误正文。目录诊断字段不参与权重、排序或 PR 门槛。

`match-sources.yml` 每天北京时间 11:00 触发一次短测，周一当日检测完成后汇总最近七天；也可在 Actions 的 `Update music sources` 手动运行，周一手动运行会同时汇总。工作流仅使用默认分支，实际启动时间取决于 GitHub 调度。

每日批量核验当天样本的公开 VIP 属性和时长。中、日、英各一首固定基准曲，另外从九首轮换曲中每天取三首，三天覆盖十二首。测试 API 优先取仓库变量 `SOURCE_CHECK_API_URL`，其次是 `API_BASE_URL`，都未设置时使用项目默认 API；不使用账号凭据。CDN 检查携带播放器的 Origin，站点来源取 `SOURCE_CHECK_ORIGIN`，默认 `https://music.moerika.com`。

每日最多两个请求并发，每条执行链在请求前等待 700ms。每个来源最多六首、总计最多十二个来源，即最多 73 次 API 请求；每多一个来源每天最多增加 6 次匹配请求。七个来源时每天 43 次、每周 301 次，其中 match 为 294 次。文件头另向音频 CDN 读取，每段最多 4KiB，MP3 文件头最多两段。对可读 Content-Range 的定码率 MP3 另在文件中部验证一次 4 KiB 取样，分段结果与耗时单独统计。格式、跨域和时长检查通过才计为成功。12 分钟停止分配新探测，整个每日任务上限 15 分钟；限流后停止新探测，未完成的整轮记录为无结论。

每天只保存 `match-sources-daily` 附件，保留 30 天。周一从同仓库、同工作流、默认分支的历史运行读取记录，同一北京时间日期只取最后一次，排除不同 API、站点来源和检测版本的数据。重跑不会增加该日权重；失败日作为缺测。最近 7 天至少三个有效日、当天检测有效且至少两个入选来源当天可用时才提出排序建议。

周排序的权重每 2 天减半：`weight = 2 ** (-ageDays / 2)`，按每天的比例加权。普通模式比较可用率、MP3 率，无损比较 FLAC 率、可用率，Hi-Res 比较高精度 FLAC 率、FLAC 率、可用率。差距不足 10 个百分点时继续比较下一指标；指标近似时保留原顺序，仅将耗时中位数达到 5 秒的来源排在同等结果的其他来源之后。最新一轮至少三首全失败的来源降低优先级；全局故障或限流不参与排序。新增来源至少三个有效日各通过两首、合计三首不同歌曲才纳入建议，自有目录已移除的现有来源继续实测。向前最多查 30 天，连续 7 个有效受测日全部失败才建议移除；缺测日跳过，任意一次成功重新计数。自有目录仍列出的来源即使连续失败也只降序。耗时取 GitHub runner 上成功样本的中位数，偶数个样本取中间两项的平均值。高音质播放先尝试对应名单中排前的两个来源，再使用有损兜底。

歌词取样的 `alignment` 不是重试队列。匹配到 MP3 时直接复用地址；匹配到无损时只选择一个不同于播放源的参考源。仅在首选和播放源相同时才用冲突替代源。最多额外解析一次，不可用则随播分析。官方流、完整文件和本地播放不参与该名单的比较。

日报复用原有文件头和分段，不增加请求。普通播放仍按原有可读性和时长容差统计。取样另查定码率 MP3（≤320 kbps）、Range、编码延迟、帧时长和扣除标签后的字节时长。后两者与播放时长的差均须小于 0.5 秒；回放用 FLAC 流时长，直接复用 MP3 时以帧时长近似。缺少计时信息的旧记录和未完成探测列为待核验，不当失败。表内 30 / 60 秒净流量按码率估算，不含文件头、边距和录音核验。候选不是录音匹配或纠偏成功的证明。

周报固定建议的普通、无损、Hi-Res 播放顺序，对照当前与建议的取样配置。无损机会按日、歌曲、播放源去重。推荐来源至少 18 次有效检测，分段和计时证据覆盖 3 天、6 首不同歌曲，最近一轮无整批故障。换首选还须至少 18 个实际改选且结果明确的配对，覆盖 3 天、6 首歌，净命中率提升至少 10 个百分点，或命中数不减且共同命中的预计流量下降至少 20%。换冲突替代源须至少 2 天、2 首不同歌曲有新增候选，且不丢失已有候选。已有候选变成未知时不推荐；任何场景从无需解析变为需要解析的方案只展示，不进自动 PR。证据不足保留原配置，目录降级冻结，退役仍按原有 7 个有效日规则处理。

周建议名单通过源码检查、自动测试和单文件构建后，更新 `automation/match-sources` 分支上的同一个 PR，只提交 `src/netease/match-sources.js`；没有变化时不新建 PR。标题概括新增、移除和首选变动。周报并排显示检测时默认分支的顺序与建议顺序，列出提位依据、北京时间的逐日命中情况、失败原因、超时率、失败平均耗时和 P95。缺测与零命中分别标记。周报保存为 `match-sources-weekly` 附件，保留 30 天。每日探测仅持有内容读权限，周汇总增加 Actions 读权限，创建 PR 的独立任务才持有仓库内容和 PR 写权限。

回放复用同日同曲的有效记录，每个模式仅比较两套具名来源都有记录的样本。普通模式取首个命中；无损和 Hi-Res 在首选为 MP3 时继续检查第二来源的 FLAC。前序全部失败后命中计作补救，只有一个受测来源命中计作独立命中。耗时取每个样本沿途探测时长之和的平均值，含文件头检查，排除 auto、缓存、播放器超时和实际起播。回放只用于评估，不产生额外音频请求或改变排序。

首次启用需将工作流推送到默认分支，并在仓库 Settings → Actions → General → Workflow permissions 打开 **Allow GitHub Actions to create and approve pull requests**。工作流使用内置 `GITHUB_TOKEN`，不需要新增个人 Token。机器人 PR 的常规检查可能显示 **Approve workflows to run**，仓库维护者批准后运行。名单更新仍需人工合并，版本号和 Release 沿用现有发布规则。

本地可运行 `npm run sources:check` 只比对目录，或 `npm run sources:audit` 生成单次报告和建议文件；后者的输出位于 `work/match-sources-audit/`，加 `-- --write` 才写入源码，单次建议不等同于周排序。`npm run sources:audit -- --daily` 只保存当天记录。`npm run sources:weekly` 在 Actions 中下载历史附件并生成 `work/match-sources-weekly/` 周报及候选名单。播放器运行和普通单文件构建不访问 GitHub，继续使用 HTML 内嵌的名单。

单源检测仅从小型错误响应中提取已知原因，区分无匹配、音源故障和未分类的旧版 HTTP 500。音源限流、熔断、排队过载、取消、API 内部故障及网关 502/503/504 单列为未完成探测，不计入命中率和配对回放；当日该来源存在未完成探测时不累计全失败日，有成功仍重置。API 级 429 仍停止整轮。

内置播放策略收到完整批次失败时，后台冷却期不再逐源重试。网关故障、非 JSON 响应、网络错误或请求超时停止该批，后台匹配暂停 3 秒。手动重试和官方直连不受这 3 秒影响。接口级 429 的退避仍适用于手动匹配；单源限流不锁住整个接口。旧版单源 HTTP 500 继续按序回退。

新版批次明确返回 `reason=timeout`、`complete=false` 和已尝试列表时，先按播放器顺序试最多两个未测来源，最后用一次 `skip` 排除已测来源，交给服务端补齐剩余目录。补救合计最多 16 秒，仍受整次播放取址 30 秒上限及切歌取消约束。歌词区只显示简短状态，Log 保留批次来源、已知原因、状态码和耗时，不记录错误正文。

### API 维护任务

播放器只在默认分支运行公开 API 健康检查和音源检测。API 社区更新与依赖提醒由 [api-enhanced 仓库](https://github.com/minori0721/api-enhanced#api-社区监控) 维护。两边的工作流各自使用仓库内置的 GitHub Token，不需要跨仓库写入权限。

- `api-health.yml`：北京时间每日 10:23，匿名检查搜索、综合搜索、歌曲详情、歌词、公开歌单、专辑、歌手和播放信息。一轮 8 次 GET；播放只检查一批三首的返回信息，至少一首完整可用。30 秒后最多复查 4 个失败项，仍有失败时标红。重复失败更新同一条告警，恢复后自动关闭。检查样本下架时，先核对曲目再调整脚本。
- API 地址沿用音源日检变量。本地只读检查：`node scripts/api-health.mjs`。仅工作流传入 `--notify` 时启用线上通知。

### 版本发布

版本号以 `package.json` 为准，构建自动写入页脚；准备版本时可用 `npm version <目标版本> --no-git-tag-version` 同步包与锁文件，再添加 changelog 对应条目。功能迭代提升次版本，修复提升补丁版本，参见 [SemVer](https://semver.org/spec/v2.0.0.html)。

`check.yml` 在 Windows、Linux 上检查、测试和构建，Linux 同时保存按提交 SHA 命名的单文件产物。矩阵全部成功后，Pages 与 Release 从同次运行下载这一份产物，不重复测试或重新打包；两者使用相同的公开地址配置。重跑全部检查可替换同次运行的产物，仅重试发布任务则继续使用已有受检产物。PR 和其他分支没有发布权限。发布任务固定检出 `github.sha`，读取 package.json 的版本号；同版本已发布时跳过，否则验证 changelog 和单文件产物，通过 GitHub API 创建精确指向受检提交的标签，并在同一任务内创建草稿、上传、核对附件大小及标签归属后发布，不依赖标签事件二次触发工作流。

发布任务全局串行执行。已有轻量或附注标签必须解析到当前受检提交，草稿也只能从相同提交恢复，禁止移动标签或覆盖已发布版本；网络或权限错误不能当作不存在。版本号不自动递增，重试入口为 Actions 的失败任务或发布分支上的 `Check` 手动运行。发布写权限仅授予发布调用与发布任务，常规构建和 PR 检查保持只读；音源维护的 PR 创建任务另按上述范围授权。

`.github/workflows/pages.yml` 由 `Check` 调用，部署 `minori0721-test-1` 分支；手动部署运行该分支的 `Check`。产物转换为 Pages 附件后，通过 `github-pages` 环境和官方 Pages Actions 发布。部署权限授予调用与部署任务，检查和附件准备保持只读；部署串行执行。两个公开地址从仓库 Actions Variables 传入受检构建，未设置时使用默认值。首次使用时，将仓库 Pages 发布来源设为 `GitHub Actions`。

Cloudflare Workers 使用 `server/cloudflare.js` 和 `dist/`；Pages 构建自动向 `dist/` 增加下载函数与路由配置。两者的前端默认使用同站下载入口。Vercel、GitHub Pages 和普通单文件构建默认使用公共 Cloudflare 下载代理，显式配置优先。Pages 与 Release 的工作流继续只传递 `dist/index.html`。API 后端独立部署，平台设置见 [部署指南](deployment.md)。
