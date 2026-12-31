/** The ranges the store download refuses, one test line per range (the common list of all three servers): each range's first and last address is private, the address just outside is not. */
import { describe, expect, it } from 'vitest';
import { isPrivateAddress } from '../../plugins/admin/services/server-plugin-marketplace';

const V4: Array<[string, string, string, string]> = [
    ['0/8', '0.0.0.0', '0.255.255.255', '1.0.0.1'], ['10/8', '10.0.0.0', '10.255.255.255', '11.0.0.1'], ['100.64/10', '100.64.0.0', '100.127.255.255', '100.128.0.1'],
    ['127/8', '127.0.0.1', '127.255.255.255', '128.0.0.1'], ['169.254/16', '169.254.0.0', '169.254.255.255', '169.255.0.1'], ['172.16/12', '172.16.0.0', '172.31.255.255', '172.32.0.1'],
    ['192.0.0/24', '192.0.0.0', '192.0.0.255', '192.0.3.1'], ['192.0.2/24', '192.0.2.0', '192.0.2.255', '192.0.3.1'], ['192.88.99/24', '192.88.99.0', '192.88.99.255', '192.88.100.1'],
    ['192.168/16', '192.168.0.0', '192.168.255.255', '192.169.0.1'], ['198.18/15', '198.18.0.0', '198.19.255.255', '198.20.0.1'], ['198.51.100/24', '198.51.100.0', '198.51.100.255', '198.51.101.1'],
    ['203.0.113/24', '203.0.113.0', '203.0.113.255', '203.0.114.1'], ['224/4', '224.0.0.0', '239.255.255.255', '223.255.255.1'], ['240/4', '240.0.0.0', '255.255.255.255', '223.255.255.1'],
];
const V6: Array<[string, string[], string]> = [
    ['::', ['::'], '2606:4700::1111'], ['::1', ['::1'], '2606:4700::1111'], ['mapped ::ffff:0:0/96', ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1'], '::ffff:8.8.8.8'],
    ['translated ::ffff:0:0:0/96', ['::ffff:0:127.0.0.1', '::ffff:0:7f00:1', '::ffff:0:a00:1', '::ffff:0:192.168.1.1'], '::ffff:0:8.8.8.8'],
    ['NAT64 64:ff9b::/96', ['64:ff9b::127.0.0.1', '64:ff9b::a00:1'], '64:ff9b::8.8.8.8'], ['NAT64 local 64:ff9b:1::/48', ['64:ff9b:1::1', '64:ff9b:1:ffff::1'], '2606:4700::1111'],
    ['discard 100::/64', ['100::', '100::1', '100:0:0:0:ffff:ffff:ffff:ffff'], '100:0:0:1::1'], ['Teredo 2001::/32', ['2001::1', '2001:0:ffff:ffff::1'], '2001:1::1'],
    ['documentation 2001:db8::/32', ['2001:db8::1', '2001:db8:ffff::1'], '2001:db9::1'], ['6to4 2002::/16 (embedded IPv4 checked)', ['2002:7f00:1::', '2002:a00:1::', '2002:c0a8:101::'], '2002:0808:0808::'],
    ['unique local fc00::/7', ['fc00::1', 'fdff::1'], 'fe00::1'], ['link-local fe80::/10', ['fe80::1', 'febf::1'], '2606:4700::1111'], ['multicast ff00::/8', ['ff00::1', 'ff02::1'], '2606:4700::1111'],
];

describe('private addresses of a store download', () => {
    it.each(V4)('IPv4 %s: both ends refused, the neighbour is not', (_name, first, last, outside) => {
        expect([first, isPrivateAddress(first)]).toEqual([first, true]);
        expect([last, isPrivateAddress(last)]).toEqual([last, true]);
        if (!_name.startsWith('240')) expect([outside, isPrivateAddress(outside)]).toEqual([outside, false]);
    });
    it.each(V6)('IPv6 %s', (_name, inside, outside) => {
        for (const a of inside) expect([a, isPrivateAddress(a)]).toEqual([a, true]);
        expect([outside, isPrivateAddress(outside)]).toEqual([outside, false]);
    });
    it('an embedded address that is public is allowed where the form carries one (mapped, translated, NAT64, 6to4), and what cannot be read is refused', () => {
        for (const a of ['::ffff:8.8.8.8', '::ffff:0:8.8.8.8', '64:ff9b::8.8.8.8', '2002:0808:0808::', '8.8.8.8']) expect([a, isPrivateAddress(a)]).toEqual([a, false]);
        for (const a of ['', 'nope', '1.2.3']) expect([a, isPrivateAddress(a)]).toEqual([a, true]);
    });
});
