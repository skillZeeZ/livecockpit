#!/usr/bin/env node
'use strict';
// Google Maps' satellite view in the cluster: the FullView companion's cockpit-fullview-center.service and LiveCockpit's
// side of it. No car, no compositor and no cluster-render here: each is a small stand-in.
const assert = require('assert');
const childProcess = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILES = path.join(ROOT, 'tools', 'cockpit-fullview', 'files');
const pic = require(path.join(FILES, 'center_picture.js'));
const { IviWatch } = require(path.join(FILES, 'ivi_watch.js'));
const M = require(path.join(FILES, 'center_mirror.js'));
const { CenterMirrorLink, REASON_TEXT } = require(path.join(ROOT, 'apps', 'livecockpit', 'center_mirror_link.js'));
const { ClusterRender } = require(path.join(FILES, 'cluster_render_client.js'));

// ./kit/* and the vendored modules, as kit/tools/build.py packs them (see run_tests.js)
const APP = path.join(ROOT, 'apps', 'livecockpit');
const VENDOR = path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps');
const VENDORED = { './cluster_render_client': 'cluster_render_client.js', './redline_hud_nav': 'hud-nav.js', './redline_nav': 'nav.js' };
const Module = require('module');
const load = Module._load;
Module._load = function (req, parent, isMain) {
    if (req.startsWith('./kit/')) return load.call(this, path.join(VENDOR, 'kit', 'runtime', req.slice(6)), parent, isMain);
    if (parent && String(parent.filename).startsWith(APP)) {
        if (VENDORED[req]) return load.call(this, path.join(VENDOR, 'apps', 'redline', VENDORED[req]), parent, isMain);
    }
    return load.call(this, req, parent, isMain);
};

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms) => {
    for (let t = 0; t < (ms || 5000); t += 10) { if (fn()) return; await wait(10); }
    throw new Error('timed out: ' + what);
};
let serial = 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-center-'));
const sockPath = () => (process.platform === 'win32' ? '\\\\.\\pipe\\lc-center-' + process.pid + '-' + (++serial)
    : path.join(tmp, 's' + (++serial)));

const HEAD = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid\n';
const row = (port, st) => '   0: 0000000000000000FFFF0000010011AC:' + port + ' 0000000000000000FFFF0000020011AC:C0DE ' + st +
    ' 00000000:00000000 00:00000000 00000000 13002        0 12345\n';

// ---- the picture ----

test('piece: the part right of the cards, inside the screen whatever the offset', () => {
    assert.deepStrictEqual(pic.pieceFor(1920, 720, 0, 0), { x: 812, y: 310, w: 1088, h: 360 });
    assert.deepStrictEqual(pic.pieceFor(1920, 720, -5000, 5000), { x: 0, y: 360, w: 1088, h: 360 });
    for (const [w, h] of [[1920, 720], [1440, 540], [1280, 480], [800, 480]]) {
        for (const d of [-900, -33, 0, 7, 900]) {
            const p = pic.pieceFor(w, h, d, d);
            assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.w <= w && p.y + p.h <= h, JSON.stringify([w, h, d, p]));
            assert.ok(!(p.x % 2) && !(p.y % 2) && !(p.w % 4) && !(p.h % 4), JSON.stringify(p));
        }
    }
});

test('conversion: BT.601 full range, colours in the right planes', () => {
    const w = 16, h = 16, p = { x: 4, y: 2, w: 8, h: 8 };
    const conv = (r, g, b) => {
        const px = Buffer.from(new ArrayBuffer(w * h * 4));
        for (let i = 0; i < w * h; i++) { px[i * 4] = b; px[i * 4 + 1] = g; px[i * 4 + 2] = r; px[i * 4 + 3] = 255; }
        return pic.toAtlas(new Uint32Array(px.buffer, px.byteOffset, w * h), w, p, Buffer.alloc(8 * 8 * 3 / 2));
    };
    for (const [r, g, b] of [[0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 255, 0], [0, 0, 255], [40, 90, 160]]) {
        const a = conv(r, g, b);
        const want = [0.299 * r + 0.587 * g + 0.114 * b, 128 - 0.1687 * r - 0.3313 * g + 0.5 * b, 128 + 0.5 * r - 0.4187 * g - 0.0813 * b];
        [a[0], a[64], a[68]].forEach((v, i) => assert.ok(Math.abs(v - Math.min(255, want[i])) <= 2, [r, g, b, i, v, want[i]].join(' ')));
    }
});

test('recognition: a plain drawing is flat, noise is not; two samples to switch, a plain screen at once', () => {
    const w = 64, h = 64, a = Buffer.alloc(w * h * 3 / 2, 100);
    assert.strictEqual(pic.look(a, w, h).flat, 1);
    for (let i = 0; i < w * h; i++) a[i] = 90 + (i * 7919 % 23);
    assert.strictEqual(pic.look(a, w, h).flat, 0);
    const s = new M.Satellite();
    assert.deepStrictEqual([0.1, 0.9, 0.1, 0.1, 0.35, 0.45, 0.3, 0.45, 0.45].map((f) => s.feed(f)),
        [false, false, false, true, true, true, true, true, false]);
    s.feed(0); s.feed(0);
    assert.strictEqual(s.on, true);
    assert.strictEqual(s.feed(0.8), false);
});

// ---- the conditions ----

test('port table: only an established connection on our own port counts', () => {
    assert.strictEqual(M.portConnected(HEAD + row('178E', '01'), 6030), true);
    assert.strictEqual(M.portConnected(HEAD + row('178E', '0A') + row('178F', '01'), 6030), false);
    assert.strictEqual(M.portConnected(HEAD, 6030), false);
    assert.strictEqual(M.mainScreenConnected([path.join(tmp, 'none')], 6030), null);
});

test('gate: every condition on its own keeps the picture away', () => {
    const ok = { request: { mode: 'on' }, ready: true, hostFront: true, host: {}, port: true, ivi: 'ready', camera: 0, hudMap: false, inFront: true };
    const g = (o) => M.gate(Object.assign({}, ok, o));
    assert.strictEqual(g({}), '');
    assert.strictEqual(g({ port: null }), '', 'an unreadable port table does not block');
    assert.strictEqual(g({ ivi: 'unsupported' }), '');
    assert.deepStrictEqual([g({ request: null }), g({ ready: false }), g({ hostFront: false }), g({ host: null }), g({ hudMap: true }),
        g({ request: { mode: 'on', reverse: true } }), g({ ivi: 'connecting' }), g({ camera: 0x197 }), g({ port: false }), g({ inFront: false })],
    ['off', 'no_renderer', 'old_renderer', 'no_host', 'hud_map', 'reverse', 'no_compositor', 'camera', 'no_carplay', 'no_carplay']);
});

test('every reason has a menu text, in German too', () => {
    const src = fs.readFileSync(path.join(FILES, 'center_mirror.js'), 'utf8');
    const de = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'de.json'), 'utf8'));
    const used = new Set();
    src.slice(src.indexOf('function gate('), src.indexOf('class Satellite')).replace(/return '([a-z_]+)'/g, (m, r) => { used.add(r); return m; });
    src.replace(/why = '([a-z_]+)'/g, (m, r) => { used.add(r); return m; });
    src.replace(/\? '([a-z_]+)' : '([a-z_]+)'; }/g, (m, a, b) => { used.add(a); used.add(b); return m; });
    ['Last with CarPlay in front'].forEach((x) => assert.ok(de[x], x));
    ['camera', 'grabber', 'refused', 'looking', 'not_satellite', 'starting', 'old_renderer'].forEach((r) => assert.ok(used.has(r), r));
    used.forEach((r) => assert.ok(REASON_TEXT[r], 'no text for ' + r));
    Object.keys(REASON_TEXT).forEach((r) => assert.ok(de[REASON_TEXT[r]], 'no German for ' + REASON_TEXT[r]));
});

// ---- LiveCockpit's side ----

test('request: written once a second, read back by the service, gone when off', () => {
    const link = new CenterMirrorLink({ requestPath: path.join(tmp, 'req.json'), statusPath: path.join(tmp, 'st.json') });
    const f = link.requestPath, now = Date.now();
    link.request({ mode: 'off' }, now);
    assert.ok(!fs.existsSync(f));
    link.request({ mode: 'auto', dx: '-100', dy: 20, reverse: true, front: false }, now);
    assert.deepStrictEqual(M.readRequest(f, Date.now()), { mode: 'auto', dx: -100, dy: 20, reverse: true, front: false });
    assert.strictEqual(M.readRequest(f, Date.now() + 4000), null, 'an old request is none');
    fs.unlinkSync(f);
    link.request({ mode: 'auto', dx: -100, dy: 20, reverse: true, front: false }, now + 500);
    assert.ok(!fs.existsSync(f), 'the same again within a second is not written');
    link.request({ mode: 'auto', dx: -100, dy: 20, front: undefined }, now + 600);
    assert.strictEqual(M.readRequest(f, Date.now()).front, true, 'an unknown screen owner does not block');
    link.request({ mode: undefined }, now + 700);
    assert.ok(!fs.existsSync(f));
    fs.writeFileSync(f, '{"mode":"bogus"}');
    assert.strictEqual(M.readRequest(f, Date.now()), null);
    fs.writeFileSync(f, 'nonsense');
    assert.strictEqual(M.readRequest(f, Date.now()), null);
    fs.unlinkSync(f);

    link.request({ mode: 'on' }, now);
    link.poll(1000);
    assert.strictEqual(link.describe().text, REASON_TEXT.absent);
    const says = (st, at) => { fs.writeFileSync(link.statusPath, JSON.stringify(st)); link.poll(at); const d = link.describe(); return [d.text, d.last, d.fps]; };
    assert.deepStrictEqual(says({ state: 'shown', reason: '', fps: 11.8 }, 1600), ['Shown in the cluster', '', 11.8]);
    assert.ok(link.shown);
    // the menu is open, so CarPlay is not in front: how it went before that
    assert.deepStrictEqual(says({ state: 'waiting', reason: 'no_carplay', last: 'shown', last_fps: 12 }, 2200), [REASON_TEXT.no_carplay, 'Shown in the cluster', 12]);
    assert.deepStrictEqual(says({ state: 'waiting', reason: 'no_carplay', last: 'grabber', last_fps: 12 }, 2800), [REASON_TEXT.no_carplay, REASON_TEXT.grabber, 0]);
    assert.deepStrictEqual(says({ state: 'waiting', reason: 'no_carplay', last: '' }, 3400), [REASON_TEXT.no_carplay, '', 0]);
    link.request({ mode: 'on', possible: false }, now);
    assert.ok(!fs.existsSync(f), 'no place for it: not asked');
    assert.strictEqual(link.describe().text, REASON_TEXT.idle, 'chosen, so not "Off"');
    link.request({ mode: 'off' }, now);
    assert.strictEqual(link.describe().text, 'Off');
});

test('LiveCockpit: asks only with its map layout up, and takes the covered phone map as shown', () => {
    const { OverlayRenderer } = require(path.join(APP, 'overlay_renderer.js'));
    class CR extends EventEmitter {
        constructor() { super(); this.n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; }
        connect() { this.emit('ready'); }
        close() {} image() { return this.n++; } pixels() { return true; } set() {} host() {} unhost() {} drop() {}
    }
    const f = (n) => path.join(tmp, 'app-' + n);
    const link = new CenterMirrorLink({ requestPath: f('req'), statusPath: f('status') });
    const r = new OverlayRenderer({ ClusterRender: CR, allowPanel: true, wazeStatusPath: f('woc'), crStatusPath: f('cr'), nativeZoomPath: f('zoom'),
        phoneGate: true, centerMirror: link });
    const woc = (state, reason) => fs.writeFileSync(f('woc'), JSON.stringify({ state, target: 'panel', reason }));
    let now = 1000;
    const render = (s, t) => {
        r.render({ units: require(path.join(APP, 'units.js')).METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm' }, efficiency: {},
            telemetry: Object.assign({ speedKmh: 60, rpm: 1500, stage: 'D', gear: 5, hudNav: { screenOwner: null } }, t) },
        Object.assign({ enabled: true, mapHostMode: 'fullview_dials', centerMap: 'auto', centerMapX: -50, centerMapY: 0 }, s), now += 600);
        return M.readRequest(f('req'), Date.now());
    };
    r.connect();
    woc('showing');
    render();
    assert.deepStrictEqual(render(), { mode: 'auto', dx: -50, dy: 0, reverse: false, front: true });
    assert.strictEqual(render({}, { stage: 'R' }).reverse, true);
    assert.strictEqual(render({}, { hudNav: { screenOwner: 'NATIVE' } }).front, false);
    assert.strictEqual(render({ centerMap: undefined }), null, 'not chosen: nothing asked');
    assert.strictEqual(render({ mapHostMode: 'native' }), null, 'no place for it with the stock map');
    assert.strictEqual(render({ enabled: false }), null);

    // the two services' files are never written at the same moment: the speed digits (Auto) must not blink
    const auto = { clusterSpeedOverlay: 'auto' };
    const digits = () => { render(auto); return r.lastSummary.showClusterSpeed; };
    r.cr.emit('host', 'map', { into: 'panel' });
    r.cr.emit('hosting', 'map', { state: 'live' });
    assert.strictEqual(digits(), true);
    woc('starting', 'under an alert on the cluster');
    assert.strictEqual(digits(), true, 'covered, our own status not written yet');
    fs.writeFileSync(f('status'), JSON.stringify({ state: 'shown', reason: '' }));
    for (let i = 0; i < 10; i++) assert.strictEqual(digits(), true);
    fs.writeFileSync(f('status'), JSON.stringify({ state: 'waiting', reason: 'camera' }));
    assert.strictEqual(digits(), true, 'ours gone, the phone map not written as shown yet');
    for (let i = 0; i < 5; i++) digits();
    assert.strictEqual(digits(), false, "a real alert of BMW's");
    fs.writeFileSync(f('status'), JSON.stringify({ state: 'shown', reason: '' }));
    for (let i = 0; i < 30; i++) render();
    assert.strictEqual(r.phoneLive, true, 'the layout stays while the centre picture covers the phone map');
    assert.strictEqual(r.lastSummary.panelAllowed, true);
    fs.unlinkSync(f('status'));
    for (let i = 0; i < 30; i++) render();
    assert.strictEqual(r.phoneLive, false, 'the same state without our picture is no phone map');
    r.close();
});

test('CarPlay says who has the centre screen', () => {
    const { NavTracker } = require(path.join(APP, 'nav_tracker.js'));
    const n = new NavTracker();
    const owner = (v) => { n.feedField('carplay', 'onScreenChange', v, 1000); return n.snapshot(2000, 2000).screenOwner; };
    assert.strictEqual(n.snapshot(2000, 2000).screenOwner, null);
    assert.deepStrictEqual([{ screenOwner: 'NATIVE' }, 'PROJECTED', 1, 0, { screenOwner: 1 }, {}, null].map(owner),
        ['NATIVE', 'PROJECTED', 'NATIVE', 'PROJECTED', 'NATIVE', null, null]);
});

// ---- the service, with stand-ins for cluster-render, the compositor and the grabber ----

function rig(over) {
    const r = { t: 1e6, logs: [], sent: [], dir: fs.mkdtempSync(path.join(tmp, 'run')) };
    r.cr = Object.assign(new EventEmitter(), {
        ready: true, hostFront: true, next: 1, frames: 0,
        connect() { r.sent.push(['connect']); }, close() {},
        video(o) { r.sent.push(['video', o]); return this.next++; },
        set(ref, o) { r.sent.push(['set', ref, o]); }, drop(ref) { r.sent.push(['drop', ref]); },
        frame() { this.frames++; return true; },
    });
    r.ivi = Object.assign(new EventEmitter(), { state: 'off', camera: 0, screen: null, start() { this.state = 'ready'; }, stop() { this.state = 'off'; } });
    r.grab = Object.assign(new EventEmitter(), { fps: 0, starts: [], start(f) { this.fps = f; this.starts.push(f); }, stop() { this.fps = 0; } });
    r.table = path.join(r.dir, 'tcp');
    r.req = path.join(r.dir, 'req.json');
    r.woc = path.join(r.dir, 'woc.json');
    r.port = (on) => fs.writeFileSync(r.table, HEAD + (on ? row('178E', '01') : ''));
    r.ask = (o) => { fs.writeFileSync(r.req, JSON.stringify(o)); fs.utimesSync(r.req, r.t / 1000, r.t / 1000); };
    r.want = { mode: 'auto' };
    r.m = new M.CenterMirror(Object.assign({ cr: r.cr, ivi: r.ivi, grab: r.grab, requestFile: r.req, runDir: r.dir, wocStatus: r.woc,
        tcpTables: [r.table], now: () => r.t, log: (x) => r.logs.push(x) }, over));
    // sat: a picture full of detail with plain cards on the left; otherwise a plain one
    const frame = (sat) => {
        const b = Buffer.from(new ArrayBuffer(1920 * 720 * 4)), px = new Uint32Array(b.buffer);
        for (let i = 0; i < px.length; i++) px[i] = sat && i % 1920 > 780 ? ((i * 2654435761) >>> 8) & 0x3f3f3f : 0x808080;
        return b;
    };
    r.pics = { sat: frame(true), map: frame(false) };
    r.tick = (ms) => { r.t += ms || 200; if (r.want) r.ask(r.want); r.m.tick(); };
    r.frame = (kind) => { r.tick(500); r.grab.emit('frame', r.pics[kind]); r.m.tick(); };
    r.host = (o) => r.cr.emit('host', 'map', Object.assign({ into: 'panel', target: 'map', x: 0, y: 0, w: 1632, h: 720, shown: 1 }, o));
    r.ops = (op) => r.sent.filter((s) => s[0] === op);
    r.status = () => JSON.parse(fs.readFileSync(path.join(r.dir, 'status.json'), 'utf8'));
    r.port(true);
    return r;
}

test('nothing asked for: no connection, no grab', () => {
    const r = rig();
    r.want = null;
    r.tick(); r.tick(); r.tick();
    assert.deepStrictEqual([r.sent, r.grab.starts, r.m.why], [[], [], 'off']);
});

test('auto: looks once a second, shows from the second satellite picture on, back to the phone map at once', () => {
    const r = rig();
    r.host();
    r.tick();
    assert.deepStrictEqual(r.grab.starts, [1]);
    r.frame('map');
    assert.strictEqual(r.m.why, 'not_satellite');
    r.want = { mode: 'auto', dx: -800, dy: 50 };      // judged where it always is, not where the driver moved the piece to
    r.frame('sat');
    assert.strictEqual(r.ops('video').length, 0);
    r.frame('sat');
    r.frame('sat');
    assert.deepStrictEqual(r.grab.starts, [1, 12]);
    const v = r.ops('video');
    assert.strictEqual(v.length, 1);
    assert.deepStrictEqual([v[0][1].hosted, v[0][1].z, v[0][1].vw, v[0][1].vh, v[0][1].w, v[0][1].h, v[0][1].always_packed, v[0][1].contend],
        ['map', 1, 1088, 360, 1632, 720, 1, false]);
    assert.strictEqual(r.m.why, '');
    r.tick(1100);
    assert.strictEqual(r.status().state, 'shown');
    r.frame('map');
    assert.strictEqual(r.m.why, 'not_satellite');
    assert.deepStrictEqual(r.ops('set').pop()[2], { visible: false });
    assert.strictEqual(r.grab.fps, 1);
    r.tick(5200);
    assert.strictEqual(r.ops('drop').length, 1, 'its place on the display is given back');
});

test('on: any CarPlay picture, away with the camera, the reverse gear, the phone, the host and the request', () => {
    const r = rig();
    r.want = { mode: 'on' };
    r.host();
    const show = () => { r.tick(); r.frame('map'); assert.strictEqual(r.m.why, ''); assert.ok(r.m.visible); };
    const away = (why) => {
        assert.strictEqual(r.m.why, why);
        assert.ok(!r.m.visible);
        assert.strictEqual(r.grab.fps, 0);
        const n = r.cr.frames;
        r.grab.emit('frame', r.pics.map);
        assert.strictEqual(r.cr.frames, n, 'a picture still on its way is not shown: ' + why);
    };
    show();
    r.ivi.camera = 0x19d; r.ivi.emit('change'); away('camera');
    r.ivi.camera = 0; r.ivi.emit('change'); show();
    r.want = { mode: 'on', reverse: true }; r.tick(); away('reverse');
    r.want = { mode: 'on' }; show();
    r.port(false); r.tick(); away('no_carplay');
    r.port(true); show();
    r.want = { mode: 'on', front: false }; r.tick(); away('no_carplay'); r.tick();
    assert.strictEqual(r.m.ref, 0, 'the menu that turns the HUD map on is open: its place is free');
    r.port(false); r.tick(); r.port(true); r.tick();
    assert.notStrictEqual(r.m.why, 'no_carplay', 'the phone picture back after it was gone: CarPlay has the screen again');
    r.want = { mode: 'on' }; show();
    r.host({ shown: 0 }); away('no_host');
    r.host(); show();
    r.cr.emit('host', 'map', { into: '' }); away('no_host');
    r.host(); show();
    fs.writeFileSync(r.woc, '{"hud":1}'); r.tick(); away('hud_map'); r.tick();
    assert.strictEqual(r.m.ref, 0, 'the HUD map gets the place at once');
    fs.unlinkSync(r.woc); show();
    r.want = null; r.tick(4000); away('off');
});

test('refused by cluster-render: dropped, tried again after half a minute', () => {
    const r = rig();
    r.want = { mode: 'on' };
    r.host();
    r.tick(); r.frame('sat');
    r.cr.emit('refused', 'layer', 1, 'too many video buffers');
    assert.deepStrictEqual([r.m.why, r.m.ref, r.grab.fps], ['refused', 0, 0]);
    r.tick(20000);
    assert.strictEqual(r.m.why, 'refused');
    r.tick(11000); r.frame('sat');
    assert.strictEqual(r.m.why, '');
});

test('grabber fails: longer and longer pauses, given up after five, new try when switched off and on', () => {
    const r = rig();
    r.want = { mode: 'on' };
    r.host();
    const fail = () => { r.grab.fps = 0; r.grab.emit('gone', 'no picture', 0, 6000); };
    r.tick();
    for (let i = 0; i < 5; i++) {
        assert.strictEqual(r.grab.starts.length, i + 1);
        fail();
        r.tick(2000);
        assert.strictEqual(r.grab.starts.length, i + 1, 'waits');
        r.tick(30000);
    }
    assert.strictEqual(r.grab.starts.length, 5);
    assert.strictEqual(r.m.why, 'grabber');
    r.want = { mode: 'on', front: false }; r.tick();
    assert.deepStrictEqual([r.m.status().reason, r.m.status().last], ['no_carplay', 'grabber'], 'the menu can still tell');
    r.want = { mode: 'on' }; r.tick(300000);
    assert.strictEqual(r.grab.starts.length, 6, 'one more try every five minutes');
    fail(); r.tick(30000);
    assert.strictEqual(r.grab.starts.length, 6);
    r.want = null; r.tick(4000);
    r.want = { mode: 'on' }; r.tick();
    assert.strictEqual(r.grab.starts.length, 7);
    fail(); r.tick(4000); fail(); r.tick(7000);
    assert.strictEqual(r.m.failures, 2);
    for (let i = 0; i < 70; i++) r.frame('map');
    assert.strictEqual(r.m.failures, 0, 'half a minute of pictures: forgotten');
});

// ---- the real client against a stand-in cluster-render ----

test('cluster-render client: the hello says whether a hosted video can be in front; the layer goes out as made', async () => {
    const p = sockPath(), got = [];
    const srv = net.createServer((c) => {
        let buf = Buffer.alloc(0);
        const say = (o) => {
            const b = Buffer.from('     ' + JSON.stringify(o));
            b.writeUInt32LE(b.length - 4, 0);
            b[4] = json;
            c.write(b);
        };
        let json = 0;
        c.on('error', () => {});
        c.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 5 && buf.length >= 4 + buf.readUInt32LE(0)) {
                const n = 4 + buf.readUInt32LE(0), type = buf[4], body = buf.slice(5, n);
                buf = buf.slice(n);
                if (!json) json = type;      // the hello is the first message, and JSON
                if (type !== json) { got.push({ op: 'picture', bytes: body.length }); continue; }
                const m = JSON.parse(body.toString('utf8'));
                got.push(m);
                if (m.op === 'hello') {
                    say({ ev: 'hello', proto: 1, targets: 'map:1088x480,panel:1920x720', host_front: 1, host_layers: 1 });
                    say({ ev: 'host', target: 'map', into: 'panel', x: 0, y: 0, w: 1632, h: 720, shown: 1 });
                }
            }
        });
    });
    await new Promise((r) => srv.listen(p, r));
    const cr = new ClusterRender('cockpit_center', p);
    const r = rig({ cr });
    r.want = { mode: 'on' };
    r.tick();
    await until(() => cr.ready && r.m.host, 'hello and host');
    assert.strictEqual(cr.hostFront, true);
    r.tick(); r.frame('sat');
    await until(() => got.some((m) => m.op === 'layer'), 'layer');
    const l = got.find((m) => m.op === 'layer');
    await until(() => got.some((m) => m.op === 'picture'), 'picture');
    assert.ok(got.find((m) => m.op === 'picture').bytes >= 1088 * 360 * 3 / 2);
    assert.deepStrictEqual([l.kind, l.target, l.hosted, l.z, l.vw, l.vh, l.always_packed, l.pan_blocks], ['video', 'panel', 'map', 1, 1088, 360, 1, 1]);
    r.m.stop();
    srv.close();
});

// ---- the compositor ----

test('compositor watch: binds, reads the size, sees a camera surface only while visible with a picture', async () => {
    const p = sockPath(), seen = [];
    let client = null;
    const msg = (obj, op, args) => {
        const body = Buffer.concat(args.map((a) => {
            if (typeof a !== 'string') { const b = Buffer.alloc(4); b.writeInt32LE(a | 0, 0); return b; }
            const s = Buffer.from(a + '\0'), b = Buffer.alloc(4 + ((s.length + 3) & ~3));
            b.writeUInt32LE(s.length, 0); s.copy(b, 4); return b;
        }));
        const h = Buffer.alloc(8);
        h.writeUInt32LE(obj, 0); h.writeUInt32LE((((8 + body.length) << 16) | op) >>> 0, 4);
        return Buffer.concat([h, body]);
    };
    const handles = {};
    let registry = 0, ctl = 0, out = 0;
    const srv = net.createServer((c) => {
        client = c;
        let buf = Buffer.alloc(0);
        c.on('error', () => {});
        c.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 8) {
                const obj = buf.readUInt32LE(0), w = buf.readUInt32LE(4), n = w >>> 16, op = w & 0xffff;
                if (buf.length < n) return;
                const b = buf.slice(8, n);
                buf = buf.slice(n);
                if (obj === 1 && op === 1) {
                    registry = b.readUInt32LE(0);
                    c.write(Buffer.concat([msg(registry, 0, [1, 'wl_compositor', 4]), msg(registry, 0, [7, 'wl_output', 2]),
                        msg(registry, 0, [8, 'wl_output', 2]), msg(registry, 0, [9, 'ivi_controller', 1])]));
                } else if (obj === 1 && op === 0) {
                    c.write(msg(b.readUInt32LE(0), 0, [0]));
                } else if (obj === registry) {
                    const len = b.readUInt32LE(4), name = b.toString('utf8', 8, 8 + len - 1), id = b.readUInt32LE(b.length - 4);
                    seen.push(name + ':' + b.readUInt32LE(0));
                    if (name === 'wl_output') { out = id; c.write(msg(out, 1, [3, 1440, 540, 60000])); }
                    if (name === 'ivi_controller') { ctl = id; c.write(Buffer.concat([msg(ctl, 2, [0x197]), msg(ctl, 2, [0x55])])); }
                } else if (obj === ctl && op === 2) {
                    const h = b.readUInt32LE(4);
                    handles[b.readUInt32LE(0)] = h;
                    c.write(Buffer.concat([msg(h, 0, [1]), msg(h, 4, [0, 0])]));
                }
            }
        });
    });
    await new Promise((r) => srv.listen(p, r));
    const w = new IviWatch({ path: p, retryMs: 30 });
    w.start();
    await until(() => w.state === 'ready', 'ready');
    await wait(40);
    assert.deepStrictEqual(w.screen, { w: 1440, h: 540 });
    assert.deepStrictEqual(seen, ['wl_output:7', 'ivi_controller:9']);
    assert.deepStrictEqual(Object.keys(handles), [String(0x197)], 'only the camera surfaces are asked about');
    assert.strictEqual(w.camera, 0, 'visible, but without a picture');
    const size = msg(handles[0x197], 4, [1280, 720]);
    client.write(size.slice(0, 5));       // a message in two pieces
    await wait(20);
    client.write(size.slice(5));
    await until(() => w.camera === 0x197, 'camera');
    client.write(msg(handles[0x197], 0, [0]));
    await until(() => w.camera === 0, 'camera gone');
    client.write(msg(ctl, 2, [0x19d]));
    await until(() => handles[0x19d], 'a camera surface made later');
    client.write(Buffer.concat([msg(handles[0x19d], 0, [1]), msg(handles[0x19d], 4, [10, 10])]));
    await until(() => w.camera === 0x19d, 'second camera');
    client.destroy();
    await until(() => w.state === 'connecting', 'lost');
    assert.strictEqual(w.camera, 0);
    await until(() => w.state === 'ready', 'connected again');
    w.stop();
    assert.strictEqual(w.state, 'off');
    srv.close();
});

// ---- the grabber: named pipes, so only where they exist (CI) ----

if (process.platform !== 'win32') {
    const fake = (body) => {
        const f = path.join(tmp, 'grabber' + (++serial));
        fs.writeFileSync(f, '#!' + process.execPath + '\n' + body);
        fs.chmodSync(f, 0o755);
        return f;
    };
    const fds = () => (fs.existsSync('/proc/self/fd') ? fs.readdirSync('/proc/self/fd').length : 0);
    const left = (d) => fs.readdirSync(d).filter((f) => /fifo/.test(f));

    test('grabber: whole pictures in order, a new run never sees the old one, nothing left behind', async () => {
        const dir = fs.mkdtempSync(path.join(tmp, 'g'));
        const g = new M.Grabber({ dir, waylandDir: '/run/wayland', grabber: fake(
            'const fs=require("fs"),a=process.argv;const fps=+/--fps=(\\d+)/.exec(a.join(" "))[1];' +
            'const fd=fs.openSync(a[a.length-1],"w");let n=0;setInterval(()=>{fs.writeSync(fd,Buffer.alloc(64*32*4,fps*10+(n++%10)))},20);') });
        const seen = [];
        g.on('frame', (b) => { assert.ok(b.every((v) => v === b[0]), 'a picture of one piece'); seen.push(b[0]); });
        g.on('gone', (why) => seen.push(why));
        const before = fds();
        g.start(1, 64, 32);
        await until(() => seen.length >= 5, 'pictures');
        g.start(12, 64, 32);
        const at = seen.length;
        await until(() => seen.length >= at + 5, 'pictures of the second run');
        assert.ok(seen.slice(0, at).every((v) => v >= 10 && v < 20) && seen.slice(at).every((v) => v >= 120), seen.join());
        g.stop();
        await wait(400);
        assert.deepStrictEqual(left(dir), []);
        assert.ok(fds() <= before + 2, 'files left open: ' + before + ' -> ' + fds());
        assert.strictEqual(g.fps, 0);
    });

    test('grabber: ends by itself, cannot start, never writes', async () => {
        const dir = fs.mkdtempSync(path.join(tmp, 'g'));
        const run = async (grabber, ms) => {
            const g = new M.Grabber({ dir, waylandDir: '/run/wayland', grabber });
            let why = null;
            g.on('gone', (w) => { why = w; });
            g.start(1, 64, 32);
            await until(() => why !== null, 'gone', ms);
            await wait(200);
            assert.deepStrictEqual(left(dir), [], why);
            return why;
        };
        assert.strictEqual(await run(fake('process.exit(3)')), 'ended with 3');
        assert.strictEqual(await run(fake('process.stderr.write("one\\nno screen\\n",()=>process.exit(1))')), 'ended with 1 (no screen)');
        assert.ok(/cannot start/.test(await run(path.join(tmp, 'missing'))));
        assert.strictEqual(await run(fake('process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000)'), 9000), 'no picture');
    });
}

// ---- what the car runs ----

test('Node 8: no newer syntax in what runs on the car', () => {
    ['center_mirror.js', 'center_picture.js', 'ivi_watch.js'].map((f) => path.join(FILES, f))
        .concat(path.join(ROOT, 'apps', 'livecockpit', 'center_mirror_link.js')).forEach((f) => {
            const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/'(?:[^'\\]|\\.)*'/g, "''");
            assert.ok(!/\?\.[A-Za-z_[(]|\?\?|\bcatch\s*\{|\.flat\(|\.flatMap\(|\bBigInt\b|\*\*=|\.\.\.[a-z]+\s*[,}]/.test(src), path.basename(f));
        });
});

test('package: the service and its files are in component.json, the unit starts what is shipped', () => {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'component.json'), 'utf8'));
    const have = c.files.map((f) => f.path);
    fs.readdirSync(FILES).forEach((f) => assert.ok(have.indexOf(f) >= 0, f + ' is not in component.json'));
    have.forEach((f) => assert.ok(fs.existsSync(path.join(FILES, f)), f));
    const unit = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'units', c.units[0].name), 'utf8');
    const exec = /^ExecStart=\/usr\/bin\/node \/var\/opt\/cockpit-fullview\/current\/(\S+)$/m.exec(unit);
    assert.ok(exec && have.indexOf(exec[1]) >= 0);
    assert.ok(/^LimitCORE=1$/m.test(unit) && /^StandardOutput=journal$/m.test(unit) && /^User=hmi_5000$/m.test(unit));
    assert.ok(unit.indexOf('RuntimeDirectory=' + path.posix.basename('/run/cockpit-fullview-center')) > 0);
    const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'livecockpit', 'app.json'), 'utf8'));
    assert.strictEqual(app.settings.find((s) => s.key === 'centerMap').default, 'off');
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n' + (e.stack || e)); }
    }
    childProcess.execFileSync(process.execPath, ['-e', 'require("fs").rmSync(process.argv[1],{recursive:true,force:true})', tmp]);
    console.log(failed ? failed + ' of ' + tests.length + ' failed' : 'All ' + tests.length + ' centre picture tests passed');
    process.exit(failed ? 1 : 0);
})();
