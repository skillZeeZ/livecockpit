#!/usr/bin/env node
'use strict';
/*
 * Build the GitHub Pages site that carries LiveCockpit's per-car catalogs (install gate, see catalog_keys.js).
 *
 *   CATALOG_PEPPER=<64 hex> node tools/pages/build_pages.js --packages <dir> --out <dir> [--repo owner/name]
 *
 * <packages dir> holds what release.yml builds: catalog.json (Schema 2) plus every *.tgz / *.png it names.
 * Output:
 *   index.html                                   neutral landing page, lists nothing
 *   v1/p/<artifact dir>/<sha256[:16]>/<package>  unlisted; content-addressed, because every release
 *                                                rebuilds the tgz with new bytes under the same name and
 *                                                Pages caches files ~10 min: a fixed URL could serve the
 *                                                old bytes against the new catalog ("does not match catalog")
 *   v1/p/<artifact dir>/<icons>
 *   c/<key>.json and c/<key>/catalog.json        one per approved car (short and long form) in allowlist/vehicles.json
 * Nothing that reveals a key is printed: the Actions log of a public repository is public.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { catalogKey, catalogPath, catalogPathLong, artifactDir, pagesBase } = require('./catalog_keys');

const ROOT = path.resolve(__dirname, '..', '..');

function arg(name, def) {
    const i = process.argv.indexOf('--' + name);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function build(opts) {
    const pepper = opts.pepper;
    const pkgDir = opts.packages;
    const out = opts.out;
    const repo = opts.repo || 'skillZeeZ/livecockpit';
    const list = opts.list || JSON.parse(fs.readFileSync(path.join(ROOT, 'allowlist', 'vehicles.json'), 'utf8'));
    const base = pagesBase(repo);

    fs.rmSync(out, { recursive: true, force: true });
    const artRel = 'v1/p/' + artifactDir(pepper);
    const artOut = path.join(out, artRel);
    fs.mkdirSync(artOut, { recursive: true });

    const body = catalogBody(pkgDir, artOut, artRel, base);
    // channel "test" (release.yml channel=test): only cars marked so in allowlist/vehicles.json get that set
    const testBody = opts.packagesTest ? catalogBody(opts.packagesTest, artOut, artRel, base) : body;

    let cars = 0;
    let testCars = 0;
    for (const v of list.vehicles || []) {
        const key = catalogKey(pepper, v.code);
        const isTest = v.channel === 'test';
        for (const rel of [catalogPath(key), catalogPathLong(key)]) {
            const file = path.join(out, ...rel.split('/'));
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, isTest ? testBody : body);
        }
        cars++;
        if (isTest) testCars++;
    }
    const componentCount = JSON.parse(body).components.length;
    return finishSite(out, repo, { cars, testCars, components: componentCount });
}

// Built along with the other natives but not offered: mgu-render ("Renderer") belongs to the MGU Store, which installs and
// updates it from its own source on every car. Our older copy only showed up as a second "Renderer", "not installable".
const NOT_SERVED = ['mgu-render'];

// one package set -> its catalog body; the packages are copied content-addressed under artRel
function catalogBody(pkgDir, artOut, artRel, base) {
    const catalog = JSON.parse(fs.readFileSync(path.join(pkgDir, 'catalog.json'), 'utf8'));
    if (!catalog || catalog.schema !== 2 || !Array.isArray(catalog.components)) throw new Error('catalog.json is not Schema 2');
    const components = catalog.components.filter((c) => NOT_SERVED.indexOf(c.id) < 0).map((c) => {
        const a = c.artifact || {};
        const src = path.join(pkgDir, a.name || '');
        if (!a.name || !fs.existsSync(src)) throw new Error('package missing for ' + c.id + ': ' + a.name);
        const size = fs.statSync(src).size;
        const digest = sha256(src);
        if (a.size !== undefined && a.size !== size) throw new Error('size mismatch for ' + a.name);
        if (a.sha256 && a.sha256 !== digest) throw new Error('sha256 mismatch for ' + a.name);
        const sub = digest.slice(0, 16);
        fs.mkdirSync(path.join(artOut, sub), { recursive: true });
        fs.copyFileSync(src, path.join(artOut, sub, a.name));
        const next = Object.assign({}, c, { artifact: Object.assign({}, a, { size, sha256: digest, url: base + '/' + artRel + '/' + sub + '/' + a.name }) });
        if (c.icon && !/^https:/.test(c.icon)) {
            const iconSrc = path.join(pkgDir, c.icon);
            if (fs.existsSync(iconSrc)) {
                fs.copyFileSync(iconSrc, path.join(artOut, c.icon));
                next.icon = base + '/' + artRel + '/' + c.icon;
            } else {
                delete next.icon;
                delete next.iconSha256;
            }
        }
        return next;
    });
    return JSON.stringify({ schema: 2, components }, null, 1) + '\n';
}

function finishSite(out, repo, result) {
    fs.writeFileSync(path.join(out, 'index.html'), [
        '<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
        '<title>LiveCockpit</title><meta name="robots" content="noindex"></head>',
        '<body style="font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;line-height:1.5">',
        '<h1>LiveCockpit</h1><p>Installation nur mit persönlicher Katalog-Adresse für freigegebene Fahrzeuge.</p>',
        '<p><a href="https://github.com/' + repo + '">Quellcode (GPL-3.0)</a></p></body></html>', '',
    ].join('\n'));
    fs.writeFileSync(path.join(out, '.nojekyll'), '');
    fs.writeFileSync(path.join(out, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
    return result;
}

if (require.main === module) {
    try {
        const r = build({
            pepper: process.env.CATALOG_PEPPER,
            packages: arg('packages', path.join(ROOT, 'dist')),
            out: arg('out', path.join(ROOT, '_site')),
            repo: arg('repo', process.env.GITHUB_REPOSITORY || 'skillZeeZ/livecockpit'),
            packagesTest: arg('packages-test', null),
        });
        process.stdout.write('pages: ' + r.components + ' packages, ' + r.cars + ' approved cars (' + r.testCars + ' on the test channel)\n');
    } catch (e) {
        process.stderr.write('build_pages: ' + e.message + '\n');
        process.exit(1);
    }
}

module.exports = { build };
