import type {
  FolderCursor,
  StateBackend,
  SyncedMessageRecord,
  SyncRunRecord,
  UpsertSyncedMessageInput,
} from '../types.js';

export interface StateStore {
  readonly backendName: StateBackend;
  migrate(): Promise<void>;
  ping(): Promise<boolean>;
  getFolderCursor(accountId: string, folderName: string): Promise<FolderCursor | null>;
  upsertFolderCursor(
    accountId: string,
    folderName: string,
    uidvalidity: number,
    lastSyncedUid: number
  ): Promise<void>;
  getMessageByUid(
    accountId: string,
    folderName: string,
    uidvalidity: number,
    imapUid: number
  ): Promise<SyncedMessageRecord | null>;
  findMessageByContentHash(
    accountId: string,
    contentSha256: string
  ): Promise<SyncedMessageRecord | null>;
  findMessageByRfc822MessageId(
    accountId: string,
    rfc822MessageId: string
  ): Promise<SyncedMessageRecord | null>;
  upsertSyncedMessage(input: UpsertSyncedMessageInput): Promise<void>;
  listRetryableMessages(
    accountId: string,
    maxAttempts: number
  ): Promise<SyncedMessageRecord[]>;
  listDeadLetters(accountId: string): Promise<SyncedMessageRecord[]>;
  insertSyncRun(run: SyncRunRecord): Promise<void>;
  finishSyncRun(
    runId: string,
    finishedAt: string,
    exitCode: number,
    quotaUnitsConsumed: number,
    summaryJson: string
  ): Promise<void>;
  listRecentRuns(accountId: string, limit?: number): Promise<SyncRunRecord[]>;
  close(): Promise<void>;
}
