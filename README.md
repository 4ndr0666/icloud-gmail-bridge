# icloud-gmail-bridge (v1.1.0)

Deterministic, read-only Apple iCloud Mail IMAP (`imap.mail.me.com:993`) to Gmail (`users.messages.import` or optional `imap-append` fallback) sync bridge with **post-forwarding global `rfc822msgid` deduplication**, local SQLite / Neon Serverless Postgres checkpointing, an interactive setup wizard, and a localhost-only **3lectric 6lass** (`3LG-UI-001`) web console.

## Hard Invariants

1. **Read-Only Source (`EXAMINE` only)**: Every iCloud folder is opened exclusively with `EXAMINE` (`{ readOnly: true }`). `ReadOnlyImapGuard` blocks `SELECT`, `STORE`, `EXPUNGE`, `DELETE`, `APPEND`, `MOVE`, and `COPY`.
2. **Global Pre-Flight `rfc822msgid` Deduplication**: Before importing any message absent from SQLite, the bridge normalizes the RFC 5322 `Message-ID` (or falls back to `(Date, From, Subject)` when absent/malformed) and queries Gmail (`includeSpamTrash: true`) with 429/5xx backoff. Existing messages (including Apple server-side forwarded mail) are recorded as `deduped_external` in SQLite with **zero duplicate inserts** and **zero label mutations** by default (`DEDUP_APPLY_SOURCE_LABEL=false`).
3. **Zero Silent Drops**: Every discovered UID terminates in `already_in_sqlite`, `deduped_in_gmail_api`, `skipped_cutover`, `imported`, `FAILED_RETRYABLE`, or `DEAD_LETTER`.
4. **2026 Gmail Quota & Payload Guards**: Client-side token bucket capped at `<= 4,000` units/minute with jittered exponential backoff honoring `Retry-After`, plus `35,000,000`-byte ceiling routing oversized messages to `DEAD_LETTER` (`PAYLOAD_TOO_LARGE`).
5. **Fail-Closed Auth & Secret Hygiene**: Revoked iCloud App-Specific Passwords or Gmail OAuth tokens halt immediately with exit code `2` (`AUTH_EXPIRED`) and zero retries.

## Quick Start

Requires Node 22 LTS (`.nvmrc` included):

```bash
nvm use
npm install
npm run typecheck
npm test
npm run build
```

## Post-Forwarding Safe Operations

```bash
# 1. Non-destructively migrate existing ./bridge-state.sqlite to v1.1.0 schema
npm run bridge -- migrate

# 2. Dry-run preview against INBOX with remote rfc822msgid dedup check (zero writes)
npm run bridge -- sync --dry-run --folders=INBOX --verify-remote-dedup

# 3. Live Run #1 on INBOX (records forwarded mail as deduped_external; 0 duplicates; labels preserved)
npm run bridge -- sync --mode=incremental --folders=INBOX --forwarding-cutover-utc=2026-12-10T02:29:35Z

# 4. Outbound-only preset (syncs Sent Messages; excludes INBOX/Junk/Deleted Messages/Drafts)
npm run bridge -- sync-sent

# 5. Safe recurring incremental preset (Sent Messages + custom/archive folders + guarded INBOX)
npm run bridge -- incremental-safe --forwarding-cutover-utc=2026-12-10T02:29:35Z

# 6. Interactive CLI setup wizard or localhost-only 3lectric 6lass Web Console
npm run setup
npm run ui
```

## Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Run completed with zero retryable failures and zero new dead letters |
| `1` | General runtime or unhandled error |
| `2` | `AUTH_EXPIRED` (iCloud App-Specific Password or Gmail OAuth revoked) |
| `3` | Partial success (`FAILED_RETRYABLE` or `DEAD_LETTER` items present) |
