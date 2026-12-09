#!/usr/bin/env node
'use strict';
// LiveCockpit Send logs: container, encryption, patchd request, upload, fallbacks.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { LogSender, encrypt, decrypt, container, parseContainer, scrubText } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'log_sender.js'));
const uploadKey = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'log_upload_key.js'));

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const sockPath = (n) => (process.platform === 'win32' ? '\\\\.\\pipe\\lc-logs-' + process.pid + '-' + n : path.join(os.tmpdir(), 'lc-logs-' + process.pid + '-' + n + '.sock'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

test('bundled public key is a 3072-bit RSA key; no private key in the app', () => {
    const k = crypto.createPublicKey(uploadKey.PUBLIC_KEY_PEM);
    assert.strictEqual(k.asymmetricKeyType, 'rsa');
    assert.strictEqual(k.asymmetricKeyDetails.modulusLength, 3072);
    const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'livecockpit', 'log_upload_key.js'), 'utf8');
    assert.ok(!/PRIVATE KEY/.test(src));
});

test('container + encryption round trip; tampering is detected', () => {
    const parts = [{ name: 'a.json', data: Buffer.from('{"x":1}') }, { name: 'b.tar.gz', data: crypto.randomBytes(5000) }];
    const plain = zlib.gzipSync(container({ app: 'livecockpit' }, parts));
    const enc = encrypt(plain, keys.publicKey);
    const back = parseContainer(zlib.gunzipSync(decrypt(enc, keys.privateKey)));
    assert.strictEqual(back.header.app, 'livecockpit');
    assert.deepStrictEqual(back.parts.map((p) => p.name), ['a.json', 'b.tar.gz']);
    assert.ok(back.parts[1].data.equals(parts[1].data));
    enc[enc.length - 1] ^= 1;
    assert.throws(() => decrypt(enc, keys.privateKey));
});

test('scrub: VIN and coordinates', () => {
    const s = scrubText('vin WBA00TEST0FAKE001 at 48.137154, 11.576124 {"lat": 48.1, "lon":11.5}');
    assert.ok(s.indexOf('WBA00TEST0FAKE001') < 0 && s.indexOf('48.137154') < 0 && s.indexOf('11.5}') < 0, s);
});

test('send: patchd bundle + state, encrypted upload, id', async () => {
    const p = sockPath(1);
    const tar = crypto.randomBytes(2000);
    const srv = net.createServer((c) => {
        c.setEncoding('utf8');
        c.on('data', (d) => {
            assert.strictEqual(JSON.parse(d.trim()).cmd, 'cockpit-logs');
            c.write(JSON.stringify({ ev: 'status', state: 'patched' }) + '\n');
            c.write(JSON.stringify({ ev: 'cockpit-logs-reply', ok: true, name: 'lc-logs-x.tar.gz', size: tar.length, data: tar.toString('base64') }) + '\n');
        });
    });
    await new Promise((r) => srv.listen(p, r));
    let posted = null;
    const s = new LogSender({
        publicKeyPem: keys.publicKey, uploadUrl: 'https://example.invalid/upload', appVersion: '9.9.9', sock: p,
        codeOf: () => 'AB0FBC68E2D8', stateOf: () => ({ settings: { a: 1 }, note: 'WBA00TEST0FAKE001' }),
        post: (url, body, headers) => { posted = { url, body, headers }; return Promise.resolve({ id: 'K7Q2M9' }); },
    });
    const st = await s.send();
    srv.close();
    assert.strictEqual(st.state, 'sent');
    assert.strictEqual(st.id, 'K7Q2M9');
    assert.strictEqual(posted.headers['X-LC-Code'], 'AB0FBC68E2D8');
    const back = parseContainer(zlib.gunzipSync(decrypt(posted.body, keys.privateKey)));
    assert.strictEqual(back.header.version, '9.9.9');
    assert.deepStrictEqual(back.parts.map((x) => x.name), ['livecockpit-state.json', 'lc-logs-x.tar.gz']);
    assert.ok(back.parts[1].data.equals(tar));
    assert.ok(back.parts[0].data.toString().indexOf('WBA00TEST0FAKE001') < 0, 'state is scrubbed');
});

test('no patchd: own log file still sent; not configured: failed with reason', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-logs-'));
    fs.writeFileSync(path.join(dir, 'livecockpit.log'), 'line one\n');
    let posted = null;
    const s = new LogSender({
        publicKeyPem: keys.publicKey, uploadUrl: 'https://example.invalid/upload', dataDir: dir, sock: sockPath(2), patchdMs: 500,
        post: (url, body) => { posted = body; return Promise.resolve({ id: 'X' }); },
    });
    assert.strictEqual((await s.send()).state, 'sent');
    const names = parseContainer(zlib.gunzipSync(decrypt(posted, keys.privateKey))).parts.map((x) => x.name);
    assert.deepStrictEqual(names, ['livecockpit-state.json', 'patchd-error.txt', 'livecockpit.log']);
    const n = new LogSender({ publicKeyPem: keys.publicKey, uploadUrl: '' });
    const st = await n.send();
    assert.strictEqual(st.state, 'failed');
    assert.ok(/not set up/.test(st.reason));
});

test('HTTP refusal is not retried without TLS check; a TLS failure is', async () => {
    let calls = [];
    const mk = (first) => new LogSender({
        publicKeyPem: keys.publicKey, uploadUrl: 'https://example.invalid/upload', sock: sockPath(3), patchdMs: 200,
        post: (u, b, h, o) => { calls.push(Boolean(o && o.insecure)); return calls.length === 1 ? Promise.reject(new Error(first)) : Promise.resolve({ id: 'Y' }); },
    });
    assert.strictEqual((await mk('HTTP 403: vehicle not approved').send()).state, 'failed');
    assert.deepStrictEqual(calls, [false]);
    calls = [];
    assert.strictEqual((await mk('unable to get local issuer certificate').send()).state, 'sent');
    assert.deepStrictEqual(calls, [false, true]);
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try { await fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
    }
    if (failed) { console.log(failed + ' log sender test(s) failed.'); process.exit(1); }
    console.log('All ' + tests.length + ' log sender tests passed.');
})();
