const SECRET_PATTERNS: RegExp[] = [
  /GOCSPX-[A-Za-z0-9_-]+/g,
  /1\/\/[A-Za-z0-9_-]{10,}/g,
  /ya29\.[A-Za-z0-9._-]+/g,
  /[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}/gi,
  /postgres(?:ql)?:\/\/[^\s'"]+/gi,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
];

export function sanitizeSecretString(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeSecretString(raw);
}
