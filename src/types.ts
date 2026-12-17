export const EXIT_CODES = {
  SUCCESS: 0,
  RUNTIME_ERROR: 1,
  AUTH_EXPIRED: 2,
  PARTIAL_SUCCESS: 3,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export type DestTransport = 'gmail-api' | 'imap-append';
export type StateBackend = 'neon' | 'sqlite';

export type SyncMode =
  | 'dry-run'
  | 'backfill'
  | 'incremental'
  | 'retry-failed'
  | 'sync-sent'
  | 'incremental-safe';

export type MessageSyncStatus =
  | 'SYNCED'
  | 'SKIPPED_DUPLICATE'
  | 'FAILED_RETRYABLE'
  | 'DEAD_LETTER';

export type SyncDisposition =
  | 'imported'
  | 'deduped_external'
  | 'skipped_cutover'
  | 'deduped_local';

export const MAX_GMAIL_PAYLOAD_BYTES = 35_000_000;

export interface FolderInfo {
  path: string;
  exists: number;
  uidvalidity: number;
  specialUse?: string;
}

export interface SourceMessageMetadata {
  folderName: string;
  uidvalidity: number;
  uid: number;
  byteSize: number;
  flags: string[];
  internalDate?: Date;
}

export interface SourceMessage extends SourceMessageMetadata {
  rawMime: Buffer;
}

export interface FolderCursor {
  account_id: string;
  folder_name: string;
  uidvalidity: number;
  last_synced_uid: number;
  updated_at: string;
}

export interface SyncedMessageRecord {
  account_id: string;
  folder_name: string;
  uidvalidity: number;
  imap_uid: number;
  message_id_header: string | null;
  rfc822_message_id: string | null;
  content_sha256: string;
  gmail_message_id: string | null;
  gmail_thread_id: string | null;
  byte_size: number;
  subject: string | null;
  status: MessageSyncStatus;
  sync_disposition: SyncDisposition | null;
  attempt_count: number;
  error_code: string | null;
  error_detail: string | null;
  detected_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UpsertSyncedMessageInput {
  account_id: string;
  folder_name: string;
  uidvalidity: number;
  imap_uid: number;
  message_id_header: string | null;
  rfc822_message_id: string | null;
  content_sha256: string;
  gmail_message_id: string | null;
  gmail_thread_id: string | null;
  byte_size: number;
  subject: string | null;
  status: MessageSyncStatus;
  sync_disposition: SyncDisposition | null;
  attempt_count: number;
  error_code: string | null;
  error_detail: string | null;
  detected_at?: string | null;
}

export interface SyncRunRecord {
  run_id: string;
  account_id: string;
  mode: SyncMode;
  started_at: string;
  finished_at: string | null;
  exit_code: number | null;
  quota_units_consumed: number;
  summary_json: string | null;
}

export interface FolderSyncSummary {
  folder_name: string;
  uidvalidity: number;
  discovered: number;
  already_in_sqlite: number;
  deduped_in_gmail_api: number;
  skipped_cutover: number;
  imported: number;
  errors: number;
  // Backward-compatible summary counters
  synced: number;
  duplicates: number;
  retryable: number;
  dead_letter: number;
  last_synced_uid: number;
  oversized_flagged?: number;
}

export interface SyncReceipt {
  run_id: string;
  account_id: string;
  mode: SyncMode;
  started_at: string;
  finished_at: string;
  elapsed_ms: number;
  quota_units_consumed: number;
  totals: {
    discovered: number;
    already_in_sqlite: number;
    deduped_in_gmail_api: number;
    skipped_cutover: number;
    imported: number;
    errors: number;
    // Backward-compatible totals
    synced: number;
    duplicates: number;
    retryable: number;
    dead_letter: number;
  };
  folders: FolderSyncSummary[];
  exit_code: ExitCode;
  estimated_runtime_seconds?: number;
}

export interface AuthCheckResult {
  status: 'OK';
  account_id: string;
  icloud: {
    capabilities: string[];
    inbox_exists: number;
    inbox_uidvalidity: number;
    folders: FolderInfo[];
  };
  gmail: {
    transport: DestTransport;
    email: string;
  };
  state_store: {
    backend: StateBackend;
    connected: boolean;
  };
}

export interface CanonicalFallbackInput {
  from: string | null;
  subject: string | null;
  date: Date | null;
}

export interface SourceAdapter {
  connect(): Promise<void>;
  close(): Promise<void>;
  getCapabilities(): Promise<string[]>;
  listFolders(): Promise<FolderInfo[]>;
  examineFolder(folderPath: string): Promise<FolderInfo>;
  listUidsSince(folderPath: string, lastUid: number): Promise<number[]>;
  fetchMetadataBatch(folderPath: string, uids: number[]): Promise<SourceMessageMetadata[]>;
  fetchMessageRaw(folderPath: string, uid: number): Promise<SourceMessage>;
}

export interface RemoteMatch {
  gmailMessageId: string;
  gmailThreadId?: string | null;
}

export interface DestinationImportInput {
  rawMime: Buffer;
  labelName: string;
  isUnread: boolean;
  isFlagged: boolean;
  internalDate?: Date;
}

export interface DestinationImportResult {
  gmailMessageId: string;
  gmailThreadId: string | null;
  quotaUnits: number;
}

export interface DestinationAdapter {
  readonly transport: DestTransport;
  readonly userEmail: string;
  verifyAuth(): Promise<void>;
  ensureLabel(labelName: string): Promise<{ labelId: string; quotaUnits: number }>;
  findByRfc822MessageId(
    normalizedMessageId: string
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }>;
  findByCanonicalTuple(
    input: CanonicalFallbackInput
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }>;
  importMessage(input: DestinationImportInput): Promise<DestinationImportResult>;
  addLabelToMessage(
    gmailMessageId: string,
    labelName: string
  ): Promise<{ quotaUnits: number }>;
  close(): Promise<void>;
}
