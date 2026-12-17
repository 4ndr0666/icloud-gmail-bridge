import { describe, expect, it } from 'vitest';
import {
  BLOCKED_IMAP_COMMANDS,
  ReadOnlyImapGuard,
} from '../src/adapters/source_imap.js';
import { ReadOnlyViolationError } from '../src/errors.js';

describe('Gate 1: Read-Only iCloud IMAP Guard', () => {
  it('blocks every mutating IMAP command (SELECT, STORE, EXPUNGE, DELETE, APPEND, MOVE, COPY)', () => {
    const guard = new ReadOnlyImapGuard();

    for (const cmd of BLOCKED_IMAP_COMMANDS) {
      expect(() => guard.assertAllowed(cmd)).toThrow(ReadOnlyViolationError);
      expect(() => guard.assertAllowed(cmd.toLowerCase())).toThrow(ReadOnlyViolationError);
    }
    expect(guard.dispatchedCommands).toEqual([]);
  });

  it('allows only read-only IMAP inspection commands (CAPABILITY, LIST, EXAMINE, UID SEARCH, UID FETCH)', () => {
    const guard = new ReadOnlyImapGuard();
    const allowed = ['CAPABILITY', 'LIST', 'EXAMINE', 'UID SEARCH', 'UID FETCH'];

    for (const cmd of allowed) {
      expect(() => guard.assertAllowed(cmd)).not.toThrow();
    }
    expect(guard.dispatchedCommands).toEqual(allowed);
  });
});
