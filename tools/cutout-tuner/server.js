#!/usr/bin/env node
'use strict';
/*
 * LiveCockpit cutout tuner: a local page (http://127.0.0.1:8765) to place the
 * mask cutouts (M logo, driving-assistant symbols, ...) over photos of the
 * cluster, with the car's own mask shader as the preview, and optionally push
 * them live to the car over SSH (the app re-reads cutouts.json within ~1 s).
 *
 *   node tools/cutout-tuner/server.js [--port 8765]
 *
 * Car access (only for "Live"/"Vom Auto laden"; the page works offline):
 *   LC_HU_HOST  head unit SSH address        (default 169.254.68.60)
 *   LC_HU_KEY   root key (.pem)              (default: first of KEY_CANDIDATES that exists)
 *   LC_HU_FILE  cutouts.json on the car      (default /var/opt/public/oap/oap_12241/data/cutouts.json)
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { MASK_VIDEO_SHADERS_CPP } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
const { parseConfig, DEFAULT_CUTOUTS, DEFAULT_SOFT, MAX_CUTS } = require(path.join(ROOT, 'apps', 'livecockpit', 'mask_cutouts.js'));

const LOCAL_FILE = path.join(__dirname, 'cutouts.local.json');
const HU_HOST = process.env.LC_HU_HOST || '169.254.68.60';
const HU_FILE = process.env.LC_HU_FILE || '/var/opt/public/oap/oap_12241/data/cutouts.json';
const HU_LOG = '/var/opt/public/oap/oap_12241/data/livecockpit.log';
const KEY_CANDIDATES = [
    path.join(os.homedir(), 'Desktop', 'MGU-SSH', 'data', 'assets', '05_SSH_ROOT_KEY.pem'),
    path.join(os.homedir(), 'Downloads', 'MGU', 'ssh', 'data', 'assets', '05_SSH_ROOT_KEY.pem')
];

function argPort() {
    const i = process.argv.indexOf('--port');
    const n = i >= 0 ? Number(process.argv[i + 1]) : 8765;
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8765;
}

function keyPath() {
    if (process.env.LC_HU_KEY) return process.env.LC_HU_KEY;
    return KEY_CANDIDATES.find((k) => fs.existsSync(k)) || '';
}

/* The fragment shaders exactly as cluster-render compiles them (C++ raw strings). */
function maskShaders() {
    const out = {};
    const re = /const char \*const (kMask\w+) = R"\(([\s\S]*?)\)";/g;
    let m;
    while ((m = re.exec(MASK_VIDEO_SHADERS_CPP))) out[m[1]] = m[2];
    return out;
}

function defaultConfig() {
    return { version: 1, soft: DEFAULT_SOFT, cutouts: DEFAULT_CUTOUTS.map((c) => Object.assign({}, c)) };
}

/* Normalised text as the app reads it (refuses anything the app would drop). */
function normalise(body) {
    const cfg = parseConfig(body);
    return JSON.stringify({ version: 1, soft: cfg.soft, cutouts: cfg.cutouts }, null, 2) + '\n';
}

function ssh(remoteCmd, stdinText, timeoutMs) {
    return new Promise((resolve) => {
        const key = keyPath();
        if (!key) { resolve({ ok: false, out: '', err: 'kein SSH-Key gefunden (LC_HU_KEY setzen)' }); return; }
        const args = ['-i', key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new',
            '-o', 'ServerAliveInterval=5', 'root@' + HU_HOST, remoteCmd];
        let out = '', err = '', done = false;
        const p = spawn('ssh', args, { windowsHide: true });
        const timer = setTimeout(() => { if (!done) { done = true; p.kill(); resolve({ ok: false, out, err: err + ' (timeout)' }); } }, timeoutMs || 15000);
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', (d) => { err += d; });
        p.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, out, err: e.message }); } });
        p.on('close', (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: code === 0, out, err: err.trim() }); } });
        p.stdin.end(stdinText || '');
    });
}

/* Pushes are serialised: a newer one waiting replaces an older one. */
let pushing = false;
let pendingPush = null;
function pushToCar(text) {
    return new Promise((resolve) => {
        if (pendingPush) pendingPush.resolve({ ok: true, superseded: true });
        pendingPush = { text, resolve };
        drain();
    });
}
async function drain() {
    if (pushing || !pendingPush) return;
    pushing = true;
    const job = pendingPush;
    pendingPush = null;
    const tmp = HU_FILE + '.tmp';
    const r = await ssh("cat > '" + tmp + "' && mv '" + tmp + "' '" + HU_FILE + "' && echo pushed", job.text, 15000);
    job.resolve({ ok: r.ok && /pushed/.test(r.out), err: r.err });
    pushing = false;
    drain();
}

function send(res, code, type, body) {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
}
function json(res, code, obj) { send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj)); }
function readBody(req) {
    return new Promise((resolve, reject) => {
        let b = '';
        req.on('data', (d) => { b += d; if (b.length > 1e6) { reject(new Error('too large')); req.destroy(); } });
        req.on('end', () => resolve(b));
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
            send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(path.join(__dirname, 'index.html')));
        } else if (req.method === 'GET' && url.pathname === '/api/info') {
            json(res, 200, { shaders: maskShaders(), maxCuts: MAX_CUTS, host: HU_HOST, file: HU_FILE, key: keyPath() ? path.basename(keyPath()) : '' });
        } else if (req.method === 'GET' && url.pathname === '/api/config') {
            let text;
            try { text = normalise(fs.readFileSync(LOCAL_FILE, 'utf8')); } catch (e) { text = JSON.stringify(defaultConfig()); }
            send(res, 200, 'application/json; charset=utf-8', text);
        } else if (req.method === 'POST' && url.pathname === '/api/config') {
            const text = normalise(await readBody(req));
            fs.writeFileSync(LOCAL_FILE, text);
            json(res, 200, { ok: true, file: LOCAL_FILE });
        } else if (req.method === 'POST' && url.pathname === '/api/car/push') {
            const text = normalise(await readBody(req));
            json(res, 200, await pushToCar(text));
        } else if (req.method === 'GET' && url.pathname === '/api/car/pull') {
            const r = await ssh("cat '" + HU_FILE + "' 2>/dev/null || echo '{}'", '', 15000);
            if (!r.ok) { json(res, 502, { ok: false, err: r.err }); return; }
            json(res, 200, { ok: true, config: JSON.parse(normalise(r.out)) });
        } else if (req.method === 'GET' && url.pathname === '/api/car/log') {
            const r = await ssh("tail -n 400 '" + HU_LOG + "' | grep -i -E 'cutouts|refused|hostCuts|cluster-render ready' | tail -n 30", '', 15000);
            json(res, r.ok || r.out ? 200 : 502, { ok: r.ok, out: r.out, err: r.err });
        } else {
            send(res, 404, 'text/plain', 'not found');
        }
    } catch (e) {
        json(res, 400, { ok: false, err: e.message });
    }
});

const port = argPort();
server.listen(port, '127.0.0.1', () => {
    console.log('LiveCockpit cutout tuner: http://127.0.0.1:' + port + '/');
    console.log('  car: root@' + HU_HOST + ' -> ' + HU_FILE + (keyPath() ? '' : '  (kein SSH-Key gefunden, nur offline)'));
});
