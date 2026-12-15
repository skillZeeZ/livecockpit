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
/* LiveCockpit's own speed read-out (digits, km/h, the kinked rule), painted by the built app
 * (dist/, run build.py) with the car's fonts and the car's LiveCockpit settings; both pulled
 * once per PC into gitignored files (BMW's fonts stay off the repo). */
const FONT_DIR = path.join(__dirname, 'fonts');
const CAR_SETTINGS = path.join(__dirname, 'car-settings.local.json');
const DIST_JS = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
const CAR_FONT_DIRS = ['/var/opt/cluster-render/fonts', '/mnt/dataro/dataro2/hmi/common/font'];
const CAR_FONTS = ['BMWTARG.ttf', 'BMWTALG.ttf'];
let speedR = null;
function fontsPresent() { return CAR_FONTS.every((n) => fs.existsSync(path.join(FONT_DIR, n))); }
function speedSettings() {
    const out = {};
    for (const d of require(path.join(ROOT, 'apps', 'livecockpit', 'app.json')).settings || []) if (d.key) out[d.key] = d.default;
    try { Object.assign(out, JSON.parse(fs.readFileSync(CAR_SETTINGS, 'utf8'))); } catch (e) { /* app defaults */ }
    return out;
}
function dropSpeedRenderer() {
    speedR = null;   // bmw_font keeps the font it found: load the app afresh
    for (const k of Object.keys(require.cache)) if (k.startsWith(DIST_JS)) delete require.cache[k];
}
function renderSpeed(kmh, mode) {
    if (!fs.existsSync(path.join(DIST_JS, 'overlay_renderer.js'))) return { err: 'dist fehlt: erst build.py laufen lassen' };
    if (!speedR) {
        if (fontsPresent()) process.env.BMW_FONT_DIR = FONT_DIR;
        const { EventEmitter } = require('events');
        const { OverlayRenderer } = require(path.join(DIST_JS, 'overlay_renderer.js'));
        const { resolveUnits } = require(path.join(DIST_JS, 'units.js'));
        // cluster-render stand-in without GPU text: the digits land in the layer's own canvas
        class CR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.hostCuts = 6; this.renderState = true; }
            connect() { this.emit('ready'); } close() {}
            image() { return this._n++; } effect() { return this._n++; } pixels() { return true; }
            set() {} drop() {} uniform() {} host() {} unhost() {}
        }
        const dataDir = path.join(os.tmpdir(), 'lc-tuner-speed');
        try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) { /* exists */ }
        const silent = { info() {}, warn() {}, error() {}, debug() {} };
        const r = new OverlayRenderer({ ClusterRender: CR, allowPanel: true, dataDir, log: silent });
        r.connect(); r.cr.emit('hosting', 'map', { state: 'live' });
        speedR = { r, resolveUnits, t: 1000 };
    }
    const { r, resolveUnits } = speedR;
    const settings = speedSettings();
    const model = { units: resolveUnits(settings, { distUnit: 'km' }),   // unitSystem 'auto': the car reports km
        profile: { kind: 'ice', isPhev: false, isCold: false },
        telemetry: { speedKmh: kmh, gear: 0, driveMode: mode }, efficiency: {} };
    for (let i = 0; i < 40; i++) { speedR.t += 100; r.render(model, settings, speedR.t); }   // let the digit/rule animations settle
    const l = r.layers.speed;
    if (!l || !l.visible || !l.cv) return { err: 'Geschwindigkeit ist in den Einstellungen aus' };
    return { rect: l.rect, png: l.cv.png() };
}
function sshBuf(remoteCmd, timeoutMs) {
    return new Promise((resolve) => {
        const key = keyPath();
        if (!key) { resolve({ ok: false, err: 'kein SSH-Key gefunden' }); return; }
        const p = spawn('ssh', ['-i', key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', 'root@' + HU_HOST, remoteCmd], { windowsHide: true });
        const chunks = []; let err = '';
        const timer = setTimeout(() => p.kill(), timeoutMs || 30000);
        p.stdout.on('data', (d) => chunks.push(d));
        p.stderr.on('data', (d) => { err += d; });
        p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, err: e.message }); });
        p.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, buf: Buffer.concat(chunks), err: err.trim() }); });
    });
}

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
                symbols: daSymbols.SYMBOLS, scenarios, iconsMissing: iconsMissing().length, kombi: icons.kombiAvailable(),
                speed: { fonts: fontsPresent(), settings: fs.existsSync(CAR_SETTINGS), dist: fs.existsSync(path.join(DIST_JS, 'overlay_renderer.js')) } });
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
            const grey = Math.min(100, Math.max(10, Number(url.searchParams.get('grey')) || 100)) / 100;
            if (!daSymbols.paintSymbol(cv, id, st, icons, { grey })) { res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end(); return; }
            send(res, 200, 'image/png', cv.png());
        } else if (req.method === 'GET' && url.pathname === '/api/speed.png') {
            /* LiveCockpit's speed read-out as the app paints it; its place on the cluster in X-Rect */
            const kmh = Math.min(400, Math.max(0, Number(url.searchParams.get('kmh')) || 0));
            const mode = String(url.searchParams.get('mode') || 'comfort').replace(/[^a-z_]/g, '');
            let out;
            try { out = renderSpeed(kmh, mode); } catch (e) { console.error('speed preview:', e.stack); dropSpeedRenderer(); out = { err: e.message }; }
            if (out.err) { res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Err': encodeURIComponent(out.err) }); res.end(); return; }
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Rect': JSON.stringify(out.rect) });
            res.end(out.png);
        } else if (req.method === 'POST' && url.pathname === '/api/car/speed-setup') {
            /* the car's fonts and LiveCockpit settings, so the preview matches the cluster */
            const got = [];
            for (const n of CAR_FONTS) {
                const r = await sshBuf(CAR_FONT_DIRS.map((d) => "[ -f '" + d + '/' + n + "' ] && exec cat '" + d + '/' + n + "'; ").join('') + 'exit 4');
                if (r.ok && r.buf.length > 1000 && r.buf.readUInt32BE(0) === 0x00010000) {
                    fs.mkdirSync(FONT_DIR, { recursive: true });
                    fs.writeFileSync(path.join(FONT_DIR, n), r.buf); got.push(n);
                }
            }
            const st = await sshBuf(HU_DIR_SH + 'cat ' + at('settings.json'));
            let settingsOk = false;
            try { const j = JSON.parse(st.buf.toString('utf8')); if (j && typeof j === 'object') { fs.writeFileSync(CAR_SETTINGS, JSON.stringify(j, null, 1)); settingsOk = true; } } catch (e) { /* none */ }
            dropSpeedRenderer();
            json(res, 200, { ok: got.length === CAR_FONTS.length || settingsOk, fonts: got, settings: settingsOk, err: got.length || settingsOk ? '' : (st.err || 'nichts empfangen') });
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
        } else if (req.method === 'GET' && url.pathname === '/api/car/mode') {
            /* the car's drive mode as the app last logged it (0.1.44+) */
            const r = await ssh(HU_DIR_SH + 'grep "drive mode: " ' + at(HU_LOG) + ' | tail -n 1', '', 10000);
            const m = /drive mode: ([a-z_]+)/.exec(r.out || '');
            json(res, 200, { ok: !!m, mode: m ? m[1] : null });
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
