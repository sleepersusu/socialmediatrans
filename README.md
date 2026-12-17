# socialmediatrans

**在 Claude 貼上 Instagram 連結，自動轉成文字，整理成繁體中文重點，存進你的 Notion。**

給大量收集 IG 內容當參考的創作者使用，例如內容策略、腳本寫法、行銷技巧。不用另外開網站，也沒有每日次數或月費限制，只需付給抓取服務的小額用量費。

```
你：幫我轉這篇，整理到 Notion 的「腳本方法」
    https://www.instagram.com/reel/xxxx/

Claude：已存到「腳本方法」。重點：
    1. 開頭用「想要的結果」當 hook，比神祕感更能留住人
    2. ……
```

## 功能

- **影片和 Reels：** 抓取貼文文案，並把影片語音轉成逐字稿
- **輪播和圖片貼文：** 把圖片交給 Claude 讀出圖上的文字
- **中文轉成台灣繁體**；英文內容由 Claude 整理成繁中重點，並保留原文
- **存進 Notion 的位置和分類由你決定**，Claude 會照該頁面既有的格式填寫
- **同一篇重貼不重複收費**，直接回傳先前的結果
- **設定頁會顯示剩餘額度**：Apify 本月約剩幾篇、今天轉了幾分鐘

## 運作方式

```mermaid
flowchart LR
    U[你在 Claude 貼 IG 連結] --> C[Claude]
    C -- 呼叫連接器 --> W[本專案<br>Cloudflare Worker]
    W -- 用你的金鑰抓取 --> A[Apify]
    W -- 語音轉文字 --> AI[Workers AI<br>Whisper]
    W -- 文案、逐字稿、圖片 --> C
    C -- 整理後存檔 --> N[你的 Notion]
```

本專案是一個 Claude 的[自訂連接器](https://claude.com/docs/connectors/custom/add-unlisted.md)（MCP 伺服器），加上一頁設定網站。整理和存進 Notion 由 Claude 和 Notion 官方連接器完成。

## 使用方式

需要：Claude 帳號（免費版也可以）、Notion 帳號、Apify 帳號（免費）、管理者給的網址和邀請碼。

1. **註冊：** 打開設定網站，用 Email、密碼和邀請碼註冊。
2. **填 Apify 金鑰：** 到 [Apify](https://console.apify.com/sign-up) 免費註冊，在 [API 金鑰頁面](https://console.apify.com/settings/integrations)複製 Personal API token，貼到設定頁。
3. **加到 Claude：** 在電腦打開 [Claude 的連接器設定](https://claude.ai/customize/connectors)，新增自訂連接器，網址填設定頁顯示的 `https://<網址>/mcp`，按「連接」並允許。
4. **連上 Notion：** 在同一頁連接 Notion 官方連接器。
5. **開始使用：** 在 Claude（手機也可以）貼 IG 連結，並說要存到哪裡。

Claude 免費版只能新增 1 個自訂連接器。

### 讓 Claude 自動分類

在 Claude 建一個專案，把下面這段放進專案說明，之後只要貼連結就好：

```
我貼 Instagram 連結時：
1. 用「IG 轉文字」取得內容
2. 用繁體中文整理：一句話標題、3–5 個重點、適用情境、主題標籤，最後附原文逐字稿
3. 分類：講整體內容方向的，存到 Notion「內容方向」；教寫腳本或拍片技巧的，存到「腳本方法」
4. 不確定分類時再問我
```

## 費用

| 項目 | 誰付 | 免費額度 | 超過之後 |
|---|---|---|---|
| 抓取 IG（Apify） | 每位使用者 | 每月 $5，約 1,800 篇 | 每篇約 $0.0027 |
| 語音轉文字（Workers AI Whisper） | 部署者 | 每天約 200 分鐘語音（估算） | 每分鐘約 $0.0005 |
| 主機、資料庫（Cloudflare） | 部署者 | 小量使用在免費方案內 | 依 Cloudflare 方案 |
| 整理內容（Claude） | 每位使用者 | 依個人 Claude 方案 | 依個人 Claude 方案 |

以上是 2026-12 的公開價格，實際以各服務為準。

## 限制

| 項目 | 上限 |
|---|---|
| 影片長度 | 每支 15 分鐘 |
| 輪播圖 | 每篇 20 張；圖片總大小 3MB |
| 每人每天 | 100 篇 |

- 不支援私人帳號、已刪除、有年齡限制的貼文，也不支援限時動態。
- 影片畫面上的文字（字卡、字幕）不會讀取。
- 只有配樂、沒有人說話的影片，只會回傳文案。
- 圖片不會存進 Notion，因為 IG 的圖片網址會過期。
- 目前只支援 Instagram。

## 隱私與安全

- Apify 金鑰以 AES-GCM 加密保存，並綁定帳號，頁面只顯示末 4 碼。
- 影片和聲音只在處理時暫存於記憶體，轉完即丟棄；只保留文字和原始連結。
- 每個人只拿得到自己的結果；可在設定頁刪除帳號和所有資料，並撤銷 Claude 的授權。
- 註冊需要邀請碼，避免陌生人使用部署者的轉錄額度。
- Claude 透過 OAuth 2.1 授權連接，不會拿到你的密碼。

## 使用前請注意

Instagram 的服務條款禁止未經許可的自動抓取，本專案透過第三方服務 Apify 取得公開內容，並未獲得 Meta 授權。貼文的著作權屬於原作者。建議只用於個人學習和整理重點，不要重新發布他人的逐字稿或影片。公開提供服務前，請先取得法律意見。

## 自己部署

需要 Node.js 24 以上和 Cloudflare 帳號。

```sh
cd app
npm install
npx wrangler login
npx wrangler deploy                                   # 第一次會自動建立 D1 資料庫和 KV
npx wrangler d1 migrations apply socialmediatrans --remote
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
npx wrangler secret put INVITE_CODE                   # 自訂邀請碼
```

接著把 `app/wrangler.jsonc` 的 `MCP_RESOURCE` 改成部署後的網址加 `/mcp`，再執行一次 `npx wrangler deploy`。

- `ENCRYPTION_KEY` 設定後不能更換，否則已儲存的金鑰無法解密。
- 換網址後，所有使用者都要在 Claude 重新加入連接器。

本機開發和測試方式見 [app/README.md](app/README.md)。

## 專案結構

```
app/                Cloudflare Worker：Claude 連接器和設定網站
  src/mcp.ts        連接器工具 transcribe_instagram
  src/service.ts    抓取 → 轉錄 → 快取、上限檢查
  src/web.ts        註冊、登入、金鑰設定、授權頁、額度
  migrations/       D1 資料表
  test/             單元測試和端到端測試
probe/              開發前的可行性測試（Python）
docs/spec.md        規格、設計決策和測試結果
```

## 測試

```sh
cd app && npm test                    # 單元測試
uv run probe/test_probe.py            # 可行性測試程式的離線測試
```

用真實連結跑可行性測試：在根目錄建立 `.env`（`APIFY_TOKEN=...`）和 `links.txt`（每行一個連結），執行 `uv run --env-file .env probe/probe.py links.txt --local`，結果在 `out/report.md`。

可行性測試用 11 支真實 Reels 比較 Whisper 和 Apify 的轉錄，Apify 有 7 支漏句，因此改用 Whisper。詳見 [docs/spec.md](docs/spec.md#可行性測試結果2026-12-17)。

## 授權

尚未指定授權條款。
