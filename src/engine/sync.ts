import { randomUUID } from 'node:crypto';
import {
  AuthExpiredError,
  PayloadTooLargeError,
  PermanentMessageError,
  RetryableError,
} from '../errors.js';
import type { StateStore } from '../state/store.js';
import {
  EXIT_CODES,
  MAX_GMAIL_PAYLOAD_BYTES,
  type AuthCheckResult,
  type DestinationAdapter,
  type ExitCode,
  type FolderInfo,
  type FolderSyncSummary,
  type SourceAdapter,
  type SyncMode,
  type SyncReceipt,
} from '../types.js';
import { extractMimeMetadata, mapICloudFolderToGmailLabel } from '../utils/mime.js';
import { sanitizeErrorMessage } from '../utils/sanitize.js';

export interface SyncEngineDeps {
  source: SourceAdapter;
  dest: DestinationAdapter;
  store: StateStore;
}

export interface SyncRunOptions {
  accountId: string;
  mode: SyncMode;
  folders?: string[];
  excludeFolders?: string[];
  maxMessages?: number;
  verifyRemoteDedup?: boolean;
  maxAttempts?: number;
  quotaUnitsPerMinute?: number;
  fetchBatchSize?: number;
  forwardingCutoverUtc?: string | null;
  skipForwardedInbox?: boolean;
  dedupApplySourceLabel?: boolean;
  onLog?: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;
}

const DEFAULT_SAFE_EXCLUDES = ['Junk', 'Deleted Messages', 'Trash', 'Drafts'];

function normalizeFolderSet(list?: string[]): Set<string> {
  return new Set((list ?? []).map((f) => f.trim().toLowerCase()).filter(Boolean));
}

function isInboxFolder(folderName: string): boolean {
  return folderName.trim().toUpperCase() === 'INBOX';
}

export class SyncEngine {
  private readonly source: SourceAdapter;
  private readonly dest: DestinationAdapter;
  private readonly store: StateStore;

  constructor(deps: SyncEngineDeps) {
    this.source = deps.source;
    this.dest = deps.dest;
    this.store = deps.store;
  }

  public async authCheck(accountId: string): Promise<AuthCheckResult> {
    await this.source.connect();
    try {
      const [capabilities, folders] = await Promise.all([
        this.source.getCapabilities(),
        this.source.listFolders(),
      ]);
      await this.dest.verifyAuth();
      const connected = await this.store.ping();
      const inbox = folders.find((f) => isInboxFolder(f.path));

      return {
        status: 'OK',
        account_id: accountId,
        icloud: {
          capabilities,
          inbox_exists: inbox?.exists ?? 0,
          inbox_uidvalidity: inbox?.uidvalidity ?? 0,
          folders,
        },
        gmail: {
          transport: this.dest.transport,
          email: this.dest.userEmail,
        },
        state_store: {
          backend: this.store.backendName,
          connected,
        },
      };
    } finally {
      await this.source.close();
    }
  }

  private resolveTargetFolders(allFolders: FolderInfo[], options: SyncRunOptions): FolderInfo[] {
    let allowSet = normalizeFolderSet(options.folders);
    const excludeSet = normalizeFolderSet(options.excludeFolders);

    if (options.mode === 'sync-sent') {
      if (allowSet.size === 0) {
        allowSet = new Set(['sent messages', 'sent']);
      }
      excludeSet.add('inbox');
      for (const def of DEFAULT_SAFE_EXCLUDES) excludeSet.add(def.toLowerCase());
    } else if (options.mode === 'incremental-safe') {
      for (const def of DEFAULT_SAFE_EXCLUDES) {
        if (!allowSet.has(def.toLowerCase())) {
          excludeSet.add(def.toLowerCase());
        }
      }
    }

    return allFolders.filter((f) => {
      const lower = f.path.toLowerCase();
      if (allowSet.size > 0 && !allowSet.has(lower)) return false;
      if (excludeSet.has(lower)) return false;
      return true;
    });
  }

  public async run(options: SyncRunOptions): Promise<SyncReceipt> {
    const runId = randomUUID();
    const startedAt = new Date();
    const startedIso = startedAt.toISOString();
    const maxAttempts = options.maxAttempts ?? 5;
    const cutoverMs =
      options.forwardingCutoverUtc && !Number.isNaN(Date.parse(options.forwardingCutoverUtc))
        ? Date.parse(options.forwardingCutoverUtc)
        : null;
    const skipForwardedInbox = options.skipForwardedInbox ?? false;
    const dedupApplySourceLabel = options.dedupApplySourceLabel ?? false;

    const log = (level: 'INFO' | 'WARN' | 'ERROR', message: string) => {
      options.onLog?.(level, message);
    };

    if (options.mode !== 'dry-run') {
      await this.store.insertSyncRun({
        run_id: runId,
        account_id: options.accountId,
        mode: options.mode,
        started_at: startedIso,
        finished_at: null,
        exit_code: null,
        quota_units_consumed: 0,
        summary_json: null,
      });
    }

    let quotaConsumed = 0;
    const folderSummaries: FolderSyncSummary[] = [];

    await this.source.connect();
    try {
      if (options.mode === 'retry-failed') {
        const retryable = await this.store.listRetryableMessages(options.accountId, maxAttempts);
        const byFolder = new Map<string, typeof retryable>();
        for (const rec of retryable) {
          const list = byFolder.get(rec.folder_name) ?? [];
          list.push(rec);
          byFolder.set(rec.folder_name, list);
        }

        for (const [folderName, records] of byFolder.entries()) {
          const info = await this.source.examineFolder(folderName);
          const summary: FolderSyncSummary = {
            folder_name: folderName,
            uidvalidity: info.uidvalidity,
            discovered: records.length,
            already_in_sqlite: 0,
            deduped_in_gmail_api: 0,
            skipped_cutover: 0,
            imported: 0,
            errors: 0,
            synced: 0,
            duplicates: 0,
            retryable: 0,
            dead_letter: 0,
            last_synced_uid: 0,
          };

          for (const rec of records) {
            const units = await this.syncSingleUid({
              accountId: options.accountId,
              folderName,
              uidvalidity: info.uidvalidity,
              uid: rec.imap_uid,
              priorAttempts: rec.attempt_count,
              maxAttempts,
              cutoverMs,
              skipForwardedInbox,
              dedupApplySourceLabel,
              summary,
              log,
            });
            quotaConsumed += units;
          }
          folderSummaries.push(summary);
        }
      } else {
        const allFolders = await this.source.listFolders();
        const targetFolders = this.resolveTargetFolders(allFolders, options);
        let remainingBudget = options.maxMessages ?? Number.POSITIVE_INFINITY;

        for (const folder of targetFolders) {
          if (remainingBudget <= 0) break;

          const cursor = await this.store.getFolderCursor(options.accountId, folder.path);
          const uidvalidityChanged =
            cursor !== null && cursor.uidvalidity !== folder.uidvalidity;

          // Backfill and UIDVALIDITY resets scan from UID 0; incremental resumes from cursor.
          const isBackfill = options.mode === 'backfill' || options.mode === 'dry-run';
          const startAfterUid =
            isBackfill || uidvalidityChanged || cursor === null ? 0 : cursor.last_synced_uid;

          if (uidvalidityChanged) {
            log(
              'WARN',
              `UIDVALIDITY changed on "${folder.path}" (${cursor.uidvalidity} -> ${folder.uidvalidity}); scanning from UID 1 with dedup protection.`
            );
          }

          let uids = await this.source.listUidsSince(folder.path, startAfterUid);
          if (Number.isFinite(remainingBudget) && uids.length > remainingBudget) {
            uids = uids.slice(0, remainingBudget);
          }

          const summary: FolderSyncSummary = {
            folder_name: folder.path,
            uidvalidity: folder.uidvalidity,
            discovered: uids.length,
            already_in_sqlite: 0,
            deduped_in_gmail_api: 0,
            skipped_cutover: 0,
            imported: 0,
            errors: 0,
            synced: 0,
            duplicates: 0,
            retryable: 0,
            dead_letter: 0,
            last_synced_uid: cursor?.last_synced_uid ?? 0,
            oversized_flagged: 0,
          };

          if (uids.length === 0) {
            folderSummaries.push(summary);
            continue;
          }

          const metadataList = await this.source.fetchMetadataBatch(folder.path, uids);

          if (options.mode === 'dry-run') {
            for (const meta of metadataList) {
              if (meta.byteSize > MAX_GMAIL_PAYLOAD_BYTES) {
                summary.oversized_flagged = (summary.oversized_flagged ?? 0) + 1;
              }
              const existing = await this.store.getMessageByUid(
                options.accountId,
                folder.path,
                folder.uidvalidity,
                meta.uid
              );
              if (
                existing &&
                (existing.status === 'SYNCED' || existing.status === 'SKIPPED_DUPLICATE')
              ) {
                summary.already_in_sqlite += 1;
                summary.duplicates += 1;
                continue;
              }
              if (
                isInboxFolder(folder.path) &&
                cutoverMs !== null &&
                skipForwardedInbox &&
                meta.internalDate &&
                meta.internalDate.getTime() >= cutoverMs
              ) {
                summary.skipped_cutover += 1;
                summary.duplicates += 1;
                continue;
              }
              if (options.verifyRemoteDedup) {
                const raw = await this.source.fetchMessageRaw(folder.path, meta.uid);
                const parsed = extractMimeMetadata(raw.rawMime);
                const lookup = parsed.rfc822MessageId
                  ? await this.dest.findByRfc822MessageId(parsed.rfc822MessageId)
                  : await this.dest.findByCanonicalTuple({
                      from: parsed.from,
                      subject: parsed.subject,
                      date: parsed.date ?? raw.internalDate ?? null,
                    });
                quotaConsumed += lookup.quotaUnits;
                if (lookup.match) {
                  summary.deduped_in_gmail_api += 1;
                  summary.duplicates += 1;
                }
              }
            }
            remainingBudget -= uids.length;
            folderSummaries.push(summary);
            continue;
          }

          let contiguousMaxUid = summary.last_synced_uid;
          let encounteredFailure = false;

          for (const meta of metadataList) {
            const units = await this.syncSingleUid({
              accountId: options.accountId,
              folderName: folder.path,
              uidvalidity: folder.uidvalidity,
              uid: meta.uid,
              knownByteSize: meta.byteSize,
              knownInternalDate: meta.internalDate,
              priorAttempts: 0,
              maxAttempts,
              cutoverMs,
              skipForwardedInbox,
              dedupApplySourceLabel,
              summary,
              log,
            });
            quotaConsumed += units;

            const rec = await this.store.getMessageByUid(
              options.accountId,
              folder.path,
              folder.uidvalidity,
              meta.uid
            );
            if (rec && (rec.status === 'SYNCED' || rec.status === 'SKIPPED_DUPLICATE')) {
              if (!encounteredFailure && meta.uid > contiguousMaxUid) {
                contiguousMaxUid = meta.uid;
              }
            } else {
              encounteredFailure = true;
            }
          }

          summary.last_synced_uid = contiguousMaxUid;
          await this.store.upsertFolderCursor(
            options.accountId,
            folder.path,
            folder.uidvalidity,
            contiguousMaxUid
          );

          remainingBudget -= uids.length;
          folderSummaries.push(summary);
        }
      }
    } finally {
      await this.source.close();
    }

    const finishedAt = new Date();
    const totals = folderSummaries.reduce(
      (acc, f) => ({
        discovered: acc.discovered + f.discovered,
        already_in_sqlite: acc.already_in_sqlite + f.already_in_sqlite,
        deduped_in_gmail_api: acc.deduped_in_gmail_api + f.deduped_in_gmail_api,
        skipped_cutover: acc.skipped_cutover + f.skipped_cutover,
        imported: acc.imported + f.imported,
        errors: acc.errors + f.errors,
        synced: acc.synced + f.synced,
        duplicates: acc.duplicates + f.duplicates,
        retryable: acc.retryable + f.retryable,
        dead_letter: acc.dead_letter + f.dead_letter,
      }),
      {
        discovered: 0,
        already_in_sqlite: 0,
        deduped_in_gmail_api: 0,
        skipped_cutover: 0,
        imported: 0,
        errors: 0,
        synced: 0,
        duplicates: 0,
        retryable: 0,
        dead_letter: 0,
      }
    );

    const exitCode: ExitCode =
      totals.retryable > 0 || totals.dead_letter > 0
        ? EXIT_CODES.PARTIAL_SUCCESS
        : EXIT_CODES.SUCCESS;

    const receipt: SyncReceipt = {
      run_id: runId,
      account_id: options.accountId,
      mode: options.mode,
      started_at: startedIso,
      finished_at: finishedAt.toISOString(),
      elapsed_ms: finishedAt.getTime() - startedAt.getTime(),
      quota_units_consumed: quotaConsumed,
      totals,
      folders: folderSummaries,
      exit_code: exitCode,
    };

    if (options.mode === 'dry-run') {
      const pending = Math.max(
        0,
        totals.discovered - totals.already_in_sqlite - totals.skipped_cutover - totals.deduped_in_gmail_api
      );
      const qpm = options.quotaUnitsPerMinute ?? 4000;
      receipt.estimated_runtime_seconds = Math.ceil(((pending * 105) / qpm) * 60);
    } else {
      await this.store.finishSyncRun(
        runId,
        receipt.finished_at,
        exitCode,
        quotaConsumed,
        JSON.stringify(receipt)
      );
    }

    return receipt;
  }

  private async syncSingleUid(params: {
    accountId: string;
    folderName: string;
    uidvalidity: number;
    uid: number;
    knownByteSize?: number;
    knownInternalDate?: Date;
    priorAttempts: number;
    maxAttempts: number;
    cutoverMs: number | null;
    skipForwardedInbox: boolean;
    dedupApplySourceLabel: boolean;
    summary: FolderSyncSummary;
    log: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;
  }): Promise<number> {
    const {
      accountId,
      folderName,
      uidvalidity,
      uid,
      priorAttempts,
      maxAttempts,
      cutoverMs,
      skipForwardedInbox,
      dedupApplySourceLabel,
      summary,
      log,
    } = params;

    let units = 0;

    // 1. Local SQLite UID checkpoint check (zero Gmail API calls on repeat runs)
    const existingByUid = await this.store.getMessageByUid(accountId, folderName, uidvalidity, uid);
    if (
      existingByUid &&
      (existingByUid.status === 'SYNCED' || existingByUid.status === 'SKIPPED_DUPLICATE')
    ) {
      summary.already_in_sqlite += 1;
      summary.duplicates += 1;
      return 0;
    }

    const attempts = (existingByUid?.attempt_count ?? priorAttempts) + 1;
    const inbox = isInboxFolder(folderName);
    const labelName = mapICloudFolderToGmailLabel(folderName);

    // 2. Forwarding cutover skip guard (when SKIP_FORWARDED_INBOX=true on INBOX)
    if (
      inbox &&
      cutoverMs !== null &&
      skipForwardedInbox &&
      params.knownInternalDate &&
      params.knownInternalDate.getTime() >= cutoverMs
    ) {
      await this.store.upsertSyncedMessage({
        account_id: accountId,
        folder_name: folderName,
        uidvalidity,
        imap_uid: uid,
        message_id_header: null,
        rfc822_message_id: null,
        content_sha256: `cutover:${folderName}:${uidvalidity}:${uid}`,
        gmail_message_id: null,
        gmail_thread_id: null,
        byte_size: params.knownByteSize ?? 0,
        subject: null,
        status: 'SKIPPED_DUPLICATE',
        sync_disposition: 'skipped_cutover',
        attempt_count: attempts,
        error_code: null,
        error_detail: null,
        detected_at: new Date().toISOString(),
      });
      summary.skipped_cutover += 1;
      summary.duplicates += 1;
      return 0;
    }

    // 3. Fast pre-fetch payload ceiling check
    if (params.knownByteSize !== undefined && params.knownByteSize > MAX_GMAIL_PAYLOAD_BYTES) {
      await this.store.upsertSyncedMessage({
        account_id: accountId,
        folder_name: folderName,
        uidvalidity,
        imap_uid: uid,
        message_id_header: null,
        rfc822_message_id: null,
        content_sha256: `oversized:${folderName}:${uidvalidity}:${uid}`,
        gmail_message_id: null,
        gmail_thread_id: null,
        byte_size: params.knownByteSize,
        subject: null,
        status: 'DEAD_LETTER',
        sync_disposition: null,
        attempt_count: attempts,
        error_code: 'PAYLOAD_TOO_LARGE',
        error_detail: `Message byte size ${params.knownByteSize} exceeds ${MAX_GMAIL_PAYLOAD_BYTES}`,
      });
      summary.dead_letter += 1;
      summary.errors += 1;
      summary.oversized_flagged = (summary.oversized_flagged ?? 0) + 1;
      return 0;
    }

    let rawMessageId: string | null = null;
    let rfc822MessageId: string | null = null;
    let subject: string | null = null;
    let contentSha256 = `pending:${folderName}:${uidvalidity}:${uid}`;
    let byteSize = params.knownByteSize ?? 0;

    try {
      const msg = await this.source.fetchMessageRaw(folderName, uid);
      byteSize = msg.rawMime.byteLength;
      const parsed = extractMimeMetadata(msg.rawMime);
      rawMessageId = parsed.rawMessageId;
      rfc822MessageId = parsed.rfc822MessageId;
      subject = parsed.subject;
      contentSha256 = parsed.contentSha256;

      // Secondary cutover check using Date header if IMAP INTERNALDATE was absent
      const effectiveDate = msg.internalDate ?? parsed.date;
      if (
        inbox &&
        cutoverMs !== null &&
        skipForwardedInbox &&
        effectiveDate &&
        effectiveDate.getTime() >= cutoverMs
      ) {
        await this.store.upsertSyncedMessage({
          account_id: accountId,
          folder_name: folderName,
          uidvalidity,
          imap_uid: uid,
          message_id_header: rawMessageId,
          rfc822_message_id: rfc822MessageId,
          content_sha256: contentSha256,
          gmail_message_id: null,
          gmail_thread_id: null,
          byte_size: byteSize,
          subject,
          status: 'SKIPPED_DUPLICATE',
          sync_disposition: 'skipped_cutover',
          attempt_count: attempts,
          error_code: null,
          error_detail: null,
          detected_at: new Date().toISOString(),
        });
        summary.skipped_cutover += 1;
        summary.duplicates += 1;
        return 0;
      }

      if (byteSize > MAX_GMAIL_PAYLOAD_BYTES) {
        throw new PayloadTooLargeError(byteSize, MAX_GMAIL_PAYLOAD_BYTES);
      }

      // 4. Local SQLite cross-folder / UIDVALIDITY dedup check (by rfc822_message_id or content_sha256)
      const localMatch =
        (rfc822MessageId
          ? await this.store.findMessageByRfc822MessageId(accountId, rfc822MessageId)
          : null) ?? (await this.store.findMessageByContentHash(accountId, contentSha256));

      if (localMatch && localMatch.gmail_message_id) {
        // Cross-folder label addition (e.g., same message in INBOX and Archive)
        // Only add label if folder differs AND (not an externally deduped INBOX message unless opted in)
        const shouldAttachLabel =
          localMatch.folder_name !== folderName &&
          (localMatch.sync_disposition !== 'deduped_external' || dedupApplySourceLabel);

        if (shouldAttachLabel) {
          const mod = await this.dest.addLabelToMessage(localMatch.gmail_message_id, labelName);
          units += mod.quotaUnits;
        }

        await this.store.upsertSyncedMessage({
          account_id: accountId,
          folder_name: folderName,
          uidvalidity,
          imap_uid: uid,
          message_id_header: rawMessageId,
          rfc822_message_id: rfc822MessageId,
          content_sha256: contentSha256,
          gmail_message_id: localMatch.gmail_message_id,
          gmail_thread_id: localMatch.gmail_thread_id,
          byte_size: byteSize,
          subject,
          status: 'SKIPPED_DUPLICATE',
          sync_disposition: 'deduped_local',
          attempt_count: attempts,
          error_code: null,
          error_detail: null,
          detected_at: new Date().toISOString(),
        });
        summary.already_in_sqlite += 1;
        summary.duplicates += 1;
        return units;
      }

      // 5. HARD INVARIANT: Global Gmail pre-flight deduplication (rfc822msgid -> canonical fallback)
      // Protects against duplicating natively forwarded Apple mail or previously imported messages.
      // Never returns null on API 429/5xx error (throws RetryableError instead).
      const remoteLookup = rfc822MessageId
        ? await this.dest.findByRfc822MessageId(rfc822MessageId)
        : await this.dest.findByCanonicalTuple({
            from: parsed.from,
            subject: parsed.subject,
            date: parsed.date ?? msg.internalDate ?? null,
          });
      units += remoteLookup.quotaUnits;

      if (remoteLookup.match) {
        // Label-Preservation Invariant: never strip existing labels; only add source label if explicitly opted in
        if (dedupApplySourceLabel) {
          const mod = await this.dest.addLabelToMessage(
            remoteLookup.match.gmailMessageId,
            labelName
          );
          units += mod.quotaUnits;
        }

        await this.store.upsertSyncedMessage({
          account_id: accountId,
          folder_name: folderName,
          uidvalidity,
          imap_uid: uid,
          message_id_header: rawMessageId,
          rfc822_message_id: rfc822MessageId,
          content_sha256: contentSha256,
          gmail_message_id: remoteLookup.match.gmailMessageId,
          gmail_thread_id: remoteLookup.match.gmailThreadId ?? null,
          byte_size: byteSize,
          subject,
          status: 'SKIPPED_DUPLICATE',
          sync_disposition: 'deduped_external',
          attempt_count: attempts,
          error_code: null,
          error_detail: null,
          detected_at: new Date().toISOString(),
        });
        summary.deduped_in_gmail_api += 1;
        summary.duplicates += 1;
        return units;
      }

      // 6. Import new message into Gmail
      const isUnread = !msg.flags.includes('\\Seen');
      const isFlagged = msg.flags.includes('\\Flagged');
      const imported = await this.dest.importMessage({
        rawMime: msg.rawMime,
        labelName,
        isUnread,
        isFlagged,
        internalDate: msg.internalDate,
      });
      units += imported.quotaUnits;

      await this.store.upsertSyncedMessage({
        account_id: accountId,
        folder_name: folderName,
        uidvalidity,
        imap_uid: uid,
        message_id_header: rawMessageId,
        rfc822_message_id: rfc822MessageId,
        content_sha256: contentSha256,
        gmail_message_id: imported.gmailMessageId,
        gmail_thread_id: imported.gmailThreadId,
        byte_size: byteSize,
        subject,
        status: 'SYNCED',
        sync_disposition: 'imported',
        attempt_count: attempts,
        error_code: null,
        error_detail: null,
        detected_at: new Date().toISOString(),
      });
      summary.imported += 1;
      summary.synced += 1;
      return units;
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        throw err;
      }

      const detail = sanitizeErrorMessage(err);
      if (err instanceof PayloadTooLargeError) {
        await this.store.upsertSyncedMessage({
          account_id: accountId,
          folder_name: folderName,
          uidvalidity,
          imap_uid: uid,
          message_id_header: rawMessageId,
          rfc822_message_id: rfc822MessageId,
          content_sha256: contentSha256,
          gmail_message_id: null,
          gmail_thread_id: null,
          byte_size: byteSize,
          subject,
          status: 'DEAD_LETTER',
          sync_disposition: null,
          attempt_count: attempts,
          error_code: 'PAYLOAD_TOO_LARGE',
          error_detail: detail,
        });
        summary.dead_letter += 1;
        summary.errors += 1;
        summary.oversized_flagged = (summary.oversized_flagged ?? 0) + 1;
        return units;
      }

      const isPermanent =
        err instanceof PermanentMessageError || attempts >= maxAttempts;
      const errorCode =
        err instanceof RetryableError || err instanceof PermanentMessageError
          ? err.code
          : 'SYNC_ERROR';

      await this.store.upsertSyncedMessage({
        account_id: accountId,
        folder_name: folderName,
        uidvalidity,
        imap_uid: uid,
        message_id_header: rawMessageId,
        rfc822_message_id: rfc822MessageId,
        content_sha256: contentSha256,
        gmail_message_id: null,
        gmail_thread_id: null,
        byte_size: byteSize,
        subject,
        status: isPermanent ? 'DEAD_LETTER' : 'FAILED_RETRYABLE',
        sync_disposition: null,
        attempt_count: attempts,
        error_code: errorCode,
        error_detail: detail,
      });

      if (isPermanent) {
        summary.dead_letter += 1;
        log('ERROR', `DEAD_LETTER ${folderName}#${uid} (${errorCode}): ${detail}`);
      } else {
        summary.retryable += 1;
        log('WARN', `FAILED_RETRYABLE ${folderName}#${uid} (${errorCode}): ${detail}`);
      }
      summary.errors += 1;
      return units;
    }
  }
}
