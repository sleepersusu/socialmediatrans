import { decryptSecret } from "./crypto";
import type { Result, Store } from "./service";

export function d1Store(db: D1Database, encryptionKey: string): Store {
  return {
    async getItem(userId, shortcode) {
      const row = await db.prepare("SELECT status, result, updated_at FROM items WHERE user_id = ? AND shortcode = ?")
        .bind(userId, shortcode).first<{ status: string; result: string | null; updated_at: number }>();
      return row && { status: row.status, result: row.result, updatedAt: row.updated_at };
    },
    // 只有沒有紀錄、或卡在處理中太久時才能接手，避免同一篇同時跑兩次
    async claimItem(userId, shortcode, now, staleBefore) {
      const { meta } = await db.prepare(
        `INSERT INTO items (user_id, shortcode, status, updated_at) VALUES (?, ?, 'processing', ?)
         ON CONFLICT (user_id, shortcode) DO UPDATE SET status = 'processing', updated_at = excluded.updated_at
         WHERE items.status = 'processing' AND items.updated_at < ?`,
      ).bind(userId, shortcode, now, staleBefore).run();
      return meta.changes === 1;
    },
    async saveItem(userId, shortcode, result: Result, now) {
      await db.prepare("UPDATE items SET status = 'done', result = ?, updated_at = ? WHERE user_id = ? AND shortcode = ?")
        .bind(JSON.stringify(result), now, userId, shortcode).run();
    },
    async releaseItem(userId, shortcode) {
      await db.prepare("DELETE FROM items WHERE user_id = ? AND shortcode = ? AND status = 'processing'")
        .bind(userId, shortcode).run();
    },
    async incrementUsage(userId, day, limit) {
      const { meta } = await db.prepare(
        `INSERT INTO usage (user_id, day, count) VALUES (?, ?, 1)
         ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1 WHERE usage.count < ?`,
      ).bind(userId, day, limit).run();
      return meta.changes === 1;
    },
    async addWhisperSeconds(day, seconds) {
      await db.prepare(
        "INSERT INTO whisper_usage (day, seconds) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET seconds = seconds + excluded.seconds",
      ).bind(day, seconds).run();
    },
    async getApifyToken(userId) {
      const row = await db.prepare("SELECT apify_token FROM users WHERE id = ?").bind(userId).first<{ apify_token: string | null }>();
      return row?.apify_token ? decryptSecret(row.apify_token, encryptionKey, userId) : null;
    },
  };
}
