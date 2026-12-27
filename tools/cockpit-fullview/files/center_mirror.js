#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/*
 * center_mirror.js — cockpit-fullview-center.service (Node 8): the CarPlay picture of the centre screen in the place
 * of the phone's cluster map, for what the phone never draws for the cluster: Google Maps' satellite view.
 *
 * BMW's own winston-grabber copies the finished centre screen into a pipe; a piece of it goes to cluster-render as a
 * second video hosted with the phone's map and in front of it (native/fullview-patch.js, patchHostFrontVideo). CarPlay,
 * waze-on-cluster and the phone's map are not touched: the moment our layer goes, that map is there again.
 *
 * LiveCockpit writes what the driver wants into /dev/shm/cockpit-center.json once a second (center_mirror_link.js);
 * without a fresh request nothing is grabbed and nothing is shown. Every other condition is checked here (gate()).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const EventEmitter = require('events');
const pic = require('./center_picture.js');
const { IviWatch } = require('./ivi_watch.js');
const { ClusterRender } = require('./cluster_render_client.js');

const REQUEST_FILE = '/dev/shm/cockpit-center.json';
const RUN_DIR = '/run/cockpit-fullview-center';
const WOC_STATUS = '/run/waze-on-cluster/status.json';
const GRABBER = '/usr/bin/winston-grabber';
const WAYLAND_DIR = '/run/wayland';
const TCP_TABLES = ['/proc/net/tcp6', '/proc/net/tcp'];
const MAIN_SCREEN_PORT = 6030;   /* the phone's picture for the centre screen; its cluster picture is 6031 */

const REQUEST_FRESH_MS = 3500;
const TICK_MS = 200;
const PROBE_FPS = 1;             /* looking for a satellite picture: about 2 % of a core */
const SHOW_FPS = 12;
const LOOK_MS = 500;
const SAT_ON = 0.25, SAT_OFF = 0.40, SAT_NEVER = 0.60;   /* share of flat blocks (center_picture.js look()) */
const DROP_LAYER_MS = 5000;      /* hidden this long: the layer goes, a video place on the display is free again */
const FIRST_FRAME_MS = 6000, FRAME_GAP_MS = 4000;
const MAX_FAILURES = 5, GIVEN_UP_MS = 300000;   /* that many in a row: from then on a try every five minutes */
const GOOD_MS = 30000;           /* pictures for this long: earlier failures are forgotten */
const REFUSED_RETRY_MS = 30000;

/* ---- the conditions ------------------------------------------------------------------------------------------- */

/* Whether a table of /proc/net/tcp* has an established connection on local port. */
function portConnected(table, port) {
    const want = ':' + ('000' + port.toString(16).toUpperCase()).slice(-4);
    return table.split('\n').some((l) => {
        const f = l.trim().split(/\s+/);
        return f.length > 3 && f[3] === '01' && f[1].slice(-5) === want;
    });
}

/* true, false, or null when no table can be read. */
function mainScreenConnected(tables, port) {
    let read = false;
    for (let i = 0; i < tables.length; i++) {
        let t;
        try { t = fs.readFileSync(tables[i], 'utf8'); } catch (e) { continue; }
        read = true;
        if (portConnected(t, port)) return true;
    }
    return read ? false : null;
}

function readRequest(file, now) {
    try {
        const st = fs.statSync(file);
        const age = now - st.mtimeMs;
        if (st.size > 2048 || age > REQUEST_FRESH_MS || age < -REQUEST_FRESH_MS) return null;
        const r = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!r || (r.mode !== 'auto' && r.mode !== 'on')) return null;
        const num = (v, lim) => (typeof v === 'number' && isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0);
        return { mode: r.mode, dx: num(r.dx, 1920), dy: num(r.dy, 720), reverse: r.reverse === true, front: r.front !== false };
    } catch (e) { return null; }
}

/* Why the centre picture must not show now, '' when it may. s: { request, ready, hostFront, host, port, ivi,
 * camera, hudMap, inFront }. */
function gate(s) {
    if (!s.request) return 'off';
    if (!s.ready) return 'no_renderer';
    if (!s.hostFront) return 'old_renderer';
    if (!s.host) return 'no_host';
    if (s.hudMap) return 'hud_map';
    if (s.request.reverse) return 'reverse';
    if (s.ivi === 'off' || s.ivi === 'connecting') return 'no_compositor';
    if (s.camera) return 'camera';
    if (s.port === false || !s.inFront) return 'no_carplay';
    return '';
}

/* Satellite or not, from one look() after another: two in a row to change, a plainly drawn screen ends it at once. */
class Satellite {
    constructor() { this.reset(); }
    reset() { this.on = false; this._n = 0; }
    feed(flat) {
        if (this.on && flat >= SAT_NEVER) { this.reset(); return false; }
        const other = this.on ? flat > SAT_OFF : flat < SAT_ON;
        this._n = other ? this._n + 1 : 0;
        if (this._n >= 2) { this.on = !this.on; this._n = 0; }
        return this.on;
    }
}

/* ---- the grabber ---------------------------------------------------------------------------------------------- */

/* Runs winston-grabber into a pipe and hands over whole frames: 'frame' (Buffer, valid until the handler returns),
 * 'gone' (why, frames, how long it ran) when it ended by itself. One run at a time; its pipe is a new one each time, so
 * nothing of an earlier run is ever read. The picture stays in memory: it is written nowhere.
 * The pipe is held open for reading and writing, so opening it never waits and the grabber may open it when it likes;
 * that it ended is told by its exit. */
class Grabber extends EventEmitter {
    constructor(opts) {
        super();
        this.o = opts;
        this.run = null;
        this.serial = 0;
    }

    get fps() { return this.run ? this.run.fps : 0; }

    start(fps, w, h) {
        this.stop();
        const run = { fps: fps, fifo: path.join(this.o.dir, 'screen-' + process.pid + '-' + (++this.serial) + '.fifo'), fd: -1,
            buf: null, got: 0, frames: 0, child: null, exited: true, stopped: false, reading: false, poke: 0,
            since: Date.now(), last: Date.now(), timer: null, said: '' };
        this.run = run;
        try {
            run.buf = Buffer.from(new ArrayBuffer(w * h * 4));
            childProcess.execFileSync('mkfifo', ['-m', '600', run.fifo], { stdio: 'ignore', timeout: 3000 });
            run.fd = fs.openSync(run.fifo, 'r+');
            run.child = childProcess.spawn(this.o.grabber, ['--screen=center', '--geometry=' + w + 'x' + h, '--fps=' + fps,
                '--num-frames=0', '--pipeline=rgb,file', run.fifo], { stdio: ['ignore', 'ignore', 'pipe'],
                env: Object.assign({}, process.env, { XDG_RUNTIME_DIR: this.o.waylandDir, WAYLAND_DISPLAY: 'wayland-0' }) });
            run.exited = false;
        } catch (e) {
            this._end(run, 'cannot start: ' + e.message);
            return;
        }
        const gone = (why) => {
            if (run.exited) return;
            run.exited = true;
            const said = run.said.trim().split('\n').pop();
            this._end(run, why + (said ? ' (' + said + ')' : ''));
            this._close(run);
        };
        run.child.stderr.on('data', (d) => { run.said = (run.said + d.toString('latin1').replace(/[^\x20-\x7e\n]/g, '')).slice(-200); });
        run.child.on('error', (e) => gone('cannot start: ' + e.message));
        run.child.on('close', (code, sig) => gone(sig ? 'ended by ' + sig : 'ended with ' + code));
        run.timer = setInterval(() => {
            const limit = run.frames ? Math.max(FRAME_GAP_MS, 3000 / run.fps) : FIRST_FRAME_MS;
            if (Date.now() - run.last > limit) this._end(run, run.frames ? 'no more pictures' : 'no picture');
        }, 500);
        this._read(run);
    }

    stop() { if (this.run) this._end(this.run, null); }

    _read(run) {
        run.reading = true;
        fs.read(run.fd, run.buf, run.got, run.buf.length - run.got, null, (err, n) => {
            run.reading = false;
            if (run.stopped) { this._close(run); return; }
            if (err || !n) { this._end(run, err ? 'pipe: ' + err.message : 'pipe closed'); this._close(run); return; }
            run.got += n;
            if (run.got === run.buf.length) {
                run.got = 0;
                run.last = Date.now();
                run.frames++;
                this.emit('frame', run.buf);
                if (run.stopped) { this._close(run); return; }
            }
            this._read(run);
        });
    }

    _end(run, why) {
        if (run.stopped) return;
        run.stopped = true;
        if (run.timer) clearInterval(run.timer);
        if (this.run === run) this.run = null;
        if (run.child && !run.exited) {
            try { run.child.kill('SIGTERM'); } catch (e) { /* gone */ }
            setTimeout(() => { if (!run.exited) try { run.child.kill('SIGKILL'); } catch (e) { /* gone */ } }, 1000);
        }
        this._close(run);
        if (why !== null) this.emit('gone', why, run.frames, Date.now() - run.since);
    }

    /* The pipe goes once the grabber is gone. A read still waiting in the thread pool is woken by a byte of our own,
     * and the pipe closed only after both came back: its number must not be another file's by then. */
    _close(run) {
        if (!run.stopped || !run.exited || run.fd < 0 || run.poke === 1) return;
        if (run.reading) {
            if (run.poke) return;
            run.poke = 1;
            fs.write(run.fd, Buffer.alloc(1), 0, 1, null, () => { run.poke = 2; this._close(run); });
            return;
        }
        const fd = run.fd;
        run.fd = -1;
        run.buf = null;
        fs.close(fd, () => {});
        fs.unlink(run.fifo, () => {});
    }
}

/* ---- the service ---------------------------------------------------------------------------------------------- */

class CenterMirror {
    constructor(opts) {
        const o = Object.assign({ requestFile: REQUEST_FILE, runDir: RUN_DIR, wocStatus: WOC_STATUS, tcpTables: TCP_TABLES,
            grabber: GRABBER, waylandDir: WAYLAND_DIR, crSocket: undefined, showFps: SHOW_FPS, now: () => Date.now(),
            log: (m) => console.log(m) }, opts || {});
        this.o = o;
        this.log = o.log;
        this.now = o.now;
        this.cr = o.cr || new ClusterRender('cockpit_center', o.crSocket);
        this.ivi = o.ivi || new IviWatch({ path: path.join(o.waylandDir, 'wayland-0'), log: (m) => this.log(m) });
        this.grab = o.grab || new Grabber({ dir: o.runDir, grabber: o.grabber, waylandDir: o.waylandDir });
        this.sat = new Satellite();
        this.request = null;
        this.host = null;
        this.port = null;
        this.backInFront = false;
        this.hudMap = false;
        this.active = false;        /* connections up: only while the driver wants the feature */
        this.why = 'off';
        this.ref = 0;
        this.refRect = '';
        this.visible = false;
        this.hiddenAt = 0;
        this.refused = '';
        this.refusedAt = -Infinity;
        this.quarantine = '';
        this.failures = 0;
        this.nextStart = 0;
        this.lastGone = '';
        this.goodSince = 0;
        this.last = '';             /* how it went when CarPlay was last in front, for the menu: that is never in front of it */
        this.lastFps = 0;
        this.lookAt = 0;
        this.look = null;
        this.atlas = null;
        this.judged = null;
        this.shown = 0;
        this.convMs = 0;
        this.rate = { at: 0, n: 0, fps: 0 };
        this.statusText = '';
        this.statusAt = 0;
        this._wire();
    }

    _wire() {
        /* whether this cluster-render keeps a hosted video in front (host_front in its hello): the client knows no such flag */
        const event = this.cr._event;
        if (event) this.cr._event = (ev) => { if (ev.ev === 'hello') this.cr.hostFront = ev.host_front === 1; event.call(this.cr, ev); };
        this.cr.on('host', (target, ev) => {
            if (target !== 'map') return;
            const ok = ev && ev.into === 'panel' && ev.shown !== 0 && ev.w > 0 && ev.h > 0;
            this.host = ok ? { x: ev.x, y: ev.y, w: ev.w, h: ev.h } : null;
            this.tick();
        });
        this.cr.on('disconnected', () => { this.host = null; this.tick(); });
        this.cr.on('ready', () => this.tick());
        this.cr.on('refused', (op, ref, reason) => {
            this.log('cluster-render refused ' + op + ': ' + reason);
            if (op !== 'layer' && op !== 'set') return;
            this.refused = String(reason || 'refused');
            this.refusedAt = this.now();
            this._dropLayer();
            this.tick();
        });
        this.cr.on('layer', (ref, state, reason) => {
            if (ref === this.ref && state === 'error') {
                this.refused = String(reason || 'error');
                this.refusedAt = this.now();
                this._dropLayer();
                this.tick();
            }
        });
        this.cr.on('quarantine', (reason) => { this.quarantine = reason || ''; this.tick(); });
        this.ivi.on('change', () => this.tick());
        this.grab.on('frame', (buf) => this._frame(buf));
        this.grab.on('gone', (why, frames, ms) => {
            this.failures = ms > 60000 ? 1 : this.failures + 1;
            this.lastGone = why;
            this.nextStart = this.now() + (this.failures >= MAX_FAILURES ? GIVEN_UP_MS : 3000 * Math.pow(2, this.failures - 1));
            this.log('screen grabber ' + why + ' after ' + frames + ' pictures' +
                (this.failures >= MAX_FAILURES ? '; next try in five minutes' : ''));
            this._hide();
            this.tick();
        });
    }

    start() {
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.tick();
    }

    stop() {
        clearInterval(this.timer);
        this.grab.stop();
        this._dropLayer();
        this.cr.close();
        this.ivi.stop();
    }

    screen() { return this.ivi.screen || { w: pic.REF.w, h: pic.REF.h }; }

    tick() {
        if (this._inTick) return;   /* what a tick starts reports back here: the next timer sees it */
        this._inTick = true;
        try { this._tick(); } finally { this._inTick = false; }
    }

    _tick() {
        const now = this.now();
        const before = this.request;
        this.request = readRequest(this.o.requestFile, now);
        if (this.request && this.request.mode !== this.lastMode) {
            this.lastMode = this.request.mode;
            this.last = '';
        }
        if (this.request && (!before || before.mode !== this.request.mode)) {
            this.failures = 0;
            this.nextStart = 0;
            this.refusedAt = -Infinity;
            this.sat.reset();
        }
        if (!!this.request !== this.active) {
            this.active = !!this.request;
            if (this.active) { if (!this._connected) { this._connected = true; this.cr.connect(); } this.ivi.start(); }
            else { this.ivi.stop(); }
        }
        if (this.active) {
            /* The car says when its own menu takes the screen and when CarPlay has it again. Should the second be missed:
             * the phone's picture coming back after it was gone says the same. */
            const was = this.port;
            this.port = mainScreenConnected(this.o.tcpTables, MAIN_SCREEN_PORT);
            if (this.request.front) this.backInFront = false;
            else if (was === false && this.port) this.backInFront = true;
            this.hudMap = this._readHudMap();
        }
        let why = gate({ request: this.request, ready: this.cr.ready === true && !this.quarantine,
            hostFront: this.cr.hostFront === true, host: this.host, port: this.port, ivi: this.ivi.state,
            camera: this.ivi.camera, hudMap: this.hudMap, inFront: !!this.request && (this.request.front || this.backInFront) });
        if (!why && this.failures >= MAX_FAILURES && now < this.nextStart) why = 'grabber';
        if (!why && now - this.refusedAt < REFUSED_RETRY_MS) why = 'refused';
        const may = !why;
        if (!may) {
            this.sat.reset();
            this.look = null;
            this._hide();
            this.grab.stop();
        } else {
            const show = this.request.mode === 'on' || this.sat.on;
            if (!show) { this._hide(); why = this.look ? 'not_satellite' : 'looking'; }
            const fps = show ? this.o.showFps : PROBE_FPS;
            if (this.grab.fps !== fps && now >= this.nextStart) {
                const s = this.screen();
                this.goodSince = 0;
                this.grab.start(fps, s.w, s.h);
            }
            if (show && !this.visible) why = 'starting';
            if (show && this.visible) why = '';
        }
        /* The map on the HUD is switched on in BMW's menu: our place is free by then, or it would be refused for good. */
        const keep = why === 'hud_map' || why === 'no_carplay' ? 0 : DROP_LAYER_MS;
        if (this.ref && !this.visible && now - this.hiddenAt >= keep) this._dropLayer();
        if (['', 'not_satellite', 'grabber', 'refused'].indexOf(why) >= 0) this.last = why || 'shown';
        if (!why && this.rate.fps) this.lastFps = this.rate.fps;
        if (why !== this.why) {
            this.why = why;
            this.log('centre picture: ' + (why || 'shown') + (why === 'camera' ? ' (surface 0x' + this.ivi.camera.toString(16) + ')' : '') +
                (this.look ? ', flat ' + Math.round(this.look.flat * 100) + ' %' : ''));
        }
        this._status(now);
    }

    /* The HUD's map is a video of its own, and the display takes two in all: the HUD keeps its place. */
    _readHudMap() {
        try { return JSON.parse(fs.readFileSync(this.o.wocStatus, 'utf8')).hud === 1; } catch (e) { return false; }
    }

    _frame(buf) {
        if (!this.goodSince) this.goodSince = this.now();
        else if (this.now() - this.goodSince > GOOD_MS) this.failures = 0;
        if (!this.request || !this.host) return;
        const t0 = process.hrtime();
        const s = this.screen();
        const p = pic.pieceFor(s.w, s.h, this.request.dx, this.request.dy);
        const size = p.w * p.h * 3 / 2;
        if (!this.atlas || this.atlas.length !== size) this.atlas = Buffer.alloc(size);
        const px = new Uint32Array(buf.buffer, buf.byteOffset, buf.length >> 2);
        pic.toAtlas(px, s.w, p, this.atlas);
        const now = this.now();
        if (now - this.lookAt >= LOOK_MS - 50 || !this.look) {
            this.lookAt = now;
            /* always the same part, whatever the driver moved the piece to: the phone's cards are plain drawings */
            const j = pic.pieceFor(s.w, s.h, 0, 0);
            let seen = this.atlas;
            if (j.x !== p.x || j.y !== p.y) {
                if (!this.judged || this.judged.length !== size) this.judged = Buffer.alloc(size);
                seen = pic.toAtlas(px, s.w, j, this.judged);
            }
            this.look = pic.look(seen, j.w, j.h);
            const was = this.sat.on;
            if (this.sat.feed(this.look.flat) !== was) this.log(this.sat.on ? 'satellite picture' : 'no satellite picture any more');
        }
        /* the conditions once more, at this very picture: a camera or the reverse gear may have come since the last tick */
        this.tick();
        if ((this.request && (this.request.mode === 'on' || this.sat.on)) && !this._blocked()) this._show(p);
        const d = process.hrtime(t0);
        this.convMs = this.convMs * 0.9 + (d[0] * 1e3 + d[1] / 1e6) * 0.1;
    }

    _blocked() { return this.why !== '' && this.why !== 'starting' && this.why !== 'looking' && this.why !== 'not_satellite'; }

    _show(p) {
        const h = this.host;
        if (!h) return;
        const size = p.w + 'x' + p.h;
        if (this.ref && this.refSize !== size) this._dropLayer();
        if (!this.ref) {
            this.ref = this.cr.video({ target: 'panel', klass: 'content', z: 1, x: h.x, y: h.y, w: h.w, h: h.h, visible: true,
                contend: false, hosted: 'map', vw: p.w, vh: p.h, fps: 30, pan_blocks: 1, always_packed: 1, stall_ms: 3000 });
            this.refSize = size;
            this.refRect = JSON.stringify(h);
            this.visible = true;
        } else if (!this.visible || this.refRect !== JSON.stringify(h)) {
            this.cr.set(this.ref, { visible: true, x: h.x, y: h.y, w: h.w, h: h.h });
            this.refRect = JSON.stringify(h);
            this.visible = true;
        }
        if (this.cr.frame(this.ref, this.atlas, 0)) {
            this.shown++;
            this.rate.n++;
        }
        const now = this.now();
        if (now - this.rate.at >= 2000) {
            this.rate.fps = this.rate.at ? Math.round(this.rate.n * 10000 / (now - this.rate.at)) / 10 : 0;
            this.rate.at = now;
            this.rate.n = 0;
        }
    }

    _hide() {
        if (!this.visible) return;
        this.visible = false;
        this.hiddenAt = this.now();
        this.rate = { at: 0, n: 0, fps: 0 };
        if (this.ref) this.cr.set(this.ref, { visible: false });
    }

    _dropLayer() {
        if (this.ref) this.cr.drop(this.ref);
        this.ref = 0;
        this.visible = false;
        this.hiddenAt = this.now();
    }

    /* For LiveCockpit and the logs: no picture and no place in it, only how it goes. */
    status() {
        return { v: 1, state: !this.request ? 'off' : this.why ? 'waiting' : 'shown', reason: this.why,
            last: this.last, last_fps: this.lastFps, mode: this.request ? this.request.mode : 'off', fps: this.rate.fps,
            flat: this.look ? Math.round(this.look.flat * 100) : null, mean: this.look ? Math.round(this.look.mean) : null,
            conv_ms: Math.round(this.convMs * 10) / 10, screen: this.ivi.screen, compositor: this.ivi.state,
            camera: this.ivi.camera, port: this.port, refused: this.refused, grabber: this.lastGone, failures: this.failures };
    }

    _status(now) {
        const text = JSON.stringify(this.status());
        if (text === this.statusText || (now - this.statusAt < 1000 && this.statusAt && now >= this.statusAt)) return;
        this.statusText = text;
        this.statusAt = now;
        const f = path.join(this.o.runDir, 'status.json');
        try {
            fs.writeFileSync(f + '.tmp', text + '\n', { mode: 0o644 });
            fs.renameSync(f + '.tmp', f);
        } catch (e) { /* only for display */ }
    }
}

if (require.main === module) {
    const m = new CenterMirror();
    const end = () => { m.stop(); setTimeout(() => process.exit(0), 1200); };
    process.on('SIGTERM', end);
    process.on('SIGINT', end);
    m.start();
}

module.exports = { CenterMirror, Grabber, Satellite, gate, portConnected, mainScreenConnected, readRequest, REQUEST_FILE,
    REQUEST_FRESH_MS, SAT_ON, SAT_OFF };
