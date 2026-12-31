// The demo site's pages: a made-up product, "Harbor", a shared inbox for small support teams. Plain page documents of the
// site engine's blocks (validated in `src/__tests__/site-demo-seed.test.ts`); the copy is invented.

export interface DemoBlock {
    id: string;
    type: string;
    settings?: Record<string, unknown>;
    children?: DemoBlock[];
}
export interface DemoDocument {
    version: 1;
    blocks: DemoBlock[];
}

/** Where the buttons lead: other pages of the site (their ids) and the guestbook form. */
export interface DemoLinks {
    home: string;
    landing: string;
    about: string;
    blog: string;
}

const page = (pageId: string) => ({ type: 'page' as const, pageId });
const url = (value: string) => ({ type: 'url' as const, url: value });
const section = (id: string, background: 'none' | 'surface' | 'primary', ...children: DemoBlock[]): DemoBlock => ({
    id,
    type: 'section',
    settings: { background, width: 'normal', padding: 'large' },
    children,
});

/** The home page: every kind of block a marketing page needs, in the order a visitor reads them. */
export function homeDocument(links: DemoLinks): DemoDocument {
    return {
        version: 1,
        blocks: [
            { id: 'home-banner', type: 'banner', settings: { tone: 'primary', text: 'Harbor 4 is here: shared drafts and a calmer inbox.', linkLabel: 'Read what changed', link: page(links.blog) } },
            {
                id: 'home-hero',
                type: 'hero',
                settings: {
                    variant: 'centered',
                    eyebrow: 'The shared inbox for small support teams',
                    title: 'Answer every customer, without stepping on each other',
                    text: 'Harbor puts the whole team’s email, chat and contact forms in one calm place. Everyone sees who is answering what, so nobody replies twice and nothing is forgotten.',
                    primaryLabel: 'Start free for 30 days',
                    primaryLink: page(links.landing),
                    secondaryLabel: 'See how it works',
                    secondaryLink: url('#how'),
                },
            },
            section('home-stats-section', 'surface', {
                id: 'home-stats',
                type: 'stats',
                settings: { variant: 'row', columns: '4', items: [{ value: '2,400+', label: 'Teams answering with Harbor' }, { value: '38 min', label: 'Median first reply' }, { value: '4.8 / 5', label: 'Average customer rating' }, { value: '99.95%', label: 'Uptime over the last year' }] },
            }),
            section('home-features-section', 'none', {
                id: 'home-features',
                type: 'features',
                settings: {
                    variant: 'grid',
                    title: 'Everything a small team needs, nothing it does not',
                    text: 'No ticket maze, no twenty-page setup. Just the parts that make answering people easier.',
                    columns: '3',
                    items: [
                        { icon: 'mail', title: 'One inbox for every channel', text: 'Email, the chat bubble on your site and your contact forms arrive in the same list.' },
                        { icon: 'users', title: 'Nobody answers twice', text: 'See who is typing before you start. Claim a conversation with one click.' },
                        { icon: 'chat', title: 'Private notes', text: 'Talk to your team inside a conversation without the customer ever seeing it.' },
                        { icon: 'clock', title: 'Replies that come back', text: 'Snooze a conversation until Thursday. It returns to the top when it matters again.' },
                        { icon: 'shield', title: 'Your data stays yours', text: 'Hosted in the EU, encrypted at rest, and exportable whenever you like.' },
                        { icon: 'bolt', title: 'Saved replies', text: 'Write the answer to the common question once. Use it in two keystrokes.' },
                    ],
                },
            }),
            section('home-steps-section', 'surface', { id: 'home-steps-anchor', type: 'heading', settings: { text: 'From signup to first reply in an afternoon', level: '2', align: 'center', anchor: 'how' } }, {
                id: 'home-steps',
                type: 'steps',
                settings: {
                    variant: 'horizontal',
                    numbered: true,
                    items: [
                        { title: 'Connect your address', text: 'Forward support@ to Harbor or connect your mailbox. It takes about five minutes.' },
                        { title: 'Invite the team', text: 'Add teammates by email. They see the same inbox you do, nothing to install.' },
                        { title: 'Answer together', text: 'Claim, reply, leave notes, snooze. Harbor keeps the thread tidy for you.' },
                    ],
                },
            }),
            section('home-tabs-section', 'none', {
                id: 'home-tabs',
                type: 'tabs',
                settings: {
                    title: 'Made for how your team already works',
                    variant: 'pills',
                    items: [
                        { label: 'Shops', body: 'Order questions, returns and “where is my parcel?” in one list. Paste an order number and see the order beside the conversation.' },
                        { label: 'Software', body: 'Bug reports and how-to questions, with the account and plan visible at a glance, so the right person picks them up.' },
                        { label: 'Agencies', body: 'One inbox per client, one login for you. Switch between clients without switching tools.' },
                    ],
                },
            }),
            section('home-testimonials-section', 'surface', {
                id: 'home-testimonials',
                type: 'testimonials',
                settings: {
                    variant: 'cards',
                    title: 'Teams that stopped dreading the inbox',
                    columns: '3',
                    items: [
                        { quote: 'We went from three people copying each other on every reply to a team that just knows who has what.', name: 'Marta Kowalska', role: 'Head of support, Pinewood Outdoors' },
                        { quote: 'The private notes alone were worth it. Our customers get one clear answer instead of a thread of side talk.', name: 'Tomás Rivera', role: 'Founder, Lantern Software' },
                        { quote: 'Setup took one afternoon and nobody needed training. That never happens with support tools.', name: 'Aiko Tanaka', role: 'Operations lead, Brightside Studio' },
                    ],
                },
            }),
            section('home-pricing-section', 'none', {
                id: 'home-pricing',
                type: 'pricing',
                settings: {
                    variant: 'cards',
                    title: 'Simple prices, per person',
                    text: 'Every plan starts with a 30-day free trial. No card needed.',
                    plans: [
                        { name: 'Starter', price: '€9', period: 'per person / month', description: 'For a team of one to three.', features: 'One shared inbox\nEmail and contact forms\n30 days of history', buttonLabel: 'Start free', buttonLink: page(links.landing), highlighted: false },
                        { name: 'Team', price: '€19', period: 'per person / month', description: 'For teams that answer all day.', features: 'Unlimited inboxes\nChat bubble for your site\nSaved replies and snooze\nUnlimited history', buttonLabel: 'Start free', buttonLink: page(links.landing), highlighted: true },
                        { name: 'Business', price: '€39', period: 'per person / month', description: 'For teams with rules to follow.', features: 'Everything in Team\nRoles and audit log\nSingle sign-on\nPriority support', buttonLabel: 'Talk to us', buttonLink: page(links.about), highlighted: false },
                    ],
                },
            }),
            section('home-faq-section', 'surface', {
                id: 'home-faq',
                type: 'faq',
                settings: {
                    variant: 'accordion',
                    title: 'Questions people ask before they start',
                    items: [
                        { question: 'Do my customers need to install anything?', answer: 'No. They write to your address or use your contact form, as they do today. They never see Harbor.' },
                        { question: 'Can I keep my current email address?', answer: 'Yes. Harbor answers from your own address, so replies look the same as before.' },
                        { question: 'What happens when the trial ends?', answer: 'You choose a plan or export everything and leave. We do not delete your data for 60 days.' },
                        { question: 'Where is my data kept?', answer: 'In data centres in the European Union, encrypted at rest and in transit.' },
                    ],
                },
            }),
            {
                id: 'home-cta',
                type: 'cta',
                settings: { variant: 'centered', title: 'Give your inbox a calm afternoon', text: 'Try Harbor with your own team for 30 days. If it does not make Monday mornings easier, leave with your data.', primaryLabel: 'Start free for 30 days', primaryLink: page(links.landing), secondaryLabel: 'Meet the team', secondaryLink: page(links.about), style: 'band' },
            },
        ],
    };
}

/** The Landing page: one focused offer and the way to take it. */
export function landingDocument(links: DemoLinks): DemoDocument {
    return {
        version: 1,
        blocks: [
            {
                id: 'landing-hero',
                type: 'hero',
                settings: {
                    variant: 'minimal',
                    eyebrow: '30 days free · no card needed',
                    title: 'Try Harbor with your whole team',
                    text: 'Connect your support address in five minutes and answer your first customer together this afternoon. If it is not for you, export everything and walk away.',
                    primaryLabel: 'Create your inbox',
                    primaryLink: url('#start'),
                    secondaryLabel: 'Back to the overview',
                    secondaryLink: page(links.home),
                },
            },
            section('landing-list-section', 'surface', {
                id: 'landing-list',
                type: 'iconList',
                settings: {
                    title: 'What you get in the trial',
                    items: [
                        { icon: 'check', text: 'Every feature of the Team plan, for up to ten people' },
                        { icon: 'check', text: 'Email, the chat bubble and contact forms in one inbox' },
                        { icon: 'check', text: 'Help moving over: we import your last 90 days of email' },
                        { icon: 'check', text: 'A real person answers when you write to us' },
                    ],
                },
            }),
            {
                id: 'landing-quote',
                type: 'quote',
                settings: { variant: 'large', text: 'Setup took one afternoon and nobody needed training. That never happens with support tools.', author: 'Aiko Tanaka', role: 'Operations lead, Brightside Studio' },
            },
            {
                id: 'landing-cta',
                type: 'cta',
                settings: { variant: 'centered', title: 'Ready when you are', text: 'Write to hello@harbor.example and we set up your inbox with you, usually within the hour.', primaryLabel: 'Email us', primaryLink: url('mailto:hello@harbor.example'), style: 'band', anchor: 'start' },
            },
        ],
    };
}

/** The About page: who makes the product, what it values, how it is run. */
export function aboutDocument(links: DemoLinks): DemoDocument {
    return {
        version: 1,
        blocks: [
            {
                id: 'about-hero',
                type: 'hero',
                settings: { variant: 'minimal', eyebrow: 'About Harbor', title: 'A small team that answers email for a living', text: 'We built Harbor because we spent years in support teams of three, fighting tools made for teams of three hundred. This is the tool we wanted.' },
            },
            section(
                'about-story-section',
                'none',
                { id: 'about-story-title', type: 'heading', settings: { text: 'How it started', level: '2' } },
                {
                    id: 'about-story',
                    type: 'richText',
                    settings: { body: 'In 2019 two of us were answering a shop’s support inbox from the same shared mailbox. We replied to the same customer twice in one morning, then missed someone else for a week.\n\nWe wrote a small tool for ourselves that showed who was answering what. A few friends asked for it. Today Harbor is used by more than two thousand teams, and we are still a company you can email and get an answer from a person.', align: 'left', width: 'normal' },
                },
            ),
            section('about-values-section', 'surface', {
                id: 'about-values',
                type: 'features',
                settings: {
                    variant: 'boxed',
                    title: 'What we care about',
                    columns: '3',
                    items: [
                        { icon: 'heart', title: 'Calm over busy', text: 'A good support tool lowers the noise. We say no to features that add to it.' },
                        { icon: 'lock', title: 'Your customers’ trust', text: 'Their messages are not ours. We never read them and never train on them.' },
                        { icon: 'star', title: 'Small on purpose', text: 'We stay a team you can reach, and we stay independent.' },
                    ],
                },
            }),
            section('about-team-section', 'none', {
                id: 'about-team',
                type: 'team',
                settings: {
                    variant: 'cards',
                    title: 'The people behind it',
                    columns: '3',
                    items: [
                        { name: 'Elena Marin', role: 'Co-founder, product', text: 'Spent eight years in support before building the thing she wished she had.' },
                        { name: 'Jonas Becker', role: 'Co-founder, engineering', text: 'Keeps Harbor fast, and the inbox from ever losing a message.' },
                        { name: 'Priya Nair', role: 'Customer care', text: 'The first person you meet when you write to us.' },
                    ],
                },
            }),
            // A block another plugin brings (the weather plugin, through `site.blocks`): it fills itself in the visitor's browser from the plugin's public route
            section(
                'about-weather-section',
                'surface',
                { id: 'about-weather-title', type: 'heading', settings: { text: 'Visiting the Harbor office?', level: '2' } },
                { id: 'about-weather-intro', type: 'richText', settings: { body: 'Pack for the weather: the forecast for the next days in the city of our office.' } },
                { id: 'about-weather', type: 'weather:forecast', settings: { city: 'London', units: 'metric' } },
            ),
            {
                id: 'about-cta',
                type: 'cta',
                settings: { variant: 'minimal', title: 'Want to talk?', text: 'We read everything that comes to hello@harbor.example.', primaryLabel: 'Write to us', primaryLink: url('mailto:hello@harbor.example'), secondaryLabel: 'Try Harbor', secondaryLink: page(links.landing) },
            },
        ],
    };
}
