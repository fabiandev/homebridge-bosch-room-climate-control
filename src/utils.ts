import {BshbError, BshbErrorType} from 'bosch-smart-home-bridge';

export function pretty(obj: object): string {
  return JSON.stringify(obj, null, 2);
}

// Error.cause is typed only from lib es2022 on
function getCause(error: Error): unknown {
  return (error as { cause?: unknown }).cause;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = getCause(error);
    const causeMessage = cause instanceof Error ? ` (${cause.message})` : '';
    // the library's messages often end with ': ' when a cause is attached
    const message = error.message.trim().replace(/:$/, '');
    return `${message}${causeMessage}`;
  }

  return String(error);
}

/**
 * Whether a task of the p-queue timed out (only thrown with throwOnTimeout).
 */
export function isQueueTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

/**
 * Turns a name from the BSHC into a valid HomeKit name: letters (incl. umlauts), numbers, spaces and some punctuation,
 * starting and ending with a letter or number (see checkName() of HAP-NodeJS).
 */
export function sanitizeName(name: string | undefined | null, fallback: string): string {
  const sanitized = (name ?? '')
    .replace(/[^\p{L}\p{N}\p{Zs}’'&!._:;()/,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

  return sanitized.length > 0 ? sanitized : fallback;
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

/**
 * Whether an error means that the BSHC is (temporarily) not reachable or not ready,
 * e.g. while it reboots after a firmware update, as opposed to e.g. the client not being paired.
 */
export function isTransientBshcError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (error instanceof BshbError && error.errorType === BshbErrorType.TIMEOUT) {
    return true;
  }

  if (/HTTP status=5\d\d/.test(error.message)) {
    return true;
  }

  const code = (getCause(error) as NodeJS.ErrnoException | undefined)?.code;
  return code != null && TRANSIENT_NETWORK_ERROR_CODES.has(code);
}
