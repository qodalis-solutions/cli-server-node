/**
 * Heavy: the hostile-input timing tables of the data explorer policy at the full bound of 100,000 characters
 * (`npm run test:heavy`; run before a release). The normal run covers the same calls and shapes at a small size.
 */
import { MAX_QUERY_LENGTH } from '../../plugins/data-explorer/data-explorer-policy';
import { round3TimingSuite } from './data-explorer-round3-timing';

round3TimingSuite(MAX_QUERY_LENGTH);
