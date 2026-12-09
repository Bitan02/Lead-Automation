import { AsyncLocalStorage } from "node:async_hooks";

/** Correlation IDs carried through a request or job; the logger adds them to every line. */
export interface LogContext {
  reqId?: string;
  jobId?: string;
  orgId?: string;
  conversationId?: string;
  runId?: string;
}

const storage = new AsyncLocalStorage<LogContext>();

export function runWithContext<T>(ctx: LogContext, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...ctx }, fn);
}

export function getContext(): LogContext {
  return storage.getStore() ?? {};
}

/** Add fields to the current context (e.g. once the org is known mid-request). */
export function extendContext(fields: LogContext): void {
  const store = storage.getStore();
  if (store) Object.assign(store, fields);
}
