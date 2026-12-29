import { Router } from 'express';
import { QdConsoleModulePage, QdInstalledPlugin, IQdAuditStore, IQdEventBus } from '@qodalis/server-abstractions';
import { InMemoryAuditStore } from './in-memory-audit-store';
import { publishAuditEntries } from './qd-audit-event-store';
import { QdAuditGuard, createAuditController } from './qd-audit-controller';
import { auditInstalledPlugin } from './package-info';
import { auditConsolePage } from './console-page';
import { AUDIT_EVENTS } from './events';
import type { QdEventDeclaration } from '@qodalis/server-abstractions';

export interface QdAuditPluginResult {
    /** Mount prefix (`/api/v1/qd/audit`). */
    prefix: '/api/v1/qd/audit';
    /** The audit API (`GET` / `DELETE`). */
    router: Router;
    /**
     * Where the log is kept: record a host's own events here (`store.log(...)`). Every
     * entry stored through it publishes `audit:recorded` once an event bus is set.
     */
    store: IQdAuditStore;
    /** This package, listed among the server's installed plugins by `mountPlugin`. */
    installedPlugin: QdInstalledPlugin;
    /** The events the plugin publishes, added to the server's event catalog (`GET /api/v1/qd/events/catalog`) when mounted. */
    events: QdEventDeclaration[];
    /**
     * The Qodalis Console's Audit page (`/qd/modules/audit`), when the package carries its build; served by
     * `mountPlugin`, or by the users plugin with the audit plugin it serves.
     */
    consolePages: QdConsoleModulePage[];
    /**
     * Protects the routes with `guard` (replacing any earlier one). The users plugin
     * protects the audit plugin it serves with its own sign-in and permissions.
     */
    protect(guard: QdAuditGuard | undefined): void;
    /**
     * Publishes `audit:recorded` (audience `audit:read`) on `eventBus` for every stored
     * entry. `mountPlugin` calls it with the server's bus; the users plugin with its own.
     */
    setEventBus(eventBus: IQdEventBus | undefined): void;
}

/**
 * Fluent builder for the audit plugin: the audit log, its store (in memory, the
 * latest 1000 entries, unless one is set) and its API at `/api/v1/qd/audit`,
 * shown as the Console's Audit page. The users plugin adds it and records
 * sign-ins, user, group and token changes there; a host records its own changes
 * through `store`.
 *
 * @example
 * ```ts
 * import { QdAuditBuilder } from '@qodalis/server-plugin-audit';
 *
 * const auditPlugin = new QdAuditBuilder().setStore(new MyAuditStore()).build();
 * mountPlugin(auditPlugin);
 * ```
 */
export class QdAuditBuilder {
    private _store?: IQdAuditStore;
    private _guard?: QdAuditGuard;
    private _consoleDir?: string | false;

    /** Keeps the log in `store` (default: an `InMemoryAuditStore`). */
    setStore(store: IQdAuditStore): this {
        this._store = store;
        return this;
    }

    /** Protects the routes with `guard` (see {@link QdAuditPluginResult.protect}). */
    setGuard(guard: QdAuditGuard): this {
        this._guard = guard;
        return this;
    }

    /**
     * Where the Console's Audit page is (`@qodalis/console-module-audit`'s build); by default the copy next
     * to the plugin, else the installed package. `false` leaves the page out.
     */
    setConsoleDir(dir: string | false): this {
        this._consoleDir = dir;
        return this;
    }

    build(): QdAuditPluginResult {
        const store = this._store ?? new InMemoryAuditStore();
        const setEventBus = publishAuditEntries(store);
        let guard = this._guard;
        const router = createAuditController(store, () => guard);
        const page = auditConsolePage(this._consoleDir);
        return {
            prefix: '/api/v1/qd/audit',
            router,
            store,
            installedPlugin: auditInstalledPlugin,
            events: AUDIT_EVENTS,
            consolePages: page ? [page] : [],
            protect: (next) => {
                guard = next;
            },
            setEventBus,
        };
    }
}
