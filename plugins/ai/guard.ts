/**
 * The own-settings guard (spec section 4.5): a call whose target is the configuration of the plugins `ai` or `ai-*` is refused before any approval.
 * It keeps the assistant from loosening its own lists by mistake or because a tool result told it to; it is not the security boundary (the person's
 * permissions and the approval are).
 */

/** What the model gets for a refused call. */
export const OWN_SETTINGS_MESSAGE = 'The assistant cannot change its own settings.';

const OWN_ID = /^ai(-.+)?$/i;
/** Tools that change settings: the config and plugin-settings tools, and the commands of `admin plugins` that do. */
const isSettingsTool = (tool: string): boolean => tool === 'config_set' || tool === 'plugins_settings_set' || tool.startsWith('admin_plugins_settings');

/**
 * True when the call targets the settings of an `ai` plugin: the argument `provider`, `section`, `plugin` or `id` names one, or the first word of `value`
 * (a command tool's positional input, `<provider>.<section>.<key> <value>` or `<plugin> ...`) starts its path with one. Only the provider and section parts
 * of a path count, never the key.
 */
export function targetsOwnSettings(tool: string, args: Record<string, unknown>): boolean {
    if (!isSettingsTool(tool)) return false;
    const targets: string[] = [];
    for (const key of ['provider', 'section', 'plugin', 'id']) {
        const v = args[key];
        if (typeof v === 'string') targets.push(v.trim());
    }
    if (typeof args.value === 'string') targets.push(...args.value.trim().split(/\s+/)[0].split('.').slice(0, 2));
    return targets.some((t) => OWN_ID.test(t));
}
