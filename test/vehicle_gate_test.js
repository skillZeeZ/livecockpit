'use strict';
/* test/vehicle_gate_test.js - LiveCockpit vehicle approval (apps/livecockpit/vehicle_gate.js). */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'apps', 'livecockpit');
const G = require(path.join(APP, 'vehicle_gate.js'));

const VIN_A = 'WBA00000000000001';   // made-up test VINs (valid format, not real cars)
const VIN_B = 'WBA00000000000002';

function keyPair() {
    return crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
}
function signList(privPem, seq, vins, extra) {
    const payload = Object.assign({ app: 'livecockpit', v: 1, seq, issued: '2026-12-07T00:00:00Z',
        vehicles: vins.map((v) => ({ code: G.codeFromVin(v), label: 't' })) }, extra || {});
    const buf = Buffer.from(JSON.stringify(payload));
    return { payload: buf.toString('base64'), sig: crypto.createSign('SHA256').update(buf).sign(privPem).toString('base64') };
}
function fakeLink(vin, ecu) {
    return {
        available: true,
        calls: [],
        physical(target, sid, data) {
            this.calls.push(target);
            assert.strictEqual(sid, 0x22, 'gate must only read (22)');
            assert.deepStrictEqual(data, [0xF1, 0x90], 'gate must only ask F1 90');
            if (target !== ecu) return Promise.reject(new Error('no answer'));
            return Promise.resolve([0x62, 0xF1, 0x90].concat(Array.from(Buffer.from(vin, 'ascii'))));
        },
    };
}
const manualTimers = () => { const q = []; return { q, setTimeout: (fn, ms) => { const t = { fn, ms }; q.push(t); return t; }, clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); } }; };
const tick = () => new Promise((r) => setImmediate(r));
const fakeUplink = () => function fakeLookup() {};
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-gate-'));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('approval code: deterministic, 12 hex, VIN never in it, invalid VIN rejected', () => {
    const c = G.codeFromVin(VIN_A);
    assert.ok(/^[0-9A-F]{12}$/.test(c));
    assert.strictEqual(G.codeFromVin(VIN_A.toLowerCase()), c);
    assert.notStrictEqual(G.codeFromVin(VIN_B), c);
    assert.strictEqual(G.codeFromVin('WBA0000000000000I'), null, 'I is not a VIN character');
    assert.strictEqual(G.codeFromVin('SHORT'), null);
    assert.strictEqual(G.formatCode(c), c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8));
    assert.strictEqual(G.normalizeCode(G.formatCode(c).toLowerCase()), c);
});

test('signature: valid list verifies; tampered, foreign-key, wrong-app and garbage lists are rejected', () => {
    const k = keyPair(), other = keyPair();
    const good = signList(k.privateKey, 3, [VIN_A]);
    const v = G.verifySignedList(good, k.publicKey);
    assert.ok(v && v.seq === 3 && v.codes.has(G.codeFromVin(VIN_A)));
    const tampered = { payload: Buffer.from(Buffer.from(good.payload, 'base64').toString().replace('"seq":3', '"seq":9')).toString('base64'), sig: good.sig };
    assert.strictEqual(G.verifySignedList(tampered, k.publicKey), null);
    assert.strictEqual(G.verifySignedList(signList(other.privateKey, 3, [VIN_A]), k.publicKey), null);
    assert.strictEqual(G.verifySignedList(signList(k.privateKey, 3, [VIN_A], { app: 'other' }), k.publicKey), null);
    assert.strictEqual(G.verifySignedList({ payload: 'x', sig: 'y' }, k.publicKey), null);
    assert.strictEqual(G.verifySignedList(null, k.publicKey), null);
});

test('approved car: bundled list + VIN read over read-only UDS -> approved, code cached', async () => {
    const k = keyPair(), dir = tmpDir(), tm = manualTimers();
    const link = fakeLink(VIN_A, 0x12);
    const g = new G.VehicleGate({ dataDir: dir, publicKeyPem: k.publicKey, urls: [], bundled: signList(k.privateKey, 1, [VIN_A]),
        linkOf: () => link, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout });
    assert.strictEqual(g.state, 'checking', 'no code before the VIN is read');
    assert.strictEqual(g.isApproved(), false);
    g.start();
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(g.state, 'approved');
    assert.deepStrictEqual(link.calls.slice(0, 3), [0x40, 0x10, 0x12], 'units asked in order until one answers');
    const cache = JSON.parse(fs.readFileSync(path.join(dir, G.STATE_FILE), 'utf8'));
    assert.strictEqual(cache.code, G.codeFromVin(VIN_A));
    assert.ok(!JSON.stringify(cache).includes(VIN_A), 'the VIN is never stored');
    g.stop();
});

test('unknown car: blocked and shows its approval code; VIN retried when UDS is not up yet', async () => {
    const k = keyPair(), tm = manualTimers();
    let link = null;
    const g = new G.VehicleGate({ dataDir: tmpDir(), publicKeyPem: k.publicKey, urls: [], bundled: signList(k.privateKey, 1, [VIN_A]),
        linkOf: () => link, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout });
    g.start();
    await tick();
    assert.strictEqual(g.state, 'checking');
    const retry = tm.q.find((t) => t.ms === 10000);
    assert.ok(retry, 'VIN read retried after 10 s');
    link = fakeLink(VIN_B, 0x40);
    tm.clearTimeout(retry); retry.fn();
    for (let i = 0; i < 6; i++) await tick();
    assert.strictEqual(g.state, 'blocked');
    assert.strictEqual(g.status().code, G.formatCode(G.codeFromVin(VIN_B)));
    g.stop();
});

test('online approval, revocation, anti-rollback and offline cache', async () => {
    const k = keyPair(), dir = tmpDir(), tm = manualTimers();
    let served = signList(k.privateKey, 2, [VIN_A, VIN_B]);
    let fail = false;
    const fetchJson = () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve(served));
    const mk = () => new G.VehicleGate({ dataDir: dir, publicKeyPem: k.publicKey, urls: ['https://example.invalid/a'],
        bundled: signList(k.privateKey, 1, [VIN_A]), linkOf: () => fakeLink(VIN_B, 0x40), fetchJson, lookupOf: fakeUplink,
        setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout });
    const g = mk();
    g.start();
    for (let i = 0; i < 6; i++) await tick();
    assert.strictEqual(g.state, 'blocked', 'B is not on the bundled list');
    await g.refresh();
    assert.strictEqual(g.state, 'approved', 'B approved online');
    assert.strictEqual(g.status().seq, 2);

    served = signList(k.privateKey, 3, [VIN_A]);               // revoke B
    await g.refresh();
    assert.strictEqual(g.state, 'blocked', 'revoked online');

    served = signList(k.privateKey, 2, [VIN_A, VIN_B]);        // replay the older list that still had B
    await g.refresh();
    assert.strictEqual(g.state, 'blocked', 'older list (seq 2 < 3) must not re-approve');
    g.stop();

    fail = true;                                                // restart without internet: cache keeps the revocation
    const g2 = mk();
    assert.strictEqual(g2.status().seq, 3, 'cached list seq 3 wins over the bundled seq 1');
    g2.start();
    for (let i = 0; i < 6; i++) await tick();
    await g2.refresh();
    assert.strictEqual(g2.state, 'blocked');
    assert.strictEqual(g2.status().lastFetchOk, false);
    assert.ok(tm.q.some((t) => t.ms === 15 * 60 * 1000), 'offline: retried in 15 min');
    g2.stop();
});

test('approved car keeps working offline from its cache (no bundled list)', async () => {
    const k = keyPair(), dir = tmpDir(), tm = manualTimers();
    const opts = (fetchJson) => ({ dataDir: dir, publicKeyPem: k.publicKey, urls: ['https://example.invalid/a'], bundled: null,
        linkOf: () => fakeLink(VIN_A, 0x10), fetchJson, lookupOf: fakeUplink, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout });
    const g = new G.VehicleGate(opts(() => Promise.resolve(signList(k.privateKey, 5, [VIN_A]))));
    g.start(); for (let i = 0; i < 6; i++) await tick(); await g.refresh();
    assert.strictEqual(g.state, 'approved'); g.stop();
    const g2 = new G.VehicleGate(opts(() => Promise.reject(new Error('offline'))));
    assert.strictEqual(g2.state, 'approved', 'cached code + cached list: approved right at start, before UDS');
    g2.stop();
});

test('bad online list (wrong key) is ignored; TLS fallback tries insecure only after strict', async () => {
    const k = keyPair(), evil = keyPair(), tm = manualTimers();
    const seen = [];
    const g = new G.VehicleGate({ dataDir: tmpDir(), publicKeyPem: k.publicKey, urls: ['u1'], bundled: signList(k.privateKey, 1, [VIN_A]),
        linkOf: () => fakeLink(VIN_B, 0x40), setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout, lookupOf: fakeUplink,
        fetchJson: (u, o) => { seen.push(o.insecure); return o.insecure ? Promise.resolve(signList(evil.privateKey, 99, [VIN_B])) : Promise.reject(new Error('cert')); } });
    g.start(); for (let i = 0; i < 6; i++) await tick();
    await g.refresh();
    assert.deepStrictEqual(seen, [false, true]);
    assert.strictEqual(g.state, 'blocked', 'a list signed with another key never approves');
    assert.strictEqual(g.status().seq, 1);
    g.stop();
});

test('uplink: no uplink.json -> no lookup and no fetch; with a lease -> lookup through its DNS servers', async () => {
    const dir = tmpDir();
    assert.strictEqual(G.uplinkLookup(dir), null, 'offline: no uplink.json');
    let fetched = 0;
    const k = keyPair(), tm = manualTimers();
    const g = new G.VehicleGate({ dataDir: dir, publicKeyPem: k.publicKey, urls: ['u1'], bundled: signList(k.privateKey, 1, [VIN_A]),
        linkOf: () => null, setTimeout: tm.setTimeout, clearTimeout: tm.clearTimeout,
        fetchJson: () => { fetched++; return Promise.resolve(signList(k.privateKey, 2, [VIN_A])); } });
    await g.refresh();
    assert.strictEqual(fetched, 0, 'no lease: nothing fetched');
    assert.strictEqual(g.status().lastFetchOk, false);
    assert.ok(/no uplink/.test(g.status().lastError));
    fs.writeFileSync(path.join(dir, 'uplink.json'), JSON.stringify({ interface: 'vethuplink', ip: '172.20.10.2', prefix: 28, router: '172.20.10.1', dns: ['172.20.10.1'] }));
    const lk = G.uplinkLookup(dir);
    assert.strictEqual(typeof lk, 'function', 'lease: lookup through its DNS');
    let seenLookup = null;
    g.fetchJson = (u, o) => { seenLookup = o.lookup; fetched++; return Promise.resolve(signList(k.privateKey, 2, [VIN_A])); };
    await g.refresh();
    assert.strictEqual(fetched, 1);
    assert.strictEqual(typeof seenLookup, 'function', 'the request uses the uplink lookup');
    assert.strictEqual(g.status().seq, 2);
    g.stop();
});

test('bypass (bench/tests only) approves without a car', () => {
    const g = new G.VehicleGate({ bypass: true });
    assert.strictEqual(g.isApproved(), true);
    assert.strictEqual(g.state, 'bypass');
});

test('committed allowlist: signed with the key in gate_key.js, seq matches vehicles.json, labels have no VIN', () => {
    const key = require(path.join(APP, 'gate_key.js'));
    const bundled = require(path.join(APP, 'gate_allowlist.js'));
    const v = G.verifySignedList(bundled, key.PUBLIC_KEY_PEM);
    assert.ok(v, 'gate_allowlist.js must verify');
    const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'allowlist', 'vehicles.json'), 'utf8'));
    assert.strictEqual(v.seq, list.seq, 'run: node tools/gate/gate.js sign');
    const signedFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'allowlist', 'allowlist.signed.json'), 'utf8'));
    assert.strictEqual(signedFile.payload, bundled.payload);
    list.vehicles.forEach((x) => assert.ok(!/[A-HJ-NPR-Z0-9]{17}/i.test(x.label || ''), 'label must not hold a VIN'));
    assert.ok(Array.isArray(key.URLS) && key.URLS.every((u) => /^https:\/\//.test(u)));
});

test('main.js routes every draw call through the gate', () => {
    const src = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
    const draws = src.split('\n').filter((l) => /renderer\.render[A-Za-z]*\(/.test(l));
    assert.ok(draws.length >= 3);
    draws.forEach((d) => assert.ok(/gatedValues\(\)/.test(d), 'draw call not gated: ' + d));
    assert.ok(/bypass: process\.env\.LIVECOCKPIT_GATE === 'off'/.test(src));
});

test('VIN request passes the kit read-only filter; a write would not', () => {
    const { check } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'readonly-diag.js'));
    G.VIN_ECUS.forEach((ecu) => check(ecu, 0x22, [0xF1, 0x90], false));
    assert.throws(() => check(0x40, 0x2E, [0xF1, 0x90, 0x00], false), /not allowed/);
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log('PASS ' + t.name); } catch (e) { failed++; console.log('FAIL ' + t.name + '\n  ' + (e && e.stack || e)); }
    }
    if (failed) { console.log(failed + ' vehicle gate test(s) failed.'); process.exit(1); }
    console.log('All ' + tests.length + ' vehicle gate tests passed.');
})();
