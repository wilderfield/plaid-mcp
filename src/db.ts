import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DB } from "better-sqlite3";
import { decryptToken, encryptToken } from "./crypto.js";
import { logger } from "./logger.js";

/**
 * Encrypted token store for linked Plaid Items + ephemeral link sessions.
 *
 * Schema:
 *   items
 *     item_id              TEXT PRIMARY KEY  — Plaid item_id (opaque, returned to agent)
 *     institution_id       TEXT              — Plaid institution_id (e.g. ins_109508)
 *     institution_name     TEXT
 *     access_token_blob    BLOB              — AES-256-GCM(encryption_key, access_token)
 *     created_at           INTEGER           — unix seconds
 *     last_status          TEXT              — 'healthy' | 'needs_relink' | 'unknown'
 *     last_status_at       INTEGER           — unix seconds
 *     consent_expiration   INTEGER NULL      — unix seconds; null when N/A
 *
 *   link_sessions
 *     id                   TEXT PRIMARY KEY  — uuid; what the agent receives as session_id
 *     link_token           TEXT              — Plaid link_token used in the browser
 *     created_at           INTEGER
 *     expires_at           INTEGER
 *     status               TEXT              — 'pending' | 'succeeded' | 'failed' | 'expired'
 *     item_id              TEXT NULL         — set on success
 *     error_message        TEXT NULL         — set on failure
 *     institution_hint     TEXT NULL
 *
 *   meta
 *     key                  TEXT PRIMARY KEY
 *     value                TEXT
 *
 * We use better-sqlite3 (synchronous, native) — fine for a single-process
 * persistent service handling low QPS from one agent.
 */

export interface StoredItem {
  itemId: string;
  institutionId: string | null;
  institutionName: string | null;
  createdAt: number;
  lastStatus: ItemStatus;
  lastStatusAt: number;
  consentExpiration: number | null;
}

export type ItemStatus = "healthy" | "needs_relink" | "unknown";

export type LinkSessionStatus =
  | "pending"
  | "succeeded"
  | "failed"
  | "expired";

export interface LinkSession {
  id: string;
  linkToken: string;
  createdAt: number;
  expiresAt: number;
  status: LinkSessionStatus;
  itemId: string | null;
  errorMessage: string | null;
  institutionHint: string | null;
}

export class TokenStore {
  private readonly db: DB;
  private readonly key: Buffer;

  constructor(dbPath: string, encryptionKey: Buffer) {
    const absPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    this.db = new Database(absPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.key = encryptionKey;
    this.migrate();
    logger.info({ dbPath: absPath }, "token store opened");
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        item_id            TEXT PRIMARY KEY,
        institution_id     TEXT,
        institution_name   TEXT,
        access_token_blob  BLOB NOT NULL,
        created_at         INTEGER NOT NULL,
        last_status        TEXT NOT NULL DEFAULT 'unknown',
        last_status_at     INTEGER NOT NULL,
        consent_expiration INTEGER
      );

      CREATE TABLE IF NOT EXISTS link_sessions (
        id               TEXT PRIMARY KEY,
        link_token       TEXT NOT NULL,
        created_at       INTEGER NOT NULL,
        expires_at       INTEGER NOT NULL,
        status           TEXT NOT NULL DEFAULT 'pending',
        item_id          TEXT,
        error_message    TEXT,
        institution_hint TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_link_sessions_expires_at
        ON link_sessions (expires_at);

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  // --- items -------------------------------------------------------------

  upsertItem(params: {
    itemId: string;
    accessToken: string;
    institutionId: string | null;
    institutionName: string | null;
    consentExpiration: number | null;
  }): void {
    const blob = encryptToken(params.accessToken, this.key);
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO items
           (item_id, institution_id, institution_name, access_token_blob,
            created_at, last_status, last_status_at, consent_expiration)
         VALUES (@item_id, @institution_id, @institution_name, @blob,
                 @created_at, 'healthy', @created_at, @consent_expiration)
         ON CONFLICT(item_id) DO UPDATE SET
           access_token_blob = excluded.access_token_blob,
           institution_id    = excluded.institution_id,
           institution_name  = excluded.institution_name,
           last_status       = 'healthy',
           last_status_at    = excluded.last_status_at,
           consent_expiration = excluded.consent_expiration`,
      )
      .run({
        item_id: params.itemId,
        institution_id: params.institutionId,
        institution_name: params.institutionName,
        blob,
        created_at: now,
        consent_expiration: params.consentExpiration,
      });
  }

  /**
   * Returns the decrypted access_token. NEVER expose this beyond the Plaid
   * client wrapper — the agent receives only item_id / account_id strings.
   */
  getAccessToken(itemId: string): string | null {
    const row = this.db
      .prepare(`SELECT access_token_blob FROM items WHERE item_id = ?`)
      .get(itemId) as { access_token_blob: Buffer } | undefined;
    if (!row) return null;
    return decryptToken(row.access_token_blob, this.key);
  }

  getItem(itemId: string): StoredItem | null {
    const row = this.db
      .prepare(
        `SELECT item_id, institution_id, institution_name,
                created_at, last_status, last_status_at, consent_expiration
         FROM items WHERE item_id = ?`,
      )
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return rowToItem(row);
  }

  listItems(): StoredItem[] {
    const rows = this.db
      .prepare(
        `SELECT item_id, institution_id, institution_name,
                created_at, last_status, last_status_at, consent_expiration
         FROM items ORDER BY created_at ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map(rowToItem);
  }

  setItemStatus(itemId: string, status: ItemStatus): void {
    this.db
      .prepare(
        `UPDATE items
            SET last_status = ?, last_status_at = ?
          WHERE item_id = ?`,
      )
      .run(status, Math.floor(Date.now() / 1000), itemId);
  }

  deleteItem(itemId: string): boolean {
    const info = this.db
      .prepare(`DELETE FROM items WHERE item_id = ?`)
      .run(itemId);
    return info.changes > 0;
  }

  // --- link sessions -----------------------------------------------------

  createLinkSession(params: {
    id: string;
    linkToken: string;
    expiresAt: number;
    institutionHint: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO link_sessions
           (id, link_token, created_at, expires_at, status, institution_hint)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        params.id,
        params.linkToken,
        Math.floor(Date.now() / 1000),
        params.expiresAt,
        params.institutionHint,
      );
  }

  getLinkSession(id: string): LinkSession | null {
    const row = this.db
      .prepare(
        `SELECT id, link_token, created_at, expires_at, status,
                item_id, error_message, institution_hint
         FROM link_sessions WHERE id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const session = rowToSession(row);
    // Expire pending sessions on read so polling reports an accurate status
    // even without a background sweeper.
    if (
      session.status === "pending" &&
      session.expiresAt <= Math.floor(Date.now() / 1000)
    ) {
      this.markLinkSession(id, { status: "expired" });
      return { ...session, status: "expired" };
    }
    return session;
  }

  markLinkSession(
    id: string,
    update: {
      status: LinkSessionStatus;
      itemId?: string | null;
      errorMessage?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE link_sessions
            SET status = ?, item_id = ?, error_message = ?
          WHERE id = ?`,
      )
      .run(
        update.status,
        update.itemId ?? null,
        update.errorMessage ?? null,
        id,
      );
  }

  /** Best-effort cleanup of expired pending sessions. */
  sweepExpiredSessions(): number {
    const info = this.db
      .prepare(
        `UPDATE link_sessions
            SET status = 'expired'
          WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(Math.floor(Date.now() / 1000));
    return info.changes;
  }

  close(): void {
    this.db.close();
  }
}

function rowToItem(row: Record<string, unknown>): StoredItem {
  return {
    itemId: row["item_id"] as string,
    institutionId: (row["institution_id"] as string | null) ?? null,
    institutionName: (row["institution_name"] as string | null) ?? null,
    createdAt: row["created_at"] as number,
    lastStatus: row["last_status"] as ItemStatus,
    lastStatusAt: row["last_status_at"] as number,
    consentExpiration: (row["consent_expiration"] as number | null) ?? null,
  };
}

function rowToSession(row: Record<string, unknown>): LinkSession {
  return {
    id: row["id"] as string,
    linkToken: row["link_token"] as string,
    createdAt: row["created_at"] as number,
    expiresAt: row["expires_at"] as number,
    status: row["status"] as LinkSessionStatus,
    itemId: (row["item_id"] as string | null) ?? null,
    errorMessage: (row["error_message"] as string | null) ?? null,
    institutionHint: (row["institution_hint"] as string | null) ?? null,
  };
}
