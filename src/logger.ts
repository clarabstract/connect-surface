// Where the surface logs what goes wrong outside the command runner, and how
// an error is described there. The runner logs its own failures through its
// `logFailure`; jwt-tenant-auth's `callerOrRefusal` logs a failed token check
// through this same logger.
import type { FailureLogger } from 'jwt-tenant-auth';

/** Where the surface logs. The default writes to the console. */
export type Logger = FailureLogger;

export const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? {}),
  warn: (message, details) => console.warn(message, details ?? {}),
};

/** `logger`, with a logger that throws never failing the call that logs. */
export function neverThrowingLogger(logger: Logger): Logger {
  return {
    error(message, details) {
      try {
        logger.error(message, details);
      } catch {
        // A logger that fails mustn't change the answer.
      }
    },
    warn(message, details) {
      try {
        logger.warn(message, details);
      } catch {
        // As above.
      }
    },
  };
}

const FRAME = /^\s*at (?:.*\()?((?:file:\/\/|node:|[A-Za-z]:[\\/]|\/)[^()\s]*?:\d+:\d+)\)?\s*$/;

/**
 * An error as the log describes it: its class and where it happened, never
 * its message, which can quote a value from the request or the database. The
 * surface's own `ContractMismatch` is the exception: its message names only
 * types and fields of the contract, and says what is out of date.
 */
export function errorDetails(error: unknown, ownMessage = false): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const type = Object.getPrototypeOf(error)?.constructor?.name;
  // The stack starts with the error's name and message, which may run over several lines: skip them all.
  const header = String(error.message ?? '').split('\n').length;
  const stack = String(error.stack ?? '')
    .split('\n')
    .slice(header)
    .map((line) => FRAME.exec(line)?.[1]?.replace(/[?#][^:]*(?=:\d+:\d+$)/, ''))
    .filter((frame): frame is string => frame !== undefined)
    .slice(0, 50);
  return { type: typeof type === 'string' && /^[A-Za-z_$][\w$]{0,99}$/.test(type) ? type : 'Error', ...(ownMessage ? { message: error.message } : {}), stack };
}
