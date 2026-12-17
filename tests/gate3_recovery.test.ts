import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../src/engine/sync.js';
import { RetryableError } from '../src/errors.js';
import { SqliteStateStore } from '../src/state/sqlite_store.js';
import { EXIT_CODES } from '../src/types.js';
import { buildTestMime, MockDestinationAdapter, MockSourceAdapter } from './helpers/mocks.js';

describe('Gate 3: Crash Recovery, UIDVALIDITY Reset & Retry-Failed -> Dead-Letter', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('recovers from mid-batch transient failure without advancing cursor past failed UID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g3-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'state.sqlite'));
    await store.migrate();

    const source = new MockSourceAdapter();
    source.setFolder('INBOX', 100, [
      { uid: 1, rawMime: buildTestMime({ messageId: '<u1@icloud.com>' }) },
      { uid: 2, rawMime: buildTestMime({ messageId: '<u2@icloud.com>' }) },
      { uid: 3, rawMime: buildTestMime({ messageId: '<u3@icloud.com>' }) },
    ]);
    source.failFetchOnceForUid.add('INBOX#2');

    const dest = new MockDestinationAdapter();
    const engine = new SyncEngine({ source, dest, store });

    const run1 = await engine.run({ accountId: 'acct-1', mode: 'backfill' });
    expect(run1.exit_code).toBe(EXIT_CODES.PARTIAL_SUCCESS);
    expect(run1.totals.imported).toBe(2);
    expect(run1.totals.retryable).toBe(1);
    expect(run1.totals.errors).toBe(1);

    const cursorAfter1 = await store.getFolderCursor('acct-1', 'INBOX');
    expect(cursorAfter1?.last_synced_uid).toBe(1);

    const retryRun = await engine.run({ accountId: 'acct-1', mode: 'retry-failed' });
    expect(retryRun.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(retryRun.totals.imported).toBe(1);
    expect(retryRun.totals.errors).toBe(0);
    expect(dest.importCalls).toHaveLength(3);

    await store.close();
  });

  it('handles UIDVALIDITY change without creating duplicate Gmail imports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g3-uidv-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'state.sqlite'));
    await store.migrate();

    const m1 = buildTestMime({ messageId: '<stable-1@icloud.com>', subject: 'Stable' });
    const source = new MockSourceAdapter();
    source.setFolder('Archive', 100, [{ uid: 10, rawMime: m1 }]);

    const dest = new MockDestinationAdapter();
    const engine = new SyncEngine({ source, dest, store });
    await engine.run({ accountId: 'acct-1', mode: 'backfill' });
    expect(dest.importCalls).toHaveLength(1);

    // Server rebuilds mailbox with new UIDVALIDITY=999 and renumbers UID 10 -> UID 1
    source.setFolder('Archive', 999, [{ uid: 1, rawMime: m1 }]);
    const run2 = await engine.run({ accountId: 'acct-1', mode: 'incremental' });
    expect(run2.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(run2.totals.imported).toBe(0);
    expect(run2.totals.already_in_sqlite).toBe(1);
    expect(dest.importCalls).toHaveLength(1);

    await store.close();
  });

  it('promotes repeatedly failing messages to DEAD_LETTER after maxAttempts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g3-dlq-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'state.sqlite'));
    await store.migrate();

    const source = new MockSourceAdapter();
    source.setFolder('INBOX', 100, [
      { uid: 1, rawMime: buildTestMime({ messageId: '<flaky@icloud.com>' }) },
    ]);

    const dest = new MockDestinationAdapter();
    dest.onImport = () => {
      throw new RetryableError('GMAIL_503', 'Backend unavailable');
    };

    const engine = new SyncEngine({ source, dest, store });
    const r1 = await engine.run({ accountId: 'acct-1', mode: 'backfill', maxAttempts: 2 });
    expect(r1.totals.retryable).toBe(1);
    expect(r1.totals.dead_letter).toBe(0);

    const r2 = await engine.run({ accountId: 'acct-1', mode: 'retry-failed', maxAttempts: 2 });
    expect(r2.totals.dead_letter).toBe(1);
    expect(r2.exit_code).toBe(EXIT_CODES.PARTIAL_SUCCESS);

    const dead = await store.listDeadLetters('acct-1');
    expect(dead).toHaveLength(1);
    expect(dead[0]?.status).toBe('DEAD_LETTER');

    await store.close();
  });
});
