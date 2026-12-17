// 本機端到端測試：node test/e2e.mjs <base> <invite> <apifyToken> <igLink>
const [base, invite, apifyToken, link] = process.argv.slice(2);
const origin = new URL(base).origin;
let cookie = "";
const log = (...a) => console.log(...a);
async function req(path, init = {}) {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("Cookie", cookie);
  if (init.method === "POST" && !headers.has("Origin") && !init.noOrigin) headers.set("Origin", origin);
  const res = await fetch(new URL(path, base), { ...init, headers, redirect: "manual" });
  for (const c of res.headers.getSetCookie()) if (c.startsWith("__Host-session=")) cookie = c.split(";")[0];
  return res;
}
const form = (o) => new URLSearchParams(o);
const expect = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); process.exit(1); } log("ok -", msg); };

let r = await req("/settings"); expect(r.status === 303 && r.headers.get("location").startsWith("/login"), "未登入會導到登入頁");
r = await req("/signup", { method: "POST", body: form({ email: "a@example.com", password: "password123", invite: "wrong", next: "/settings" }) });
expect(r.status === 400 && (await r.text()).includes("邀請碼不正確"), "邀請碼錯誤會被拒");
r = await req("/signup", { method: "POST", noOrigin: true, body: form({ email: "a@example.com", password: "password123", invite }) });
expect(r.status === 403, "跨站表單會被拒");
r = await req("/signup", { method: "POST", body: form({ email: "A@example.com", password: "password123", invite, next: "//evil.test" }) });
expect(r.status === 303 && r.headers.get("location") === "/settings" && cookie, "註冊成功並登入，外部跳轉被擋");
r = await req("/settings/apify", { method: "POST", body: form({ token: "apify_api_" + "x".repeat(30) }) });
expect((await r.text()).includes("Apify 不接受"), "無效金鑰不會被存");
r = await req("/settings/apify", { method: "POST", body: form({ token: apifyToken }) });
let html = await r.text();
expect(html.includes("已儲存") && html.includes(apifyToken.slice(-4)) && !html.includes(apifyToken.slice(10, 30)), "有效金鑰已儲存，頁面只顯示末 4 碼");

// 模擬 Claude：動態註冊 + PKCE
const meta = await (await fetch(new URL("/.well-known/oauth-protected-resource/mcp", base))).json().catch(() => null);
log("resource metadata:", JSON.stringify(meta));
const unauth = await fetch(new URL("/mcp", base), { method: "POST" });
expect(unauth.status === 401, "沒有授權呼叫連接器會被拒（401）");
const redirectUri = "https://claude.ai/api/mcp/auth_callback";
const client = await (await fetch(new URL("/oauth/register", base), { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }) })).json();
expect(client.client_id, "Claude 可以註冊為應用程式");
const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
const resource = new URL("/mcp", base).href;
const auth = `/authorize?${form({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, scope: "mcp:use", state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource })}`;
r = await req(auth); html = await r.text();
expect(r.status === 200 && html.includes("允許「Claude」") && html.includes("claude.ai"), "授權頁顯示應用名稱和導向網域");
const consentCookies = r.headers.getSetCookie().map((c) => c.split(";")[0]);
const handle = html.match(/name="handle" value="([^"]+)"/)[1];
const saved = cookie; cookie = [saved, ...consentCookies].join("; ");
r = await req("/authorize", { method: "POST", body: form({ handle, decision: "approve", scope: "mcp:use" }) });
cookie = saved;
const location = r.headers.get("location") ?? "";
expect(location.startsWith(redirectUri) && location.includes("code="), "按允許後導回 Claude 並帶授權碼");
const code = new URL(location).searchParams.get("code");
const token = await (await fetch(new URL("/oauth/token", base), { method: "POST",
  body: form({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier, resource }) })).json();
expect(token.access_token, "換到存取權杖");

async function mcp(body) {
  const res = await fetch(new URL("/mcp", base), { method: "POST", headers: { Authorization: `Bearer ${token.access_token}`,
    "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" }, body: JSON.stringify(body) });
  const text = await res.text();
  const data = text.trim().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop();
  return { status: res.status, json: data ? JSON.parse(data) : text };
}
let m = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } });
expect(m.status === 200 && m.json.result?.serverInfo?.name === "socialmediatrans", "連接器初始化成功");
log("instructions:", (m.json.result.instructions ?? "").slice(0, 40));
m = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
expect(m.json.result?.tools?.map((t) => t.name).join() === "transcribe_instagram", "Claude 看得到 transcribe_instagram");
m = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "transcribe_instagram", arguments: { url: "https://example.com/x" } } });
expect(m.json.result?.isError && m.json.result.content[0].text.includes("Instagram"), "非 IG 連結回傳清楚錯誤");
if (link) {
  const t = Date.now();
  m = await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "transcribe_instagram", arguments: { url: link } } });
  log(`真實轉錄（${((Date.now() - t) / 1000).toFixed(1)} 秒）：`, JSON.stringify(m.json.result ?? m.json).slice(0, 900));
}
r = await req("/settings"); html = await r.text();
log("用量：", html.match(/今天：[^<]+/)?.[0]);
