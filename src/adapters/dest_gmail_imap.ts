import { ImapFlow } from 'imapflow';
import { AuthExpiredError, PayloadTooLargeError } from '../errors.js';
import {
  MAX_GMAIL_PAYLOAD_BYTES,
  type CanonicalFallbackInput,
  type DestinationAdapter,
  type DestinationImportInput,
  type DestinationImportResult,
  type RemoteMatch,
} from '../types.js';
import { sanitizeErrorMessage } from '../utils/sanitize.js';

export interface GmailImapConfig {
  host: string;
  port: number;
  userEmail: string;
  appPassword: string;
  timeoutMs: number;
}

export class GmailImapDestinationAdapter implements DestinationAdapter {
  public readonly transport = 'imap-append' as const;
  public readonly userEmail: string;
  private readonly cfg: GmailImapConfig;
  private client: ImapFlow | null = null;
  private readonly ensuredFolders = new Set<string>();

  constructor(cfg: GmailImapConfig) {
    this.cfg = cfg;
    this.userEmail = cfg.userEmail;
  }

  private async ensureConnected(): Promise<ImapFlow> {
    if (this.client) return this.client;
    const client = new ImapFlow({
      host: this.cfg.host,
      port: this.cfg.port,
      secure: true,
      auth: {
        user: this.cfg.userEmail,
        pass: this.cfg.appPassword,
      },
      socketTimeout: this.cfg.timeoutMs,
      logger: false,
    });
    try {
      await client.connect();
      this.client = client;
      return client;
    } catch (err) {
      throw new AuthExpiredError(
        'gmail',
        `Gmail IMAP authentication failed: ${sanitizeErrorMessage(err)}`
      );
    }
  }

  public async verifyAuth(): Promise<void> {
    await this.ensureConnected();
  }

  public async ensureLabel(labelName: string): Promise<{ labelId: string; quotaUnits: number }> {
    const client = await this.ensureConnected();
    if (!this.ensuredFolders.has(labelName)) {
      await client.mailboxCreate(labelName).catch(() => undefined);
      this.ensuredFolders.add(labelName);
    }
    return { labelId: labelName, quotaUnits: 0 };
  }

  public async findByRfc822MessageId(
    normalizedMessageId: string
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }> {
    const client = await this.ensureConnected();
    const lock = await client.getMailboxLock('[Gmail]/All Mail', { readOnly: true });
    try {
      const hits = await client.search(
        { header: { 'message-id': `<${normalizedMessageId}>` } },
        { uid: true }
      );
      if (Array.isArray(hits) && hits.length > 0) {
        return {
          match: { gmailMessageId: `imap-uid:${hits[0]}`, gmailThreadId: null },
          quotaUnits: 0,
        };
      }
      return { match: null, quotaUnits: 0 };
    } finally {
      lock.release();
    }
  }

  public async findByCanonicalTuple(
    _input: CanonicalFallbackInput
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }> {
    return { match: null, quotaUnits: 0 };
  }

  public async importMessage(input: DestinationImportInput): Promise<DestinationImportResult> {
    if (input.rawMime.byteLength > MAX_GMAIL_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError(input.rawMime.byteLength, MAX_GMAIL_PAYLOAD_BYTES);
    }
    const client = await this.ensureConnected();
    await this.ensureLabel(input.labelName);
    const flags: string[] = [];
    if (!input.isUnread) flags.push('\\Seen');
    if (input.isFlagged) flags.push('\\Flagged');

    const appended = await client.append(input.labelName, input.rawMime, flags, input.internalDate);
    const uid =
      appended && typeof appended === 'object' && 'uid' in appended
        ? String(appended.uid ?? Date.now())
        : String(Date.now());
    return {
      gmailMessageId: `imap-append:${input.labelName}:${uid}`,
      gmailThreadId: null,
      quotaUnits: 0,
    };
  }

  public async addLabelToMessage(
    _gmailMessageId: string,
    _labelName: string
  ): Promise<{ quotaUnits: number }> {
    return { quotaUnits: 0 };
  }

  public async close(): Promise<void> {
    if (!this.client) return;
    const c = this.client;
    this.client = null;
    await c.logout().catch(() => {
      c.close();
    });
  }
}
