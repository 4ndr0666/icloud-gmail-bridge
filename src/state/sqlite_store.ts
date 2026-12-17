import { createRequire } from 'node:module';
import type {
  FolderCursor,
  SyncedMessageRecord,
  SyncRunRecord,
  UpsertSyncedMessageInput,
} from '../types.js';
import { normalizeRfc822MessageId } from '../utils/mime.js';
import type { StateStore } from './store.js';

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function openSqliteDatabase(dbPath: string): SqliteDatabaseLike {
  const req = createRequire(import.meta.url);

  // Prefer Node 22.5+ built-in node:sqlite (zero native compilation required)
  try {
    const nodeSqlite = req('node:sqlite') as {
      DatabaseSync: new (path: string) => SqliteDatabaseLike;
    };
    if (nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') {
      return new nodeSqlite.DatabaseSync(dbPath);
    }
  } catch {
    // Fallback to better-sqlite3 on Node < 22.5
  }

  const BetterSqlite3 = req('better-sqlite3') as new (path: string) => SqliteDatabaseLike;
  return new BetterSqlite3(dbPath);
}

export class SqliteStateStore implements StateStore {
  public readonly backendName = 'sqlite' as const;
  private readonly db: SqliteDatabaseLike;

  constructor(dbPath: string = './bridge-state.sqlite') {
    this.db = openSqliteDatabase(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
  }

  public async migrate(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS folder_cursors (
        account_id TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        last_synced_uid INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_name)
      );

      CREATE TABLE IF NOT EXISTS synced_messages (
        account_id TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        imap_uid INTEGER NOT NULL,
        message_id_header TEXT,
        rfc822_message_id TEXT,
        content_sha256 TEXT NOT NULL,
        gmail_message_id TEXT,
        gmail_thread_id TEXT,
        byte_size INTEGER NOT NULL DEFAULT 0,
        subject TEXT,
        status TEXT NOT NULL,
        sync_disposition TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_detail TEXT,
        detected_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_name, uidvalidity, imap_uid)
      );

      CREATE TABLE IF NOT EXISTS sync_runs (
        run_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        exit_code INTEGER,
        quota_units_consumed INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT
      );
    `);

    // Non-destructive column additions for existing v1.0.0 bridge-state.sqlite files
    const cols = this.db.prepare('PRAGMA table_info(synced_messages)').all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));

    if (!colNames.has('rfc822_message_id')) {
      this.db.exec('ALTER TABLE synced_messages ADD COLUMN rfc822_message_id TEXT;');
    }
    if (!colNames.has('sync_disposition')) {
      this.db.exec('ALTER TABLE synced_messages ADD COLUMN sync_disposition TEXT;');
    }
    if (!colNames.has('detected_at')) {
      this.db.exec('ALTER TABLE synced_messages ADD COLUMN detected_at TEXT;');
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_synced_content_hash
        ON synced_messages (account_id, content_sha256);
      CREATE INDEX IF NOT EXISTS idx_synced_rfc822_message_id
        ON synced_messages (account_id, rfc822_message_id);
      CREATE INDEX IF NOT EXISTS idx_synced_status
        ON synced_messages (account_id, status);
    `);

    // Non-destructive backfill of legacy v1.0.0 rows without resetting any prior records
    this.db
      .prepare(
        `UPDATE synced_messages
         SET sync_disposition = 'imported'
         WHERE status = 'SYNCED' AND sync_disposition IS NULL`
      )
      .run();

    const rowsMissingNormalized = this.db
      .prepare(
        `SELECT account_id, folder_name, uidvalidity, imap_uid, message_id_header
         FROM synced_messages
         WHERE rfc822_message_id IS NULL AND message_id_header IS NOT NULL`
      )
      .all() as Array<{
      account_id: string;
      folder_name: string;
      uidvalidity: number;
      imap_uid: number;
      message_id_header: string;
    }>;

    if (rowsMissingNormalized.length > 0) {
      const updateStmt = this.db.prepare(
        `UPDATE synced_messages
         SET rfc822_message_id = ?
         WHERE account_id = ? AND folder_name = ? AND uidvalidity = ? AND imap_uid = ?`
      );
      for (const row of rowsMissingNormalized) {
        const norm = normalizeRfc822MessageId(row.message_id_header);
        if (norm) {
          updateStmt.run(
            norm,
            row.account_id,
            row.folder_name,
            row.uidvalidity,
            row.imap_uid
          );
        }
      }
    }
  }

  public async ping(): Promise<boolean> {
    const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  public async getFolderCursor(
    accountId: string,
    folderName: string
  ): Promise<FolderCursor | null> {
    const row = this.db
      .prepare(
        `SELECT account_id, folder_name, uidvalidity, last_synced_uid, updated_at
         FROM folder_cursors
         WHERE account_id = ? AND folder_name = ?`
      )
      .get(accountId, folderName) as FolderCursor | undefined;
    return row ?? null;
  }

  public async upsertFolderCursor(
    accountId: string,
    folderName: string,
    uidvalidity: number,
    lastSyncedUid: number
  ): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO folder_cursors (account_id, folder_name, uidvalidity, last_synced_uid, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_id, folder_name) DO UPDATE SET
           uidvalidity = excluded.uidvalidity,
           last_synced_uid = excluded.last_synced_uid,
           updated_at = excluded.updated_at`
      )
      .run(accountId, folderName, uidvalidity, lastSyncedUid, now);
  }

  public async getMessageByUid(
    accountId: string,
    folderName: string,
    uidvalidity: number,
    imapUid: number
  ): Promise<SyncedMessageRecord | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM synced_messages
         WHERE account_id = ? AND folder_name = ? AND uidvalidity = ? AND imap_uid = ?`
      )
      .get(accountId, folderName, uidvalidity, imapUid) as SyncedMessageRecord | undefined;
    return row ?? null;
  }

  public async findMessageByContentHash(
    accountId: string,
    contentSha256: string
  ): Promise<SyncedMessageRecord | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM synced_messages
         WHERE account_id = ? AND content_sha256 = ? AND status IN ('SYNCED', 'SKIPPED_DUPLICATE')
         LIMIT 1`
      )
      .get(accountId, contentSha256) as SyncedMessageRecord | undefined;
    return row ?? null;
  }

  public async findMessageByRfc822MessageId(
    accountId: string,
    rfc822MessageId: string
  ): Promise<SyncedMessageRecord | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM synced_messages
         WHERE account_id = ? AND rfc822_message_id = ? AND status IN ('SYNCED', 'SKIPPED_DUPLICATE')
         LIMIT 1`
      )
      .get(accountId, rfc822MessageId) as SyncedMessageRecord | undefined;
    return row ?? null;
  }

  public async upsertSyncedMessage(input: UpsertSyncedMessageInput): Promise<void> {
    const now = new Date().toISOString();
    const detectedAt = input.detected_at ?? null;
    this.db
      .prepare(
        `INSERT INTO synced_messages (
          account_id, folder_name, uidvalidity, imap_uid,
          message_id_header, rfc822_message_id, content_sha256,
          gmail_message_id, gmail_thread_id, byte_size, subject,
          status, sync_disposition, attempt_count, error_code, error_detail,
          detected_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, folder_name, uidvalidity, imap_uid) DO UPDATE SET
          message_id_header = excluded.message_id_header,
          rfc822_message_id = excluded.rfc822_message_id,
          content_sha256 = excluded.content_sha256,
          gmail_message_id = COALESCE(excluded.gmail_message_id, synced_messages.gmail_message_id),
          gmail_thread_id = COALESCE(excluded.gmail_thread_id, synced_messages.gmail_thread_id),
          byte_size = excluded.byte_size,
          subject = excluded.subject,
          status = excluded.status,
          sync_disposition = excluded.sync_disposition,
          attempt_count = excluded.attempt_count,
          error_code = excluded.error_code,
          error_detail = excluded.error_detail,
          detected_at = COALESCE(excluded.detected_at, synced_messages.detected_at),
          updated_at = excluded.updated_at`
      )
      .run(
        input.account_id,
        input.folder_name,
        input.uidvalidity,
        input.imap_uid,
        input.message_id_header,
        input.rfc822_message_id,
        input.content_sha256,
        input.gmail_message_id,
        input.gmail_thread_id,
        input.byte_size,
        input.subject,
        input.status,
        input.sync_disposition,
        input.attempt_count,
        input.error_code,
        input.error_detail,
        detectedAt,
        now,
        now
      );
  }

  public async listRetryableMessages(
    accountId: string,
    maxAttempts: number
  ): Promise<SyncedMessageRecord[]> {
    return this.db
      .prepare(
        `SELECT * FROM synced_messages
         WHERE account_id = ? AND status = 'FAILED_RETRYABLE' AND attempt_count < ?
         ORDER BY folder_name ASC, imap_uid ASC`
      )
      .all(accountId, maxAttempts) as SyncedMessageRecord[];
  }

  public async listDeadLetters(accountId: string): Promise<SyncedMessageRecord[]> {
    return this.db
      .prepare(
        `SELECT * FROM synced_messages
         WHERE account_id = ? AND status = 'DEAD_LETTER'
         ORDER BY updated_at DESC`
      )
      .all(accountId) as SyncedMessageRecord[];
  }

  public async insertSyncRun(run: SyncRunRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_runs (
          run_id, account_id, mode, started_at, finished_at, exit_code, quota_units_consumed, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.run_id,
        run.account_id,
        run.mode,
        run.started_at,
        run.finished_at,
        run.exit_code,
        run.quota_units_consumed,
        run.summary_json
      );
  }

  public async finishSyncRun(
    runId: string,
    finishedAt: string,
    exitCode: number,
    quotaUnitsConsumed: number,
    summaryJson: string
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE sync_runs
         SET finished_at = ?, exit_code = ?, quota_units_consumed = ?, summary_json = ?
         WHERE run_id = ?`
      )
      .run(finishedAt, exitCode, quotaUnitsConsumed, summaryJson, runId);
  }

  public async listRecentRuns(accountId: string, limit = 20): Promise<SyncRunRecord[]> {
    return this.db
      .prepare(
        `SELECT * FROM sync_runs
         WHERE account_id = ?
         ORDER BY started_at DESC
         LIMIT ?`
      )
      .all(accountId, limit) as SyncRunRecord[];
  }

  public async close(): Promise<void> {
    this.db.close();
  }
}
