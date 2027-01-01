/**
 * Heavy: the hostile-input timing of the data explorer policy's second round at 200,000 characters
 * (`npm run test:heavy`; run before a release). The normal run covers the same calls and shapes at a small size.
 */
import { regressionsTimingSuite } from './data-explorer-regressions-timing';

regressionsTimingSuite(200_000);
