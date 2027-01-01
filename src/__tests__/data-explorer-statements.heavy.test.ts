/**
 * Heavy: the hostile-input timing of the data explorer policy for the workbench at 200,000 characters
 * (`npm run test:heavy`; run before a release). The normal run covers the same calls and shapes at a small size.
 */
import { statementsTimingSuite } from './data-explorer-statements-timing';

statementsTimingSuite(200_000);
