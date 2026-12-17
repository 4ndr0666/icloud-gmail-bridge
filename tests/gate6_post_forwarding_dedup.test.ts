import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { gmail_v1 } from 'googleapis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GmailApiDestinationAdapter } from '../src/adapters/dest_gmail_api.js';
import { SyncEngine } from '../src/engine/sync.js';
import { SqliteStateStore } from '../src/state/sqlite_store.js';
import { EXIT_CODES } from '../src/types.js';
import {
  buildCanonicalFallbackQuery,
  buildRfc822MessageIdQuery,
  normalizeRfc822MessageId,
} from '../src/utils/mime.js';
import { buildTestMime, MockDestinationAdapter, MockSourceAdapter } from './helpers/mocks.js';

function openRawSqlite(dbPath: string): { exec(sql: string): void; close(): void } {
  const req = createRequire(import.meta.url);
  try {
    const nodeSqlite = req('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
    };
    if (nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') {
      return new nodeSqlite.DatabaseSync(dbPath);
    }
  } catch {
    // Fallback to better-sqlite3
  }
  const BetterSqlite3 = req('better-sqlite3') as new (
    p: string
  ) => { exec(sql: string): void; close(): void };
  return new BetterSqlite3(dbPath);
}

describe('Gate 6: Post-Forwarding Deduplication & Sync-Scope Hardening (v1.1.0)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('normalizes RFC 5322 Message-IDs (angle brackets, mixed case, whitespace) and handles malformed fallback', () => {
    expect(normalizeRfc822MessageId('  <ABC.123@HealthCare.GOV>  ')).toBe('abc.123@healthcare.gov');
    expect(normalizeRfc822MessageId('ABC.123@HealthCare.GOV')).toBe('abc.123@healthcare.gov');
    expect(normalizeRfc822MessageId('<  Mixed Case @ Example.COM >')).toBe('mixedcase@example.com');
    expect(normalizeRfc822MessageId('not-a-valid-message-id')).toBeNull();
    expect(normalizeRfc822MessageId('')).toBeNull();
    expect(normalizeRfc822MessageId(null)).toBeNull();

    expect(buildRfc822MessageIdQuery('abc.123@healthcare.gov')).toBe(
      'rfc822msgid:"<abc.123@healthcare.gov>"'
    );

    const fallbackQ = buildCanonicalFallbackQuery({
      from: 'HealthCare.gov <notices@healthcare.gov>',
      subject: '2027 Eligibility Notice',
      date: new Date('2026-12-14T15:00:00Z'),
    });
    expect(fallbackQ).toContain('from:"notices@healthcare.gov"');
    expect(fallbackQ).toContain('subject:"2027 Eligibility Notice"');
    expect(fallbackQ).toContain('after:');
    expect(fallbackQ).toContain('before:');
  });

  it('retries Gmail API 429/5xx on rfc822msgid lookups and NEVER false-negative inserts when retries exhaust', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g6-backoff-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'bridge-state.sqlite'));
    await store.migrate();

    // Case A: 429 then 503 then match succeeds
    let callsA = 0;
    const listMockA = vi.fn().mockImplementation(async (params: { q: string; includeSpamTrash: boolean }) => {
      callsA += 1;
      expect(params.includeSpamTrash).toBe(true);
      expect(params.q).toBe('rfc822msgid:"<hc-2026@healthcare.gov>"');
      if (callsA === 1) throw { response: { status: 429, headers: { 'retry-after': '1' } } };
      if (callsA === 2) throw { response: { status: 503 } };
      return { data: { messages: [{ id: 'gmail_hc_1', threadId: 'thr_hc_1' }] } };
    });
    const importMockA = vi.fn();

    const destA = new GmailApiDestinationAdapter(
      { userEmail: 't@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      {
        maxRetries: 3,
        sleep: async () => undefined,
        gmailClient: {
          users: {
            messages: { list: listMockA, import: importMockA },
            labels: { list: vi.fn(), create: vi.fn() },
          },
        } as unknown as gmail_v1.Gmail,
      }
    );

    const sourceA = new MockSourceAdapter();
    sourceA.setFolder('INBOX', 100, [
      {
        uid: 501,
        rawMime: buildTestMime({
          messageId: '  <HC-2026@HealthCare.gov> ',
          subject: 'Eligibility Notice',
          date: 'Mon, 14 Dec 2026 10:00:00 +0000',
        }),
        internalDate: new Date('2026-12-14T10:00:00Z'),
      },
    ]);

    const engineA = new SyncEngine({ source: sourceA, dest: destA, store });
    const resA = await engineA.run({ accountId: 'acct-1', mode: 'incremental' });
    expect(resA.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(resA.totals.deduped_in_gmail_api).toBe(1);
    expect(resA.totals.imported).toBe(0);
    expect(importMockA).not.toHaveBeenCalled();

    // Case B: 503 exhausts all retries -> marks FAILED_RETRYABLE and performs ZERO false-negative imports
    const listMockB = vi.fn().mockRejectedValue({ response: { status: 503 }, message: 'Service Unavailable' });
    const importMockB = vi.fn();
    const destB = new GmailApiDestinationAdapter(
      { userEmail: 't@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      {
        maxRetries: 2,
        sleep: async () => undefined,
        gmailClient: {
          users: {
            messages: { list: listMockB, import: importMockB },
            labels: { list: vi.fn(), create: vi.fn() },
          },
        } as unknown as gmail_v1.Gmail,
      }
    );

    const sourceB = new MockSourceAdapter();
    sourceB.setFolder('INBOX', 100, [
      {
        uid: 502,
        rawMime: buildTestMime({
          messageId: '<wef-2026@weforum.org>',
          subject: 'WEF Weekly',
          date: 'Fri, 11 Dec 2026 09:00:00 +0000',
        }),
        internalDate: new Date('2026-12-11T09:00:00Z'),
      },
    ]);

    const engineB = new SyncEngine({ source: sourceB, dest: destB, store });
    const resB = await engineB.run({ accountId: 'acct-1', mode: 'backfill' });
    expect(resB.exit_code).toBe(EXIT_CODES.PARTIAL_SUCCESS);
    expect(resB.totals.imported).toBe(0);
    expect(resB.totals.retryable).toBe(1);
    expect(resB.totals.errors).toBe(1);
    expect(listMockB).toHaveBeenCalledTimes(3); // initial + 2 retries
    expect(importMockB).not.toHaveBeenCalled();

    await store.close();
  });

  it('migrates an existing v1.0.0 bridge-state.sqlite non-destructively without resetting prior synced records', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g6-mig-'));
    dirs.push(dir);
    const dbPath = join(dir, 'bridge-state.sqlite');

    // Create a legacy v1.0.0 schema WITHOUT rfc822_message_id, sync_disposition, detected_at
    const rawDb = openRawSqlite(dbPath);
    rawDb.exec(`
      CREATE TABLE folder_cursors (
        account_id TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        last_synced_uid INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_name)
      );
      CREATE TABLE synced_messages (
        account_id TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        imap_uid INTEGER NOT NULL,
        message_id_header TEXT,
        content_sha256 TEXT NOT NULL,
        gmail_message_id TEXT,
        gmail_thread_id TEXT,
        byte_size INTEGER NOT NULL DEFAULT 0,
        subject TEXT,
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_name, uidvalidity, imap_uid)
      );
      CREATE TABLE sync_runs (
        run_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        exit_code INTEGER,
        quota_units_consumed INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT
      );
      INSERT INTO folder_cursors VALUES ('default', 'INBOX', 100, 1999, '2026-12-09T20:00:00Z');
      INSERT INTO synced_messages VALUES (
        'default', 'INBOX', 100, 1999, ' <Legacy-ID@iCloud.com> ', 'sha_legacy_1999',
        'gmail_legacy_1999', 'thr_legacy_1999', 4096, 'Legacy Backfill',
        'SYNCED', 1, NULL, NULL, '2026-12-09T20:00:00Z', '2026-12-09T20:00:00Z'
      );
    `);
    rawDb.close();

    const store = new SqliteStateStore(dbPath);
    await store.migrate();

    const preserved = await store.getMessageByUid('default', 'INBOX', 100, 1999);
    expect(preserved).not.toBeNull();
    expect(preserved?.gmail_message_id).toBe('gmail_legacy_1999');
    expect(preserved?.status).toBe('SYNCED');
    expect(preserved?.sync_disposition).toBe('imported');
    expect(preserved?.rfc822_message_id).toBe('legacy-id@icloud.com');

    const byNorm = await store.findMessageByRfc822MessageId('default', 'legacy-id@icloud.com');
    expect(byNorm?.imap_uid).toBe(1999);

    const cursor = await store.getFolderCursor('default', 'INBOX');
    expect(cursor?.last_synced_uid).toBe(1999);

    await store.close();
  });

  it('passes Two-Pass Post-Forwarding INBOX Check (Dry-Run -> Run #1 Live -> Run #2 Live) with label preservation and fallback dedup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g6-twopass-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'bridge-state.sqlite'));
    await store.migrate();

    const hcMime = buildTestMime({
      messageId: '<eligibility-20261214@healthcare.gov>',
      from: 'HealthCare.gov <notices@healthcare.gov>',
      subject: '2027 Marketplace Eligibility Notice',
      date: 'Mon, 14 Dec 2026 14:00:00 +0000',
    });
    const wefMime = buildTestMime({
      messageId: null, // missing Message-ID triggers canonical (Date, From, Subject) fallback
      from: 'World Economic Forum <newsletter@weforum.org>',
      subject: 'WEF Weekly Briefing',
      date: 'Fri, 11 Dec 2026 08:30:00 +0000',
    });

    const source = new MockSourceAdapter();
    source.setFolder('INBOX', 100, [
      { uid: 2001, rawMime: hcMime, internalDate: new Date('2026-12-14T14:00:00Z') },
      { uid: 2002, rawMime: wefMime, internalDate: new Date('2026-12-11T08:30:00Z') },
    ]);

    const dest = new MockDestinationAdapter();
    // Pre-existing natively forwarded messages in Gmail with server-side filter labels
    dest.seedExistingGmailMessage({
      gmailMessageId: 'gmail_fwd_hc',
      messageIdHeader: '<ELIGIBILITY-20261214@HEALTHCARE.GOV>',
      from: 'notices@healthcare.gov',
      subject: '2027 Marketplace Eligibility Notice',
      date: new Date('2026-12-14T14:00:05Z'),
      labels: ['INBOX', 'iCloud/Forwarded', 'Health Insurance', 'Legal/Docs'],
    });
    dest.seedExistingGmailMessage({
      gmailMessageId: 'gmail_fwd_wef',
      messageIdHeader: null,
      from: 'newsletter@weforum.org',
      subject: 'WEF Weekly Briefing',
      date: new Date('2026-12-11T08:30:04Z'),
      labels: ['INBOX', 'iCloud/Forwarded', 'Promos & Bulk'],
    });

    const engine = new SyncEngine({ source, dest, store });

    // Dry-Run with remote dedup verification
    const dryRun = await engine.run({
      accountId: 'default',
      mode: 'dry-run',
      folders: ['INBOX'],
      verifyRemoteDedup: true,
      forwardingCutoverUtc: '2026-12-10T02:29:35Z',
      dedupApplySourceLabel: false,
    });
    expect(dryRun.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(dryRun.totals.discovered).toBe(2);
    expect(dryRun.totals.deduped_in_gmail_api).toBe(2);
    expect(dryRun.totals.imported).toBe(0);
    expect(dest.importCalls).toHaveLength(0);

    // Run #1 Live
    const run1 = await engine.run({
      accountId: 'default',
      mode: 'backfill',
      folders: ['INBOX'],
      forwardingCutoverUtc: '2026-12-10T02:29:35Z',
      dedupApplySourceLabel: false,
    });
    expect(run1.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(run1.totals.discovered).toBe(2);
    expect(run1.totals.deduped_in_gmail_api).toBe(2);
    expect(run1.totals.imported).toBe(0);
    expect(run1.totals.errors).toBe(0);
    expect(dest.importCalls).toHaveLength(0);
    expect(dest.addLabelCalls).toHaveLength(0);

    // Verify existing Gmail labels are completely untouched (Label-Preservation Invariant)
    expect(Array.from(dest.messages.get('gmail_fwd_hc')?.labels ?? [])).toEqual([
      'INBOX',
      'iCloud/Forwarded',
      'Health Insurance',
      'Legal/Docs',
    ]);
    expect(Array.from(dest.messages.get('gmail_fwd_wef')?.labels ?? [])).toEqual([
      'INBOX',
      'iCloud/Forwarded',
      'Promos & Bulk',
    ]);

    // Verify SQLite recorded deduped_external metadata
    const rec1 = await store.getMessageByUid('default', 'INBOX', 100, 2001);
    expect(rec1?.status).toBe('SKIPPED_DUPLICATE');
    expect(rec1?.sync_disposition).toBe('deduped_external');
    expect(rec1?.gmail_message_id).toBe('gmail_fwd_hc');
    expect(rec1?.rfc822_message_id).toBe('eligibility-20261214@healthcare.gov');
    expect(rec1?.detected_at).toBeTruthy();

    // Run #2 Live immediately after: 0 Gmail API lookups, 0 imports, all resolved via SQLite
    const lookupsBeforeRun2 =
      dest.rfc822LookupCalls.length + dest.canonicalLookupCalls.length;
    const run2 = await engine.run({
      accountId: 'default',
      mode: 'backfill',
      folders: ['INBOX'],
      forwardingCutoverUtc: '2026-12-10T02:29:35Z',
      dedupApplySourceLabel: false,
    });
    expect(run2.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(run2.totals.discovered).toBe(2);
    expect(run2.totals.already_in_sqlite).toBe(2);
    expect(run2.totals.deduped_in_gmail_api).toBe(0);
    expect(run2.totals.imported).toBe(0);
    expect(dest.rfc822LookupCalls.length + dest.canonicalLookupCalls.length).toBe(
      lookupsBeforeRun2
    );
    expect(dest.importCalls).toHaveLength(0);

    await store.close();
  });

  it('sync-sent imports new outbound Sent Messages cleanly without touching INBOX, and SKIP_FORWARDED_INBOX skips post-cutover INBOX', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g6-sent-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'bridge-state.sqlite'));
    await store.migrate();

    const source = new MockSourceAdapter();
    source.setFolder('INBOX', 100, [
      {
        uid: 3001,
        rawMime: buildTestMime({
          messageId: '<post-cutover@example.com>',
          subject: 'Post Cutover Inbound',
          date: 'Fri, 11 Dec 2026 12:00:00 +0000',
        }),
        internalDate: new Date('2026-12-11T12:00:00Z'),
      },
    ]);
    source.setFolder('Sent Messages', 200, [
      {
        uid: 68,
        rawMime: buildTestMime({
          messageId: '<outbound-apple-mail-68@icloud.com>',
          from: 'me@icloud.com',
          subject: 'Follow-up sent from Apple Mail',
          date: 'Sat, 12 Dec 2026 18:00:00 +0000',
        }),
        internalDate: new Date('2026-12-12T18:00:00Z'),
      },
    ]);

    const dest = new MockDestinationAdapter();
    const engine = new SyncEngine({ source, dest, store });

    // 1. sync-sent syncs Sent Messages and ignores INBOX completely
    const sentRun = await engine.run({
      accountId: 'default',
      mode: 'sync-sent',
    });
    expect(sentRun.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(sentRun.folders.map((f) => f.folder_name)).toEqual(['Sent Messages']);
    expect(sentRun.totals.imported).toBe(1);
    expect(dest.importCalls).toHaveLength(1);
    expect(dest.importCalls[0]?.labelName).toBe('iCloud/Sent Messages');

    // 2. incremental-safe with skipForwardedInbox=true skips post-cutover INBOX cleanly
    const safeRun = await engine.run({
      accountId: 'default',
      mode: 'incremental-safe',
      forwardingCutoverUtc: '2026-12-10T02:29:35Z',
      skipForwardedInbox: true,
    });
    expect(safeRun.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(safeRun.totals.skipped_cutover).toBe(1);
    expect(safeRun.totals.imported).toBe(0);
    expect(dest.importCalls).toHaveLength(1);

    const cutoverRec = await store.getMessageByUid('default', 'INBOX', 100, 3001);
    expect(cutoverRec?.sync_disposition).toBe('skipped_cutover');
    expect(cutoverRec?.status).toBe('SKIPPED_DUPLICATE');

    await store.close();
  });
});
