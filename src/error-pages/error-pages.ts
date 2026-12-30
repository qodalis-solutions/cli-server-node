import type { Request, Response } from 'express';

/** The kinds of page the server answers itself. */
export type ErrorPageStatus = 403 | 404 | 500 | 503;
export const ERROR_PAGE_STATUSES: readonly ErrorPageStatus[] = [404, 403, 500, 503];

/** The most bytes a customized page may have. */
export const ERROR_PAGE_MAX_BYTES = 256 * 1024;

/** The Content-Security-Policy of every page: no script, ever. */
export const ERROR_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

/** Seconds a client is asked to wait on a 503. */
export const MAINTENANCE_RETRY_AFTER = 120;

/** The languages of the Qodalis Console, in the order the Console lists them. */
export const ERROR_PAGE_LANGUAGES = ['en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'pt', 'ro', 'ru', 'zh'] as const;
type Lang = (typeof ERROR_PAGE_LANGUAGES)[number];

interface Words {
    404: [title: string, text: string];
    403: [title: string, text: string];
    500: [title: string, text: string];
    503: [title: string, text: string];
    home: string;
}

const WORDS: Record<Lang, Words> = {
    en: { 404: ['Page not found', 'Nothing is served at this address.'], 403: ['No access', 'You do not have access to this page.'], 500: ['Something went wrong', 'The server could not complete the request. Try again later.'], 503: ['Maintenance', 'The server is being worked on and will be back soon.'], home: 'Go to the start page' },
    de: { 404: ['Seite nicht gefunden', 'Unter dieser Adresse wird nichts angeboten.'], 403: ['Kein Zugriff', 'Sie haben keinen Zugriff auf diese Seite.'], 500: ['Etwas ist schiefgelaufen', 'Der Server konnte die Anfrage nicht abschließen. Versuchen Sie es später erneut.'], 503: ['Wartung', 'Der Server wird gewartet und ist bald wieder erreichbar.'], home: 'Zur Startseite' },
    es: { 404: ['Página no encontrada', 'No hay nada en esta dirección.'], 403: ['Sin acceso', 'No tienes acceso a esta página.'], 500: ['Algo salió mal', 'El servidor no pudo completar la solicitud. Inténtalo de nuevo más tarde.'], 503: ['Mantenimiento', 'El servidor está en mantenimiento y volverá pronto.'], home: 'Ir a la página de inicio' },
    fr: { 404: ['Page introuvable', "Rien n'est servi à cette adresse."], 403: ['Accès refusé', "Vous n'avez pas accès à cette page."], 500: ["Une erreur s'est produite", "Le serveur n'a pas pu terminer la requête. Réessayez plus tard."], 503: ['Maintenance', 'Le serveur est en maintenance et sera bientôt de retour.'], home: "Aller à la page d'accueil" },
    it: { 404: ['Pagina non trovata', 'Non c’è nulla a questo indirizzo.'], 403: ['Nessun accesso', 'Non hai accesso a questa pagina.'], 500: ['Qualcosa è andato storto', 'Il server non ha potuto completare la richiesta. Riprova più tardi.'], 503: ['Manutenzione', 'Il server è in manutenzione e tornerà presto.'], home: 'Vai alla pagina iniziale' },
    ja: { 404: ['ページが見つかりません', 'このアドレスには何もありません。'], 403: ['アクセスできません', 'このページへのアクセス権がありません。'], 500: ['問題が発生しました', 'サーバーはリクエストを完了できませんでした。後でもう一度お試しください。'], 503: ['メンテナンス中', 'サーバーはメンテナンス中です。まもなく復旧します。'], home: 'トップページへ' },
    ko: { 404: ['페이지를 찾을 수 없습니다', '이 주소에는 제공되는 내용이 없습니다.'], 403: ['접근 권한 없음', '이 페이지에 접근할 권한이 없습니다.'], 500: ['문제가 발생했습니다', '서버가 요청을 완료하지 못했습니다. 나중에 다시 시도하세요.'], 503: ['점검 중', '서버를 점검 중입니다. 곧 다시 이용할 수 있습니다.'], home: '시작 페이지로 이동' },
    pt: { 404: ['Página não encontrada', 'Não há nada neste endereço.'], 403: ['Sem acesso', 'Você não tem acesso a esta página.'], 500: ['Algo deu errado', 'O servidor não conseguiu concluir a solicitação. Tente novamente mais tarde.'], 503: ['Manutenção', 'O servidor está em manutenção e voltará em breve.'], home: 'Ir para a página inicial' },
    ro: { 404: ['Pagina nu a fost găsită', 'Nu există nimic la această adresă.'], 403: ['Fără acces', 'Nu ai acces la această pagină.'], 500: ['Ceva nu a mers bine', 'Serverul nu a putut finaliza cererea. Încearcă din nou mai târziu.'], 503: ['Mentenanță', 'Serverul este în mentenanță și va reveni în curând.'], home: 'Mergi la pagina de start' },
    ru: { 404: ['Страница не найдена', 'По этому адресу ничего нет.'], 403: ['Нет доступа', 'У вас нет доступа к этой странице.'], 500: ['Что-то пошло не так', 'Серверу не удалось выполнить запрос. Повторите попытку позже.'], 503: ['Техническое обслуживание', 'Сервер на обслуживании и скоро снова заработает.'], home: 'На главную страницу' },
    zh: { 404: ['找不到页面', '此地址没有任何内容。'], 403: ['无权访问', '您无权访问此页面。'], 500: ['出了点问题', '服务器无法完成请求，请稍后再试。'], 503: ['维护中', '服务器正在维护，很快恢复。'], home: '前往起始页' },
};

/** The language of an `Accept-Language` value among the Console's languages (by quality, then order; the base of a region tag counts); English otherwise. */
export function pickLanguage(header: string | undefined): Lang {
    const wanted = (header ?? '')
        .split(',')
        .map((part, index) => {
            const [tag, ...params] = part.trim().split(';');
            const q = params.map((p) => /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(p)).find(Boolean);
            return { tag: tag.trim().toLowerCase(), q: q ? Number(q[1]) : 1, index };
        })
        .filter((w) => w.tag && w.tag !== '*' && w.q > 0)
        .sort((a, b) => b.q - a.q || a.index - b.index);
    for (const { tag } of wanted) {
        const base = tag.split('-')[0] as Lang;
        if ((ERROR_PAGE_LANGUAGES as readonly string[]).includes(base)) return base;
    }
    return 'en';
}

/** HTML text and attribute escaping. */
export function escapeHtml(text: string): string {
    return text.replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c]!);
}

const TOKEN = /\{\{(path|status|serverName|homeUrl)\}\}/g;

/** Fills the tokens `{{path}}`, `{{status}}`, `{{serverName}}` and `{{homeUrl}}` (escaped) in one pass, so a value is never read as a token. */
export function fillErrorPage(html: string, values: { path: string; status: number; serverName: string; homeUrl: string }): string {
    return html.replace(TOKEN, (_m, name: keyof typeof values) => escapeHtml(String(values[name])));
}

/** The built-in page of a kind, in a language, with the tokens still in it (so a host can start from it). */
export function defaultErrorPage(status: ErrorPageStatus, language: Lang = 'en'): string {
    const w = WORDS[language] ?? WORDS.en;
    const [title, text] = w[status];
    return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>{{status}} ${escapeHtml(title)} · {{serverName}}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#1c2128;--muted:#5b6573;--card:#fff;--line:#dfe3e8;--accent:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#0f1317;--fg:#e6e9ee;--muted:#9aa4b2;--card:#171c22;--line:#2a323b;--accent:#6ea0ff}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px}
main{width:100%;max-width:520px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:32px}
.server{margin:0 0 20px;color:var(--muted);font-size:14px;letter-spacing:.04em;text-transform:uppercase}
.status{margin:0;color:var(--accent);font-size:44px;font-weight:700;line-height:1}
h1{margin:8px 0 12px;font-size:24px}
p{margin:0 0 12px;color:var(--muted)}
code{display:block;margin:0 0 20px;padding:8px 10px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--fg);font:14px ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}
a{color:var(--accent)}
</style>
</head>
<body>
<main>
<p class="server">{{serverName}}</p>
<p class="status">{{status}}</p>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>
${status === 404 ? '<code>{{path}}</code>\n' : ''}<a href="{{homeUrl}}">${escapeHtml(w.home)}</a>
</main>
</body>
</html>
`;
}

/** The reason a customized page is refused on save, or undefined when it is fine. The server's CSP blocks all of it anyway; the check tells the author early. */
export function errorPageRefusal(html: unknown): string | undefined {
    if (typeof html !== 'string') return 'must be text';
    if (Buffer.byteLength(html, 'utf8') > ERROR_PAGE_MAX_BYTES) return 'must be at most 256 KB';
    const tag = /<\s*\/?\s*(script|iframe|object|embed|base)\b/i.exec(html);
    if (tag) return `must not contain <${tag[1].toLowerCase()}>`;
    if (/http-equiv/i.test(html)) return 'must not use http-equiv';
    for (const m of html.matchAll(/<[a-zA-Z](?:"[^"]*"|'[^']*'|[^>"'])*>/g)) {
        const handler = /[\s"'/]on[a-z]+\s*=/i.exec(m[0].slice(1));
        if (handler) return 'must not contain event handler attributes (on...)';
    }
    return undefined;
}

/** Whether the request is one a person's browser makes: `GET`/`HEAD` that accepts `text/html`. */
export function wantsHtmlPage(req: Pick<Request, 'method' | 'headers'>): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const accept = String(req.headers.accept ?? '');
    return /(^|[\s,;])(text\/html|application\/xhtml\+xml)\s*(;|,|$)/i.test(accept) && !/(^|,)\s*text\/html\s*;\s*q\s*=\s*0(\.0*)?\s*(,|$)/i.test(accept);
}

const API_OR_SOCKET = /^\/(api|ws)(\/|$)/i;
/** The path of a request, under `/api` or `/ws` they keep their own answers. */
export const isApiPath = (path: string): boolean => API_OR_SOCKET.test(path);

/** The plugin service `server.errorPages`: the admin plugin plugs its settings in, a plugin that owns an address asks first. */
export interface ServerErrorPagesService {
    /** A customized page for a kind (the setting, else the builder's), or undefined for the built-in one. */
    custom?: (status: ErrorPageStatus) => string | undefined;
    /** Whether maintenance is on. */
    maintenance?: () => boolean;
    /** The name shown on the pages. */
    serverName?: () => string | undefined;
    /** The start address a page links to (default `/`). */
    homeUrl?: (req: Request) => Promise<string> | string;
    /**
     * Plugins that own an address answer an unmatched request before the server's page: true when they did (`res` is finished). Run after every route of the server, in the order added.
     */
    notFound: Array<(req: Request, res: Response) => Promise<boolean>>;
    /** The reason a customized page is refused on save (see {@link errorPageRefusal}), for plugins that cannot import the core. */
    refusal(html: unknown): string | undefined;
    /** The built-in page of a kind in a language, tokens still in it. */
    defaultPage(status: ErrorPageStatus, language?: string): string;
    /** Writes the page of a kind to the response. */
    render(req: Request, res: Response, status: ErrorPageStatus): Promise<void>;
}

export interface ErrorPagesOptions {
    appName: () => string | null | undefined;
    logger?: { warn(message: string): void };
}

export function createErrorPages(options: ErrorPagesOptions): ServerErrorPagesService {
    const service: ServerErrorPagesService = {
        notFound: [],
        refusal: errorPageRefusal,
        defaultPage: (status, language) => defaultErrorPage(status, pickLanguage(language)),
        async render(req, res, status) {
            let home = '/';
            try {
                home = (await service.homeUrl?.(req)) ?? '/';
            } catch {
                home = '/';
            }
            const name = (service.serverName?.() ?? options.appName() ?? '').trim() || 'Qodalis Server';
            const raw = req.originalUrl ?? req.url ?? '/';
            const path = (raw.split('?')[0] || '/').slice(0, 500);
            let html = service.custom?.(status);
            if (typeof html !== 'string' || !html.trim()) html = defaultErrorPage(status, pickLanguage(req.headers['accept-language']));
            const body = fillErrorPage(html, { path: safeDecode(path), status, serverName: name, homeUrl: home });
            if (res.headersSent) return;
            res.removeHeader('X-Powered-By');
            res.status(status).set({
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'Content-Security-Policy': ERROR_PAGE_CSP,
                'Referrer-Policy': 'no-referrer',
                Vary: 'Accept, Accept-Language',
            });
            if (status === 503) res.set('Retry-After', String(MAINTENANCE_RETRY_AFTER));
            res.send(req.method === 'HEAD' ? undefined : body);
        },
    };
    return service;
}

function safeDecode(path: string): string {
    try {
        return decodeURIComponent(path);
    } catch {
        return path;
    }
}
