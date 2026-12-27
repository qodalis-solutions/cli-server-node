import { dataExplorerPluginEntry } from '@qodalis/cli-server-plugin-data-explorer';
import type { CliBuilder } from '@qodalis/cli-server-node';

/**
 * Mounts the data explorer's own plugin entry in the demo. Besides the rules every source follows, the entry keeps the
 * saved queries and publishes the store the Console's routes read; without it the Console says the server has no store.
 * Its `savedQueries` setting stays `auto`: a JSON file in the plugin's data directory, or a table of a database when
 * the `database` setting names one.
 */
export function addDemoDataExplorerPlugin(builder: CliBuilder): void {
    builder.addPlugin(dataExplorerPluginEntry);
}
