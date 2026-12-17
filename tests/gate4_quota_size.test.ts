import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { gmail_v1 } from 'googleapis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GmailApiDestinationAdapter } from '../src/adapters/dest_gmail_api.js';
import { SyncEngine } from '../src/engine/sync.js';
import { AuthExpiredError } from '../src/errors.js';
import { SqliteStateStore } from '../src/state/sqlite_store.js';
import { EXIT_CODES, MAX_GMAIL_PAYLOAD_BYTES } from '../src/types.js';
import { buildTestMime, MockDestinationAdapter, MockSourceAdapter } from './helpers/mocks.js';

describe('Gate 4: Quota Backoff, 35MB Payload Ceiling & Auth Expiry', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('retries 429 with Retry-After header and succeeds on subsequent attempt', async () => {
    const sleepCalls: number[] = [];
    let importAttempts = 0;

    const fakeGmail = {
      users: {
        labels: {
          list: vi.fn().mockResolvedValue({ data: { labels: [{ id: 'LBL_1', name: 'iCloud/INBOX' }] } }),
          create: vi.fn(),
        },
        messages: {
          import: vi.fn().mockImplementation(async () => {
            importAttempts += 1;
            if (importAttempts === 1) {
              throw { response: { status: 429, headers: { 'retry-after': '2' } }, message: 'Rate limited' };
            }
            return { data: { id: 'g_ok_1', threadId: 't_ok_1' } };
          }),
        },
      },
    } as unknown as gmail_v1.Gmail;

    const adapter = new GmailApiDestinationAdapter(
      { userEmail: 'u@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      {
        gmailClient: fakeGmail,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      }
    );

    const res = await adapter.importMessage({
      rawMime: buildTestMime({ messageId: '<q1@icloud.com>' }),
      labelName: 'iCloud/INBOX',
      isUnread: true,
      isFlagged: false,
    });

    expect(res.gmailMessageId).toBe('g_ok_1');
    expect(importAttempts).toBe(2);
    expect(sleepCalls.some((ms) => ms >= 2000)).toBe(true);
  });

  it('quarantines >35MB messages directly to DEAD_LETTER with PAYLOAD_TOO_LARGE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g4-size-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'state.sqlite'));
    await store.migrate();

    const source = new MockSourceAdapter();
    source.setFolder('INBOX', 100, [
      {
        uid: 1,
        rawMime: buildTestMime({ messageId: '<huge@icloud.com>' }),
        byteSizeOverride: MAX_GMAIL_PAYLOAD_BYTES + 1_000_000,
      },
    ]);

    const dest = new MockDestinationAdapter();
    const engine = new SyncEngine({ source, dest, store });
    const receipt = await engine.run({ accountId: 'acct-1', mode: 'backfill' });

    expect(receipt.exit_code).toBe(EXIT_CODES.PARTIAL_SUCCESS);
    expect(receipt.totals.dead_letter).toBe(1);
    expect(receipt.totals.errors).toBe(1);
    expect(dest.importCalls).toHaveLength(0);

    const dlq = await store.listDeadLetters('acct-1');
    expect(dlq[0]?.error_code).toBe('PAYLOAD_TOO_LARGE');

    await store.close();
  });

  it('aborts immediately with AuthExpiredError (exit code 2) on 401/invalid_grant with zero retries', async () => {
    const sleep = vi.fn(async () => undefined);
    const listMock = vi.fn().mockRejectedValue({
      response: { status: 401, data: { error: 'invalid_grant' } },
      message: 'Token has been expired or revoked',
    });

    const fakeGmail = {
      users: {
        messages: { list: listMock },
      },
    } as unknown as gmail_v1.Gmail;

    const adapter = new GmailApiDestinationAdapter(
      { userEmail: 'u@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      { gmailClient: fakeGmail, sleep }
    );

    await expect(adapter.findByRfc822MessageId('abc@icloud.com')).rejects.toThrow(AuthExpiredError);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
