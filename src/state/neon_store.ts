import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import type {
  FolderCursor,
  SyncedMessageRecord,
  SyncRunRecord,
  UpsertSyncedMessageInput,
} from '../types.js';
import type { StateStore } from './store.js';

export interface NeonStateStoreOptions {
  pooledUrl: string;
  directUrl?: string;
}

export class NeonStateStore implements StateStore {
  public readonly backendName = 'neon' as const;
  private readonly pool: Pool;
  private readonly directUrl: string;

  constructor(options: NeonStateStoreOptions) {
    this.pool = new Pool({ connectionString: options.pooledUrl, max: 5 });
    this.directUrl = options.directUrl || options.pooledUrl;
  }

  public async migrate(): Promise<void> {
    const here = dirname(fileURLToPath(import.meta.url));
    const sqlPath = resolve(here, '../../migrations/001_init.sql');
    const ddl = readFileSync(sqlPath, 'utf8');
    const directPool = new Pool({ connectionString: this.directUrl, max: 1 });
    try {
      await directPool.query(ddl);
    } finally {
      await directPool.end();
    }
  }

  public async ping(): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 AS ok');
    return res.rows[0]?.ok === 1;
  }

  public async getFolderCursor(
    accountId: string,
    folderName: string
  ): Promise<FolderCursor | null> {
    const res = await this.pool.query(
      `SELECT account_id, folder_name, uidvalidity::int AS uidvalidity, last_synced_uid::int AS last_synced_uid, updated_at::text
       FROM folder_cursors
       WHERE account_id = $1 AND folder_name = $2`,
      [accountId, folderName]
    );
    return (res.rows[0] as FolderCursor | undefined) ?? null;
  }

  public async upsertFolderCursor(
    accountId: string,
    folderName: string,
    uidvalidity: number,
    lastSyncedUid: number
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO folder_cursors (account_id, folder_name, uidvalidity, last_synced_uid, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT(account_id, folder_name) DO UPDATE SET
         uidvalidity = EXCLUDED.uidvalidity,
         last_synced_uid = EXCLUDED.last_synced_uid,
         updated_at = NOW()`,
      [accountId, folderName, uidvalidity, lastSyncedUid]
    );
  }

  public async getMessageByUid(
    accountId: string,
    folderName: string,
    uidvalidity: number,
    imapUid: number
  ): Promise<SyncedMessageRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM synced_messages
       WHERE account_id = $1 AND folder_name = $2 AND uidvalidity = $3 AND imap_uid = $4`,
      [accountId, folderName, uidvalidity, imapUid]
    );
    return (res.rows[0] as SyncedMessageRecord | undefined) ?? null;
  }

  public async findMessageByContentHash(
    accountId: string,
    contentSha256: string
  ): Promise<SyncedMessageRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM synced_messages
       WHERE account_id = $1 AND content_sha256 = $2 AND status IN ('SYNCED', 'SKIPPED_DUPLICATE')
       LIMIT 1`,
      [accountId, contentSha256]
    );
    return (res.rows[0] as SyncedMessageRecord | undefined) ?? null;
  }

  public async findMessageByRfc822MessageId(
    accountId: string,
    rfc822MessageId: string
  ): Promise<SyncedMessageRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM synced_messages
       WHERE account_id = $1 AND rfc822_message_id = $2 AND status IN ('SYNCED', 'SKIPPED_DUPLICATE')
       LIMIT 1`,
      [accountId, rfc822MessageId]
    );
    return (res.rows[0] as SyncedMessageRecord | undefined) ?? null;
  }

  public async upsertSyncedMessage(input: UpsertSyncedMessageInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO synced_messages (
        account_id, folder_name, uidvalidity, imap_uid,
        message_id_header, rfc822_message_id, content_sha256,
        gmail_message_id, gmail_thread_id, byte_size, subject,
        status, sync_disposition, attempt_count, error_code, error_detail,
        detected_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW(),NOW())
      ON CONFLICT(account_id, folder_name, uidvalidity, imap_uid) DO UPDATE SET
        message_id_header = EXCLUDED.message_id_header,
        rfc822_message_id = EXCLUDED.rfc822_message_id,
        content_sha256 = EXCLUDED.content_sha256,
        gmail_message_id = COALESCE(EXCLUDED.gmail_message_id, synced_messages.gmail_message_id),
        gmail_thread_id = COALESCE(EXCLUDED.gmail_thread_id, synced_messages.gmail_thread_id),
        byte_size = EXCLUDED.byte_size,
        subject = EXCLUDED.subject,
        status = EXCLUDED.status,
        sync_disposition = EXCLUDED.sync_disposition,
        attempt_count = EXCLUDED.attempt_count,
        error_code = EXCLUDED.error_code,
        error_detail = EXCLUDED.error_detail,
        detected_at = COALESCE(EXCLUDED.detected_at, synced_messages.detected_at),
        updated_at = NOW()`,
      [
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
        input.detected_at ?? null,
      ]
    );
  }

  public async listRetryableMessages(
    accountId: string,
    maxAttempts: number
  ): Promise<SyncedMessageRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM synced_messages
       WHERE account_id = $1 AND status = 'FAILED_RETRYABLE' AND attempt_count < $2
       ORDER BY folder_name ASC, imap_uid ASC`,
      [accountId, maxAttempts]
    );
    return res.rows as SyncedMessageRecord[];
  }

  public async listDeadLetters(accountId: string): Promise<SyncedMessageRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM synced_messages
       WHERE account_id = $1 AND status = 'DEAD_LETTER'
       ORDER BY updated_at DESC`,
      [accountId]
    );
    return res.rows as SyncedMessageRecord[];
  }

  public async insertSyncRun(run: SyncRunRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO sync_runs (
        run_id, account_id, mode, started_at, finished_at, exit_code, quota_units_consumed, summary_json
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        run.run_id,
        run.account_id,
        run.mode,
        run.started_at,
        run.finished_at,
        run.exit_code,
        run.quota_units_consumed,
        run.summary_json,
      ]
    );
  }

  public async finishSyncRun(
    runId: string,
    finishedAt: string,
    exitCode: number,
    quotaUnitsConsumed: number,
    summaryJson: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE sync_runs
       SET finished_at = $1, exit_code = $2, quota_units_consumed = $3, summary_json = $4
       WHERE run_id = $5`,
      [finishedAt, exitCode, quotaUnitsConsumed, summaryJson, runId]
    );
  }

  public async listRecentRuns(accountId: string, limit = 20): Promise<SyncRunRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM sync_runs
       WHERE account_id = $1
       ORDER BY started_at DESC
       LIMIT $2`,
      [accountId, limit]
    );
    return res.rows as SyncRunRecord[];
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
