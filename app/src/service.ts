// 核心流程：IG 連結 → 抓取 → 轉錄 → 存結果
import { collectMedia, downloadMedia, parseLink, scrapePost, UserError } from "./instagram";
import { normalizeChinese, type Transcriber } from "./transcribe";

export const LIMITS = {
  videoSeconds: 15 * 60,
  mediaBytes: 300 * 1024 * 1024,
  images: 20,
  processingTimeoutMs: 10 * 60 * 1000, // 卡在處理中超過這個時間就允許重試
};

export interface Result {
  shortcode: string;
  url: string;
  type?: string;
  owner?: string;
  caption: string;
  transcripts: { video: number; text: string; language?: string }[];
  images: string[];
  notes: string[];
}

export interface Store {
  getItem(userId: string, shortcode: string): Promise<{ status: string; result: string | null; updatedAt: number } | null>;
  claimItem(userId: string, shortcode: string, now: number, staleBefore: number): Promise<boolean>;
  saveItem(userId: string, shortcode: string, result: Result, now: number): Promise<void>;
  releaseItem(userId: string, shortcode: string): Promise<void>;
  incrementUsage(userId: string, day: string, limit: number): Promise<boolean>;
  getApifyToken(userId: string): Promise<string | null>;
  addWhisperSeconds(day: string, seconds: number): Promise<void>;
}

export interface Deps {
  store: Store;
  transcribe: Transcriber;
  fetcher?: typeof fetch;
  now?: () => number;
  dailyLimit: number;
}

export type Outcome = { kind: "done"; result: Result; cached: boolean } | { kind: "processing" };

export async function transcribeInstagram(deps: Deps, userId: string, link: string): Promise<Outcome> {
  const { shortcode, url } = parseLink(link);
  const now = deps.now?.() ?? Date.now();
  const existing = await deps.store.getItem(userId, shortcode);
  if (existing?.status === "done" && existing.result) {
    return { kind: "done", result: JSON.parse(existing.result), cached: true };
  }
  if (!(await deps.store.claimItem(userId, shortcode, now, now - LIMITS.processingTimeoutMs))) {
    return { kind: "processing" };
  }
  try {
    const token = await deps.store.getApifyToken(userId);
    if (!token) throw new UserError("還沒設定 Apify 金鑰，請先到設定頁填寫");
    const day = new Date(now).toISOString().slice(0, 10);
    if (!(await deps.store.incrementUsage(userId, day, deps.dailyLimit))) {
      throw new UserError(`今天已達 ${deps.dailyLimit} 篇的上限，明天再試`);
    }
    const result = await build(deps, token, url, shortcode, day);
    await deps.store.saveItem(userId, shortcode, result, deps.now?.() ?? Date.now());
    return { kind: "done", result, cached: false };
  } catch (error) {
    await deps.store.releaseItem(userId, shortcode);
    throw error;
  }
}

async function build(deps: Deps, token: string, url: string, shortcode: string, day: string): Promise<Result> {
  const post = await scrapePost(token, url, shortcode, deps.fetcher);
  const { videos, images } = collectMedia(post);
  const result: Result = {
    shortcode, url, type: post.type, owner: post.ownerUsername, caption: post.caption ?? "",
    transcripts: [], images: images.slice(0, LIMITS.images), notes: [],
  };
  if (images.length > LIMITS.images) result.notes.push(`輪播共 ${images.length} 張，只處理前 ${LIMITS.images} 張`);

  for (const [index, video] of videos.entries()) {
    const number = index + 1;
    if ((video.duration ?? 0) > LIMITS.videoSeconds) {
      result.notes.push(`影片 ${number} 長 ${Math.round(video.duration! / 60)} 分鐘，超過 15 分鐘上限，未轉錄`);
      continue;
    }
    // 有獨立聲音檔就用它：檔案小，也避免影片檔沒有聲音
    const { bytes } = await downloadMedia(video.audioUrl ?? video.videoUrl, LIMITS.mediaBytes, deps.fetcher);
    const raw = await deps.transcribe(bytes);
    if (raw.seconds) await deps.store.addWhisperSeconds(day, raw.seconds);
    const transcription = normalizeChinese(raw);
    if (transcription.text) result.transcripts.push({ video: number, ...transcription });
    else result.notes.push(`影片 ${number} 沒有偵測到說話內容，可能只有配樂`);
  }
  return result;
}
