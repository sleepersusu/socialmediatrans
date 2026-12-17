// 設定網站：註冊、登入、Apify 金鑰、授權 Claude 連接器
import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { decryptSecret, encryptSecret, hashPassword, randomToken, sha256, verifyPassword } from "./crypto";
import { apifyQuota } from "./instagram";

type WebEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };
const SESSION_COOKIE = "__Host-session";
const SESSION_DAYS = 30;
// Workers AI 每天免費 10,000 neurons；Whisper turbo 每分鐘約 46.6 neurons（依官方單價換算）
const WHISPER_FREE_MINUTES = 214;
const taipeiDate = (iso: string) => new Date(iso).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei", month: "long", day: "numeric" });
export const SCOPE = "mcp:use";

const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "same-origin"); // no-referrer 會讓瀏覽器送出 Origin: null，表單就過不了來源檢查
  return new Response(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}｜IG 轉文字</title>
<style>
body{font:16px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1d1d1f}
h1{font-size:24px}h2{font-size:18px;margin-top:32px}input{width:100%;padding:10px;font:inherit;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}
label{display:block;margin:12px 0 4px}button{margin-top:16px;padding:10px 18px;font:inherit;border:0;border-radius:8px;background:#1d1d1f;color:#fff;cursor:pointer}
button.secondary{background:#e8e8ed;color:#1d1d1f}button.danger{background:#c62828}.box{background:#f5f5f7;border-radius:12px;padding:16px;margin:16px 0}
.error{background:#fdecea;color:#8a1c14;padding:12px;border-radius:8px}.ok{background:#e8f5e9;color:#1b5e20;padding:12px;border-radius:8px}
code{background:#f5f5f7;padding:2px 6px;border-radius:4px;word-break:break-all}a{color:#0066cc}ol li{margin:6px 0}
</style><body>${body}</body></html>`, { ...init, headers });
}

const redirect = (location: string, headers = new Headers()) => {
  headers.set("Location", location);
  return new Response(null, { status: 303, headers });
};

// 只接受從自己網站送出的表單，避免跨站偽造
const sameOrigin = (request: Request) => request.headers.get("Origin") === new URL(request.url).origin;

async function currentUser(request: Request, env: Env) {
  const token = request.headers.get("Cookie")?.match(/(?:^|;\s*)__Host-session=([^;]+)/)?.[1];
  if (!token) return null;
  return env.DB.prepare(
    `SELECT users.id, users.email, users.apify_token_hint FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
  ).bind(await sha256(token), Date.now()).first<{ id: string; email: string; apify_token_hint: string | null }>();
}

async function startSession(env: Env, userId: string, next: string) {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, Date.now() + SESSION_DAYS * 86_400_000).run();
  return redirect(next, new Headers({
    "Set-Cookie": `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`,
  }));
}

// 登入後只能導回本站路徑，避免被拿來跳轉到外部網站
const safeNext = (value: unknown) => {
  const next = String(value ?? "");
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/settings";
};

function authForm(kind: "login" | "signup", next: string, error = "", email = "") {
  const signup = kind === "signup";
  return page(signup ? "註冊" : "登入", `<h1>${signup ? "註冊帳號" : "登入"}</h1>
${error ? `<p class="error">${escape(error)}</p>` : ""}
<form method="post">
<input type="hidden" name="next" value="${escape(next)}">
<label for="email">Email</label><input id="email" name="email" type="email" required autocomplete="email" value="${escape(email)}">
<label for="password">密碼${signup ? "（至少 8 個字元）" : ""}</label>
<input id="password" name="password" type="password" required minlength="${signup ? 8 : 1}" autocomplete="${signup ? "new-password" : "current-password"}">
${signup ? `<label for="invite">邀請碼</label><input id="invite" name="invite" required autocomplete="off">` : ""}
<button>${signup ? "註冊" : "登入"}</button></form>
<p>${signup ? `已經有帳號？<a href="/login?next=${encodeURIComponent(next)}">登入</a>` : `還沒有帳號？<a href="/signup?next=${encodeURIComponent(next)}">註冊</a>`}</p>`,
  { status: error ? 400 : 200 });
}

async function signup(request: Request, env: Env) {
  const form = await request.formData();
  const next = safeNext(form.get("next"));
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  if (!env.INVITE_CODE || String(form.get("invite") ?? "") !== env.INVITE_CODE) return authForm("signup", next, "邀請碼不正確", email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) return authForm("signup", next, "請輸入有效的 Email 和至少 8 個字元的密碼", email);
  const id = crypto.randomUUID();
  const { meta } = await env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (email) DO NOTHING",
  ).bind(id, email, await hashPassword(password), Date.now()).run();
  if (meta.changes !== 1) return authForm("signup", next, "這個 Email 已經註冊過，請直接登入", email);
  return startSession(env, id, next);
}

async function login(request: Request, env: Env) {
  const form = await request.formData();
  const next = safeNext(form.get("next"));
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const user = await env.DB.prepare("SELECT id, password_hash FROM users WHERE email = ?").bind(email)
    .first<{ id: string; password_hash: string }>();
  // 帳號不存在時也算一次雜湊，讓回應時間一致
  const valid = await verifyPassword(String(form.get("password") ?? ""), user?.password_hash ?? "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
  if (!user || !valid) return authForm("login", next, "Email 或密碼不正確", email);
  return startSession(env, user.id, next);
}

async function settings(request: Request, env: Env, user: { id: string; email: string; apify_token_hint: string | null }, message = "", error = "") {
  const origin = new URL(request.url).origin;
  const today = new Date().toISOString().slice(0, 10);
  const usage = await env.DB.prepare("SELECT count FROM usage WHERE user_id = ? AND day = ?").bind(user.id, today).first<{ count: number }>();
  const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND status = 'done'").bind(user.id).first<{ n: number }>();
  const whisper = await env.DB.prepare("SELECT seconds FROM whisper_usage WHERE day = ?").bind(today).first<{ seconds: number }>();
  const whisperMinutes = Math.round((whisper?.seconds ?? 0) / 60);
  const sealed = await env.DB.prepare("SELECT apify_token FROM users WHERE id = ?").bind(user.id).first<{ apify_token: string | null }>();
  const quota = sealed?.apify_token
    ? await decryptSecret(sealed.apify_token, env.ENCRYPTION_KEY, user.id).then((token) => apifyQuota(token)).catch(() => null)
    : null;
  const apifyLine = !sealed?.apify_token ? "尚未設定 Apify 金鑰"
    : quota ? `本月約剩 <strong>${quota.remainingPosts} 篇</strong>（已用 $${quota.usedUsd.toFixed(2)} / $${quota.limitUsd}，${escape(taipeiDate(quota.resetsAt))}後重置）`
    : "暫時查不到 Apify 用量";
  return page("設定", `<h1>設定</h1><p>登入身分：${escape(user.email)}</p>
${message ? `<p class="ok">${escape(message)}</p>` : ""}${error ? `<p class="error">${escape(error)}</p>` : ""}
<h2>1. Apify 金鑰</h2>
<p>用來抓取 Instagram，費用由你的 Apify 帳號支付，免費方案每月有 $5 額度。</p>
<div class="box">${user.apify_token_hint ? `目前的金鑰：結尾 <code>${escape(user.apify_token_hint)}</code>` : "尚未設定"}</div>
<ol><li>到 <a href="https://console.apify.com/sign-up" target="_blank" rel="noopener">Apify</a> 註冊（免費）</li>
<li>打開 <a href="https://console.apify.com/settings/integrations" target="_blank" rel="noopener">API 金鑰頁面</a>，複製 Personal API token</li>
<li>貼到下方並儲存</li></ol>
<form method="post" action="/settings/apify"><label for="token">Apify API token</label>
<input id="token" name="token" type="password" required autocomplete="off" placeholder="apify_api_..."><button>儲存金鑰</button></form>
<h2>2. 加到 Claude</h2>
<ol><li>在電腦上打開 <a href="https://claude.ai/customize/connectors" target="_blank" rel="noopener">Claude 的連接器設定</a></li>
<li>選「新增自訂連接器」，名稱填「IG 轉文字」，網址貼上：<br><code>${escape(origin)}/mcp</code></li>
<li>按「連接」，用這個帳號登入並允許</li>
<li>在同一頁連上 Notion</li>
<li>之後在 Claude（手機也可以）貼 IG 連結，例如：「幫我轉這篇，整理到我的腳本方法」</li></ol>
<p>Claude 免費版只能新增 1 個自訂連接器。</p>
<h2>3. 額度</h2>
<div class="box"><strong>抓 IG（你的 Apify）</strong><br>${apifyLine}</div>
<div class="box"><strong>轉文字（全站共用）</strong><br>今天已用約 ${whisperMinutes} / ${WHISPER_FREE_MINUTES} 分鐘，每天早上 8 點重置（估算值）</div>
<div class="box"><strong>你的每日上限</strong><br>今天：${usage?.count ?? 0} / ${escape(env.DAILY_LIMIT)} 篇<br>累計已轉：${total?.n ?? 0} 篇</div>
<h2>帳號</h2>
<form method="post" action="/logout"><button class="secondary">登出</button></form>
<form method="post" action="/settings/delete"><p>刪除帳號會一併刪除金鑰和所有逐字稿，無法復原。</p>
<label for="confirm">輸入「刪除」確認</label><input id="confirm" name="confirm" autocomplete="off"><button class="danger">刪除帳號和所有資料</button></form>`);
}

async function saveApifyToken(request: Request, env: Env, user: { id: string; email: string; apify_token_hint: string | null }) {
  const token = String((await request.formData()).get("token") ?? "").trim();
  if (!/^apify_api_[A-Za-z0-9]{20,}$/.test(token)) return settings(request, env, user, "", "格式不正確，Apify 金鑰應以 apify_api_ 開頭");
  // 先確認金鑰有效再存
  const check = await fetch("https://api.apify.com/v2/users/me", { headers: { Authorization: `Bearer ${token}` } });
  if (!check.ok) return settings(request, env, user, "", "Apify 不接受這組金鑰，請重新複製");
  const hint = token.slice(-4);
  await env.DB.prepare("UPDATE users SET apify_token = ?, apify_token_hint = ? WHERE id = ?")
    .bind(await encryptSecret(token, env.ENCRYPTION_KEY, user.id), hint, user.id).run();
  return settings(request, env, { ...user, apify_token_hint: hint }, "已儲存 Apify 金鑰");
}

function consentPage(details: ConsentDescription, handle: string, email: string) {
  const name = escape(details.clientName);
  return page("授權", `<h1>允許「${name}」使用你的帳號？</h1>
<div class="box">${details.clientDomain ? `發布者：<strong>${escape(details.clientDomain)}</strong>` : "這個應用程式自行登記名稱，名稱未經驗證。"}<br>
授權後會傳送到：<strong>${escape(details.redirectHost)}</strong><br>登入身分：${escape(email)}</div>
${details.redirectIsLoopback ? `<p class="error">授權會傳到你電腦上的程式。只有在你剛剛從該程式開始登入時才繼續。</p>` : ""}
<p>允許後，對方可以用你的 Apify 金鑰轉錄 Instagram 貼文，並讀取你轉過的結果。</p>
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
${details.scope.map((scope) => `<input type="hidden" name="scope" value="${escape(scope)}">`).join("")}
<button name="decision" value="approve">允許</button> <button class="secondary" name="decision" value="deny">拒絕</button></form>`);
}

async function authorize(request: Request, env: WebEnv) {
  const user = await currentUser(request, env);
  const url = new URL(request.url);
  if (!user) return redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      const response = consentPage(details, consent.handle, user.email);
      consent.headers.forEach((value, key) => response.headers.append(key, value));
      return response;
    }
    if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const approved = await oauth.approveConsent(request, handle, { scope: form.getAll("scope").map(String) });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: user.id,
      metadata: {},
      scope: approved.request.scope,
      props: { userId: user.id },
    });
    return redirect(redirectTo, approved.headers);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "無法驗證這個應用程式";
      return page("授權失敗", `<h1>授權失敗</h1><p class="error">${escape(message)}</p><p>請回到 Claude 重新連接。</p>`, { status: 400 });
    }
    throw error;
  }
}

export const webHandler = {
  async fetch(request: Request, baseEnv: Env): Promise<Response> {
    const env = baseEnv as WebEnv; // OAuthProvider 會注入 OAUTH_PROVIDER
    const url = new URL(request.url);
    const method = request.method;
    if (url.pathname === "/authorize") return authorize(request, env);
    if (method === "POST" && !sameOrigin(request)) return new Response("Forbidden", { status: 403 });
    const next = safeNext(url.searchParams.get("next"));

    if (url.pathname === "/signup") return method === "POST" ? signup(request, env) : authForm("signup", next);
    if (url.pathname === "/login") return method === "POST" ? login(request, env) : authForm("login", next);

    const user = await currentUser(request, env);
    if (url.pathname === "/") return redirect(user ? "/settings" : "/login");
    if (!user) return redirect(`/login?next=${encodeURIComponent(url.pathname)}`);

    if (url.pathname === "/settings" && method === "GET") return settings(request, env, user);
    if (url.pathname === "/settings/apify" && method === "POST") return saveApifyToken(request, env, user);
    if (url.pathname === "/logout" && method === "POST") {
      await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id).run();
      return redirect("/login", new Headers({ "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` }));
    }
    if (url.pathname === "/settings/delete" && method === "POST") {
      if ((await request.formData()).get("confirm") !== "刪除") return settings(request, env, user, "", "請輸入「刪除」確認");
      await env.DB.batch(["items", "usage", "sessions"].map((table) =>
        env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(user.id)).concat(
        env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id)));
      // 撤銷所有已發給 Claude 的授權
      for (let cursor: string | undefined; ;) {
        const grants = await env.OAUTH_PROVIDER.listUserGrants(user.id, { cursor });
        await Promise.all(grants.items.map((grant) => env.OAUTH_PROVIDER.revokeGrant(grant.id, user.id)));
        if (!(cursor = grants.cursor)) break;
      }
      return page("已刪除", `<h1>帳號已刪除</h1><p class="ok">你的金鑰和所有逐字稿都已刪除。</p><p>也請到 Claude 的連接器設定移除「IG 轉文字」。</p>`,
        { headers: { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` } });
    }
    return new Response("Not found", { status: 404 });
  },
};
