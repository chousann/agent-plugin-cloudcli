// ============================================================
// router —— cloudcli 契约路由骨架（/api/* 下的极简方法+路径匹配）
//
// CloudCLI 前端是同源相对路径消费者：GET 为主、少量 PUT/POST/DELETE，
// 信封 { success, data } / { success:false, error:{code,message,details} }。
// 这里不做 express——数组路由表 + 参数占位 :x 足够。
// ============================================================

/** 读 JSON 请求体（空体 → {}；畸形 → null） */
export function readBody(req, limit = 5 * 1024 * 1024) {
    return new Promise((resolve) => {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) { resolve(null); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch { resolve(null); }
        });
        req.on('error', () => resolve(null));
    });
}

/**
 * 路由表匹配。route = [method, pattern, handler]；pattern 含 :param。
 * @returns {{ handler: Function, params: object } | null}
 */
export function matchRoute(routes, method, pathname) {
    for (const [m, pattern, handler] of routes) {
        if (m !== method) continue;
        const pk = pattern.split('/').filter(Boolean);
        const ak = pathname.split('/').filter(Boolean);
        if (pk.length !== ak.length) continue;
        const params = {};
        let hit = true;
        for (let i = 0; i < pk.length; i++) {
            if (pk[i].startsWith(':')) params[pk[i].slice(1)] = decodeURIComponent(ak[i]);
            else if (pk[i] !== ak[i]) { hit = false; break; }
        }
        if (hit) return { handler, params };
    }
    return null;
}
