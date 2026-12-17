# socialmediatrans

在 Claude 貼上 Instagram 連結，取得繁體中文逐字稿，整理後存進自己的 Notion。

目前狀態：開發前的可行性測試。規格見 [docs/spec.md](docs/spec.md)。

## 執行可行性測試

需要 [uv](https://docs.astral.sh/uv/)，以及 Apify 的 API 金鑰。ElevenLabs 金鑰可不填，填了就會一起比較。

1. 執行 `cp .env.example .env`，把金鑰填進 `.env`（不會進版本控制）。
2. 建立 `links.txt`，每行放一個公開的 IG 貼文或 Reels 連結。
3. 執行 `uv run --env-file .env probe/probe.py links.txt --local`。`--local` 會在本機跑 Whisper，第一次要下載約 1.6GB 的模型。
4. 查看 `out/report.md`。

這會使用服務額度，預設最多處理 20 支。離線測試不會呼叫付費服務：`uv run probe/test_probe.py`。
