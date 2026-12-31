/**
 * The visitor-to-flow interactions of the demo site Harbor (at `/`): four forms on four pages in the main menu, and the site flows they start. Everything is made
 * once, as ordinary records (the Console edits them; a record that exists is left alone), after the site, flows, tasks and users plugins are ready.
 *
 *   Contact     topic sales | support | other | break  -> sales: captured email + task; support: urgent task; other: notification; break: fails on purpose
 *   Newsletter  email + consent                          -> waits one minute, then a captured welcome email (a timed step)
 *   Guestbook   moderated                                -> an approval task in DEMO; the flow waits for a person: Done shows the entry, Cancelled hides it
 *   Quote       product (select), seats (number)         -> computes an estimate, writes it into the request (a field a flow sets), captured email with it; the request is listed on the page once approved
 *   Request a callback (a button on its own page, no form): a task in DEMO (made from the create-task recipe) and a captured email (a flow of its own on the same press)
 *   Page published -> a notification and the site text `announcement` (the banner of the home page shows it)
 *   Without a visitor: a page published -> notification; the site published -> an HTTP call to an allowed host; every Monday -> publish again.
 */
import type { SiteCaller } from '@qodalis/server-plugin-site';

interface Deps {
    sitePlugin: any;
    flowsPlugin: any;
    tasksPlugin: any;
    flowsCaller: unknown;
    siteCaller: SiteCaller;
}

type Block = { id: string; type: string; settings: Record<string, unknown> };
const doc = (...blocks: Block[]) => ({ version: 1, blocks });
const heading = (id: string, text: string): Block => ({ id, type: 'heading', settings: { text, level: '2', align: 'left' } });
const text = (id: string, body: string): Block => ({ id, type: 'richText', settings: { body, align: 'left', width: 'normal' } });

export async function seedSiteInteractions({ sitePlugin, flowsPlugin, tasksPlugin, flowsCaller, siteCaller }: Deps): Promise<void> {
    const service = sitePlugin.service;
    const site = (await sitePlugin.store.listSites()).find((x: { pathPrefix: string }) => x.pathPrefix === '' || x.pathPrefix === '/site');
    if (!site) return;
    const forms = (await service.listForms(site.id, { size: 100 })).items as Array<{ id: string; name: string }>;
    const formOf = async (name: string, body: Record<string, unknown>) => forms.find((f) => f.name === name) ?? (await service.createForm(site.id, { name, ...body }, siteCaller));
    const field = (name: string, label: string, type: string, extra: Record<string, unknown> = {}) => ({ name, label, type, required: true, ...extra });

    // The data set (a table of the demo database) and the forms
    // (a server without the data explorer has no data sets: the rest is still made)
    try {
        if (!((await service.listDatasets({ size: 100 }, siteCaller)).items as Array<{ id: string }>).some((d) => d.id === 'customers')) {
            await service.createDataset(
                { id: 'customers', name: 'Customers', source: 'demo-sqlite', query: 'SELECT id, name, country, plan FROM customers ORDER BY name', keyField: 'id', fields: [{ name: 'id', type: 'number' }, { name: 'name', type: 'text' }, { name: 'country', type: 'text' }, { name: 'plan', type: 'text' }] },
                siteCaller,
            );
        }
    } catch (err) {
        console.warn(`demo: the customers data set was not made: ${String(err)}`);
    }
    const contact = await formOf('Contact', {
        fields: [field('name', 'Name', 'text'), field('email', 'Email', 'email'), field('topic', 'Topic', 'select', { options: ['sales', 'support', 'other', 'break'] }), field('message', 'Message', 'textarea')],
        consentLabel: 'I agree that Harbor may answer me by email.',
        submitLabel: 'Send message',
        successMessage: 'Thank you, we will answer within one working day.',
    });
    const newsletter = await formOf('Newsletter', { fields: [field('email', 'Email', 'email')], consentLabel: 'Send me the Harbor newsletter.', submitLabel: 'Subscribe', successMessage: 'Subscribed. A welcome email follows in about a minute.' });
    const guestbook = await formOf('Guestbook', { fields: [field('who', 'Name', 'text'), field('message', 'Message', 'textarea', { required: false })], publicFields: ['who', 'message'], submitLabel: 'Sign the guestbook', successMessage: 'Thank you. A person reads every entry before it shows.' });
    const quote = await formOf('Quote request', {
        fields: [field('name', 'Name', 'text'), field('email', 'Email', 'email'), field('product', 'Plan', 'select', { options: ['starter', 'pro', 'enterprise'] }), field('seats', 'Seats', 'number'), { name: 'estimate', label: 'Estimate', type: 'text', setByFlow: true }],
        publicFields: ['product', 'estimate'],
        submitLabel: 'Ask for a quote',
        successMessage: 'Thank you. The estimate is on its way by email.',
    });

    // A quote form of an earlier demo database has no field the flow can write the estimate into
    const quoteForm = (await service.getForm(quote.id)) as { fields: Array<{ name: string }>; publicFields: string[] };
    if (!quoteForm.fields.some((f) => f.name === 'estimate')) {
        await service.updateForm(quote.id, { fields: [...quoteForm.fields, { name: 'estimate', label: 'Estimate', type: 'text', setByFlow: true }], publicFields: ['product', 'estimate'] }, siteCaller);
    }

    // The collections a page may list: the answers of the guestbook and of the quote form (and the customers data set when there is one)
    let hasDataset = false;
    try {
        hasDataset = ((await service.listDatasets({ size: 100 }, siteCaller)).items as Array<{ id: string }>).some((d) => d.id === 'customers');
    } catch {
        // no data explorer
    }
    const wanted = [`forms/${guestbook.id.toLowerCase()}`, `forms/${quote.id.toLowerCase()}`, ...(hasDataset ? ['datasets/customers'] : [])];
    const fresh = await service.getSite(site.id);
    if (wanted.some((c) => !(fresh.dataCollections as string[]).includes(c))) {
        await service.updateSite(site.id, { dataCollections: [...new Set([...fresh.dataCollections, ...wanted])], revision: fresh.revision }, siteCaller);
    }

    // The button "Request a callback": an action made from the recipe `create-task` (the flow is a member of DEMO); a second flow below mails the capture inbox on the same press
    const CALLBACK_NAME = 'Request a callback';
    let CALLBACK = '';
    let callbackFlowId: string | undefined;
    try {
        // A recipe that makes tasks adds its flow to the project's members, and a project needs an admin to be edited: DEMO was made by the system without one
        const demoProject = await tasksPlugin.store.getProject({ key: 'DEMO' });
        if (demoProject) {
            const members = await tasksPlugin.store.getMembers(demoProject.id);
            if (!members.some((m: { kind: string; role: string }) => m.kind !== 'flow' && m.role === 'admin')) {
                await tasksPlugin.store.replaceMembers(demoProject.id, [...members, { projectId: demoProject.id, kind: 'group', subjectId: 'admins', role: 'admin' }], new Date().toISOString());
            }
        }
        const existingCallback = ((await service.actions.list(site.id, { size: 100 }, siteCaller)).items as Array<{ id: string; name: string; flowId: string | null }>).find((a) => a.name === CALLBACK_NAME);
        if (!existingCallback) {
            const made = await service.actions.fromRecipe(site.id, { recipe: 'create-task', params: { project: 'DEMO', title: 'Call back a visitor of {{ trigger.data.pagePath }}' }, target: { kind: 'button', pageId: site.homePageId, blockId: 'callback', field: 'primaryLink' }, name: CALLBACK_NAME, success: { type: 'message', text: 'Thank you: we will call you back.' }, failure: 'We could not take your request. Please write to us instead.' }, siteCaller);
            callbackFlowId = made.flow.id;
            CALLBACK = made.action.id;
        } else {
            callbackFlowId = existingCallback.flowId ?? undefined;
            CALLBACK = existingCallback.id;
        }
    } catch (err) {
        console.warn(`demo: the callback action was not made: ${(err as { message?: string }).message ?? String(err)}`);
    }

    // The callback button also on the hero of the landing page (its second button), and a button on every row of the blog list that starts a notification with the row's title
    try {
        const allPages = await sitePlugin.store.listPages(site.id);
        const bySlug = (slug: string) => allPages.find((p: { slug: string; parentId: string }) => p.slug === slug && p.parentId === '');
        const toPublish: string[] = [];
        const landing = bySlug('landing');
        if (landing && JSON.stringify(landing.document).includes('"id":"landing-hero"') && !JSON.stringify(landing.document).includes('"actionId"') && callbackFlowId) {
            await service.editBlocks({ pageId: landing.id }, { 'landing-hero': { secondaryLabel: 'Request a callback', secondaryLink: { type: 'action', actionId: CALLBACK } } }, siteCaller);
            toPublish.push(landing.id);
        }
        const blog = bySlug('blog');
        const NOTIFY_NAME = 'Notify me about posts like this';
        if (blog && JSON.stringify(blog.document).includes('"id":"blog-list"') && !JSON.stringify(blog.document).includes('"rowAction"')) {
            let notify = ((await service.actions.list(site.id, { size: 100 }, siteCaller)).items as Array<{ id: string; name: string }>).find((a) => a.name === NOTIFY_NAME);
            if (!notify) {
                const made = await service.actions.fromRecipe(site.id, { recipe: 'notify-me', params: { message: 'A visitor wants to hear about posts like "{{ trigger.data.fields.post }}".' }, target: { kind: 'button', pageId: blog.id, blockId: 'blog-list', field: 'rowAction' }, name: NOTIFY_NAME, success: { type: 'message', text: 'Noted: we will tell you.' } }, siteCaller);
                notify = made.action;
                await service.actions.put(site.id, made.action.id, { ...made.action, fields: [{ name: 'post', type: 'text', maxLength: 200 }] }, siteCaller);
            }
            await service.editBlocks({ pageId: blog.id }, { 'blog-list': { rowActionLabel: NOTIFY_NAME, rowAction: { type: 'action', actionId: notify!.id, values: { post: { from: 'row', field: 'title' } } } } }, siteCaller);
            toPublish.push(blog.id);
        }
        if (toPublish.length) await service.publish(site.id, { publish: toPublish, note: 'Callback and notify buttons' }, siteCaller);
    } catch (err) {
        console.warn(`demo: the landing and blog buttons were not made: ${(err as { message?: string }).message ?? String(err)}`);
    }

    // The pages, in the main menu
    const pages = await sitePlugin.store.listPages(site.id);
    const made: string[] = [];
    const pageFor = async (slug: string, title: string, blocks: Block[]) => {
        const found = pages.find((p: { slug: string; parentId: string }) => p.slug === slug && p.parentId === '');
        if (found) return found;
        let page;
        try {
            page = await service.createPage(site.id, { title, slug, document: doc(...blocks) }, siteCaller);
        } catch (err) {
            throw new Error(`${slug}: ${String(err)} ${JSON.stringify((err as { extra?: unknown }).extra ?? '')}`);
        }
        made.push(page.id);
        return page;
    };
    const pageContact = await pageFor('contact', 'Contact', [
        heading('t', 'Contact'),
        text('what', '**Try it.** Pick a topic and send the form. *sales*: an email in the capture inbox (Console, Messaging, Captured) and a task in the project DEMO. *support*: an urgent task in DEMO. *other*: a notification in the Console bell. *break*: the flow fails on purpose, see the red run in Flows, Runs.'),
        { id: 'f', type: 'form', settings: { form: contact.id, title: 'Write to us' } },
    ]);
    const pageNews = await pageFor('newsletter', 'Newsletter', [
        heading('t', 'Newsletter'),
        text('what', '**Try it.** Subscribe: the flow waits one minute (Flows, Runs shows it waiting) and then sends a welcome email to the capture inbox (Messaging, Captured).'),
        { id: 'f', type: 'form', settings: { form: newsletter.id, title: 'Subscribe' } },
    ]);
    const guestSettings = { collection: `forms/${guestbook.id.toLowerCase()}`, heading: 'Guestbook', layout: 'list', titleField: 'who', textField: 'message', sortField: 'createdAt', sortDir: 'desc', size: 10, emptyText: 'No messages yet.' };
    const guestBlocks = [heading('t', 'Guestbook'), text('what', '**Try it.** Sign the guestbook: the flow opens an approval task in DEMO and waits. Move it to *Done* and the entry shows below; move it to *Cancelled* and it never does.'), { id: 'f', type: 'form', settings: { form: guestbook.id, title: 'Sign the guestbook' } }, { id: 'list', type: 'data-list', settings: guestSettings }];
    const pageGuest = await pageFor('guestbook', 'Guestbook', guestBlocks);
    // The guestbook page of an earlier demo database only lists the entries: it gets the form and the text, and is published again
    if (!made.includes(pageGuest.id) && !JSON.stringify(pageGuest.document).includes('"type":"form"')) {
        const updated = await service.updatePage(pageGuest.id, { revision: pageGuest.revision, document: doc(...guestBlocks) }, siteCaller);
        await service.publish(site.id, { publish: [updated.id], note: 'Guestbook form' }, siteCaller);
    }
    const quoteSettings = { collection: `forms/${quote.id.toLowerCase()}`, heading: 'Recent quote requests', layout: 'list', titleField: 'product', textField: 'estimate', sortField: 'createdAt', sortDir: 'desc', size: 5, emptyText: 'No requests yet.' };
    const callbackBlocks: Block[] = [heading('t', 'Request a callback'), text('what', '**Try it.** Press the button: it starts a flow (the action *Request a callback*), which makes a task in DEMO and a second flow mails the capture inbox. No form: the button is a small form of its own, with a hidden check against robots.'), { id: 'cb', type: 'hero', settings: { title: 'Want us to call you?', primaryLabel: 'Request a callback', primaryLink: { type: 'action', actionId: CALLBACK } } }];
    const hasCallback = ((await service.actions.list(site.id, { size: 100 }, siteCaller)).items as Array<{ id: string }>).some((a) => a.id === CALLBACK);
    const pageCallback = hasCallback ? await pageFor('callback', 'Callback', callbackBlocks) : undefined;
    const pageQuote = await pageFor('quote', 'Quote', [heading('t', 'Quote'), text('what', '**Try it.** Ask for a quote: the flow computes an estimate from the plan and the seats and emails it to the capture inbox (Messaging, Captured), writes it into the request and marks the request approved, so that it appears in the list below with its estimate.'), { id: 'f', type: 'form', settings: { form: quote.id, title: 'Ask for a quote' } }, { id: 'list', type: 'data-list', settings: quoteSettings }]);
    // A page of an older demo database that exists but shows no list of its form
    if (made.length || !pages.some((p: { slug: string }) => p.slug === 'quote')) {
        const menu = (await service.listMenus(site.id, { size: 100 })).items.find((m: { name: string }) => m.name === 'Main');
        if (menu) {
            const present = new Set(menu.items.map((i: { link?: unknown }) => (i.link as { pageId?: string } | undefined)?.pageId));
            const add = [pageContact, pageNews, pageGuest, pageQuote, ...(pageCallback ? [pageCallback] : [])].filter((p) => !present.has(p.id)).map((p) => ({ label: p.title, link: { type: 'page', pageId: p.id } }));
            if (add.length) await service.updateMenu(menu.id, { items: [...menu.items, ...add] }, siteCaller);
        }
        if (made.length) await service.publish(site.id, { publish: [site.homePageId, ...made], note: 'Contact, newsletter, guestbook and quote pages of the demo' }, siteCaller);
    }

    // The announcement bar: the banner of the home page shows the site text `announcement`, which a flow changes
    if (!(site.texts && 'announcement' in site.texts)) await service.setText(site.id, 'announcement', { value: 'Harbor 4 is here: shared drafts and a calmer inbox.' }, siteCaller);
    const homePage = (await sitePlugin.store.getPage(site.homePageId))!;
    if (JSON.stringify(homePage.document).includes('"id":"home-banner"') && !JSON.stringify(homePage.document).includes('"bind"')) {
        await service.editBlocks({ pageId: homePage.id }, { 'home-banner': { text: { bind: { text: 'announcement' } } } }, siteCaller);
        await service.publish(site.id, { publish: [homePage.id], note: 'The banner shows the announcement' }, siteCaller);
    }

    // The flows
    const q = (id: string) => `'${id}'`;
    const when = (form?: { id: string }) => `data.siteId == ${q(site.id)}${form ? ` && data.formId == ${q(form.id)}` : ''}`;
    const submitted = (form: { id: string }) => ({ id: 'trigger', type: 'trigger.event', config: { event: 'site:form-submitted', filter: when(form) } });
    const edge = (from: string, to: string, port = 'out') => ({ id: `${from}-${to}-${port}`.replace(/[^a-z0-9-]/gi, '-'), from, to, port });
    const end = { id: 'done', type: 'control.end', config: {} };
    const d = '{{ trigger.data.data.';
    const demoFlows: Array<{ name: string; title: string; description: string; permissions: string[]; nodes: unknown[]; edges: unknown[]; tasks?: boolean }> = [
        {
            name: 'site-demo-contact',
            title: 'Contact form: route by topic',
            description: 'Sales: captured email and a task in DEMO. Support: an urgent task. Other: a Console notification. Break: fails on purpose.',
            permissions: ['site:forms', 'messaging:send', 'tasks:use'],
            tasks: true,
            nodes: [
                submitted(contact),
                { id: 'topic', type: 'control.switch', config: { value: 'trigger.data.data.topic', cases: ['sales', 'support', 'break'] } },
                { id: 'email_sales', type: 'messaging.send', config: { channel: 'email', to: 'sales@harbor.example', subject: `New sales message from ${d}name }}`, body: `${d}name }} <${d}email }}> wrote:\n\n${d}message }}` } },
                { id: 'task_sales', type: 'tasks.create', config: { project: 'DEMO', title: `Answer ${d}name }} (sales)`, description: `${d}message }}\n\nFrom ${d}email }}`, priority: 'medium' } },
                { id: 'task_support', type: 'tasks.create', config: { project: 'DEMO', title: `Support: ${d}name }}`, description: `${d}message }}\n\nFrom ${d}email }}`, priority: 'high' } },
                { id: 'tell', type: 'action.notify', config: { severity: 'info', title: `Contact message from ${d}name }}`, message: `${d}message }}`, requiredPermission: 'admin:access' } },
                { id: 'boom', type: 'control.fail', config: { message: 'The topic "break" fails on purpose: this run is meant to show a failed run.' } },
                end,
            ],
            edges: [edge('trigger', 'topic'), edge('topic', 'email_sales', 'case:sales'), edge('email_sales', 'task_sales'), edge('task_sales', 'done'), edge('topic', 'task_support', 'case:support'), edge('task_support', 'done'), edge('topic', 'boom', 'case:break'), edge('topic', 'tell', 'default'), edge('tell', 'done')],
        },
        {
            name: 'site-demo-newsletter',
            title: 'Newsletter: welcome email after a minute',
            description: 'Waits one minute, then sends a welcome email through the capture provider.',
            permissions: ['site:forms', 'messaging:send'],
            nodes: [
                submitted(newsletter),
                { id: 'wait', type: 'control.wait', config: { duration: '1m' } },
                { id: 'welcome', type: 'messaging.send', config: { channel: 'email', to: `${d}email }}`, subject: 'Welcome to the Harbor newsletter', body: 'Thank you for subscribing. This is the welcome email of the demo flow.' } },
                end,
            ],
            edges: [edge('trigger', 'wait'), edge('wait', 'welcome'), edge('welcome', 'done')],
        },
        {
            name: 'site-demo-guestbook',
            title: 'Guestbook: a person approves',
            description: 'Opens an approval task in DEMO and waits. Done approves the entry (it shows on the page); Cancelled rejects it.',
            permissions: ['site:forms', 'tasks:use'],
            tasks: true,
            nodes: [
                submitted(guestbook),
                { id: 'ask', type: 'tasks.create', config: { project: 'DEMO', title: `Approve guestbook entry from ${d}who }}`, description: `${d}message }}\n\nMove to Done to show it, to Cancelled to hide it.`, priority: 'low' } },
                { id: 'wait', type: 'tasks.wait', config: { ref: '{{ steps.ask.output.ref }}', category: 'done', timeout: '7d' } },
                { id: 'verdict', type: 'control.if', config: { condition: "steps.wait.output.status.name == 'Done'" } },
                { id: 'show', type: 'site.submission.set_status', config: { submission: '{{ trigger.data.submissionId }}', status: 'approved' } },
                { id: 'hide', type: 'site.submission.set_status', config: { submission: '{{ trigger.data.submissionId }}', status: 'rejected' } },
                end,
            ],
            edges: [edge('trigger', 'ask'), edge('ask', 'wait'), edge('wait', 'verdict'), edge('wait', 'hide', 'timeout'), edge('wait', 'hide', 'deleted'), edge('verdict', 'show', 'true'), edge('verdict', 'hide', 'false'), edge('show', 'done'), edge('hide', 'done')],
        },
        {
            name: 'site-demo-quote',
            title: 'Quote request: compute an estimate',
            description: 'Price per seat by plan (9, 29, 79) times the seats; the estimate goes by email and into the request, which is approved so the page lists it.',
            permissions: ['site:forms', 'messaging:send'],
            nodes: [
                submitted(quote),
                { id: 'price', type: 'control.set', config: { values: { estimate: "{{ (trigger.data.data.product == 'enterprise' ? 79 : trigger.data.data.product == 'pro' ? 29 : 9) * number(trigger.data.data.seats) }}" } } },
                { id: 'email', type: 'messaging.send', config: { channel: 'email', to: `${d}email }}`, subject: 'Your Harbor quote', body: `Hello ${d}name }}, ${d}seats }} seats on the ${d}product }} plan: {{ vars.estimate }} EUR per month.` } },
                { id: 'write', type: 'site.submission.update', config: { submission: '{{ trigger.data.submissionId }}', values: { estimate: '{{ vars.estimate }} EUR per month' } } },
                { id: 'list', type: 'site.submission.set_status', config: { submission: '{{ trigger.data.submissionId }}', status: 'approved' } },
                end,
            ],
            edges: [edge('trigger', 'price'), edge('price', 'email'), edge('email', 'write'), edge('write', 'list'), edge('list', 'done')],
        },
        {
            name: 'site-demo-published',
            title: 'Page published: notify and announce',
            description: 'When a page is published, everyone with admin:access gets a notification, and the announcement bar of the home page (the site text `announcement`) names the page.',
            permissions: ['site:read', 'site:edit'],
            nodes: [
                { id: 'trigger', type: 'trigger.event', config: { event: 'site:page-published', filter: when() } },
                { id: 'tell', type: 'action.notify', config: { severity: 'info', title: 'Page published: {{ trigger.data.title }}', message: '{{ trigger.data.path }} is live (revision {{ trigger.data.revision }}).', requiredPermission: 'admin:access' } },
                { id: 'announce', type: 'site.setting.set', config: { site: site.id, name: 'announcement', value: 'New on the site: {{ trigger.data.title }}' } },
                end,
            ],
            edges: [edge('trigger', 'tell'), edge('tell', 'announce'), edge('announce', 'done')],
        },
        {
            name: 'site-demo-site-published',
            title: 'Site published: call a web address',
            description: 'When the site is published, an HTTP request goes to an allowed demo host (Open-Meteo); the run shows the answer.',
            permissions: ['site:read', 'http:request'],
            nodes: [
                { id: 'trigger', type: 'trigger.event', config: { event: 'site:published', filter: when() } },
                { id: 'call', type: 'action.http', config: { url: 'https://api.open-meteo.com/v1/forecast?latitude=44.43&longitude=26.1&current_weather=true', method: 'GET' } },
                end,
            ],
            edges: [edge('trigger', 'call'), edge('call', 'done')],
        },
        {
            name: 'site-demo-rebuild',
            title: 'Rebuild the site every Monday',
            description: 'Every Monday at 03:00 the site is published again, so data lists are fresh. Run it now from the flow.',
            permissions: ['site:publish'],
            nodes: [{ id: 'trigger', type: 'trigger.schedule', config: { cron: '0 3 * * 1' } }, { id: 'publish', type: 'site.publish', config: { site: site.id, note: 'Weekly rebuild' } }, end],
            edges: [edge('trigger', 'publish'), edge('publish', 'done')],
        },
    ];
    demoFlows.push({
        name: 'site-demo-callback-email',
        title: 'Request a callback: a captured email',
        description: 'The same press as the callback task: mails the capture inbox that somebody asked for a call.',
        permissions: ['site:edit', 'messaging:send'],
        nodes: [
            { id: 'trigger', type: 'trigger.event', config: { event: 'site:action-pressed', filter: `data.siteId == ${q(site.id)} && data.actionId == ${q(CALLBACK)}` } },
            { id: 'email', type: 'messaging.send', config: { channel: 'email', to: 'calls@harbor.example', subject: 'Callback requested', body: 'Somebody pressed "{{ trigger.data.actionName }}" on {{ trigger.data.pagePath }}.' } },
            end,
        ],
        edges: [edge('trigger', 'email'), edge('email', 'done')],
    });
    const scope = { plugin: 'site', id: site.id };
    for (const def of demoFlows) {
      try {
        let flow = await flowsPlugin.store.getFlow(def.name);
        if (!flow) {
            const created = await flowsPlugin.service.create(flowsCaller, { name: def.name, title: def.title, description: def.description, definition: { schema: 1, nodes: def.nodes, edges: def.edges, permissions: def.permissions, scope } });
            await flowsPlugin.service.publish(flowsCaller, created.id, {}).catch((err: { message: string; details?: unknown; issues?: unknown }) => {
                throw new Error(`${def.name}: ${err.message} ${JSON.stringify(err.details ?? err.issues ?? created.issues ?? '')}`);
            });
            await flowsPlugin.service.setEnabled(flowsCaller, created.id, true);
            flow = await flowsPlugin.store.getFlow(def.name);
        }
        // A flow that makes tasks is a member of the project (a project admin may remove it)
        const project = def.tasks ? await tasksPlugin.store.getProject({ key: 'DEMO' }) : undefined;
        if (flow && project) {
            const members = await tasksPlugin.store.getMembers(project.id);
            if (!members.some((m: { kind: string; subjectId: string }) => m.kind === 'flow' && m.subjectId === flow.id)) {
                await tasksPlugin.store.replaceMembers(project.id, [...members, { projectId: project.id, kind: 'flow', subjectId: flow.id, role: 'member' }], new Date().toISOString());
            }
        }
      } catch (err) {
        // one flow that cannot be made does not stop the others: the issue list says why
        const e = err as { message?: string; details?: unknown; issues?: unknown };
        console.warn(`demo: the site flow ${def.name} was not made: ${e.message ?? String(err)} ${JSON.stringify(e.details ?? e.issues ?? '')}`);
      }
    }
}
