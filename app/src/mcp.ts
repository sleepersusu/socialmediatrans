import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { apifyQuota, downloadMedia, UserError } from "./instagram";
import { type Result, transcribeInstagram } from "./service";
import { d1Store } from "./store";
import { workersAiWhisper } from "./transcribe";

const IMAGE_BUDGET_BYTES = 3 * 1024 * 1024; // 輪播圖回傳給 Claude 的總大小上限

const INSTRUCTIONS = `這個工具把 Instagram 貼文轉成文字。
- 使用者貼 Instagram 連結時，呼叫 transcribe_instagram。
- 回傳的逐字稿可能是英文；整理給使用者時，除非使用者另有要求，用繁體中文寫重點，並保留原文逐字稿。
- 輪播圖會以圖片回傳，請讀出圖上的文字一起整理。
- 使用者要求存到 Notion 時，用 Notion 工具存到使用者指定的位置，照該位置既有的欄位和格式填寫。不確定分類或位置時才詢問。
- 回傳「處理中」時，請使用者稍後再貼同一個連結，不會重複扣額度。`;

function formatResult(result: Result, cached: boolean) {
  const lines = [
    `# Instagram ${result.type === "Sidecar" ? "輪播貼文" : result.type === "Video" ? "影片" : "貼文"}`,
    `- 連結：${result.url}`,
    `- 作者：@${result.owner ?? "未知"}`,
  ];
  if (cached) lines.push("- 之前轉過，直接回傳先前的結果，未重新扣額度");
  if (result.notes.length) lines.push("", "## 注意", ...result.notes.map((note) => `- ${note}`));
  lines.push("", "## 貼文文案", result.caption || "（沒有文案）");
  for (const transcript of result.transcripts) {
    lines.push("", `## 逐字稿${result.transcripts.length > 1 ? `（影片 ${transcript.video}）` : ""}（語言：${transcript.language ?? "未知"}）`, transcript.text);
  }
  if (result.images.length) lines.push("", `## 輪播圖`, `共 ${result.images.length} 張，附在下方，請讀出圖上的文字。`);
  return lines.join("\n");
}

async function imageContent(urls: string[]) {
  const content: { type: "image"; data: string; mimeType: string }[] = [];
  let used = 0;
  for (const url of urls) {
    try {
      const { bytes, type } = await downloadMedia(url, IMAGE_BUDGET_BYTES - used);
      used += bytes.length;
      content.push({ type: "image", data: bytes.toString("base64"), mimeType: type.startsWith("image/") ? type : "image/jpeg" });
    } catch {
      break; // 超過大小上限或連結過期，就只回傳已取得的圖片
    }
  }
  return content;
}

function createServer() {
  const server = new McpServer({ name: "socialmediatrans", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  server.registerTool(
    "transcribe_instagram",
    {
      title: "Instagram 轉文字",
      description: "輸入公開的 Instagram 貼文或 Reels 連結，回傳作者、貼文文案、影片逐字稿，以及輪播圖圖片。",
      inputSchema: { url: z.string().describe("Instagram 貼文或 Reels 連結，例如 https://www.instagram.com/reel/xxxx/") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ url }) => {
      const userId = String(getMcpAuthContext()?.props.userId ?? "");
      if (!userId) return { isError: true, content: [{ type: "text", text: "請重新登入連接器" }] };
      try {
        const store = d1Store(env.DB, env.ENCRYPTION_KEY);
        const outcome = await transcribeInstagram({
          store,
          transcribe: workersAiWhisper(env.AI),
          dailyLimit: Number(env.DAILY_LIMIT),
        }, userId, url);
        if (outcome.kind === "processing") {
          return { content: [{ type: "text", text: "這篇正在處理中，請 1–2 分鐘後再貼一次同一個連結，不會重複扣額度。" }] };
        }
        let text = formatResult(outcome.result, outcome.cached);
        const quota = await store.getApifyToken(userId).then((token) => (token ? apifyQuota(token) : null)).catch(() => null);
        if (quota) text += `\n\n---\nApify 本月約剩 ${quota.remainingPosts} 篇（已用 $${quota.usedUsd.toFixed(2)} / $${quota.limitUsd}）`;
        return { content: [{ type: "text", text }, ...(await imageContent(outcome.result.images))] };
      } catch (error) {
        if (error instanceof UserError) return { isError: true, content: [{ type: "text", text: error.message }] };
        console.error("transcribe_instagram failed", error);
        return { isError: true, content: [{ type: "text", text: "處理時發生錯誤，請稍後再試。" }] };
      }
    },
  );
  return server;
}

export const mcpHandler = createMcpHandler(createServer);
