import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../src/engine/sync.js';
import { SqliteStateStore } from '../src/state/sqlite_store.js';
import { EXIT_CODES } from '../src/types.js';
import { buildTestMime, MockDestinationAdapter, MockSourceAdapter } from './helpers/mocks.js';

describe('Gate 2: Idempotency & Cross-Folder Deduplication', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('imports once on Run #1 and performs zero writes on Run #2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g2-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'state.sqlite'));
    await store.migrate();

    const source = new MockSourceAdapter();
    const mime1 = buildTestMime({ messageId: '<msg-1@icloud.com>', subject: 'First' });
    const mime2 = buildTestMime({ messageId: '<msg-2@icloud.com>', subject: 'Second' });
    source.setFolder('INBOX', 100, [
      { uid: 1, rawMime: mime1 },
      { uid: 2, rawMime: mime2 },
    ]);

    const dest = new MockDestinationAdapter();
    const engine = new SyncEngine({ source, dest, store });

    const run1 = await engine.run({ accountId: 'acct-1', mode: 'backfill' });
    expect(run1.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(run1.totals.discovered).toBe(2);
    expect(run1.totals.imported).toBe(2);
    expect(run1.totals.already_in_sqlite).toBe(0);
    expect(dest.importCalls).toHaveLength(2);

    const run2 = await engine.run({ accountId: 'acct-1', mode: 'backfill' });
    expect(run2.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(run2.totals.discovered).toBe(2);
    expect(run2.totals.imported).toBe(0);
    expect(run2.totals.already_in_sqlite).toBe(2);
    expect(dest.importCalls).toHaveLength(2);

    await store.close();
  });

  it('deduplicates identical message across folders and attaches second folder label without re-importing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g2-cross-'));
    dirs.push(dir);
    const store = new SqliteStateStore(join(dir, 'state.sqlite'));
    await store.migrate();

    const sharedMime = buildTestMime({ messageId: '<shared-1@icloud.com>', subject: 'Shared' });
    const source = new MockSourceAdapter();
    source.setFolder('INBOX', 100, [{ uid: 1, rawMime: sharedMime }]);
    source.setFolder('Archive', 200, [{ uid: 5, rawMime: sharedMime }]);

    const dest = new MockDestinationAdapter();
    const engine = new SyncEngine({ source, dest, store });

    const run = await engine.run({ accountId: 'acct-1', mode: 'backfill' });
    expect(run.exit_code).toBe(EXIT_CODES.SUCCESS);
    expect(run.totals.imported).toBe(1);
    expect(run.totals.already_in_sqlite).toBe(1);
    expect(dest.importCalls).toHaveLength(1);
    expect(dest.addLabelCalls).toEqual([
      { gmailMessageId: 'gmail_msg_1', labelName: 'iCloud/Archive' },
    ]);

    await store.close();
  });
});
