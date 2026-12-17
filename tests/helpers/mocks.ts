import type {
  CanonicalFallbackInput,
  DestinationAdapter,
  DestinationImportInput,
  DestinationImportResult,
  FolderInfo,
  RemoteMatch,
  SourceAdapter,
  SourceMessage,
  SourceMessageMetadata,
} from '../../src/types.js';
import { extractMimeMetadata, normalizeRfc822MessageId } from '../../src/utils/mime.js';

export interface MockMailSeed {
  uid: number;
  rawMime: Buffer;
  flags?: string[];
  internalDate?: Date;
  byteSizeOverride?: number;
}

export function buildTestMime(opts: {
  messageId?: string | null;
  from?: string;
  to?: string;
  subject?: string;
  date?: string;
  body?: string;
}): Buffer {
  const lines: string[] = [];
  if (opts.messageId !== undefined && opts.messageId !== null) {
    lines.push(`Message-ID: ${opts.messageId}`);
  }
  lines.push(`From: ${opts.from ?? 'sender@example.com'}`);
  lines.push(`To: ${opts.to ?? 'recipient@example.com'}`);
  lines.push(`Subject: ${opts.subject ?? 'Test Subject'}`);
  lines.push(`Date: ${opts.date ?? 'Thu, 10 Dec 2026 12:00:00 +0000'}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('');
  lines.push(opts.body ?? 'Hello from mock iCloud message.');
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

export class MockSourceAdapter implements SourceAdapter {
  private readonly folders = new Map<string, { uidvalidity: number; messages: MockMailSeed[] }>();
  public readonly commands: string[] = [];
  public failFetchOnceForUid = new Set<string>();
  public connected = false;

  public setFolder(path: string, uidvalidity: number, messages: MockMailSeed[]): void {
    this.folders.set(path, { uidvalidity, messages: [...messages] });
  }

  public async connect(): Promise<void> {
    this.connected = true;
    this.commands.push('CONNECT');
  }

  public async close(): Promise<void> {
    this.connected = false;
    this.commands.push('LOGOUT');
  }

  public async getCapabilities(): Promise<string[]> {
    this.commands.push('CAPABILITY');
    return ['IMAP4rev1', 'UIDPLUS', 'IDLE'];
  }

  public async listFolders(): Promise<FolderInfo[]> {
    this.commands.push('LIST');
    const out: FolderInfo[] = [];
    for (const [path, data] of this.folders.entries()) {
      this.commands.push(`EXAMINE:${path}`);
      out.push({
        path,
        exists: data.messages.length,
        uidvalidity: data.uidvalidity,
      });
    }
    return out;
  }

  public async examineFolder(folderPath: string): Promise<FolderInfo> {
    this.commands.push(`EXAMINE:${folderPath}`);
    const data = this.folders.get(folderPath);
    if (!data) throw new Error(`Folder not found: ${folderPath}`);
    return {
      path: folderPath,
      exists: data.messages.length,
      uidvalidity: data.uidvalidity,
    };
  }

  public async listUidsSince(folderPath: string, lastUid: number): Promise<number[]> {
    this.commands.push(`UID_SEARCH:${folderPath}`);
    const data = this.folders.get(folderPath);
    if (!data) return [];
    return data.messages
      .map((m) => m.uid)
      .filter((u) => u > lastUid)
      .sort((a, b) => a - b);
  }

  public async fetchMetadataBatch(
    folderPath: string,
    uids: number[]
  ): Promise<SourceMessageMetadata[]> {
    this.commands.push(`UID_FETCH_META:${folderPath}`);
    const data = this.folders.get(folderPath);
    if (!data) return [];
    const uidSet = new Set(uids);
    return data.messages
      .filter((m) => uidSet.has(m.uid))
      .map((m) => ({
        folderName: folderPath,
        uidvalidity: data.uidvalidity,
        uid: m.uid,
        byteSize: m.byteSizeOverride ?? m.rawMime.byteLength,
        flags: m.flags ?? ['\\Seen'],
        internalDate: m.internalDate,
      }))
      .sort((a, b) => a.uid - b.uid);
  }

  public async fetchMessageRaw(folderPath: string, uid: number): Promise<SourceMessage> {
    this.commands.push(`UID_FETCH_RAW:${folderPath}#${uid}`);
    const key = `${folderPath}#${uid}`;
    if (this.failFetchOnceForUid.has(key)) {
      this.failFetchOnceForUid.delete(key);
      throw new Error('Simulated transient IMAP socket reset');
    }
    const data = this.folders.get(folderPath);
    const msg = data?.messages.find((m) => m.uid === uid);
    if (!data || !msg) {
      throw new Error(`UID ${uid} missing in ${folderPath}`);
    }
    return {
      folderName: folderPath,
      uidvalidity: data.uidvalidity,
      uid: msg.uid,
      byteSize: msg.byteSizeOverride ?? msg.rawMime.byteLength,
      flags: msg.flags ?? ['\\Seen'],
      internalDate: msg.internalDate,
      rawMime: msg.rawMime,
    };
  }
}

export interface StoredGmailMessage {
  gmailMessageId: string;
  gmailThreadId: string;
  rfc822MessageId: string | null;
  from: string | null;
  subject: string | null;
  date: Date | null;
  labels: Set<string>;
}

export class MockDestinationAdapter implements DestinationAdapter {
  public readonly transport = 'gmail-api' as const;
  public readonly userEmail = 'target@example.com';

  public readonly messages = new Map<string, StoredGmailMessage>();
  public readonly importCalls: DestinationImportInput[] = [];
  public readonly addLabelCalls: Array<{ gmailMessageId: string; labelName: string }> = [];
  public readonly rfc822LookupCalls: string[] = [];
  public readonly canonicalLookupCalls: CanonicalFallbackInput[] = [];

  public onImport?: (input: DestinationImportInput) => Promise<void> | void;
  public onFindRfc822?: (normalizedId: string) => Promise<void> | void;
  private seq = 1;

  public seedExistingGmailMessage(opts: {
    gmailMessageId: string;
    gmailThreadId?: string;
    messageIdHeader?: string | null;
    from?: string | null;
    subject?: string | null;
    date?: Date | null;
    labels: string[];
  }): void {
    this.messages.set(opts.gmailMessageId, {
      gmailMessageId: opts.gmailMessageId,
      gmailThreadId: opts.gmailThreadId ?? `thr_${opts.gmailMessageId}`,
      rfc822MessageId: normalizeRfc822MessageId(opts.messageIdHeader),
      from: opts.from ?? null,
      subject: opts.subject ?? null,
      date: opts.date ?? null,
      labels: new Set(opts.labels),
    });
  }

  public async verifyAuth(): Promise<void> {
    // OK
  }

  public async ensureLabel(labelName: string): Promise<{ labelId: string; quotaUnits: number }> {
    return { labelId: `LBL_${labelName}`, quotaUnits: 0 };
  }

  public async findByRfc822MessageId(
    normalizedMessageId: string
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }> {
    this.rfc822LookupCalls.push(normalizedMessageId);
    if (this.onFindRfc822) {
      await this.onFindRfc822(normalizedMessageId);
    }
    for (const m of this.messages.values()) {
      if (m.rfc822MessageId && m.rfc822MessageId === normalizedMessageId) {
        return {
          match: {
            gmailMessageId: m.gmailMessageId,
            gmailThreadId: m.gmailThreadId,
          },
          quotaUnits: 5,
        };
      }
    }
    return { match: null, quotaUnits: 5 };
  }

  public async findByCanonicalTuple(
    input: CanonicalFallbackInput
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }> {
    this.canonicalLookupCalls.push(input);
    for (const m of this.messages.values()) {
      const sameSubject =
        input.subject && m.subject && input.subject.trim().toLowerCase() === m.subject.trim().toLowerCase();
      const sameFrom =
        input.from && m.from && m.from.toLowerCase().includes(input.from.toLowerCase().replace(/^.*<|>$/g, ''));
      const closeDate =
        !input.date ||
        !m.date ||
        Math.abs(input.date.getTime() - m.date.getTime()) <= 12 * 3600 * 1000;
      if (sameSubject && sameFrom && closeDate) {
        return {
          match: {
            gmailMessageId: m.gmailMessageId,
            gmailThreadId: m.gmailThreadId,
          },
          quotaUnits: 5,
        };
      }
    }
    return { match: null, quotaUnits: 5 };
  }

  public async importMessage(input: DestinationImportInput): Promise<DestinationImportResult> {
    this.importCalls.push(input);
    if (this.onImport) {
      await this.onImport(input);
    }
    const id = `gmail_msg_${this.seq++}`;
    const threadId = `gmail_thr_${this.seq}`;
    const parsed = extractMimeMetadata(input.rawMime);
    const labels = new Set<string>([input.labelName]);
    if (input.isUnread) labels.add('UNREAD');
    if (input.isFlagged) labels.add('STARRED');
    this.messages.set(id, {
      gmailMessageId: id,
      gmailThreadId: threadId,
      rfc822MessageId: parsed.rfc822MessageId,
      from: parsed.from,
      subject: parsed.subject,
      date: parsed.date ?? input.internalDate ?? null,
      labels,
    });
    return { gmailMessageId: id, gmailThreadId: threadId, quotaUnits: 100 };
  }

  public async addLabelToMessage(
    gmailMessageId: string,
    labelName: string
  ): Promise<{ quotaUnits: number }> {
    this.addLabelCalls.push({ gmailMessageId, labelName });
    const msg = this.messages.get(gmailMessageId);
    if (msg) {
      msg.labels.add(labelName);
    }
    return { quotaUnits: 5 };
  }

  public async close(): Promise<void> {
    // OK
  }
}
