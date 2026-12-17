import { ImapFlow } from 'imapflow';
import { AuthExpiredError, ReadOnlyViolationError } from '../errors.js';
import type {
  FolderInfo,
  SourceAdapter,
  SourceMessage,
  SourceMessageMetadata,
} from '../types.js';
import { sanitizeErrorMessage } from '../utils/sanitize.js';

export const BLOCKED_IMAP_COMMANDS = new Set([
  'SELECT',
  'STORE',
  'EXPUNGE',
  'DELETE',
  'APPEND',
  'MOVE',
  'COPY',
]);

/**
 * Fail-closed guard verifying that only read-only IMAP operations execute on iCloud.
 */
export class ReadOnlyImapGuard {
  public readonly dispatchedCommands: string[] = [];

  public assertAllowed(command: string): void {
    const normalized = command.trim().toUpperCase();
    if (BLOCKED_IMAP_COMMANDS.has(normalized)) {
      throw new ReadOnlyViolationError(normalized);
    }
    this.dispatchedCommands.push(normalized);
  }
}

export interface ICloudImapConfig {
  host: string;
  port: number;
  username: string;
  appPassword: string;
  timeoutMs: number;
}

export interface ICloudImapOptions {
  batchSize?: number;
}

function isImapAuthError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  const responseCode = (err as { responseStatus?: string; authenticationFailed?: boolean }) ?? {};
  return (
    responseCode.authenticationFailed === true ||
    msg.includes('authenticationfailed') ||
    msg.includes('invalid credentials') ||
    msg.includes('login failed') ||
    msg.includes('app-specific password') ||
    msg.includes('auth') && msg.includes('failed')
  );
}

export class ICloudImapSourceAdapter implements SourceAdapter {
  public readonly guard = new ReadOnlyImapGuard();
  private readonly cfg: ICloudImapConfig;
  private readonly batchSize: number;
  private client: ImapFlow | null = null;

  constructor(cfg: ICloudImapConfig, options: ICloudImapOptions = {}) {
    this.cfg = cfg;
    this.batchSize = options.batchSize ?? 50;
  }

  public async connect(): Promise<void> {
    if (this.client) return;
    const client = new ImapFlow({
      host: this.cfg.host,
      port: this.cfg.port,
      secure: true,
      auth: {
        user: this.cfg.username,
        pass: this.cfg.appPassword,
      },
      socketTimeout: this.cfg.timeoutMs,
      logger: false,
    });
    try {
      await client.connect();
      this.client = client;
    } catch (err) {
      if (isImapAuthError(err)) {
        throw new AuthExpiredError(
          'icloud',
          `iCloud IMAP authentication failed: ${sanitizeErrorMessage(err)}`
        );
      }
      throw err;
    }
  }

  public async close(): Promise<void> {
    if (!this.client) return;
    const c = this.client;
    this.client = null;
    await c.logout().catch(() => {
      c.close();
    });
  }

  private requireClient(): ImapFlow {
    if (!this.client) {
      throw new Error('ICloudImapSourceAdapter is not connected');
    }
    return this.client;
  }

  public async getCapabilities(): Promise<string[]> {
    const client = this.requireClient();
    this.guard.assertAllowed('CAPABILITY');
    return Array.from(client.capabilities.keys());
  }

  public async listFolders(): Promise<FolderInfo[]> {
    const client = this.requireClient();
    this.guard.assertAllowed('LIST');
    const mailboxes = await client.list();
    const results: FolderInfo[] = [];

    for (const box of mailboxes) {
      if (box.flags?.has('\\Noselect')) continue;
      const examined = await this.examineFolder(box.path);
      results.push({
        ...examined,
        specialUse: box.specialUse,
      });
    }
    return results;
  }

  public async examineFolder(folderPath: string): Promise<FolderInfo> {
    const client = this.requireClient();
    this.guard.assertAllowed('EXAMINE');
    const lock = await client.getMailboxLock(folderPath, { readOnly: true });
    try {
      const mailbox = client.mailbox;
      const exists = mailbox && typeof mailbox === 'object' ? Number(mailbox.exists ?? 0) : 0;
      const uidvalidity =
        mailbox && typeof mailbox === 'object' ? Number(mailbox.uidValidity ?? 0) : 0;
      return {
        path: folderPath,
        exists,
        uidvalidity,
      };
    } finally {
      lock.release();
    }
  }

  public async listUidsSince(folderPath: string, lastUid: number): Promise<number[]> {
    const client = this.requireClient();
    this.guard.assertAllowed('EXAMINE');
    const lock = await client.getMailboxLock(folderPath, { readOnly: true });
    try {
      this.guard.assertAllowed('UID SEARCH');
      const range = `${Math.max(1, lastUid + 1)}:*`;
      const uids = await client.search({ uid: range }, { uid: true });
      if (!Array.isArray(uids)) return [];
      return uids.filter((u) => u > lastUid).sort((a, b) => a - b);
    } finally {
      lock.release();
    }
  }

  public async fetchMetadataBatch(
    folderPath: string,
    uids: number[]
  ): Promise<SourceMessageMetadata[]> {
    if (uids.length === 0) return [];
    const client = this.requireClient();
    this.guard.assertAllowed('EXAMINE');
    const lock = await client.getMailboxLock(folderPath, { readOnly: true });
    try {
      const mailbox = client.mailbox;
      const uidvalidity =
        mailbox && typeof mailbox === 'object' ? Number(mailbox.uidValidity ?? 0) : 0;
      const out: SourceMessageMetadata[] = [];

      for (let i = 0; i < uids.length; i += this.batchSize) {
        const chunk = uids.slice(i, i + this.batchSize);
        this.guard.assertAllowed('UID FETCH');
        for await (const msg of client.fetch(
          chunk.join(','),
          { uid: true, size: true, flags: true, internalDate: true },
          { uid: true }
        )) {
          out.push({
            folderName: folderPath,
            uidvalidity,
            uid: msg.uid,
            byteSize: Number(msg.size ?? 0),
            flags: Array.from(msg.flags ?? []),
            internalDate:
              msg.internalDate instanceof Date
                ? msg.internalDate
                : msg.internalDate
                  ? new Date(msg.internalDate)
                  : undefined,
          });
        }
      }
      return out.sort((a, b) => a.uid - b.uid);
    } finally {
      lock.release();
    }
  }

  public async fetchMessageRaw(folderPath: string, uid: number): Promise<SourceMessage> {
    const client = this.requireClient();
    this.guard.assertAllowed('EXAMINE');
    const lock = await client.getMailboxLock(folderPath, { readOnly: true });
    try {
      const mailbox = client.mailbox;
      const uidvalidity =
        mailbox && typeof mailbox === 'object' ? Number(mailbox.uidValidity ?? 0) : 0;
      this.guard.assertAllowed('UID FETCH');
      const msg = await client.fetchOne(
        String(uid),
        { uid: true, size: true, flags: true, internalDate: true, source: true },
        { uid: true }
      );
      if (!msg || !msg.source) {
        throw new Error(`Message UID ${uid} not found in folder "${folderPath}"`);
      }
      const rawMime = Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source);
      return {
        folderName: folderPath,
        uidvalidity,
        uid: msg.uid,
        byteSize: Number(msg.size ?? rawMime.byteLength),
        flags: Array.from(msg.flags ?? []),
        internalDate:
          msg.internalDate instanceof Date
            ? msg.internalDate
            : msg.internalDate
              ? new Date(msg.internalDate)
              : undefined,
        rawMime,
      };
    } finally {
      lock.release();
    }
  }
}
