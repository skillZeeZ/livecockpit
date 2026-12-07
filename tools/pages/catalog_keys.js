'use strict';
/*
 * LiveCockpit install gate: per-car catalog addresses (like IterioDev's vincheck).
 *
 * Every approved car gets its own catalog URL
 *     https://<owner>.github.io/<repo>/v1/catalog/<key>/catalog.json
 * with key = HMAC-SHA256(CATALOG_PEPPER, 'livecockpit-catalog-v1:' + approval code), 64 hex digits.
 * The approval code is public (allowlist/vehicles.json); the pepper is not (repository secret CATALOG_PEPPER and a
 * private copy outside the repo), so nobody can derive a car's address from the public list.
 * The packages sit under a second unlisted folder, v1/p/<artifact dir>/, derived from the same pepper.
 */
const crypto = require('crypto');

const KEY_RE = /^[0-9a-f]{64}$/;

function normalizePepper(p) {
    const s = String(p || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(s)) throw new Error('CATALOG_PEPPER must be 64 hex digits');
    return Buffer.from(s, 'hex');
}

function catalogKey(pepper, code) {
    const c = String(code || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    if (!/^[0-9A-F]{12}$/.test(c)) throw new Error('not an approval code: ' + code);
    return crypto.createHmac('sha256', normalizePepper(pepper)).update('livecockpit-catalog-v1:' + c).digest('hex');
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
    return pagesBase(repo) + '/v1/catalog/' + key + '/catalog.json';
}

module.exports = { catalogKey, artifactDir, pagesBase, catalogUrl, normalizePepper, KEY_RE };
