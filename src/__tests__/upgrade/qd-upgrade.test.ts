import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { QdUpgradeError, upgradeEnvironmentFrom300 } from '../../upgrade/qd-upgrade';

const dirs: string[] = [];
const temp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'qd-upgrade-'));
    dirs.push(dir);
    return dir;
};
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const quiet = { log: () => undefined, warn: () => undefined };

describe('upgradeEnvironmentFrom300', () => {
    it('refuses an old variable, naming the new one, and changes nothing', () => {
        const cwd = temp();
        mkdirSync(join(cwd, 'qcli-data'));
        writeFileSync(join(cwd, 'qcli-data', 'secrets.json'), '{}');
        expect(() => upgradeEnvironmentFrom300({ cwd, env: { QCLI_SECRETS_KEY: 'k' }, log: quiet })).toThrow(/QCLI_SECRETS_KEY is set: rename it to QD_SECRETS_KEY/);
        expect(() => upgradeEnvironmentFrom300({ cwd, env: { QCLI_SECRETS_KEY: 'k' }, log: quiet })).toThrow(QdUpgradeError);
        expect(readdirSync(cwd)).toEqual(['qcli-data']);
    });

    it('moves the default data folder once; the second call does nothing', () => {
        const cwd = temp();
        mkdirSync(join(cwd, 'qcli-data'));
        writeFileSync(join(cwd, 'qcli-data', 'a.txt'), 'x');
        const first = upgradeEnvironmentFrom300({ cwd, env: {}, log: quiet });
        expect(first.dataDirMoved).toBeDefined();
        expect(readFileSync(join(cwd, 'qd-data', 'a.txt'), 'utf8')).toBe('x');
        expect(existsSync(join(cwd, 'qcli-data'))).toBe(false);
        expect(upgradeEnvironmentFrom300({ cwd, env: {}, log: quiet })).toEqual({});
    });

    it('refuses when both folders exist, naming both', () => {
        const cwd = temp();
        mkdirSync(join(cwd, 'qcli-data'));
        mkdirSync(join(cwd, 'qd-data'));
        expect(() => upgradeEnvironmentFrom300({ cwd, env: {}, log: quiet })).toThrow(/qcli-data.*qd-data/s);
        expect(readdirSync(cwd).sort()).toEqual(['qcli-data', 'qd-data']);
    });

    it("leaves a data folder the host named alone (option or QD_DATA_DIR)", () => {
        const cwd = temp();
        mkdirSync(join(cwd, 'qcli-data'));
        expect(upgradeEnvironmentFrom300({ cwd, env: {}, dataDir: join(cwd, 'mine'), log: quiet })).toEqual({});
        expect(upgradeEnvironmentFrom300({ cwd, env: { QD_DATA_DIR: join(cwd, 'mine') }, log: quiet })).toEqual({});
        expect(existsSync(join(cwd, 'qcli-data'))).toBe(true);
    });
});

describe('a server started with an old variable', () => {
    it('exits non-zero before opening anything: the message names QD_SECRETS_KEY, the data folder is untouched, no secrets.key is created', () => {
        const cwd = temp();
        mkdirSync(join(cwd, 'qcli-data'));
        writeFileSync(join(cwd, 'qcli-data', 'secrets.json'), '{}');
        const root = resolve(__dirname, '..', '..', '..');
        const script = `require(${JSON.stringify(join(root, 'node_modules', 'tsx', 'dist', 'cjs', 'index.cjs'))}); const { createQdServer } = require(${JSON.stringify(join(root, 'src', 'create-qd-server.ts'))}); createQdServer({});`;
        const run = spawnSync(process.execPath, ['-e', script], { cwd, env: { ...process.env, QCLI_SECRETS_KEY: 'k'.repeat(64) }, encoding: 'utf8', timeout: 60_000 });
        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain('QD_SECRETS_KEY');
        expect(readdirSync(cwd)).toEqual(['qcli-data']);
        expect(readdirSync(join(cwd, 'qcli-data'))).toEqual(['secrets.json']);
        expect(existsSync(join(cwd, 'qcli-data', 'secrets.key'))).toBe(false);
        expect(existsSync(join(cwd, 'qd-data'))).toBe(false);
    });
});
