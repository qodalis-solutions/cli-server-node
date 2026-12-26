import type { CliEvent, CliEventGroup, CliEventGroupStats, CliEventTransportHost, CliEventTransportStats, ICliEventTransport } from '@qodalis/cli-server-abstractions';
import { MemoryEventTransport } from '../events/memory-event-transport';

/** What several copies share in a test: who is connected, and the groups the shared transport reports. */
export class Hub {
    readonly members = new Set<HubTransport>();
    /** Overrides the groups `stats()` answers (the backlog of the shared transport). */
    groups?: CliEventGroupStats[];
    /** Copies cut off from the hub: they neither send nor receive. */
    readonly cut = new Set<HubTransport>();
}

/** A transport named `shared` (so the copies publish heartbeats): groups are the memory transport's, broadcasts reach every other copy of the hub. */
export class HubTransport implements ICliEventTransport {
    readonly name = 'shared';
    readonly durable = false;
    private readonly inner = new MemoryEventTransport();
    host?: CliEventTransportHost;

    constructor(private readonly hub: Hub) {}

    async start(host: CliEventTransportHost): Promise<void> {
        this.host = host;
        this.hub.members.add(this);
        await this.inner.start(host);
    }
    async stop(): Promise<void> {
        this.hub.members.delete(this);
        await this.inner.stop();
    }
    async publish(events: CliEvent[]): Promise<void> {
        await this.inner.publish(events);
        if (this.hub.cut.has(this)) return;
        for (const member of [...this.hub.members]) {
            if (member === this || this.hub.cut.has(member)) continue;
            for (const event of events) await member.host!.deliverBroadcast(JSON.parse(JSON.stringify(event)));
        }
    }
    addGroup(group: CliEventGroup): Promise<void> {
        return this.inner.addGroup(group);
    }
    removeGroup(name: string): Promise<void> {
        return this.inner.removeGroup(name);
    }
    async stats(): Promise<CliEventTransportStats> {
        const own = await this.inner.stats();
        return { ...own, name: this.name, instances: this.hub.members.size, groups: this.hub.groups ?? own.groups };
    }
    deadLetters(group: string, page: number, size: number) {
        return this.inner.deadLetters(group, page, size);
    }
    replay(group: string, ids?: string[]) {
        return this.inner.replay(group, ids);
    }
    discard(group: string, ids?: string[]) {
        return this.inner.discard(group, ids);
    }
    idle() {
        return this.inner.idle?.() ?? Promise.resolve();
    }
}
