# IG 轉文字連接器

Claude 的自訂連接器：貼 Instagram 連結，回傳文案、逐字稿和輪播圖。部署在 Cloudflare Workers。

## 架構

- `src/index.ts`：OAuth 入口，`/mcp` 給 Claude，其他路徑是設定網站
- `src/mcp.ts`：連接器工具 `transcribe_instagram`
- `src/service.ts`：抓取 → 轉錄 → 存結果，含快取、每日上限、長度限制
- `src/web.ts`：註冊（需要邀請碼）、登入、Apify 金鑰、授權頁、刪除帳號
- `src/instagram.ts`：解析連結、呼叫 Apify、下載媒體
- `src/transcribe.ts`：Workers AI Whisper、簡轉繁
- `src/crypto.ts`：密碼雜湊、金鑰加密
- `migrations/`：D1 資料表

費用：Apify 由每位使用者的金鑰支付；Whisper 由部署者的 Cloudflare 帳號支付（Workers AI 每天有免費額度）。

## 本機開發

```sh
npm install
cp .dev.vars.example .dev.vars   # 填入 ENCRYPTION_KEY 和 INVITE_CODE
npm run db:local
npm run dev                      # http://localhost:8787
npm test                         # 單元測試
node test/e2e.mjs http://localhost:8787 <邀請碼> <Apify 金鑰> [IG 連結]   # 端到端測試
```

Workers AI 在本機也會呼叫雲端，需要先 `npx wrangler login`。

## 部署

```sh
npx wrangler deploy                                   # 第一次會建立 D1 和 KV
npm run db:remote
npx wrangler secret put ENCRYPTION_KEY                # openssl rand -base64 32
npx wrangler secret put INVITE_CODE
```

`wrangler.jsonc` 的 `MCP_RESOURCE` 必須是正式網址加 `/mcp`（目前是 https://socialmediatrans.salufil.workers.dev/mcp），本機開發時由 `.dev.vars` 覆寫。`ENCRYPTION_KEY` 一旦設定就不能更換，否則已存的金鑰無法解密。
