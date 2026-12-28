import {
    SecretForbiddenError,
    SecretNotFoundError,
    splitSecretKey,
    type CliSecretAction,
    type CliSecretFilter,
    type CliSecretInfo,
    type CliSecretPut,
    type CliSecretRecord,
    type CliSecretSetOptions,
    type CliSecretVersionInfo,
} from '@qodalis/cli-server-abstractions';
import type { CliSecretChange, CliSecretExportItem, CliSecretPutPreview, CliSecretRotate, CliSecrets } from './cli-secrets';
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

    private visible = (record: CliSecretRecord): boolean => this.vault.permit(record.name, this.person, 'read').allowed;

    private require(name: string, action: CliSecretAction): void {
        const base = splitSecretKey(name).name;
        const exists = this.vault.describeSync(base) !== undefined;
        if (exists && !this.sees(base)) throw new SecretNotFoundError(`no secret ${base}`);
        if (!this.vault.permit(base, this.person, action).allowed) {
            if (!exists && action !== 'write') throw new SecretNotFoundError(`no secret ${base}`);
            throw new SecretForbiddenError(`you may not ${action === 'write' ? 'change' : action} ${base}`);
        }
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
        return this.vault.put(name, input);
    }

    /** {@link put} with what it did (created, value, metadata, both, none). */
    async putWithChange(name: string, input: CliSecretPut): Promise<{ info: CliSecretInfo; change: CliSecretChange }> {
        this.require(name, 'write');
        return this.vault.putWithChange(name, input);
    }

    async set(name: string, value: string, options: CliSecretSetOptions = {}): Promise<CliSecretInfo> {
        this.require(name, 'write');
        return this.vault.set(name, value, options);
    }

    async delete(name: string): Promise<boolean> {
        const base = splitSecretKey(name).name;
        if (this.vault.describeSync(base) === undefined) return false;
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

    /** What a write would do (the caller needs the right to write there; the answer holds no value). */
    async previewPut(name: string, input: CliSecretPut): Promise<CliSecretPutPreview> {
        this.require(name, 'write');
        return this.vault.previewPut(name, input);
    }

    /** Several writes as one (all or nothing); every one needs the right to write there, checked before the first is written. */
    async putMany(items: ReadonlyArray<{ key: string; input: CliSecretPut }>): Promise<CliSecretInfo[]> {
        for (const item of items) this.require(item.key, 'write');
        return this.vault.putMany(items);
    }

    /** The records an export holds: the ones this caller may read. */
    exportItems(options: { paths?: string[]; history?: boolean } = {}): { items: CliSecretExportItem[]; skipped: number } {
        return this.vault.exportItems({ ...options, visible: this.visible });
    }
}
