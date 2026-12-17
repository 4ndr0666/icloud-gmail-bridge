import { google, type gmail_v1 } from 'googleapis';
import {
  AuthExpiredError,
  PayloadTooLargeError,
  PermanentMessageError,
  RetryableError,
} from '../errors.js';
import {
  MAX_GMAIL_PAYLOAD_BYTES,
  type CanonicalFallbackInput,
  type DestinationAdapter,
  type DestinationImportInput,
  type DestinationImportResult,
  type RemoteMatch,
} from '../types.js';
import { buildCanonicalFallbackQuery, buildRfc822MessageIdQuery } from '../utils/mime.js';
import { computeBackoffMs, QuotaTokenBucket } from '../utils/rate_limiter.js';
import { sanitizeErrorMessage } from '../utils/sanitize.js';

export interface GmailApiConfig {
  userEmail: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface GmailApiOptions {
  quotaUnitsPerMinute?: number;
  maxRetries?: number;
  gmailClient?: gmail_v1.Gmail;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function extractHttpStatus(err: unknown): number | undefined {
  const e = err as {
    code?: number | string;
    status?: number;
    response?: { status?: number };
  };
  const candidate = e?.response?.status ?? e?.status ?? (typeof e?.code === 'number' ? e.code : undefined);
  return typeof candidate === 'number' ? candidate : undefined;
}

function extractRetryAfterSeconds(err: unknown): number | undefined {
  const e = err as { response?: { headers?: Record<string, string | undefined> } };
  const raw = e?.response?.headers?.['retry-after'] ?? e?.response?.headers?.['Retry-After'];
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function isGmailAuthError(err: unknown): boolean {
  const status = extractHttpStatus(err);
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  const dataErr = String(
    (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? ''
  ).toLowerCase();
  return (
    status === 401 ||
    dataErr === 'invalid_grant' ||
    msg.includes('invalid_grant') ||
    msg.includes('token has been expired or revoked') ||
    msg.includes('invalid credentials')
  );
}

function isRateLimitOrTransientError(err: unknown): boolean {
  const status = extractHttpStatus(err);
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  if (status === 429 || (status !== undefined && status >= 500 && status < 600)) {
    return true;
  }
  if (
    status === 403 &&
    (msg.includes('userratelimitexceeded') ||
      msg.includes('ratelimitexceeded') ||
      msg.includes('quota') ||
      msg.includes('too many'))
  ) {
    return true;
  }
  if (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('network')
  ) {
    return true;
  }
  return false;
}

export class GmailApiDestinationAdapter implements DestinationAdapter {
  public readonly transport = 'gmail-api' as const;
  public readonly userEmail: string;
  private readonly gmail: gmail_v1.Gmail;
  private readonly bucket: QuotaTokenBucket;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly labelCache = new Map<string, string>();

  constructor(cfg: GmailApiConfig, options: GmailApiOptions = {}) {
    this.userEmail = cfg.userEmail;
    this.maxRetries = options.maxRetries ?? 4;
    this.sleep = options.sleep ?? defaultSleep;
    this.bucket = new QuotaTokenBucket({
      capacityPerMinute: options.quotaUnitsPerMinute ?? 4000,
      sleep: this.sleep,
    });

    if (options.gmailClient) {
      this.gmail = options.gmailClient;
    } else {
      const oauth2 = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret);
      oauth2.setCredentials({ refresh_token: cfg.refreshToken });
      this.gmail = google.gmail({ version: 'v1', auth: oauth2 });
    }
  }

  private async executeWithQuotaAndRetry<T>(
    quotaCost: number,
    opName: string,
    fn: () => Promise<T>
  ): Promise<{ value: T; units: number }> {
    let unitsConsumed = 0;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      await this.bucket.consume(quotaCost);
      unitsConsumed += quotaCost;
      try {
        const value = await fn();
        return { value, units: unitsConsumed };
      } catch (err) {
        if (isGmailAuthError(err)) {
          throw new AuthExpiredError(
            'gmail',
            `Gmail OAuth expired/revoked during ${opName}: ${sanitizeErrorMessage(err)}`
          );
        }
        if (isRateLimitOrTransientError(err)) {
          const retryAfter = extractRetryAfterSeconds(err);
          if (attempt < this.maxRetries) {
            const waitMs = computeBackoffMs(attempt, retryAfter);
            await this.sleep(waitMs);
            continue;
          }
          throw new RetryableError(
            'GMAIL_TRANSIENT_FAILURE',
            `Gmail ${opName} exhausted retries: ${sanitizeErrorMessage(err)}`,
            retryAfter
          );
        }
        const status = extractHttpStatus(err);
        if (status === 413) {
          throw new PayloadTooLargeError(MAX_GMAIL_PAYLOAD_BYTES + 1, MAX_GMAIL_PAYLOAD_BYTES);
        }
        throw new PermanentMessageError(
          `GMAIL_HTTP_${status ?? 'ERROR'}`,
          `Gmail ${opName} failed: ${sanitizeErrorMessage(err)}`
        );
      }
    }
    throw new RetryableError('GMAIL_RETRY_EXHAUSTED', `Gmail ${opName} failed after retries`);
  }

  public async verifyAuth(): Promise<void> {
    await this.executeWithQuotaAndRetry(1, 'getProfile', async () => {
      await this.gmail.users.getProfile({ userId: 'me' });
    });
  }

  public async ensureLabel(labelName: string): Promise<{ labelId: string; quotaUnits: number }> {
    const cached = this.labelCache.get(labelName);
    if (cached) {
      return { labelId: cached, quotaUnits: 0 };
    }

    let units = 0;
    if (this.labelCache.size === 0) {
      const listed = await this.executeWithQuotaAndRetry(1, 'labels.list', async () => {
        const res = await this.gmail.users.labels.list({ userId: 'me' });
        return res.data.labels ?? [];
      });
      units += listed.units;
      for (const lbl of listed.value) {
        if (lbl.name && lbl.id) {
          this.labelCache.set(lbl.name, lbl.id);
        }
      }
    }

    const existing = this.labelCache.get(labelName);
    if (existing) {
      return { labelId: existing, quotaUnits: units };
    }

    const created = await this.executeWithQuotaAndRetry(5, 'labels.create', async () => {
      const res = await this.gmail.users.labels.create({
        userId: 'me',
        requestBody: {
          name: labelName,
          labelListVisibility: 'labelShow',
          messageListVisibility: 'show',
        },
      });
      return res.data;
    });
    units += created.units;
    const labelId = created.value.id;
    if (!labelId) {
      throw new Error(`Gmail labels.create returned no id for "${labelName}"`);
    }
    this.labelCache.set(labelName, labelId);
    return { labelId, quotaUnits: units };
  }

  /**
   * Global pre-flight deduplication lookup across All Mail (including Spam & Trash).
   * Retries on 429/5xx and throws RetryableError on exhaustion — NEVER returns null on API error.
   */
  public async findByRfc822MessageId(
    normalizedMessageId: string
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }> {
    const q = buildRfc822MessageIdQuery(normalizedMessageId);
    const res = await this.executeWithQuotaAndRetry(5, 'messages.list(rfc822msgid)', async () => {
      const listed = await this.gmail.users.messages.list({
        userId: 'me',
        q,
        includeSpamTrash: true,
        maxResults: 1,
      });
      return listed.data.messages ?? [];
    });

    const first = res.value[0];
    if (!first?.id) {
      return { match: null, quotaUnits: res.units };
    }
    return {
      match: {
        gmailMessageId: first.id,
        gmailThreadId: first.threadId ?? null,
      },
      quotaUnits: res.units,
    };
  }

  /**
   * Fallback pre-flight lookup using canonical (Date, From, Subject) tuple
   * when RFC 5322 Message-ID is absent or malformed.
   */
  public async findByCanonicalTuple(
    input: CanonicalFallbackInput
  ): Promise<{ match: RemoteMatch | null; quotaUnits: number }> {
    const q = buildCanonicalFallbackQuery(input);
    if (!q) {
      return { match: null, quotaUnits: 0 };
    }
    const res = await this.executeWithQuotaAndRetry(5, 'messages.list(canonical)', async () => {
      const listed = await this.gmail.users.messages.list({
        userId: 'me',
        q,
        includeSpamTrash: true,
        maxResults: 1,
      });
      return listed.data.messages ?? [];
    });

    const first = res.value[0];
    if (!first?.id) {
      return { match: null, quotaUnits: res.units };
    }
    return {
      match: {
        gmailMessageId: first.id,
        gmailThreadId: first.threadId ?? null,
      },
      quotaUnits: res.units,
    };
  }

  public async importMessage(input: DestinationImportInput): Promise<DestinationImportResult> {
    if (input.rawMime.byteLength > MAX_GMAIL_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError(input.rawMime.byteLength, MAX_GMAIL_PAYLOAD_BYTES);
    }

    const { labelId, quotaUnits: labelUnits } = await this.ensureLabel(input.labelName);
    const labelIds = [labelId];
    if (input.isUnread) labelIds.push('UNREAD');
    if (input.isFlagged) labelIds.push('STARRED');

    const rawBase64Url = input.rawMime.toString('base64url');
    const res = await this.executeWithQuotaAndRetry(100, 'messages.import', async () => {
      const imported = await this.gmail.users.messages.import({
        userId: 'me',
        internalDateSource: 'dateHeader',
        neverMarkSpam: true,
        processForCalendar: false,
        requestBody: {
          raw: rawBase64Url,
          labelIds,
        },
      });
      return imported.data;
    });

    if (!res.value.id) {
      throw new RetryableError('GMAIL_MISSING_ID', 'Gmail messages.import returned no message id');
    }

    return {
      gmailMessageId: res.value.id,
      gmailThreadId: res.value.threadId ?? null,
      quotaUnits: labelUnits + res.units,
    };
  }

  /**
   * Additive-only label attachment: never strips INBOX or any existing user/system labels.
   */
  public async addLabelToMessage(
    gmailMessageId: string,
    labelName: string
  ): Promise<{ quotaUnits: number }> {
    const { labelId, quotaUnits: labelUnits } = await this.ensureLabel(labelName);
    const res = await this.executeWithQuotaAndRetry(5, 'messages.modify', async () => {
      await this.gmail.users.messages.modify({
        userId: 'me',
        id: gmailMessageId,
        requestBody: {
          addLabelIds: [labelId],
        },
      });
    });
    return { quotaUnits: labelUnits + res.units };
  }

  public async close(): Promise<void> {
    // Stateless HTTPS client
  }
}
