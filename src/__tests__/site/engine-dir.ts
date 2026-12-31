import { createRequire } from 'module';
import { dirname, join } from 'path';

/**
 * The folder of the installed `@qodalis/site-engine` package (the one the site plugin uses, from npm): its `themes/` and `vectors/` are what the tests read, so CI needs no sibling checkout.
 * `package.json` is an exported path of the package.
 */
export const ENGINE_DIR = dirname(createRequire(join(__dirname, '..', '..', '..', 'plugins', 'site', 'package.json')).resolve('@qodalis/site-engine/package.json'));
