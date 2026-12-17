import { EXIT_CODES, type ExitCode } from './types.js';

export class BridgeError extends Error {
  public readonly code: string;
  public readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.RUNTIME_ERROR) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export class AuthExpiredError extends BridgeError {
  public readonly provider: 'icloud' | 'gmail';

  constructor(provider: 'icloud' | 'gmail', message: string) {
    super('AUTH_EXPIRED', message, EXIT_CODES.AUTH_EXPIRED);
    this.name = 'AuthExpiredError';
    this.provider = provider;
  }
}

export class ReadOnlyViolationError extends BridgeError {
  constructor(command: string) {
    super(
      'READ_ONLY_VIOLATION',
      `Blocked mutating IMAP command "${command}" on read-only iCloud source`,
      EXIT_CODES.RUNTIME_ERROR
    );
    this.name = 'ReadOnlyViolationError';
  }
}

export class PayloadTooLargeError extends BridgeError {
  public readonly byteSize: number;

  constructor(byteSize: number, ceiling: number) {
    super(
      'PAYLOAD_TOO_LARGE',
      `Message byte size ${byteSize} exceeds Gmail API ceiling ${ceiling}`,
      EXIT_CODES.PARTIAL_SUCCESS
    );
    this.name = 'PayloadTooLargeError';
    this.byteSize = byteSize;
  }
}

export class RetryableError extends BridgeError {
  public readonly retryAfterSeconds?: number;

  constructor(code: string, message: string, retryAfterSeconds?: number) {
    super(code, message, EXIT_CODES.PARTIAL_SUCCESS);
    this.name = 'RetryableError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class PermanentMessageError extends BridgeError {
  constructor(code: string, message: string) {
    super(code, message, EXIT_CODES.PARTIAL_SUCCESS);
    this.name = 'PermanentMessageError';
  }
}
