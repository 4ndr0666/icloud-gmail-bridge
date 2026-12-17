import { createHash } from 'node:crypto';
import type { CanonicalFallbackInput } from '../types.js';

export interface ParsedMimeHeaders {
  rawMessageId: string | null;
  rfc822MessageId: string | null;
  subject: string | null;
  from: string | null;
  date: Date | null;
  contentSha256: string;
}

/**
 * Unfold RFC 5322 header section (everything before the first blank line)
 * and return a lowercased-key header map.
 */
export function parseRawHeaders(rawMime: Buffer | string): Map<string, string> {
  const text = Buffer.isBuffer(rawMime) ? rawMime.toString('latin1') : rawMime;
  const headerEnd = text.search(/\r?\n\r?\n/);
  const headerBlock = headerEnd === -1 ? text : text.slice(0, headerEnd);
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const map = new Map<string, string>();

  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!map.has(key)) {
      map.set(key, val);
    }
  }
  return map;
}

/**
 * Normalize an RFC 5322 Message-ID header:
 * - trim surrounding whitespace
 * - strip enclosing angle brackets (< ... >)
 * - collapse internal whitespace
 * - validate presence of "@" and non-empty local/domain parts
 * - lowercase for deterministic storage & lookup
 * Returns null if absent or malformed.
 */
export function normalizeRfc822MessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;

  // If multiple tokens or comments exist, prefer the first <...> angle-addr token
  const angleMatch = cleaned.match(/<\s*([^<>]+?)\s*>/);
  if (angleMatch && angleMatch[1]) {
    cleaned = angleMatch[1];
  } else {
    // Strip any leading/trailing angle brackets
    cleaned = cleaned.replace(/^<+/, '').replace(/>+$/, '');
  }

  cleaned = cleaned.replace(/\s+/g, '').trim().toLowerCase();
  if (!cleaned) return null;

  const atIdx = cleaned.indexOf('@');
  if (atIdx <= 0 || atIdx === cleaned.length - 1) {
    return null;
  }
  return cleaned;
}

/**
 * Format a normalized RFC 5322 Message-ID for Gmail `users.messages.list` search.
 * Uses exact quoted token per RFC 5322 / Gmail search syntax.
 */
export function buildRfc822MessageIdQuery(normalizedMessageId: string): string {
  const safe = normalizedMessageId.replace(/"/g, '');
  return `rfc822msgid:"<${safe}>"`;
}

/**
 * Extract bare email address from a From header like `Jane Doe <jane@example.com>`.
 */
export function extractEmailAddress(fromHeader: string | null | undefined): string | null {
  if (!fromHeader) return null;
  const angle = fromHeader.match(/<([^<>\s@]+@[^<>\s@]+)>/);
  if (angle && angle[1]) return angle[1].trim().toLowerCase();
  const bare = fromHeader.match(/([^\s<>@,;:"']+@[^\s<>@,;:"']+)/);
  if (bare && bare[1]) return bare[1].trim().toLowerCase();
  return null;
}

/**
 * Build a fallback Gmail search query using canonical (Date, From, Subject) tuple
 * when a message has no valid RFC 5322 Message-ID header.
 */
export function buildCanonicalFallbackQuery(input: CanonicalFallbackInput): string | null {
  const parts: string[] = [];
  const email = extractEmailAddress(input.from);
  if (email) {
    parts.push(`from:"${email.replace(/"/g, '')}"`);
  }
  const subj = input.subject?.trim();
  if (subj) {
    const safeSubj = subj.replace(/"/g, '').slice(0, 120);
    if (safeSubj) parts.push(`subject:"${safeSubj}"`);
  }
  if (input.date && !Number.isNaN(input.date.getTime())) {
    const epochSec = Math.floor(input.date.getTime() / 1000);
    // +/- 12h window to absorb timezone / relay delivery skew
    parts.push(`after:${epochSec - 43200}`);
    parts.push(`before:${epochSec + 43200}`);
  }

  // Require at least two strong discriminators so fallback search isn't overly broad
  if (parts.length < 2) return null;
  return parts.join(' ');
}

export function extractMimeMetadata(rawMime: Buffer): ParsedMimeHeaders {
  const headers = parseRawHeaders(rawMime);
  const rawMessageId = headers.get('message-id') ?? null;
  const rfc822MessageId = normalizeRfc822MessageId(rawMessageId);
  const subject = headers.get('subject') ?? null;
  const from = headers.get('from') ?? null;
  const dateRaw = headers.get('date');
  const parsedDate = dateRaw ? new Date(dateRaw) : null;
  const date = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null;
  const contentSha256 = createHash('sha256').update(rawMime).digest('hex');

  return {
    rawMessageId,
    rfc822MessageId,
    subject,
    from,
    date,
    contentSha256,
  };
}

export function mapICloudFolderToGmailLabel(folderName: string): string {
  const clean = folderName.trim().replace(/^\/+|\/+$/g, '');
  return `iCloud/${clean}`;
}
