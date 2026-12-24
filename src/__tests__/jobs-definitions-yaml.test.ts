/** Jobs as YAML: the example files, the reader's error positions, the writer, round trips, and the shared YAML core. */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { needsQuotes, resolvePlain } from '@qodalis/cli-server-abstractions';
import { readJobYaml, writeJobYaml, validateJob, type JobFlowsPort } from '../../plugins/jobs/index';

const EXAMPLES = join(__dirname, '..', '..', 'plugins', 'jobs', 'test', 'fixtures', 'jobs-examples');
const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.job.yaml'));

const flows: JobFlowsPort = {
    checkExpression: (e) => (e.includes('((') ? 'unexpected (' : undefined),
    stepKind: (type) => (type === 'messaging.send' ? { title: 'Send', available: true, ports: ['out'], requiredPermissions: ['messaging:send'], configSchema: { type: 'object', properties: { to: { type: 'string' } } } } : type === 'control.if' ? { title: 'If', available: true, ports: ['true', 'false'], requiredPermissions: [], configSchema: {} } : undefined),
    checkStepConfig: () => [],
};

describe('the example job files', () => {
    it('there are five', () => {
        expect(files.sort()).toEqual(['daily-hello.job.yaml', 'greet.job.yaml', 'pack-order.job.yaml', 'ping-site.job.yaml', 'prune-flow-runs.job.yaml']);
    });

    it.each(files)('%s reads without problems and its write is stable (read, write, read, write)', (file) => {
        const text = readFileSync(join(EXAMPLES, file), 'utf8');
        const first = readJobYaml(text, { flows });
        expect(first.errors).toEqual([]);
        expect(first.jobs).toHaveLength(1);
        const written = writeJobYaml([first.jobs[0].definition]);
        const second = readJobYaml(written, { flows });
        expect(second.errors).toEqual([]);
        expect(second.jobs[0].definition).toEqual(first.jobs[0].definition);
        expect(writeJobYaml([second.jobs[0].definition])).toBe(written);
    });

    it('prune-flow-runs reads into the definition of section 17', () => {
        const { jobs } = readJobYaml(readFileSync(join(EXAMPLES, 'prune-flow-runs.job.yaml'), 'utf8'));
        expect(jobs[0].definition).toEqual({
            name: 'prune-flow-runs',
            title: 'Prune old flow runs',
            description: 'Keeps a month of flow runs.',
            schedule: '0 3 * * *',
            timeZone: 'Europe/Bucharest',
            permissions: ['commands:execute', 'flows:admin'],
            run: { type: 'command', commands: ['flows runs prune --older 30d --yes'] },
            retry: { times: 2, delay: '1m', strategy: 'exponential' },
            timeout: '10m',
            notifyOnFailure: true,
            group: 'maintenance',
            tags: ['flows'],
        });
    });

    it('ping-site and daily-hello read their kinds', () => {
        const ping = readJobYaml(readFileSync(join(EXAMPLES, 'ping-site.job.yaml'), 'utf8')).jobs[0].definition;
        expect(ping).toMatchObject({ interval: '15m', permissions: ['http:request'], run: { type: 'http', url: 'https://cli.qodalis.com/', expectStatus: ['2xx'] }, timeout: '30s', notifyOnFailure: true });
        const hello = readJobYaml(readFileSync(join(EXAMPLES, 'daily-hello.job.yaml'), 'utf8'), { flows }).jobs[0].definition;
        expect(hello).toMatchObject({ schedule: '0 9 * * *', permissions: ['flows:run'], run: { type: 'flow', flow: 'hello', input: { name: 'the daily job' } }, group: 'demo' });
    });
});

describe('the writer', () => {
    it('writes the keys in the order of section 17, in snake_case, byte for byte', () => {
        const yaml = writeJobYaml([
            {
                tags: ['a'],
                group: 'g',
                notifyOnFailure: true,
                overlap: 'queue',
                timeout: '10m',
                retry: { strategy: 'fixed', times: 1, delay: '5s' },
                run: { continueOnError: true, commands: ['echo a', 'echo b'], type: 'command' },
                permissions: ['commands:execute'],
                timeZone: 'Europe/Bucharest',
                schedule: '0 3 * * *',
                enabled: false,
                description: 'D',
                title: 'T',
                name: 'x',
            },
        ]);
        expect(yaml).toBe(`name: x
title: T
description: D
enabled: false
schedule: 0 3 * * *
time_zone: Europe/Bucharest
permissions: [commands:execute]
run:
  type: command
  commands: [echo a, echo b]
  continue_on_error: true
retry:
  times: 1
  delay: 5s
  strategy: fixed
timeout: 10m
overlap: queue
notify_on_failure: true
group: g
tags: [a]
`);
    });

    it('an http job: headers and body keep their keys as written; a step type keeps its settings under with', () => {
        const yaml = writeJobYaml([
            { name: 'h', permissions: ['http:request'], run: { type: 'http', url: 'https://example.com/x', method: 'POST', headers: { 'X-Api-Key': 'k', accept: 'a/b' }, body: '{"a":1}', expectStatus: [200, '3xx'] } },
            { name: 'm', permissions: ['messaging:send'], run: { type: 'messaging.send', with: { channel: 'email', to: 'a@b.c', replyTo: 'x@y.z' } } },
        ]);
        expect(yaml).toBe(`name: h
permissions: [http:request]
run:
  type: http
  method: POST
  url: https://example.com/x
  headers:
    X-Api-Key: k
    accept: a/b
  body: "{\\"a\\":1}"
  expect_status: [200, 3xx]
---
name: m
permissions: [messaging:send]
run:
  type: messaging.send
  with:
    channel: email
    to: a@b.c
    replyTo: x@y.z
`);
        const back = readJobYaml(yaml, { flows });
        expect(back.errors).toEqual([]);
        expect(back.jobs.map((j) => j.definition.run.type)).toEqual(['http', 'messaging.send']);
        expect(back.jobs[1].definition.run.with).toEqual({ channel: 'email', to: 'a@b.c', replyTo: 'x@y.z' });
        expect(back.jobs[0].definition.run.expectStatus).toEqual([200, '3xx']);
    });

    it('multi-line text becomes a literal block and reads back', () => {
        const yaml = writeJobYaml([{ name: 'b', permissions: ['http:request'], run: { type: 'http', url: 'https://example.com', method: 'POST', body: 'line one\nline two' } }]);
        expect(yaml).toContain('body: |-\n    line one\n    line two');
        expect(readJobYaml(yaml).jobs[0].definition.run.body).toBe('line one\nline two');
    });

    it('JSON text is read like YAML (a .job.json file)', () => {
        const read = readJobYaml(JSON.stringify({ name: 'j', interval: '30s', run: { type: 'command', commands: ['echo x'] }, notify_on_failure: true }));
        expect(read.errors).toEqual([]);
        expect(read.jobs[0].definition).toEqual({ name: 'j', interval: '30s', run: { type: 'command', commands: ['echo x'] }, notifyOnFailure: true });
    });
});

describe('the reader: errors with line and column', () => {
    const errors = (text: string, context = {}) => readJobYaml(text, context).errors.map((e) => `${e.line}:${e.column} ${e.code}`);

    it('an unknown key is unknown_key at the key', () => {
        expect(errors('name: a\nrun:\n  type: command\n  commands: [echo]\nschedlue: "* * * * *"\n')).toEqual(['5:1 unknown_key']);
        expect(errors('name: a\nrun:\n  type: command\n  commands: [echo]\n  url: x\n')).toEqual(['5:3 unknown_key']);
        expect(errors('name: a\nrun:\n  type: command\n  commands: [echo]\nretry:\n  count: 2\n')).toEqual(['6:3 unknown_key']);
    });

    it('a bad cron, interval and time zone point at their values', () => {
        const base = (when: string) => `name: a\n${when}\nrun:\n  type: command\n  commands: [echo]\n`;
        expect(errors(base('schedule: "61 * * * *"'))).toEqual(['2:11 invalid_field']);
        expect(errors(base('interval: 5s'))).toEqual(['2:11 invalid_field']);
        expect(errors(base('schedule: "* * * * *"\ntime_zone: Mars/Base'))).toEqual(['3:12 invalid_field']);
        expect(errors(base('schedule: "* * * * *"\ninterval: 1m'))).toEqual(['3:1 invalid_field'].map((e) => e.replace('3:1', '3:11')));
    });

    it('a wrong type, a missing run, a bad name', () => {
        expect(errors('name: a\nenabled: yes\nrun:\n  type: command\n  commands: [echo]\n')).toEqual(['2:10 invalid_field']);
        expect(errors('name: a\n')).toEqual(['1:1 missing_field']);
        expect(errors('name: Not Valid\nrun:\n  type: command\n  commands: [echo]\n')).toEqual(['1:7 invalid_field']);
        expect(errors('run:\n  type: command\n  commands: [echo]\n')).toEqual(['1:1 missing_field']);
    });

    it('http and flow kinds need their permission; a step type needs flows and its permissions', () => {
        expect(errors('name: a\nrun:\n  type: http\n  url: https://x.test\n')).toEqual(['1:1 missing_field']);
        expect(errors('name: a\nrun:\n  type: flow\n  flow: hello\n', { flows })).toEqual(['1:1 missing_field']);
        expect(errors('name: a\nrun:\n  type: messaging.send\n', { flows })).toEqual(['1:1 missing_field']);
        const noFlows = readJobYaml('name: a\npermissions: [flows:run]\nrun:\n  type: flow\n  flow: hello\n');
        expect(noFlows.errors).toEqual([expect.objectContaining({ code: 'flows_required', line: 4, column: 9 })]);
        expect(errors('name: a\npermissions: [x]\nrun:\n  type: control.if\n', { flows })).toEqual(['4:9 invalid_field']);
    });

    it('syntax faults: a tab, an alias, an anchor, a duplicate key, a text that is not a map', () => {
        expect(readJobYaml('name: a\nrun: [\n').errors[0]).toMatchObject({ code: 'yaml_syntax' });
        expect(errors('name: a\nname: b\nrun: {type: command, commands: [x]}\n')).toEqual(['2:1 yaml_duplicate_key']);
        expect(errors('name: &x a\nrun: {type: command, commands: [x]}\n')).toEqual(['1:7 yaml_unsupported']);
        expect(errors('name: a\nrun: *x\n')).toEqual(expect.arrayContaining([expect.stringMatching(/yaml_/)]));
        expect(errors('- a\n- b\n')).toEqual(['1:1 invalid_type']);
    });

    it('several jobs in one text: a fault in one leaves the others read', () => {
        const read = readJobYaml('name: ok\nrun: {type: command, commands: [echo]}\n---\nname: bad\n---\nname: ok2\nrun: {type: command, commands: [echo]}\n');
        expect(read.jobs.map((j) => j.name)).toEqual(['ok', 'ok2']);
        expect(read.errors.map((e) => `${e.line}:${e.code}`)).toEqual(['4:missing_field']);
        expect(read.jobs.map((j) => j.line)).toEqual([1, 6]);
    });

    it('a text over 256 KB is too_large', () => {
        const read = readJobYaml(`name: a\n# ${'x'.repeat(256 * 1024)}\n`);
        expect(read.errors[0]).toMatchObject({ code: 'too_large', line: 1, column: 1 });
    });
});

describe('validation', () => {
    const ok = { name: 'a', run: { type: 'command' as const, commands: ['echo'] } };
    const codes = (d: object, ctx = {}) => validateJob(d as never, ctx).map((i) => `${i.code}:${i.field}`);

    it('interval at least 10s, timeout at most 24h, retry bounds, overlap, tags', () => {
        expect(codes({ ...ok, interval: '9s' })).toEqual(['invalid_field:interval']);
        expect(codes({ ...ok, interval: '10s' })).toEqual([]);
        expect(codes({ ...ok, timeout: '25h' })).toEqual(['invalid_field:timeout']);
        expect(codes({ ...ok, timeout: '1d' })).toEqual([]);
        expect(codes({ ...ok, retry: { times: 11, delay: 'x', strategy: 'wild' } })).toEqual(['invalid_field:retry.times', 'invalid_field:retry.delay', 'invalid_field:retry.strategy']);
        expect(codes({ ...ok, overlap: 'maybe' })).toEqual(['invalid_field:overlap']);
        expect(codes({ ...ok, tags: 'a' })).toEqual(['invalid_field:tags']);
    });

    it('schedule, interval and on_event are exclusive; a filter needs on_event and the flows plugin', () => {
        expect(codes({ ...ok, schedule: '* * * * *', onEvent: 'job:failed' })).toEqual(['invalid_field:onEvent']);
        expect(codes({ ...ok, filter: 'x' })).toEqual(['invalid_field:filter']);
        expect(codes({ ...ok, onEvent: 'job:failed', filter: 'data.jobId == "x"' })).toEqual(['flows_required:filter']);
        expect(codes({ ...ok, onEvent: 'job:failed', filter: 'data.jobId == "x"' }, { deferFlows: true })).toEqual([]);
        expect(codes({ ...ok, onEvent: 'job:failed', filter: 'f((' }, { flows })).toEqual(['invalid_expression:filter']);
        expect(codes({ ...ok, onEvent: 'user:*' })).toEqual([]);
        expect(codes({ ...ok, onEvent: 'bad event' })).toEqual(['invalid_field:onEvent']);
    });

    it('the shared YAML core is the one the flows reader uses', () => {
        expect(resolvePlain('0x1F')).toEqual({ kind: 'number', value: 31 });
        expect(needsQuotes('2xx')).toBe(false);
        expect(needsQuotes('0 3 * * *')).toBe(false);
        expect(needsQuotes('* * * * *')).toBe(true);
    });
});
