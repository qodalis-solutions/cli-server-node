import {
    SecretForbiddenError,
    SecretNotFoundError,
    splitSecretKey,
    type CliSecretAction,
    type CliSecretFilter,
    type CliSecretInfo,
    type CliSecretMountInfo,
    type CliSecretPut,
    type CliSecretRecord,
    type CliSecretSetOptions,
    type CliSecretVersionInfo,
} from '@qodalis/cli-server-abstractions';
import { SECRET_ROOT_FOLDER, type CliSecretChange, type CliSecretExportItem, type CliSecretPutPreview, type CliSecretRotate, type CliSecrets } from './cli-secrets';
import type { SecretPerson } from './secret-access';

/**
 * The vault as one caller sees it (spec 1b.4): the same operations, each judged by the rules of the vault. A secret the caller may not read
 * is not there (not found) and is absent from lists, counts and folders; one it may read but not change or reveal is refused (forbidden).
 * `secrets:admin` passes everywhere; a server with no rules is not slowed down by the checks.
 */
export class CliSecretsView {
    constructor(
        private readonly vault: CliSecrets,
        readonly person: SecretPerson,
    ) {}

    /** True when the caller may read the secret (an environment key counts as its secret). */
    sees(name: string): boolean {
        return this.vault.permit(name, this.person, 'read').allowed;
    }

    /**
     * Who may do what with a secret, as this caller may learn it: undefined (not found) unless the secret is there and the caller may read it, and without
     * the folders the caller may not read (their names are not theirs to learn). One decision for the routes and the commands.
     */
    async explainAccess(name: string) {
        if (!(await this.describe(name))) return undefined;
        return this.readableAccess(name, this.vault.explainAccess(name));
    }

    /**
     * The check of one subject (`kind:id`) against a secret. Not found unless the secret is there and the caller may read it; an administrator may also
     * check a name that is not there yet. The explanation holds only the folders the caller may read.
     */
    checkAccess(name: string, subject: string, action: CliSecretAction) {
        if (!this.person.admin && (this.vault.describeSync(splitSecretKey(name).name) === undefined || !this.sees(name))) return undefined;
        const checked = this.vault.checkSubject(name, subject, action);
        return this.readableAccess(name, checked);
    }

    /** An explanation of access without the folders the caller may not read (an administrator sees all). */
    readableAccess<T extends { effective: string[]; cutAt?: string; rules?: Array<{ origin: { kind: string; path: string } }> }>(name: string, access: T): T {
        if (this.person.admin) return access;
        const base = splitSecretKey(name).name;
        const ok = (p: string): boolean => p === '' || p === base || p === SECRET_ROOT_FOLDER || this.vault.permitFolder(p, this.person, 'read').allowed;
        const { cutAt, ...rest } = access;
        return {
            ...rest,
            effective: access.effective.filter(ok),
            ...(access.rules ? { rules: access.rules.filter((r) => ok(r.origin.path)) } : {}),
            ...(cutAt !== undefined && ok(cutAt) ? { cutAt } : {}),
        } as T;
    }

    /**
     * Why this caller may not change a folder (a description, or its rules when `rulesChange`), or undefined when they may. A folder the caller may not read is
     * judged like one that is not there (only the folders above it speak); the one difference left is for someone the folders let create it, who is told it is
     * taken (accepted, see the PUT route). One decision for the route and the command.
     */
    folderChangeRefusal(path: string, rulesChange: boolean): { status: 403 | 404; message: string } | undefined {
        const record = this.vault.folderRecords().some((f) => f.path === path);
        const hidden = record && !this.vault.permitFolder(path, this.person, 'read').allowed;
        const allowed = rulesChange ? this.vault.explicitlyGranted(path, this.person, 'admin', true, hidden) : this.vault.permitFolder(path, this.person, 'write', hidden).allowed;
        if (hidden && allowed) return { status: 404, message: `no folder ${path}` };
        if (!allowed) return { status: 403, message: rulesChange ? 'changing the rules of a folder needs secrets:admin or the admin right on it' : `you may not change the folder ${path}` };
        return undefined;
    }

    /**
     * A mount as this caller may see it: none under a folder they may not read; what they may read is counted from their own view, and the address and
     * credential names (`settings`, `secretRef`) and the last error stay with `secrets:admin`.
     */
    async mountSeen(info: CliSecretMountInfo): Promise<CliSecretMountInfo | undefined> {
        if (this.person.admin) return info;
        if (!this.vault.permitFolder(info.path, this.person, 'read').allowed) return undefined;
        const { lastError: _error, lastTest, settings: _settings, secrets: credentials, ...rest } = info;
        return {
            ...rest,
            settings: {},
            secrets: Object.fromEntries(Object.entries(credentials).map(([key, v]) => [key, { isSet: v.isSet }])),
            count: (await this.list({ folder: info.path, size: 1 })).total,
            ...(lastTest ? { lastTest: { ok: lastTest.ok, at: lastTest.at } } : {}),
        };
    }

    private visible = (record: CliSecretRecord): boolean => this.vault.permit(record.name, this.person, 'read').allowed;

    private require(name: string, action: CliSecretAction): void {
        const base = splitSecretKey(name).name;
        const exists = this.vault.describeSync(base) !== undefined;
        // A secret the caller may not read is judged like a name that is not there: only the folders above it speak. The one difference left is for someone
        // the folders let create the name (a holder of `write` on the folder): they are told it is taken (accepted, see the PUT route)
        const hidden = exists && !this.sees(base);
        const known = exists && !hidden;
        const allowed = (known ? this.vault.permit(base, this.person, action) : this.vault.permitNew(base, this.person, action)).allowed;
        if (hidden && allowed) throw new SecretNotFoundError(`no secret ${base}`);
        if (!allowed) {
            if (!known && action !== 'write') throw new SecretNotFoundError(`no secret ${base}`);
            throw new SecretForbiddenError(`you may not ${action === 'write' ? 'change' : action} ${base}`);
        }
    }

    /**
     * The owner of a secret decides which plugin may use it whatever the rules say, so changing it is a change of the rules: it needs what editing
     * the rules needs (`secrets:admin` or the admin right on it). Where no rule applies there is nothing to get around.
     */
    private requireOwnerChange(name: string, input: { owner?: string | null }): void {
        if (input.owner === undefined) return;
        const base = splitSecretKey(name).name;
        const current = this.vault.describeSync(base);
        if ((current?.owner ?? null) === input.owner) return;
        if (this.vault.explainAccess(base).rules.length === 0) return;
        if (!this.vault.explicitlyGranted(base, this.person, 'admin', false)) throw new SecretForbiddenError('changing the owner of a secret needs secrets:admin or the admin right on it');
    }

    /** May the caller do the action (for the routes that decide before they act). */
    can(name: string, action: CliSecretAction): boolean {
        return this.vault.permit(name, this.person, action).allowed;
    }

    /** `exact`: the record named (a secret or its value of one environment), not what this server's environment resolves it to. */
    async get(name: string, field?: string, exact = false): Promise<string | undefined> {
        if (this.vault.describeSync(splitSecretKey(name).name) === undefined) return undefined;
        this.require(name, 'reveal');
        return this.vault.getSync(name, field, exact);
    }

    getSync(name: string, field?: string): string | undefined {
        this.require(name, 'reveal');
        return this.vault.getSync(name, field);
    }

    async describe(name: string): Promise<CliSecretInfo | undefined> {
        return this.sees(name) ? this.vault.describe(name) : undefined;
    }

    async list(filter: CliSecretFilter = {}): Promise<{ items: CliSecretInfo[]; total: number }> {
        return this.vault.listVisible(filter, this.visible);
    }

    folders(): ReturnType<CliSecrets['folders']> {
        return this.vault.folders(this.visible, (path) => this.vault.permitFolder(path, this.person, 'read').allowed);
    }

    overview(): ReturnType<CliSecrets['overview']> {
        return this.vault.overview(this.visible);
    }

    status(): ReturnType<CliSecrets['status']> {
        return this.vault.status(this.visible);
    }

    async put(name: string, input: CliSecretPut): Promise<CliSecretInfo> {
        this.require(name, 'write');
        this.requireOwnerChange(name, input as { owner?: string | null });
        return this.vault.put(name, input);
    }

    /** {@link put} with what it did (created, value, metadata, both, none). */
    async putWithChange(name: string, input: CliSecretPut): Promise<{ info: CliSecretInfo; change: CliSecretChange }> {
        this.require(name, 'write');
        this.requireOwnerChange(name, input as { owner?: string | null });
        return this.vault.putWithChange(name, input);
    }

    async set(name: string, value: string, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        this.require(name, 'write');
        this.requireOwnerChange(name, options as { owner?: string | null });
        return this.vault.set(name, value, options);
    }

    async delete(name: string): Promise<boolean> {
        const base = splitSecretKey(name).name;
        if (this.vault.describeSync(base) === undefined) return false;
        // What the caller may not read is not there for them (a name that is not there answers not found)
        if (!this.sees(base)) throw new SecretNotFoundError(`no secret ${base}`);
        this.require(name, this.vault.explainAccess(base).rules.length ? 'admin' : 'write');
        return this.vault.delete(name);
    }

    async rotate(name: string, input: CliSecretRotate): Promise<CliSecretInfo> {
        this.require(name, 'write');
        return this.vault.rotate(name, input);
    }

    async versions(name: string, paging: { page?: number; size?: number } = {}): Promise<{ items: CliSecretVersionInfo[]; total: number }> {
        this.require(name, 'read');
        return this.vault.versions(name, paging);
    }

    async revealVersion(name: string, version: number, field?: string): Promise<string> {
        this.require(name, 'reveal');
        return this.vault.revealVersion(name, version, field);
    }

    async restore(name: string, version: number, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        this.require(name, 'write');
        return this.vault.restore(name, version, options);
    }

    async deleteVersion(name: string, version: number): Promise<void> {
        this.require(name, 'write');
        return this.vault.deleteVersion(name, version);
    }

    /**
     * What a write would do: the same decision as the write itself (`require`), so a row the preview calls create or update is one the apply step writes. A secret
     * the caller may not read is refused here and there alike; a holder of `write` on the folder above learns that the name is taken (accepted, see the PUT route).
     */
    async previewPut(name: string, input: CliSecretPut): Promise<CliSecretPutPreview> {
        this.require(name, 'write');
        this.requireOwnerChange(name, input);
        return this.vault.previewPut(name, input);
    }

    /** Several writes as one (all or nothing); every one needs the right to write there, checked before the first is written. */
    async putMany(items: ReadonlyArray<{ key: string; input: CliSecretPut }>): Promise<CliSecretInfo[]> {
        for (const item of items) {
            this.require(item.key, 'write');
            this.requireOwnerChange(item.key, item.input);
        }
        return this.vault.putMany(items);
    }

    /** The records an export holds: the ones this caller may read. */
    exportItems(options: { paths?: string[]; history?: boolean } = {}): { items: CliSecretExportItem[]; skipped: number } {
        return this.vault.exportItems({ ...options, visible: this.visible });
    }
}
