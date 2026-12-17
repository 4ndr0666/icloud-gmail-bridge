import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GmailApiDestinationAdapter } from '../adapters/dest_gmail_api.js';
import { GmailImapDestinationAdapter } from '../adapters/dest_gmail_imap.js';
import { ICloudImapSourceAdapter } from '../adapters/source_imap.js';
import {
  buildGmailOAuthUrl,
  DEFAULT_OAUTH_PORT,
  exchangeGmailOAuthCode,
} from '../cli/setup.js';
import { assertConfigForCommand, loadConfig, type BridgeConfig } from '../config.js';
import { SyncEngine } from '../engine/sync.js';
import { AuthExpiredError, BridgeError } from '../errors.js';
import { NeonStateStore } from '../state/neon_store.js';
import { SqliteStateStore } from '../state/sqlite_store.js';
import type { StateStore } from '../state/store.js';
import type { DestinationAdapter, SyncMode } from '../types.js';
import { parseEnvContent, writeEnvFile, type EnvWriteValues } from '../utils/env_file.js';
import { sanitizeErrorMessage } from '../utils/sanitize.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export interface UiServerOptions {
  port?: number;
  envPath?: string;
  publicDir?: string;
}

interface PendingOAuthState {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

function isAllowedLocalHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const host = hostHeader.split(':')[0]?.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost';
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 256 * 1024) {
      throw new Error('Request body exceeds 256 KB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload, null, 2));
}

function resolvePublicDir(explicit?: string): string {
  if (explicit) return explicit;
  const here = dirname(fileURLToPath(import.meta.url));
  const adjacent = resolve(here, 'public');
  if (existsSync(adjacent)) return adjacent;
  return resolve(process.cwd(), 'src/ui/public');
}

function resolveTokensPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const adjacent = resolve(here, 'tokens.json');
  if (existsSync(adjacent)) return adjacent;
  return resolve(process.cwd(), 'src/ui/tokens.json');
}

function createStoreFromConfig(config: BridgeConfig): StateStore {
  if (config.stateBackend === 'sqlite') {
    return new SqliteStateStore(config.sqlitePath);
  }
  return new NeonStateStore({
    pooledUrl: config.neon.pooledUrl,
    directUrl: config.neon.directUrl,
  });
}

function createDestinationFromConfig(config: BridgeConfig): DestinationAdapter {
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

export function createUiServer(options: UiServerOptions = {}) {
  const requestedPort = options.port ?? DEFAULT_OAUTH_PORT;
  const envPath = options.envPath ?? resolve(process.cwd(), '.env');
  const publicDir = resolvePublicDir(options.publicDir);
  const tokensPath = resolveTokensPath();

  let boundPort = requestedPort;
  let activeJob: { kind: string; startedAt: string } | null = null;
  let pendingOAuth: PendingOAuthState | null = null;
  const sseClients = new Set<http.ServerResponse>();

  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      client.write(frame);
    }
  };

  const loadCurrentEnvAndConfig = (): BridgeConfig => {
    const merged: NodeJS.ProcessEnv = { ...process.env };
    if (existsSync(envPath)) {
      const parsed = parseEnvContent(readFileSync(envPath, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        merged[k] = v;
      }
    }
    return loadConfig(merged);
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLocalHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN', message: 'Localhost requests only' });
        return;
      }

      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);

      if (method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/tokens') {
        sendJson(res, 200, JSON.parse(readFileSync(tokensPath, 'utf8')));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/status') {
        const config = loadCurrentEnvAndConfig();
        const icloudConfigured = Boolean(config.icloud.username && config.icloud.appPassword);
        const gmailConfigured =
          config.destTransport === 'gmail-api'
            ? Boolean(
                config.gmailApi.clientId &&
                  config.gmailApi.clientSecret &&
                  config.gmailApi.refreshToken
              )
            : Boolean(config.gmailImap.userEmail && config.gmailImap.appPassword);
        const stateConfigured =
          config.stateBackend === 'sqlite' || Boolean(config.neon.pooledUrl);

        sendJson(res, 200, {
          envFilePresent: existsSync(envPath),
          accountId: config.accountId,
          icloudUsername: config.icloud.username,
          icloudHost: config.icloud.host,
          icloudConfigured,
          destTransport: config.destTransport,
          gmailUserEmail: config.gmailApi.userEmail,
          gmailConfigured,
          stateBackend: config.stateBackend,
          sqlitePath: config.sqlitePath,
          stateConfigured,
          forwardingCutoverUtc: config.forwardingCutoverUtc,
          skipForwardedInbox: config.skipForwardedInbox,
          dedupApplySourceLabel: config.dedupApplySourceLabel,
          quotaUnitsPerMinute: config.quotaUnitsPerMinute,
          activeJob,
          oauthRedirectUri: `http://127.0.0.1:${boundPort}/callback`,
        });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/setup/save') {
        const body = await readJsonBody(req);
        const current = loadCurrentEnvAndConfig();
        const destTransport =
          body.DEST_TRANSPORT === 'imap-append' ? 'imap-append' : 'gmail-api';
        const stateBackend = body.STATE_BACKEND === 'neon' ? 'neon' : 'sqlite';

        const values: EnvWriteValues = {
          BRIDGE_ACCOUNT_ID: String(body.BRIDGE_ACCOUNT_ID || current.accountId).trim(),
          ICLOUD_IMAP_HOST: String(body.ICLOUD_IMAP_HOST || current.icloud.host).trim(),
          ICLOUD_IMAP_PORT: String(body.ICLOUD_IMAP_PORT || current.icloud.port).trim(),
          ICLOUD_USERNAME: String(body.ICLOUD_USERNAME || current.icloud.username).trim(),
          ICLOUD_APP_PASSWORD: String(
            body.ICLOUD_APP_PASSWORD || current.icloud.appPassword
          ).trim(),
          DEST_TRANSPORT: destTransport,
          GMAIL_USER_EMAIL: String(body.GMAIL_USER_EMAIL || current.gmailApi.userEmail).trim(),
          GMAIL_CLIENT_ID: String(body.GMAIL_CLIENT_ID || current.gmailApi.clientId).trim(),
          GMAIL_CLIENT_SECRET: String(
            body.GMAIL_CLIENT_SECRET || current.gmailApi.clientSecret
          ).trim(),
          GMAIL_REFRESH_TOKEN: String(
            body.GMAIL_REFRESH_TOKEN || current.gmailApi.refreshToken
          ).trim(),
          GMAIL_APP_PASSWORD: String(
            body.GMAIL_APP_PASSWORD || current.gmailImap.appPassword
          ).trim(),
          STATE_BACKEND: stateBackend,
          DATABASE_URL: String(body.DATABASE_URL || current.neon.pooledUrl).trim(),
          DATABASE_DIRECT_URL: String(
            body.DATABASE_DIRECT_URL || body.DATABASE_URL || current.neon.directUrl
          ).trim(),
          SQLITE_PATH: String(body.SQLITE_PATH || current.sqlitePath).trim(),
          FORWARDING_CUTOVER_UTC: String(
            body.FORWARDING_CUTOVER_UTC ?? current.forwardingCutoverUtc ?? ''
          ).trim(),
          SKIP_FORWARDED_INBOX: String(
            body.SKIP_FORWARDED_INBOX ?? current.skipForwardedInbox
          ),
          DEDUP_APPLY_SOURCE_LABEL: String(
            body.DEDUP_APPLY_SOURCE_LABEL ?? current.dedupApplySourceLabel
          ),
          GMAIL_QUOTA_UNITS_PER_MIN: String(
            body.GMAIL_QUOTA_UNITS_PER_MIN || current.quotaUnitsPerMinute
          ).trim(),
        };

        writeEnvFile(values, envPath);
        broadcast('log', {
          ts: new Date().toISOString(),
          level: 'INFO',
          message: 'Saved local .env configuration (chmod 0600). Secrets redacted from telemetry.',
        });
        sendJson(res, 200, { saved: true });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/oauth/start') {
        const body = await readJsonBody(req);
        const current = loadCurrentEnvAndConfig();
        const clientId = String(body.clientId || current.gmailApi.clientId).trim();
        const clientSecret = String(body.clientSecret || current.gmailApi.clientSecret).trim();
        if (!clientId || !clientSecret) {
          sendJson(res, 400, { error: 'MISSING_OAUTH_CLIENT', message: 'Provide Client ID and Client Secret first.' });
          return;
        }
        const redirectUri = `http://127.0.0.1:${boundPort}/callback`;
        pendingOAuth = { clientId, clientSecret, redirectUri };
        const authUrl = buildGmailOAuthUrl(clientId, clientSecret, redirectUri);
        sendJson(res, 200, { authUrl, redirectUri });
        return;
      }

      if (method === 'GET' && url.pathname === '/callback') {
        const errParam = url.searchParams.get('error');
        const code = url.searchParams.get('code');
        if (errParam || !code || !pendingOAuth) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`OAuth callback error: ${errParam ?? 'missing state or code'}`);
          return;
        }
        const { clientId, clientSecret, redirectUri } = pendingOAuth;
        pendingOAuth = null;
        const refreshToken = await exchangeGmailOAuthCode(clientId, clientSecret, code, redirectUri);
        broadcast('oauth-token', { captured: true });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><body style="background:#0D1419;color:#C7D1D5;font-family:monospace;padding:32px;"><h2>GMAIL OAUTH AUTHORIZED</h2><p>Refresh token captured. Return to the 3lectric 6lass Console.</p><script>if(window.opener){window.opener.postMessage({type:'3lg-oauth-token',refreshToken:${JSON.stringify(refreshToken)}},window.location.origin);}</script></body></html>`
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/runs') {
        const config = loadCurrentEnvAndConfig();
        const store = createStoreFromConfig(config);
        try {
          await store.migrate();
          const runs = await store.listRecentRuns(config.accountId, 20);
          sendJson(res, 200, { runs });
        } finally {
          await store.close();
        }
        return;
      }

      if (method === 'GET' && url.pathname === '/api/dead-letters') {
        const config = loadCurrentEnvAndConfig();
        const store = createStoreFromConfig(config);
        try {
          await store.migrate();
          const deadLetters = await store.listDeadLetters(config.accountId);
          sendJson(res, 200, { deadLetters });
        } finally {
          await store.close();
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/api/auth-check') {
        if (activeJob) {
          sendJson(res, 409, { error: 'JOB_IN_PROGRESS', activeJob });
          return;
        }
        const config = loadCurrentEnvAndConfig();
        assertConfigForCommand(config, { icloud: true, destination: true, state: true });
        activeJob = { kind: 'auth-check', startedAt: new Date().toISOString() };
        broadcast('job-start', activeJob);
        const store = createStoreFromConfig(config);
        const dest = createDestinationFromConfig(config);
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
        try {
          const engine = new SyncEngine({ source, dest, store });
          const result = await engine.authCheck(config.accountId);
          broadcast('auth-check', result);
          sendJson(res, 200, result);
        } finally {
          activeJob = null;
          broadcast('job-end', { finishedAt: new Date().toISOString() });
          await dest.close().catch(() => undefined);
          await store.close().catch(() => undefined);
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/api/sync') {
        if (activeJob) {
          sendJson(res, 409, { error: 'JOB_IN_PROGRESS', activeJob });
          return;
        }
        const body = await readJsonBody(req);
        const modeRaw = String(body.mode || 'dry-run');
        const allowedModes: SyncMode[] = [
          'dry-run',
          'backfill',
          'incremental',
          'retry-failed',
          'sync-sent',
          'incremental-safe',
        ];
        const mode: SyncMode = allowedModes.includes(modeRaw as SyncMode)
          ? (modeRaw as SyncMode)
          : 'dry-run';

        const config = loadCurrentEnvAndConfig();
        const verifyRemoteDedup = Boolean(body.verifyRemoteDedup);
        assertConfigForCommand(config, {
          icloud: true,
          destination: mode !== 'dry-run' || verifyRemoteDedup,
          state: true,
        });

        activeJob = { kind: `sync:${mode}`, startedAt: new Date().toISOString() };
        broadcast('job-start', activeJob);
        const store = createStoreFromConfig(config);
        const dest = createDestinationFromConfig(config);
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
        try {
          await store.migrate();
          const engine = new SyncEngine({ source, dest, store });
          const folders = Array.isArray(body.folders)
            ? body.folders.map(String).filter(Boolean)
            : undefined;
          const excludeFolders = Array.isArray(body.excludeFolders)
            ? body.excludeFolders.map(String).filter(Boolean)
            : undefined;
          const maxMessages =
            typeof body.maxMessages === 'number' && body.maxMessages > 0
              ? body.maxMessages
              : undefined;
          const maxAttempts =
            typeof body.maxAttempts === 'number' && body.maxAttempts > 0
              ? body.maxAttempts
              : 5;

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
            forwardingCutoverUtc: config.forwardingCutoverUtc,
            skipForwardedInbox: config.skipForwardedInbox,
            dedupApplySourceLabel: config.dedupApplySourceLabel,
            onLog: (level, message) =>
              broadcast('log', { ts: new Date().toISOString(), level, message }),
          });
          broadcast('receipt', receipt);
          sendJson(res, 200, receipt);
        } finally {
          activeJob = null;
          broadcast('job-end', { finishedAt: new Date().toISOString() });
          await dest.close().catch(() => undefined);
          await store.close().catch(() => undefined);
        }
        return;
      }

      if (method === 'GET') {
        const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        if (relPath.includes('..')) {
          sendJson(res, 400, { error: 'BAD_PATH' });
          return;
        }
        const filePath = resolve(publicDir, relPath);
        if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
          sendJson(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        const ext = extname(filePath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(readFileSync(filePath));
        return;
      }

      sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    } catch (err) {
      const status =
        err instanceof AuthExpiredError
          ? 401
          : err instanceof BridgeError
            ? 400
            : 500;
      const code = err instanceof BridgeError ? err.code : 'RUNTIME_ERROR';
      const message = sanitizeErrorMessage(err);
      broadcast('log', { ts: new Date().toISOString(), level: 'ERROR', message: `[${code}] ${message}` });
      sendJson(res, status, { error: code, message });
    }
  });

  return {
    server,
    start: () =>
      new Promise<{ url: string; port: number }>((resolveStart, rejectStart) => {
        server.once('error', rejectStart);
        server.listen(requestedPort, '127.0.0.1', () => {
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
          resolveStart({ url: `http://127.0.0.1:${boundPort}`, port: boundPort });
        });
      }),
    stop: () =>
      new Promise<void>((resolveStop) => {
        for (const client of sseClients) client.end();
        sseClients.clear();
        server.close(() => resolveStop());
      }),
  };
}
