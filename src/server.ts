#!/usr/bin/env node

import { createQdServer } from './create-qd-server';
import { createLogger } from './utils/logger';

const logger = createLogger('Server');
import { CliHttpCommandProcessor } from './processors/cli-http-command-processor';
import { WeatherModule } from '@qodalis/server-plugin-weather';

const port = process.env.PORT ?? 8047;

// CORS / WebSocket origins, e.g. QD_ALLOWED_ORIGINS=http://localhost:4200,http://localhost:4300
const allowedOrigins = process.env.QD_ALLOWED_ORIGINS?.split(',').map((o) => o.trim()).filter(Boolean);

// Remote shell (no users plugin here): set QD_SHELL_TOKEN to enable it in
// token mode. Clients send `Authorization: Bearer <token>` (browser clients:
// the server's configured `headers`, forwarded as `_header_Authorization`).
const shellToken = process.env.QD_SHELL_TOKEN?.trim() || undefined;

const { app, eventSocketManager } = createQdServer({
    allowedOrigins,
    enableShell: !!shellToken,
    shell: shellToken ? { token: shellToken } : undefined,
    configure: (builder) => {
        builder
            .addProcessor(new CliHttpCommandProcessor())
            .addModule(new WeatherModule());
    },
});

const server = app.listen(port, () => {
    logger.info(`CLI server (Node.js) listening on http://localhost:${port}`);
    logger.info(`  Commands:     http://localhost:${port}/api/v1/qd/commands`);
    logger.info(`  Execute:      http://localhost:${port}/api/v1/qd/execute`);
    logger.info(`  Capabilities: http://localhost:${port}/api/v1/qd/capabilities`);
    logger.info(`  Events:       ws://localhost:${port}/ws/v1/qd/events`);
    if (shellToken) {
        logger.info(`  Shell:        ws://localhost:${port}/ws/v1/qd/shell (token mode)`);
    }
});

eventSocketManager.attach(server);

process.on('SIGINT', async () => {
    logger.info('Shutting down...');
    await eventSocketManager.broadcastDisconnect();
    server.close();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    await eventSocketManager.broadcastDisconnect();
    server.close();
    process.exit(0);
});
