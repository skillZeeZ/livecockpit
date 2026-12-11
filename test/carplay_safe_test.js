#!/usr/bin/env node
'use strict';
// LiveCockpit -> patchd: the CarPlay safe area for the menu's turn card & ETA position.
const assert = require('assert');
const net = require('net');
const os = require('os');
const path = require('path');
const { CarplaySafeArea, safeAreaFor } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'carplay_safe.js'));

const { InstallCheck } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'install_check.js'));

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const sockPath = (n) => (process.platform === 'win32' ? '\\\\.\\pipe\\lc-cpsafe-' + process.pid + '-' + n : path.join(os.tmpdir(), 'lc-cpsafe-' + process.pid + '-' + n + '.sock'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('presets: left / right snap at x=816, center narrow; height moves both', () => {
    assert.strictEqual(safeAreaFor('left', 'default'), '800x430+416+138');
    assert.strictEqual(safeAreaFor('right', 'default'), '800x430+417+138');
    assert.strictEqual(safeAreaFor('center', 'default'), '560x488+536+118');
    assert.strictEqual(safeAreaFor('left', 'higher2'), '800x430+416+78');
    assert.strictEqual(safeAreaFor('right', 'lower2'), '800x430+417+198');
    assert.strictEqual(safeAreaFor('bogus', 'bogus'), '800x430+416+138');
    for (const p of ['left', 'right', 'center']) for (const h of ['higher2', 'higher', 'default', 'lower', 'lower2']) {
        const m = /^(\d+)x(\d+)\+(\d+)\+(\d+)$/.exec(safeAreaFor(p, h));
        assert.ok(+m[3] + +m[1] <= 1632 && +m[4] + +m[2] <= 720 && +m[4] >= 0, p + '/' + h);
    }
});

test('sends once after the menu settles, reports the reply', async () => {
    const p = sockPath(1);
    const got = [];
    const srv = net.createServer((c) => {
        c.setEncoding('utf8');
        c.on('data', (d) => {
            const m = JSON.parse(d.trim());
            got.push(m);
            c.write(JSON.stringify({ ev: 'status', state: 'patched' }) + '\n');
            c.write(JSON.stringify({ ev: 'cockpit-safe-reply', ok: true, value: m.value, reapply: true }) + '\n');
        });
    });
    await new Promise((r) => srv.listen(p, r));
    const s = new CarplaySafeArea({ sock: p, settleMs: 40, retryMs: 40 });
    s.request('left', 'default');
    s.request('right', 'default');
    s.request('right', 'lower');
    await wait(250);
    assert.deepStrictEqual(got, [{ cmd: 'cockpit-safe', value: '800x430+417+168' }], 'only the last choice is sent');
    assert.strictEqual(s.status().state, 'applied');
    s.request('right', 'lower');
    await wait(100);
    assert.strictEqual(got.length, 1, 'same value is not sent again');
    s.stop();
    srv.close();
});

test('no patchd: retries, then failed', async () => {
    const s = new CarplaySafeArea({ sock: sockPath(2), settleMs: 5, retryMs: 5 });
    s.request('center', 'default');
    await wait(400);
    assert.strictEqual(s.status().state, 'failed');
    assert.ok(s.status().reason);
    s.stop();
});

test('install check: upstream (0.x) tools are flagged, LiveCockpit builds (2.x) and missing ones are not', () => {
    const mk = (files) => new InstallCheck({ tools: [{ id: 'cluster-render', file: 'cr' }, { id: 'waze-on-cluster', file: 'woc' }],
        readFile: (f) => { if (!(f in files)) throw new Error('ENOENT'); return JSON.stringify({ version: files[f] }); } });
    assert.deepStrictEqual(mk({ cr: '2.9.16', woc: '2.9.11' }).status(0), { ok: true, foreign: [], missing: [] });
    assert.deepStrictEqual(mk({ cr: '0.9.4', woc: '2.9.11' }).status(0).foreign, [{ id: 'cluster-render', version: '0.9.4' }]);
    assert.strictEqual(mk({}).status(0).ok, true, 'no FullView tools installed: nothing to fix here');
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try { await fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
    }
    if (failed) { console.log(failed + ' CarPlay safe-area test(s) failed.'); process.exit(1); }
    console.log('All ' + tests.length + ' CarPlay safe-area tests passed.');
})();
