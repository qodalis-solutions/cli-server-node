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
    for: Array<'button' | 'form'>;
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
export type RecipeTarget = { kind: 'action'; siteId: string; actionId: string; actionName: string } | { kind: 'form'; siteId: string; formId: string; formName: string };

interface RecipeSpec {
    id: string;
    label: string;
    description: string;
    icon: string;
    for: Array<'button' | 'form'>;
    /** The step the recipe needs, its plugin, the permission the flow declares for it and the hint when it is missing. */
    needs: Array<{ plugin: string; step?: string; permission?: string; hint: string }>;
    fields: RecipeField[];
    /** The steps after the trigger, in order, as `{ type, config }`; errors are `{ field, message }`. */
    steps(params: Record<string, string>, target: RecipeTarget): Array<{ type: string; config: Record<string, unknown> }>;
}

/** The part of a template that names what happened, for the text of an email, a task or a call. */
const where = (target: RecipeTarget): string =>
    target.kind === 'action'
        ? 'The button "{{ trigger.data.actionName }}" was pressed' + '{{ trigger.data.pagePath ? " on " + trigger.data.pagePath : "" }}.'
        : `The form "${target.formName}" was submitted on {{ trigger.data.pagePath }}.`;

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
        steps: (p, t) => [{ type: 'action.notify', config: { severity: 'info', title: t.kind === 'action' ? '{{ trigger.data.actionName }}' : `Form: ${t.formName}`, message: p.message || where(t), requiredPermission: 'admin:access' } }],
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
    return RECIPES.map((r) => r.id);
}

/** The catalogue as the caller sees it: each need says whether it is installed and, with a permission, whether the caller holds it. */
export function recipeCatalogue(env: RecipeEnvironment): Recipe[] {
    return RECIPES.map((r) => ({
        id: r.id, label: r.label, description: r.description, icon: r.icon, for: [...r.for], fields: r.fields.map((f) => ({ ...f })),
        needs: [
            { plugin: 'flows', installed: env.flows, permission: 'flows:publish', allowed: env.can('flows:publish'), hint: 'Flows must be installed, and you need to be allowed to publish flows.' },
            ...r.needs.map((n): RecipeNeed => {
                const installed = env.flows && (n.step ? env.step(n.step) : true);
                return { plugin: n.plugin, installed, ...(n.permission ? { permission: n.permission, allowed: env.can(n.permission) } : {}), hint: n.hint };
            }),
        ],
    }));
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
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
        if (text.length > (f.type === 'textarea' ? 2000 : 500)) problems.push({ field: f.name, message: `${f.label} is too long` });
        else if (f.type === 'email' && !/^[^\s@{}]+@[^\s@{}]+\.[^\s@{}]+$|^\{\{[^}]+\}\}$/.test(text)) problems.push({ field: f.name, message: `${f.label} must be an email address` });
        else if (f.type === 'url' && !/^(https?:\/\/[^\s]+|\{\{[^}]+\}\}.*)$/.test(text)) problems.push({ field: f.name, message: `${f.label} must be an http or https address` });
        else if (f.type === 'select' && !f.options?.includes(text)) problems.push({ field: f.name, message: `${f.label} must be one of ${f.options!.join(', ')}` });
        else values[f.name] = text;
    }
    return { values, problems };
}

/** The sentence the Flows tab shows for what the recipe does. */
export function recipeSentence(recipeId: string, params: Record<string, unknown>): string {
    const p = (name: string) => String(params[name] ?? '');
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
    const spec = RECIPES.find((r) => r.id === recipeId)!;
    const quote = (s: string) => `'${s.replace(/'/g, "\\'")}'`;
    const filter = target.kind === 'action' ? `data.siteId == ${quote(target.siteId)} && data.actionId == ${quote(target.actionId)}` : `data.siteId == ${quote(target.siteId)} && data.formId == ${quote(target.formId)}`;
    const trigger = { id: 'trigger', type: 'trigger.event', config: { event: target.kind === 'action' ? 'site:action-pressed' : 'site:form-submitted', filter } };
    const steps = spec.steps(values, target).map((s, i) => ({ id: `step${i + 1}`, type: s.type, config: s.config }));
    const nodes = [trigger, ...steps, { id: 'done', type: 'control.end', config: {} }];
    const edges = nodes.slice(0, -1).map((n, i) => ({ id: `e${i}`, from: n.id, to: nodes[i + 1].id, port: 'out' }));
    const permissions = [target.kind === 'action' ? 'site:edit' : 'site:forms', ...spec.needs.map((n) => n.permission).filter((x): x is string => !!x)];
    return {
        definition: { schema: 1, nodes, edges, permissions: [...new Set(permissions)], scope: { plugin: 'site', id: target.siteId } },
        title: `${target.kind === 'action' ? target.actionName : target.formName}: ${recipeSentence(recipeId, values)}`.slice(0, 200),
    };
}
