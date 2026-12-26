import { availableParallelism } from 'os';

/**
 * Process CPU time per wall time since the previous reading, in percent of ONE core: a process using two cores fully reads 200.
 * The admin status sampler (`cpuUsagePercent` of `GET /status`) and the heartbeat of a copy (`status.cpu`) use this unit;
 * divide by `cores` for a share of the machine.
 */
export class CpuMeter {
    private last: { cpu: NodeJS.CpuUsage; wallNs: bigint };

    constructor(
        private readonly readCpu: () => NodeJS.CpuUsage = () => process.cpuUsage(),
        private readonly readWallNs: () => bigint = () => process.hrtime.bigint(),
    ) {
        this.last = { cpu: this.readCpu(), wallNs: this.readWallNs() };
    }

    /** Cores this process may use (what to divide `sample()` by for a share of the machine). */
    static cores(): number {
        return Math.max(1, availableParallelism());
    }

    /** The percent of one core since the previous call (or the construction), rounded to 0.1; null when no time passed. */
    sample(): number | null {
        const cpu = this.readCpu();
        const wallNs = this.readWallNs();
        const wallMicros = Number(wallNs - this.last.wallNs) / 1000;
        const usedMicros = cpu.user - this.last.cpu.user + (cpu.system - this.last.cpu.system);
        this.last = { cpu, wallNs };
        return wallMicros > 0 ? Math.round((usedMicros / wallMicros) * 100 * 10) / 10 : null;
    }
}
