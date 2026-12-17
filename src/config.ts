import { z } from 'zod';
import { BridgeError } from './errors.js';
import type { DestTransport, StateBackend } from './types.js';

export interface BridgeConfig {
  accountId: string;
  icloud: {
    host: string;
    port: number;
    username: string;
    appPassword: string;
  };
  destTransport: DestTransport;
  gmailApi: {
    userEmail: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  };
  gmailImap: {
    host: string;
    port: number;
    userEmail: string;
    appPassword: string;
  };
  stateBackend: StateBackend;
  neon: {
    pooledUrl: string;
    directUrl: string;
  };
  sqlitePath: string;
  syncFolders: string[];
  excludeFolders: string[];
  forwardingCutoverUtc: string | null;
  skipForwardedInbox: boolean;
  dedupApplySourceLabel: boolean;
  quotaUnitsPerMinute: number;
  imapFetchBatchSize: number;
  imapTimeoutMs: number;
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const envSchema = z.object({
  BRIDGE_ACCOUNT_ID: z.string().default('you@icloud.com'),
  ICLOUD_IMAP_HOST: z.string().default('imap.mail.me.com'),
  ICLOUD_IMAP_PORT: z.coerce.number().int().positive().default(993),
  ICLOUD_USERNAME: z.string().default(''),
  ICLOUD_APP_PASSWORD: z.string().default(''),
  DEST_TRANSPORT: z.enum(['gmail-api', 'imap-append']).default('gmail-api'),
  GMAIL_USER_EMAIL: z.string().default('you@gmail.com'),
  GMAIL_CLIENT_ID: z.string().default(''),
  GMAIL_CLIENT_SECRET: z.string().default(''),
  GMAIL_REFRESH_TOKEN: z.string().default(''),
  GMAIL_IMAP_HOST: z.string().default('imap.gmail.com'),
  GMAIL_IMAP_PORT: z.coerce.number().int().positive().default(993),
  GMAIL_APP_PASSWORD: z.string().default(''),
  STATE_BACKEND: z.enum(['neon', 'sqlite']).default('sqlite'),
  DATABASE_URL: z.string().default(''),
  DATABASE_DIRECT_URL: z.string().default(''),
  SQLITE_PATH: z.string().default('./bridge-state.sqlite'),
  SYNC_FOLDERS: z.string().optional(),
  EXCLUDE_FOLDERS: z.string().optional(),
  FORWARDING_CUTOVER_UTC: z.string().optional(),
  SKIP_FORWARDED_INBOX: z.string().optional(),
  DEDUP_APPLY_SOURCE_LABEL: z.string().optional(),
  GMAIL_QUOTA_UNITS_PER_MIN: z.coerce.number().int().positive().max(4000).default(4000),
  IMAP_FETCH_BATCH_SIZE: z.coerce.number().int().positive().max(250).default(50),
  IMAP_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
});

export interface ConfigOverrides {
  destTransport?: DestTransport;
  stateBackend?: StateBackend;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ConfigOverrides = {}
): BridgeConfig {
  const parsed = envSchema.parse(env);
  const cutoverRaw = parsed.FORWARDING_CUTOVER_UTC?.trim() || null;
  if (cutoverRaw && Number.isNaN(Date.parse(cutoverRaw))) {
    throw new BridgeError(
      'INVALID_CONFIG',
      `FORWARDING_CUTOVER_UTC must be a valid ISO-8601 timestamp (received "${cutoverRaw}")`
    );
  }

  return {
    accountId: parsed.BRIDGE_ACCOUNT_ID,
    icloud: {
      host: parsed.ICLOUD_IMAP_HOST,
      port: parsed.ICLOUD_IMAP_PORT,
      username: parsed.ICLOUD_USERNAME,
      appPassword: parsed.ICLOUD_APP_PASSWORD,
    },
    destTransport: overrides.destTransport ?? parsed.DEST_TRANSPORT,
    gmailApi: {
      userEmail: parsed.GMAIL_USER_EMAIL,
      clientId: parsed.GMAIL_CLIENT_ID,
      clientSecret: parsed.GMAIL_CLIENT_SECRET,
      refreshToken: parsed.GMAIL_REFRESH_TOKEN,
    },
    gmailImap: {
      host: parsed.GMAIL_IMAP_HOST,
      port: parsed.GMAIL_IMAP_PORT,
      userEmail: parsed.GMAIL_USER_EMAIL,
      appPassword: parsed.GMAIL_APP_PASSWORD,
    },
    stateBackend: overrides.stateBackend ?? parsed.STATE_BACKEND,
    neon: {
      pooledUrl: parsed.DATABASE_URL,
      directUrl: parsed.DATABASE_DIRECT_URL || parsed.DATABASE_URL,
    },
    sqlitePath: parsed.SQLITE_PATH,
    syncFolders: parseCsv(parsed.SYNC_FOLDERS),
    excludeFolders: parseCsv(parsed.EXCLUDE_FOLDERS),
    forwardingCutoverUtc: cutoverRaw,
    skipForwardedInbox: parseBool(parsed.SKIP_FORWARDED_INBOX, false),
    dedupApplySourceLabel: parseBool(parsed.DEDUP_APPLY_SOURCE_LABEL, false),
    quotaUnitsPerMinute: parsed.GMAIL_QUOTA_UNITS_PER_MIN,
    imapFetchBatchSize: parsed.IMAP_FETCH_BATCH_SIZE,
    imapTimeoutMs: parsed.IMAP_TIMEOUT_MS,
  };
}

export function assertConfigForCommand(
  config: BridgeConfig,
  requirements: { icloud?: boolean; destination?: boolean; state?: boolean }
): void {
  const missing: string[] = [];
  if (requirements.icloud) {
    if (!config.icloud.username) missing.push('ICLOUD_USERNAME');
    if (!config.icloud.appPassword) missing.push('ICLOUD_APP_PASSWORD');
  }
  if (requirements.destination) {
    if (config.destTransport === 'gmail-api') {
      if (!config.gmailApi.clientId) missing.push('GMAIL_CLIENT_ID');
      if (!config.gmailApi.clientSecret) missing.push('GMAIL_CLIENT_SECRET');
      if (!config.gmailApi.refreshToken) missing.push('GMAIL_REFRESH_TOKEN');
    } else {
      if (!config.gmailImap.userEmail) missing.push('GMAIL_USER_EMAIL');
      if (!config.gmailImap.appPassword) missing.push('GMAIL_APP_PASSWORD');
    }
  }
  if (requirements.state && config.stateBackend === 'neon') {
    if (!config.neon.pooledUrl) missing.push('DATABASE_URL');
  }

  if (missing.length > 0) {
    throw new BridgeError(
      'MISSING_CONFIG',
      `Missing required environment variables: ${missing.join(', ')}`
    );
  }
}
