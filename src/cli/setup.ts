import http from 'node:http';
import { resolve } from 'node:path';
import readline from 'node:readline/promises';
import { google } from 'googleapis';
import { EXIT_CODES } from '../types.js';
import { writeEnvFile, type EnvWriteValues } from '../utils/env_file.js';

export const DEFAULT_OAUTH_PORT = 3847;
export const DEFAULT_OAUTH_REDIRECT_URI = `http://127.0.0.1:${DEFAULT_OAUTH_PORT}/callback`;

export function buildGmailOAuthUrl(
  clientId: string,
  clientSecret: string,
  redirectUri: string = DEFAULT_OAUTH_REDIRECT_URI
): string {
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/gmail.modify'],
  });
}

export async function exchangeGmailOAuthCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string = DEFAULT_OAUTH_REDIRECT_URI
): Promise<string> {
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  const { tokens } = await oauth2.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      'Google did not return a refresh_token. Ensure prompt=consent and revoke prior test access if needed.'
    );
  }
  return tokens.refresh_token;
}

export async function captureGmailRefreshTokenLoopback(
  clientId: string,
  clientSecret: string,
  port: number = DEFAULT_OAUTH_PORT
): Promise<string> {
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authUrl = buildGmailOAuthUrl(clientId, clientSecret, redirectUri);

  process.stdout.write(
    `\nOpen this URL in your browser and authorize your Gmail account:\n\n  ${authUrl}\n\nWaiting for callback on ${redirectUri} ...\n`
  );

  return new Promise<string>((resolveToken, rejectToken) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }
        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end(`Authorization failed: ${errParam}`);
          server.close();
          rejectToken(new Error(`Google OAuth error: ${errParam}`));
          return;
        }
        const code = reqUrl.searchParams.get('code');
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Missing authorization code');
          return;
        }
        const refreshToken = await exchangeGmailOAuthCode(
          clientId,
          clientSecret,
          code,
          redirectUri
        );
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><body style="background:#0D1419;color:#C7D1D5;font-family:monospace;padding:32px;"><h2>GMAIL OAUTH AUTHORIZED</h2><p>Refresh token captured. You can close this tab and return to your terminal.</p></body></html>'
        );
        server.close();
        resolveToken(refreshToken);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Token exchange failed. Check terminal output.');
        server.close();
        rejectToken(err);
      }
    });

    server.on('error', rejectToken);
    server.listen(port, '127.0.0.1');
  });
}

export async function runSetupWizard(
  envPath: string = resolve(process.cwd(), '.env')
): Promise<number> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = async (promptText: string, defaultVal = ''): Promise<string> => {
    const suffix = defaultVal ? ` [${defaultVal}]` : '';
    const answer = (await rl.question(`${promptText}${suffix}: `)).trim();
    return answer || defaultVal;
  };

  try {
    process.stdout.write('\n=== icloud-gmail-bridge Guided Setup (v1.1.0) ===\n\n');
    const accountId = await ask('Apple iCloud email address (e.g. you@icloud.com)');
    const defaultPrefix = accountId.includes('@') ? accountId.split('@')[0] ?? accountId : accountId;
    const icloudUser = await ask('iCloud IMAP username (prefix or full email)', defaultPrefix);
    const icloudPass = await ask('Apple App-Specific Password (xxxx-xxxx-xxxx-xxxx)');

    const modeChoice = await ask(
      'Gmail transport: [1] Quick Setup (Google App Password) or [2] Full Setup (Gmail API OAuth2)',
      '2'
    );
    const destTransport = modeChoice === '1' ? 'imap-append' : 'gmail-api';
    const gmailEmail = await ask('Destination Gmail address (e.g. you@gmail.com)');

    const values: EnvWriteValues = {
      BRIDGE_ACCOUNT_ID: accountId,
      ICLOUD_USERNAME: icloudUser,
      ICLOUD_APP_PASSWORD: icloudPass,
      DEST_TRANSPORT: destTransport,
      GMAIL_USER_EMAIL: gmailEmail,
      STATE_BACKEND: 'sqlite',
      SQLITE_PATH: './bridge-state.sqlite',
      EXCLUDE_FOLDERS: 'Junk,Deleted Messages',
      SKIP_FORWARDED_INBOX: 'false',
      DEDUP_APPLY_SOURCE_LABEL: 'false',
    };

    if (destTransport === 'gmail-api') {
      const clientId = await ask('Google OAuth Client ID');
      const clientSecret = await ask('Google OAuth Client Secret');
      const existingRefresh = await ask(
        'Existing Gmail Refresh Token (leave blank to authorize via browser loopback)'
      );
      values.GMAIL_CLIENT_ID = clientId;
      values.GMAIL_CLIENT_SECRET = clientSecret;
      values.GMAIL_REFRESH_TOKEN =
        existingRefresh || (await captureGmailRefreshTokenLoopback(clientId, clientSecret));
    } else {
      values.GMAIL_APP_PASSWORD = await ask('Google App Password (16 characters)');
    }

    const cutover = await ask(
      'Apple Forwarding Cutover UTC (ISO-8601, optional — e.g. 2026-12-10T02:29:35Z)',
      ''
    );
    if (cutover) {
      values.FORWARDING_CUTOVER_UTC = cutover;
    }

    writeEnvFile(values, envPath);
    process.stdout.write(
      `\nSaved ${envPath} (chmod 0600).\nNext steps:\n  npm run bridge -- auth-check\n  npm run bridge -- sync --dry-run --verify-remote-dedup\n`
    );
    return EXIT_CODES.SUCCESS;
  } finally {
    rl.close();
  }
}
