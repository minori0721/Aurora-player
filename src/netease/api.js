// The deployed API caches by URL. Add the nonce only after client cache lookup.
const sessionNonce = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
let sequence = 0;
export function accountReadUrl(url) {
    return `${url}${url.includes('?') ? '&' : '?'}accountNonce=${sessionNonce}-${++sequence}`;
}

export function accountUrl(path, now = Date.now()) {
    return accountReadUrl(`${path}${path.includes('?') ? '&' : '?'}timestamp=${now}`);
}

export function accountPostOptions(data) {
    return {
        method: 'POST', credentials: 'omit', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    };
}

export function accountReadOptions(cookie) {
    return accountPostOptions({ cookie });
}

export function createApi({} = {}) {
    // 网易云音乐API服务（使用全局可修改的 API 地址）
    const NETEASE_API_HOST = (window.API_BASE_URL ).replace(/\/$/, '');

    // Vercel部署需要添加的参数（绕过IP限制）
    function buildApiUrl(path) {
        const separator = path.includes('?') ? '&' : '?';
        return path.includes('randomCNIP=') ? `${NETEASE_API_HOST}${path}` : `${NETEASE_API_HOST}${path}${separator}randomCNIP=true`;
    }

    return {
        buildApiUrl
    };
}
