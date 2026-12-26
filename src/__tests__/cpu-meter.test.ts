import { describe, expect, it } from 'vitest';
import { CpuMeter } from '../utils/cpu-meter';

describe('CpuMeter', () => {
    it('reads percent of one core, so two busy cores read 200 and the value can exceed 100', () => {
        let cpu = { user: 0, system: 0 };
        let wall = 0n;
        const meter = new CpuMeter(() => cpu, () => wall);
        cpu = { user: 1_500_000, system: 500_000 }; // 2 s of CPU
        wall = 1_000_000_000n; // in 1 s
        expect(meter.sample()).toBe(200);
        cpu = { user: 1_500_000 + 116_123, system: 500_000 };
        wall = 2_000_000_000n;
        expect(meter.sample()).toBe(11.6);
        expect(meter.sample()).toBeNull(); // no time passed
    });

    it('knows the cores to divide by', () => {
        expect(CpuMeter.cores()).toBeGreaterThanOrEqual(1);
    });
});
