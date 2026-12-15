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
 *   LC_HU_FILE  cutouts.json on the car      (default: found on the car, the OAP slot whose package is livecockpit)
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { MASK_VIDEO_SHADERS_CPP } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
const { parseConfig, defaultSymbols, DEFAULT_CUTOUTS, DEFAULT_SOFT, MAX_CUTS } = require(path.join(ROOT, 'apps', 'livecockpit', 'mask_cutouts.js'));
const daSymbols = require(path.join(ROOT, 'apps', 'livecockpit', 'da_symbols.js'));
const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas.js'));

const LOCAL_FILE = path.join(__dirname, 'cutouts.local.json');
/* the car's owner's-manual pictures, pulled once per PC (gitignored: BMW's files stay off the repo) */
const ICON_DIR = path.join(__dirname, 'iba-icons');
const icons = new daSymbols.PictureSource({ dir: ICON_DIR });   // KOMBI pictures: apps/livecockpit/da_kombi (tools/da-kombi/extract.js)
function iconsMissing() { return daSymbols.allIconIds().filter((id) => !fs.existsSync(path.join(ICON_DIR, id + '.png'))); }
const HU_HOST = process.env.LC_HU_HOST || '169.254.68.60';
/* the app's data folder on the car: its OAP slot number differs per install, so the shell finds it ($D) */
const HU_DIR_SH = (process.env.LC_HU_FILE
    ? "D='" + path.posix.dirname(process.env.LC_HU_FILE) + "'"
    : 'D=$(dirname "$(grep -l \'"name": *"livecockpit"\' /var/opt/public/oap/oap_*/source/package.json 2>/dev/null | head -1)")/../data')
    + ' && [ -d "$D" ] || { echo "LiveCockpit-Datenordner nicht gefunden" >&2; exit 3; }; ';
const HU_FILE = process.env.LC_HU_FILE ? path.posix.basename(process.env.LC_HU_FILE) : 'cutouts.json';
const HU_LOG = 'livecockpit.log';
const HU_SCENARIO = 'da-scenario.json';
const at = (name) => '"$D/' + name + '"';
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
    return { version: 1, soft: DEFAULT_SOFT, cutouts: DEFAULT_CUTOUTS.map((c) => Object.assign({}, c)), symbols: defaultSymbols() };
}

/* Normalised text as the app reads it (refuses anything the app would drop). */
function normalise(body) {
    const cfg = parseConfig(body);
    return JSON.stringify({ version: 1, soft: cfg.soft, cutouts: cfg.cutouts, symbols: cfg.symbols }, null, 2) + '\n';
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
    const r = await ssh(HU_DIR_SH + 'cat > ' + at(HU_FILE + '.tmp') + ' && mv ' + at(HU_FILE + '.tmp') + ' ' + at(HU_FILE) + ' && echo pushed', job.text, 15000);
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
            const scenarios = {};
            Object.keys(daSymbols.SCENARIOS).forEach((k) => { scenarios[k] = daSymbols.SCENARIOS[k].label; });
            json(res, 200, { shaders: maskShaders(), maxCuts: MAX_CUTS, host: HU_HOST, file: HU_FILE, key: keyPath() ? path.basename(keyPath()) : '',
                symbols: daSymbols.SYMBOLS, scenarios, iconsMissing: iconsMissing().length, kombi: icons.kombiAvailable() });
        } else if (req.method === 'POST' && url.pathname === '/api/car/icons') {
            /* copies the symbol pictures from the car's owner's manual (tar over ssh) */
            const ids = daSymbols.allIconIds();
            const r = await new Promise((resolve) => {
                const key = keyPath();
                if (!key) { resolve({ ok: false, err: 'kein SSH-Key gefunden' }); return; }
                const p = spawn('ssh', ['-i', key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', 'root@' + HU_HOST,
                    "cd '" + daSymbols.ICON_DIR + "' && tar cf - " + ids.map((id) => id + '.png').join(' ')], { windowsHide: true });
                const chunks = []; let err = '';
                const timer = setTimeout(() => p.kill(), 30000);
                p.stdout.on('data', (d) => chunks.push(d));
                p.stderr.on('data', (d) => { err += d; });
                p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, err: e.message }); });
                p.on('close', () => { clearTimeout(timer); resolve({ ok: true, tar: Buffer.concat(chunks), err: err.trim() }); });
            });
            if (!r.ok) { json(res, 502, r); return; }
            try { fs.mkdirSync(ICON_DIR); } catch (e) { if (e.code !== 'EEXIST') throw e; }
            let n = 0;   // plain ustar: 512-byte header, name @0, octal size @124
            for (let off = 0; off + 512 <= r.tar.length;) {
                const name = r.tar.toString('latin1', off, off + 100).replace(/\0.*$/, '');
                if (!name) break;
                const size = parseInt(r.tar.toString('latin1', off + 124, off + 136).replace(/\0.*$/, '').trim(), 8) || 0;
                const base = path.basename(name);
                if (/^\d{4,10}\.png$/.test(base) && ids.indexOf(base.slice(0, -4)) >= 0) {
                    fs.writeFileSync(path.join(ICON_DIR, base), r.tar.slice(off + 512, off + 512 + size)); n++;
                }
                off += 512 + Math.ceil(size / 512) * 512;
            }
            icons._cache = {};
            json(res, 200, { ok: n > 0, copied: n, missing: iconsMissing(), err: n ? '' : (r.err || 'keine Bilder empfangen') });
        } else if (req.method === 'GET' && url.pathname === '/api/symbol.png') {
            /* the symbol exactly as the app paints it (same da_symbols.js + kit Canvas) */
            const id = url.searchParams.get('id');
            if (!daSymbols.SYMBOLS[id]) { send(res, 404, 'text/plain', 'unknown symbol'); return; }
            const st = daSymbols.scenarioState(url.searchParams.get('scenario'));
            const sz = daSymbols.symbolSize(id, Math.min(240, Math.max(12, Number(url.searchParams.get('size')) || 48)));
            const cv = new Canvas(sz.w, sz.h);
            if (!daSymbols.paintSymbol(cv, id, st, icons)) { res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end(); return; }
            send(res, 200, 'image/png', cv.png());
        } else if (req.method === 'POST' && url.pathname === '/api/car/scenario') {
            const j = JSON.parse((await readBody(req)) || '{}');
            const id = j.scenario;
            let r;
            if (id && daSymbols.SCENARIOS[id]) {
                r = await ssh(HU_DIR_SH + 'cat > ' + at(HU_SCENARIO + '.tmp') + ' && mv ' + at(HU_SCENARIO + '.tmp') + ' ' + at(HU_SCENARIO) + ' && echo ok', JSON.stringify({ scenario: id }) + '\n', 15000);
            } else {
                r = await ssh(HU_DIR_SH + 'rm -f ' + at(HU_SCENARIO) + ' && echo ok', '', 15000);
            }
            json(res, 200, { ok: r.ok && /ok/.test(r.out), err: r.err });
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
            const r = await ssh(HU_DIR_SH + 'cat ' + at(HU_FILE) + " 2>/dev/null || echo '{}'", '', 15000);
            if (!r.ok) { json(res, 502, { ok: false, err: r.err }); return; }
            json(res, 200, { ok: true, config: JSON.parse(normalise(r.out)) });
        } else if (req.method === 'GET' && url.pathname === '/api/car/log') {
            const r = await ssh(HU_DIR_SH + 'tail -n 400 ' + at(HU_LOG) + " | grep -i -E 'cutouts|refused|hostCuts|cluster-render ready|da symbols' | tail -n 30", '', 15000);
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
