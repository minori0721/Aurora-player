import { formatFailures, formatSampleMetrics } from './update-match-sources.mjs';
import { directoryStatus, directorySummary } from './check-match-sources.mjs';

const labels = { balanced: '普通', lossless: '无损', hires: 'Hi-Res', alignment: '歌词取样' };
const percent = rate => `${(rate * 100).toFixed(1)}%`;
const orderText = (profile, order) => profile === 'alignment'
    ? order[0] ? '首选 ' + order[0] + '；冲突替代 ' + (order[1] || '无') : '随播分析'
    : order.map(name => name || 'auto').join(' → ');
const localTime = iso => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(11, 19);

function changes({ currentOrders, orders, status }) {
    if (status !== 'ready') return ['检测证据不足，保持当前名单'];
    const names = catalog => new Set(Object.values(catalog).flat().filter(Boolean));
    const before = names(currentOrders), after = names(orders);
    const added = [...after].filter(name => !before.has(name));
    const removed = [...before].filter(name => !after.has(name));
    const summary = [];
    if (added.length) summary.push('新增 ' + added.join('、'));
    if (removed.length) summary.push('移除 ' + removed.join('、'));
    for (const [profile, order] of Object.entries(orders)) {
        const previous = currentOrders[profile] || [];
        if (order[0] !== previous[0]) {
            const fallback = profile === 'alignment' ? '随播分析' : 'auto';
            summary.push(`${labels[profile]}首选 ${previous[0] || fallback} → ${order[0] || fallback}`);
        }
        if (profile === 'alignment' && order[1] !== previous[1] && (order[1] || previous[1])) {
            summary.push('歌词取样冲突替代 ' + (previous[1] || '无') + ' → ' + (order[1] || '无'));
        }
    }
    if (!summary.length) {
        const moved = Object.keys(orders).filter(key => JSON.stringify(orders[key]) !== JSON.stringify(currentOrders[key]));
        summary.push(moved.length ? '调整' + moved.map(key => labels[key]).join('、') + '顺序' : '顺序不变');
    }
    return summary;
}

export function weeklyTitle(result) {
    const title = 'chore: 音源更新：' + changes(result).join('，');
    return title.length <= 120 ? title : title.slice(0, 119) + '…';
}

function orderTable(result) {
    const lines = ['### 顺序对照', '', '| 模式 | 当前 | 建议 |', '| --- | --- | --- |'];
    for (const [profile, current] of Object.entries(result.currentOrders)) {
        const before = orderText(profile, current);
        const after = orderText(profile, result.orders[profile]);
        lines.push(`| ${labels[profile]} | ${before} | ${before === after ? '不变' : after} |`);
    }
    const metricLabels = { availableRate: '可用率', mp3Rate: 'MP3 率', flacRate: 'FLAC 率', hiresRate: '高精度率' };
    const metrics = new Map(result.metrics.map(item => [item.source, item]));
    if (result.promotions?.length) lines.push('');
    for (const { profile, source, aheadOf, reason } of result.promotions || []) {
        const a = metrics.get(source), b = metrics.get(aheadOf);
        const why = reason === 'recentOutage' ? `${aheadOf} 最近一次检测全部失败`
            : reason === 'medianMs' ? `成功耗时中位数 ${a.medianMs} ms 对 ${b.medianMs} ms`
            : `加权${metricLabels[reason]} ${percent(a[reason])} 对 ${percent(b[reason])}`;
        lines.push(`- ${labels[profile]}：${source} 排到 ${aheadOf} 前，${why}。`);
    }
    return lines;
}

function alignmentReport({ replay, reason, references, conflicts, manual = [] }) {
    const lines = ['', '### 歌词取样：当前 → 建议', '',
        'MP3 复用播放地址。无损仅在播放源与首选参考源相同时改选冲突替代源。每次最多额外解析 1 次，失败退回随播分析，不串行重试。', '',
        `无损场景去重后 ${references} 例，当前首选冲突 ${conflicts} 例。${reason}。`, '',
        '| 模式 | 播放 / 播放未知 | 直接复用 | 额外解析 | 取样候选 | 随播 | 待核验 | 改选 / 新增 / 丢失 |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
    const traffic = stats => {
        if (!stats.candidate) return '—';
        const mean = stats.kbps / stats.candidate;
        return [30, 60].map(seconds => (mean * seconds / 8000).toFixed(2)).join(' / ');
    };
    const estimates = [];
    for (const [profile, sample] of Object.entries(replay)) {
        const { current, proposed, plays, missingPlayback, changed, gains, losses } = sample;
        const pair = field => current[field] + ' → ' + proposed[field];
        lines.push(`| ${labels[profile]} | ${plays} / ${missingPlayback} | ${pair('direct')} | ${pair('lookups')} | ${pair('candidate')} | ${pair('passive')} | ${pair('unknown')} | ${changed} / +${gains} / −${losses} |`);
        if (current.candidate || proposed.candidate) {
            estimates.push(labels[profile] + ' ' + traffic(current) + ' → ' + traffic(proposed));
        }
    }
    lines.push('', '固定建议播放顺序，单独比较取样配置。仅回放具名匹配源，不含官方流和 auto；各模式是独立情景，不相加。新增 / 丢失只计双方结果明确的配对。');
    for (const { source, role, net, addedLookups } of manual) {
        lines.push('', `- 仅观察：${source} 作为${role}，配对净增 ${net} 个候选，但有 ${addedLookups} 例需新增解析，不纳入自动建议。`);
    }
    if (Object.values(replay).some(({ current, proposed }) => current.partial || proposed.partial)) {
        lines.push('', '旧记录仅通过格式与分段、缺少时长或编码延迟证据的计入待核验，不算失败。');
    }
    lines.push('候选仅代表格式、分段及两项时长检查通过；不代表同一录音或纠偏成功。', '',
        '**每个候选的音频净流量估算（30 秒 / 60 秒，MB）**',
        estimates.length ? estimates.join('；') : '暂无可核验的候选。', '',
        '128 kbps：0.48 / 0.96；192：0.72 / 1.44；256：0.96 / 1.92；320：1.20 / 2.40。未含文件头、边距与录音核验，快速路径上限 2.6 MB、20 秒。');
    return lines;
}

function comparisons(comparison) {
    const lines = ['### 同样本回放：当前 → 建议', '',
        '| 模式 | 配对样本 | 命中 | FLAC | 探测总次数 | 每次平均耗时 |',
        '| --- | ---: | ---: | ---: | ---: | ---: |'];
    const details = [];
    for (const [key, { count, current, proposed }] of Object.entries(comparison)) {
        const pair = field => `${current[field]} → ${proposed[field]}`;
        if (!count) {
            lines.push(`| ${labels[key]} | 无共同样本 | — | — | — | — |`);
            continue;
        }
        lines.push(`| ${labels[key]} | ${count} | ${pair('hits')} | ${pair('flac')} | ${pair('probes')} | ${pair('meanMs')} ms |`);
        const backups = proposed.contributions.slice(1).filter(item => item.opportunities || item.upgrades).map(item => {
            const notes = [];
            if (item.opportunities) notes.push(`补救 ${item.rescued}/${item.opportunities}`);
            if (item.upgrades) notes.push(`MP3 升至 FLAC ${item.upgrades} 次`);
            return `${item.source}（${notes.join('，')}）`;
        });
        if (backups.length) details.push(`- ${labels[key]}：${backups.join('；')}`);
    }
    if (details.length) lines.push('', '**建议顺序的补救命中 / 前序全失败次数**', '', ...details);
    else if (Object.values(comparison).some(item => item.count)) lines.push('', '本次回放中，备用来源无机会补救，也没有额外的 FLAC 升级。');
    lines.push('', '按同日同曲、两套名单均有记录的样本回放，不含 auto。普通取首个成功；无损与 Hi-Res 首源返回 MP3 时再看第二源。',
        '耗时按探测记录串行相加，含文件头检查，未模拟缓存、超时或播放启动。');
    return lines;
}

export function formatWeeklySourceReport(result) {
    const { metrics, history, through, days, songCount, status, reason } = result;
    const lines = ['## 每周音源报告', '', '**' + changes(result).join('，') + '**', ''];
    if (reason) lines.push(`检测未完成：${reason}。`, '');
    const directory = history[0]?.directory;
    for (const day of history) {
        if (directoryStatus(day.directory) !== 'ok') lines.push(`- ${day.day}：${directorySummary(day.directory)}`, '');
    }
    if (directory?.fallback) lines.push('自有目录不可用，按已配置名单检测，暂停增删。', '');
    if (directory?.communityUnavailable) lines.push('社区目录不可用，跳过社区对比。', '');
    else if (directory?.communityOnly?.length) lines.push('社区候选（仅供参考）：' + directory.communityOnly.join('、'), '');
    if (through) {
        const dates = Array.from({ length: 7 }, (_, i) =>
            new Date(Date.parse(through) - (6 - i) * 86400000).toISOString().slice(0, 10));
        lines.push(`${dates[0]} 至 ${through}（北京时间） · ${days}/7 个有效日 · ${songCount} 首不同歌曲`, '');
        if (result.currentOrders) lines.push(...orderTable(result), '');
        if (metrics.length) {
            lines.push('### 每日命中 / 检测', '',
                `| 来源 | ${dates.map(d => d.slice(5)).join(' | ')} | 加权可用率 |`,
                '| --- |' + ' ---: |'.repeat(8));
            for (const item of metrics) {
                const cells = dates.map(date => {
                    const day = item.trend.find(t => t.day === date);
                    return day ? `${day.successes}/${day.attempts}` : '—';
                });
                lines.push(`| ${item.source} | ${cells.join(' | ')} | ${item.days ? percent(item.availableRate) : '—'} |`);
            }
            lines.push('', '— 表示缺测或当日无有效结果。记录权重每 2 天减半。', '');
        }
    }
    if (status === 'ready') {
        const previous = new Set(Object.values(result.currentOrders).flat());
        for (const item of metrics) {
            const name = item.source;
            const notes = [];
            if (item.retire) notes.push('自有目录缺失且连续至少 7 个有效日失败，建议移除');
            else if (!result.orders.balanced.includes(name)) notes.push('新来源证据不足，继续观察');
            else if (!previous.has(name)) notes.push(`新增，${item.stableDays} 天至少命中两首，累计命中 ${item.distinctSongs} 首不同歌曲`);
            else if (item.missing) notes.push('自有目录缺失，保留部署端实测来源');
            if (item.recentOutage) notes.push(`连续 ${item.failedDays} 个有效日全失败`);
            if (notes.length) lines.push(`- ${name}：${notes.join('；')}。`);
        }
        lines.push('', ...comparisons(result.comparison));
        if (result.alignment) lines.push(...alignmentReport(result.alignment));
    }
    lines.push(...formatFailures(metrics));
    if (metrics.length) {
        lines.push('', '<details>', '<summary>音质、独立命中与取样</summary>', '',
            '| 来源 | 成功/检测 | 独立命中 | 加权 FLAC | 加权高精度 | 成功耗时中位数 |',
            '| --- | ---: | ---: | ---: | ---: | ---: |');
        for (const item of metrics) {
            const time = item.medianMs === null ? '—' : item.medianMs + ' ms';
            lines.push(`| ${item.source} | ${item.successes}/${item.attempts} | ${item.exclusiveHits} | ${percent(item.flacRate)} | ${percent(item.hiresRate)} | ${time} |`);
        }
        lines.push('', '独立命中按同日同曲仅该来源成功的次数统计。', ...formatSampleMetrics(metrics));
        if (result.alignment) {
            lines.push('', '取样参考源至少需要 3 天、6 首不同歌曲有分段和计时证据，且有 18 次有效检测。达标不等于自动推荐。', '');
            for (const item of metrics.filter(item => item.sampleable)) {
                lines.push(`- ${item.source}：分段通过 ${item.sampleDays} 天 / ${item.sampleSongs} 首，含计时证据 ${item.timedDays} 天 / ${item.timedSongs} 首。`);
            }
        }
        lines.push('', '</details>');
    }
    if (history.length) {
        lines.push('', '<details>', '<summary>检测记录与排序依据</summary>', '', '| 日期 | 北京时间 | 状态 |', '| --- | --- | --- |');
        for (const day of history) lines.push(`| ${day.day} | ${localTime(day.recordedAt)} | ${day.status} |`);
        lines.push('', '普通、无损、Hi-Res 分别优先比较加权可用率、FLAC 率和高精度率。差距不足 10 个百分点时比较下一指标，近似结果保留原顺序。最新多首全失败的来源降序。',
            '公开 VIP 样本，匿名跨域检测文件头和时长。耗时来自 GitHub runner。', '', '</details>');
    }
    return lines.join('\n') + '\n';
}
