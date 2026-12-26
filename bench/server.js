'use strict';
/**
 * bench/server.js - Local desktop preview server for idrive7-cluster-plus (Cluster+).
 * Emulates the cluster-render Unix socket protocol and streams RGBA layers to bench/ui.html over SSE.
 *
 *   node bench/server.js
 *   PORT=18078 node bench/server.js
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, fork } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const BUILD_SCRIPT = path.join(ROOT_DIR, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'tools', 'build.py');
const visible = require(path.join(ROOT_DIR, 'shared', 'visible'));

const APP_ID = 'livecockpit';
const HTTP_PORT = Number(process.env.PORT || 8078);
/* Emulator: BENCH_HOST 0.0.0.0 makes it reachable in the network (then BENCH_PASS is required);
 * BENCH_PASS: password for every request (HTTP Basic, any user name). */
const HTTP_HOST = process.env.BENCH_HOST || '127.0.0.1';
const BENCH_PASS = process.env.BENCH_PASS || '';
const { MASK_VIDEO_SHADERS_CPP } = require(path.join(ROOT_DIR, 'native', 'fullview-patch.js'));
const maps = require('./maps_emulator');
/* The owner's own copy of BMW's typeface, outside the repo (never commit or ship it): BMW_FONT_DIR, else
 * ../livecockpit-backups/bmw-font. With it the central display and the app's cluster and HUD texts look as in
 * the car; without it they fall back to Segoe UI / the bundled font. */
const FONT_DIR = process.env.BMW_FONT_DIR || path.resolve(ROOT_DIR, '..', 'livecockpit-backups', 'bmw-font');
const FONT_FILES = { '/font/bmw-light.ttf': 'BMWTALG.ttf', '/font/bmw-regular.ttf': 'BMWTARG.ttf' };
/** the font file goes only to this computer and the home network, not through a tunnel or proxy */
function atHome(req) {
    if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers.forwarded) return false;
    const h = String(req.headers.host || '').replace(/:\d+$/, '');
    return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(h);
}
const IPC_SOCK = process.env.BENCH_SOCK || (
    process.platform === 'win32'
        ? ('\\\\.\\pipe\\id7-cockpit-plus-bench-' + process.pid)
        : path.join(os.tmpdir(), 'id7-cockpit-plus-bench-' + process.pid + '.sock')
);
let latestHmi = null;
const STAGE_DIR = path.join(ROOT_DIR, 'dist', APP_ID);
/* The app's RHMI description as the car loads it, with one language's strings resolved */
function hmiDescription(lang) {
    const base = path.join(STAGE_DIR, 'rhmiData');
    const ui = JSON.parse(fs.readFileSync(path.join(base, 'uiDescription', 'uiDescription.json'), 'utf8'));
    const pick = /^[a-z]{2}_[A-Z]{2}$/.test(lang || '') ? lang : 'de_DE';
    let strings = {};
    for (const l of [pick, 'en_US']) {
        try { strings = JSON.parse(fs.readFileSync(path.join(base, 'strings', l + '.json'), 'utf8')); break; } catch (e) { /* next */ }
    }
    return { containers: ui.containers, strings, lang: pick };
}
/* patchd's socket (waze-on-cluster patch.sock), emulated: LiveCockpit's FullView safe area lands here */
const PATCH_SOCK = process.platform === 'win32'
    ? ('\\\\.\\pipe\\livecockpit-bench-patch-' + process.pid)
    : path.join(os.tmpdir(), 'livecockpit-bench-patch-' + process.pid + '.sock');
let cockpitSafe = '800x430+416+138';
const MAX_LAYERS_PER_CONN = Number(process.env.BENCH_LAYER_CAP || 24);
const MAX_PIXEL_MEMORY = 16 * 1024 * 1024;
const DISPLAY_TARGETS = {
    hud: { w: 800, h: 480 },
    panel: { w: 1920, h: 720 },
    map: { w: 1088, h: 480 },
};

const activeLayers = new Map();
const eventStreams = new Set();
let connCounter = 1;
let workerProc = null;
let latestStatusText = '';
let latestSettings = null;
let latestTelemetry = null;
let activeHost = null;
let bezelFeatherPx = 168;
let rpcErrorCount = 0;

function emitLog(level, message) {
    console.log('[bench] ' + (level !== 'info' ? level.toUpperCase() + ' ' : '') + message);
    pushSse({ t: 'log', level, ts: Date.now(), text: message });
}

function pushSse(eventObj, targetStream) {
    const frame = 'data: ' + JSON.stringify(eventObj) + '\n\n';
    if (targetStream) {
        try { targetStream.write(frame); } catch (e) { /* disconnected */ }
        return;
    }
    eventStreams.forEach((stream) => {
        try { stream.write(frame); } catch (e) { /* disconnected */ }
    });
}

function allocatedBytes() {
    let bytes = 0;
    activeLayers.forEach((layer) => {
        if (layer.pixels) bytes += layer.pixels.length * 2;
    });
    return bytes;
}

function serializeScene() {
    const list = [];
    activeLayers.forEach((l, id) => {
        list.push({
            key: id,
            conn: l.connId,
            ref: l.ref,
            target: l.target,
            klass: l.klass,
            kind: l.kind,
            z: l.z,
            x: l.x,
            y: l.y,
            w: l.w,
            h: l.h,
            iw: l.iw,
            ih: l.ih,
            visible: l.visible,
            contend: l.contend,
        });
    });
    return list;
}

function sendSocketEvent(socket, msg) {
    const jsonBuf = Buffer.from(JSON.stringify(msg), 'utf8');
    const pkt = Buffer.alloc(5 + jsonBuf.length);
    pkt.writeUInt32LE(jsonBuf.length + 1, 0);
    pkt[4] = 0x4a;
    jsonBuf.copy(pkt, 5);
    try { socket.write(pkt); } catch (e) { /* closed */ }
}

const ipcServer = net.createServer((socket) => {
    const connId = connCounter++;
    let rxBuf = Buffer.alloc(0);

    function sendError(op, ref, reason) {
        rpcErrorCount++;
        emitLog('error', 'refused ' + op + ' ref=' + ref + ': ' + reason);
        sendSocketEvent(socket, { ev: 'error', op, ref, reason });
    }

    function handleCommand(payload) {
        let cmd;
        try { cmd = JSON.parse(payload.toString('utf8')); } catch (e) { rpcErrorCount++; return; }

        if (cmd.op === 'hello') {
            /* host_mask / host_cuts as LiveCockpit's cluster-render 2.9.x: the app sends its FullView mask */
            sendSocketEvent(socket, { ev: 'hello', backend: 'bench', targets: 'hud panel map', host_layers: 1, host_edge: 1,
                host_mask: 1, host_cuts: 6, proto: 1 });
        } else if (cmd.op === 'layer') {
            let ownedCount = 0;
            activeLayers.forEach((l) => { if (l.connId === connId) ownedCount++; });
            if (ownedCount >= MAX_LAYERS_PER_CONN) {
                return sendError('layer', cmd.ref, 'layer cap exceeded (' + MAX_LAYERS_PER_CONN + ')');
            }
            const isImage = !cmd.kind || cmd.kind === 'image';
            const iw = cmd.iw || cmd.w || 1;
            const ih = cmd.ih || cmd.h || 1;
            if (isImage && allocatedBytes() + iw * ih * 8 > MAX_PIXEL_MEMORY) {
                return sendError('layer', cmd.ref, 'pixel memory cap reached');
            }
            const id = connId + ':' + cmd.ref;
            const entry = {
                key: id,
                connId,
                ref: cmd.ref,
                target: cmd.target || 'hud',
                klass: cmd.class || 'overlay',
                kind: cmd.kind || 'image',
                z: cmd.z || 0,
                x: cmd.x || 0,
                y: cmd.y || 0,
                w: cmd.w || iw,
                h: cmd.h || ih,
                iw,
                ih,
                visible: cmd.visible !== 0,
                contend: cmd.contend !== 0,
                pixels: isImage ? Buffer.alloc(iw * ih * 4) : null,
                initialized: false,
            };
            activeLayers.set(id, entry);
            sendSocketEvent(socket, { ev: 'layer', ref: cmd.ref, state: entry.visible ? 'shown' : 'hidden' });
            pushSse({ t: 'scene', layers: serializeScene(), pixels: allocatedBytes() });
        } else if (cmd.op === 'host') {
            activeHost = {
                into: cmd.into || 'panel',
                target: cmd.target || 'map',
                x: Number(cmd.x) || 0,
                y: Number(cmd.y) || 0,
                w: Number(cmd.w) || 1632,
                h: Number(cmd.h) || 720,
                shown: cmd.shown !== 0,
                mask_mode: Number(cmd.mask_mode) || 0,
                mask_feather: cmd.mask_feather === undefined ? 52 : Number(cmd.mask_feather),
                mask_cuts: String(cmd.mask_cuts || ''),
                mask_cut_soft: cmd.mask_cut_soft === undefined ? 12 : Number(cmd.mask_cut_soft),
            };
            pushSse({ t: 'host', host: activeHost, feather: bezelFeatherPx });
        } else if (cmd.op === 'unhost') {
            if (!cmd.target || (activeHost && activeHost.target === cmd.target)) {
                activeHost = null;
            }
            pushSse({ t: 'host', host: activeHost, feather: bezelFeatherPx });
        } else if (cmd.op === 'uniform') {
            if (cmd.name === 'u_feather') {
                const fv = parseFloat(cmd.v);
                if (isFinite(fv) && fv > 1) {
                    bezelFeatherPx = fv;
                    pushSse({ t: 'host', host: activeHost, feather: bezelFeatherPx });
                }
            }
        } else if (cmd.op === 'bind') {
            // Accepted cleanly by bench simulator
        } else if (cmd.op === 'set') {
            const entry = activeLayers.get(connId + ':' + cmd.ref);
            if (!entry) return sendError('set', cmd.ref, 'unknown layer');
            if (cmd.x !== undefined) entry.x = cmd.x;
            if (cmd.y !== undefined) entry.y = cmd.y;
            if (cmd.w !== undefined) entry.w = cmd.w;
            if (cmd.h !== undefined) entry.h = cmd.h;
            if (cmd.z !== undefined) entry.z = cmd.z;
            if (cmd.visible !== undefined) entry.visible = Boolean(cmd.visible);
            if (cmd.contend !== undefined) entry.contend = Boolean(cmd.contend);
            pushSse({ t: 'scene', layers: serializeScene(), pixels: allocatedBytes() });
        } else if (cmd.op === 'drop') {
            activeLayers.delete(connId + ':' + cmd.ref);
            pushSse({ t: 'scene', layers: serializeScene(), pixels: allocatedBytes() });
        } else if (cmd.op === 'status') {
            sendSocketEvent(socket, { ev: 'status', text: 'bench: ' + activeLayers.size + ' layers, ' + allocatedBytes() + ' bytes' });
        }
    }

    function handleFrame(payload) {
        if (payload.length < 14) return;
        const ref = payload.readUInt32LE(0);
        const rectCount = payload.readUInt16LE(12);
        const entry = activeLayers.get(connId + ':' + ref);
        if (!entry) return sendError('frame', ref, 'unknown layer');
        const rgba = payload.slice(14 + rectCount * 8);
        if (rectCount === 0) {
            if (rgba.length !== entry.pixels.length) return sendError('frame', ref, 'buffer size mismatch');
            rgba.copy(entry.pixels);
            entry.initialized = true;
            pushSse({ t: 'px', key: entry.key, iw: entry.iw, ih: entry.ih, x: 0, y: 0, w: entry.iw, h: entry.ih });
            return;
        }
        let cursor = 0;
        const dirty = [];
        for (let i = 0; i < rectCount; i++) {
            const rx = payload.readUInt16LE(14 + i * 8);
            const ry = payload.readUInt16LE(16 + i * 8);
            const rw = payload.readUInt16LE(18 + i * 8);
            const rh = payload.readUInt16LE(20 + i * 8);
            if (rx + rw > entry.iw || ry + rh > entry.ih) return sendError('frame', ref, 'dirty rect out of bounds');
            for (let row = 0; row < rh; row++) {
                const dstOff = ((ry + row) * entry.iw + rx) * 4;
                rgba.copy(entry.pixels, dstOff, cursor, cursor + rw * 4);
                cursor += rw * 4;
            }
            dirty.push([rx, ry, rw, rh]);
        }
        if (entry.initialized) {
            dirty.forEach((d) => pushSse({ t: 'px', key: entry.key, iw: entry.iw, ih: entry.ih, x: d[0], y: d[1], w: d[2], h: d[3] }));
        } else {
            entry.initialized = true;
            pushSse({ t: 'px', key: entry.key, iw: entry.iw, ih: entry.ih, x: 0, y: 0, w: entry.iw, h: entry.ih });
        }
    }

    socket.on('data', (chunk) => {
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
        while (rxBuf.length >= 5) {
            const frameLen = rxBuf.readUInt32LE(0);
            if (frameLen < 1 || frameLen > 16 * 1024 * 1024) { socket.destroy(); return; }
            if (rxBuf.length < 4 + frameLen) break;
            const kind = rxBuf[4];
            const payload = rxBuf.slice(5, 4 + frameLen);
            rxBuf = rxBuf.slice(4 + frameLen);
            if (kind === 0x4a) handleCommand(payload);
            else if (kind === 0x46) handleFrame(payload);
        }
    });

    socket.on('close', () => {
        let changed = false;
        Array.from(activeLayers.keys()).forEach((k) => {
            if (activeLayers.get(k).connId === connId) {
                activeLayers.delete(k);
                changed = true;
            }
        });
        if (changed) pushSse({ t: 'scene', layers: serializeScene(), pixels: allocatedBytes() });
    });
});

const patchServer = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.length > 65536) { socket.destroy(); return; }
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch (e) { continue; }
            const reply = (o) => { try { socket.write(JSON.stringify(o) + '\n'); } catch (e) { /* closed */ } };
            if (msg.cmd === 'cockpit-safe') {
                const m = /^(\d{3,4})x(\d{3})\+(\d{1,4})\+(\d{1,3})$/.exec(String(msg.value || ''));
                const ok = m && +m[1] >= 320 && +m[2] >= 240 && +m[3] + +m[1] <= 1632 && +m[4] + +m[2] <= 720;
                if (!ok) { reply({ ev: 'cockpit-safe-reply', ok: false, reason: 'safe area must be WxH+X+Y inside 1632x720' }); continue; }
                const again = msg.value !== cockpitSafe;
                cockpitSafe = msg.value;
                emitLog('info', 'patchd (emuliert): sicherer Bereich ' + cockpitSafe + (again ? ', CarPlay neu geplant' : ''));
                reply({ ev: 'cockpit-safe-reply', ok: true, value: cockpitSafe, reapply: again });
                pushSse({ t: 'safe', value: cockpitSafe });
            } else if (msg.cmd === 'cockpit-logs') {
                reply({ ev: 'cockpit-logs-reply', ok: false, reason: 'Emulator: keine Logs vom Auto' });
            } else if (msg.cmd === 'status') {
                reply({ ev: 'status', state: 'patched', panel: 'high', mode: 'avb', res: '1632x720', safe: cockpitSafe, mapurl: 'outdated' });
            } else {
                reply({ ev: 'refused', cmd: msg.cmd, reason: 'Emulator: nicht nachgebildet' });
            }
        }
    });
    socket.on('error', () => {});
});

function findPython() {
    const candidates = process.platform === 'win32'
        ? [
            'python3', 'python', 'py',
            path.join(process.env.LOCALAPPDATA || '', 'Python', 'bin', 'python.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Python', 'bin', 'python3.exe'),
        ]
        : ['python3', 'python'];
    for (let i = 0; i < candidates.length; i++) {
        if (!candidates[i]) continue;
        try {
            const out = execFileSync(candidates[i], ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8').trim();
            if (/Python 3/i.test(out)) return candidates[i];
        } catch (e) { /* try next */ }
    }
    throw new Error('Python 3 not found on PATH; install Python 3 to run bench');
}

function launchWorker() {
    const pyBin = findPython();
    const benchLang = process.env.BENCH_LANG || 'de';
    const buildOut = execFileSync(pyBin, [BUILD_SCRIPT, '--app-root', ROOT_DIR, '--language', benchLang, '--stub-sdk', APP_ID], {
        cwd: ROOT_DIR,
        env: Object.assign({}, process.env, { OAP_STUB_SDK: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    String(buildOut).split('\n').filter(Boolean).forEach((line) => emitLog('info', 'build: ' + line.trim()));

    workerProc = fork(path.join(__dirname, 'run-app.js'), [STAGE_DIR, path.join(ROOT_DIR, 'bench', '.data', APP_ID)], {
        env: Object.assign({}, process.env, {
            COCKPIT_PLUS_SOCKET: IPC_SOCK,
            CLUSTER_METRICS_SOCKET: IPC_SOCK,
            HUD_CLUSTER_SOCKET: IPC_SOCK,
            COCKPIT_PLUS_BENCH: '1',
            CLUSTER_METRICS_BENCH: '1',
            LIVECOCKPIT_GATE: process.env.LIVECOCKPIT_GATE || 'off', // desktop bench: no car, no VIN
            WOC_PATCH_SOCK: PATCH_SOCK,
        }, fs.existsSync(path.join(FONT_DIR, 'BMWTARG.ttf')) ? { BMW_FONT_DIR: FONT_DIR } : {}),
    });
    workerProc.on('message', (msg) => {
        if (!msg) return;
        if (msg.t === 'status') { latestStatusText = msg.s; pushSse({ t: 'status', s: latestStatusText }); }
        else if (msg.t === 'settings') { latestSettings = msg; pushSse(msg); }
        else if (msg.t === 'telemetry') { latestTelemetry = msg.v; pushSse(msg); }
        else if (msg.t === 'log') { emitLog(msg.level || 'info', msg.s); }
        else if (msg.t === 'hmi') { latestHmi = msg; pushSse(msg); }
    });
    workerProc.on('exit', (code) => {
        emitLog(code ? 'error' : 'info', 'worker exited with code ' + code);
        workerProc = null;
    });
}

/** the request's JSON object; anything else (broken, null, an array) counts as {}. Over 256 KiB: refused */
function parseJsonBody(req) {
    return new Promise((resolve, reject) => {
        const parts = [];
        let size = 0;
        req.on('data', (d) => {
            size += d.length;
            if (size > 262144) { reject(Object.assign(new Error('request too large'), { status: 413 })); req.destroy(); return; }
            parts.push(d);
        });
        req.on('end', () => {
            let v = null;
            try { v = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch (e) { /* {} */ }
            resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
        });
        req.on('error', reject);
    });
}
function sendFile(res, file, type, cache) {
    const st = fs.createReadStream(file);
    st.on('open', () => { res.writeHead(200, { 'content-type': type, 'cache-control': cache }); st.pipe(res); });
    st.on('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); });
}

function parseQuery(rawUrl) {
    const q = {};
    const qIdx = rawUrl.indexOf('?');
    if (qIdx < 0) return q;
    const pairs = rawUrl.slice(qIdx + 1).split('&');
    for (let i = 0; i < pairs.length; i++) {
        const eq = pairs[i].indexOf('=');
        if (eq > 0) q[decodeURIComponent(pairs[i].slice(0, eq))] = decodeURIComponent(pairs[i].slice(eq + 1));
    }
    return q;
}

function authorized(req) {
    if (!BENCH_PASS) return true;
    const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!m) return false;
    const txt = Buffer.from(m[1], 'base64').toString('utf8');
    const pass = txt.slice(txt.indexOf(':') + 1);
    const a = Buffer.from(pass), b = Buffer.from(BENCH_PASS);
    return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

/* The car's two mask fragment shaders, exactly as cluster-render compiles them */
function maskShaders() {
    const out = {};
    const re = /const char \*const (kMask\w+) = R"\(([\s\S]*?)\)";/g;
    let m;
    while ((m = re.exec(MASK_VIDEO_SHADERS_CPP))) out[m[1]] = m[2];
    return out;
}

/* the maps page's state after a command, and when the example card or a recording has run out */
let mapsPushed = '';
function pushMaps(always) {
    const v = maps.view(), txt = JSON.stringify(v);
    if (always || txt !== mapsPushed) { mapsPushed = txt; pushSse({ t: 'maps', maps: v }); }
}
setInterval(pushMaps, 1000).unref();

/* one failed request must never take the emulator down */
const httpServer = http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
        emitLog('warn', 'Anfrage ' + req.method + ' ' + req.url.split('?')[0] + ': ' + (e && e.message));
        if (!res.headersSent) { res.writeHead((e && e.status) || 500, { 'content-type': 'application/json' }); res.end('{"error":"request failed"}'); } else res.end();
    });
});
async function handleRequest(req, res) {
    const route = req.url.split('?')[0];
    if (!authorized(req)) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="LiveCockpit Emulator", charset="UTF-8"', 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Passwort nötig');
    }
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (req.method === 'GET' && route === '/') {
        return sendFile(res, path.join(__dirname, 'emulator.html'), 'text/html; charset=utf-8', 'no-store');
    }
    if (req.method === 'GET' && route === '/klassisch') {
        return sendFile(res, path.join(__dirname, 'ui.html'), 'text/html; charset=utf-8', 'no-store');
    }
    if (req.method === 'GET' && ['/idrive.js', '/idrive_look.js', '/idrive_maps.js'].includes(route)) {
        return sendFile(res, path.join(__dirname, route.slice(1)), 'text/javascript; charset=utf-8', 'no-store');
    }
    if (req.method === 'GET' && /^\/maps-previews\/[a-z0-9_-]+\.png$/.test(route)) {
        return sendFile(res, path.join(__dirname, 'maps-previews', path.basename(route)), 'image/png', 'public, max-age=300');
    }
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(FONT_FILES, route)) {
        if (!atHome(req)) { res.writeHead(404); return res.end(); }
        return sendFile(res, path.join(FONT_DIR, FONT_FILES[route]), 'font/ttf', 'private, max-age=3600');
    }
    if (req.method === 'GET' && route === '/icon/livecockpit.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' });
        return fs.createReadStream(path.join(ROOT_DIR, 'apps', APP_ID, 'icon.png')).on('error', () => res.end()).pipe(res);
    }
    if (req.method === 'GET' && route === '/shaders') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(maskShaders()));
    }
    if (req.method === 'GET' && route === '/maps') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(maps.view()));
    }
    if (req.method === 'POST' && route === '/maps') {
        const body = await parseJsonBody(req);
        const r = maps.command(body);
        if (r.ok) pushMaps(true);
        res.writeHead(r.ok ? 200 : 400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(r));
    }
    if (req.method === 'GET' && route.indexOf('/assets/') === 0) {
        const fileName = path.basename(route.slice(8));
        const fullPath = path.join(__dirname, 'assets', fileName);
        if (/^[a-zA-Z0-9_.-]+\.(jpg|jpeg|png)$/.test(fileName) && fs.existsSync(fullPath)) {
            res.writeHead(200, {
                'content-type': /\.png$/i.test(fileName) ? 'image/png' : 'image/jpeg',
                'cache-control': 'public, max-age=300',
            });
            return fs.createReadStream(fullPath).pipe(res);
        }
        res.writeHead(404);
        return res.end();
    }
    if (req.method === 'GET' && route === '/state') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({
            running: Boolean(workerProc),
            status: latestStatusText,
            telemetry: latestTelemetry,
            protocolErrors: rpcErrorCount,
            layerCount: activeLayers.size,
            pixelBytes: allocatedBytes(),
            layers: serializeScene(),
            geometry: visible,
        }));
    }
    if (req.method === 'GET' && route === '/px') {
        const q = parseQuery(req.url);
        const layer = activeLayers.get(q.key);
        const x = Number(q.x), y = Number(q.y), w = Number(q.w), h = Number(q.h);
        if (!layer || !layer.pixels || !(w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= layer.iw && y + h <= layer.ih)) {
            res.writeHead(404);
            return res.end();
        }
        const rectBuf = Buffer.alloc(w * h * 4);
        for (let r = 0; r < h; r++) {
            const srcStart = ((y + r) * layer.iw + x) * 4;
            layer.pixels.copy(rectBuf, r * w * 4, srcStart, srcStart + w * 4);
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
        return res.end(rectBuf);
    }
    if (req.method === 'GET' && route === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        eventStreams.add(res);
        req.on('close', () => eventStreams.delete(res));
        pushSse({ t: 'hello', targets: DISPLAY_TARGETS, geometry: visible }, res);
        pushSse({ t: 'scene', layers: serializeScene(), pixels: allocatedBytes() }, res);
        pushSse({ t: 'host', host: activeHost, feather: bezelFeatherPx }, res);
        pushSse({ t: 'maps', maps: maps.view() }, res);
        pushSse({ t: 'safe', value: cockpitSafe }, res);
        if (latestHmi) pushSse(latestHmi, res);
        activeLayers.forEach((l) => pushSse({ t: 'px', key: l.key, iw: l.iw, ih: l.ih, x: 0, y: 0, w: l.iw, h: l.ih }, res));
        if (latestSettings) pushSse(latestSettings, res);
        if (latestStatusText) pushSse({ t: 'status', s: latestStatusText }, res);
        if (latestTelemetry) pushSse({ t: 'telemetry', v: latestTelemetry }, res);
        return;
    }
    if (req.method === 'POST' && route === '/signals') {
        const body = await parseJsonBody(req);
        if (workerProc) workerProc.send({ t: 'signals', mode: body.mode, values: body.values || {} });
        res.writeHead(204);
        return res.end();
    }
    if (req.method === 'GET' && route === '/hmi') {
        let body = '', code = 200;
        try { body = JSON.stringify(hmiDescription(parseQuery(req.url).lang)); }
        catch (e) { code = 503; body = JSON.stringify({ error: 'no RHMI yet: ' + e.message }); }   // the app is just being built
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(body);
    }
    if (req.method === 'POST' && route === '/hmi') {
        const body = await parseJsonBody(req);
        const a = String(body.a || '');
        if (!['click', 'focus', 'enter', 'back', 'home', 'sync'].includes(a)) { res.writeHead(400); return res.end(); }
        if (workerProc) workerProc.send({ t: 'hmi', a, id: body.id ? String(body.id).slice(0, 64) : undefined, row: body.row, value: body.value });
        res.writeHead(204);
        return res.end();
    }
    if (req.method === 'POST' && route === '/setting') {
        const body = await parseJsonBody(req);
        if (workerProc) workerProc.send({ t: 'set', key: body.key, value: body.value });
        res.writeHead(204);
        return res.end();
    }
    res.writeHead(404);
    res.end();
}

function cleanupSocketPath() {
    if (IPC_SOCK && IPC_SOCK.indexOf('\\\\.\\pipe\\') !== 0) {
        try { fs.unlinkSync(IPC_SOCK); } catch (e) { /* none */ }
    }
}

cleanupSocketPath();
if (PATCH_SOCK.indexOf('\\\\.\\pipe\\') !== 0) { try { fs.unlinkSync(PATCH_SOCK); } catch (e) { /* none */ } }
patchServer.listen(PATCH_SOCK);
ipcServer.listen(IPC_SOCK, () => {
    const loopback = HTTP_HOST === '127.0.0.1' || HTTP_HOST === 'localhost' || HTTP_HOST === '::1';
    if (!loopback && !BENCH_PASS) {
        console.error('[bench] BENCH_HOST=' + HTTP_HOST + ' needs BENCH_PASS (a password), refusing to start');
        process.exit(2);
    }
    httpServer.listen(HTTP_PORT, HTTP_HOST, () => {
        emitLog('info', 'Emulator: http://' + (loopback ? '127.0.0.1' : HTTP_HOST) + ':' + HTTP_PORT + (BENCH_PASS ? ' (mit Passwort)' : '') + ' (sock ' + IPC_SOCK + ')');
        launchWorker();
    });
});

function cleanupAndExit() {
    if (workerProc) workerProc.kill('SIGTERM');
    cleanupSocketPath();
    process.exit(0);
}
process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);
