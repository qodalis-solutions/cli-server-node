import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's assistant: `@qodalis/console-module-ai`, served at `/qd/modules/ai` (a panel next to every page and an entry of the command palette). */
export const AI_CONSOLE_MODULE: QdConsoleModuleInfo = {
    id: 'ai',
    title: 'AI assistant',
    titles: {
        es: 'Asistente de IA',
        fr: 'Assistant IA',
        de: 'KI-Assistent',
        pt: 'Assistente de IA',
        it: 'Assistente IA',
        ja: 'AIアシスタント',
        ko: 'AI 어시스턴트',
        zh: 'AI 助手',
        ru: 'ИИ-ассистент',
        ro: 'Asistent AI',
    },
    icon: '✨',
    group: 'operations',
    order: 5,
    permission: 'ai:use',
    widgets: ['panel', 'palette'],
};

/** The page of the module, once the module is built (the Console's part of the assistant ships with it); undefined without a build. */
export function aiConsolePage(dir?: string | false): QdConsoleModulePage | undefined {
    return resolveConsoleModulePage(dir, () => findConsoleModule(__dirname, '@qodalis/console-module-ai', require), AI_CONSOLE_MODULE);
}
