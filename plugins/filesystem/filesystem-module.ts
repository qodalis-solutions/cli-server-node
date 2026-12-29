import { CliModule, ICliCommandProcessor } from '@qodalis/server-abstractions';
import { QD_INSTALLED_PLUGIN } from '@qodalis/server-abstractions';
import { filesystemInstalledPlugin } from './package-info';

/** CLI module that registers the pluggable file storage subsystem. */
export class FileSystemModule extends CliModule {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [QD_INSTALLED_PLUGIN] = filesystemInstalledPlugin;

    name = 'filesystem';
    version = '1.0.0';
    description = 'Provides pluggable file storage with in-memory and OS providers';
    icon = '📁';
    processors: ICliCommandProcessor[] = [];
}
