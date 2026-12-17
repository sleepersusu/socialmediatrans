import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from "../src/crypto";
import { apifyQuota, collectMedia, isMediaUrl, parseLink, UserError } from "../src/instagram";
import { type Result, type Store, transcribeInstagram } from "../src/service";

const CDN = "https://scontent.cdninstagram.com";
const KEY = Buffer.alloc(32, 7).toString("base64");

function memoryStore(token: string | null = "apify_api_test") {
  const items = new Map<string, { status: string; result: string | null; updatedAt: number }>();
  const usage = new Map<string, number>();
  const store: Store = {
    async getItem(user, code) { return items.get(`${user}/${code}`) ?? null; },
    async claimItem(user, code, now, staleBefore) {
      const item = items.get(`${user}/${code}`);
      if (item && !(item.status === "processing" && item.updatedAt < staleBefore)) return false;
      items.set(`${user}/${code}`, { status: "processing", result: null, updatedAt: now });
      return true;
    },
    async saveItem(user, code, result: Result, now) { items.set(`${user}/${code}`, { status: "done", result: JSON.stringify(result), updatedAt: now }); },
    async releaseItem(user, code) { if (items.get(`${user}/${code}`)?.status === "processing") items.delete(`${user}/${code}`); },
    async incrementUsage(user, day, limit) {
      const count = usage.get(`${user}/${day}`) ?? 0;
      if (count >= limit) return false;
      usage.set(`${user}/${day}`, count + 1);
      return true;
    },
    async getApifyToken() { return token; },
    async addWhisperSeconds(day, seconds) { usage.set(`whisper/${day}`, (usage.get(`whisper/${day}`) ?? 0) + seconds); },
  };
  return { store, items, usage };
}

function fakeFetch(post: object, calls: string[] = []) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith("https://api.apify.com/")) return Response.json([post]);
    if (url.startsWith(CDN)) return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mp4" } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
}

const reel = { shortCode: "A", type: "Video", caption: "cap", ownerUsername: "me", videoUrl: `${CDN}/v.mp4`, audioUrl: `${CDN}/a.mp4`, videoDuration: 60 };

function deps(post: object, extra: Partial<Parameters<typeof transcribeInstagram>[0]> = {}) {
  const calls: string[] = [];
  const memory = memoryStore();
  return {
    calls, memory,
    deps: { store: memory.store, fetcher: fakeFetch(post, calls), dailyLimit: 100, now: () => Date.UTC(2026, 11, 17),
      transcribe: async () => ({ text: "这个 hook 很重要", language: "zh", seconds: 42 }), ...extra },
  };
}

describe("parseLink", () => {
  it("normalises post and reel links", () => {
    expect(parseLink("https://www.instagram.com/reels/Ab-1_/?igsh=x")).toEqual({ shortcode: "Ab-1_", url: "https://www.instagram.com/reel/Ab-1_/" });
    expect(parseLink(" https://instagram.com/some.user/p/Xyz/ ").shortcode).toBe("Xyz");
  });
  it("rejects other links", () => {
    for (const bad of ["https://instagram.com.evil.test/p/a/", "https://www.instagram.com/natgeo/", "hello", "javascript:alert(1)"]) {
      expect(() => parseLink(bad)).toThrow(UserError);
    }
  });
});

describe("media", () => {
  it("splits mixed carousels", () => {
    const media = collectMedia({ childPosts: [{ displayUrl: "i1" }, { videoUrl: "v", audioUrl: "a", displayUrl: "i2" }] });
    expect(media).toEqual({ videos: [{ videoUrl: "v", audioUrl: "a", duration: undefined }], images: ["i1"] });
  });
  it("only allows Instagram CDN over https", () => {
    expect(isMediaUrl(`${CDN}/x.jpg`)).toBe(true);
    expect(isMediaUrl("http://scontent.cdninstagram.com/x.jpg")).toBe(false);
    expect(isMediaUrl("https://cdninstagram.com.evil.test/x.jpg")).toBe(false);
  });
});

describe("apifyQuota", () => {
  it("converts remaining credit to posts", async () => {
    const fetcher = (async () => Response.json({ data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 0.19 },
      monthlyUsageCycle: { endAt: "2027-01-16T23:59:59.999Z" } } })) as unknown as typeof fetch;
    expect(await apifyQuota("t", fetcher)).toEqual({ usedUsd: 0.19, limitUsd: 5, remainingPosts: 1781, resetsAt: "2027-01-16T23:59:59.999Z" });
  });
  it("returns null when Apify refuses", async () => {
    expect(await apifyQuota("t", (async () => new Response("", { status: 401 })) as unknown as typeof fetch)).toBeNull();
  });
});

describe("crypto", () => {
  it("verifies passwords", async () => {
    const stored = await hashPassword("correct horse");
    expect(await verifyPassword("correct horse", stored)).toBe(true);
    expect(await verifyPassword("wrong", stored)).toBe(false);
  });
  it("binds encrypted keys to their user", async () => {
    const sealed = await encryptSecret("apify_api_secret", KEY, "user-1");
    expect(sealed).not.toContain("secret");
    expect(await decryptSecret(sealed, KEY, "user-1")).toBe("apify_api_secret");
    await expect(decryptSecret(sealed, KEY, "user-2")).rejects.toThrow();
  });
});

describe("transcribeInstagram", () => {
  it("prefers the audio file and converts Chinese to Traditional", async () => {
    const { deps: d, calls } = deps(reel);
    const outcome = await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    expect(outcome).toMatchObject({ kind: "done", cached: false, result: { owner: "me", caption: "cap", transcripts: [{ text: "這個 hook 很重要" }] } });
    expect(calls).toContain(`${CDN}/a.mp4`);
    expect(calls).not.toContain(`${CDN}/v.mp4`);
  });

  it("records transcribed minutes for the shared quota", async () => {
    const { deps: d, memory } = deps(reel);
    await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    expect(memory.usage.get("whisper/2026-12-17")).toBe(42);
  });

  it("returns cached results without charging again", async () => {
    const { deps: d, calls, memory } = deps(reel);
    await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    const again = await transcribeInstagram(d, "u1", "https://www.instagram.com/p/A/");
    expect(again).toMatchObject({ kind: "done", cached: true });
    expect(calls.filter((url) => url.includes("apify")).length).toBe(1);
    expect(memory.usage.get("u1/2026-12-17")).toBe(1);
  });

  it("keeps users separate", async () => {
    const { deps: d } = deps(reel);
    await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    expect(await transcribeInstagram(d, "u2", "https://www.instagram.com/reel/A/")).toMatchObject({ cached: false });
  });

  it("reports in-progress work instead of running twice", async () => {
    let release!: () => void;
    const { deps: d } = deps(reel, { transcribe: () => new Promise((resolve) => { release = () => resolve({ text: "x" }); }) });
    const first = transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/")).toEqual({ kind: "processing" });
    release();
    expect(await first).toMatchObject({ kind: "done" });
  });

  it("enforces the daily limit", async () => {
    const { deps: d } = deps(reel, { dailyLimit: 1 });
    await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    await expect(transcribeInstagram(d, "u1", "https://www.instagram.com/reel/B/")).rejects.toThrow("上限");
  });

  it("frees the item after a failure so it can be retried", async () => {
    const { deps: d, memory } = deps(reel, { transcribe: async () => { throw new Error("boom"); } });
    await expect(transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/")).rejects.toThrow("boom");
    expect(memory.items.size).toBe(0);
  });

  it("skips videos over the length limit and notes silent ones", async () => {
    const long = { ...reel, videoDuration: 20 * 60 };
    const { deps: d, calls } = deps(long);
    const outcome = await transcribeInstagram(d, "u1", "https://www.instagram.com/reel/A/");
    expect(outcome.kind === "done" && outcome.result.notes[0]).toContain("超過 15 分鐘");
    expect(calls.some((url) => url.startsWith(CDN))).toBe(false);

    const { deps: silent } = deps(reel, { transcribe: async () => ({ text: "" }) });
    const quiet = await transcribeInstagram(silent, "u1", "https://www.instagram.com/reel/A/");
    expect(quiet.kind === "done" && quiet.result.notes[0]).toContain("只有配樂");
  });

  it("caps carousel images", async () => {
    const carousel = { shortCode: "C", type: "Sidecar", childPosts: Array.from({ length: 25 }, (_, i) => ({ displayUrl: `${CDN}/${i}.jpg` })) };
    const { deps: d } = deps(carousel);
    const outcome = await transcribeInstagram(d, "u1", "https://www.instagram.com/p/C/");
    expect(outcome.kind === "done" && outcome.result.images.length).toBe(20);
    expect(outcome.kind === "done" && outcome.result.notes[0]).toContain("25 張");
  });

  it("asks for an Apify key when none is saved", async () => {
    const memory = memoryStore(null);
    await expect(transcribeInstagram({ ...deps(reel).deps, store: memory.store }, "u1", "https://www.instagram.com/reel/A/")).rejects.toThrow("Apify 金鑰");
  });

  it("explains restricted posts", async () => {
    const { deps: d } = deps({ error: "restricted_page", errorDescription: "age" });
    await expect(transcribeInstagram(d, "u1", "https://www.instagram.com/p/R/")).rejects.toThrow("年齡");
  });
});
