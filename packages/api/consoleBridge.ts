import { format } from 'node:util';
import type { Logger } from 'pino';

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';
const LEVEL_OF: Record<ConsoleMethod, 'info' | 'warn' | 'error' | 'debug'> = {
  log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug',
};

let original: Partial<Record<ConsoleMethod, (...args: unknown[]) => void>> | null = null;

/**
 * Sends console.log/info/warn/error/debug through the structured logger, so the
 * hundreds of existing console calls carry the request id and actor without
 * touching them. An Error among the arguments is logged as `err` (with its
 * stack); the rest becomes the message, formatted as console would.
 * New code should use `logger` directly; this bridge covers what is left.
 */
export function installConsoleBridge(logger: Logger): void {
  if (original) return;
  original = {};
  for (const method of Object.keys(LEVEL_OF) as ConsoleMethod[]) {
    original[method] = console[method];
    const level = LEVEL_OF[method];
    console[method] = (...args: unknown[]) => {
      const err = args.find(arg => arg instanceof Error);
      const rest = err ? args.filter(arg => arg !== err) : args;
      const message = rest.length > 0 ? format(...rest) : (err as Error | undefined)?.message ?? '';
      if (err) logger[level]({ err, console: method }, message);
      else logger[level]({ console: method }, message);
    };
  }
}

/** Restores the original console methods (tests). */
export function uninstallConsoleBridge(): void {
  if (!original) return;
  for (const [method, fn] of Object.entries(original)) {
    (console as any)[method] = fn;
  }
  original = null;
}
