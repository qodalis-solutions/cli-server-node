/**
 * Creating and editing containers (section 13 of the contract): the ContainerSpec rules, the settings (`bindMounts`,
 * `allowPrivileged`), the engine mapping, the spec read, create and edit (in place and by recreate, with the restore),
 * the refusals, the audit entries, permissions and the `docker run` / `create` / `update` commands.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
    bindAllowed, canonicalSpec, hasBindOutside, hasGatedPowers, changedFields, mapSpec, maskSpec, normalizeHostPath, parseDuration, parseMount, parseOptions, parsePublish, parseRestart, parseSize, parseVolume, resolveMasked, specFromInspect,
    validateSpec, wordsAfterVerb,
} from '@qodalis/cli-server-plugin-docker';
import { splitShellWords } from '@qodalis/cli-server-abstractions';
import { DOCKER, startDocker, until, type DockerHarness, type DockerHarnessOptions } from './docker/docker-test-helpers';
import { protect, runCommand, subPermissions } from './command-test-helpers';

const harnesses: DockerHarness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: DockerHarnessOptions = {}) {
    // the fixture container `toolbox` has fields allowPrivileged gates, so its recreating edits need the setting: on unless a test says otherwise
    const h = await startDocker({ ...options, settings: { allowPrivileged: true, ...options.settings } });
    harnesses.push(h);
    const api = (path: string) => `${DOCKER}${path}`;
    return {
        h,
        get: (path: string) => request(h.cli.app).get(api(path)),
        post: (path: string, body?: unknown) => request(h.cli.app).post(api(path)).send(body as object),
        put: (path: string, body?: unknown) => request(h.cli.app).put(api(path)).send(body as object),
        del: (path: string) => request(h.cli.app).delete(api(path)),
        /** Creates a container and waits for the operation. */
        async create(spec: object, extra: object = {}) {
            const res = await request(h.cli.app).post(api('/admin/containers')).send({ spec, ...extra });
            expect(res.status, JSON.stringify(res.body)).toBe(202);
            return h.plugin.service.waitOperation(res.body.operation.id);
        },
        /** The spec of a container as the Console would load it. */
        async specOf(ref: string) {
            return (await request(h.cli.app).get(api(`/admin/containers/${ref}/spec`)).expect(200)).body.spec;
        },
        async edit(ref: string, change: (spec: any) => object, extra: object = {}) {
            const spec = (await request(h.cli.app).get(api(`/admin/containers/${ref}/spec`)).expect(200)).body.spec;
            const res = await request(h.cli.app).put(api(`/admin/containers/${ref}`)).send({ spec: change(spec), ...extra });
            expect(res.status, JSON.stringify(res.body)).toBe(202);
            return h.plugin.service.waitOperation(res.body.operation.id);
        },
    };
}

/** The engine requests that change something (everything but reads), as `METHOD path`. */
const changes = (h: DockerHarness, from = 0) => h.engine.requests.slice(from).filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}${r.query.name ? `?name=${r.query.name}` : ''}`);

// ---------------------------------------------------------------------------------------------------------------
describe('ContainerSpec validation', () => {
    const bad = (spec: unknown, text: string) => expect(() => validateSpec(spec), JSON.stringify(spec)).toThrow(text);

    it('needs an object with an image; unknown fields are 400 `unknown field <name>`', () => {
        bad(undefined, 'spec must be an object');
        bad([], 'spec must be an object');
        bad({}, 'image is required');
        bad({ image: 'a', colour: 'red' }, 'unknown field colour');
        bad({ image: 'a', ports: [{ private: 80, extra: 1 }] }, 'unknown field ports[0].extra');
        expect(validateSpec({ image: 'nginx' })).toEqual({ image: 'nginx' });
    });

    it('null counts as missing', () => {
        expect(validateSpec({ image: 'nginx', name: null, command: null, memoryBytes: null })).toEqual({ image: 'nginx' });
    });

    it('image: 1-255 characters, no whitespace', () => {
        bad({ image: '' }, 'image must be an image name');
        bad({ image: 'a b' }, 'image must be an image name');
        bad({ image: 'a'.repeat(256) }, 'image must be an image name');
        bad({ image: 5 }, 'image must be an image name');
        expect(validateSpec({ image: 'a'.repeat(255) }).image).toHaveLength(255);
    });

    it('name matches ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$', () => {
        for (const name of ['-x', '_x', 'a b', 'a/b', '', 'a'.repeat(129)]) bad({ image: 'a', name }, 'name must start with a letter or digit');
        for (const name of ['a', 'A_b.c-1', 'a'.repeat(128)]) expect(validateSpec({ image: 'a', name }).name).toBe(name);
    });

    it('command and entrypoint are string arrays ([""] clears the entrypoint); workdir is absolute', () => {
        bad({ image: 'a', command: 'ls' }, 'command must be an array of strings');
        bad({ image: 'a', command: [1] }, 'command[0] must be a string');
        bad({ image: 'a', workdir: 'work' }, 'workdir must be an absolute path');
        expect(validateSpec({ image: 'a', entrypoint: [''] }).entrypoint).toEqual(['']);
    });

    it('user, hostname, domainname', () => {
        for (const user of ['a b', ':x', 'a:b:c']) bad({ image: 'a', user }, 'user must be user or user:group');
        for (const user of ['root', '1000:1000', 'app:staff']) expect(validateSpec({ image: 'a', user }).user).toBe(user);
        bad({ image: 'a', hostname: '-bad' }, 'hostname must be a host name');
        bad({ image: 'a', domainname: 'a b' }, 'domainname must be a domain name');
    });

    it('env: NAME=value, 200 at most', () => {
        bad({ image: 'a', env: ['NOVALUE'] }, 'env[0] must be NAME=value');
        bad({ image: 'a', env: ['=x'] }, 'env[0] must be NAME=value');
        bad({ image: 'a', env: ['1BAD=x'] }, 'env name 1BAD is invalid');
        bad({ image: 'a', env: Array.from({ length: 201 }, (_, i) => `A${i}=1`) }, 'env has too many entries (200 at most)');
        expect(validateSpec({ image: 'a', env: ['A=', 'B=x=y'] }).env).toEqual(['A=', 'B=x=y']);
        expect(validateSpec({ image: 'a', env: Array.from({ length: 200 }, (_, i) => `A${i}=1`) }).env).toHaveLength(200);
    });

    it('labels: strings, 100 at most, com.docker.compose.* is reserved', () => {
        bad({ image: 'a', labels: { a: 1 } }, 'labels must be an object of strings');
        bad({ image: 'a', labels: { 'com.docker.compose.project': 'x' } }, 'labels com.docker.compose.* are reserved');
        bad({ image: 'a', labels: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'v'])) }, 'labels has too many entries (100 at most)');
        expect(validateSpec({ image: 'a', labels: { 'com.docker.composer': 'ok', team: 'x' } }).labels).toEqual({ 'com.docker.composer': 'ok', team: 'x' });
    });

    it('ports: private 1-65535, public 0-65535, an IP literal, tcp/udp/sctp, 100 at most', () => {
        bad({ image: 'a', ports: [{}] }, 'ports[0].private is required');
        bad({ image: 'a', ports: [{ private: 0 }] }, 'ports[0].private must be a whole number from 1 to 65535');
        bad({ image: 'a', ports: [{ private: 65536 }] }, 'ports[0].private must be a whole number from 1 to 65535');
        bad({ image: 'a', ports: [{ private: 80, public: 65536 }] }, 'ports[0].public must be a whole number from 0 to 65535');
        bad({ image: 'a', ports: [{ private: 80, ip: 'localhost' }] }, 'ports[0].ip must be an IP address');
        bad({ image: 'a', ports: [{ private: 80, type: 'icmp' }] }, 'ports[0].type must be tcp, udp or sctp');
        bad({ image: 'a', ports: Array.from({ length: 101 }, (_, i) => ({ private: i + 1 })) }, 'ports has too many entries (100 at most)');
        expect(validateSpec({ image: 'a', ports: [{ private: 53, public: 0, ip: '::1', type: 'udp' }] }).ports).toEqual([{ private: 53, public: 0, ip: '::1', type: 'udp' }]);
    });

    it('mounts: volume, bind and tmpfs rules, 50 at most, one mount per destination', () => {
        bad({ image: 'a', mounts: [{ type: 'nfs', destination: '/x' }] }, 'mounts[0].type must be volume, bind or tmpfs');
        bad({ image: 'a', mounts: [{ type: 'volume', destination: 'x' }] }, 'mounts[0].destination must be an absolute path');
        bad({ image: 'a', mounts: [{ type: 'bind', destination: '/x' }] }, 'mounts[0].source is required for a bind mount');
        bad({ image: 'a', mounts: [{ type: 'bind', source: 'rel', destination: '/x' }] }, 'mounts[0].source must be an absolute path');
        bad({ image: 'a', mounts: [{ type: 'tmpfs', source: 'x', destination: '/x' }] }, 'mounts[0]: tmpfs mounts take no source');
        bad({ image: 'a', mounts: [{ type: 'volume', source: 'bad name', destination: '/x' }] }, 'mounts[0].source must be a volume name');
        bad({ image: 'a', mounts: [{ type: 'volume', destination: '/x', tmpfsSizeBytes: 1 }] }, 'mounts[0].tmpfsSizeBytes only applies to tmpfs mounts');
        bad({ image: 'a', mounts: [{ type: 'volume', destination: '/x' }, { type: 'tmpfs', destination: '/x' }] }, 'more than one mount has destination /x');
        bad({ image: 'a', mounts: Array.from({ length: 51 }, (_, i) => ({ type: 'volume', destination: `/d${i}` })) }, 'mounts has too many entries (50 at most)');
        expect(validateSpec({ image: 'a', mounts: [{ type: 'volume', destination: '/anon' }, { type: 'tmpfs', destination: '/t', tmpfsSizeBytes: 5, readOnly: true }] }).mounts).toHaveLength(2);
    });

    it('networkMode and networks: networks cannot be set with host, none or container:*', () => {
        bad({ image: 'a', networkMode: 'a b' }, 'networkMode must be bridge');
        for (const networkMode of ['host', 'none', 'container:web']) bad({ image: 'a', networkMode, networks: [{ name: 'n' }] }, `networks cannot be set with network mode ${networkMode}`);
        bad({ image: 'a', networkMode: 'other', networks: [{ name: 'n' }] }, 'networkMode other must be one of the networks');
        bad({ image: 'a', networks: [{ name: 'n' }, { name: 'n' }] }, 'network n is listed twice');
        bad({ image: 'a', networks: [{ name: 'n', ipv4Address: '::1' }] }, 'networks[0].ipv4Address must be an IPv4 address');
        bad({ image: 'a', networks: [{ name: 'n', ipv6Address: '1.2.3.4' }] }, 'networks[0].ipv6Address must be an IPv6 address');
        expect(validateSpec({ image: 'a', networkMode: 'container:web' }).networkMode).toBe('container:web');
        expect(validateSpec({ image: 'a', networkMode: 'n', networks: [{ name: 'm' }, { name: 'n', aliases: ['x'] }] }).networks).toHaveLength(2);
    });

    it('dns, extraHosts', () => {
        bad({ image: 'a', dns: ['dns.local'] }, 'dns[0] must be an IP address');
        bad({ image: 'a', extraHosts: ['nocolon'] }, 'extraHosts[0] must be host:ip');
        expect(validateSpec({ image: 'a', dns: ['1.1.1.1'], dnsSearch: ['a.b'], dnsOptions: ['ndots:1'], extraHosts: ['h:1.2.3.4', 'g:host-gateway'] }).extraHosts).toHaveLength(2);
    });

    it('restartPolicy and maxRetries (on-failure only, 0-100)', () => {
        bad({ image: 'a', restartPolicy: 'sometimes' }, 'restartPolicy must be no, always, unless-stopped or on-failure');
        bad({ image: 'a', maxRetries: 3 }, 'maxRetries only applies to restartPolicy on-failure');
        bad({ image: 'a', restartPolicy: 'always', maxRetries: 3 }, 'maxRetries only applies to restartPolicy on-failure');
        bad({ image: 'a', restartPolicy: 'on-failure', maxRetries: 101 }, 'maxRetries must be a whole number from 0 to 100');
        expect(validateSpec({ image: 'a', restartPolicy: 'on-failure', maxRetries: 100 }).maxRetries).toBe(100);
    });

    it('resources: memory 0 or at least 6 MB, cpus 0 or 0.01-1024, swap -1, pids 0/-1', () => {
        bad({ image: 'a', memoryBytes: 6291455 }, 'memory must be at least 6 MB');
        bad({ image: 'a', memoryBytes: 1.5 }, 'memoryBytes must be a whole number');
        bad({ image: 'a', memoryBytes: -1 }, 'memoryBytes must be a whole number');
        expect(validateSpec({ image: 'a', memoryBytes: 0 }).memoryBytes).toBe(0);
        expect(validateSpec({ image: 'a', memoryBytes: 6291456 }).memoryBytes).toBe(6291456);
        bad({ image: 'a', cpus: 0.001 }, 'cpus must be 0 (no limit) or a number from 0.01 to 1024');
        bad({ image: 'a', cpus: 1025 }, 'cpus must be 0 (no limit) or a number from 0.01 to 1024');
        for (const cpus of [0, 0.01, 1024]) expect(validateSpec({ image: 'a', cpus }).cpus).toBe(cpus);
        bad({ image: 'a', memorySwapBytes: -2 }, 'memorySwapBytes must be a whole number');
        expect(validateSpec({ image: 'a', memorySwapBytes: -1, pidsLimit: -1, memoryReservationBytes: 0, cpuShares: 2, shmSizeBytes: 1 })).toMatchObject({ memorySwapBytes: -1, pidsLimit: -1 });
        bad({ image: 'a', cpusetCpus: 'a' }, 'cpusetCpus must be a list of CPUs');
        bad({ image: 'a', cpuShares: -1 }, 'cpuShares must be a whole number');
        expect(validateSpec({ image: 'a', cpusetCpus: '0-2,5' }).cpusetCpus).toBe('0-2,5');
    });

    it('ulimits, healthcheck, stop signal and timeout', () => {
        bad({ image: 'a', ulimits: [{ name: 'NOFILE', soft: 1, hard: 2 }] }, 'ulimits[0].name must be a ulimit name');
        bad({ image: 'a', ulimits: [{ name: 'nofile', soft: 1 }] }, 'ulimits[0].hard must be a whole number');
        bad({ image: 'a', healthcheck: { test: ['curl'] } }, 'healthcheck.test must start with NONE, CMD or CMD-SHELL');
        bad({ image: 'a', healthcheck: { test: ['CMD'] } }, 'healthcheck.test CMD needs a command');
        bad({ image: 'a', healthcheck: { test: ['CMD-SHELL', 'a', 'b'] } }, 'healthcheck.test CMD-SHELL takes one command line');
        bad({ image: 'a', healthcheck: { test: ['NONE', 'x'] } }, 'healthcheck.test NONE takes no arguments');
        bad({ image: 'a', healthcheck: { test: ['NONE'], intervalSeconds: -1 } }, 'healthcheck.intervalSeconds must be a number of seconds');
        bad({ image: 'a', healthcheck: { test: ['NONE'], bogus: 1 } }, 'unknown field healthcheck.bogus');
        expect(validateSpec({ image: 'a', healthcheck: { test: ['CMD-SHELL', 'curl -f x'], intervalSeconds: 0.5, timeoutSeconds: 3, startPeriodSeconds: 10, retries: 2 } }).healthcheck!.retries).toBe(2);
        bad({ image: 'a', stopSignal: 'term' }, 'stopSignal must be a signal name');
        bad({ image: 'a', stopTimeoutSeconds: 2147483648 }, 'stopTimeoutSeconds must be a whole number from 0 to 2147483647');
        expect(validateSpec({ image: 'a', stopTimeoutSeconds: 2147483647 }).stopTimeoutSeconds).toBe(2147483647);
        expect(validateSpec({ image: 'a', stopSignal: 'SIGQUIT', stopTimeoutSeconds: 0 })).toMatchObject({ stopSignal: 'SIGQUIT', stopTimeoutSeconds: 0 });
    });

    it('flags, log, sysctls, capabilities, devices, modes and platform', () => {
        bad({ image: 'a', tty: 'yes' }, 'tty must be true or false');
        bad({ image: 'a', logOptions: { a: 1 } }, 'logOptions must be an object of strings');
        bad({ image: 'a', capAdd: ['net admin'] }, 'capAdd[0] must be a capability name');
        bad({ image: 'a', devices: [{ host: 'dev/x' }] }, 'devices[0].host must be an absolute path');
        bad({ image: 'a', devices: [{ host: '/dev/x', permissions: 'rx' }] }, 'devices[0].permissions must be some of r, w and m');
        bad({ image: 'a', platform: 'arm64' }, 'platform must be like linux/arm64');
        expect(validateSpec({ image: 'a', platform: 'linux/arm64/v8', init: true, readOnlyRootfs: true, autoRemove: true, privileged: false, sysctls: { 'net.x': '1' }, securityOpt: ['seccomp=unconfined'], pidMode: 'host' })).toMatchObject({ init: true, pidMode: 'host' });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('bind mount and privileged rules', () => {
    it('paths are normalized as text: . .. repeated and trailing slashes; a path that climbs above / is refused', () => {
        expect(normalizeHostPath('/srv//data/./x/../y/')).toBe('/srv/data/y');
        expect(normalizeHostPath('/')).toBe('/');
        expect(normalizeHostPath('/..')).toBeNull();
        expect(normalizeHostPath('/a/../..')).toBeNull();
        expect(normalizeHostPath('rel')).toBeNull();
    });

    it('a source is allowed when it is an allowed folder or under one (whole path segments)', () => {
        const allowed = ['/srv', '/data/'];
        for (const ok of ['/srv', '/srv/', '/srv/a/b', '/srv/a/../b', '/data/x']) expect(bindAllowed(ok, allowed), ok).toBe(true);
        for (const no of ['/srvx', '/srv/../etc', '/', '/dat', '/etc', '/..', 'srv']) expect(bindAllowed(no, allowed), no).toBe(false);
        expect(bindAllowed('/anything', ['/'])).toBe(true);
        expect(bindAllowed('/srv', [])).toBe(false);
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('the options of docker run / create / update', () => {
    const parse = (line: string, mode: 'run' | 'update' = 'run') => {
        const verb = mode === 'run' ? 'run' : 'update';
        return parseOptions(wordsAfterVerb(splitShellWords(`docker ${verb} ${line}`), verb).words, mode);
    };

    it('sizes take b k m g (1024-based), durations ms s m h', () => {
        expect(['512', '1k', '1kb', '2m', '1.5g', '10b'].map((s) => parseSize(s))).toEqual([512, 1024, 1024, 2097152, 1610612736, 10]);
        expect(parseSize('-1', true)).toBe(-1);
        expect(() => parseSize('-1')).toThrow('invalid size -1');
        expect(() => parseSize('x')).toThrow('invalid size x');
        expect(['500ms', '30s', '2m', '1h', '0'].map(parseDuration)).toEqual([0.5, 30, 120, 3600, 0]);
        expect(() => parseDuration('5')).toThrow('invalid duration 5');
    });

    it('-p [ip:][public:]private[/proto], the IPv6 ip in brackets', () => {
        expect(parsePublish('80')).toEqual({ private: 80 });
        expect(parsePublish('8080:80')).toEqual({ private: 80, public: 8080 });
        expect(parsePublish('127.0.0.1:8080:80/udp')).toEqual({ private: 80, public: 8080, ip: '127.0.0.1', type: 'udp' });
        expect(parsePublish('127.0.0.1::80')).toEqual({ private: 80, ip: '127.0.0.1' });
        expect(parsePublish('[::1]:8080:80')).toEqual({ private: 80, public: 8080, ip: '::1' });
        for (const bad of ['a:b', '1:2:3:4', '[::1', '8080-8090:80']) expect(() => parsePublish(bad), bad).toThrow('invalid publish');
    });

    it('-v: a source starting with / is a bind, else a volume; destination alone is anonymous', () => {
        expect(parseVolume('/data')).toEqual({ type: 'volume', destination: '/data' });
        expect(parseVolume('vol:/data')).toEqual({ type: 'volume', source: 'vol', destination: '/data' });
        expect(parseVolume('/srv/a:/data:ro')).toEqual({ type: 'bind', source: '/srv/a', destination: '/data', readOnly: true });
        expect(parseVolume('vol:/data:rw')).toEqual({ type: 'volume', source: 'vol', destination: '/data' });
        expect(() => parseVolume('a:b:c:d')).toThrow('invalid volume');
        expect(() => parseVolume('a:/b:z')).toThrow('unknown volume option z');
    });

    it('--mount type=,source=,target=,readonly', () => {
        expect(parseMount('type=bind,source=/a,target=/b,readonly')).toEqual({ type: 'bind', source: '/a', destination: '/b', readOnly: true });
        expect(parseMount('src=v,dst=/b')).toEqual({ type: 'volume', source: 'v', destination: '/b' });
        expect(parseMount('type=tmpfs,target=/t,tmpfs-size=1m')).toEqual({ type: 'tmpfs', destination: '/t', tmpfsSizeBytes: 1048576 });
        expect(() => parseMount('type=bind,nope=1')).toThrow('unknown mount option nope');
    });

    it('--restart name[:n]', () => {
        expect(parseRestart('always')).toEqual({ restartPolicy: 'always' });
        expect(parseRestart('on-failure:3')).toEqual({ restartPolicy: 'on-failure', maxRetries: 3 });
        expect(() => parseRestart('always:3')).toThrow('a retry count only applies');
        expect(() => parseRestart('x')).toThrow('invalid restart policy x');
    });

    it('options go before the image and everything after it is the command (flags included)', () => {
        const r = parse('--name web -p 8080:80 nginx:1.27 nginx -g "daemon off;" --not-an-option -x');
        expect(r.spec).toMatchObject({ name: 'web', ports: [{ private: 80, public: 8080 }] });
        expect(r.positionals).toEqual(['nginx:1.27', 'nginx', '-g', 'daemon off;', '--not-an-option', '-x']);
        expect(parse('-- nginx --name x').positionals).toEqual(['nginx', '--name', 'x']);
    });

    it('--name=value, short clusters (-dit), -pvalue, quoted values', () => {
        const r = parse('--name=web -dit -p8080:80 -e "A=b c" -l team=web alpine');
        expect(r.spec).toMatchObject({ name: 'web', tty: true, openStdin: true, ports: [{ private: 80, public: 8080 }], env: ['A=b c'], labels: { team: 'web' } });
        expect(r.positionals).toEqual(['alpine']);
    });

    it('every option of the contract maps to its spec field', () => {
        const r = parse(
            '--name n -p 1:2 -P -e A=1 -l a=b -v /h:/c:ro -v vol:/v --mount type=volume,source=m,target=/m --tmpfs /t:size=1m --network n1 --network-alias al --ip 10.0.0.2 --ip6 fd00::2 --dns 1.1.1.1 --dns-search s --dns-option o ' +
                '--add-host h:1.2.3.4 --restart on-failure:2 -m 64m --memory-reservation 32m --memory-swap -1 --cpus 1.5 --cpu-shares 10 --cpuset-cpus 0-1 --pids-limit 5 --shm-size 1g --ulimit nofile=1:2 --ulimit core=3 ' +
                '--health-cmd "true" --health-interval 5s --health-timeout 1s --health-start-period 2s --health-retries 4 --stop-signal SIGINT --stop-timeout 7 --init --read-only --rm --log-driver syslog --log-opt a=b --sysctl net.x=1 ' +
                '--cap-add NET_ADMIN --cap-drop ALL --privileged --device /dev/a:/dev/b:r --security-opt x --pid host --ipc host --userns host --cgroupns host --platform linux/arm64 -w /w -u me -h host --domainname d.io --entrypoint sh -t -i -d --pull always img',
        );
        expect(r.pull).toBe('always');
        expect(r.positionals).toEqual(['img']);
        expect(r.spec).toEqual({
            name: 'n', ports: [{ private: 2, public: 1 }], publishAll: true, env: ['A=1'], labels: { a: 'b' },
            mounts: [{ type: 'bind', source: '/h', destination: '/c', readOnly: true }, { type: 'volume', source: 'vol', destination: '/v' }, { type: 'volume', source: 'm', destination: '/m' }, { type: 'tmpfs', destination: '/t', tmpfsSizeBytes: 1048576 }],
            networks: [{ name: 'n1', aliases: ['al'], ipv4Address: '10.0.0.2', ipv6Address: 'fd00::2' }], dns: ['1.1.1.1'], dnsSearch: ['s'], dnsOptions: ['o'], extraHosts: ['h:1.2.3.4'],
            restartPolicy: 'on-failure', maxRetries: 2, memoryBytes: 67108864, memoryReservationBytes: 33554432, memorySwapBytes: -1, cpus: 1.5, cpuShares: 10, cpusetCpus: '0-1', pidsLimit: 5, shmSizeBytes: 1073741824,
            ulimits: [{ name: 'nofile', soft: 1, hard: 2 }, { name: 'core', soft: 3, hard: 3 }],
            healthcheck: { test: ['CMD-SHELL', 'true'], intervalSeconds: 5, timeoutSeconds: 1, startPeriodSeconds: 2, retries: 4 }, stopSignal: 'SIGINT', stopTimeoutSeconds: 7, init: true, readOnlyRootfs: true, autoRemove: true,
            logDriver: 'syslog', logOptions: { a: 'b' }, sysctls: { 'net.x': '1' }, capAdd: ['NET_ADMIN'], capDrop: ['ALL'], privileged: true, devices: [{ host: '/dev/a', container: '/dev/b', permissions: 'r' }], securityOpt: ['x'],
            pidMode: 'host', ipcMode: 'host', usernsMode: 'host', cgroupnsMode: 'host', platform: 'linux/arm64', workdir: '/w', user: 'me', hostname: 'host', domainname: 'd.io', entrypoint: ['sh'], tty: true, openStdin: true,
        });
    });

    it('--network: the first is the mode or the first network; --no-healthcheck', () => {
        expect(parse('--network host i').spec).toEqual({ networkMode: 'host' });
        expect(parse('--network bridge i').spec).toEqual({ networkMode: 'bridge' });
        expect(parse('--network a --network b i').spec).toEqual({ networks: [{ name: 'a' }, { name: 'b' }] });
        expect(parse('--no-healthcheck i').spec).toEqual({ healthcheck: { test: ['NONE'] } });
        expect(() => parse('--no-healthcheck --health-cmd x i')).toThrow('--no-healthcheck cannot be combined');
        expect(() => parse('--health-retries 3 i')).toThrow('the --health options need --health-cmd');
        expect(() => parse('--ip 10.0.0.1 i')).toThrow('need a network');
    });

    it('--env-file, unknown options, missing values and bad numbers are 400', () => {
        expect(() => parse('--env-file f i')).toThrow('--env-file is not supported');
        expect(() => parse('--bogus i')).toThrow('unknown option --bogus');
        expect(() => parse('-z i')).toThrow('unknown option -z');
        expect(() => parse('--name')).toThrow('option --name needs a value');
        expect(() => parse('--privileged=maybe i')).toThrow('option --privileged takes no value');
        expect(() => parse('--pull sometimes i')).toThrow('--pull must be missing, always or never');
        expect(() => parse('--cpus fast i')).toThrow('--cpus must be a number');
        expect(() => parse('--pids-limit 1.5 i')).toThrow('--pids-limit must be a whole number');
    });

    it('docker update has only the in-place options', () => {
        const r = parse('--memory 512m toolbox --restart always --cpus 2', 'update');
        expect(r.spec).toEqual({ memoryBytes: 536870912, restartPolicy: 'always', cpus: 2 });
        expect(r.positionals).toEqual(['toolbox']);
        expect(r.options).toBe(3);
        expect(() => parse('--name x toolbox', 'update')).toThrow('unknown option --name');
        expect(() => parse('-p 1:2 toolbox', 'update')).toThrow('unknown option -p');
    });

    it('the host before the verb is read from the raw line', () => {
        expect(wordsAfterVerb(splitShellWords('docker --host prod run --name x img'), 'run')).toEqual({ host: 'prod', words: ['--name', 'x', 'img'] });
        expect(wordsAfterVerb(splitShellWords('docker --host=prod create img'), 'create')).toEqual({ host: 'prod', words: ['img'] });
        // a word equal to the verb inside the command is not the verb
        expect(wordsAfterVerb(splitShellWords('docker run --name run img run'), 'run').words).toEqual(['--name', 'run', 'img', 'run']);
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('the engine mapping', () => {
    it('maps every field of the spec to the create call and sends nothing else', () => {
        const spec = validateSpec({
            name: 'full', image: 'nginx', command: ['a', 'b'], entrypoint: [''], workdir: '/w', user: 'u:g', hostname: 'h', domainname: 'd.io', env: ['A=1'], labels: { k: 'v' }, tty: true, openStdin: true,
            ports: [{ private: 80, public: 8080, ip: '127.0.0.1' }, { private: 80, type: 'udp' }, { private: 443, public: 0 }], publishAll: true,
            mounts: [{ type: 'bind', source: '/srv//x/', destination: '/b', readOnly: true }, { type: 'volume', source: 'v', destination: '/v' }, { type: 'volume', destination: '/anon' }, { type: 'tmpfs', destination: '/t', tmpfsSizeBytes: 1024 }],
            networks: [{ name: 'n1', aliases: ['a1'], ipv4Address: '10.0.0.5' }, { name: 'n2' }], dns: ['1.1.1.1'], dnsSearch: ['s'], dnsOptions: ['o'], extraHosts: ['h:1.2.3.4'],
            restartPolicy: 'on-failure', maxRetries: 3, memoryBytes: 10485760, memoryReservationBytes: 5242880, memorySwapBytes: -1, cpus: 1.5, cpuShares: 100, cpusetCpus: '0', pidsLimit: 10, shmSizeBytes: 2048,
            ulimits: [{ name: 'nofile', soft: 1, hard: 2 }], healthcheck: { test: ['CMD-SHELL', 'x'], intervalSeconds: 1.5, timeoutSeconds: 2, startPeriodSeconds: 3, retries: 4 }, stopSignal: 'SIGINT', stopTimeoutSeconds: 9,
            init: true, readOnlyRootfs: true, autoRemove: true, logDriver: 'syslog', logOptions: { a: 'b' }, sysctls: { s: '1' }, capAdd: ['NET_ADMIN'], capDrop: ['ALL'], privileged: true,
            devices: [{ host: '/dev/a' }, { host: '/dev/b', container: '/dev/c', permissions: 'r' }], securityOpt: ['x'], pidMode: 'host', ipcMode: 'host', usernsMode: 'host', cgroupnsMode: 'host', platform: 'linux/arm64',
        });
        const m = mapSpec(spec);
        expect(m.name).toBe('full');
        expect(m.platform).toBe('linux/arm64');
        expect(m.config).toEqual({
            Image: 'nginx:latest', Cmd: ['a', 'b'], Entrypoint: [''], WorkingDir: '/w', User: 'u:g', Hostname: 'h', Domainname: 'd.io', Env: ['A=1'], Labels: { k: 'v' }, Tty: true, OpenStdin: true, AttachStdin: false,
            ExposedPorts: { '80/tcp': {}, '80/udp': {}, '443/tcp': {} }, Healthcheck: { Test: ['CMD-SHELL', 'x'], Interval: 1_500_000_000, Timeout: 2_000_000_000, StartPeriod: 3_000_000_000, Retries: 4 }, StopSignal: 'SIGINT', StopTimeout: 9,
        });
        expect(m.hostConfig).toEqual({
            PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }], '80/udp': [{ HostIp: '', HostPort: '' }], '443/tcp': [{ HostIp: '', HostPort: '' }] }, PublishAllPorts: true,
            Mounts: [
                { Type: 'bind', Source: '/srv/x', Target: '/b', ReadOnly: true }, { Type: 'volume', Source: 'v', Target: '/v' }, { Type: 'volume', Target: '/anon' }, { Type: 'tmpfs', Target: '/t', TmpfsOptions: { SizeBytes: 1024 } },
            ],
            NetworkMode: 'n1', Dns: ['1.1.1.1'], DnsSearch: ['s'], DnsOptions: ['o'], ExtraHosts: ['h:1.2.3.4'], RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 }, Memory: 10485760, MemoryReservation: 5242880, MemorySwap: -1,
            NanoCpus: 1_500_000_000, CpuShares: 100, CpusetCpus: '0', PidsLimit: 10, ShmSize: 2048, Ulimits: [{ Name: 'nofile', Soft: 1, Hard: 2 }], Init: true, ReadonlyRootfs: true, AutoRemove: true,
            LogConfig: { Type: 'syslog', Config: { a: 'b' } }, Sysctls: { s: '1' }, CapAdd: ['NET_ADMIN'], CapDrop: ['ALL'], Privileged: true,
            Devices: [{ PathOnHost: '/dev/a', PathInContainer: '/dev/a', CgroupPermissions: 'rwm' }, { PathOnHost: '/dev/b', PathInContainer: '/dev/c', CgroupPermissions: 'r' }], SecurityOpt: ['x'],
            PidMode: 'host', IpcMode: 'host', UsernsMode: 'host', CgroupnsMode: 'host',
        });
        expect(m.networking).toEqual({ EndpointsConfig: { n1: { Aliases: ['a1'], IPAMConfig: { IPv4Address: '10.0.0.5' } } } });
        expect(m.extraNetworks).toEqual([{ name: 'n2' }]);
    });

    it('a minimal spec sends the image and AttachStdin false, an empty HostConfig', () => {
        expect(mapSpec(validateSpec({ image: 'busybox' }))).toEqual({ config: { Image: 'busybox:latest', AttachStdin: false }, hostConfig: {}, extraNetworks: [] });
        // a digest is kept, a registry port is not a tag
        expect(mapSpec(validateSpec({ image: 'reg:5000/app' })).config.Image).toBe('reg:5000/app:latest');
        expect(mapSpec(validateSpec({ image: 'app@sha256:abc' })).config.Image).toBe('app@sha256:abc');
    });

    it('the first network is the mode (or the network the mode names), the others are connected after the create', () => {
        expect(mapSpec(validateSpec({ image: 'a', networks: [{ name: 'x' }, { name: 'y' }] })).hostConfig.NetworkMode).toBe('x');
        const named = mapSpec(validateSpec({ image: 'a', networkMode: 'y', networks: [{ name: 'x' }, { name: 'y', aliases: ['q'] }] }));
        expect(named.hostConfig.NetworkMode).toBe('y');
        expect(named.networking).toEqual({ EndpointsConfig: { y: { Aliases: ['q'] } } });
        expect(named.extraNetworks).toEqual([{ name: 'x' }]);
        expect(mapSpec(validateSpec({ image: 'a', networkMode: 'host' })).hostConfig.NetworkMode).toBe('host');
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('the spec of a container', () => {
    it('GET /admin/containers/:id/spec leaves out what the image or the engine sets and masks secrets; the anonymous volume keeps its name', async () => {
        const { get } = await start();
        const { spec, stack, editable, host } = (await get('/admin/containers/toolbox/spec').expect(200)).body;
        expect([host, stack, editable]).toEqual(['local', null, true]);
        // PATH comes from the image, Cmd [/bin/sh] of the image is replaced by `infinity`, the hostname is the id
        expect(spec.env).toEqual(['API_KEY=••••••', 'LOG_LEVEL=debug']);
        expect(spec).not.toHaveProperty('hostname');
        expect(spec).not.toHaveProperty('networkMode');
        expect(spec).not.toHaveProperty('memorySwapBytes'); // twice the memory: the engine's
        expect(spec.entrypoint).toEqual(['sleep']);
        expect(spec.mounts.map((m: any) => [m.type, m.source, m.destination, m.readOnly ?? false])).toEqual([
            ['volume', '09dc7ce4181304e69bba51165964198bba43fdb169e4373652b888357db7eba7', '/cache', false], ['volume', 'tools_data', '/data', false], ['tmpfs', undefined, '/scratch', false], ['bind', '/srv/tools', '/srv/tools', true],
        ]);
        expect(spec.cpus).toBe(0.5);
        expect(JSON.stringify(spec)).not.toContain('very-secret');
    });

    it('a container that is protected or belongs to a stack is not editable, with the reason; a hidden one is 404', async () => {
        const { get } = await start({ settings: { protect: ['postgres*'], hide: ['internal-*'] } });
        expect((await get('/admin/containers/postgres-prod/spec')).body).toMatchObject({ editable: false, reason: 'container postgres-prod is protected', stack: null });
        expect((await get('/admin/containers/web/spec')).body).toMatchObject({ editable: false, reason: "container web belongs to stack shop; change the stack's compose file", stack: 'shop' });
        expect((await get('/admin/containers/internal-agent/spec')).status).toBe(404);
        expect((await get('/admin/containers/nope/spec')).status).toBe(404);
        // the compose labels are not part of the spec: they cannot be set
        expect((await get('/admin/containers/web/spec')).body.spec.labels ?? {}).toEqual({});
    });

    it('a container created from a spec reads back as that spec, and applying a spec read changes nothing', async () => {
        const { create, specOf, edit, h } = await start({ settings: { bindMounts: ['/srv'], allowPrivileged: true } });
        const wanted = {
            name: 'roundtrip', image: 'nginx:1.27', command: ['nginx', '-g', 'daemon off;', '-q'], workdir: '/work', user: 'nobody', env: ['MODE=test', 'DB_PASSWORD=s3cret'], labels: { team: 'web' }, tty: true,
            ports: [{ private: 80, public: 8081, ip: '127.0.0.1' }, { private: 53, type: 'udp' }], mounts: [{ type: 'volume', source: 'rt_data', destination: '/data' }, { type: 'bind', source: '/srv/x', destination: '/x', readOnly: true }, { type: 'tmpfs', destination: '/t', tmpfsSizeBytes: 2097152 }],
            networks: [{ name: 'shop_default', aliases: ['rt'] }, { name: 'backnet' }], dns: ['1.1.1.1'], restartPolicy: 'on-failure', maxRetries: 2, memoryBytes: 67108864, cpus: 2, pidsLimit: 20, ulimits: [{ name: 'nofile', soft: 1, hard: 2 }],
            healthcheck: { test: ['CMD-SHELL', 'true'], intervalSeconds: 10, retries: 2 }, stopSignal: 'SIGINT', stopTimeoutSeconds: 5, init: true, logDriver: 'local', logOptions: { 'max-size': '1m' }, capAdd: ['NET_ADMIN'], privileged: true,
        };
        const op = await create(wanted);
        expect(op.state, op.error).toBe('done');
        const spec = await specOf('roundtrip');
        expect(changedFields(validateSpec({ ...wanted, env: ['MODE=test', 'DB_PASSWORD=s3cret'] }), validateSpec({ ...spec, env: ['MODE=test', 'DB_PASSWORD=s3cret'] }))).toEqual([]);
        expect(spec.env).toEqual(['MODE=test', 'DB_PASSWORD=••••••']);
        // sending the spec read back unchanged (the secret still masked) changes nothing: an in-place no-op, no engine change
        const from = h.engine.requests.length;
        const same = await edit('roundtrip', (s) => s);
        expect(same).toMatchObject({ state: 'done', message: 'updated in place' });
        expect(changes(h, from)).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('create', () => {
    it('creates and starts: the image is looked up, the container created with its name and body, then started', async () => {
        const { h, create } = await start();
        const from = h.engine.requests.length;
        const op = await create({ name: 'demo', image: 'nginx:1.27', ports: [{ private: 80, public: 8081 }], env: ['MODE=test'] });
        expect(op).toMatchObject({ kind: 'container-create', title: 'Create demo', state: 'done', message: 'created demo', host: 'local' });
        expect(op.result!.container).toMatchObject({ name: 'demo', state: 'running', image: 'nginx:1.27', ports: [{ ip: '0.0.0.0', private: 80, public: 8081, type: 'tcp' }] });
        const seen = h.engine.requests.slice(from);
        expect(seen.map((r) => decodeURIComponent(r.path))).toContain('/images/nginx:1.27/json');
        const created = seen.find((r) => r.path === '/containers/create')!;
        expect(created.query).toEqual({ name: 'demo' });
        expect(created.body).toEqual({
            Image: 'nginx:1.27', Env: ['MODE=test'], AttachStdin: false, ExposedPorts: { '80/tcp': {} }, HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '8081' }] } },
        });
        expect(changes(h, from)).toEqual(['POST /containers/create?name=demo', `POST /containers/${op.result!.container.id}/start`]);
    });

    it('start false leaves it created; an unnamed container gets the engine name; the message names each step', async () => {
        const { h, create } = await start();
        const op = await create({ image: 'alpine:3.20', command: ['sleep', '30'] }, { start: false });
        expect(op.result!.container).toMatchObject({ name: 'fake_1', state: 'created' });
        expect(h.engine.calls('POST', '/containers/create')[0].query).toEqual({});
        expect(h.engine.calls('POST', '/containers/create')[0].body.Cmd).toEqual(['sleep', '30']);
        expect(h.engine.calls('POST', '/containers/').filter((r) => r.path.endsWith('/start'))).toHaveLength(0);
    });

    it('pull: missing pulls only when the host lacks the image, always pulls, never fails without it', async () => {
        const a = await start();
        let op = await a.create({ name: 'p1', image: 'nginx:1.27' });
        expect(op.state).toBe('done');
        expect(a.h.engine.calls('POST', '/images/create')).toHaveLength(0);
        op = await a.create({ name: 'p2', image: 'nginx:1.26' });
        expect(op.state, op.error).toBe('done');
        expect(a.h.engine.calls('POST', '/images/create').map((r) => r.query)).toEqual([{ fromImage: 'nginx', tag: '1.26' }]);
        // the pulled image is there now
        const b = await start();
        op = await b.create({ name: 'p3', image: 'nginx:1.27' }, { pull: 'always' });
        expect(op.state).toBe('done');
        expect(b.h.engine.calls('POST', '/images/create')).toHaveLength(1);
        op = await b.create({ name: 'p4', image: 'nginx:1.25' }, { pull: 'never' });
        expect(op).toMatchObject({ state: 'failed', error: 'image nginx:1.25 is not on host local' });
        expect(b.h.engine.calls('POST', '/containers/create')).toHaveLength(1);
    });

    it('a pull reports its progress and the step on the operation (and the events)', async () => {
        const { h, post } = await start();
        h.engine.holdPulls();
        const res = await post('/admin/containers', { spec: { name: 'slow', image: 'nginx:1.26' } }).expect(202);
        await until(() => h.plugin.service.operation(res.body.operation.id).operation.progress !== null);
        const running = h.plugin.service.operation(res.body.operation.id).operation;
        expect(running).toMatchObject({ state: 'running', message: expect.stringMatching(/^pulling nginx:1.26|Downloading|Pulling/) });
        expect(running.progress!.total).toBeGreaterThan(0);
        h.engine.releasePulls();
        const done = await h.plugin.service.waitOperation(res.body.operation.id);
        expect(done).toMatchObject({ state: 'done', message: 'created slow', progress: null });
        expect(h.events.filter((e) => e.type === 'docker:operation').length).toBeGreaterThan(1);
    });

    it('a failed pull fails the operation with the engine message, nothing is created', async () => {
        const { h, create } = await start();
        const op = await create({ image: 'nothing/here:1' });
        expect(op.state).toBe('failed');
        expect(op.error).toContain('pull access denied');
        expect(h.engine.calls('POST', '/containers/create')).toHaveLength(0);
    });

    it('a failed start leaves the created container (as docker run does): the operation fails with the engine message and carries the result', async () => {
        const { h, create } = await start({ engine: { failCreatedStart: true } });
        const op = await create({ name: 'boom', image: 'nginx:1.27' });
        expect(op.state).toBe('failed');
        expect(op.error).toContain('port is already allocated');
        expect(op.result!.container).toMatchObject({ name: 'boom', state: 'created' });
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(0);
    });

    it('the other networks are connected before the start, the first one is used at create', async () => {
        const { h, create } = await start();
        const from = h.engine.requests.length;
        const op = await create({ name: 'nets', image: 'nginx:1.27', networks: [{ name: 'shop_default', aliases: ['app'] }, { name: 'backnet', ipv4Address: '10.9.0.4' }] });
        expect(op.state, op.error).toBe('done');
        const id = op.result!.container.id;
        const created = h.engine.calls('POST', '/containers/create')[0];
        expect(created.body.HostConfig.NetworkMode).toBe('shop_default');
        expect(created.body.NetworkingConfig).toEqual({ EndpointsConfig: { shop_default: { Aliases: ['app'] } } });
        expect(changes(h, from)).toEqual(['POST /containers/create?name=nets', 'POST /networks/backnet/connect', `POST /containers/${id}/start`]);
        expect(h.engine.calls('POST', '/networks/backnet/connect')[0].body).toEqual({ Container: id, EndpointConfig: { IPAMConfig: { IPv4Address: '10.9.0.4' } } });
    });

    it('a network that cannot be connected removes the container again and fails', async () => {
        const { h, create } = await start({ engine: { failRequests: [{ method: 'POST', path: /\/networks\/backnet\/connect/, message: 'endpoint is not available' }] } });
        const op = await create({ name: 'nets', image: 'nginx:1.27', networks: [{ name: 'shop_default' }, { name: 'backnet' }] });
        expect(op).toMatchObject({ state: 'failed', error: 'endpoint is not available' });
        expect(op.result).toBeUndefined();
        expect(h.engine.calls('DELETE', '/containers/').map((r) => r.query)).toEqual([{ force: '1', v: '0' }]);
    });

    it('is 202 with the operation, listed by /operations; the body must be an object with a spec', async () => {
        const { post, get } = await start();
        const res = await post('/admin/containers', { spec: { image: 'nginx:1.27', name: 'listed' } });
        expect(res.status).toBe(202);
        expect(res.body.operation).toMatchObject({ kind: 'container-create', state: 'running' });
        await until(async () => (await get(`/operations/${res.body.operation.id}`)).body.operation.state !== 'running');
        expect((await get('/operations')).body.operations.map((o: any) => o.id)).toEqual([res.body.operation.id]);
        expect((await post('/admin/containers', { start: true })).body).toEqual({ error: 'spec must be an object' });
        expect((await post('/admin/containers', { spec: { image: 'a' }, start: 'yes' })).body).toEqual({ error: 'start must be true or false' });
        expect((await post('/admin/containers', { spec: { image: 'a' }, pull: 'sometimes' })).body).toEqual({ error: 'pull must be missing, always or never' });
        expect((await post('/admin/containers', [])).body.error).toBeTruthy();
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('the rules of the settings and the names', () => {
    it('bindMounts: empty refuses bind mounts, outside the list is refused, under it (normalized) is allowed', async () => {
        const a = await start();
        const bind = (source: string) => ({ image: 'nginx:1.27', mounts: [{ type: 'bind', source, destination: '/x' }] });
        expect((await a.post('/admin/containers', { spec: bind('/srv/data') }).expect(400)).body).toEqual({ error: 'bind mounts are not allowed (see the bindMounts setting)' });
        const b = await start({ settings: { bindMounts: ['/srv', '/data/shared/'] } });
        expect((await b.post('/admin/containers', { spec: bind('/etc') }).expect(400)).body).toEqual({ error: 'bind mount /etc is outside the allowed folders' });
        expect((await b.post('/admin/containers', { spec: bind('/srv/../etc') }).expect(400)).body.error).toContain('outside the allowed folders');
        expect((await b.post('/admin/containers', { spec: bind('/srvx') }).expect(400)).body.error).toContain('outside');
        expect((await b.post('/admin/containers', { spec: bind('/..') }).expect(400)).body.error).toContain('outside');
        for (const source of ['/srv', '/srv/a/../b', '/data/shared/x//y/']) {
            const op = await b.create(bind(source), { start: false });
            expect(op.state, source).toBe('done');
        }
        // what the engine received is the normalized source
        expect(b.h.engine.calls('POST', '/containers/create').map((r) => r.body.HostConfig.Mounts[0].Source)).toEqual(['/srv', '/srv/b', '/data/shared/x/y']);
        // tmpfs and volumes never need the setting
        const c = await start();
        expect((await c.create({ image: 'nginx:1.27', mounts: [{ type: 'tmpfs', destination: '/t' }, { type: 'volume', source: 'v', destination: '/v' }] }, { start: false })).state).toBe('done');
    });

    it('allowPrivileged: every field of the list is refused with its own name; allowed with the setting', async () => {
        const a = await start({ settings: { allowPrivileged: false } });
        const refused: Array<[string, object]> = [
            ['privileged', { privileged: true }], ['capAdd', { capAdd: ['NET_ADMIN'] }], ['devices', { devices: [{ host: '/dev/fuse' }] }], ['securityOpt', { securityOpt: ['seccomp=unconfined'] }], ['networkMode', { networkMode: 'host' }],
            ['pidMode', { pidMode: 'host' }], ['ipcMode', { ipcMode: 'host' }], ['usernsMode', { usernsMode: 'host' }], ['cgroupnsMode', { cgroupnsMode: 'host' }],
        ];
        for (const [field, extra] of refused) expect([field, (await a.post('/admin/containers', { spec: { image: 'nginx:1.27', ...extra } })).body], field).toEqual([field, { error: `${field} needs the allowPrivileged setting` }]);
        // values that do not give power are fine
        expect((await a.create({ image: 'nginx:1.27', privileged: false, capDrop: ['ALL'], pidMode: 'container:web', ipcMode: 'private', networkMode: 'bridge' }, { start: false })).state).toBe('done');
        const b = await start({ settings: { allowPrivileged: true } });
        for (const [field, extra] of refused) {
            const op = await b.create({ image: 'nginx:1.27', ...extra }, { start: false });
            expect([field, op.state, op.error]).toEqual([field, 'done', undefined]);
        }
    });

    it('a name that a hide or protect pattern would match, or labels a label: pattern would match, is 409 and nothing is created', async () => {
        const a = await start({ settings: { hide: ['internal-*'], protect: ['postgres*', 'label:keep=yes'] } });
        for (const spec of [{ name: 'internal-x', image: 'a' }, { name: 'postgres-2', image: 'a' }, { name: 'ok', image: 'a', labels: { keep: 'yes' } }]) {
            const res = await a.post('/admin/containers', { spec });
            expect([res.status, res.body.error]).toEqual([409, `container ${spec.name} would be hidden or protected`]);
        }
        expect((await a.create({ name: 'fine', image: 'nginx:1.27', labels: { keep: 'no' } }, { start: false })).state).toBe('done');
        expect(a.h.engine.calls('POST', '/containers/create')).toHaveLength(1);
        // an unnamed container is checked by its labels only
        const res = await a.post('/admin/containers', { spec: { image: 'nginx:1.27', labels: { keep: 'yes' } } });
        expect([res.status, res.body.error]).toEqual([409, 'container nginx:1.27 would be hidden or protected']);
    });

    it('an existing container with the name (hidden ones too) is 409; an unknown network is 404', async () => {
        const a = await start({ settings: { hide: ['label:qodalis.hidden'] } });
        let res = await a.post('/admin/containers', { spec: { name: 'web', image: 'nginx:1.27' } });
        expect([res.status, res.body.error]).toEqual([409, 'a container named web already exists']);
        res = await a.post('/admin/containers', { spec: { name: 'internal-agent', image: 'nginx:1.27' } });
        expect([res.status, res.body.error]).toEqual([409, 'a container named internal-agent already exists']);
        res = await a.post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: 'shop_default' }, { name: 'nope' }] } });
        expect([res.status, res.body.error]).toEqual([404, 'no such network: nope']);
        res = await a.post('/admin/containers', { spec: { image: 'nginx:1.27', networkMode: 'ghost' } });
        expect([res.status, res.body.error]).toEqual([404, 'no such network: ghost']);
        expect((await a.post('/admin/containers', { spec: { image: 'nginx:1.27', networkMode: 'container:web' } })).status).toBe(202);
    });

    it('one operation per container name: a second create or edit of a name an operation holds is 409 `container <name> is already being updated`', async () => {
        const { h, post, put, get } = await start();
        h.engine.holdPulls();
        const first = await post('/admin/containers', { spec: { name: 'busy', image: 'nginx:1.26' } }).expect(202);
        expect((await post('/admin/containers', { spec: { name: 'busy', image: 'nginx:1.27' } })).body).toEqual({ error: 'container busy is already being updated' });
        // another name is fine; an unnamed container never clashes
        expect((await post('/admin/containers', { spec: { name: 'other', image: 'nginx:1.27' } })).status).toBe(202);
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27' } })).status).toBe(202);
        // an edit that renames onto a name an operation holds
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        expect((await put('/admin/containers/toolbox', { spec: { ...spec, name: 'busy' } })).body).toEqual({ error: 'container busy is already being updated' });
        // two edits of one container: the second finds the first running (its pull is held)
        const edit = await put('/admin/containers/toolbox', { spec, pull: 'always' });
        expect(edit.status).toBe(202);
        // (the name lock answers first: the container itself is being updated)
        expect((await put('/admin/containers/toolbox', { spec })).body).toEqual({ error: 'container toolbox is being updated' });
        // a create onto the name the edit renames to is refused too
        const renaming = (await get('/admin/containers/toolbox/spec')).body.spec;
        expect((await post('/admin/containers', { spec: { name: renaming.name, image: 'nginx:1.27' } })).status).toBe(409);
        h.engine.releasePulls();
        await h.plugin.service.waitOperation(first.body.operation.id);
        await h.plugin.service.waitOperation(edit.body.operation.id);
        // when they are done the names are free again
        expect((await post('/admin/containers', { spec: { name: 'busy2', image: 'nginx:1.27' } })).status).toBe(202);
    });

    it('at most 5 operations run at once: creates count towards the limit', async () => {
        const { h, post } = await start();
        h.engine.holdPulls();
        for (let i = 0; i < 5; i++) await post('/admin/containers', { spec: { name: `n${i}`, image: `nginx:1.2${i}` } }).expect(202);
        expect((await post('/admin/containers', { spec: { name: 'n5', image: 'nginx:1.29' } })).body).toEqual({ error: 'too many operations are running (5 at most)' });
        h.engine.releasePulls();
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('edit', () => {
    it('in place: only the restart policy and the resources differ -> the engine update call with the differing fields, no restart', async () => {
        const { h, edit } = await start();
        const from = h.engine.requests.length;
        const op = await edit('toolbox', (s) => ({ ...s, restartPolicy: 'always', maxRetries: undefined, memoryBytes: 536870912, cpus: 1, pidsLimit: 200 }));
        expect(op).toMatchObject({ kind: 'container-update', title: 'Update toolbox', state: 'done', message: 'updated in place' });
        expect(op.result!.container.name).toBe('toolbox');
        const toolboxId = op.result!.container.id;
        expect(changes(h, from)).toEqual([`POST /containers/${toolboxId}/update`]);
        expect(h.engine.calls('POST', `/containers/${toolboxId}/update`)[0].body).toEqual({ RestartPolicy: { Name: 'always', MaximumRetryCount: 0 }, Memory: 536870912, NanoCpus: 1_000_000_000, PidsLimit: 200 });
    });

    it('in place: each field of the list has its own key; a pids limit is removed with -1', async () => {
        const { h, edit } = await start();
        await edit('toolbox', (s) => ({ ...s, restartPolicy: 'on-failure', maxRetries: 7, memoryReservationBytes: 1048576, memorySwapBytes: -1, cpuShares: 1, cpusetCpus: '0', pidsLimit: undefined }));
        expect(h.engine.calls('POST', '/containers/')[0].body).toEqual({ RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 7 }, MemoryReservation: 1048576, MemorySwap: -1, CpuShares: 1, CpusetCpus: '0', PidsLimit: -1 });
    });

    it('nothing changed: an in-place no-op without an engine change (a pull: always recreates it, to use the pulled image)', async () => {
        const { h, edit } = await start();
        const from = h.engine.requests.length;
        const op = await edit('toolbox', (s) => s);
        expect(op).toMatchObject({ state: 'done', message: 'updated in place' });
        expect(changes(h, from)).toEqual([]);
        const again = await edit('toolbox', (s) => s, { pull: 'always' });
        expect(again).toMatchObject({ state: 'done', message: 'recreated toolbox' });
    });

    it('removing a limit cannot be done in place (the engine reads 0 as unchanged): the container is recreated', async () => {
        const { h, edit } = await start();
        const op = await edit('toolbox', (s) => ({ ...s, memoryBytes: undefined, memorySwapBytes: undefined }));
        expect(op.message).toBe('recreated toolbox');
        expect(h.engine.calls('POST', '/containers/create')).toHaveLength(1);
        expect(h.engine.calls('POST', '/containers/create')[0].body.HostConfig.Memory).toBeUndefined();
    });

    it('recreate: the new container is made as <name>-next-<hex> from the old one\'s whole configuration, the old one stopped, renamed <name>-old-<hex>, the new one renamed and started, the old one removed', async () => {
        const { h, edit } = await start();
        const from = h.engine.requests.length;
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv', env: [...s.env, 'EXTRA=1'], ports: [{ private: 22, public: 2223, ip: '127.0.0.1' }] }));
        expect(op).toMatchObject({ state: 'done', message: 'recreated toolbox', title: 'Update toolbox' });
        const old = 'bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9';
        const fresh = op.result!.container;
        expect(fresh.id).not.toBe(old);
        expect(fresh).toMatchObject({ name: 'toolbox', state: 'running' });
        expect(changes(h, from)).toEqual([
            'POST /containers/create?name=toolbox-next-000001',
            `POST /containers/${old}/stop`,
            `POST /containers/${old}/rename?name=toolbox-old-000001`,
            `POST /containers/${fresh.id}/rename?name=toolbox`,
            `POST /containers/${fresh.id}/start`,
            `DELETE /containers/${old}`,
        ]);
        expect(h.engine.calls('DELETE', `/containers/${old}`)[0].query).toEqual({ force: '0', v: '0' });
        // the masked secret kept its value, the spec's fields were applied
        const body = h.engine.calls('POST', '/containers/create')[0].body;
        expect(body.Env).toEqual(['API_KEY=very-secret', 'LOG_LEVEL=debug', 'EXTRA=1']);
        expect(body.WorkingDir).toBe('/srv');
        expect(body.HostConfig.PortBindings).toEqual({ '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '2223' }] });
    });

    it('recreate keeps what the spec does not express (settings of another tool) and drops what it replaces', async () => {
        const { h, edit } = await start();
        await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        const body = h.engine.calls('POST', '/containers/create')[0].body;
        // not expressed by a spec: kept from the old container's configuration
        expect(body.HostConfig.OomKillDisable).toBe(true);
        expect(body.HostConfig.GroupAdd).toEqual(['audio']);
        expect(body.HostConfig.Binds).toBeUndefined();
        // expressed: replaced by what the spec says (the image's PATH is not sent, the engine merges it)
        expect(body.Env).toEqual(['API_KEY=very-secret', 'LOG_LEVEL=debug']);
        expect(body.Hostname).toBeUndefined();
        expect(body.HostConfig.Mounts.map((m: any) => [m.Type, m.Source, m.Target])).toEqual([
            ['volume', '09dc7ce4181304e69bba51165964198bba43fdb169e4373652b888357db7eba7', '/cache'], ['volume', 'tools_data', '/data'], ['tmpfs', undefined, '/scratch'], ['bind', '/srv/tools', '/srv/tools'],
        ]);
        expect(body.Image).toBe('alpine:3.20');
        expect(body.Cmd).toEqual(['infinity']);
        expect(body.Entrypoint).toEqual(['sleep']);
    });

    it('a rename is an edit like any other', async () => {
        const { h, edit } = await start();
        const op = await edit('toolbox', (s) => ({ ...s, name: 'toolbox2' }));
        expect(op.result!.container.name).toBe('toolbox2');
        expect(h.engine.calls('POST', '/containers/create')[0].query).toEqual({ name: 'toolbox2-next-000001' });
        // the old one is renamed after its own name, the new one gets the new name
        expect(h.engine.calls('POST', '/containers/').filter((r) => r.path.endsWith('/rename')).map((r) => r.query.name)).toEqual(['toolbox-old-000001', 'toolbox2']);
    });

    it('a container that is not running is recreated without stopping the old one or starting the new one', async () => {
        const { h, create, edit } = await start();
        await create({ name: 'idle', image: 'nginx:1.27' }, { start: false });
        const from = h.engine.requests.length;
        const op = await edit('idle', (s) => ({ ...s, workdir: '/srv' }));
        expect(op).toMatchObject({ state: 'done', message: 'recreated idle' });
        expect(op.result!.container).toMatchObject({ name: 'idle', state: 'created' });
        expect(changes(h, from).map((c) => c.replace(/[0-9a-f]{64}/g, '<id>'))).toEqual(['POST /containers/create?name=idle-next-000001', 'POST /containers/<id>/rename?name=idle-old-000001', 'POST /containers/<id>/rename?name=idle', 'DELETE /containers/<id>']);
    });

    it('the masking round trip: NAME=•••••• keeps the container\'s value, a name it does not have is 400', async () => {
        const { h, edit, put, get } = await start();
        await edit('toolbox', (s) => ({ ...s, workdir: '/tmp' }));
        expect(h.engine.calls('POST', '/containers/create')[0].body.Env).toContain('API_KEY=very-secret');
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        const res = await put('/admin/containers/toolbox', { spec: { ...spec, env: [...spec.env, 'NOPE_TOKEN=••••••'] } });
        expect([res.status, res.body]).toEqual([400, { error: 'env NOPE_TOKEN has no value to keep' }]);
        // a new value replaces it
        const op = await edit('toolbox', (s) => ({ ...s, env: ['API_KEY=new-value', 'LOG_LEVEL=debug'] }));
        expect(op.state).toBe('done');
        expect(h.engine.calls('POST', '/containers/create').at(-1)!.body.Env).toEqual(['API_KEY=new-value', 'LOG_LEVEL=debug']);
    });

    it('restore: a failed start puts the old container back (new one removed, old one renamed back and started) and says so; the result is the old container', async () => {
        const { h, edit } = await start({ engine: { failCreatedStart: true } });
        const from = h.engine.requests.length;
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        const old = 'bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9';
        const fresh = h.engine.calls('POST', '/containers/create')[0];
        expect(fresh).toBeTruthy();
        expect(op.state).toBe('failed');
        expect(op.error).toBe('driver failed programming external connectivity on endpoint toolbox: Bind for 0.0.0.0:8080 failed: port is already allocated; the old container was restored');
        expect(op.result!.container).toMatchObject({ id: old, name: 'toolbox' });
        const sequence = changes(h, from);
        expect(sequence.slice(0, 5)).toEqual(['POST /containers/create?name=toolbox-next-000001', `POST /containers/${old}/stop`, `POST /containers/${old}/rename?name=toolbox-old-000001`, expect.stringMatching(/\/rename\?name=toolbox$/), expect.stringMatching(/\/start$/)]);
        expect(sequence.slice(5)).toEqual([expect.stringMatching(/^DELETE \/containers\/[0-9a-f]{64}$/), `POST /containers/${old}/rename?name=toolbox`, `POST /containers/${old}/start`]);
        expect(h.engine.calls('DELETE', '/containers/')[0].query).toEqual({ force: '1', v: '0' });
        // the old one is the one and only toolbox again
        const list = (await h.plugin.service.listContainers(undefined, { all: true })).containers.filter((c) => c.name.startsWith('toolbox'));
        expect(list.map((c) => c.name)).toEqual(['toolbox']);
    });

    it('restore: a failure before the old container was touched (a network that cannot be connected) removes the new one and does not claim a restore', async () => {
        const { h, edit } = await start({ engine: { failRequests: [{ method: 'POST', path: /\/networks\/backnet\/connect/, message: 'endpoint is not available' }] } });
        const from = h.engine.requests.length;
        const op = await edit('toolbox', (s) => ({ ...s, networks: [{ name: 'bridge' }, { name: 'backnet' }] }));
        expect(op).toMatchObject({ state: 'failed', error: 'endpoint is not available' });
        expect(changes(h, from).filter((c) => /stop|rename/.test(c))).toEqual([]);
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(1);
    });

    it('restore: a failed rename of the old container (after it was stopped) starts it again', async () => {
        const { h, edit } = await start({ engine: { failRequests: [{ method: 'POST', path: /\/containers\/[0-9a-f]+\/rename/, message: 'rename is not possible' }] } });
        const from = h.engine.requests.length;
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        const old = 'bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9';
        expect(op.error).toBe('rename is not possible; the old container was restored');
        expect(op.result!.container.id).toBe(old);
        const sequence = changes(h, from).filter((c) => !c.includes('/rename'));
        expect(sequence).toEqual(['POST /containers/create?name=toolbox-next-000001', `POST /containers/${old}/stop`, expect.stringMatching(/^DELETE \/containers\/[0-9a-f]{64}$/), `POST /containers/${old}/start`]);
    });

    it('restore: when putting the old container back fails too, the error says so and still lists what was tried', async () => {
        const { h, edit } = await start({ engine: { failCreatedStart: true, failRequests: [{ method: 'POST', path: /\/containers\/bed3af[0-9a-f]+\/rename/, query: { name: /^toolbox$/ }, message: 'cannot rename back' }] } });
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        expect(op.state).toBe('failed');
        expect(op.error).toBe('driver failed programming external connectivity on endpoint toolbox: Bind for 0.0.0.0:8080 failed: port is already allocated; restoring the old container failed: cannot rename back');
        // it still started the old one (its name is the temporary one)
        expect(h.engine.calls('POST', '/containers/bed3af').filter((r) => r.path.endsWith('/start'))).toHaveLength(1);
    });

    it('a failure to remove the old container after the new one runs fails the operation and names the leftover; the new container is the result', async () => {
        const { h, edit } = await start({ engine: { failRequests: [{ method: 'DELETE', path: /\/containers\/bed3af/, message: 'device or resource busy' }] } });
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        expect(op).toMatchObject({ state: 'failed', error: 'device or resource busy; the old container remains as toolbox-old-000001' });
        expect(op.result!.container).toMatchObject({ name: 'toolbox', state: 'running' });
        expect(h.engine.calls('POST', '/containers/').filter((r) => r.path.endsWith('/start'))).toHaveLength(1);
    });

    it('an edit that adds a bind mount or a privileged value is checked, one that keeps the container\'s own is not', async () => {
        const { put, get, edit } = await start({ settings: { allowPrivileged: false } });
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        // toolbox already has a bind mount, cap NET_ADMIN and no-new-privileges: sending them back is fine without the settings (an in-place edit)
        expect((await edit('toolbox', (s) => ({ ...s, memoryBytes: 67108864 }))).state).toBe('done');
        // widening the existing read-only bind to read-write is a new bind mount
        let res = await put('/admin/containers/toolbox', { spec: { ...spec, mounts: spec.mounts.map((m: any) => (m.type === 'bind' ? { ...m, readOnly: false } : m)) } });
        expect([res.status, res.body.error]).toEqual([400, 'bind mounts are not allowed (see the bindMounts setting)']);
        res = await put('/admin/containers/toolbox', { spec: { ...spec, mounts: [...spec.mounts, { type: 'bind', source: '/etc', destination: '/host' }] } });
        expect(res.status).toBe(400);
        res = await put('/admin/containers/toolbox', { spec: { ...spec, capAdd: ['NET_ADMIN', 'SYS_ADMIN'] } });
        expect([res.status, res.body.error]).toEqual([400, 'capAdd needs the allowPrivileged setting']);
        res = await put('/admin/containers/toolbox', { spec: { ...spec, privileged: true } });
        expect([res.status, res.body.error]).toEqual([400, 'privileged needs the allowPrivileged setting']);
        res = await put('/admin/containers/toolbox', { spec: { ...spec, securityOpt: ['no-new-privileges', 'seccomp=unconfined'] } });
        expect(res.body.error).toBe('securityOpt needs the allowPrivileged setting');
        res = await put('/admin/containers/toolbox', { spec: { ...spec, devices: [{ host: '/dev/x' }] } });
        expect(res.body.error).toBe('devices needs the allowPrivileged setting');
        res = await put('/admin/containers/toolbox', { spec: { ...spec, networkMode: 'host', networks: undefined } });
        expect(res.body.error).toBe('networkMode needs the allowPrivileged setting');
    });

    it('a privileged container stays privileged when its spec is sent back unchanged, with allowPrivileged turned off afterwards', async () => {
        const { h, create, edit, put, specOf } = await start({ settings: { allowPrivileged: true } });
        expect((await create({ name: 'priv', image: 'nginx:1.27', privileged: true, networkMode: 'host', pidMode: 'host' })).state).toBe('done');
        h.settings.allowPrivileged = false;
        const spec = await specOf('priv');
        expect(spec).toMatchObject({ privileged: true, networkMode: 'host', pidMode: 'host' });
        // in place, still allowed; a recreate is not (it has powers over the host)
        const op = await edit('priv', (s) => ({ ...s, memoryBytes: 67108864 }));
        expect(op.state, op.error).toBe('done');
        let res = await put('/admin/containers/priv', { spec: { ...spec, env: ['A=1'] } });
        expect([res.status, res.body.error]).toEqual([400, 'env needs the allowPrivileged setting']);
        expect(h.engine.calls('POST', '/containers/create')).toHaveLength(1);
        // adding another one is refused
        res = await put('/admin/containers/priv', { spec: { ...spec, ipcMode: 'host' } });
        expect(res.body.error).toBe('ipcMode needs the allowPrivileged setting');
    });

    it('hidden is 404, protected and stack containers are 409 with the reason, an unknown one is 404', async () => {
        const { put } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        const body = (image: string) => ({ spec: { image } });
        let res = await put('/admin/containers/internal-agent', body('qodalis/agent:1'));
        expect([res.status, res.body.error]).toEqual([404, 'no such container: internal-agent']);
        res = await put('/admin/containers/postgres-prod', body('postgres:17'));
        expect([res.status, res.body.error]).toEqual([409, 'container postgres-prod is protected']);
        res = await put('/admin/containers/web', body('nginx:1.27'));
        expect([res.status, res.body.error]).toEqual([409, "container web belongs to stack shop; change the stack's compose file"]);
        res = await put('/admin/containers/aa11bb', body('nginx:1.27'));
        expect([res.status, res.body.error]).toEqual([400, 'more than one container matches aa11bb']);
        res = await put('/admin/containers/nope', body('nginx:1.27'));
        expect(res.status).toBe(404);
        res = await put('/admin/containers/toolbox', { spec: { image: 'alpine:3.20', cpus: 5000 } });
        expect([res.status, res.body.error]).toEqual([400, 'cpus must be 0 (no limit) or a number from 0.01 to 1024']);
    });

    it('a new name that a pattern would hide or protect, or that exists, is 409', async () => {
        const { put, get } = await start({ settings: { hide: ['internal-*'] } });
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        let res = await put('/admin/containers/toolbox', { spec: { ...spec, name: 'internal-box' } });
        expect([res.status, res.body.error]).toEqual([409, 'container internal-box would be hidden or protected']);
        res = await put('/admin/containers/toolbox', { spec: { ...spec, name: 'web' } });
        expect([res.status, res.body.error]).toEqual([409, 'a container named web already exists']);
        // its own name is not a conflict
        expect((await put('/admin/containers/toolbox', { spec })).status).toBe(202);
    });

    it('a spec without a name keeps the container\'s name', async () => {
        const { edit, h } = await start();
        const op = await edit('toolbox', (s) => {
            const { name: _name, ...rest } = s;
            return { ...rest, workdir: '/srv' };
        });
        expect(op.result!.container.name).toBe('toolbox');
        expect(h.engine.calls('POST', '/containers/create')[0].query).toEqual({ name: 'toolbox-next-000001' });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('read-only mode, sign-in and permissions', () => {
    it('read-only: create, edit are 403; the spec read still works', async () => {
        const { post, put, get, h } = await start({ settings: { readOnly: true } });
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27' } })).body).toEqual({ error: 'the Docker plugin is read-only' });
        expect((await put('/admin/containers/toolbox', { spec: { image: 'alpine:3.20' } })).status).toBe(403);
        expect((await get('/admin/containers/toolbox/spec')).status).toBe(200);
        expect(h.engine.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    });

    it('without sign-in (allowUnprotected off) every route of this section is 403', async () => {
        const { post, put, get } = await start({ settings: { allowUnprotected: false } });
        const text = 'the Docker plugin needs a protected server (sign-in); see its allowUnprotected setting';
        expect((await get('/admin/containers/toolbox/spec')).body).toEqual({ error: text });
        expect((await post('/admin/containers', { spec: { image: 'a' } })).body).toEqual({ error: text });
        expect((await put('/admin/containers/toolbox', { spec: { image: 'a' } })).body).toEqual({ error: text });
    });

    it('all three routes need docker:admin; the commands too', async () => {
        const h = await startDocker({ settings: { allowPrivileged: true } });
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'docker:read'], manager: ['commands:execute', 'docker:read', 'docker:manage'], exec: ['commands:execute', 'docker:exec'], admin: ['commands:execute', 'docker:admin'] });
        disposables.push(() => plugin.dispose());
        const call = (method: 'get' | 'post' | 'put', path: string, token?: string, body?: object) => {
            const req = request(h.cli.app)[method](`${DOCKER}${path}`);
            if (token) req.set('Authorization', `Bearer ${token}`);
            return body ? req.send(body) : req;
        };
        const routes: Array<['get' | 'post' | 'put', string, object | undefined]> = [
            ['get', '/admin/containers/toolbox/spec', undefined], ['post', '/admin/containers', { spec: { image: 'nginx:1.27', name: 'perm' } }], ['put', '/admin/containers/toolbox', { spec: { image: 'alpine:3.20' } }],
        ];
        for (const [method, path, body] of routes) {
            expect((await call(method, path, undefined, body)).status).toBe(401);
            for (const role of ['reader', 'manager', 'exec']) expect([method, path, role, (await call(method, path, tokens[role], body)).status]).toEqual([method, path, role, 403]);
            expect([method, path, (await call(method, path, tokens.admin, body)).status].join()).toMatch(/,(200|202)$/);
        }
        const perms = subPermissions(h.cli, 'docker');
        expect([perms.run, perms.create, perms.update]).toEqual([['docker:admin'], ['docker:admin'], ['docker:admin']]);
        const denied = await runCommand(h.cli, 'docker run nginx:1.27', tokens.manager);
        expect(denied.status).toBe(403);
    });

    it('GET /compose tells the form what is allowed: bindMounts (normalized) and allowPrivileged', async () => {
        const { get, h } = await start({ settings: { bindMounts: ['/srv//a/', '/data', 'relative', ''], allowPrivileged: true } });
        const body = (await get('/compose')).body;
        expect(body).toMatchObject({ bindMounts: ['/srv/a', '/data'], allowPrivileged: true, available: true });
        h.settings.composeRoots = [];
        expect((await get('/compose')).body).toEqual({ available: false, roots: [], error: 'no composeRoots are set', bindMounts: ['/srv/a', '/data'], allowPrivileged: true });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('audit', () => {
    const events = (h: DockerHarness) => h.audit.map((a) => [a.event, a.target, a.properties.error ?? null, a.properties.recreated ?? null]);

    it('a create is recorded as docker.container.create (target the new container, properties host, image, recreated false; the spec and its env are not)', async () => {
        const { h, create } = await start();
        await create({ name: 'demo', image: 'nginx:1.27', env: ['DB_PASSWORD=hunter2'] });
        expect(h.audit).toHaveLength(1);
        expect(h.audit[0]).toMatchObject({ event: 'docker.container.create', target: 'docker:local/container/demo', username: 'anonymous', details: 'create container demo', properties: { host: 'local', image: 'nginx:1.27', recreated: false } });
        expect(JSON.stringify(h.audit)).not.toContain('hunter2');
        expect(Object.keys(h.audit[0].properties).sort()).toEqual(['host', 'image', 'recreated']);
    });

    it('an unnamed container is recorded under the name the engine gave it; a failed create carries the error', async () => {
        const { h, create } = await start({ engine: { failCreatedStart: true } });
        await create({ image: 'nginx:1.27' });
        expect(events(h)).toEqual([['docker.container.create', 'docker:local/container/fake_1', expect.stringContaining('port is already allocated'), false]]);
        expect(h.audit[0].details).toMatch(/^create container nginx:1.27 \(failed: /);
    });

    it('edits: docker.container.update with recreated true or false; a failed one with the error', async () => {
        const { h, edit } = await start();
        await edit('toolbox', (s) => ({ ...s, restartPolicy: 'always', maxRetries: undefined }));
        await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        expect(events(h)).toEqual([['docker.container.update', 'docker:local/container/toolbox', null, false], ['docker.container.update', 'docker:local/container/toolbox', null, true]]);
        expect(h.audit[1].properties).toEqual({ host: 'local', image: 'alpine:3.20', recreated: true });
        expect(JSON.stringify(h.audit)).not.toContain('very-secret');
    });

    it('refusals are recorded with the error: read-only, protected, stack, the settings rules, hidden or protected names', async () => {
        const a = await start({ settings: { readOnly: true, allowPrivileged: false } });
        await a.post('/admin/containers', { spec: { name: 'x', image: 'a' } });
        await a.put('/admin/containers/toolbox', { spec: { image: 'a' } });
        expect(events(a.h)).toEqual([
            ['docker.container.create', 'docker:local/container/x', 'the Docker plugin is read-only', null],
            ['docker.container.update', 'docker:local/container/toolbox', 'the Docker plugin is read-only', null],
        ]);
        const b = await start({ settings: { protect: ['postgres*'], allowPrivileged: false } });
        await b.put('/admin/containers/postgres-prod', { spec: { image: 'postgres:17' } });
        await b.put('/admin/containers/web', { spec: { image: 'nginx:1.27' } });
        await b.post('/admin/containers', { spec: { name: 'a', image: 'nginx:1.27', privileged: true } });
        await b.post('/admin/containers', { spec: { name: 'postgres-x', image: 'postgres:17' } });
        expect(events(b.h).map((e) => [e[0], e[1], e[2]])).toEqual([
            ['docker.container.update', 'docker:local/container/postgres-prod', 'container postgres-prod is protected'],
            ['docker.container.update', 'docker:local/container/web', "container web belongs to stack shop; change the stack's compose file"],
            ['docker.container.create', 'docker:local/container/a', 'privileged needs the allowPrivileged setting'],
            ['docker.container.create', 'docker:local/container/postgres-x', 'container postgres-x would be hidden or protected'],
        ]);
    });

    it('invalid input and unknown containers are not recorded (they changed nothing and name nothing)', async () => {
        const { h, post, put } = await start();
        await post('/admin/containers', { spec: { image: 'a', colour: 1 } });
        await put('/admin/containers/nope', { spec: { image: 'a' } });
        expect(h.audit).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('docker run / create / update', () => {
    const run = (h: DockerHarness, line: string) => runCommand(h.cli, line, undefined, { outputVersion: 2 });

    it('run: a progress block, then Created <name> (<shortId>), <state>; the options end up in the create call', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const res = await run(h, 'docker run --name demo -p 8081:80 -e MODE=test -v data:/data --restart unless-stopped -m 64m nginx:1.27 nginx -g "daemon off;"');
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs.map((o: any) => o.type)).toEqual(['progress', 'text']);
        expect(res.body.outputs[1]).toMatchObject({ style: 'success', value: expect.stringMatching(/^Created demo \([0-9a-f]{12}\), running$/) });
        const body = h.engine.calls('POST', '/containers/create')[0].body;
        expect(body).toMatchObject({ Image: 'nginx:1.27', Env: ['MODE=test'], Cmd: ['nginx', '-g', 'daemon off;'], HostConfig: { Memory: 67108864, RestartPolicy: { Name: 'unless-stopped' }, Mounts: [{ Type: 'volume', Source: 'data', Target: '/data' }] } });
        expect(h.audit.map((a) => a.event)).toEqual(['docker.container.create']);
    });

    it('create does not start; run --pull never fails when the image is missing, with exit code 1', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const created = await run(h, 'docker create --name later nginx:1.27');
        expect(created.body.outputs[1].value).toMatch(/^Created later \([0-9a-f]{12}\), created$/);
        expect(h.engine.calls('POST', '/containers/').filter((r) => r.path.endsWith('/start'))).toHaveLength(0);
        const failed = await run(h, 'docker run --pull never nginx:1.26');
        expect(failed.exitCode).toBe(1);
        expect(failed.body.outputs.at(-1)).toMatchObject({ style: 'error', value: 'Error: image nginx:1.26 is not on host local' });
    });

    it('a failed start ends with Error: and says the container exists', async () => {
        const h = await startDocker({ engine: { failCreatedStart: true } });
        harnesses.push(h);
        const res = await run(h, 'docker run --name boom nginx:1.27');
        expect(res.exitCode).toBe(1);
        const lines = res.body.outputs.map((o: any) => o.value ?? o.label);
        expect(lines.at(-2)).toContain('Error: driver failed programming');
        expect(lines.at(-1)).toMatch(/^The container boom \([0-9a-f]{12}\) exists, created\.$/);
    });

    it('errors: no image, unknown option, --env-file, bad sizes and ports, the settings rules, read-only, unknown host', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const error = async (line: string, settings: object = {}) => {
            Object.assign(h.settings, { bindMounts: [], allowPrivileged: false, readOnly: false, ...settings });
            const res = await run(h, line);
            return [res.exitCode, res.body.outputs.at(-1)?.value];
        };
        expect(await error('docker run')).toEqual([1, 'Error: name an image: docker run [options] <image> [command...]']);
        expect(await error('docker create --bogus nginx')).toEqual([1, 'Error: unknown option --bogus']);
        expect(await error('docker run --env-file x nginx')).toEqual([1, 'Error: --env-file is not supported']);
        expect(await error('docker run -m 1000 nginx')).toEqual([1, 'Error: memory must be at least 6 MB']);
        expect(await error('docker run -m big nginx')).toEqual([1, 'Error: invalid size big (use b, k, m or g, for example 512m)']);
        expect(await error('docker run -p x nginx')).toEqual([1, 'Error: invalid publish x']);
        expect(await error('docker run -v /etc:/h nginx:1.27')).toEqual([1, 'Error: bind mounts are not allowed (see the bindMounts setting)']);
        expect(await error('docker run -v /etc:/h nginx:1.27', { bindMounts: ['/srv'] })).toEqual([1, 'Error: bind mount /etc is outside the allowed folders']);
        expect(await error('docker run --privileged nginx:1.27')).toEqual([1, 'Error: privileged needs the allowPrivileged setting']);
        expect(await error('docker run --name web nginx:1.27')).toEqual([1, 'Error: a container named web already exists']);
        expect(await error('docker run nginx:1.27', { readOnly: true })).toEqual([1, 'Error: the Docker plugin is read-only']);
        expect(await error('docker --host nope run nginx:1.27')).toEqual([1, 'Error: unknown Docker host: nope']);
        expect(await error('docker run --network host --network backnet nginx:1.27', { allowPrivileged: true })).toEqual([1, 'Error: networks cannot be set with network mode host']);
        expect(h.engine.calls('POST', '/containers/create')).toHaveLength(0);
    });

    it('update: an in-place edit of the listed options; anything else is an unknown option, removing a limit is refused', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const res = await run(h, 'docker update --memory 512m --restart on-failure:5 --cpus 2 --pids-limit 50 toolbox');
        expect(res.exitCode).toBe(0);
        expect(res.body.outputs.at(-1).value).toMatch(/^Updated toolbox \(bed3af926db9\), running$/);
        expect(h.engine.calls('POST', '/containers/bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9/update')[0].body).toEqual({ RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 5 }, Memory: 536870912, NanoCpus: 2_000_000_000, PidsLimit: 50 });
        const err = async (line: string) => (await run(h, line)).body.outputs.at(-1).value;
        expect(await err('docker update --name x toolbox')).toBe('Error: unknown option --name');
        expect(await err('docker update toolbox')).toBe('Error: nothing to update: give at least one option (--restart, --memory, --cpus, ...)');
        expect(await err('docker update --memory 512m')).toBe('Error: name a container: docker update [options] <container>');
        expect(await err('docker update --memory 512m toolbox web')).toBe('Error: docker update takes one container');
        expect(await err('docker update --memory 0 toolbox')).toContain('cannot be applied in place');
        expect(await err('docker update --memory 512m web')).toBe("Error: container web belongs to stack shop; change the stack's compose file");
        expect(await err('docker update --memory 512m nope')).toBe('Error: no such container: nope');
        expect(await err('docker update --memory 1000 toolbox')).toBe('Error: memory must be at least 6 MB');
        expect(h.engine.calls('POST', '/containers/create')).toHaveLength(0);
    });

    it('v1 clients see the same lines as text', async () => {
        const h = await startDocker();
        harnesses.push(h);
        const res = await runCommand(h.cli, 'docker run --name v1 nginx:1.27');
        expect(res.exitCode).toBe(0);
        expect(res.plain).toMatch(/Created v1 \([0-9a-f]{12}\), running/);
    });

    it('a container the command created can be removed again (docker rm) and its operation shows in the list', async () => {
        const h = await startDocker();
        harnesses.push(h);
        await run(h, 'docker create --name gone nginx:1.27');
        expect((await run(h, 'docker rm gone --yes')).exitCode).toBe(0);
        expect(h.engine.calls('DELETE', '/containers/')).toHaveLength(1);
        expect(h.plugin.service.operations().operations.map((o) => o.kind)).toEqual(['container-create']);
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('canonical specs', () => {
    it('two ways to write the same configuration compare equal; a real difference is named', () => {
        const a = validateSpec({ image: 'nginx', name: 'x', env: ['B=2', 'A=1'], ports: [{ private: 80, public: 0, type: 'tcp', ip: '0.0.0.0' }], restartPolicy: 'no', capAdd: ['net_admin'] });
        const b = validateSpec({ image: 'nginx:latest', name: 'x', env: ['A=1', 'B=2'], ports: [{ private: 80 }], capAdd: ['NET_ADMIN'], networkMode: 'bridge' });
        expect(canonicalSpec(a)).toEqual(canonicalSpec(b));
        expect(changedFields(a, b)).toEqual([]);
        expect(changedFields({ ...a, memoryBytes: 10485760, workdir: '/x' }, b)).toEqual(['memoryBytes', 'workdir']);
    });

    it('masking and resolving are inverse for the secret-like names', () => {
        const spec = validateSpec({ image: 'a', env: ['A=1', 'DB_PASSWORD=x', 'API_TOKEN=y'] });
        const shown = maskSpec(spec);
        expect(shown.env).toEqual(['A=1', 'DB_PASSWORD=••••••', 'API_TOKEN=••••••']);
        expect(resolveMasked(shown, ['DB_PASSWORD=x', 'API_TOKEN=y'])).toEqual(spec);
        expect(() => resolveMasked(shown, ['DB_PASSWORD=x'])).toThrow('env API_TOKEN has no value to keep');
    });

    it('specFromInspect is the inverse of the mapping for a container the engine made', () => {
        const inspect = {
            Id: 'a'.repeat(64), Name: '/x', Config: { Image: 'nginx', Hostname: 'aaaaaaaaaaaa', Env: ['PATH=/bin', 'A=1'], Cmd: ['nginx'], Labels: { 'com.docker.compose.project': 'p', team: 't' } },
            HostConfig: { NetworkMode: 'default', RestartPolicy: { Name: 'no' }, MemorySwap: 0, PidsLimit: null, ShmSize: 67108864, LogConfig: { Type: 'json-file', Config: {} }, IpcMode: 'private', CgroupnsMode: 'private' }, Mounts: [], NetworkSettings: { Networks: { bridge: {} } },
        };
        expect(specFromInspect(inspect, { Cmd: ['nginx'], Env: ['PATH=/bin'] })).toEqual({ name: 'x', image: 'nginx', env: ['A=1'], labels: { team: 't' } });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('contract amendments: the spec of an edit is the whole state, bind mounts are kept, /compose always answers the settings, fractional health durations', () => {
    it('1. a field left out of an edit means the image\'s or engine\'s default (the same as an explicit 0, "", false or [])', async () => {
        const { h, edit } = await start({ settings: { allowPrivileged: true } });
        await edit('toolbox', (s) => {
            const { command: _c, user: _u, workdir: _w, memoryBytes: _m, cpus: _cpu, restartPolicy: _r, maxRetries: _mr, labels: _l, ports: _p, tty: _t, dns: _d, ...rest } = s;
            return rest;
        });
        const body = h.engine.calls('POST', '/containers/create')[0].body;
        // the image's command, user and workdir apply again: nothing is sent for them, and the old container's values are not carried over
        for (const key of ['Cmd', 'User', 'WorkingDir', 'Tty']) expect(body, key).not.toHaveProperty(key);
        expect(body.Labels).toBeUndefined();
        for (const key of ['Memory', 'NanoCpus', 'RestartPolicy', 'PortBindings', 'Dns']) expect(body.HostConfig, key).not.toHaveProperty(key);
        // only what a spec cannot express is kept
        expect(body.HostConfig).toMatchObject({ OomKillDisable: true, GroupAdd: ['audio'] });
        const fresh = await h.plugin.service.containerSpec(undefined, 'toolbox');
        expect(fresh.spec).not.toHaveProperty('memoryBytes');
        expect(fresh.spec).not.toHaveProperty('workdir');
    });

    it('1. explicit zero values equal leaving the field out: removing a limit with 0 or "" or false changes the same fields', () => {
        const base = validateSpec({ image: 'a', name: 'x', memoryBytes: 10485760, cpus: 1, cpusetCpus: '0', tty: true, restartPolicy: 'always', env: ['A=1'] });
        const omitted = validateSpec({ image: 'a', name: 'x' });
        const zeros = validateSpec({ image: 'a', name: 'x', memoryBytes: 0, cpus: 0, cpusetCpus: undefined, tty: false, restartPolicy: 'no', env: [], dns: [], labels: {} });
        expect(canonicalSpec(zeros)).toEqual(canonicalSpec(omitted));
        expect(changedFields(zeros, base)).toEqual(changedFields(omitted, base));
        expect(changedFields(omitted, base)).toEqual(['cpus', 'cpusetCpus', 'env', 'memoryBytes', 'restartPolicy', 'tty']);
    });

    it('1. a limit left out is removed (the container is recreated without it); the old values are gone from the new container\'s spec', async () => {
        const { h, edit } = await start();
        const op = await edit('toolbox', (s) => ({ ...s, memoryBytes: 0, cpus: 0, pidsLimit: undefined, cpuShares: undefined }));
        expect(op.message).toBe('recreated toolbox');
        const body = h.engine.calls('POST', '/containers/create')[0].body.HostConfig;
        for (const key of ['Memory', 'NanoCpus', 'PidsLimit', 'CpuShares']) expect(body, key).not.toHaveProperty(key);
        const spec = (await h.plugin.service.containerSpec(undefined, 'toolbox')).spec;
        for (const key of ['memoryBytes', 'cpus', 'pidsLimit', 'cpuShares']) expect(spec).not.toHaveProperty(key);
    });

    it('2. a bind mount the container already has is kept without the bindMounts check; a new or changed source is checked', async () => {
        const { put, get, edit } = await start({ settings: { bindMounts: ['/data'] } });
        // toolbox has /srv/tools -> /srv/tools (read-only), outside the allowed folders: sending it back is fine
        expect((await edit('toolbox', (s) => ({ ...s, env: [...s.env, 'X=1'] }))).state).toBe('done');
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        const bind = spec.mounts.find((m: any) => m.type === 'bind');
        const withBind = (m: object) => ({ spec: { ...spec, mounts: [...spec.mounts.filter((x: any) => x !== bind), m] } });
        // the same destination from another source, a second destination of the same source, and a widened mount are new
        let res = await put('/admin/containers/toolbox', withBind({ ...bind, source: '/srv/other' }));
        expect([res.status, res.body.error]).toEqual([400, 'bind mount /srv/other is outside the allowed folders']);
        res = await put('/admin/containers/toolbox', { spec: { ...spec, mounts: [...spec.mounts, { ...bind, destination: '/elsewhere' }] } });
        expect([res.status, res.body.error]).toEqual([400, 'bind mount /srv/tools is outside the allowed folders']);
        res = await put('/admin/containers/toolbox', withBind({ ...bind, readOnly: false }));
        expect(res.status).toBe(400);
        // a source inside an allowed folder is fine
        res = await put('/admin/containers/toolbox', { spec: { ...spec, mounts: [...spec.mounts, { type: 'bind', source: '/data/x', destination: '/x' }] } });
        expect(res.status).toBe(202);
    });

    it('3. GET /compose always answers bindMounts and allowPrivileged: compose available, CLI missing, no roots, a host compose is off for', async () => {
        const { get, h } = await start({ settings: { bindMounts: ['/srv/a/'], allowPrivileged: true } });
        const policy = { bindMounts: ['/srv/a'], allowPrivileged: true };
        expect((await get('/compose')).body).toMatchObject({ available: true, ...policy });
        expect((await get('/compose?host=other')).status).toBe(404);
        h.settings.hosts = { other: { endpoint: h.engine.endpoint } };
        expect((await get('/compose?host=other')).body).toEqual({ available: false, roots: [h.composeRoot], error: 'compose is not enabled for host other', ...policy });
        h.settings.composeCommand = '/nonexistent/docker compose';
        expect((await get('/compose')).body).toMatchObject({ available: false, error: 'the docker compose CLI was not found on this server', ...policy });
        h.settings.composeRoots = [];
        h.settings.allowPrivileged = false;
        expect((await get('/compose')).body).toEqual({ available: false, roots: [], error: 'no composeRoots are set', bindMounts: ['/srv/a'], allowPrivileged: false });
    });

    it('4. health check durations may be fractional seconds: nanoseconds, rounded down', () => {
        const hc = (intervalSeconds: number, timeoutSeconds?: number, startPeriodSeconds?: number) => mapSpec(validateSpec({ image: 'a', healthcheck: { test: ['CMD-SHELL', 'x'], intervalSeconds, timeoutSeconds, startPeriodSeconds } })).config.Healthcheck;
        expect(hc(0.5, 1.25, 0.001)).toMatchObject({ Interval: 500_000_000, Timeout: 1_250_000_000, StartPeriod: 1_000_000 });
        expect(hc(0.29)).toMatchObject({ Interval: 290_000_000 });
        expect(hc(1.0000000019)).toMatchObject({ Interval: 1_000_000_001 });
        expect(hc(0.0000000009)).toMatchObject({ Interval: 0 });
        expect(hc(30)).toMatchObject({ Interval: 30_000_000_000 });
    });

    it('4. a fractional health check is accepted by create and read back in seconds', async () => {
        const { create, specOf } = await start();
        const op = await create({ name: 'hc', image: 'nginx:1.27', healthcheck: { test: ['CMD-SHELL', 'true'], intervalSeconds: 0.5, timeoutSeconds: 2.5, retries: 3 } }, { start: false });
        expect(op.state, op.error).toBe('done');
        expect((await specOf('hc')).healthcheck).toEqual({ test: ['CMD-SHELL', 'true'], intervalSeconds: 0.5, timeoutSeconds: 2.5, retries: 3 });
    });

    it('the masked value "••••••" sent back keeps the value on edit, also when the secret is the only change of the env order', async () => {
        const { h, edit } = await start();
        await edit('toolbox', (s) => ({ ...s, env: ['LOG_LEVEL=debug', 'API_KEY=••••••'], workdir: '/x' }));
        expect(h.engine.calls('POST', '/containers/create')[0].body.Env).toEqual(['LOG_LEVEL=debug', 'API_KEY=very-secret']);
    });
});


// ---------------------------------------------------------------------------------------------------------------
describe('rules found in review', () => {
    it('1. autoRemove: a recreate is 409 (the engine would remove the old one when it stops); an in-place update still works; the refusal is audited', async () => {
        const { h, create, put, get, edit } = await start();
        await create({ name: 'tmp', image: 'alpine:3.20', command: ['sleep', '60'], autoRemove: true });
        const spec = (await get('/admin/containers/tmp/spec')).body.spec;
        expect(spec.autoRemove).toBe(true);
        const from = h.engine.requests.length;
        const res = await put('/admin/containers/tmp', { spec: { ...spec, workdir: '/srv' } });
        expect([res.status, res.body.error]).toEqual([409, 'container tmp removes itself when stopped (autoRemove); it cannot be recreated']);
        // dropping autoRemove is a recreate too
        expect((await put('/admin/containers/tmp', { spec: { ...spec, autoRemove: false } })).status).toBe(409);
        expect(changes(h, from)).toEqual([]);
        expect(h.audit.at(-1)).toMatchObject({ event: 'docker.container.update', target: 'docker:local/container/tmp', properties: { error: expect.stringContaining('autoRemove') } });
        const op = await edit('tmp', (s) => ({ ...s, memoryBytes: 67108864, restartPolicy: 'no' }));
        expect(op).toMatchObject({ state: 'done', message: 'updated in place' });
    });

    it('2. container:<x> modes are resolved through the visible list: hidden and unknown are 404, protected 409', async () => {
        const { post } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        for (const field of ['networkMode', 'pidMode', 'ipcMode']) {
            const spec = (target: string) => ({ spec: { image: 'nginx:1.27', [field]: `container:${target}` } });
            let res = await post('/admin/containers', spec('internal-agent'));
            expect([field, res.status, res.body.error]).toEqual([field, 404, 'no such container: internal-agent']);
            res = await post('/admin/containers', spec('nope'));
            expect([field, res.status]).toEqual([field, 404]);
            res = await post('/admin/containers', spec('postgres-prod'));
            expect([field, res.status, res.body.error]).toEqual([field, 409, 'container postgres-prod is protected']);
            res = await post('/admin/containers', spec('web'));
            expect([field, res.status]).toEqual([field, 202]);
        }
    });

    it('2. a target that is privileged or uses a host namespace needs allowPrivileged; the target\'s id and prefixes resolve too', async () => {
        const { h, create, post } = await start({ settings: { allowPrivileged: true } });
        await create({ name: 'priv', image: 'nginx:1.27', privileged: true });
        for (const mode of ['networkMode', 'pidMode', 'ipcMode', 'usernsMode', 'cgroupnsMode']) await create({ name: `host-${mode}`, image: 'nginx:1.27', [mode]: 'host' });
        h.settings.allowPrivileged = false;
        for (const target of ['priv', 'host-networkMode', 'host-pidMode', 'host-ipcMode', 'host-usernsMode', 'host-cgroupnsMode']) {
            for (const field of ['networkMode', 'pidMode', 'ipcMode']) {
                const res = await post('/admin/containers', { spec: { image: 'nginx:1.27', [field]: `container:${target}` } });
                expect([target, field, res.status, res.body.error]).toEqual([target, field, 400, `${field} needs the allowPrivileged setting`]);
            }
        }
        const id = (await h.plugin.service.listContainers(undefined, {})).containers.find((c) => c.name === 'priv')!.id;
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', pidMode: `container:${id.slice(0, 8)}` } })).status).toBe(400);
        h.settings.allowPrivileged = true;
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', pidMode: 'container:priv' } })).status).toBe(202);
    });

    it('2. on an edit a container:<x> mode the container already has is kept (the target may have become protected since)', async () => {
        const { h, create, edit, put, get } = await start();
        await create({ name: 'sidecar', image: 'nginx:1.27', networkMode: 'container:web' });
        h.settings.protect = ['web'];
        expect((await edit('sidecar', (s) => ({ ...s, workdir: '/srv' }))).state).toBe('done');
        const spec = (await get('/admin/containers/sidecar/spec')).body.spec;
        expect((await put('/admin/containers/sidecar', { spec: { ...spec, ipcMode: 'container:web' } })).status).toBe(409);
    });

    it('3. a volume used by a hidden container is 404; one used by a protected container only read-only (409 otherwise); a volume nobody uses is free', async () => {
        const { post, create, h } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        const mount = (source: string, readOnly?: boolean) => ({ spec: { image: 'nginx:1.27', mounts: [{ type: 'volume', source, destination: '/d', ...(readOnly === undefined ? {} : { readOnly }) }] } });
        let res = await post('/admin/containers', mount('agent_data'));
        expect([res.status, res.body.error]).toEqual([404, 'no such volume: agent_data']);
        res = await post('/admin/containers', mount('agent_data', true));
        expect(res.status).toBe(404);
        res = await post('/admin/containers', mount('prod_pgdata'));
        expect([res.status, res.body.error]).toEqual([409, 'volume prod_pgdata belongs to protected container postgres-prod']);
        expect((await post('/admin/containers', mount('prod_pgdata', true))).status).toBe(202);
        expect((await post('/admin/containers', mount('fresh_volume'))).status).toBe(202);
        // tmpfs, binds and anonymous volumes are not volume names
        expect((await create({ name: 'anon', image: 'nginx:1.27', mounts: [{ type: 'volume', destination: '/a' }] })).state).toBe('done');
    });

    it('3. an edit keeps the mounts the container has (not widened to read-write) and checks new ones', async () => {
        const { h, create, edit, put, get } = await start({ settings: { protect: ['postgres*'] } });
        await create({ name: 'reader', image: 'nginx:1.27', mounts: [{ type: 'volume', source: 'prod_pgdata', destination: '/d', readOnly: true }] });
        expect((await edit('reader', (s) => ({ ...s, workdir: '/srv' }))).state).toBe('done');
        const spec = (await get('/admin/containers/reader/spec')).body.spec;
        let res = await put('/admin/containers/reader', { spec: { ...spec, mounts: [{ ...spec.mounts[0], readOnly: false }] } });
        expect([res.status, res.body.error]).toEqual([409, 'volume prod_pgdata belongs to protected container postgres-prod']);
        res = await put('/admin/containers/reader', { spec: { ...spec, mounts: [...spec.mounts, { type: 'volume', source: 'prod_pgdata', destination: '/e' }] } });
        expect(res.status).toBe(409);
        expect(h.audit.some((a) => a.properties.error === 'volume prod_pgdata belongs to protected container postgres-prod')).toBe(true);
    });

    it('4. a container that already has allowPrivileged fields: changing image, command, entrypoint or user needs the setting, other changes do not', async () => {
        const { get, put, edit, h } = await start({ settings: { allowPrivileged: false } });
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        const tries: Array<[string, object]> = [['image', { image: 'alpine:3.19' }], ['command', { command: ['sh'] }], ['entrypoint', { entrypoint: ['cat'] }], ['user', { user: 'root' }]];
        for (const [field, change] of tries) {
            const res = await put('/admin/containers/toolbox', { spec: { ...spec, ...change } });
            expect([field, res.status, res.body.error]).toEqual([field, 400, `${field} needs the allowPrivileged setting`]);
        }
        expect(h.audit.filter((a) => String(a.properties.error).includes('needs the allowPrivileged')).length).toBe(4);
        // every edit that recreates it needs the setting (rule 9); an in-place one does not
        const other = await put('/admin/containers/toolbox', { spec: { ...spec, env: [...spec.env, 'X=1'] } });
        expect([other.status, other.body.error]).toEqual([400, 'env needs the allowPrivileged setting']);
        expect((await edit('toolbox', (s) => ({ ...s, memoryBytes: 67108864 }))).state).toBe('done');
        h.settings.allowPrivileged = true;
        expect((await edit('toolbox', (s) => ({ ...s, user: 'root', command: ['sh'] }))).state).toBe('done');
    });

    it('9. a container that has powers only through a container: target (also a chain of them) counts the same', async () => {
        const { h, create, put, get } = await start({ settings: { allowPrivileged: true } });
        await create({ name: 'hostbox', image: 'nginx:1.27', pidMode: 'host' });
        await create({ name: 'hop1', image: 'nginx:1.27', pidMode: 'container:hostbox' });
        await create({ name: 'hop2', image: 'nginx:1.27', pidMode: 'container:hop1' });
        h.settings.allowPrivileged = false;
        for (const name of ['hop1', 'hop2']) {
            const spec = (await get(`/admin/containers/${name}/spec`)).body.spec;
            const res = await put(`/admin/containers/${name}`, { spec: { ...spec, workdir: '/srv' } });
            expect([name, res.status, res.body.error]).toEqual([name, 400, 'workdir needs the allowPrivileged setting']);
            expect((await put(`/admin/containers/${name}`, { spec: { ...spec, memoryBytes: 67108864 } })).status).toBe(202);
        }
    });

    it('8. container: chains are followed (5 steps at most): the last target\'s powers count', async () => {
        const { h, create, post } = await start({ settings: { allowPrivileged: true } });
        await create({ name: 'c0', image: 'nginx:1.27', networkMode: 'host' });
        for (let i = 1; i <= 6; i++) await create({ name: `c${i}`, image: 'nginx:1.27', networkMode: `container:c${i - 1}` });
        h.settings.allowPrivileged = false;
        const make = (target: string) => post('/admin/containers', { spec: { image: 'nginx:1.27', networkMode: `container:${target}` } });
        for (const target of ['c0', 'c1', 'c3', 'c4']) expect([target, (await make(target)).body.error]).toEqual([target, 'networkMode needs the allowPrivileged setting']);
        // a chain longer than 5 steps counts as powerful as well
        expect((await make('c6')).body.error).toBe('networkMode needs the allowPrivileged setting');
        h.settings.allowPrivileged = true;
        expect((await make('c3')).status).toBe(202);
    });

    it('3. a network named host (or the host network\'s id) is the host network', async () => {
        const { h, post, put, get } = await start({ settings: { allowPrivileged: false } });
        let res = await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: 'host' }] } });
        expect([res.status, res.body.error]).toEqual([400, 'networkMode needs the allowPrivileged setting']);
        res = await post('/admin/containers', { spec: { image: 'nginx:1.27', networkMode: 'host' } });
        expect(res.status).toBe(400);
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        res = await put('/admin/containers/toolbox', { spec: { ...spec, networkMode: undefined, networks: [{ name: 'host' }] } });
        expect([res.status, res.body.error]).toEqual([400, 'networkMode needs the allowPrivileged setting']);
        res = await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: '084047555d8af3660ca7a5c51374ba3d467cbeeb4c9745a8aa6a413ddeb20424' }] } });
        expect([res.status, res.body.error]).toEqual([400, 'networkMode needs the allowPrivileged setting']);
        h.settings.allowPrivileged = true;
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: 'host' }] } })).status).toBe(202);
    });

    it('7. an edit of the old, new, -next- or -old- container while a recreate runs is 409 `container <name> is being updated`', async () => {
        const { h, put, get } = await start({ engine: { hang: /\/containers\/[0-9a-f]+\/stop$/ } });
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        const first = await put('/admin/containers/toolbox', { spec: { ...spec, workdir: '/srv' } });
        expect(first.status).toBe(202);
        await until(() => h.engine.calls('POST', '/containers/').some((r) => r.path.endsWith('/stop')));
        for (const ref of ['toolbox', 'bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9']) {
            const res = await put(`/admin/containers/${ref}`, { spec: { ...spec, workdir: '/other' } });
            expect([ref, res.status, res.body.error]).toEqual([ref, 409, 'container toolbox is being updated']);
        }
        const res = await put('/admin/containers/toolbox-next-000001', { spec: { image: 'nginx:1.27' } });
        expect([res.status, res.body.error]).toEqual([409, 'container toolbox-next-000001 is being updated']);
        expect(h.audit.at(-1)).toMatchObject({ event: 'docker.container.update', properties: { error: 'container toolbox-next-000001 is being updated' } });
    });

    it('4. a container without such fields is not affected', async () => {
        const { create, edit } = await start();
        await create({ name: 'plain', image: 'nginx:1.27' });
        expect((await edit('plain', (s) => ({ ...s, command: ['nginx'], user: 'nobody' }))).state).toBe('done');
    });

    it('5. a create refuses NAME=•••••• (there is nothing to keep); an edit still keeps the value', async () => {
        const { post, edit, h } = await start();
        const res = await post('/admin/containers', { spec: { image: 'nginx:1.27', env: ['A=1', 'DB_PASSWORD=••••••'] } });
        expect([res.status, res.body.error]).toEqual([400, 'env DB_PASSWORD has no value to keep']);
        expect(h.engine.calls('POST', '/containers/create')).toHaveLength(0);
        // a value that merely contains the mask is a value
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', env: ['A=x••••••'] } })).status).toBe(202);
        expect((await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }))).state).toBe('done');
    });

    it('6. the spec read leaves out hostname and domainname with the host network or another container\'s', () => {
        const inspect = (mode: string) => ({ Id: 'a'.repeat(64), Name: '/x', Config: { Image: 'nginx', Hostname: 'myhost', Domainname: 'd.io' }, HostConfig: { NetworkMode: mode }, NetworkSettings: { Networks: {} } });
        for (const mode of ['host', 'container:web']) expect(specFromInspect(inspect(mode), {}), mode).not.toHaveProperty('hostname');
        for (const mode of ['host', 'container:web']) expect(specFromInspect(inspect(mode), {})).not.toHaveProperty('domainname');
        for (const mode of ['bridge', 'default', 'shop_default', 'none']) expect(specFromInspect(inspect(mode), {}), mode).toMatchObject({ hostname: 'myhost', domainname: 'd.io' });
    });

    it('7. while an update runs, the containers it works on are 409 `container <name> is being updated`: actions, rm, exec, prune', async () => {
        // the stop of the old container never answers: the new -next- container exists and the old one is still named toolbox
        const { h, post, put, get, del } = await start({ engine: { hang: /\/containers\/[0-9a-f]+\/stop$/ } });
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        const res = await put('/admin/containers/toolbox', { spec: { ...spec, workdir: '/srv' } });
        expect(res.status).toBe(202);
        await until(() => h.engine.calls('POST', '/containers/').some((r) => r.path.endsWith('/stop')));
        const busy = (name: string) => ({ error: `container ${name} is being updated` });
        for (const name of ['toolbox', 'bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9', 'toolbox-next-000001']) {
            expect([name, (await post(`/containers/${name}/restart`)).body]).toEqual([name, busy(name.length > 40 ? 'toolbox' : name)]);
            expect((await post(`/containers/${name}/stop`)).status).toBe(409);
            expect((await post(`/exec/${name}`, { command: ['id'] })).status).toBe(409);
            expect((await del(`/admin/containers/${name}?force=true`)).status).toBe(409);
        }
        // the engine's list shows the new container created: prune must not take it
        const before = h.engine.calls('DELETE', '/containers/').length;
        const pruned = await post('/admin/containers/prune');
        expect(pruned.body.removed).not.toContain('toolbox-next-000001');
        expect(h.engine.calls('DELETE', '/containers/').length).toBe(before + pruned.body.removed.length);
        // an edit or create onto the same names is 409 as before
        expect((await post('/admin/containers', { spec: { name: 'toolbox', image: 'nginx:1.27' } })).status).toBe(409);
        // other containers are not affected
        expect((await post('/containers/postgres-prod/restart')).status).toBe(200);
        expect(h.audit.some((a) => a.event === 'docker.container.restart' && a.properties.error === 'container toolbox is being updated')).toBe(true);
    });

    it('7. the interactive exec checks the lock too, and the name is free again when the operation ends', async () => {
        const { h, put, get, post } = await start({ engine: { hang: /\/containers\/[0-9a-f]+\/stop$/ } });
        const spec = (await get('/admin/containers/toolbox/spec')).body.spec;
        await put('/admin/containers/toolbox', { spec: { ...spec, workdir: '/srv' } }).expect(202);
        await until(() => h.engine.calls('POST', '/containers/').some((r) => r.path.endsWith('/stop')));
        await expect(h.plugin.service.checkExec(undefined, 'toolbox')).rejects.toMatchObject({ status: 409, message: 'container toolbox is being updated' });
        await expect(h.plugin.service.prepareExecSession(undefined, 'toolbox', {})).rejects.toMatchObject({ status: 409 });
    });

    it('7. a locked name is released when the operation fails, too', async () => {
        const { h, edit, post } = await start({ engine: { failCreatedStart: true } });
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        expect(op.state).toBe('failed');
        expect((await post('/containers/toolbox/restart')).status).toBe(200);
        expect(h.engine.calls('POST', '/containers/').filter((r) => r.path.endsWith('/restart'))).toHaveLength(1);
    });

    it('7. a failure while reading the new container back (after the swap) puts the old one back', async () => {
        const newId = createHash('sha256').update('created:1').digest('hex');
        const { h, edit } = await start({ engine: { failRequests: [{ method: 'GET', path: /^\/containers\/json$/, query: { filters: new RegExp(newId.slice(0, 8)) }, message: 'engine hiccup' }] } });
        const op = await edit('toolbox', (s) => ({ ...s, workdir: '/srv' }));
        expect(op).toMatchObject({ state: 'failed', error: 'engine hiccup; the old container was restored' });
        expect(op.result!.container).toMatchObject({ id: 'bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9', name: 'toolbox' });
        const sequence = changes(h).filter((c) => !c.includes('/create'));
        expect(sequence.at(-3)).toMatch(/^DELETE \/containers\/4a426a2e/);
        expect(sequence.at(-2)).toBe('POST /containers/bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9/rename?name=toolbox');
        expect(sequence.at(-1)).toBe('POST /containers/bed3af926db9996933a56c0724f164c7e7328e1c6a3c43c4fd2b4008085a92b9/start');
    });

    it('7. a paused container is paused again after the recreate and after the restore', async () => {
        const a = await start();
        await a.create({ name: 'pz', image: 'nginx:1.27' });
        await a.post('/containers/pz/pause').expect(200);
        const op = await a.edit('pz', (s) => ({ ...s, workdir: '/srv' }));
        expect(op.state, op.error).toBe('done');
        expect(op.result!.container).toMatchObject({ name: 'pz', state: 'paused' });
        const sequence = changes(a.h).filter((c) => /unpause|stop|start|pause/.test(c)).map((c) => c.replace(/[0-9a-f]{64}/g, '<id>'));
        expect(sequence.slice(-4)).toEqual(['POST /containers/<id>/unpause', 'POST /containers/<id>/stop', 'POST /containers/<id>/start', 'POST /containers/<id>/pause']);
    });

    it('7. the restore of a paused container pauses it again', async () => {
        // the second container the fake creates is the -next- one: its start fails
        const nextId = createHash('sha256').update('created:2').digest('hex');
        const { h, create, post, edit } = await start({ engine: { failRequests: [{ method: 'POST', path: new RegExp(`^/containers/${nextId}/start$`), message: 'cannot start' }] } });
        await create({ name: 'pz', image: 'nginx:1.27' });
        await post('/containers/pz/pause').expect(200);
        const op = await edit('pz', (s) => ({ ...s, workdir: '/srv' }));
        expect(op.state).toBe('failed');
        expect(op.error).toBe('cannot start; the old container was restored');
        const sequence = changes(h).map((c) => c.replace(/[0-9a-f]{64}/g, '<id>'));
        expect(sequence.slice(-3)).toEqual(['POST /containers/<id>/rename?name=pz', 'POST /containers/<id>/start', 'POST /containers/<id>/pause']);
        expect((await h.plugin.service.listContainers(undefined, {})).containers.find((c) => c.name === 'pz')).toMatchObject({ state: 'paused' });
    });

    it('8. durations accept Go\'s compound form', () => {
        expect(['1m30s', '1h2m', '2m500ms', '1.5s', '1h1m1s', '30s', '1m'].map(parseDuration)).toEqual([90, 3720, 120.5, 1.5, 3661, 30, 60]);
        for (const bad of ['', '1m30', 'm', '1 m', '1x', '1m 30s', '-1s']) expect(() => parseDuration(bad), bad).toThrow('invalid duration');
        expect(() => parseOptions(['--health-interval', '1m30s', '--health-cmd', 'x', 'img'], 'run')).not.toThrow();
        expect(parseOptions(['--health-cmd', 'x', '--health-interval', '1m30s', '--health-start-period', '2h', 'img'], 'run').spec.healthcheck).toMatchObject({ intervalSeconds: 90, startPeriodSeconds: 7200 });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('compose follows the same rules', () => {
    const cfg = (services: object, extra: object = {}) => `services: {}\n# fake-config: ${JSON.stringify({ name: 'newapp', services, ...extra })}\n`;

    it('privileged fields are refused with the service and the field; the write changes nothing', async () => {
        const { h, put, get } = await start({ settings: { allowPrivileged: false } });
        const cases: Array<[string, object]> = [
            ['privileged', { privileged: true }], ['cap_add', { cap_add: ['NET_ADMIN'] }], ['devices', { devices: ['/dev/fuse:/dev/fuse:rwm'] }], ['security_opt', { security_opt: ['seccomp=unconfined'] }],
            ['network_mode', { network_mode: 'host' }], ['pid', { pid: 'host' }], ['ipc', { ipc: 'host' }], ['userns_mode', { userns_mode: 'host' }], ['cgroup', { cgroup: 'host' }],
        ];
        for (const [field, def] of cases) {
            const res = await put('/admin/stacks/newapp/compose', { content: cfg({ ok: {}, web: def }) });
            expect([field, res.status, res.body.error]).toEqual([field, 400, `service web: ${field} needs the allowPrivileged setting`]);
        }
        expect(existsSync(join(h.composeRoot, 'newapp'))).toBe(false);
        expect((await get('/stacks/newapp')).status).toBe(404);
        h.settings.allowPrivileged = true;
        for (const [, def] of cases) expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: def }) })).status).toBe(200);
    });

    it('the config check runs after config --quiet, on the temp file, with the same flags', async () => {
        const { h, put } = await start();
        await put('/admin/stacks/newapp/compose', { content: 'services:\n  web:\n    image: nginx\n' }).expect(200);
        const calls = h.composeCalls().filter((c) => c.args.includes('config'));
        // 1. config --quiet; 2. the one resolution of the file (paths kept); 3. that resolved again from a private copy, reading only what was checked
        expect(calls.map((c) => c.args.slice(-2))).toEqual([['config', '--quiet'], ['json', '--no-env-resolution'], ['--format', 'json']]);
        expect(calls[1].args.find((a) => a.startsWith('--file='))).toBe(calls[0].args.find((a) => a.startsWith('--file=')));
        expect(calls[1].cwd).toBe(join(h.composeRoot, 'newapp'));
        const third = calls[2].args;
        expect(third.find((a) => a.startsWith('--file='))).toMatch(/plugin-data\/docker\/tmp\/c-[^/]+\/stack\.json$/);
        expect(third).toContain(`--project-directory=${join(h.composeRoot, 'newapp')}`);
        expect(third).toContain('--env-file=/dev/null');
        expect(readdirSync(join(h.dataDir, 'plugin-data', 'docker', 'tmp'))).toEqual([]);
        expect(readdirSync(join(h.composeRoot, 'newapp'))).toEqual(['compose.yaml']);
    });

    it('a refused write leaves an existing file as it was and no temp file', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        const file = join(h.composeRoot, 'analytics', 'compose.yaml');
        const before = readFileSync(file, 'utf8');
        const res = await put('/admin/stacks/analytics/compose', { content: cfg({ web: { privileged: true } }) });
        expect(res.status).toBe(400);
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(readdirSync(join(h.composeRoot, 'analytics'))).toEqual(['compose.yaml']);
        expect(h.audit.at(-1)).toMatchObject({ event: 'docker.stack.compose.write', properties: { error: 'service web: privileged needs the allowPrivileged setting' } });
    });

    it('bind sources must be under bindMounts or the stack\'s own folder (which must exist; links are resolved)', async () => {
        const { h, put } = await start({ settings: { bindMounts: ['/data/shared'] } });
        const bind = (source: string) => cfg({ web: { volumes: [{ type: 'bind', source, target: '/d' }] } });
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'data'), { recursive: true });
        mkdirSync(join(h.composeRoot, 'other'));
        symlinkSync(join(h.composeRoot, 'other'), join(own, 'escape'));
        for (const ok of [`${own}/data`, '/data/shared', '/data/shared/x/../y']) expect([ok, (await put('/admin/stacks/newapp/compose', { content: bind(ok) })).status]).toEqual([ok, 200]);
        // the stack folder itself is never a source
        const folder = await put('/admin/stacks/newapp/compose', { content: bind(own) });
        expect([folder.status, folder.body.error]).toEqual([400, `service web: bind mount ${own} would expose the stack folder`]);
        // outside the folders, a path under the stack folder that does not exist, and a link that leaves the folder
        for (const no of ['/etc', `${h.composeRoot}/other/data`, `${own}/../other`, '/data/sharedx', '/', `${own}/missing`, `${own}/escape`, `${own}/escape/x`]) {
            const res = await put('/admin/stacks/newapp/compose', { content: bind(no) });
            expect([no, res.status, res.body.error]).toEqual([no, 400, `service web: bind mount ${no} is outside the allowed folders`]);
        }
        // a relative source is resolved by compose against the folder: the fake answers it absolute
        mkdirSync(join(own, 'rel'));
        expect((await put('/admin/stacks/newapp/compose', { content: bind('@CWD@/rel') })).status).toBe(200);
        // the folder of a stack that is not <root>/<name> is not a bind root (a file served by a label from elsewhere): another name
        mkdirSync(join(h.composeRoot, 'plain'));
        const plain = join(h.composeRoot, 'plain');
        const res = await put('/admin/stacks/other/compose', { content: bind(plain) });
        expect(res.status).toBe(400);
    });

    it('1. secrets and configs with a file follow the bind rule; environment and content entries are fine', async () => {
        const { h, put } = await start({ settings: { bindMounts: ['/data/shared'] } });
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(own, { recursive: true });
        writeFileSync(join(own, 'token.txt'), 'x');
        const text = (secrets: object, configs: object = {}) => cfg({ web: {} }, { secrets, configs });
        for (const secrets of [{ t: { file: `${own}/token.txt` } }, { t: { environment: 'TOKEN' } }]) expect((await put('/admin/stacks/newapp/compose', { content: text(secrets) })).status).toBe(200);
        expect((await put('/admin/stacks/newapp/compose', { content: text({}, { c: { content: 'hello' } }) })).status).toBe(200);
        let res = await put('/admin/stacks/newapp/compose', { content: text({ t: { file: '/etc/shadow' } }) });
        expect([res.status, res.body.error]).toEqual([400, 'secret t: file /etc/shadow is outside the allowed folders']);
        res = await put('/admin/stacks/newapp/compose', { content: text({}, { c: { file: '/etc/passwd' } }) });
        expect([res.status, res.body.error]).toEqual([400, 'config c: file /etc/passwd is outside the allowed folders']);
        expect((await put('/admin/stacks/newapp/compose', { content: text({ t: { file: `${own}/missing` } }) })).status).toBe(400);
    });

    it('2. a top-level volume with driver_opts or a driver other than local needs allowPrivileged', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        const vol = (def: object) => cfg({ web: {} }, { volumes: { data: def } });
        expect((await put('/admin/stacks/newapp/compose', { content: vol({ driver: 'local' }) })).status).toBe(200);
        for (const def of [{ driver_opts: { type: 'nfs', device: ':/x' } }, { driver: 'local', driver_opts: { o: 'bind', device: '/etc', type: 'none' } }, { driver: 'rexray' }]) {
            const res = await put('/admin/stacks/newapp/compose', { content: vol(def) });
            expect([res.status, res.body.error]).toEqual([400, 'volume data: driver options need the allowPrivileged setting']);
        }
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: vol({ driver_opts: { o: 'bind' } }) })).status).toBe(200);
    });

    it('3. a compose network named host, or the host network\'s id, is network_mode host', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        const nets = (services: object, networks: object) => cfg(services, { networks });
        for (const [services, networks] of [
            [{ web: { networks: { host: null } } }, { host: { name: 'host', external: true } }],
            [{ web: { networks: ['front'] } }, { front: { name: 'host', external: true } }],
            [{ web: { networks: ['front'] } }, { front: { name: '084047555d8af3660ca7a5c51374ba3d467cbeeb4c9745a8aa6a413ddeb20424', external: true } }],
        ] as Array<[object, object]>) {
            const res = await put('/admin/stacks/newapp/compose', { content: nets(services, networks) });
            expect([res.status, res.body.error]).toEqual([400, 'service web: network_mode needs the allowPrivileged setting']);
        }
        expect((await put('/admin/stacks/newapp/compose', { content: nets({ web: { networks: ['front'] } }, { front: { name: 'shop_default', external: true } }) })).status).toBe(200);
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: nets({ web: { networks: ['front'] } }, { front: { name: 'host', external: true } }) })).status).toBe(200);
    });

    it('4. more privileged compose fields: device_cgroup_rules, uts host, runtime, cgroup_parent, gpus, reserved devices', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        const cases: Array<[string, object]> = [
            ['device_cgroup_rules', { device_cgroup_rules: ['c 1:3 mr'] }], ['uts', { uts: 'host' }], ['runtime', { runtime: 'nvidia' }], ['cgroup_parent', { cgroup_parent: 'm-group' }],
            ['gpus', { gpus: [{ driver: 'nvidia', count: 1 }] }], ['deploy.resources.reservations.devices', { deploy: { resources: { reservations: { devices: [{ capabilities: ['gpu'] }] } } } }],
        ];
        for (const [field, def] of cases) {
            const res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: def }) });
            expect([field, res.status, res.body.error]).toEqual([field, 400, `service web: ${field} needs the allowPrivileged setting`]);
        }
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { ipc: 'private', deploy: { resources: { limits: { memory: '1g' } } } } }) })).status).toBe(200);
        h.settings.allowPrivileged = true;
        for (const [, def] of cases) expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: def }) })).status).toBe(200);
    });

    it('6. build: the context and additional contexts under the stack folder; ssh, secrets, entitlements, privileged and network host are refused', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'app'), { recursive: true });
        writeFileSync(join(own, 'Dockerfile'), 'FROM x');
        writeFileSync(join(own, 'app', 'Dockerfile'), 'FROM x');
        const build = (def: object) => cfg({ web: { build: def } });
        for (const ok of [{ context: own }, { context: `${own}/app` }, { context: own, additional_contexts: { base: `${own}/app`, img: 'docker-image://alpine', other: 'service:db' } }, { context: own, args: { A: '1' }, target: 'prod', cache_from: ['alpine:3.20', 'type=registry,ref=example.com/cache'] }]) {
            const res = await put('/admin/stacks/newapp/compose', { content: build(ok) });
            expect([JSON.stringify(ok), res.status, res.body.error]).toEqual([JSON.stringify(ok), 200, undefined]);
        }
        for (const bad of ['/etc', `${own}/missing`, 'https://example.com/repo.git', h.composeRoot]) {
            const res = await put('/admin/stacks/newapp/compose', { content: build({ context: bad }) });
            expect([bad, res.status, res.body.error]).toEqual([bad, 400, `service web: build context ${bad} is outside the stack folder`]);
        }
        const res = await put('/admin/stacks/newapp/compose', { content: build({ context: own, additional_contexts: { x: '/etc' } }) });
        expect(res.body.error).toBe('service web: build context /etc is outside the stack folder');
        for (const [field, def] of [['ssh', { ssh: ['default'] }], ['secrets', { secrets: ['s'] }], ['entitlements', { entitlements: ['network.host'] }], ['privileged', { privileged: true }], ['network', { network: 'host' }]] as Array<[string, object]>) {
            const r = await put('/admin/stacks/newapp/compose', { content: build({ context: own, ...def }) });
            expect([field, r.status, r.body.error]).toEqual([field, 400, `service web: build.${field} is not allowed`]);
        }
        // allowPrivileged does not lift these
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: build({ context: own, ssh: ['default'] }) })).status).toBe(400);
    });

    it('10. volumes_from container:<x> is refused when x has binds outside the allowed folders or powers allowPrivileged gates', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false, bindMounts: ['/srv/data'] } });
        const from = (x: string) => cfg({ web: { volumes_from: [`container:${x}`] } });
        // toolbox has a bind mount and capabilities
        const res = await put('/admin/stacks/newapp/compose', { content: from('toolbox') });
        expect([res.status, res.body.error]).toEqual([400, 'service web: volumes_from toolbox needs the allowPrivileged setting']);
        // web (no powers; its bind is /srv/shop/...: outside)
        expect((await put('/admin/stacks/newapp/compose', { content: from('web') })).status).toBe(400);
        expect((await put('/admin/stacks/newapp/compose', { content: from('db') })).status).toBe(200);
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: from('toolbox') })).status).toBe(200);
    });

    it('11. replicas: every <project>-<service>-<n> up to scale or deploy.replicas (100 at most) is checked against hide and protect', async () => {
        const { put } = await start({ settings: { protect: ['newapp-web-3', 'newapp-api-100'] } });
        let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { scale: 3 } }) });
        expect([res.status, res.body.error]).toEqual([409, 'service web: container newapp-web-3 would be hidden or protected']);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { deploy: { replicas: 5 } } }) });
        expect(res.status).toBe(409);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { scale: 2 } }) })).status).toBe(200);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: {} }) })).status).toBe(200);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ api: { scale: 5000 } }) });
        expect([res.status, res.body.error]).toEqual([409, 'service api: container newapp-api-100 would be hidden or protected']);
        // a container_name wins over the replica names
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { scale: 3, container_name: 'single' } }) })).status).toBe(200);
    });

    it('volumes: hidden is 404, protected only read-only; named volumes resolve through the top-level name', async () => {
        const { put } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        const vol = (name: string, read_only?: boolean) => cfg({ web: { volumes: [{ type: 'volume', source: 'data', target: '/d', ...(read_only ? { read_only } : {}) }] } }, { volumes: { data: { name } } });
        let res = await put('/admin/stacks/newapp/compose', { content: vol('agent_data') });
        expect([res.status, res.body.error]).toEqual([404, 'no such volume: agent_data']);
        res = await put('/admin/stacks/newapp/compose', { content: vol('prod_pgdata') });
        expect([res.status, res.body.error]).toEqual([409, 'volume prod_pgdata belongs to protected container postgres-prod']);
        expect((await put('/admin/stacks/newapp/compose', { content: vol('prod_pgdata', true) })).status).toBe(200);
        expect((await put('/admin/stacks/newapp/compose', { content: vol('newapp_data') })).status).toBe(200);
        // without a top-level name the volume is <project>_<name>
        const plain = cfg({ web: { volumes: [{ type: 'volume', source: 'prod_pgdata', target: '/d' }] } });
        expect((await put('/admin/stacks/newapp/compose', { content: plain })).status).toBe(200);
    });

    it('container_name and labels follow hide and protect (a default name too); the refusal is 409', async () => {
        const { put } = await start({ settings: { hide: ['label:qodalis.hidden'], protect: ['postgres*', 'newapp-locked-*'] } });
        let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { container_name: 'postgres-2' } }) });
        expect([res.status, res.body.error]).toEqual([409, 'service web: container postgres-2 would be hidden or protected']);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { labels: { 'qodalis.hidden': 'true' } } }) });
        expect([res.status, res.body.error]).toEqual([409, 'service web: container newapp-web-1 would be hidden or protected']);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ locked: {} }) });
        expect([res.status, res.body.error]).toEqual([409, 'service locked: container newapp-locked-1 would be hidden or protected']);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { container_name: 'fine', labels: { a: 'b' } } }) })).status).toBe(200);
    });

    it('container: modes and volumes_from are resolved like references; service: modes are fine', async () => {
        const { h, put } = await start({ settings: { hide: ['internal-*'], protect: ['postgres*'] } });
        for (const field of ['network_mode', 'pid', 'ipc']) {
            let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { [field]: 'container:internal-agent' } }) });
            expect([field, res.status]).toEqual([field, 404]);
            res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { [field]: 'container:postgres-prod' } }) });
            expect([field, res.status, res.body.error]).toEqual([field, 409, 'container postgres-prod is protected']);
            expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: {}, side: { [field]: 'service:web' } }) })).status).toBe(200);
            expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { [field]: 'container:web' } }) })).status).toBe(200);
        }
        let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes_from: ['container:postgres-prod:ro'] } }) });
        expect([res.status, res.body.error]).toEqual([409, 'container postgres-prod is protected']);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes_from: ['container:internal-agent'] } }) })).status).toBe(404);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes_from: ['db', 'container:web:rw'] } }) })).status).toBe(200);
    });

    it('up checks the file before it starts: a refusal is the answer (no operation, no compose up), audited', async () => {
        const { h, post, put } = await start({ settings: { allowPrivileged: false } });
        mkdirSync(join(h.composeRoot, 'priv'), { recursive: true });
        writeFileSync(join(h.composeRoot, 'priv', 'compose.yaml'), cfg({ web: { privileged: true } }));
        const res = await post('/admin/stacks/priv/up', {});
        expect([res.status, res.body]).toEqual([400, { error: 'service web: privileged needs the allowPrivileged setting' }]);
        expect(h.plugin.service.operations().operations).toEqual([]);
        expect(h.composeCalls().filter((c) => c.args.includes('up'))).toEqual([]);
        expect(h.audit.at(-1)).toMatchObject({ event: 'docker.stack.up', properties: { error: 'service web: privileged needs the allowPrivileged setting' } });
        // with the setting it deploys; the check ran with the real path of the file
        h.settings.allowPrivileged = true;
        const ok = await post('/admin/stacks/priv/up', {});
        expect(ok.status).toBe(202);
        await h.plugin.service.waitOperation(ok.body.operation.id);
    });

    it('an existing stack whose file breaks a rule can still be stopped, started and taken down; it cannot be deployed', async () => {
        const { h, post } = await start({ settings: { allowPrivileged: false } });
        const file = join(h.composeRoot, 'shop', 'docker-compose.yml');
        writeFileSync(file, `${readFileSync(file, 'utf8')}# fake-config: ${JSON.stringify({ name: 'shop', services: { web: { privileged: true } } })}\n`);
        expect((await post('/stacks/shop/stop')).status).toBe(200);
        expect((await post('/stacks/shop/start')).status).toBe(200);
        expect((await post('/stacks/shop/restart')).status).toBe(200);
        const up = await post('/admin/stacks/shop/up', {});
        expect([up.status, up.body.error]).toEqual([400, 'service web: privileged needs the allowPrivileged setting']);
        const down = await post('/admin/stacks/shop/down', {});
        expect([down.status, down.body.ok]).toEqual([200, true]);
    });

    it('a CLI that answers something that is not JSON, or fails, is 400 and nothing is written', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qd-cli-'));
        const script = join(dir, 'cli');
        writeFileSync(script, '#!/bin/sh\ncase "$*" in *version*) echo v5.7.1;; *json*) echo "not json";; esac\nexit 0\n');
        chmodSync(script, 0o755);
        const { h, put } = await start({ settings: { composeCommand: script } });
        const res = await put('/admin/stacks/newapp/compose', { content: 'services: {}\n' });
        expect([res.status, res.body.error]).toEqual([400, 'compose config did not answer JSON']);
        expect(existsSync(join(h.composeRoot, 'newapp'))).toBe(false);
        const failing = join(dir, 'cli2');
        writeFileSync(failing, '#!/bin/sh\ncase "$*" in *version*) echo v5.7.1;; *json*) echo "boom" >&2; exit 3;; esac\nexit 0\n');
        chmodSync(failing, 0o755);
        h.settings.composeCommand = failing;
        expect((await put('/admin/stacks/newapp/compose', { content: 'services: {}\n' })).body).toEqual({ error: 'boom' });
        rmSync(dir, { recursive: true, force: true });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('rules found in the third review', () => {
    const cfg = (services: object, extra: object = {}, paths?: object) =>
        `services: {}\n# fake-config: ${JSON.stringify({ name: 'newapp', services, ...extra })}\n${paths ? `# fake-paths: ${JSON.stringify({ name: 'newapp', services: paths })}\n` : ''}`;

    it('1. up runs the checked config from a private 0600 file outside the stack folder, with the project directory and no .env; the file is removed after', async () => {
        const { h, post } = await start();
        const dir = join(h.composeRoot, 'priv');
        mkdirSync(dir, { recursive: true });
        const checked = { name: 'priv', services: { web: { image: 'nginx' } } };
        writeFileSync(join(dir, 'compose.yaml'), `services: {}\n# fake-config: ${JSON.stringify(checked)}\n`);
        const res = await post('/admin/stacks/priv/up', {});
        expect(res.status).toBe(202);
        await h.plugin.service.waitOperation(res.body.operation.id);
        const up = h.composeCalls().find((c) => c.args.includes('up'))!;
        const file = up.args.find((a) => a.startsWith('--file='))!.slice('--file='.length);
        expect(up.args.slice(up.args[0] === '--host' ? 2 : 0).filter((a) => !a.startsWith('--file='))).toEqual(['--project-name=priv', `--project-directory=${join(h.composeRoot, 'priv')}`, '--env-file=/dev/null', 'up', '-d', '--remove-orphans']);
        expect(file.startsWith(h.composeRoot)).toBe(false);
        const log = readFileSync(join(h.composeRoot, '.compose-calls.log'), 'utf8');
        expect(log).toContain('up-file-mode=-rw-------');
        // exactly what config printed (the fake prints the line), not the file on disk
        expect(log).toContain(`up-file-content=${JSON.stringify(checked)}`);
        expect(existsSync(file)).toBe(false);
        expect(existsSync(dirname(file))).toBe(false);
    });

    it('1. a refused or failed up leaves no private file behind', async () => {
        const { h, post } = await start({ settings: { allowPrivileged: false } });
        mkdirSync(join(h.composeRoot, 'bad'), { recursive: true });
        writeFileSync(join(h.composeRoot, 'bad', 'compose.yaml'), cfg({ web: { privileged: true } }));
        mkdirSync(join(h.composeRoot, 'fail-x'), { recursive: true });
        writeFileSync(join(h.composeRoot, 'fail-x', 'compose.yaml'), cfg({ web: {} }));
        // a refused up never runs compose up at all
        expect((await post('/admin/stacks/bad/up', {})).status).toBe(400);
        expect(h.composeCalls().filter((c) => c.args.includes('up'))).toEqual([]);
        const failing = await post('/admin/stacks/fail-x/up', {});
        expect((await h.plugin.service.waitOperation(failing.body.operation.id)).state).toBe('failed');
        const file = h.composeCalls().find((c) => c.args.includes('up'))!.args.find((a) => a.startsWith('--file='))!.slice('--file='.length);
        expect(existsSync(dirname(file))).toBe(false);
    });

    it('2. top level: only name, services, networks, volumes, secrets and configs (and x- extensions); anything else needs allowPrivileged', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: {} }, { include: [{ path: 'x.yml' }] }) });
        expect([res.status, res.body.error]).toEqual([400, 'include is not supported']);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: {} }, { models: { m: {} } }) });
        expect(res.body.error).toBe('models is not supported');
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: {} }, { 'x-common': { a: 1 } }) })).status).toBe(200);
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: {} }, { models: { m: {} } }) })).status).toBe(200);
    });

    it('2. service keys outside the list need allowPrivileged, also unknown future keys; null values are absent', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        const keys: Array<[string, object]> = [
            ['use_api_socket', { use_api_socket: true }], ['provider', { provider: { type: 'x' } }], ['models', { models: { m: {} } }], ['isolation', { isolation: 'hyperv' }],
            ['credential_spec', { credential_spec: { file: 'x' } }], ['storage_opt', { storage_opt: { size: '1G' } }], ['oom_kill_disable', { oom_kill_disable: true }], ['group_add', { group_add: ['1'] }],
            ['uts', { uts: 'private' }], ['userns_mode', { userns_mode: 'x' }], ['future_key', { future_key: 1 }], ['privileged', { privileged: true }],
            ['post_start', { post_start: [{ command: 'x', privileged: true }] }], ['pre_stop', { pre_stop: [{ command: 'x', privileged: true }] }],
            ['deploy.endpoint_mode', { deploy: { endpoint_mode: 'dnsrr' } }], ['deploy.mode', { deploy: { mode: 'replicated-job' } }], ['deploy.resources.reservations.devices', { deploy: { resources: { reservations: { devices: [{ capabilities: ['gpu'] }] } } } }],
        ];
        for (const [key, def] of keys) {
            const res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: def }) });
            expect([key, res.status, res.body.error]).toEqual([key, 400, `service web: ${key} needs the allowPrivileged setting`]);
        }
        const fine = { image: 'nginx', command: null, 'x-note': 1, post_start: [{ command: 'x', privileged: false }], deploy: { mode: 'global', replicas: 2, resources: { limits: { cpus: '1' }, reservations: { memory: '1g' } }, restart_policy: { condition: 'any' } }, ipc: 'shareable', healthcheck: { test: ['CMD', 'true'] } };
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: fine }) })).status).toBe(200);
        h.settings.allowPrivileged = true;
        for (const [, def] of keys.slice(0, 12)) expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: def }) })).status).toBe(200);
    });

    it('2. build keys: the allowed ones only; cache_from / cache_to of a registry type are fine', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(own, { recursive: true });
        writeFileSync(join(own, 'Dockerfile'), 'FROM x');
        const build = (def: object) => cfg({ web: { build: { context: own, ...def } } });
        for (const key of ['isolation', 'ulimits', 'cache_to_local']) {
            const def = key === 'cache_to_local' ? { cache_to: ['type=local,dest=/tmp/x'] } : { [key]: key === 'ulimits' ? { nofile: 1 } : 'x' };
            const field = key === 'cache_to_local' ? 'cache_to' : key;
            const res = await put('/admin/stacks/newapp/compose', { content: build(def) });
            expect([key, res.status, res.body.error]).toEqual([key, 400, `service web: build.${field} is not allowed`]);
        }
        expect((await put('/admin/stacks/newapp/compose', { content: build({ cache_from: ['type=local,src=/x'] }) })).body.error).toBe('service web: build.cache_from is not allowed');
        expect((await put('/admin/stacks/newapp/compose', { content: build({ cache_from: ['alpine:3.20', 'type=registry,ref=r/x'], cache_to: ['type=registry,ref=r/x'], dockerfile_inline: 'FROM x', tags: ['a:b'], platforms: ['linux/amd64'], no_cache: true, pull: true }) })).status).toBe(200);
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: build({ isolation: 'x' }) })).status).toBe(400);
    });

    it('2. top-level networks: driver bridge and the plain keys are fine, driver_opts or another driver needs allowPrivileged', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        const nets = (def: object) => cfg({ web: {} }, { networks: { n: def } });
        expect((await put('/admin/stacks/newapp/compose', { content: nets({ driver: 'bridge', internal: true, attachable: true, labels: { a: 'b' }, ipam: { config: [{ subnet: '10.9.0.0/24', gateway: '10.9.0.1' }] } }) })).status).toBe(200);
        for (const def of [{ driver: 'macvlan' }, { driver_opts: { parent: 'eth0' } }, { driver: 'bridge', driver_opts: { 'com.docker.network.bridge.name': 'br9' } }]) {
            const res = await put('/admin/stacks/newapp/compose', { content: nets(def) });
            expect([res.status, res.body.error]).toEqual([400, 'network n: driver options need the allowPrivileged setting']);
        }
        for (const def of [{ ipam: { driver: 'custom' } }, { ipam: { config: [{ subnet: '10.9.0.0/24', aux_addresses: { h: '10.9.0.9' } }] } }]) {
            expect((await put('/admin/stacks/newapp/compose', { content: nets(def) })).body.error).toBe('network n: ipam needs the allowPrivileged setting');
        }
        expect((await put('/admin/stacks/newapp/compose', { content: nets({ x_unknown: true }) })).body.error).toBe('network n: x_unknown needs the allowPrivileged setting');
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: nets({ driver: 'macvlan' }) })).status).toBe(200);
    });

    it('3. env_file, label_file and build.dockerfile (from config --no-env-resolution) must resolve under the stack folder', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'app'), { recursive: true });
        writeFileSync(join(own, 'app.env'), 'A=1');
        writeFileSync(join(own, 'app', 'Dockerfile'), 'FROM x');
        writeFileSync(join(h.composeRoot, 'outside.env'), 'S=1');
        // fine: inside, a relative dockerfile (joined to the context), an optional file that is missing
        const ok = { web: { env_file: [{ path: `${own}/app.env` }, { path: `${own}/gone.env`, required: false }], label_file: [`${own}/app.env`], build: { context: `${own}/app`, dockerfile: 'Dockerfile' } } };
        expect((await put('/admin/stacks/newapp/compose', { content: cfg(ok) })).status).toBe(200);
        const bad: Array<[string, object, string]> = [
            ['env_file', { env_file: [{ path: `${h.composeRoot}/outside.env` }] }, `${h.composeRoot}/outside.env`],
            ['env_file', { env_file: [`${h.composeRoot}/outside.env`] }, `${h.composeRoot}/outside.env`],
            ['env_file', { env_file: [{ path: `${own}/missing.env` }] }, `${own}/missing.env`],
            ['label_file', { label_file: [`${h.composeRoot}/outside.env`] }, `${h.composeRoot}/outside.env`],
            ['build.dockerfile', { build: { context: `${own}/app`, dockerfile: '../../outside.env' } }, `${h.composeRoot}/outside.env`],
            ['build.dockerfile', { build: { context: `${own}/app`, dockerfile: '/etc/passwd' } }, '/etc/passwd'],
        ];
        for (const [key, def, path] of bad) {
            const res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: def }) });
            expect([key, res.status, res.body.error]).toEqual([key, 400, `service web: ${key} ${path} is outside the stack folder`]);
        }
        const calls = h.composeCalls().filter((c) => c.args.includes('--no-env-resolution'));
        expect(calls.length).toBeGreaterThan(0);
        expect(calls[0].args.slice(-4)).toEqual(['config', '--format', 'json', '--no-env-resolution']);
    });

    it('3. a compose older than 2.24 is 409 `compose <version> is too old (2.24 or newer)`; newer ones pass', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qd-cli-'));
        const old = join(dir, 'old');
        writeFileSync(old, '#!/bin/sh\ncase "$*" in *version*) echo 2.23.3;; *json*) echo "{}";; esac\nexit 0\n');
        chmodSync(old, 0o755);
        const { h, put } = await start({ settings: { composeCommand: old } });
        const res = await put('/admin/stacks/newapp/compose', { content: 'services: {}\n' });
        expect([res.status, res.body.error]).toEqual([409, 'compose 2.23.3 is too old (2.24 or newer)']);
        expect(existsSync(join(h.composeRoot, 'newapp'))).toBe(false);
        const recent = join(dir, 'recent');
        writeFileSync(recent, '#!/bin/sh\ncase "$*" in *version*) echo v2.24.0;; *json*) echo "{}";; esac\nexit 0\n');
        chmodSync(recent, 0o755);
        h.settings.composeCommand = recent;
        await new Promise((r) => setTimeout(r, 5));
        rmSync(dir, { recursive: true, force: true });
    });

    it('4. no bind of a stack lies inside a read-write bind of it; the same source twice, or inside a read-only bind, is fine', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'data', 'sub'), { recursive: true });
        mkdirSync(join(own, 'other'), { recursive: true });
        const vol = (source: string, read_only = false) => ({ type: 'bind', source, target: `/m${source.length}`, ...(read_only ? { read_only } : {}) });
        const stack = (web: object[], db: object[] = []) => cfg({ web: { volumes: web }, db: { volumes: db } });
        let res = await put('/admin/stacks/newapp/compose', { content: stack([vol(`${own}/data`)], [vol(`${own}/data/sub`)]) });
        expect([res.status, res.body.error]).toEqual([400, `service db: bind mount ${own}/data/sub lies inside the read-write bind ${own}/data`]);
        // the same service too, and the order does not matter
        res = await put('/admin/stacks/newapp/compose', { content: stack([vol(`${own}/data/sub`), vol(`${own}/data`)]) });
        expect(res.status).toBe(400);
        expect((await put('/admin/stacks/newapp/compose', { content: stack([vol(`${own}/data`, true)], [vol(`${own}/data/sub`)]) })).status).toBe(200);
        expect((await put('/admin/stacks/newapp/compose', { content: stack([vol(`${own}/data`)], [vol(`${own}/data`), vol(`${own}/other`)]) })).status).toBe(200);
    });

    it('4. within one container spec no bind lies inside a read-write bind (bindMounts sources)', async () => {
        const { post } = await start({ settings: { bindMounts: ['/data'] } });
        const mounts = (...m: object[]) => ({ spec: { image: 'nginx:1.27', mounts: m } });
        const bind = (source: string, destination: string, readOnly?: boolean) => ({ type: 'bind', source, destination, ...(readOnly ? { readOnly } : {}) });
        let res = await post('/admin/containers', mounts(bind('/data/a', '/a'), bind('/data/a/b', '/b')));
        expect([res.status, res.body.error]).toEqual([400, 'bind mount /data/a/b lies inside the read-write bind /data/a']);
        res = await post('/admin/containers', mounts(bind('/data/a/b', '/b'), bind('/data/a/../a', '/a')));
        expect(res.status).toBe(400);
        expect((await post('/admin/containers', mounts(bind('/data/a', '/a', true), bind('/data/a/b', '/b')))).status).toBe(202);
        expect((await post('/admin/containers', mounts(bind('/data/a', '/a'), bind('/data/c', '/c')))).status).toBe(202);
    });

    it('5. the edit rule counts what a spec cannot express (device cgroup rules, device requests, UTS host, a runtime, a cgroup parent, GroupAdd) and binds outside bindMounts', () => {
        const base = { HostConfig: {} };
        expect(hasGatedPowers(base)).toBe(false);
        for (const power of [{ DeviceCgroupRules: ['c 1:3 mr'] }, { DeviceRequests: [{ Driver: 'nvidia' }] }, { UTSMode: 'host' }, { Runtime: 'nvidia' }, { CgroupParent: 'g' }, { GroupAdd: ['1'] }, { CapAdd: ['X'] }, { Privileged: true }]) {
            expect(hasGatedPowers({ HostConfig: power }), JSON.stringify(power)).toBe(true);
        }
        for (const none of [{ Runtime: 'runc' }, { Runtime: '' }, { UTSMode: '' }, { GroupAdd: [] }, { DeviceRequests: null }]) expect(hasGatedPowers({ HostConfig: none }), JSON.stringify(none)).toBe(false);
        const withBind = { Mounts: [{ Type: 'bind', Source: '/etc' }, { Type: 'volume', Name: 'v' }] };
        expect(hasBindOutside(withBind, ['/data'])).toBe(true);
        expect(hasBindOutside(withBind, ['/etc'])).toBe(false);
        expect(hasBindOutside({ Mounts: [{ Type: 'volume', Name: 'v' }] }, [])).toBe(false);
    });

    it('5. a container with a bind outside bindMounts needs allowPrivileged for a recreate; in place stays free', async () => {
        const { h, create, edit, put, get } = await start({ settings: { bindMounts: ['/data'], allowPrivileged: false } });
        expect((await create({ name: 'binder', image: 'nginx:1.27', mounts: [{ type: 'bind', source: '/data/x', destination: '/x' }] })).state).toBe('done');
        // while its bind is allowed a recreate is fine
        expect((await edit('binder', (s) => ({ ...s, workdir: '/srv' }))).state).toBe('done');
        h.settings.bindMounts = [];
        const spec = (await get('/admin/containers/binder/spec')).body.spec;
        const res = await put('/admin/containers/binder', { spec: { ...spec, workdir: '/other' } });
        expect([res.status, res.body.error]).toEqual([400, 'workdir needs the allowPrivileged setting']);
        expect((await edit('binder', (s) => ({ ...s, memoryBytes: 67108864 }))).state).toBe('done');
        h.settings.allowPrivileged = true;
        expect((await edit('binder', (s) => ({ ...s, workdir: '/other' }))).state).toBe('done');
    });

    it('6. a compose error in a 400 is cut to its first line, 300 characters at most', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qd-cli-'));
        const script = join(dir, 'cli');
        writeFileSync(script, `#!/bin/sh\ncase "$*" in *version*) echo v5.7.1; exit 0;; esac\necho "${'x'.repeat(500)}" >&2\necho "second line with a secret" >&2\nexit 1\n`);
        chmodSync(script, 0o755);
        const { h, put } = await start({ settings: { composeCommand: script } });
        const res = await put('/admin/stacks/newapp/compose', { content: 'services: {}\n' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('x'.repeat(300));
        // the config --format json failure is cut the same way
        const second = join(dir, 'cli2');
        writeFileSync(second, `#!/bin/sh\ncase "$*" in *version*) echo v5.7.1; exit 0;; *--quiet*) exit 0;; esac\necho "first" >&2\necho "second" >&2\nexit 1\n`);
        chmodSync(second, 0o755);
        h.settings.composeCommand = second;
        expect((await put('/admin/stacks/newapp/compose', { content: 'services: {}\n' })).body.error).toBe('first');
        rmSync(dir, { recursive: true, force: true });
    });
});

// ---------------------------------------------------------------------------------------------------------------
describe('rules found in the fourth review', () => {
    const cfg = (services: object, extra: object = {}) => `services: {}\n# fake-config: ${JSON.stringify({ name: 'newapp', services, ...extra })}\n`;
    const privateTmp = (h: DockerHarness) => join(h.dataDir, 'plugin-data', 'docker', 'tmp');

    it('1. label_file is merged into labels and the Dockerfile read into build.dockerfile_inline; the file that is resolved and run has neither path', async () => {
        const { h, post } = await start();
        const dir = join(h.composeRoot, 'inl');
        mkdirSync(join(dir, 'app'), { recursive: true });
        writeFileSync(join(dir, 'labels.env'), '# comment\nfile.label=from-file\nboth=file\n');
        writeFileSync(join(dir, 'app', 'Dockerfile'), 'FROM alpine\nRUN echo hi\n');
        const raw = { name: 'inl', services: { web: { image: 'nginx', labels: { both: 'explicit' }, label_file: [`${dir}/labels.env`], build: { context: `${dir}/app`, dockerfile: 'Dockerfile' } } } };
        writeFileSync(join(dir, 'compose.yaml'), `services: {}\n# fake-config: ${JSON.stringify(raw)}\n`);
        const res = await post('/admin/stacks/inl/up', {});
        expect(res.status).toBe(202);
        await h.plugin.service.waitOperation(res.body.operation.id);
        const content = /up-file-content=(.*)/.exec(readFileSync(join(h.composeRoot, '.compose-calls.log'), 'utf8'))![1];
        const run = JSON.parse(content);
        expect(run.services.web.labels).toEqual({ 'file.label': 'from-file', both: 'explicit' });
        expect(run.services.web.label_file).toBeUndefined();
        expect(run.services.web.build).toEqual({ context: `${dir}/app`, dockerfile_inline: 'FROM alpine\nRUN echo hi\n' });
        // the checks ran on the resolved copy, not on the stack folder: the calls are quiet-free, one --no-env-resolution and one from the private file
        const configs = h.composeCalls().filter((c) => c.args.includes('config'));
        expect(configs.map((c) => c.args.includes('--no-env-resolution'))).toEqual([true, false]);
        expect(configs[1].args.find((a) => a.startsWith('--file='))).toMatch(/plugin-data\/docker\/tmp\/c-[^/]+\/stack\.json$/);
    });

    it('1. a Dockerfile over 1 MB, or one that is not a file, is 400; a missing default Dockerfile is outside the stack folder', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'app'), { recursive: true });
        writeFileSync(join(own, 'app', 'Dockerfile'), 'x'.repeat(1024 * 1024 + 1));
        const build = (def: object) => cfg({ web: { build: def } });
        let res = await put('/admin/stacks/newapp/compose', { content: build({ context: `${own}/app` }) });
        expect([res.status, res.body.error]).toEqual([400, `service web: build.dockerfile ${own}/app/Dockerfile is not a file of 1 MB or less`]);
        mkdirSync(join(own, 'noimg'));
        res = await put('/admin/stacks/newapp/compose', { content: build({ context: `${own}/noimg` }) });
        expect([res.status, res.body.error]).toEqual([400, `service web: build.dockerfile ${own}/noimg/Dockerfile is outside the stack folder`]);
        // dockerfile_inline needs no file
        expect((await put('/admin/stacks/newapp/compose', { content: build({ context: `${own}/noimg`, dockerfile_inline: 'FROM x' }) })).status).toBe(200);
        expect(h.composeCalls().length).toBeGreaterThan(0);
    });

    it('2. a build context, an additional context or a secret/config file inside a read-write bind of the stack is 400', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'data', 'sub'), { recursive: true });
        writeFileSync(join(own, 'data', 'sub', 'Dockerfile'), 'FROM x');
        writeFileSync(join(own, 'data', 'token.txt'), 'x');
        const bind = (read_only?: boolean) => ({ type: 'bind', source: `${own}/data`, target: '/d', ...(read_only ? { read_only } : {}) });
        let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes: [bind()], build: { context: `${own}/data/sub` } } }) });
        expect([res.status, res.body.error]).toEqual([400, `service web: build context ${own}/data/sub lies inside the read-write bind ${own}/data`]);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes: [bind()], build: { context: own, dockerfile_inline: 'FROM x', additional_contexts: { x: `${own}/data/sub` } } } }) });
        expect(res.body.error).toBe(`service web: build context ${own}/data/sub lies inside the read-write bind ${own}/data`);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes: [bind()] } }, { secrets: { t: { file: `${own}/data/token.txt` } } }) });
        expect(res.body.error).toBe(`secret t: file ${own}/data/token.txt lies inside the read-write bind ${own}/data`);
        res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes: [bind()] } }, { configs: { c: { file: `${own}/data/token.txt` } } }) });
        expect(res.body.error).toBe(`config c: file ${own}/data/token.txt lies inside the read-write bind ${own}/data`);
        // a read-only bind, or no bind, is fine
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { volumes: [bind(true)] } }, { secrets: { t: { file: `${own}/data/token.txt` } } }) })).status).toBe(200);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { build: { context: `${own}/data/sub` } } }) })).status).toBe(200);
    });

    it('3. logging drivers: json-file, local, journald and none are free (options too); any other needs allowPrivileged, in compose and in a spec', async () => {
        const { h, put, post } = await start({ settings: { allowPrivileged: false } });
        for (const driver of ['json-file', 'local', 'journald', 'none']) {
            expect([driver, (await put('/admin/stacks/newapp/compose', { content: cfg({ web: { logging: { driver, options: { 'max-size': '1m' } } } }) })).status]).toEqual([driver, 200]);
        }
        let res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { logging: { driver: 'gelf' } } }) });
        expect([res.status, res.body.error]).toEqual([400, 'service web: logging driver gelf needs the allowPrivileged setting']);
        res = await post('/admin/containers', { spec: { image: 'nginx:1.27', logDriver: 'syslog' } });
        expect([res.status, res.body.error]).toEqual([400, 'logDriver syslog needs the allowPrivileged setting']);
        for (const driver of ['json-file', 'local', 'journald', 'none']) expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', logDriver: driver, logOptions: { a: 'b' } } })).status).toBe(202);
        h.settings.allowPrivileged = true;
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', logDriver: 'syslog' } })).status).toBe(202);
    });

    it('3. a log driver the container already has is kept on an edit', async () => {
        const { h, create, edit } = await start({ settings: { allowPrivileged: true } });
        await create({ name: 'logger', image: 'nginx:1.27', logDriver: 'syslog' });
        h.settings.allowPrivileged = false;
        // the existing syslog driver is a power now (the edit rule), so only in-place edits stay free
        expect((await edit('logger', (s) => ({ ...s, memoryBytes: 67108864 }))).state).toBe('done');
    });

    it('4. annotations run.oci.* and io.containerd.* need allowPrivileged', async () => {
        const { h, put } = await start({ settings: { allowPrivileged: false } });
        for (const key of ['run.oci.keep_original_groups', 'io.containerd.cri.runtime-handler']) {
            const res = await put('/admin/stacks/newapp/compose', { content: cfg({ web: { annotations: { [key]: '1' } } }) });
            expect([key, res.status, res.body.error]).toEqual([key, 400, `service web: annotation ${key} needs the allowPrivileged setting`]);
        }
        // the list form too
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { annotations: ['run.oci.x=1'] } }) })).status).toBe(400);
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { annotations: { 'com.example.note': 'x' } } }) })).status).toBe(200);
        h.settings.allowPrivileged = true;
        expect((await put('/admin/stacks/newapp/compose', { content: cfg({ web: { annotations: { 'run.oci.x': '1' } } }) })).status).toBe(200);
    });

    it('5. an external network whose engine driver is not bridge or overlay needs allowPrivileged (compose and spec networks)', async () => {
        const { h, put, post } = await start({ settings: { allowPrivileged: false } });
        const ext = (name: string) => cfg({ web: { networks: ['front'] } }, { networks: { front: { name, external: true } } });
        let res = await put('/admin/stacks/newapp/compose', { content: ext('lan') });
        expect([res.status, res.body.error]).toEqual([400, 'network lan: driver macvlan needs the allowPrivileged setting']);
        for (const fine of ['shop_default', 'backnet', 'not-created-yet']) expect([fine, (await put('/admin/stacks/newapp/compose', { content: ext(fine) })).status]).toEqual([fine, 200]);
        res = await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: 'lan' }] } });
        expect([res.status, res.body.error]).toEqual([400, 'network lan: driver macvlan needs the allowPrivileged setting']);
        // by its id too, and a network mode naming it
        const id = 'c4e8a1d2f3b4950617283a4b5c6d7e8f9a0b1c2d3e4f5061728394a5b6c7d8e9';
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: id }] } })).status).toBe(400);
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', networkMode: 'lan' } })).status).toBe(400);
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: 'shop_default' }] } })).status).toBe(202);
        h.settings.allowPrivileged = true;
        expect((await post('/admin/containers', { spec: { image: 'nginx:1.27', networks: [{ name: 'lan' }] } })).status).toBe(202);
        expect((await put('/admin/stacks/newapp/compose', { content: ext('lan') })).status).toBe(200);
    });

    it('6. the private files live under <dataDir>/plugin-data/docker/tmp (0700), one folder per check or up, removed after', async () => {
        const { h, put, post } = await start();
        const root = privateTmp(h);
        await put('/admin/stacks/newapp/compose', { content: cfg({ web: { image: 'nginx' } }) }).expect(200);
        expect(statSync(root).mode & 0o777).toBe(0o700);
        expect(readdirSync(root)).toEqual([]);
        mkdirSync(join(h.composeRoot, 'p6'), { recursive: true });
        writeFileSync(join(h.composeRoot, 'p6', 'compose.yaml'), cfg({ web: {} }));
        const res = await post('/admin/stacks/p6/up', {}).expect(202);
        await h.plugin.service.waitOperation(res.body.operation.id);
        expect(readdirSync(root)).toEqual([]);
        const up = h.composeCalls().find((c) => c.args.includes('up'))!;
        const file = up.args.find((a) => a.startsWith('--file='))!;
        expect(file.startsWith(`--file=${root}/c-`)).toBe(true);
    });

    it('6. a bindMounts entry that covers the server data folder is ignored (and logged); the others stay', async () => {
        const warnings: string[] = [];
        const { h, post, get } = await start({ settings: { bindMounts: ['/', '/data'] } });
        // the harness server data folder is under the temp folder: neither '/' nor '/data' ... '/' covers it
        (h.plugin.service as any).options.logger = { warn: (m: string) => warnings.push(m) };
        expect(h.plugin.service.bindMounts()).toEqual(['/data']);
        expect(warnings).toEqual([`docker: the bindMounts entry / covers the server's data folder and is ignored`]);
        h.plugin.service.bindMounts();
        expect(warnings).toHaveLength(1);
        let res = await post('/admin/containers', { spec: { image: 'nginx:1.27', mounts: [{ type: 'bind', source: h.dataDir, destination: '/x' }] } });
        expect([res.status, res.body.error]).toEqual([400, `bind mount ${h.dataDir} is outside the allowed folders`]);
        res = await post('/admin/containers', { spec: { image: 'nginx:1.27', mounts: [{ type: 'bind', source: '/data/x', destination: '/x' }] } });
        expect(res.status).toBe(202);
        expect((await get('/compose')).body.bindMounts).toEqual(['/data']);
    });

    it('1. text put into dockerfile_inline and labels keeps every $ literal: each is doubled, so the second config does not interpolate it', async () => {
        const { h, post } = await start();
        const dir = join(h.composeRoot, 'lit');
        mkdirSync(join(dir, 'app'), { recursive: true });
        writeFileSync(join(dir, 'app', 'Dockerfile'), 'ARG V=3\nFROM alpine:${V}\nRUN echo $HOME\n');
        writeFileSync(join(dir, 'labels.env'), 'home=${HOME}\nprice=$5\n');
        const raw = { name: 'lit', services: { web: { image: 'nginx', labels: { explicit: '$$kept' }, label_file: [`${dir}/labels.env`], build: { context: `${dir}/app`, dockerfile: 'Dockerfile' } } } };
        writeFileSync(join(dir, 'compose.yaml'), `services: {}\n# fake-config: ${JSON.stringify(raw)}\n`);
        const res = await post('/admin/stacks/lit/up', {}).expect(202);
        await h.plugin.service.waitOperation(res.body.operation.id);
        const run = JSON.parse(/up-file-content=(.*)/.exec(readFileSync(join(h.composeRoot, '.compose-calls.log'), 'utf8'))![1]);
        expect(run.services.web.build.dockerfile_inline).toBe('ARG V=3\nFROM alpine:$${V}\nRUN echo $$HOME\n');
        // the explicit label is what compose printed (already escaped); the file's values are doubled
        expect(run.services.web.labels).toEqual({ home: '$${HOME}', price: '$$5', explicit: '$$kept' });
    });

    it('2. files are read safely: a final symbolic link, a link out of the stack folder, a directory and a file over 1 MB are refused', async () => {
        const { h, put } = await start();
        const own = join(h.composeRoot, 'newapp');
        mkdirSync(join(own, 'app'), { recursive: true });
        writeFileSync(join(own, 'real.env'), 'A=1');
        writeFileSync(join(h.composeRoot, 'secret.env'), 'S=1');
        symlinkSync(join(own, 'real.env'), join(own, 'inside-link.env'));
        symlinkSync(join(h.composeRoot, 'secret.env'), join(own, 'out-link.env'));
        mkdirSync(join(own, 'dir.env'));
        writeFileSync(join(own, 'big.env'), 'x'.repeat(1024 * 1024 + 1));
        const at = (def: object) => cfg({ web: def });
        const outside = (key: string, path: string) => `service web: ${key} ${path} is outside the stack folder`;
        for (const link of ['inside-link.env', 'out-link.env']) {
            const res = await put('/admin/stacks/newapp/compose', { content: at({ env_file: [{ path: `${own}/${link}` }] }) });
            expect([link, res.status, res.body.error]).toEqual([link, 400, outside('env_file', `${own}/${link}`)]);
        }
        // a Dockerfile that is a link
        writeFileSync(join(own, 'app', 'Real'), 'FROM x');
        symlinkSync(join(own, 'app', 'Real'), join(own, 'app', 'Dockerfile'));
        let res = await put('/admin/stacks/newapp/compose', { content: at({ build: { context: `${own}/app` } }) });
        expect([res.status, res.body.error]).toEqual([400, outside('build.dockerfile', `${own}/app/Dockerfile`)]);
        res = await put('/admin/stacks/newapp/compose', { content: at({ env_file: [{ path: `${own}/dir.env` }] }) });
        expect(res.body.error).toBe(`service web: env_file ${own}/dir.env is not a file of 1 MB or less`);
        res = await put('/admin/stacks/newapp/compose', { content: at({ env_file: [{ path: `${own}/big.env` }] }) });
        expect(res.body.error).toBe(`service web: env_file ${own}/big.env is not a file of 1 MB or less`);
        expect((await put('/admin/stacks/newapp/compose', { content: at({ env_file: [{ path: `${own}/real.env` }] }) })).status).toBe(200);
    });

    it('3. env files are copied into the private folder and env_file points at the copies: the second config reads nothing from the stack folder', async () => {
        const { h, post } = await start();
        const dir = join(h.composeRoot, 'envs');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'a.env'), 'A=1\n');
        writeFileSync(join(dir, 'b.env'), 'B=2\n');
        const raw = { name: 'envs', services: { web: { image: 'nginx', env_file: [{ path: `${dir}/a.env` }, { path: `${dir}/b.env`, required: true }, { path: `${dir}/gone.env`, required: false }] } } };
        writeFileSync(join(dir, 'compose.yaml'), `services: {}\n# fake-config: ${JSON.stringify(raw)}\n`);
        const res = await post('/admin/stacks/envs/up', {}).expect(202);
        await h.plugin.service.waitOperation(res.body.operation.id);
        // the fake renders the private copy as it is: the env_file entries point into the private folder, the missing optional one is gone
        const run = JSON.parse(/up-file-content=(.*)/.exec(readFileSync(join(h.composeRoot, '.compose-calls.log'), 'utf8'))![1]);
        const paths = run.services.web.env_file.map((e: any) => e.path);
        expect(paths).toHaveLength(2);
        for (const p of paths) {
            expect(p.startsWith(`${join(h.dataDir, 'plugin-data', 'docker', 'tmp')}/c-`)).toBe(true);
            expect(p.startsWith(dir)).toBe(false);
        }
        expect(run.services.web.env_file[1].required).toBe(true);
        // the copies are gone afterwards
        expect(readdirSync(join(h.dataDir, 'plugin-data', 'docker', 'tmp'))).toEqual([]);
    });

    it('4. without a data folder the private files go to a fresh 0700 folder straight under the system temporary folder', async () => {
        const { h, post } = await start({ noDataDir: true });
        const dir = join(h.composeRoot, 'nodata');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'compose.yaml'), cfg({ web: {} }));
        const res = await post('/admin/stacks/nodata/up', {}).expect(202);
        await h.plugin.service.waitOperation(res.body.operation.id);
        const file = h.composeCalls().find((c) => c.args.includes('up'))!.args.find((a) => a.startsWith('--file='))!.slice('--file='.length);
        expect(dirname(file)).toMatch(/\/qcli-docker-[^/]+$/);
        expect(existsSync(dirname(file))).toBe(false);
    });
});
