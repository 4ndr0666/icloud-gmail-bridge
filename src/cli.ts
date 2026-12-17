#!/usr/bin/env node
import { GmailApiDestinationAdapter } from './adapters/dest_gmail_api.js';
import { GmailImapDestinationAdapter } from './adapters/dest_gmail_imap.js';
import { ICloudImapSourceAdapter } from './adapters/source_imap.js';
import { DEFAULT_OAUTH_PORT, runSetupWizard } from './cli/setup.js';
import { assertConfigForCommand, loadConfig, type BridgeConfig } from './config.js';
import { SyncEngine } from './engine/sync.js';
import { AuthExpiredError, BridgeError } from './errors.js';
import { NeonStateStore } from './state/neon_store.js';
import { SqliteStateStore } from './state/sqlite_store.js';
import type { StateStore } from './state/store.js';
import {
  EXIT_CODES,
  type DestTransport,
  type DestinationAdapter,
  type StateBackend,
  type SyncMode,
  type SyncedMessageRecord,
} from './types.js';
import { createUiServer } from './ui/server.js';
import { loadDotEnvIfPresent } from './utils/env_file.js';
import { sanitizeErrorMessage } from './utils/sanitize.js';

interface ParsedCliArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const args = argv.slice(2);
  const command = args[0] ?? 'help';
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (!token || !token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags[key] = val;
    } else {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags };
}

function parseBoolFlag(val: string | boolean | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  if (typeof val === 'boolean') return val;
  const low = val.trim().toLowerCase();
  return low === 'true' || low === '1' || low === 'yes';
}

function createStateStore(config: BridgeConfig): StateStore {
  if (config.stateBackend === 'sqlite') {
    return new SqliteStateStore(config.sqlitePath);
  }
  return new NeonStateStore({
    pooledUrl: config.neon.pooledUrl,
    directUrl: config.neon.directUrl,
  });
}

function createDestination(config: BridgeConfig): DestinationAdapter {
  if (config.destTransport === 'imap-append') {
    return new GmailImapDestinationAdapter({
      host: config.gmailImap.host,
      port: config.gmailImap.port,
      userEmail: config.gmailImap.userEmail,
      appPassword: config.gmailImap.appPassword,
      timeoutMs: config.imapTimeoutMs,
    });
  }
  return new GmailApiDestinationAdapter(
    {
      userEmail: config.gmailApi.userEmail,
      clientId: config.gmailApi.clientId,
      clientSecret: config.gmailApi.clientSecret,
      refreshToken: config.gmailApi.refreshToken,
    },
    { quotaUnitsPerMinute: config.quotaUnitsPerMinute }
  );
}

function formatDeadLetterTable(rows: SyncedMessageRecord[]): string {
  if (rows.length === 0) {
    return 'No DEAD_LETTER items found.';
  }
  const headers = ['Folder', 'UID', 'UIDVALIDITY', 'Byte Size', 'Error Code', 'Subject', 'Error Detail'];
  const body = rows.map((r) => [
    r.folder_name,
    String(r.imap_uid),
    String(r.uidvalidity),
    String(r.byte_size),
    r.error_code ?? '-',
    (r.subject ?? '-').slice(0, 40),
    (r.error_detail ?? '-').slice(0, 60),
  ]);
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...body.map((row) => (row[idx] ?? '').length))
  );
  const sep = widths.map((w) => '-'.repeat(w)).join(' | ');
  const formatRow = (cols: string[]) =>
    cols.map((c, idx) => c.padEnd(widths[idx] ?? c.length)).join(' | ');
  return [formatRow(headers), sep, ...body.map(formatRow)].join('\n');
}

function printUsage(): void {
  const usage = [
    'icloud-gmail-bridge (v1.1.0) — Read-only Apple iCloud IMAP to Gmail Sync Bridge',
    '',
    'Commands:',
    '  bridge setup                                   Interactive setup wizard (writes 0600 .env)',
    '  bridge ui [--port=3847]                        Launch localhost-only 3lectric 6lass Web Console',
    '  bridge auth-check',
    '  bridge sync --dry-run [--folders=...] [--exclude-folders=...] [--verify-remote-dedup]',
    '  bridge sync --mode=backfill [--folders=...] [--exclude-folders=...] [--max-messages=N]',
    '  bridge sync --mode=incremental [--folders=...] [--exclude-folders=...]',
    '  bridge sync-sent [--folders=...]               Sync Sent Messages (excludes INBOX/Junk/Trash/Drafts)',
    '  bridge incremental-safe [--exclude-folders=...] Safe post-forwarding incremental sync',
    '  bridge retry-failed [--max-attempts=5]',
    '  bridge inspect-dead-letter [--format=table|json]',
    '  bridge migrate',
    '',
    'Forwarding & Dedup Flags:',
    '  --forwarding-cutover-utc=2026-12-10T02:29:35Z  ISO-8601 UTC forwarding cutover timestamp',
    '  --skip-forwarded-inbox=true|false              Skip post-cutover INBOX via skipped_cutover',
    '  --dedup-apply-source-label=true|false          Add iCloud/* label on external dedup (default: false)',
    '',
    'Exit Codes: 0=Success, 1=Runtime Error, 2=AUTH_EXPIRED, 3=Partial Success (FAILED_RETRYABLE/DEAD_LETTER)',
  ].join('\n');
  process.stdout.write(`${usage}\n`);
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  const { command, flags } = parseCliArgs(argv);

  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return EXIT_CODES.SUCCESS;
  }

  loadDotEnvIfPresent();

  if (command === 'setup') {
    const envPath = typeof flags['env-path'] === 'string' ? flags['env-path'] : undefined;
    return runSetupWizard(envPath);
  }

  if (command === 'ui') {
    const requestedPort =
      typeof flags.port === 'string' ? Number(flags.port) : DEFAULT_OAUTH_PORT;
    if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
      throw new Error(`Invalid --port value: "${String(flags.port)}"`);
    }
    const envPath = typeof flags['env-path'] === 'string' ? flags['env-path'] : undefined;
    const ui = createUiServer({ port: requestedPort, envPath });
    const { url } = await ui.start();
    process.stdout.write(
      `3lectric 6lass Console listening on ${url} (localhost-only, Ctrl+C to stop)\n`
    );
    await new Promise<void>((resolveShutdown) => {
      const shutdown = () => {
        ui.stop().finally(() => resolveShutdown());
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    return EXIT_CODES.SUCCESS;
  }

  const destOverride =
    typeof flags['dest-transport'] === 'string'
      ? (flags['dest-transport'] as DestTransport)
      : undefined;
  const backendOverride =
    typeof flags['state-backend'] === 'string'
      ? (flags['state-backend'] as StateBackend)
      : undefined;

  const config = loadConfig(process.env, {
    destTransport: destOverride,
    stateBackend: backendOverride,
  });

  let store: StateStore | null = null;
  let dest: DestinationAdapter | null = null;

  try {
    if (command === 'migrate') {
      assertConfigForCommand(config, { state: true });
      store = createStateStore(config);
      await store.migrate();
      process.stdout.write(
        `${JSON.stringify({ status: 'MIGRATED', backend: store.backendName }, null, 2)}\n`
      );
      return EXIT_CODES.SUCCESS;
    }

    if (command === 'inspect-dead-letter') {
      assertConfigForCommand(config, { state: true });
      store = createStateStore(config);
      await store.migrate();
      const rows = await store.listDeadLetters(config.accountId);
      const format = typeof flags.format === 'string' ? flags.format : 'table';
      if (format === 'json') {
        process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatDeadLetterTable(rows)}\n`);
      }
      return EXIT_CODES.SUCCESS;
    }

    if (command === 'auth-check') {
      assertConfigForCommand(config, { icloud: true, destination: true, state: true });
      store = createStateStore(config);
      dest = createDestination(config);
      const source = new ICloudImapSourceAdapter(
        {
          host: config.icloud.host,
          port: config.icloud.port,
          username: config.icloud.username,
          appPassword: config.icloud.appPassword,
          timeoutMs: config.imapTimeoutMs,
        },
        { batchSize: config.imapFetchBatchSize }
      );
      const engine = new SyncEngine({ source, dest, store });
      const result = await engine.authCheck(config.accountId);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return EXIT_CODES.SUCCESS;
    }

    if (
      command === 'sync' ||
      command === 'retry-failed' ||
      command === 'sync-sent' ||
      command === 'incremental-safe'
    ) {
      const isDryRun = flags['dry-run'] === true;
      const verifyRemoteDedup = flags['verify-remote-dedup'] === true;
      assertConfigForCommand(config, {
        icloud: true,
        destination: !isDryRun || verifyRemoteDedup,
        state: true,
      });

      store = createStateStore(config);
      await store.migrate();
      dest = createDestination(config);
      const source = new ICloudImapSourceAdapter(
        {
          host: config.icloud.host,
          port: config.icloud.port,
          username: config.icloud.username,
          appPassword: config.icloud.appPassword,
          timeoutMs: config.imapTimeoutMs,
        },
        { batchSize: config.imapFetchBatchSize }
      );
      const engine = new SyncEngine({ source, dest, store });

      let mode: SyncMode;
      if (command === 'retry-failed') {
        mode = 'retry-failed';
      } else if (command === 'sync-sent') {
        mode = isDryRun ? 'dry-run' : 'sync-sent';
      } else if (command === 'incremental-safe') {
        mode = isDryRun ? 'dry-run' : 'incremental-safe';
      } else if (isDryRun) {
        mode = 'dry-run';
      } else if (
        flags.mode === 'backfill' ||
        flags.mode === 'incremental' ||
        flags.mode === 'sync-sent' ||
        flags.mode === 'incremental-safe'
      ) {
        mode = flags.mode;
      } else {
        throw new Error(
          'Specify --dry-run, --mode=backfill, --mode=incremental, --mode=sync-sent, or --mode=incremental-safe'
        );
      }

      const cliFolders =
        typeof flags.folders === 'string'
          ? flags.folders.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
      const excludeRaw =
        typeof flags['exclude-folders'] === 'string'
          ? flags['exclude-folders']
          : typeof flags.exclude === 'string'
            ? flags.exclude
            : undefined;
      const cliExclude = excludeRaw
        ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

      const folders =
        cliFolders ??
        (command === 'sync-sent' && isDryRun
          ? ['Sent Messages']
          : config.syncFolders.length > 0
            ? config.syncFolders
            : undefined);
      const excludeFolders =
        cliExclude ??
        (config.excludeFolders.length > 0 ? config.excludeFolders : undefined);

      const maxMessages =
        typeof flags['max-messages'] === 'string'
          ? Number(flags['max-messages'])
          : undefined;
      const maxAttempts =
        typeof flags['max-attempts'] === 'string'
          ? Number(flags['max-attempts'])
          : 5;
      const forwardingCutoverUtc =
        typeof flags['forwarding-cutover-utc'] === 'string'
          ? flags['forwarding-cutover-utc']
          : config.forwardingCutoverUtc;
      const skipForwardedInbox = parseBoolFlag(
        flags['skip-forwarded-inbox'],
        config.skipForwardedInbox
      );
      const dedupApplySourceLabel = parseBoolFlag(
        flags['dedup-apply-source-label'],
        config.dedupApplySourceLabel
      );

      const receipt = await engine.run({
        accountId: config.accountId,
        mode,
        folders,
        excludeFolders,
        maxMessages,
        verifyRemoteDedup,
        maxAttempts,
        quotaUnitsPerMinute: config.quotaUnitsPerMinute,
        fetchBatchSize: config.imapFetchBatchSize,
        forwardingCutoverUtc,
        skipForwardedInbox,
        dedupApplySourceLabel,
      });

      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
      return receipt.exit_code;
    }

    throw new Error(`Unknown command: "${command}". Run "bridge --help" for usage.`);
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      process.stderr.write(
        `${JSON.stringify({
          error: 'AUTH_EXPIRED',
          provider: err.provider,
          message: sanitizeErrorMessage(err),
          exit_code: EXIT_CODES.AUTH_EXPIRED,
        })}\n`
      );
      return EXIT_CODES.AUTH_EXPIRED;
    }
    const code = err instanceof BridgeError ? err.exitCode : EXIT_CODES.RUNTIME_ERROR;
    process.stderr.write(
      `${JSON.stringify({
        error: err instanceof BridgeError ? err.code : 'RUNTIME_ERROR',
        message: sanitizeErrorMessage(err),
        exit_code: code,
      })}\n`
    );
    return code;
  } finally {
    if (dest) await dest.close().catch(() => undefined);
    if (store) await store.close().catch(() => undefined);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('cli.ts') || process.argv[1].endsWith('cli.js'));

if (isDirectRun) {
  runCli(process.argv).then((code) => {
    process.exitCode = code;
  });
}
