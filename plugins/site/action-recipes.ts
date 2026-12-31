/**
 * The recipes of "Buttons that start a flow": plain choices ("Email me", "Create a task") that make a flow, so nobody has to know what an event or a trigger is.
 * A recipe is a catalogue entry (what it asks, what it needs installed) and a builder of the flow's definition. The flows plugin keeps `{ recipe, params }` on the flow it
 * made, while its draft is what the builder made (see `FlowRecipe` there); the Console edits such a flow through the recipe's own small form.
 */

export type RecipeFieldType = 'text' | 'email' | 'textarea' | 'url' | 'select' | 'flow' | 'project' | 'table' | 'mapping';

export interface RecipeField {
    name: string;
    label: string;
    type: RecipeFieldType;
    required: boolean;
    default?: string;
    options?: string[];
    help?: string;
}

export interface RecipeNeed {
    plugin: string;
    installed: boolean;
    permission?: string;
    allowed?: boolean;
    hint: string;
}

export interface Recipe {
    id: string;
    label: string;
    description: string;
    icon: string;
    for: Array<'button' | 'form' | 'event'>;
    needs: RecipeNeed[];
    fields: RecipeField[];
}

/** What the server knows about itself: which flow steps work here and whether the caller holds a permission. */
export interface RecipeEnvironment {
    flows: boolean;
    step(type: string): boolean;
    can(permission: string): boolean;
}

/** What starts the flow: a button of the site (`site:action-pressed` of this action) or a form (`site:form-submitted` of this form). */
export type RecipeTarget =
    | { kind: 'action'; siteId: string; actionId: string; actionName: string }
    | { kind: 'form'; siteId: string; formId: string; formName: string }
    | { kind: 'event'; siteId: string; recipe: string; event: string; formId?: string; formName?: string };

interface RecipeSpec {
    id: string;
    label: string;
    description: string;
    icon: string;
    for: Array<'button' | 'form' | 'event'>;
    /** The step the recipe needs, its plugin, the permission the flow declares for it and the hint when it is missing. */
    needs: Array<{ plugin: string; step?: string; permission?: string; hint: string }>;
    fields: RecipeField[];
    /** The steps after the trigger, in order, as `{ type, config }`; errors are `{ field, message }`. */
    steps(params: Record<string, string>, target: RecipeTarget): Array<{ type: string; config: Record<string, unknown> }>;
}

/** The part of a template that names what happened, for the text of an email, a task or a call. */
const where = (target: RecipeTarget): string => {
    if (target.kind === 'action') return 'The button "{{ trigger.data.actionName }}" was pressed' + '{{ trigger.data.pagePath ? " on " + trigger.data.pagePath : "" }}.';
    if (target.kind === 'form') return 'The form "{{ trigger.data.formName }}" was submitted on {{ trigger.data.pagePath }}.';
    return EVENT_RECIPES.find((e) => e.id === target.recipe)!.text;
};

/** The recipes for what happens on the site itself: which event, its audience permission, the filter besides the site, the text and the label the Flows tab shows. */
const EVENT_RECIPES = [
    { id: 'entry-approved', label: 'An entry is approved', description: 'When an entry of a form (a guestbook, a review) is approved.', icon: 'check', event: 'site:submission-status-changed', permission: 'site:forms', filter: "data.status == 'approved'", forms: true, text: 'An entry of the form "{{ trigger.data.formName }}" was approved (submission {{ trigger.data.submissionId }}).' },
    { id: 'page-not-found', label: 'A page is not found', description: 'When a visitor asks for an address the site does not have (sampled).', icon: 'search', event: 'site:page-not-found', permission: 'site:read', filter: '', forms: false, text: 'A visitor asked for {{ trigger.data.path }}, which the site does not have.' },
    { id: 'publish-failed', label: 'Publishing fails', description: 'When a publish did not work and nothing went live.', icon: 'alert', event: 'site:publish-failed', permission: 'site:read', filter: '', forms: false, text: 'Publishing failed: {{ trigger.data.error }}' },
] as const;
const EFFECTS = ['email-me', 'notify-me', 'create-task'];

const RECIPES: RecipeSpec[] = [
    {
        id: 'email-me',
        label: 'Email me',
        description: 'Sends an email each time.',
        icon: 'mail',
        for: ['button', 'form'],
        needs: [{ plugin: 'messaging', step: 'messaging.send', permission: 'messaging:send', hint: 'Email needs a mail provider: set one up under Messaging.' }],
        fields: [
            { name: 'to', label: 'To', type: 'email', required: true },
            { name: 'subject', label: 'Subject', type: 'text', required: false, default: 'Something happened on your site' },
        ],
        steps: (p, t) => [{ type: 'messaging.send', config: { channel: 'email', to: p.to, subject: p.subject || 'Something happened on your site', body: where(t) } }],
    },
    {
        id: 'notify-me',
        label: 'Notify me in the Console',
        description: 'Shows a notification in the Console each time.',
        icon: 'bell',
        for: ['button', 'form'],
        needs: [{ plugin: 'flows', step: 'action.notify', hint: 'Notifications are not available on this server.' }],
        fields: [{ name: 'message', label: 'Message', type: 'textarea', required: false, help: 'Default: what happened and on which page.' }],
        steps: (p, t) => [{ type: 'action.notify', config: { severity: 'info', title: t.kind === 'action' ? '{{ trigger.data.actionName }}' : t.kind === 'form' ? 'Form: {{ trigger.data.formName }}' : EVENT_RECIPES.find((e) => e.id === t.recipe)!.label, message: p.message || where(t), requiredPermission: 'admin:access' } }],
    },
    {
        id: 'create-task',
        label: 'Create a task',
        description: 'Adds a task to a project each time.',
        icon: 'task',
        for: ['button', 'form'],
        needs: [{ plugin: 'tasks', step: 'tasks.create', permission: 'tasks:use', hint: 'Tasks are not installed. The flow must also be a member of the project (Tasks, project members).' }],
        fields: [
            { name: 'project', label: 'Project', type: 'project', required: true },
            { name: 'title', label: 'Title', type: 'text', required: true, default: 'Follow up' },
        ],
        steps: (p, t) => [{ type: 'tasks.create', config: { project: p.project, title: p.title, description: where(t), priority: 'medium' } }],
    },
    {
        id: 'call-url',
        label: 'Call a web address',
        description: 'Sends a request to an address each time.',
        icon: 'link',
        for: ['button', 'form'],
        needs: [{ plugin: 'flows', step: 'action.http', permission: 'http:request', hint: 'Calling an address is not configured on this server.' }],
        fields: [
            { name: 'url', label: 'Address', type: 'url', required: true },
            { name: 'method', label: 'Method', type: 'select', required: false, default: 'POST', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        ],
        steps: (p) => [{ type: 'action.http', config: { url: p.url, method: p.method || 'POST' } }],
    },
    {
        id: 'run-flow',
        label: 'Run one of my flows',
        description: 'Starts a flow you already have, handing it what happened.',
        icon: 'flow',
        for: ['button', 'form'],
        needs: [{ plugin: 'flows', step: 'control.subflow', permission: 'flows:run', hint: 'Flows are not available on this server.' }],
        fields: [{ name: 'flow', label: 'Flow', type: 'flow', required: true }],
        steps: (p) => [{ type: 'control.subflow', config: { flow: p.flow, wait: false, input: { event: '{{ trigger.data }}' } } }],
    },
    {
        id: 'add-row',
        label: 'Add a row',
        description: 'Adds a row to a table or a content type of the site.',
        icon: 'table',
        for: ['button', 'form'],
        needs: [{ plugin: 'data', step: 'data.insert', hint: 'Adding rows from a flow is not available on this server yet.' }],
        fields: [
            { name: 'table', label: 'Table', type: 'table', required: true },
            { name: 'mapping', label: 'Columns', type: 'mapping', required: true },
        ],
        steps: () => [],
    },
];

export function recipeIds(): string[] {
    return [...RECIPES.map((r) => r.id), ...EVENT_RECIPES.map((r) => r.id)];
}

export const isEventRecipe = (id: string): boolean => EVENT_RECIPES.some((e) => e.id === id);

/** The event of an event recipe, whether a form may narrow it and its label. */
export const eventRecipe = (id: string) => EVENT_RECIPES.find((e) => e.id === id);

/** The fields of an event recipe: what to do (`do`) and the values of that effect (each needed only for its effect). */
const eventFields = (): RecipeField[] => [
    { name: 'do', label: 'What to do', type: 'select', required: true, default: 'notify-me', options: [...EFFECTS] },
    { name: 'to', label: 'To', type: 'email', required: false, help: 'For email-me.' },
    { name: 'subject', label: 'Subject', type: 'text', required: false, help: 'For email-me.' },
    { name: 'message', label: 'Message', type: 'textarea', required: false, help: 'For notify-me.' },
    { name: 'project', label: 'Project', type: 'project', required: false, help: 'For create-task.' },
    { name: 'title', label: 'Title', type: 'text', required: false, help: 'For create-task.' },
];

/** The catalogue as the caller sees it: each need says whether it is installed and, with a permission, whether the caller holds it. */
export function recipeCatalogue(env: RecipeEnvironment): Recipe[] {
    const flowsNeed = (): RecipeNeed => ({ plugin: 'flows', installed: env.flows, permission: 'flows:publish', allowed: env.can('flows:publish'), hint: 'Flows must be installed, and you need to be allowed to publish flows.' });
    const events: Recipe[] = EVENT_RECIPES.map((e) => ({ id: e.id, label: e.label, description: e.description, icon: e.icon, for: ['event'], needs: [flowsNeed()], fields: eventFields() }));
    return [...RECIPES.map((r) => ({
        id: r.id, label: r.label, description: r.description, icon: r.icon, for: [...r.for], fields: r.fields.map((f) => ({ ...f })),
        needs: [
            { plugin: 'flows', installed: env.flows, permission: 'flows:publish', allowed: env.can('flows:publish'), hint: 'Flows must be installed, and you need to be allowed to publish flows.' },
            ...r.needs.map((n): RecipeNeed => {
                const installed = env.flows && (n.step ? env.step(n.step) : true);
                return { plugin: n.plugin, installed, ...(n.permission ? { permission: n.permission, allowed: env.can(n.permission) } : {}), hint: n.hint };
            }),
        ],
    })), ...events];
}

/** The needs a recipe has that are not met for this caller (empty: go ahead). */
export function unmetNeeds(recipe: Recipe): RecipeNeed[] {
    return recipe.needs.filter((n) => !n.installed || n.allowed === false);
}

export interface RecipeProblem {
    field: string;
    message: string;
}

/** The values of a recipe's fields as text, checked (`invalid_params` carries the problems per field). Unknown names are refused. */
export function checkParams(recipeId: string, params: unknown): { values: Record<string, string>; problems: RecipeProblem[] } {
    if (isEventRecipe(recipeId)) {
        const given = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
        const effect = typeof given.do === 'string' ? given.do : 'notify-me';
        if (!EFFECTS.includes(effect)) return { values: {}, problems: [{ field: 'do', message: `What to do must be one of ${EFFECTS.join(', ')}` }] };
        const { do: _do, ...rest } = given;
        const inner = checkParams(effect, rest);
        return { values: { do: effect, ...inner.values }, problems: inner.problems };
    }
    const spec = RECIPES.find((r) => r.id === recipeId)!;
    const problems: RecipeProblem[] = [];
    const given = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
    if (params !== undefined && given !== params) problems.push({ field: 'params', message: 'params must be an object' });
    for (const key of Object.keys(given)) if (!spec.fields.some((f) => f.name === key)) problems.push({ field: key, message: `${key} is not a field of this recipe` });
    const values: Record<string, string> = {};
    for (const f of spec.fields) {
        const raw = given[f.name];
        if (raw === undefined || raw === null || raw === '') {
            if (f.required) problems.push({ field: f.name, message: `${f.label} is required` });
            else if (f.default !== undefined) values[f.name] = f.default;
            continue;
        }
        if (typeof raw !== 'string' && !(f.type === 'mapping' && typeof raw === 'object')) {
            problems.push({ field: f.name, message: `${f.label} must be text` });
            continue;
        }
        let text = typeof raw === 'string' ? raw : JSON.stringify(raw);
        // Only subject, message and title are texts a person may write templates in; everything that decides WHERE something goes is typed once, as a literal
        const literal = !(f.type === 'text' || f.type === 'textarea');
        if (f.type === 'text') text = text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
        if (text.length > (f.type === 'textarea' ? 2000 : 500)) problems.push({ field: f.name, message: `${f.label} is too long` });
        else if (literal && /\{\{|\}\}/.test(text)) problems.push({ field: f.name, message: `${f.label} must be written out: it cannot hold a {{ }} placeholder` });
        else if (f.type === 'email') {
            const addresses = text.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
            if (!addresses.length || addresses.length > 5 || addresses.some((a) => !/^[^\s@{}<>,;]+@[^\s@{}<>,;]+\.[^\s@{}<>,;]+$/.test(a))) problems.push({ field: f.name, message: `${f.label} must be one to five email addresses` });
            else values[f.name] = addresses.join(', ');
        } else if (f.type === 'url' && !/^https:\/\/[^\s]+$/.test(text)) problems.push({ field: f.name, message: `${f.label} must be an https address` });
        else if (f.type === 'select' && !f.options?.includes(text)) problems.push({ field: f.name, message: `${f.label} must be one of ${f.options!.join(', ')}` });
        else values[f.name] = text;
    }
    return { values, problems };
}

const WORDS: Record<string, string> = { pagePath: 'the page', pageTitle: 'the page', actionName: 'the button', path: 'the address', error: 'the error', formName: 'the form', submissionId: 'the entry', siteName: 'the site', status: 'the status', referrer: 'the referring page' };

/** A text with its `{{ … }}` placeholders written as words ("the page", "the visitor's name"): what a person reads in a sentence. */
export function plainText(text: string): string {
    return text.replace(/\{\{\s*([^}]*?)\s*\}\}/g, (_m, expr: string) => {
        const field = /^trigger\.data\.fields\.([A-Za-z0-9_]+)/.exec(expr) ?? /^trigger\.data\.data\.([A-Za-z0-9_]+)/.exec(expr);
        if (field) return `the ${field[1].replace(/_/g, ' ')}`;
        const last = /([A-Za-z0-9_]+)\s*$/.exec(expr)?.[1] ?? '';
        return WORDS[last] ?? 'something';
    });
}

const EVENT_LABELS: Record<string, string> = {
    'site:published': 'The site is published',
    'site:page-published': 'A page is published',
    'site:page-saved': 'A page is saved',
    'site:page-unpublished': 'A page is taken offline',
    'site:publish-failed': 'Publishing fails',
    'site:page-not-found': 'A page is not found',
    'site:media-added': 'A file is added',
    'site:form-submitted': 'A form is submitted',
    'site:submission-status-changed': 'An entry changes status',
    'site:action-pressed': 'A button is pressed',
    'site:theme-applied': 'A theme is applied',
    'site:theme-installed': 'A theme is installed',
    'site:theme-removed': 'A theme is removed',
    'site:address-changed': 'The address of the site changes',
};

/** The words for an event of the site (other events: the event's own name). */
export const eventLabel = (event: string): string => EVENT_LABELS[event] ?? event;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A cron expression in words for the usual shapes ("Every Monday at 03:00"); anything else: "On a schedule (…)". */
export function humanSchedule(cron: string): string {
    const f = cron.trim().split(/\s+/);
    const two = (n: string) => n.padStart(2, '0');
    if (f.length === 5) {
        const [m, h, dom, mon, dow] = f;
        if (/^\d{1,2}$/.test(m) && /^\d{1,2}$/.test(h) && dom === '*' && mon === '*') {
            if (dow === '*') return `Every day at ${two(h)}:${two(m)}`;
            if (/^[0-7]$/.test(dow)) return `Every ${DAYS[Number(dow) % 7]} at ${two(h)}:${two(m)}`;
        }
        if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
        if (/^\d{1,2}$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return m === '0' ? 'Every hour' : `Every hour at minute ${m}`;
    }
    return `On a schedule (${cron})`;
}

/** The sentence the Flows tab shows for what the recipe does. */
export function recipeSentence(recipeId: string, params: Record<string, unknown>, masked = false): string {
    if (isEventRecipe(recipeId)) return recipeSentence(String(params.do ?? 'notify-me'), params, masked);
    // masked: for someone who may not read flows, the sentence says what is done and not to whom or where (no address, project, task title or flow name)
    if (masked) {
        switch (recipeId) {
            case 'email-me': return 'send an email';
            case 'notify-me': return 'notify me in the Console';
            case 'create-task': return 'create a task';
            case 'call-url': return 'call an address';
            case 'run-flow': return 'run a flow';
            default: return recipeId;
        }
    }
    const p = (name: string) => plainText(String(params[name] ?? ''));
    switch (recipeId) {
        case 'email-me': return `email ${p('to')}`;
        case 'notify-me': return 'notify me in the Console';
        case 'create-task': return `create a task "${p('title')}" in ${p('project')}`;
        case 'call-url': return `${p('method') || 'POST'} ${p('url')}`;
        case 'run-flow': return `run the flow ${p('flow')}`;
        default: return recipeId;
    }
}

export interface RecipeFlow {
    definition: { schema: 1; nodes: unknown[]; edges: unknown[]; permissions: string[]; scope: { plugin: string; id: string } };
    title: string;
}

/** The flow a recipe makes: a trigger on the event of the button (or form), the recipe's steps, an end. The permissions are the event's audience and the steps'. */
export function buildRecipeFlow(recipeId: string, values: Record<string, string>, target: RecipeTarget): RecipeFlow {
    const event = target.kind === 'event' ? EVENT_RECIPES.find((e) => e.id === recipeId)! : undefined;
    const spec = RECIPES.find((r) => r.id === (event ? values.do : recipeId))!;
    const quote = (s: string) => `'${s.replace(/'/g, "\\'")}'`;
    const filter = target.kind === 'event' ? [`data.siteId == ${quote(target.siteId)}`, ...(event!.filter ? [event!.filter] : []), ...(target.formId ? [`data.formId == ${quote(target.formId)}`] : [])].join(' && ') : target.kind === 'action' ? `data.siteId == ${quote(target.siteId)} && data.actionId == ${quote(target.actionId)}` : `data.siteId == ${quote(target.siteId)} && data.formId == ${quote(target.formId)}`;
    const trigger = { id: 'trigger', type: 'trigger.event', config: { event: target.kind === 'event' ? target.event : target.kind === 'action' ? 'site:action-pressed' : 'site:form-submitted', filter } };
    const steps = spec.steps(values, target).map((s, i) => ({ id: `step${i + 1}`, type: s.type, config: s.config }));
    const nodes = [trigger, ...steps, { id: 'done', type: 'control.end', config: {} }];
    const edges = nodes.slice(0, -1).map((n, i) => ({ id: `e${i}`, from: n.id, to: nodes[i + 1].id, port: 'out' }));
    const permissions = [event ? event.permission : target.kind === 'action' ? 'site:edit' : 'site:forms', ...spec.needs.map((n) => n.permission).filter((x): x is string => !!x)];
    return {
        definition: { schema: 1, nodes, edges, permissions: [...new Set(permissions)], scope: { plugin: 'site', id: target.siteId } },
        title: `${event ? event.label + (target.kind === 'event' && target.formName ? ` (${target.formName})` : '') : target.kind === 'action' ? target.actionName : (target as { formName: string }).formName}: ${recipeSentence(recipeId, values)}`.slice(0, 200),
    };
}
