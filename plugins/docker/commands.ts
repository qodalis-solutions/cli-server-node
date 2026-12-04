import { CliCommandProcessor, CliModule, type CliProcessCommand, type ICliModule, type ICliOutput } from '@qodalis/cli-server-abstractions';
import type { DockerService } from './service';

class DockerRoot extends CliCommandProcessor {
    command = 'docker';
    description = 'Docker containers, images, stacks, volumes and networks';
    constructor(private readonly service: DockerService) {
        super();
    }
    async handleOutputAsync(_command: CliProcessCommand, out: ICliOutput): Promise<number> {
        out.text(`docker (${this.service.readOnly ? 'read only' : 'read-write'})`);
        return 0;
    }
}

export function createDockerModule(service: DockerService): ICliModule {
    return new (class extends CliModule {
        name = 'docker';
        version = '1.0.0';
        description = 'Docker';
        processors = [new DockerRoot(service)];
    })();
}
