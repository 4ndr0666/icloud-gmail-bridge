import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createUiServer } from '../src/ui/server.js';
import { writeEnvFile } from '../src/utils/env_file.js';

describe('Gate 5: Setup Security Hygiene & Localhost 3LG-UI-001 Server', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('writes .env with 0600 permissions and redacts secrets from /api/status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-g5-'));
    dirs.push(dir);
    const envPath = join(dir, '.env');

    writeEnvFile(
      {
        BRIDGE_ACCOUNT_ID: 'default',
        ICLOUD_IMAP_HOST: 'imap.mail.me.com',
        ICLOUD_IMAP_PORT: '993',
        ICLOUD_USERNAME: 'user@icloud.com',
        ICLOUD_APP_PASSWORD: 'super-secret-app-password',
        DEST_TRANSPORT: 'gmail-api',
        GMAIL_USER_EMAIL: 'user@gmail.com',
        GMAIL_CLIENT_ID: 'client-id',
        GMAIL_CLIENT_SECRET: 'super-secret-client-secret',
        GMAIL_REFRESH_TOKEN: 'super-secret-refresh-token',
        STATE_BACKEND: 'sqlite',
        SQLITE_PATH: join(dir, 'bridge-state.sqlite'),
        FORWARDING_CUTOVER_UTC: '2026-12-10T02:29:35Z',
        SKIP_FORWARDED_INBOX: 'false',
        DEDUP_APPLY_SOURCE_LABEL: 'false',
      },
      envPath
    );

    const mode = statSync(envPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const ui = createUiServer({ port: 0, envPath });
    const { url } = await ui.start();
    try {
      const statusRes = await fetch(`${url}/api/status`);
      expect(statusRes.status).toBe(200);
      const rawText = await statusRes.text();
      expect(rawText).not.toContain('super-secret-app-password');
      expect(rawText).not.toContain('super-secret-client-secret');
      expect(rawText).not.toContain('super-secret-refresh-token');

      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      expect(parsed.icloudConfigured).toBe(true);
      expect(parsed.gmailConfigured).toBe(true);
      expect(parsed.forwardingCutoverUtc).toBe('2026-12-10T02:29:35Z');

      // CSRF / cross-origin rejection
      const badOriginRes = await fetch(`${url}/api/status`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(badOriginRes.status).toBe(403);
    } finally {
      await ui.stop();
    }
  });

  it('enforces 3LG-UI-001 design tokens and no-glass-card invariants in public assets', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/ui/public/styles.css'), 'utf8').toLowerCase();
    expect(css).toContain('#0d1419');
    expect(css).toContain('#15ffff');
    expect(css).toContain('border-radius: 0');
    expect(css).not.toContain('backdrop-filter');
  });
});
