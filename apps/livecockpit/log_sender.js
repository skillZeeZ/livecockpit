'use strict';
// LiveCockpit "Send logs": one encrypted bundle for the developer.
//
// 1. waze-on-cluster's patchd (root) collects and scrubs the logs of the tools and apps LiveCockpit works with
//    ({"cmd":"cockpit-logs"}, see native/patchd_cockpit_logs.js) and answers with a .tar.gz.
// 2. LiveCockpit adds its own state (versions, settings, approval code, renderer summary) and its log file when
//    patchd cannot help (waze-on-cluster missing or too old).
// 3. The bundle is encrypted here (AES-256-GCM, key wrapped with RSA-OAEP for log_upload_key.PUBLIC_KEY_PEM) and
//    sent to the log receiver. The receiver keeps only ciphertext; the answer is a short upload id for the user.
//
// Container (before encryption): "LCLOG1\n" + JSON header line + parts, header.parts = [{name, size}] in order.
// Encrypted file: "LCENC1\n" + u16be wrapped-key length + wrapped key + 12-byte IV + 16-byte tag + ciphertext.
// Node 8 on the car: no optional chaining, https.request(options, cb) only.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const zlib = require('zlib');

const SOCK = process.env.WOC_PATCH_SOCK || '/dev/shm/waze-on-cluster/patch.sock';
const PATCHD_MS = 240000;
const UPLOAD_MS = 120000;
const MAX_BUNDLE = 14 * 1024 * 1024;

function container(header, parts) {
    const h = Object.assign({}, header, { parts: parts.map((p) => ({ name: p.name, size: p.data.length })) });
    return Buffer.concat([Buffer.from('LCLOG1\n' + JSON.stringify(h) + '\n', 'utf8')].concat(parts.map((p) => p.data)));
}

function parseContainer(buf) {
    const magic = 'LCLOG1\n';
    if (buf.slice(0, magic.length).toString('utf8') !== magic) throw new Error('not a LiveCockpit log container');
    const nl = buf.indexOf(10, magic.length);
    const header = JSON.parse(buf.slice(magic.length, nl).toString('utf8'));
    let off = nl + 1;
    const parts = header.parts.map((p) => { const d = buf.slice(off, off + p.size); off += p.size; return { name: p.name, data: d }; });
    return { header, parts };
}

function encrypt(plain, publicKeyPem) {
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(plain), c.final()]);
    const tag = c.getAuthTag();
    const wrapped = crypto.publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, key);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(wrapped.length, 0);
    return Buffer.concat([Buffer.from('LCENC1\n', 'utf8'), len, wrapped, iv, tag, body]);
}

function decrypt(enc, privateKeyPem) {
    const magic = 'LCENC1\n';
    if (enc.slice(0, magic.length).toString('utf8') !== magic) throw new Error('not a LiveCockpit encrypted bundle');
    let off = magic.length;
    const wl = enc.readUInt16BE(off); off += 2;
    const key = crypto.privateDecrypt({ key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, enc.slice(off, off + wl)); off += wl;
    const iv = enc.slice(off, off + 12); off += 12;
    const tag = enc.slice(off, off + 16); off += 16;
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc.slice(off)), d.final()]);
}

// VIN-like strings and GPS coordinates out of what the app adds itself (patchd scrubs its part)
function scrubText(s) {
    return String(s)
        .replace(/\b[A-HJ-NPR-Z0-9]{3}[A-HJ-NPR-Z0-9]{6}[A-HJ-NPR-Z0-9]{8}\b/g, '<vin>')
        .replace(/(-?\d{1,3}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})/g, '<lat>,<lon>')
        .replace(/("(?:lat|lon|lng|latitude|longitude)"\s*:\s*)-?\d+(\.\d+)?/gi, '$1null');
}

function askPatchd(sockPath, ms) {
    return new Promise((resolve, reject) => {
        let buf = '';
        let done = false;
        const s = net.connect(sockPath);
        const finish = (err, v) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            try { s.destroy(); } catch (e) { /* ignore */ }
            if (err) reject(err); else resolve(v);
        };
        const t = setTimeout(() => finish(new Error('waze-on-cluster did not answer (too old?)')), ms);
        s.setEncoding('utf8');
        s.on('connect', () => s.write(JSON.stringify({ cmd: 'cockpit-logs' }) + '\n'));
        s.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (line.indexOf('"cockpit-logs-reply"') < 0) continue;
                let m = null;
                try { m = JSON.parse(line); } catch (e) { continue; }
                if (m.ok && m.data) finish(null, { name: m.name, data: Buffer.from(m.data, 'base64') });
                else finish(new Error(m.reason || 'refused'));
                return;
            }
            if (buf.length > 24 * 1024 * 1024) finish(new Error('reply too large'));
        });
        s.on('error', (e) => finish(new Error(e.code === 'ENOENT' ? 'waze-on-cluster not installed' : (e.code || e.message))));
        s.on('close', () => finish(new Error('patchd closed the connection')));
    });
}

function httpsPost(url, body, headers, opts) {
    const https = require('https');
    return new Promise((resolve, reject) => {
        const reqOpts = Object.assign({}, require('url').parse(url), {
            method: 'POST',
            headers: Object.assign({ 'User-Agent': 'livecockpit', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length }, headers),
            rejectUnauthorized: !(opts && opts.insecure),
        });
        if (opts && typeof opts.lookup === 'function') reqOpts.lookup = opts.lookup;
        const req = https.request(reqOpts, (res) => {
            const chunks = [];
            res.on('data', (c) => { if (chunks.length < 64) chunks.push(c); });
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode + (text ? ': ' + text.slice(0, 120) : ''))); return; }
                try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('bad answer')); }
            });
        });
        req.setTimeout(UPLOAD_MS, () => { req.abort(); reject(new Error('timeout')); });
        req.on('error', reject);
        req.end(body);
    });
}

class LogSender {
    /**
     * opts: { log, dataDir, publicKeyPem, uploadUrl, appVersion, codeOf: () => approval code | null,
     *         stateOf: () => object (settings, status), lookupOf: () => net lookup | null, sock, post, now }
     */
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info() {}, warn() {} };
        this.dataDir = o.dataDir || null;
        this.publicKeyPem = o.publicKeyPem;
        this.uploadUrl = o.uploadUrl || '';
        this.appVersion = o.appVersion || '';
        this.codeOf = o.codeOf || (() => null);
        this.stateOf = o.stateOf || (() => ({}));
        this.lookupOf = o.lookupOf || (() => null);
        this.sock = o.sock || SOCK;
        this.post = o.post || httpsPost;
        this.patchdMs = o.patchdMs || PATCHD_MS;
        this.state = 'idle';     // idle | collecting | uploading | sent | failed
        this.id = null;
        this.reason = '';
        this.at = 0;
    }

    status() { return { state: this.state, id: this.id, reason: this.reason, at: this.at }; }

    configured() { return Boolean(this.uploadUrl && this.publicKeyPem); }

    send() {
        if (this.state === 'collecting' || this.state === 'uploading') return Promise.resolve(this.status());
        if (!this.configured()) { this._fail('log receiver not set up yet'); return Promise.resolve(this.status()); }
        this.state = 'collecting';
        this.id = null;
        this.reason = '';
        return this._collect()
            .then((parts) => {
                const code = this.codeOf() || '';
                const header = { app: 'livecockpit', version: this.appVersion, created: new Date().toISOString(), code };
                const plain = zlib.gzipSync(container(header, parts));
                if (plain.length > MAX_BUNDLE) throw new Error('bundle too large');
                const enc = encrypt(plain, this.publicKeyPem);
                this.state = 'uploading';
                return this._upload(enc, code);
            })
            .then((ans) => {
                this.state = 'sent';
                this.id = String(ans && ans.id || '?');
                this.at = Date.now();
                this.log.info('logs sent, id ' + this.id);
                return this.status();
            })
            .catch((e) => { this._fail(e && e.message || String(e)); return this.status(); });
    }

    _fail(why) {
        this.state = 'failed';
        this.reason = String(why);
        this.log.warn('send logs: ' + this.reason);
    }

    _collect() {
        const parts = [];
        let state = {};
        try { state = this.stateOf() || {}; } catch (e) { state = { error: String(e && e.message || e) }; }
        parts.push({ name: 'livecockpit-state.json', data: Buffer.from(scrubText(JSON.stringify(state, null, 1)), 'utf8') });
        return askPatchd(this.sock, this.patchdMs)
            .then((r) => { parts.push({ name: r.name || 'lc-logs.tar.gz', data: r.data }); })
            .catch((e) => {
                // waze-on-cluster missing or too old: at least LiveCockpit's own log
                parts.push({ name: 'patchd-error.txt', data: Buffer.from(String(e && e.message || e) + '\n', 'utf8') });
                if (!this.dataDir) return;
                ['livecockpit.log.1', 'livecockpit.log'].forEach((n) => {
                    try { parts.push({ name: n, data: Buffer.from(scrubText(fs.readFileSync(path.join(this.dataDir, n), 'utf8')), 'utf8') }); } catch (e2) { /* none */ }
                });
            })
            .then(() => {
                // the driver-assistance signal record (da_signal_log.js), always: it maps the cluster symbols
                if (!this.dataDir) return;
                ['da-signals.log.1', 'da-signals.log'].forEach((n) => {
                    try { parts.push({ name: n, data: Buffer.from(scrubText(fs.readFileSync(path.join(this.dataDir, n), 'utf8')), 'utf8') }); } catch (e) { /* none */ }
                });
            })
            .then(() => parts);
    }

    _upload(enc, code) {
        const headers = { 'X-LC-Code': code, 'X-LC-Version': this.appVersion };
        const lookup = this.lookupOf() || undefined;
        return this.post(this.uploadUrl, enc, headers, { lookup })
            // the unit's CA store can be too old for the receiver's certificate; the bundle is encrypted anyway
            .catch((e) => (/^HTTP /.test(e && e.message || '') ? Promise.reject(e) : this.post(this.uploadUrl, enc, headers, { lookup, insecure: true })));
    }
}

module.exports = { LogSender, encrypt, decrypt, container, parseContainer, scrubText };
