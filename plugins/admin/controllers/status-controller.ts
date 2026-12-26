import { availableParallelism } from 'os';
import { Router, Request, Response } from 'express';
import { processMemoryMb, StatusSampler } from '../services/status-sampler';
import { readSystemMemory, SystemMemory } from '../services/system-memory';
import type { CliAppInfo, ICliAttentionService, ICliServiceHealth } from '@qodalis/cli-server-abstractions';

/** Dependencies injected into the status controller for runtime metrics. */
export interface StatusDeps {
    getActiveWsConnections: () => number;
    getActiveShellSessions: () => number;
    getRegisteredCommands: () => number;
    getRegisteredJobs: () => number;
    getEnabledFeatures: () => string[];
    /** The app's name, version and build time (`createCliServer({ app })`); absent on a server without it. */
    getAppInfo?: () => CliAppInfo | undefined;
    /** This copy's id. */
    getInstanceId?: () => string | undefined;
}

const startedAt = new Date().toISOString();

/** Default and allowed minutes of `GET /status/history` and `admin status --history`. */
export const DEFAULT_HISTORY_MINUTES = 60;
export const MAX_HISTORY_MINUTES = 1440;

/** The server status (`GET /status` and `admin status`). */
export interface StatusSnapshot extends SystemMemory {
    uptimeSeconds: number;
    startedAt: string;
    /** Resident memory of the process in MB. */
    memoryUsageMb: number;
    /** CPU time of the process per wall time, in percent of ONE core: it can exceed 100 (divide by `cpuCores` for the machine's share). Same unit as `status.cpu` of a copy's heartbeat. */
    cpuUsagePercent: number | null;
    /** Cores the process may use. */
    cpuCores: number;
    platform: 'node';
    platformVersion: string;
    activeWsConnections: number;
    activeShellSessions: number;
    registeredCommands: number;
    registeredJobs: number;
    os: string;
    enabledFeatures: string[];
    /** The host's app info; absent on a server that does not provide it. */
    app?: CliAppInfo;
    /** This copy's id (never part of an event). */
    instanceId?: string;
}

/**
 * Reads the server status now: process metrics, the machine's (or container's) memory, the latest CPU sample
 * and the counts of `deps`.
 */
export function statusSnapshot(deps: StatusDeps, sampler?: StatusSampler): StatusSnapshot {
    const app = deps.getAppInfo?.();
    return {
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: app?.startedAt ?? startedAt,
        memoryUsageMb: processMemoryMb(),
        ...readSystemMemory(),
        cpuUsagePercent: sampler?.latest?.cpuPercent ?? null,
        cpuCores: availableParallelism(),
        platform: 'node',
        platformVersion: process.version,
        activeWsConnections: deps.getActiveWsConnections(),
        activeShellSessions: deps.getActiveShellSessions(),
        registeredCommands: deps.getRegisteredCommands(),
        registeredJobs: deps.getRegisteredJobs(),
        os: process.platform,
        enabledFeatures: deps.getEnabledFeatures(),
        ...(app ? { app } : {}),
        ...(deps.getInstanceId?.() ? { instanceId: deps.getInstanceId!() } : {}),
    };
}

/**
 * Creates the status controller router.
 *
 * Routes:
 * - GET / — server status overview
 * - GET /history?minutes= — the samples of the last minutes (default 60, 1..1440), oldest first
 * - GET /services — the outside services' health (`{ items }`, failing first, then by name)
 */
export function createStatusController(deps: StatusDeps, sampler?: StatusSampler, serviceHealth?: () => ICliServiceHealth | undefined): Router {
    const router = Router();

    router.get('/services', (_req: Request, res: Response): void => {
        res.json({ items: serviceHealth?.()?.list() ?? [] });
    });

    router.get('/history', (req: Request, res: Response): void => {
        const parsed = typeof req.query.minutes === 'string' ? parseInt(req.query.minutes, 10) : NaN;
        const minutes = Number.isNaN(parsed)
            ? DEFAULT_HISTORY_MINUTES
            : Math.min(Math.max(parsed, 1), MAX_HISTORY_MINUTES);
        res.json({
            intervalSeconds: sampler?.intervalSeconds ?? 15,
            samples: sampler?.history(minutes) ?? [],
        });
    });

    router.get('/', (_req: Request, res: Response): void => {
        res.json(statusSnapshot(deps, sampler));
    });

    return router;
}

/** `GET /attention`: the items of every contributor, `{ items, generatedAt }`. */
export function createAttentionController(attention: () => ICliAttentionService | undefined): Router {
    const router = Router();
    router.get('/', async (_req: Request, res: Response): Promise<void> => {
        const service = attention();
        res.json(service ? await service.collectAsync() : { items: [], generatedAt: new Date().toISOString() });
    });
    return router;
}
