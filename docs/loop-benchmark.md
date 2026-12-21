# 智能循环基准

`loop-v2` 用同一组粗点和判分规则比较智能循环算法。输入生成器见 [cases.mjs](../scripts/loop-benchmark/cases.mjs)，判分器见 [report.mjs](../scripts/loop-benchmark/report.mjs)，仓库保留当前参考基线 [baseline.json](../scripts/loop-benchmark/baseline.json)、同套题库下的上一版对照 [baseline-v0.1.18.json](../scripts/loop-benchmark/baseline-v0.1.18.json)，以及历史 `loop-v1` 首份基线 [baseline-v1.json](../scripts/loop-benchmark/baseline-v1.json)。基准只调用分析函数，直接读取源码，无需先构建播放器。

## 运行

```sh
npm run bench:loop
npm run bench:loop -- --bgm "D:/path/to/cha"
npm run bench:loop -- --bgm "D:/path/to/cha" --blind "work/blind-loop-candidates/candidates.json"
```

第一条仅用 Node.js，执行 239 个确定性合成用例。第二条再跑 792 个实录用例（共 1031 例），需要 PATH 中的 `ffmpeg`、`ffprobe`，以及本地的 `bgm_01.ogg` 至 `bgm_24.ogg` 和对应的 `bgm_01.ogg.sli` 至 `bgm_24.ogg.sli`。每首均为 44.1 kHz 双声道。可选的 `--blind` 使用本地筛选出的陌生 MP3 候选 JSON 执行 5 组扰动扩展盲测，音频与结果均保留在本机。

每次运行在 `work/loop-benchmark/<时间戳>/` 生成：

- `summary.json`：版本、语料指纹、分组计数（含 `wrongAccept`、`rejected`、`highConfWrong`、`maxScratchBytes`）、汇总 `totals`、耗时和各组例外 ID。
- `cases.json`：每例的输入粗点、参考周期、输出端点、分数、误差、响度差、临时内存和连续匹配证据。
- `blind.json`（仅在传入 `--blind` 时生成）：陌生 MP3 扩展盲测明细。

对比工作区的两个版本时，在第一个版本运行后保留报告路径，再在第二个版本指定该报告。两次使用相同的命令范围、Node.js、FFmpeg 和设备。

```sh
npm run bench:loop -- --bgm "D:/path/to/cha" --compare "work/loop-benchmark/<时间戳>/summary.json"
```

默认对比仓库基线。基准版本或全量语料指纹不符时停止；指纹由按序排列的文件编号、SLI 端点与 OGG 原始字节生成。加 `--record` 可独立生成一份报告，适合建立新基线，不会覆盖仓库文件。审阅差异后再手动更新基线。改变用例构造、ID 或判分口径时同步升级 `suite` 并重新实测。

## 固定输入

合成用例为 44.1 kHz。日常 `npm test` 和完整基准共用相位、断续、平移以及随机旋律生成器。默认档为均衡。

| 分组 | 数量 | 内容 |
| --- | ---: | --- |
| control | 3 | 三档各一次，44.1 kHz 反相立体声，周期 173219 个采样点的两倍，要求零采样误差 |
| control-48k | 3 | 三档各一次，48 kHz 反相立体声，周期 188503 个采样点的两倍，要求零采样误差 |
| phase | 30 | 每秒重复 500、600 或 700 ms，粗点同步偏移 0 至 90 ms，每次 10 ms |
| gap | 1 | 相同 0.8 秒、中断 1 秒、相同 0.8 秒 |
| translation | 2 | 内部匹配 1.8 秒，原始与前置 3 秒静音后同步平移粗点 |
| random | 200 | 固定底鼓加随机旋律，种子 1 至 200；用于回归，不能代替新样本盲测 |

实录用例以 SLI 的 To 为 A、From 为 B，时长按采样点差计算。参考端点用于构造粗点和评分。下表按每首计数。

| 分组 | 每首 | 输入 |
| --- | ---: | --- |
| normal-fast / balanced / full | 9 | 三档各用三组偏移（秒）：(+0.08, −0.09)、(−0.22, +0.30)、(+1.12, −1.17) |
| wide | 1 | A 晚 1.65 秒、B 早 1.65 秒，周期短 3.3 秒 |
| beat | 5 | B 偏移 −500、−250、+250、+500、+750 ms，固定节奏压力测试 |
| sweep | 5 | 在第二遍可用长度的 10%、30%、50%、70%、90% 处同步移动粗点，长度最多一个周期 |
| eof | 1 | B 正好在文件末尾，A 保持参考周期 |
| off9 | 1 | B 提前 9 秒，参考周期超出搜索范围；其他周期可能也适合循环，单列放行数 |
| fade | 1 | 在原始 B 前 1.5 秒开始线性淡出，6 秒后降到 10%，最低 5% |
| tail | 1 | 从 A 裁起，保留第二遍开头 1.5 秒，再接 A 后第 15 至 17 秒；粗点 1.4 秒、分叉后 0.15 秒 |
| tail-splice | 8 | 与 `tail` 相同，固定扫描 8 个拼接起点（秒）：10.5、12、12.75、14.5、16、16.75、18、19.25（共 192 例） |
| edge | 1 | 从 A 裁起，保留第二遍开头 0.5 秒；粗点 0.22 秒、文件末尾前 0.25 秒 |

旧实验使用过不同的粗点、变体和样本数。v1 固定采用以上规则，历史表格不直接充当基线。

## 判分

- `accepted` 为评分至少 30 的候选数。周期误差以原采样率计算，`within1ms` 和 `within5ms` 只计放行且绝对误差在阈值内的结果，分母为全组用例。拒绝也计入分母。A/B 共同平移不改变周期。
- `clean` 以 5 ms 为限。淡出还要求响度差绝对值小于 1.5 dB，截断尾还要求 B 不越过分叉点 20 ms 以上。合成正例采用更严格的零误差标准。
- 合成反例必须拒绝。phase、gap 的连续匹配时长分别要求小于 1.3 秒、不超过 1 秒；translation 必须判定为非贴边。
- 按分组和 ID 对比，新增失败、从拒绝变成错误放行、开始踩入异常尾部会使进程退出码为 1。off9 的变化仅报告。既有失败仍列在 `exceptions` 中，退出码 0 表示没有新增回归。
- 计时取分析器的 `elapsedMs`，每例后释放缓存。报告中位数和 P95，不含解码、Worker 传输或界面耗时。`deltaP50ms` 为本次中位数减去基线中位数。性能随环境波动，不作为自动失败条件。
