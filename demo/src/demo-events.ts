import { eventFields, type CliEventDeclaration, type ICliEventBus } from '@qodalis/cli-server-node';

/** The bus the demo's commands publish on (set once the server is created). */
export const demoEventBus: { current?: ICliEventBus } = {};

/**
 * The demo's own event types, each with its audience and schema (an undeclared type is internal: no socket receives it).
 *  - `demo:ping`: for everyone signed in, and a person may publish it (`events publish demo:ping --data '{"note":"hi"}'`), so a flow can react to it.
 *  - `demo:order-placed`: only for holders of `demo:read`; the demo publishes it itself (`demo order`).
 *  - `demo:fail`: published by `demo fail-event`; the group `demo.always-fails` always throws on it, so after the retries it is a dead letter
 *    (`events dead-letters --group demo.always-fails`, then `events replay` or `events discard`).
 */
export const DEMO_EVENTS: CliEventDeclaration[] = [
    { type: 'demo:ping', description: 'A ping anyone may publish', group: 'Demo', audience: 'authenticated', publishable: true, schema: eventFields('note'), sample: { note: 'hi' } },
    { type: 'demo:order-placed', description: 'An order was placed (demo command `demo order`)', group: 'Demo', audience: { permission: 'demo:read' }, schema: eventFields('orderId', 'total'), sample: { orderId: 'o-1', total: 42 } },
    { type: 'demo:fail', description: 'An event the demo group `demo.always-fails` always fails on (dead letters and replay)', group: 'Demo', audience: 'authenticated', schema: eventFields('n'), sample: { n: 1 } },
];

/** Declares the demo's events and subscribes the group that always fails (maxAttempts 3, so a dead letter appears after the first retries). */
export function registerDemoEvents(catalog: { add(source: string, events: CliEventDeclaration[]): void }, bus: ICliEventBus): void {
    catalog.add('demo', DEMO_EVENTS);
    demoEventBus.current = bus;
    bus.subscribe(
        'demo:fail',
        () => {
            throw new Error('the demo group always fails');
        },
        { group: 'demo.always-fails', maxAttempts: 3 },
    );
}
