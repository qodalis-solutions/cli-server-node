import { QdConsoleModuleInfo, QdConsoleModulePage, findConsoleModule, resolveConsoleModulePage } from '@qodalis/server-abstractions';

/** The Qodalis Console's assistant: `@qodalis/console-module-ai`, served at `/qd/modules/ai` (a panel next to every page and an entry of the command palette). */
export const AI_CONSOLE_MODULE: QdConsoleModuleInfo = {
    id: 'ai',
    title: 'Assistant activity',
    titles: {
        es: 'Actividad del asistente',
        fr: 'Activité de l’assistant',
        de: 'Assistent-Aktivität',
        pt: 'Atividade do assistente',
        it: 'Attività dell’assistente',
        ja: 'アシスタントのアクティビティ',
        ko: '어시스턴트 활동',
        zh: '助手活动',
        ru: 'Активность ассистента',
        ro: 'Activitatea asistentului',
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
