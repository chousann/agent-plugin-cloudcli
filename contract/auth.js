// ============================================================
// auth —— CloudCLI 原生 OSS 单用户流（契约保真）
//
// CloudCLI 没有「关闭登录」开关；它只有「未初始化 → 注册首个用户」。
// **token 必须是 JWT 形状**（2026-12-26 事故：前端 authToken.ts 的
// isValidRefreshedToken 只接受 `x.y.z` base64url 三段、readTokenClaims
// 要求数值 iat/exp——不透明串会被 storeAuthToken 拒存，浏览器从此
// 不带 Authorization，全线 401）。故本服务签发真 HS256 JWT：
//   · 密钥 secret 随注册生成、存 auth.json（{id, username, secret}）
//   · 载荷 {sub, username, iat, exp}，有效期 7 天
//   · 校验 = HMAC 比对 + exp 检查（timingSafeEqual）
//   · POST /api/auth/refresh：有效 token 换新（前端定时轮换有承接）
// REST：Bearer 或 ?token=；WS：?token=。
// ============================================================

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';

const TOKEN_TTL_SEC = 7 * 24 * 3600;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function issueJwt(secret, username) {
    const iat = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub: username, username, iat, exp: iat + TOKEN_TTL_SEC })).toString('base64url');
    const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${sig}`;
}

/** 密码哈希（scrypt + 随机盐）：{salt, hash} 十六进制 */
function hashPassword(password) {
    const salt = randomBytes(16);
    return { salt: salt.toString('hex'), hash: scryptSync(String(password), salt, 64).toString('hex') };
}

function verifyPassword(password, stored) {
    if (!stored?.salt || !stored?.hash) return false;
    const a = scryptSync(String(password), Buffer.from(stored.salt, 'hex'), 64);
    const e = Buffer.from(stored.hash, 'hex');
    return a.length === e.length && timingSafeEqual(a, e);
}

/** @returns {object|null} 有效返回 claims；形状/签名/过期任一不符 → null */
export function verifyJwt(secret, token) {
    if (typeof token !== 'string' || !JWT_RE.test(token)) return null;
    const [h, b, s] = token.split('.');
    try {
        const expect = createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url');
        const a = Buffer.from(s), e = Buffer.from(expect);
        if (a.length !== e.length || !timingSafeEqual(a, e)) return null;
        const claims = JSON.parse(Buffer.from(b, 'base64url').toString('utf8'));
        if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return null;
        return claims;
    } catch {
        return null;
    }
}

/** @returns {{ routes: Array, requireAuth: Function, authState: object }} */
export function createAuth({ metaRoot, io = { readFile, writeFile, mkdir } } = {}) {
    const file = () => (metaRoot ? join(metaRoot, 'auth.json') : null);

    async function read() {
        const f = file();
        if (!f) return null;
        try { return JSON.parse(await io.readFile(f, 'utf8')); } catch { return null; }
    }

    async function write(rec) {
        const f = file();
        if (!f) throw new Error('cloudcli: .myagent 根不可达，无法保存用户');
        try { await io.writeFile(f, JSON.stringify(rec, null, '\t')); }
        catch (e) {
            if (e.code === 'ENOENT') { await io.mkdir(dirname(f), { recursive: true }); await io.writeFile(f, JSON.stringify(rec, null, '\t')); }
            else throw e;
        }
    }

    /** 旧纪元（无 secret）→ 补生成；返回 {id, username, secret} | null */
    async function ensureSecret(rec) {
        if (!rec) return null;
        if (rec.secret) return rec;
        rec.secret = randomBytes(32).toString('hex');
        await write(rec);
        return rec;
    }

    const state = {
        async user() { return read(); },
        async validToken(token) {
            const rec = await read();
            return Boolean(rec?.secret) && verifyJwt(rec.secret, token) != null;
        },
    };

    const routes = [
        // 裸载荷（无信封）——前端 AuthContext 对本端点用裸 fetch 直读 .needsSetup
        // （信封会让 needsSetup 读成 undefined → UI 误判已初始化、只出登录表单）
        ['GET', '/api/auth/status', async ({ jsonRaw }) => {
            const rec = await read();
            return jsonRaw({ needsSetup: !rec, isAuthenticated: false });
        }],
        ['POST', '/api/auth/register', async ({ body, res, json }) => {
            const rec = await read();
            if (rec) return json(409, { success: false, data: null, error: { code: 'USER_EXISTS', message: 'already registered', details: null } });
            const username = String(body?.username ?? '').trim() || 'user';
            const password = String(body?.password ?? '');
            if (!password) return json(400, { success: false, data: null, error: { code: 'PASSWORD_REQUIRED', message: 'password is required', details: null } });
            const out = { id: 1, username, secret: randomBytes(32).toString('hex'), passwordHash: hashPassword(password) };
            await write(out);
            return json(201, { success: true, user: { id: out.id, username }, token: issueJwt(out.secret, username) });
        }],
        ['POST', '/api/auth/login', async ({ body, res, json }) => {
            let rec = await read();
            if (!rec) {
                // 未注册时给出可行动的提示（2026-12-26：裸 login 得 invalid credentials 造成误判）
                return json(401, { success: false, data: null, error: { code: 'NEEDS_SETUP', message: '尚未注册——请先经 UI 注册页或 POST /api/auth/register 创建用户', details: null } });
            }
            if (String(body?.username ?? '') !== rec.username) {
                return json(401, { success: false, data: null, error: { code: 'INVALID_CREDENTIALS', message: 'invalid credentials', details: null } });
            }
            if (rec.passwordHash) {
                if (!verifyPassword(body?.password ?? '', rec.passwordHash)) {
                    return json(401, { success: false, data: null, error: { code: 'INVALID_CREDENTIALS', message: 'invalid credentials', details: null } });
                }
            } else {
                // 旧纪元迁移：首次登录采纳所输密码为正式密码
                rec.passwordHash = hashPassword(String(body?.password ?? ''));
                await write(rec);
            }
            rec = await ensureSecret(rec);
            return json(200, { success: true, user: { id: rec.id, username: rec.username }, token: issueJwt(rec.secret, rec.username) });
        }],
        ['POST', '/api/auth/refresh', async ({ req, res, json }) => {
            const rec = await read();
            const url = new URL(req.url, 'http://localhost');
            const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? url.searchParams.get('token');
            if (!rec || verifyJwt(rec.secret, token) == null) {
                return json(401, { success: false, data: null, error: { code: 'INVALID_TOKEN', message: 'invalid or expired token', details: null } });
            }
            return json(200, { success: true, user: { id: rec.id, username: rec.username }, token: issueJwt(rec.secret, rec.username) });
        }],
        // 裸载荷：AuthContext bootstrap 经 parseJsonSafely 直读顶层 user
        // （信封会让 userPayload.user 为空 → clearSession 强制登出循环）
        ['GET', '/api/auth/user', async ({ jsonRaw, user }) => jsonRaw({ user: { id: user.id, username: user.username } })],
        ['POST', '/api/auth/logout', async ({ ok }) => ok({ success: true })],
    ];

    /** /api/* 鉴权门：auth 自身路由放行；已注册用户 → 要求有效 JWT（Bearer 或 ?token=） */
    async function requireAuth(req, pathname) {
        if (pathname.startsWith('/api/auth/')) return true;
        const rec = await read();
        if (!rec) return pathname.startsWith('/api/auth');   // 未初始化：只放行 auth
        if (!rec.secret) return false;                        // 旧纪元无密钥：一律 401 → 前端弹登录 → login 补生成
        const url = new URL(req.url, 'http://localhost');
        const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? url.searchParams.get('token');
        return verifyJwt(rec.secret, token) != null;
    }

    return { routes, requireAuth, state };
}
