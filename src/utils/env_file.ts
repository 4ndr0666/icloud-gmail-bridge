import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!key) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

export function loadDotEnvIfPresent(
  envPath: string = resolve(process.cwd(), '.env'),
  targetEnv: NodeJS.ProcessEnv = process.env
): boolean {
  if (!existsSync(envPath)) {
    return false;
  }
  const parsed = parseEnvContent(readFileSync(envPath, 'utf8'));
  for (const [k, v] of Object.entries(parsed)) {
    if (targetEnv[k] === undefined || targetEnv[k] === '') {
      targetEnv[k] = v;
    }
  }
  return true;
}

function formatEnvValue(val: string): string {
  if (/[\s#"']/.test(val)) {
    const escaped = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return val;
}

export interface EnvWriteValues {
  BRIDGE_ACCOUNT_ID: string;
  ICLOUD_IMAP_HOST?: string;
  ICLOUD_IMAP_PORT?: string;
  ICLOUD_USERNAME: string;
  ICLOUD_APP_PASSWORD: string;
  DEST_TRANSPORT: 'gmail-api' | 'imap-append';
  GMAIL_USER_EMAIL: string;
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  GMAIL_IMAP_HOST?: string;
  GMAIL_IMAP_PORT?: string;
  GMAIL_APP_PASSWORD?: string;
  STATE_BACKEND: 'neon' | 'sqlite';
  DATABASE_URL?: string;
  DATABASE_DIRECT_URL?: string;
  SQLITE_PATH?: string;
  SYNC_FOLDERS?: string;
  EXCLUDE_FOLDERS?: string;
  FORWARDING_CUTOVER_UTC?: string;
  SKIP_FORWARDED_INBOX?: string;
  DEDUP_APPLY_SOURCE_LABEL?: string;
  GMAIL_QUOTA_UNITS_PER_MIN?: string;
  IMAP_FETCH_BATCH_SIZE?: string;
  IMAP_TIMEOUT_MS?: string;
}

export function writeEnvFile(
  values: EnvWriteValues,
  envPath: string = resolve(process.cwd(), '.env')
): string {
  const lines: string[] = [
    '# icloud-gmail-bridge local environment (chmod 0600 — never commit)',
    `BRIDGE_ACCOUNT_ID=${formatEnvValue(values.BRIDGE_ACCOUNT_ID)}`,
    '',
    '# Apple iCloud Mail IMAP (Read-Only EXAMINE)',
    `ICLOUD_IMAP_HOST=${formatEnvValue(values.ICLOUD_IMAP_HOST || 'imap.mail.me.com')}`,
    `ICLOUD_IMAP_PORT=${formatEnvValue(values.ICLOUD_IMAP_PORT || '993')}`,
    `ICLOUD_USERNAME=${formatEnvValue(values.ICLOUD_USERNAME)}`,
    `ICLOUD_APP_PASSWORD=${formatEnvValue(values.ICLOUD_APP_PASSWORD)}`,
    '',
    '# Gmail Destination Transport',
    `DEST_TRANSPORT=${values.DEST_TRANSPORT}`,
    `GMAIL_USER_EMAIL=${formatEnvValue(values.GMAIL_USER_EMAIL)}`,
  ];

  if (values.DEST_TRANSPORT === 'gmail-api') {
    lines.push(
      `GMAIL_CLIENT_ID=${formatEnvValue(values.GMAIL_CLIENT_ID || '')}`,
      `GMAIL_CLIENT_SECRET=${formatEnvValue(values.GMAIL_CLIENT_SECRET || '')}`,
      `GMAIL_REFRESH_TOKEN=${formatEnvValue(values.GMAIL_REFRESH_TOKEN || '')}`
    );
  } else {
    lines.push(
      `GMAIL_IMAP_HOST=${formatEnvValue(values.GMAIL_IMAP_HOST || 'imap.gmail.com')}`,
      `GMAIL_IMAP_PORT=${formatEnvValue(values.GMAIL_IMAP_PORT || '993')}`,
      `GMAIL_APP_PASSWORD=${formatEnvValue(values.GMAIL_APP_PASSWORD || '')}`
    );
  }

  lines.push('', '# State Store Backend', `STATE_BACKEND=${values.STATE_BACKEND}`);
  if (values.STATE_BACKEND === 'neon') {
    lines.push(
      `DATABASE_URL=${formatEnvValue(values.DATABASE_URL || '')}`,
      `DATABASE_DIRECT_URL=${formatEnvValue(values.DATABASE_DIRECT_URL || values.DATABASE_URL || '')}`
    );
  } else {
    lines.push(`SQLITE_PATH=${formatEnvValue(values.SQLITE_PATH || './bridge-state.sqlite')}`);
  }

  lines.push('', '# Post-Forwarding Deduplication & Scope Controls');
  if (values.SYNC_FOLDERS) {
    lines.push(`SYNC_FOLDERS=${formatEnvValue(values.SYNC_FOLDERS)}`);
  }
  if (values.EXCLUDE_FOLDERS) {
    lines.push(`EXCLUDE_FOLDERS=${formatEnvValue(values.EXCLUDE_FOLDERS)}`);
  }
  if (values.FORWARDING_CUTOVER_UTC) {
    lines.push(`FORWARDING_CUTOVER_UTC=${formatEnvValue(values.FORWARDING_CUTOVER_UTC)}`);
  }
  lines.push(
    `SKIP_FORWARDED_INBOX=${formatEnvValue(values.SKIP_FORWARDED_INBOX || 'false')}`,
    `DEDUP_APPLY_SOURCE_LABEL=${formatEnvValue(values.DEDUP_APPLY_SOURCE_LABEL || 'false')}`,
    '',
    '# Quota & Performance Tuning',
    `GMAIL_QUOTA_UNITS_PER_MIN=${formatEnvValue(values.GMAIL_QUOTA_UNITS_PER_MIN || '4000')}`,
    `IMAP_FETCH_BATCH_SIZE=${formatEnvValue(values.IMAP_FETCH_BATCH_SIZE || '50')}`,
    `IMAP_TIMEOUT_MS=${formatEnvValue(values.IMAP_TIMEOUT_MS || '30000')}`,
    ''
  );

  writeFileSync(envPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(envPath, 0o600);
  } catch {
    // Non-POSIX filesystems may ignore chmod.
  }
  return envPath;
}
