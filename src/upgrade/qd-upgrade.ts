import { existsSync, readFileSync, renameSync, statSync } from 'fs';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { dirname, isAbsolute, join, resolve } from 'path';
import { mkdir, writeFile, rename as renameFile } from 'fs/promises';
import { oldVariablesSet } from './old-variables';

/** The 3.0.0 default data folder, moved to `qd-data` at the first start. The old spelling is kept on purpose (scripts/check-names.allow). */
export const OLD_DATA_DIR = 'qcli-data';
export const NEW_DATA_DIR = 'qd-data';

/** A start that cannot go on until the person acts: the message says what to do. */
export class QdUpgradeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'QdUpgradeError';
    }
}

export interface QdUpgradeOptions {
    /** The environment (default `process.env`). */
    env?: Record<string, string | undefined>;
    /** The working directory the default data folder is relative to (default `process.cwd()`). */
    cwd?: string;
    /** `createQdServer({ dataDir })`: a data folder named by the host is the host's own and is never moved. */
    dataDir?: string;
    log?: Pick<Console, 'log' | 'warn'>;
}

export interface QdUpgradeResult {
    /** The data folder was moved from `from` to `to`. */
    dataDirMoved?: { from: string; to: string };
}

/**
 * Step 1 and 2 of the upgrade from 3.0.0, run first at every start, before anything is opened or created:
 *
 * 1. an old `QCLI_*` variable is set: refuse, naming the variable to rename (an ignored vault key or password would be worse);
 * 2. the default data folder `qcli-data` is renamed to `qd-data`; when both exist the start is refused naming both.
 *
 * Both are no-ops on a server that never had the old names, and on the second start.
 */
export function upgradeEnvironmentFrom300(options: QdUpgradeOptions = {}): QdUpgradeResult {
    const env = options.env ?? process.env;
    const log = options.log ?? console;
    const set = oldVariablesSet(env);
    if (set.length > 0) {
        throw new QdUpgradeError(
            `${set.map((v) => `${v.old} is set: rename it to ${v.new}`).join('; ')}. Version 3.1 reads only the QD_* variables; nothing was started or changed.`,
        );
    }
    const result: QdUpgradeResult = {};
    const named = options.dataDir || env.QD_DATA_DIR;
    if (!named) {
        const cwd = options.cwd ?? process.cwd();
        const from = resolve(cwd, OLD_DATA_DIR);
        const to = resolve(cwd, NEW_DATA_DIR);
        if (existsSync(from) && statSync(from).isDirectory()) {
            if (existsSync(to)) {
                throw new QdUpgradeError(`both data folders exist: ${from} (3.0.0) and ${to}; keep the one that holds your data (move or delete the other), then start again. Nothing was changed.`);
            }
            renameSync(from, to);
            log.log(`[qd-upgrade] moved the data folder ${from} to ${to}`);
            result.dataDirMoved = { from, to };
        }
    }
    return result;
}

// ---------------------------------------------------------------------------------------------------- official plugins

const OFFICIAL_OLD = /^@qodalis\/cli-server-plugin-([a-z0-9-]+)$/;

/** The new package name of an official 3.0.0 plugin package, or undefined for any other package. */
export function officialPackageRename(pkg: string): string | undefined {
    const m = OFFICIAL_OLD.exec(pkg);
    return m ? `@qodalis/server-plugin-${m[1]}` : undefined;
}

export interface InstalledPluginRecord {
    name: string;
    package: string;
    version: string;
    integrity: string;
    [key: string]: unknown;
}

export interface PluginInstaller {
    /** Installs `pkg@version` into `<dir>/node_modules` (`dir` = `<dataDir>/server-plugins`) and returns the installed version and the tarball's integrity. Throws when the registry cannot be reached. */
    install(pkg: string, version: string, dir: string): Promise<{ version: string; integrity: string }>;
}

export interface ReinstallOptions {
    /** The version the official packages are installed at (the server's own). */
    version: string;
    /** The `server-plugins` folder itself, when it is not `<dataDir>/server-plugins` (`serverPlugins: { dir }`). */
    pluginsDir?: string;
    installer?: PluginInstaller;
    /** One call per third-party plugin left unloaded. */
    notify?: (record: InstalledPluginRecord, message: string) => void;
    log?: Pick<Console, 'log' | 'warn'>;
}

export interface ReinstallResult {
    reinstalled: string[];
    /** Packages left on disk and not loaded (third party): one notification each. */
    skippedThirdParty: string[];
    /** The registry could not be reached: nothing changed and the next start tries again. */
    unreachable: boolean;
}

/** The default installer: `npm install` of the exact version, without lifecycle scripts, into `<dir>`. */
export const npmInstaller: PluginInstaller = {
    async install(pkg, version, dir) {
        await mkdir(dir, { recursive: true });
        await new Promise<void>((done, fail) => {
            const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', `${pkg}@${version}`, '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact'], { stdio: 'ignore' });
            child.on('error', fail);
            child.on('exit', (code) => (code === 0 ? done() : fail(new Error(`npm install ${pkg}@${version} exited with ${code}`))));
        });
        const manifest = JSON.parse(readFileSync(join(dir, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8')) as { version: string };
        const lock = existsSync(join(dir, 'package-lock.json')) ? (JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as { packages?: Record<string, { integrity?: string }> }) : {};
        const integrity = lock.packages?.[`node_modules/${pkg}`]?.integrity ?? `sha512-${createHash('sha512').update(`${pkg}@${manifest.version}`).digest('base64')}`;
        return { version: manifest.version, integrity };
    },
};

/** True when the installed package's manifest names a 3.0.0 server package (`@qodalis/cli-server-*`) as a dependency. */
function dependsOnOldNames(dir: string, pkg: string): boolean {
    try {
        const manifest = JSON.parse(readFileSync(join(dir, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
        return ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'].some((k) => Object.keys(manifest[k] ?? {}).some((n) => /^@qodalis\/cli-server-/.test(n)));
    } catch {
        return false;
    }
}

/**
 * Step of the upgrade for plugins installed at run time (`<dataDir>/server-plugins/installed.json`): every official
 * package of 3.0.0 (`@qodalis/cli-server-plugin-<x>`) is installed again under its new name (`@qodalis/server-plugin-<x>`) at
 * `options.version`, and its record rewritten, so the plugin keeps its id, settings and stored data. A package of another
 * publisher is left as it is, not loaded, with one notification each (the author has to publish it against the new names).
 * When the registry cannot be reached nothing changes and the next start tries again. Running it again does nothing.
 */
export async function reinstallOfficialPlugins(dataDir: string, options: ReinstallOptions): Promise<ReinstallResult> {
    const result: ReinstallResult = { reinstalled: [], skippedThirdParty: [], unreachable: false };
    const dir = options.pluginsDir ? resolve(options.pluginsDir) : isAbsolute(dataDir) ? join(dataDir, 'server-plugins') : resolve(dataDir, 'server-plugins');
    const file = join(dir, 'installed.json');
    if (!existsSync(file)) return result;
    let parsed: { plugins?: InstalledPluginRecord[] };
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8')) as { plugins?: InstalledPluginRecord[] };
    } catch {
        return result;
    }
    if (!Array.isArray(parsed.plugins)) return result;
    const installer = options.installer ?? npmInstaller;
    const log = options.log ?? console;
    const plugins = [...parsed.plugins];
    let changed = false;
    for (let i = 0; i < plugins.length; i++) {
        const record = plugins[i];
        if (!record || typeof record.package !== 'string') continue;
        const renamed = officialPackageRename(record.package);
        if (renamed) {
            try {
                const installed = await installer.install(renamed, options.version, dir);
                const { error: _error, ...rest } = record;
                plugins[i] = { ...rest, package: renamed, version: installed.version, integrity: installed.integrity } as InstalledPluginRecord;
                result.reinstalled.push(record.name);
                changed = true;
                log.log(`[qd-upgrade] plugin ${record.name}: ${record.package} -> ${renamed}@${installed.version}`);
            } catch (err) {
                result.unreachable = true;
                log.warn(`[qd-upgrade] could not install ${renamed}@${options.version} (${(err as Error).message}); the plugin stays as it was and the next start tries again`);
                break;
            }
        } else if (dependsOnOldNames(dir, record.package)) {
            // A package of another publisher built against the 3.0.0 names: left on disk, not loaded, one notification (the mark in installed.json stops a second one)
            const message = `built for server 3.0 (it depends on the old @qodalis/cli-server-* packages); not loaded. Ask its publisher for a release made for 3.1.`;
            result.skippedThirdParty.push(record.package);
            if (record.error !== message) {
                plugins[i] = { ...record, error: message };
                changed = true;
                options.notify?.(record, `${record.name} (${record.package}): ${message}`);
            }
        }
    }
    if (changed) {
        const temp = `${file}.${process.pid}.tmp`;
        await mkdir(dirname(file), { recursive: true });
        await writeFile(temp, JSON.stringify({ ...parsed, plugins }, null, 2) + '\n', { mode: 0o600 });
        await renameFile(temp, file);
    }
    return result;
}
