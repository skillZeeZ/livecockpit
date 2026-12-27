#!/usr/bin/env node
'use strict';
// LiveCockpit install gate: per-car catalog addresses on GitHub Pages (tools/pages).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const keys = require(path.join(ROOT, 'tools', 'pages', 'catalog_keys.js'));
const { build } = require(path.join(ROOT, 'tools', 'pages', 'build_pages.js'));

const PEPPER = 'ab'.repeat(32);
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('keys: 12 easy-to-type characters, depend on pepper and code, not derivable from the code alone', () => {
    const k1 = keys.catalogKey(PEPPER, 'AB0F-BC68-E2D8');
    assert.ok(keys.KEY_RE.test(k1));
    assert.strictEqual(k1, keys.catalogKey(PEPPER, 'ab0fbc68e2d8'), 'code format does not matter');
    assert.notStrictEqual(k1, keys.catalogKey('cd'.repeat(32), 'AB0F-BC68-E2D8'), 'other pepper, other key');
    assert.notStrictEqual(k1, keys.catalogKey(PEPPER, '111122223333'));
    assert.ok(!/[01lo]/.test(k1), 'no ambiguous characters');
    assert.throws(() => keys.catalogKey('short', 'AB0F-BC68-E2D8'));
    assert.throws(() => keys.catalogKey(PEPPER, 'WMW00TEST0XYZ0001'));
    assert.strictEqual(keys.catalogUrl('skillZeeZ/livecockpit', k1), 'https://skillzeez.github.io/livecockpit/c/' + k1 + '.json');
    assert.strictEqual(keys.catalogUrlLong('skillZeeZ/livecockpit', k1), 'https://skillzeez.github.io/livecockpit/c/' + k1 + '/catalog.json');
});

test('site: one catalog per approved car, packages under the unlisted folder, absolute URLs, no key in public files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-pages-'));
    const pkg = path.join(tmp, 'pkgs');
    const out = path.join(tmp, 'site');
    fs.mkdirSync(pkg);
    const tgz = Buffer.from('fake package');
    fs.writeFileSync(path.join(pkg, 'livecockpit@9.9.9.tgz'), tgz);
    fs.writeFileSync(path.join(pkg, 'livecockpit.png'), Buffer.from('png'));
    fs.writeFileSync(path.join(pkg, 'catalog.json'), JSON.stringify({ schema: 2, components: [{
        id: 'livecockpit', kind: 'app', version: '9.9.9', icon: 'livecockpit.png',
        artifact: { name: 'livecockpit@9.9.9.tgz', size: tgz.length, sha256: crypto.createHash('sha256').update(tgz).digest('hex'),
            url: 'https://github.com/skillZeeZ/livecockpit/releases/download/v9.9.9/livecockpit@9.9.9.tgz' } },
    // the MGU Store's own tool: built along, never offered (cars showed it as a second, blocked "Renderer")
    { id: 'mgu-render', kind: 'tool', version: '0.6.26', artifact: { name: 'mgu-render@0.6.26.tgz', size: 1, sha256: '0'.repeat(64) } }] }));
    const list = { seq: 3, vehicles: [{ code: 'AB0FBC68E2D8', label: 'Testauto 1' }, { code: '111122223333', label: 'Testauto 2' }] };
    const r = build({ pepper: PEPPER, packages: pkg, out, repo: 'skillZeeZ/livecockpit', list });
    assert.deepStrictEqual(r, { cars: 2, testCars: 0, components: 1 });

    const dirs = fs.readdirSync(path.join(out, 'c')).filter((f) => !/\.json$/.test(f)).sort();
    dirs.forEach((k) => assert.deepStrictEqual(fs.readFileSync(path.join(out, 'c', k + '.json')), fs.readFileSync(path.join(out, 'c', k, 'catalog.json')), 'short and long form are the same catalog'));
    assert.deepStrictEqual(dirs, list.vehicles.map((v) => keys.catalogKey(PEPPER, v.code)).sort());
    const cat = JSON.parse(fs.readFileSync(path.join(out, 'c', dirs[0], 'catalog.json'), 'utf8'));
    const art = keys.pagesBase('skillZeeZ/livecockpit') + '/v1/p/' + keys.artifactDir(PEPPER) + '/';
    assert.strictEqual(cat.schema, 2);
    const sub = cat.components[0].artifact.sha256.slice(0, 16);
    assert.strictEqual(cat.components[0].artifact.url, art + sub + '/livecockpit@9.9.9.tgz', 'package served from Pages (content-addressed), not from a public release');
    assert.strictEqual(cat.components[0].icon, art + 'livecockpit.png');
    assert.ok(fs.existsSync(path.join(out, 'v1', 'p', keys.artifactDir(PEPPER), sub, 'livecockpit@9.9.9.tgz')));

    const pub = ['index.html', 'robots.txt'].map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('\n');
    dirs.forEach((k) => assert.ok(pub.indexOf(k) < 0, 'landing page must not list keys'));
    assert.ok(pub.indexOf(keys.artifactDir(PEPPER)) < 0, 'landing page must not reveal the package folder');

    // revoking a car removes its catalog on the next build
    build({ pepper: PEPPER, packages: pkg, out, repo: 'skillZeeZ/livecockpit', list: { seq: 4, vehicles: [list.vehicles[1]] } });
    const k2 = keys.catalogKey(PEPPER, '111122223333');
    assert.deepStrictEqual(fs.readdirSync(path.join(out, 'c')).sort(), [k2, k2 + '.json'].sort());

    // test channel: only cars marked "channel": "test" get the second package set
    const pkgT = path.join(tmp, 'pkgs-test');
    fs.mkdirSync(pkgT);
    const tgzT = Buffer.from('test package');
    fs.writeFileSync(path.join(pkgT, 'livecockpit@9.9.10.tgz'), tgzT);
    fs.writeFileSync(path.join(pkgT, 'catalog.json'), JSON.stringify({ schema: 2, components: [{
        id: 'livecockpit', kind: 'app', version: '9.9.10',
        artifact: { name: 'livecockpit@9.9.10.tgz', size: tgzT.length, sha256: crypto.createHash('sha256').update(tgzT).digest('hex') } }] }));
    const listT = { seq: 5, vehicles: [{ code: 'AB0FBC68E2D8', label: 'Testauto 1', channel: 'test' }, { code: '111122223333', label: 'Testauto 2' }] };
    const rT = build({ pepper: PEPPER, packages: pkg, packagesTest: pkgT, out, repo: 'skillZeeZ/livecockpit', list: listT });
    assert.deepStrictEqual(rT, { cars: 2, testCars: 1, components: 1 });
    const verOf = (code) => JSON.parse(fs.readFileSync(path.join(out, 'c', keys.catalogKey(PEPPER, code) + '.json'), 'utf8')).components[0].version;
    assert.strictEqual(verOf('AB0FBC68E2D8'), '9.9.10', 'test car gets the test set');
    assert.strictEqual(verOf('111122223333'), '9.9.9', 'other cars keep the stable set');
    build({ pepper: PEPPER, packages: pkg, out, repo: 'skillZeeZ/livecockpit', list: listT });
    assert.strictEqual(verOf('AB0FBC68E2D8'), '9.9.9', 'no test set: test car gets the stable one');

    // a tampered package is refused
    fs.writeFileSync(path.join(pkg, 'livecockpit@9.9.9.tgz'), Buffer.from('other bytes!'));
    assert.throws(() => build({ pepper: PEPPER, packages: pkg, out, list }), /mismatch/);
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('repo: nothing an MGU Store GitHub source could install from', () => {
    assert.ok(!fs.existsSync(path.join(ROOT, 'mgu-repo.json')), 'no mgu-repo.json at the root (repo-tree source would build from source)');
    const rel = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.ok(/gh release create "\$STORE" [^\n]*--draft/.test(rel) && /STORE=packages\n/.test(rel) && /STORE=packages-test;/.test(rel), 'packages go to a draft release (packages / packages-test)');
    assert.ok(!/gh release (create|upload) "\$TAG" "\$\{ASSETS/.test(rel), 'no assets on public versioned releases');
    assert.ok(!/gh release (create|upload) catalog /.test(rel), 'no public floating catalog release');
    const pages = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
    assert.ok(/secrets\.CATALOG_PEPPER/.test(pages));
    assert.ok(!/catalog-url [^<]/.test(pages) && !/echo[^\n]*\$\{?CATALOG_PEPPER/.test(pages), 'workflow never prints the pepper or addresses');
    const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    assert.ok(/catalog-pepper/.test(ignore), '.gitignore keeps a stray pepper file out');
});

let failed = 0;
for (const [name, fn] of tests) {
    try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
}
if (failed) { console.log(failed + ' install gate test(s) failed.'); process.exit(1); }
console.log('All ' + tests.length + ' install gate tests passed.');
