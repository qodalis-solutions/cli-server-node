import type { CliChoiceRegistration } from '@qodalis/cli-server-abstractions';
import { LOCAL_HOST, type DockerService } from './service';

/**
 * The lists the plugin's settings and flow steps pick from: `docker.hosts` (the configured hosts; `docker:read`, or `config:read` for the settings form)
 * and `docker.containers` (the containers of a host, stopped ones too, by name; param `host`, default the default host; `docker:read`). A host that does
 * not exist or cannot be reached has no containers here: the picker degrades to a text box instead of failing.
 */
export function createDockerChoices(service: DockerService): CliChoiceRegistration[] {
    return [
        {
            id: 'docker.hosts',
            permission: ['docker:read', 'config:read'],
            provider: () => [...service.hostConfigs().entries()].map(([name, config]) => ({ value: name, description: config.endpoint, ...(name === LOCAL_HOST ? { badge: 'default' } : {}) })),
        },
        {
            id: 'docker.containers',
            permission: 'docker:read',
            provider: async ({ params }) => {
                try {
                    const { containers } = await service.listContainers(params.host || undefined, { all: true });
                    return containers.map((c) => ({ value: c.name.replace(/^\//, ''), description: [c.image, c.state].filter(Boolean).join(' · ') }));
                } catch {
                    return [];
                }
            },
        },
    ];
}
