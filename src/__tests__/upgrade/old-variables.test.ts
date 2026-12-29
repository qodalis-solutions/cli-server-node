import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { OLD_VARIABLES, oldVariablesSet } from '../../upgrade/old-variables';

const fixture = JSON.parse(readFileSync(resolve(__dirname, '..', '..', '..', 'fixtures', 'upgrade', 'old-variables.json'), 'utf8')) as { variables: Array<{ old: string; new: string }>; prefixes: Array<{ old: string; new: string }> };

describe('old variables', () => {
    it('the list compiled into the server is the shared fixture, entry for entry', () => {
        expect(OLD_VARIABLES.map((v) => ({ old: v.old, new: v.new }))).toEqual([...fixture.variables, ...fixture.prefixes]);
    });

    it('every old name is the new one with QCLI_ for QD_', () => {
        for (const v of [...fixture.variables, ...fixture.prefixes]) expect(v.old.replace(/^QCLI_/, 'QD_')).toBe(v.new);
    });

    it('finds the set ones, a prefix entry gives the full variable, empty values do not count', () => {
        expect(oldVariablesSet({})).toEqual([]);
        expect(oldVariablesSet({ QCLI_SECRETS_KEY: 'k', QCLI_DATA_DIR: '' })).toEqual([{ old: 'QCLI_SECRETS_KEY', new: 'QD_SECRETS_KEY' }]);
        expect(oldVariablesSet({ QCLI_FLOW_SECRET_TOKEN: 'x' })).toEqual([{ old: 'QCLI_FLOW_SECRET_TOKEN', new: 'QD_FLOW_SECRET_TOKEN' }]);
        expect(oldVariablesSet({ QD_SECRETS_KEY: 'k' })).toEqual([]);
    });
});
