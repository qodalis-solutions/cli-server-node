import { QdConfigError, type IQdConfigService, type QdConfigContext, type QdConfigValue, type IQdPluginSetupAnswers, type QdPluginSetupAnswer } from '@qodalis/server-abstractions';

/** What applying the kept answers needs of the server. */
export interface SetupApplyHost {
    config: IQdConfigService;
    /** The unscoped vault (typed answers of `secret` settings wait in it as `setup:<id>:<key>`). */
    secrets?: { get(name: string): Promise<string | undefined>; delete(name: string): Promise<boolean> };
    answers: IQdPluginSetupAnswers;
    logger: { warn(message: string): void; info(message: string): void };
}

/** The identity the kept answers are written as (the audit entry names it). */
export const SETUP_CONTEXT: QdConfigContext = { caller: { userName: 'plugin setup' }, hasPermission: () => true, via: 'api' };

/** Drops the vault secret of an answer (a typed secret that was not or no longer used). */
async function forget(host: SetupApplyHost, answer: QdPluginSetupAnswer | undefined): Promise<void> {
    if (answer && 'secret' in answer) await host.secrets?.delete(answer.secret).catch(() => undefined);
}

/** The value to write for an answer, or a reason it cannot be. */
async function valueOf(host: SetupApplyHost, answer: QdPluginSetupAnswer): Promise<{ value: QdConfigValue } | { problem: string }> {
    if ('value' in answer) return { value: answer.value };
    if ('secretRef' in answer) return { value: { secretRef: answer.secretRef } as unknown as QdConfigValue };
    if (!host.secrets) return { problem: 'the secrets vault is not available' };
    const typed = await host.secrets.get(answer.secret).catch(() => undefined);
    return typed === undefined ? { problem: 'the secret kept for it is gone' } : { value: typed };
}

/**
 * Applies the answers kept for a plugin to one `context.settings(...)` call: every kept answer whose key this call declares in exactly one
 * section is written to that section through the config service (its validation, secret handling and audit), as the person who set it up.
 * A key declared in two sections is ambiguous and dropped. Applied and dropped answers leave the file. Returns the keys the call claimed.
 */
export async function applyKeptAnswers(
    host: SetupApplyHost,
    plugin: string,
    providerId: string,
    sections: ReadonlyArray<{ id: string; settings: ReadonlyArray<{ key: string }> }>,
): Promise<string[]> {
    const kept = host.answers.get(plugin);
    const claimed: string[] = [];
    const bySection = new Map<string, string[]>();
    for (const key of Object.keys(kept)) {
        const declaring = sections.filter((s) => s.settings.some((x) => x.key === key));
        if (declaring.length === 0) continue;
        claimed.push(key);
        if (declaring.length > 1) {
            host.logger.warn(`${plugin}: the setup answer for ${key} is dropped: ${providerId} declares it in ${declaring.length} sections (${declaring.map((s) => s.id).join(', ')})`);
            await forget(host, kept[key]);
            await host.answers.put(plugin, { [key]: null });
            continue;
        }
        const list = bySection.get(declaring[0].id) ?? [];
        list.push(key);
        bySection.set(declaring[0].id, list);
    }
    for (const [sectionId, keys] of bySection) {
        const changes: Record<string, QdConfigValue> = {};
        for (const key of keys) {
            const resolved = await valueOf(host, kept[key]);
            if ('problem' in resolved) {
                host.logger.warn(`${plugin}: the setup answer for ${providerId}.${sectionId}.${key} is dropped: ${resolved.problem}`);
                await host.answers.put(plugin, { [key]: null });
            } else changes[key] = resolved.value;
        }
        // A rejected key is dropped and the rest written (the service rejects a section as a whole)
        for (let attempt = 0; attempt < 2 && Object.keys(changes).length > 0; attempt++) {
            try {
                await host.config.update(providerId, sectionId, { changes }, SETUP_CONTEXT);
                for (const key of Object.keys(changes)) {
                    await forget(host, kept[key]);
                    await host.answers.put(plugin, { [key]: null });
                }
                host.logger.info(`${plugin}: applied the setup answers for ${providerId}.${sectionId}: ${Object.keys(changes).join(', ')}`);
                break;
            } catch (err) {
                const errors = err instanceof QdConfigError || (err as Error)?.name === 'QdConfigError' ? (err as QdConfigError).errors : undefined;
                const bad = errors ? Object.keys(errors).filter((k) => k in changes) : [];
                if (bad.length === 0 || attempt === 1) {
                    host.logger.warn(`${plugin}: the setup answers for ${providerId}.${sectionId} were not applied: ${(err as Error)?.message ?? err}`);
                    for (const key of Object.keys(changes)) {
                        await forget(host, kept[key]);
                        await host.answers.put(plugin, { [key]: null });
                    }
                    break;
                }
                for (const key of bad) {
                    host.logger.warn(`${plugin}: the setup answer for ${providerId}.${sectionId}.${key} is dropped: ${errors![key]}`);
                    await forget(host, kept[key]);
                    await host.answers.put(plugin, { [key]: null });
                    delete changes[key];
                }
            }
        }
    }
    return claimed;
}

/** At the end of a plugin's load: whatever no call claimed is dropped (logged), the vault secrets of the dropped ones deleted, the entry removed. */
export async function finishKeptAnswers(host: SetupApplyHost, plugin: string, reason?: string): Promise<void> {
    const rest = host.answers.get(plugin);
    for (const [key, answer] of Object.entries(rest)) {
        host.logger.warn(`${plugin}: the setup answer for ${key} is dropped: ${reason ?? 'the plugin declares no such setting'}`);
        await forget(host, answer);
    }
    await host.answers.delete(plugin);
}
