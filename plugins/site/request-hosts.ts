import { AsyncLocalStorage } from 'async_hooks';

/**
 * The host names the current request carries (the `Host` header, every `X-Forwarded-Host` value and the host the framework derived): the same set the site-only gate isolates on, kept
 * for the rest of the request so that a refusal to lock the administrator out judges the same hosts.
 */
const store = new AsyncLocalStorage<string[]>();

export const withRequestHosts = <T>(hosts: string[], fn: () => T): T => store.run(hosts, fn);
export const requestHosts = (): string[] => store.getStore() ?? [];
