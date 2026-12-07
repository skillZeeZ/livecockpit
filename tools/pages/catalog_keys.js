'use strict';
/*
 * LiveCockpit install gate: per-car catalog addresses (like IterioDev's vincheck).
 *
 * Every approved car gets its own catalog URL
 *     https://<owner>.github.io/<repo>/c/<key>.json            (short form)
 *     https://<owner>.github.io/<repo>/c/<key>/catalog.json    (same catalog, for stores that want that name)
 * with key = the first 60 bits of HMAC-SHA256(CATALOG_PEPPER, 'livecockpit-catalog-v1:' + approval code), written
 * as 12 characters of an unambiguous base32 alphabet (no 0/o, 1/l) so it is easy to type on the iDrive.
 * 60 bits cannot be guessed against a web server (about 10^18 possibilities).
 * The approval code is public (allowlist/vehicles.json); the pepper is not (repository secret CATALOG_PEPPER and a
 * private copy outside the repo), so nobody can derive a car's address from the public list.
 * The packages sit under a second unlisted folder, v1/p/<artifact dir>/, derived from the same pepper.
 */
const crypto = require('crypto');

const KEY_RE = /^[a-km-np-z2-9]{12}$/;
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 symbols, 5 bits each
const CATALOG_DIR = 'c';

function base32(buf, chars) {
    let bits = 0, acc = 0, out = '';
    for (const b of buf) {
        acc = (acc << 8) | b; bits += 8;
        while (bits >= 5 && out.length < chars) { bits -= 5; out += ALPHABET[(acc >> bits) & 31]; }
        acc &= (1 << bits) - 1;
    }
    return out;
}

function normalizePepper(p) {
    const s = String(p || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(s)) throw new Error('CATALOG_PEPPER must be 64 hex digits');
    return Buffer.from(s, 'hex');
}

function catalogKey(pepper, code) {
    const c = String(code || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    if (!/^[0-9A-F]{12}$/.test(c)) throw new Error('not an approval code: ' + code);
    const mac = crypto.createHmac('sha256', normalizePepper(pepper)).update('livecockpit-catalog-v1:' + c).digest();
    return base32(mac.subarray(0, 8), 12);
}

function artifactDir(pepper) {
    return crypto.createHmac('sha256', normalizePepper(pepper)).update('livecockpit-artifacts-v1').digest('hex').slice(0, 32);
}

function pagesBase(repo) {
    const [owner, name] = String(repo || 'skillZeeZ/livecockpit').split('/');
    return 'https://' + owner.toLowerCase() + '.github.io/' + name;
}

function catalogUrl(repo, key) {
    if (!KEY_RE.test(key)) throw new Error('bad catalog key');
    return pagesBase(repo) + '/' + catalogPath(key);
}

function catalogPath(key) {
    if (!KEY_RE.test(key)) throw new Error('bad catalog key');
    return CATALOG_DIR + '/' + key + '.json';
}

function catalogPathLong(key) {
    if (!KEY_RE.test(key)) throw new Error('bad catalog key');
    return CATALOG_DIR + '/' + key + '/catalog.json';
}

function catalogUrlLong(repo, key) {
    return pagesBase(repo) + '/' + catalogPathLong(key);
}

module.exports = { catalogKey, artifactDir, pagesBase, catalogUrl, catalogUrlLong, catalogPath, catalogPathLong, normalizePepper, KEY_RE, CATALOG_DIR };
