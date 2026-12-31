import { CliCommandParameterDescriptor, col, type ICliCommandProcessor } from '@qodalis/server-abstractions';
import { SiteError, SitePermissions } from '../model';
import type { SiteService } from '../service';
import { allPages, arg, command, confirmed, group, jsonOutParam, keysHelp, need, paging, pagingParams, printJson, printList, readPairs, resolveNamed, resolveSite, structured, unchanged, yesParam, type Ctx, type Json, type KeySpec } from './helpers';
import { STATUS_TONES } from './pages';

const FORM_KEYS: KeySpec = {
    name: { field: 'name', type: 'text' },
    'submit-label': { field: 'submitLabel', type: 'text' },
    'success-message': { field: 'successMessage', type: 'text' },
    'error-message': { field: 'errorMessage', type: 'text' },
    'consent-label': { field: 'consentLabel', type: 'text' },
    notify: { field: 'notify', type: 'bool' },
    moderation: { field: 'moderation', type: 'bool' },
    'retention-days': { field: 'retentionDays', type: 'int' },
    'public-fields': { field: 'publicFields', type: 'list' },
};
const FORM_BODY_KEYS = ['name', 'fields', 'submitLabel', 'successMessage', 'errorMessage', 'consentLabel', 'notify', 'moderation', 'retentionDays', 'publicFields'] as const;

const target = (c: Ctx, ref: string): Promise<Json> => {
    const s = c.service;
    return resolveNamed(c, ref, 'form', (id, q) => s.listForms(id, q), (id) => s.getForm(id));
};

/** `--json`/`--file` of a form: the form object, or a bare list of fields. */
async function formInput(c: Ctx): Promise<Json> {
    const given = await structured(c);
    if (given === undefined) return {};
    if (Array.isArray(given)) return { fields: given };
    if (typeof given !== 'object' || given === null) throw new SiteError('the value must be a JSON object or a list of fields', 400, 'json');
    return given as Json;
}

export function formCommands(service: SiteService): ICliCommandProcessor[] {
    const list = command(service, {
        command: 'list',
        mark: 'read',
        description: 'Lists the forms of a site with their submission counts',
        usage: 'site forms list <site> [--page n --size n] [--json]',
        example: 'site forms list shop',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam, ...pagingParams],
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site forms list <site>'));
            printList(c, await service.listForms(site.id, paging(c).query), 'No forms.', [col.code('Id'), col.text('Name'), col.number('Fields'), col.number('Submissions'), col.number('New')], (f: any) => [f.id, f.name, f.fields.length, f.submissionCount, f.newCount], (f: any) => `site forms submissions ${f.id}`);
        },
    });
    const show = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows a form (id or <site>:<name>); with --json what `forms set --json` accepts',
        usage: 'site forms show <form> [--json]',
        example: 'site forms show shop:Contact --json',
        permission: SitePermissions.Read,
        parameters: [jsonOutParam],
        async run(c) {
            const form = await target(c, need(c, 0, 'site forms show <form>'));
            if (c.wantsJson) return void printJson(c, form);
            c.out.keyValue({ Id: form.id, Name: form.name, 'Submit label': form.submitLabel, Notify: form.notify, 'Retention (days)': form.retentionDays || 'forever', 'Public fields': form.publicFields.join(', ') || '-', Submissions: `${form.submissionCount} (${form.newCount} new)` });
            c.out.table(form.fields.map((f: any) => [f.name, f.label, f.type, f.required, (f.options ?? []).join(', ')]), [col.code('Field'), col.text('Label'), col.text('Type'), col.text('Required'), col.text('Options')]);
        },
    });
    const create = command(service, {
        command: 'create',
        description: `Creates a form (needs site:edit); the fields come from --json/--file (a list of fields, or the form); ${keysHelp(FORM_KEYS)}`,
        usage: 'site forms create <site> <name> --json <fields> | --file <path> [key=value...]',
        example: 'site forms create shop Contact --json \'[{"name":"email","label":"Email","type":"email","required":true}]\'',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const site = await resolveSite(c, need(c, 0, 'site forms create <site> <name> --json <fields>'));
            const body: Json = { ...(await formInput(c)), ...(await readPairs(c, FORM_KEYS)) };
            if (c.plain[1] && body.name === undefined) body.name = c.plain[1];
            const form = (await service.createForm(site.id, body, c.caller)) as Json;
            c.out.success(`Form "${form.name}" created (${form.id}) with ${form.fields.length} field(s).`);
        },
    });
    const set = command(service, {
        command: 'set',
        description: `Changes a form (needs site:edit); ${keysHelp(FORM_KEYS)}; or --json/--file (what show --json prints)`,
        usage: 'site forms set <form> [key=value...] [--json <text> | --file <path>]',
        example: 'site forms set shop:Contact submit-label=Send notify=true',
        permission: SitePermissions.Edit,
        input: true,
        async run(c) {
            const form = await target(c, need(c, 0, 'site forms set <form> key=value...'));
            const body: Json = { ...(await formInput(c)), ...(await readPairs(c, FORM_KEYS)) };
            if (!Object.keys(body).length) throw new SiteError(`nothing to change: give key=value words (${Object.keys(FORM_KEYS).join(', ')}) or --json`, 400, undefined, 'usage');
            if (unchanged(body, form, FORM_BODY_KEYS)) return void c.out.info('No change.');
            const saved = (await service.updateForm(form.id, body, c.caller)) as Json;
            c.out.success(`Form "${saved.name}" saved.`);
        },
    });
    const rm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes a form with its submissions (refused while a page or part shows it)',
        usage: 'site forms rm <form> --yes',
        example: 'site forms rm shop:Contact --yes',
        permission: SitePermissions.Edit,
        parameters: [yesParam],
        async run(c) {
            const form = await target(c, need(c, 0, 'site forms rm <form> --yes'));
            if (!confirmed(c, `delete the form "${form.name}" with its ${form.submissionCount} submission(s)`)) return 1;
            await service.deleteForm(form.id, c.caller);
            c.out.success(`Form "${form.name}" deleted.`);
        },
    });
    const submissions = command(service, {
        command: 'submissions',
        mark: 'read',
        description: 'Lists the submissions of a form, newest first (needs site:forms)',
        usage: 'site forms submissions <form> [--status new|read|spam|approved] [--page n --size n] [--json]',
        example: 'site forms submissions shop:Contact --status new',
        permission: SitePermissions.Forms,
        parameters: [new CliCommandParameterDescriptor('status', 'new, read, spam or approved', false, 'string'), jsonOutParam, ...pagingParams],
        async run(c) {
            const form = await target(c, need(c, 0, 'site forms submissions <form>'));
            const status = arg(c, 'status');
            const result = await service.listSubmissions(form.id, { ...paging(c).query, ...(status ? { status } : {}) }, c.caller);
            printList(c, result, 'No submissions.', [col.code('Id'), col.datetime('Received'), col.status('Status', STATUS_TONES), col.code('Page'), col.text('Data')], (s: any) => [s.id, s.createdAt, s.status, s.pagePath, Object.entries(s.data).map(([k, x]) => `${k}=${String(x)}`).join('; ').slice(0, 120)], (s: any) => `site forms submission show ${form.id} ${s.id}`);
        },
    });
    const subShow = command(service, {
        command: 'show',
        mark: 'read',
        description: 'Shows one submission of a form (needs site:forms)',
        usage: 'site forms submission show <form> <submission> [--json]',
        example: 'site forms submission show shop:Contact 01H...',
        permission: SitePermissions.Forms,
        parameters: [jsonOutParam],
        async run(c) {
            const form = await target(c, need(c, 0, 'site forms submission show <form> <submission>'));
            const id = need(c, 1, 'site forms submission show <form> <submission>');
            const all = await allPages((query) => service.listSubmissions(form.id, query, c.caller));
            const found = (all as Json[]).find((s) => s.id === id);
            if (!found) throw new SiteError(`submission not found: ${id}`, 404);
            if (c.wantsJson) return void printJson(c, found);
            c.out.keyValue({ Id: found.id, Received: found.createdAt, Status: found.status, Page: found.pagePath, ...Object.fromEntries(Object.entries(found.data).map(([k, v]) => [k, String(v)])) });
        },
    });
    const subMark = command(service, {
        command: 'mark',
        description: 'Sets the status of submissions: new, read, approved, rejected, spam or done (approved ones are shown by a form with moderation; needs site:forms)',
        usage: 'site forms submission mark <status> <submission>...',
        example: 'site forms submission mark read 01H...',
        permission: SitePermissions.Forms,
        async run(c) {
            const status = need(c, 0, 'site forms submission mark <status> <submission>...');
            const ids = c.plain.slice(1);
            if (!ids.length) throw new SiteError('usage: site forms submission mark <status> <submission>...', 400, undefined, 'usage');
            for (const id of ids) await service.updateSubmission(id, { status }, c.caller);
            c.out.success(`${ids.length} submission(s) marked ${status}.`);
        },
    });
    const bulk = (name: string, status: string, text: string) =>
        command(service, {
            command: name,
            description: `${text} (needs site:forms)`,
            usage: `site forms submission ${name} <submission>...`,
            example: `site forms submission ${name} 01H...`,
            permission: SitePermissions.Forms,
            async run(c) {
                if (!c.plain.length) throw new SiteError(`usage: site forms submission ${name} <submission>...`, 400, undefined, 'usage');
                for (const id of c.plain) await service.updateSubmission(id, { status }, c.caller);
                c.out.success(`${c.plain.length} submission(s) ${status}.`);
            },
        });
    const subApprove = bulk('approve', 'approved', 'Approves submissions: a form with moderation then shows them in its public lists');
    const subReject = bulk('reject', 'rejected', 'Rejects submissions: they are never shown');
    const subRm = command(service, {
        command: 'rm',
        mark: 'destructive',
        description: 'Deletes submissions (needs site:forms)',
        usage: 'site forms submission rm <submission>... --yes',
        example: 'site forms submission rm 01H... --yes',
        permission: SitePermissions.Forms,
        parameters: [yesParam],
        async run(c) {
            if (!c.plain.length) throw new SiteError('usage: site forms submission rm <submission>... --yes', 400, undefined, 'usage');
            if (!confirmed(c, `delete ${c.plain.length} submission(s)`)) return 1;
            for (const id of c.plain) await service.deleteSubmission(id, c.caller);
            c.out.success(`Deleted ${c.plain.length} submission(s).`);
        },
    });
    const exportCsv = command(service, {
        command: 'export',
        mark: 'read',
        description: 'Prints the submissions of a form as CSV (needs site:forms)',
        usage: 'site forms export <form>',
        example: 'site forms export shop:Contact',
        permission: SitePermissions.Forms,
        async run(c) {
            const form = await target(c, need(c, 0, 'site forms export <form>'));
            c.out.text(await service.exportSubmissions(form.id, c.caller));
        },
    });
    return [list, show, create, set, rm, submissions, group('submission', 'One submission: show, mark, approve, reject, rm', [subShow, subMark, subApprove, subReject, subRm]), exportCsv];
}

export const formsGroup = (service: SiteService): ICliCommandProcessor => {
    const subs = formCommands(service);
    return group('forms', 'Forms: list, show, create, set, rm, submissions, submission, export', subs, { fallback: subs[0], example: 'site forms list shop' });
};
