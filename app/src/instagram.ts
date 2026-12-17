// 解析 IG 連結，透過 Apify 抓取貼文
const APIFY_SCRAPER = "https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items?timeout=120";
const MEDIA_HOSTS = ["cdninstagram.com", "fbcdn.net"];

export class UserError extends Error {}

// Apify 免費方案的公開單價，用來把剩餘金額換算成篇數
export const APIFY_USD_PER_POST = 0.0027;

export interface ApifyQuota {
  usedUsd: number;
  limitUsd: number;
  remainingPosts: number;
  resetsAt: string;
}

export async function apifyQuota(token: string, fetcher: typeof fetch = fetch): Promise<ApifyQuota | null> {
  const response = await fetcher("https://api.apify.com/v2/users/me/limits", { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) return null;
  const { data } = (await response.json()) as {
    data?: { limits?: { maxMonthlyUsageUsd?: number }; current?: { monthlyUsageUsd?: number }; monthlyUsageCycle?: { endAt?: string } };
  };
  const limitUsd = data?.limits?.maxMonthlyUsageUsd;
  const usedUsd = data?.current?.monthlyUsageUsd;
  if (limitUsd === undefined || usedUsd === undefined) return null;
  return {
    usedUsd, limitUsd,
    remainingPosts: Math.max(0, Math.floor((limitUsd - usedUsd) / APIFY_USD_PER_POST)),
    resetsAt: data?.monthlyUsageCycle?.endAt ?? "",
  };
} // 可以直接顯示給使用者的錯誤

export function parseLink(text: string) {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new UserError("這不是有效的網址");
  }
  if (!["http:", "https:"].includes(url.protocol) || !["instagram.com", "www.instagram.com"].includes(url.hostname)) {
    throw new UserError("目前只支援 Instagram 連結");
  }
  const match = url.pathname.match(/^\/(?:[\w.]+\/)?(p|reel|reels)\/([\w-]+)\/?$/);
  if (!match) throw new UserError("請貼單篇貼文或 Reels 的連結，不支援個人頁面或限時動態");
  const shortcode = match[2];
  return { shortcode, url: `https://www.instagram.com/${match[1] === "p" ? "p" : "reel"}/${shortcode}/` };
}

export interface Post {
  shortCode?: string;
  type?: string;
  caption?: string;
  ownerUsername?: string;
  videoUrl?: string;
  audioUrl?: string;
  displayUrl?: string;
  videoDuration?: number;
  childPosts?: Post[];
  error?: string;
  errorDescription?: string;
}

export function collectMedia(post: Post) {
  const videos: { videoUrl: string; audioUrl?: string; duration?: number }[] = [];
  const images: string[] = [];
  for (const part of post.childPosts?.length ? post.childPosts : [post]) {
    if (part.videoUrl) videos.push({ videoUrl: part.videoUrl, audioUrl: part.audioUrl, duration: part.videoDuration });
    else if (part.displayUrl) images.push(part.displayUrl);
  }
  return { videos, images };
}

export async function scrapePost(token: string, url: string, shortcode: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(APIFY_SCRAPER, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ directUrls: [url], resultsType: "posts", resultsLimit: 1 }),
  });
  if (response.status === 401) throw new UserError("Apify 金鑰無效，請到設定頁更新");
  if (response.status === 402 || response.status === 403) {
    throw new UserError("Apify 額度已用完或帳號受限，請到 Apify 查看用量");
  }
  if (!response.ok) throw new Error(`Apify HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const items = (await response.json()) as Post[];
  const post = items.find((item) => item.shortCode === shortcode);
  if (post) return post;
  const failure = items.find((item) => item.error);
  if (failure?.error === "restricted_page") throw new UserError("這篇貼文有年齡或地區限制，無法在未登入的情況下讀取");
  if (failure) throw new UserError(`抓不到這篇貼文，可能是私人帳號或已刪除（${failure.errorDescription ?? failure.error}）`);
  throw new UserError("抓不到這篇貼文，可能是私人帳號或已刪除");
}

export function isMediaUrl(text: string) {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && MEDIA_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

export async function downloadMedia(url: string, maxBytes: number, fetcher: typeof fetch = fetch) {
  if (!isMediaUrl(url)) throw new Error("非預期的媒體網域");
  // 不跟隨重新導向，避免被導到非 IG 的網址
  const response = await fetcher(url, { redirect: "manual" });
  if (response.status !== 200 || !response.body) throw new Error(`媒體下載失敗：HTTP ${response.status}`);
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new UserError("檔案太大，超過處理上限");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxBytes) throw new UserError("檔案太大，超過處理上限");
    chunks.push(chunk);
  }
  return { bytes: Buffer.concat(chunks), type: response.headers.get("content-type") ?? "" };
}
