import Database from 'better-sqlite3';

/**
 * Sample data for the reports plugin: `customers` and `orders` in the demo SQLite database (`demo.db`, the data explorer
 * source `demo-sqlite`). Created once; the orders cover the last 120 days (deterministic, so every start shows the same shape).
 */
export function seedDemoSalesData(file: string): void {
    const db = new Database(file);
    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL, plan TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY,
                customer_id INTEGER NOT NULL REFERENCES customers(id),
                status TEXT NOT NULL,
                amount REAL NOT NULL,
                created_at TEXT NOT NULL
            );
        `);
        if ((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n > 0) return;
        const countries = ['Moldova', 'Romania', 'Germany', 'France', 'Italy', 'Spain'];
        const plans = ['free', 'pro', 'team'];
        const insertCustomer = db.prepare('INSERT INTO customers (id, name, country, plan) VALUES (?, ?, ?, ?)');
        const insertOrder = db.prepare('INSERT INTO orders (customer_id, status, amount, created_at) VALUES (?, ?, ?, ?)');
        let seed = 7;
        const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
        db.transaction(() => {
            for (let i = 1; i <= 24; i++) insertCustomer.run(i, `Customer ${i}`, countries[i % countries.length], plans[i % plans.length]);
            const today = new Date();
            today.setUTCHours(0, 0, 0, 0);
            for (let d = 120; d >= 0; d--) {
                const orders = 2 + Math.floor(rnd() * 6) + (d % 7 === 0 ? 0 : 1);
                for (let k = 0; k < orders; k++) {
                    const at = new Date(today.getTime() - d * 86_400_000 + Math.floor(rnd() * 86_400_000));
                    const r = rnd();
                    const status = r < 0.8 ? 'paid' : r < 0.92 ? 'pending' : 'refunded';
                    insertOrder.run(1 + Math.floor(rnd() * 24), status, Math.round((10 + rnd() * 190) * 100) / 100, at.toISOString());
                }
            }
        })();
    } finally {
        db.close();
    }
}

const RANGE = { key: 'range', label: 'Period', type: 'dateRange', default: 'last-30-days' } as const;
const IN_RANGE = "o.created_at >= @range_from AND o.created_at < @range_to";

/** Two code reports on the demo data: `demo.sales` (stats with previous-period compare, weekly bars, donut, table, text) and `demo.orders`. */
export const demoReports = [
    {
        id: 'demo.sales',
        title: 'Sales overview',
        description: 'Paid revenue and orders of the demo shop',
        category: 'Demo',
        icon: '💶',
        parameters: [RANGE],
        datasets: [
            {
                id: 'totals',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT SUM(o.amount) AS revenue, COUNT(*) AS orders, AVG(o.amount) AS average FROM orders o WHERE o.status = 'paid' AND ${IN_RANGE}` },
                columns: [
                    { key: 'revenue', type: 'number', format: 'currency', currency: 'USD', label: 'Revenue' },
                    { key: 'orders', type: 'integer', label: 'Orders' },
                    { key: 'average', type: 'number', format: 'currency', currency: 'USD', label: 'Average order' },
                ],
            },
            {
                id: 'daily',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT substr(o.created_at, 1, 10) AS day, SUM(o.amount) AS revenue, COUNT(*) AS orders FROM orders o WHERE o.status = 'paid' AND ${IN_RANGE} GROUP BY day ORDER BY day` },
                columns: [{ key: 'day', type: 'date', label: 'Day' }, { key: 'revenue', type: 'number', format: 'currency', currency: 'USD', label: 'Revenue' }, { key: 'orders', type: 'integer', label: 'Orders' }],
            },
            {
                id: 'byCountry',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT c.country AS country, SUM(o.amount) AS revenue FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'paid' AND ${IN_RANGE} GROUP BY c.country ORDER BY revenue DESC` },
                columns: [{ key: 'country', type: 'string', label: 'Country' }, { key: 'revenue', type: 'number', format: 'currency', currency: 'USD', label: 'Revenue' }],
            },
            {
                id: 'top',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT c.name AS customer, c.plan AS plan, COUNT(*) AS orders, SUM(o.amount) AS revenue FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'paid' AND ${IN_RANGE} GROUP BY c.id ORDER BY revenue DESC LIMIT 10` },
                columns: [
                    { key: 'customer', type: 'string', label: 'Customer' },
                    { key: 'plan', type: 'string', label: 'Plan', format: 'badge' },
                    { key: 'orders', type: 'integer', label: 'Orders' },
                    { key: 'revenue', type: 'number', format: 'currency', currency: 'USD', label: 'Revenue' },
                ],
            },
        ],
        blocks: [
            { id: 'revenue', type: 'stat', dataset: 'totals', value: 'revenue', label: 'Revenue', format: 'currency', compare: 'previous-period', width: 4 },
            { id: 'orders', type: 'stat', dataset: 'totals', value: 'orders', label: 'Paid orders', compare: 'previous-period', width: 4 },
            { id: 'average', type: 'stat', dataset: 'totals', value: 'average', label: 'Average order', format: 'currency', width: 4 },
            { id: 'weekly', type: 'chart', dataset: 'daily', title: 'Revenue per week', width: 8, chart: { kind: 'bar', x: 'day', bucket: 'week', series: [{ column: 'revenue', aggregate: 'sum', label: 'Revenue' }], yFormat: 'currency' } },
            { id: 'countries', type: 'chart', dataset: 'byCountry', title: 'Revenue by country', width: 4, chart: { kind: 'donut', x: 'country', series: [{ column: 'revenue' }] } },
            { id: 'top', type: 'table', dataset: 'top', title: 'Top customers', totals: ['orders', 'revenue'] },
            { id: 'note', type: 'text', markdown: 'Paid orders of the period: **{{ datasets.daily.rowCount }}** days with sales, {{ datasets.top.rowCount }} customers in the table. Run on {{ run.date }} ({{ run.timeZone }}) by {{ run.user }}.' },
        ],
    },
    {
        id: 'demo.orders',
        title: 'Orders by status',
        description: 'All orders of the period, by status and day',
        category: 'Demo',
        icon: '🧾',
        parameters: [RANGE, { key: 'minAmount', label: 'Minimum amount', type: 'number', default: 0, min: 0 }],
        datasets: [
            {
                id: 'byStatus',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT o.status AS status, COUNT(*) AS orders FROM orders o WHERE ${IN_RANGE} AND o.amount >= @minAmount GROUP BY o.status` },
            },
            {
                id: 'daily',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT substr(o.created_at, 1, 10) AS day, o.status AS status, COUNT(*) AS orders FROM orders o WHERE ${IN_RANGE} AND o.amount >= @minAmount GROUP BY day, o.status ORDER BY day` },
                columns: [{ key: 'day', type: 'date' }, { key: 'status', type: 'string' }, { key: 'orders', type: 'integer' }],
            },
            {
                id: 'latest',
                source: { provider: 'data-explorer', source: 'demo-sqlite', query: `SELECT o.id AS id, o.created_at AS created, c.name AS customer, o.status AS status, o.amount AS amount FROM orders o JOIN customers c ON c.id = o.customer_id WHERE ${IN_RANGE} AND o.amount >= @minAmount ORDER BY o.created_at DESC LIMIT 50` },
                columns: [
                    { key: 'id', type: 'integer', label: '#' },
                    { key: 'created', type: 'datetime', label: 'Created' },
                    { key: 'customer', type: 'string', label: 'Customer' },
                    { key: 'status', type: 'string', label: 'Status', format: 'badge' },
                    { key: 'amount', type: 'number', format: 'currency', currency: 'USD', label: 'Amount' },
                ],
            },
        ],
        blocks: [
            { id: 'count', type: 'stat', dataset: 'byStatus', value: 'orders', aggregate: 'sum', label: 'Orders', compare: 'previous-period', width: 3 },
            { id: 'status', type: 'chart', dataset: 'byStatus', title: 'By status', width: 4, chart: { kind: 'donut', x: 'status', series: [{ column: 'orders' }] } },
            { id: 'perDay', type: 'chart', dataset: 'daily', title: 'Orders per day', width: 5, chart: { kind: 'bar', x: 'day', splitBy: 'status', stacked: true, series: [{ column: 'orders', aggregate: 'sum' }] } },
            { id: 'latest', type: 'table', dataset: 'latest', title: 'Latest orders', pageSize: 10 },
        ],
    },
    {
        id: 'demo.signups',
        title: 'Sign-ups (REST provider)',
        description: 'Daily sign-ups read from a REST/JSON endpoint through the custom `rest` data provider',
        category: 'Demo',
        icon: '🧑‍💻',
        parameters: [RANGE],
        datasets: [{ id: 'signups', source: { provider: 'rest', source: 'signups', options: { rows: 'data.items' } } }],
        blocks: [
            { id: 'total', type: 'stat', dataset: 'signups', value: 'signups', aggregate: 'sum', label: 'Sign-ups', width: 4 },
            { id: 'weekly', type: 'chart', dataset: 'signups', title: 'Sign-ups per week', width: 8, chart: { kind: 'bar', x: 'day', bucket: 'week', series: [{ column: 'signups', aggregate: 'sum', label: 'Sign-ups' }] } },
        ],
    },
];
