/** The not-found text of a site or form: three cases (a list, no item, no right to read) and one sort order. */
import { describe, expect, it } from 'vitest';
import { notFoundWithList } from '../../plugins/site/service';

describe('notFoundWithList', () => {
    it('a caller who may read and has items gets the list', () => {
        expect(notFoundWithList('site', 'x', 'sites', [{ id: 'b', name: 'Beta' }, { id: 'a', name: 'Alpha' }])).toBe('site not found: x; sites: Alpha (a), Beta (b)');
    });
    it('a caller who may read and has no item is told there are none', () => {
        expect(notFoundWithList('site', 'x', 'sites', [])).toBe('site not found: x; there are no sites');
    });
    it('a caller who may not read gets nothing more than the name they gave', () => {
        expect(notFoundWithList('site', 'x', 'sites', undefined)).toBe('site not found: x');
    });
    it('sorts by name ordinally (capitals first), ties by id, and prints an entry without a name as its id', () => {
        const items = [
            { id: 'i3', name: 'alpha' },
            { id: 'i2', name: 'Zed' },
            { id: 'i5', name: 'Same' },
            { id: 'i4', name: 'Same' },
            { id: 'i1', name: 'Éclair' },
            { id: 'i0', name: '' },
        ];
        // "" sorts first, then by code unit: Same, Same, Zed, alpha, Éclair
        expect(notFoundWithList('site', 'x', 'sites', items)).toBe('site not found: x; sites: i0, Same (i4), Same (i5), Zed (i2), alpha (i3), Éclair (i1)');
    });
});
