// Only update our own bot's marked thread. Never render remote response bodies.
export function githubRequest(repo, token, fetchImpl = fetch) {
    return async (path, method = 'GET', body) => {
        const result = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, {
            method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
                'Content-Type': 'application/json' },
            body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000)
        });
        if (!result.ok) throw new Error(`GitHub ${method} failed: HTTP ${result.status}`);
        return result.json();
    };
}

export async function findThread(request, marker) {
    for (let page = 1; ; page++) {
        const issues = await request('issues?state=all&creator=github-actions%5Bbot%5D&per_page=100&page=' + page);
        const found = issues.find(issue => !issue.pull_request && issue.user?.login === 'github-actions[bot]'
            && issue.body?.startsWith(marker));
        if (found || issues.length < 100) return found;
    }
}

export async function syncThread(request, existing, title, body, state = 'open') {
    if (!existing) {
        if (state === 'open') await request('issues', 'POST', { title, body });
    } else if (existing.state !== state || existing.body !== body || existing.title !== title) {
        // A content refresh must not undo a maintainer's concurrent reopen or close.
        const patch = { title, body };
        if (existing.state !== state) patch.state = state;
        await request('issues/' + existing.number, 'PATCH', patch);
    }
}
