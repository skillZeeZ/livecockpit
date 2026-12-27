// SPDX-License-Identifier: GPL-3.0-only
/*
 * ivi_watch.js — watches BMW's compositor (Winston) for the surfaces that carry a camera or video picture, and reads
 * the centre screen's size (Node 8, no native code). It only listens: nothing on the screen is created or changed.
 *
 * Plain Wayland wire protocol over the compositor's socket, with the interface ivi_controller (version 1) of COVESA's
 * wayland-ivi-extension (Copyright (C) 2013 DENSO CORPORATION, BMW Car IT GmbH; MIT). The surface ids, and that such
 * a surface counts only while it is visible AND has a buffer, are from mgu-render (Robert Nisipeanu, GPL-3.0).
 */
'use strict';

const net = require('net');
const EventEmitter = require('events');

const CAMERA_SURFACES = [0x197, 0x198, 0x19d, 0x19f];
const RETRY_MS = 3000;

function pad(n) { return (n + 3) & ~3; }

function request(obj, op, args) {
    const parts = args.map((a) => {
        if (typeof a === 'string') {
            const s = Buffer.from(a + '\0', 'utf8'), b = Buffer.alloc(4 + pad(s.length));
            b.writeUInt32LE(s.length, 0);
            s.copy(b, 4);
            return b;
        }
        const b = Buffer.alloc(4);
        b.writeUInt32LE(a >>> 0, 0);
        return b;
    });
    const body = Buffer.concat(parts), head = Buffer.alloc(8);
    head.writeUInt32LE(obj, 0);
    head.writeUInt32LE((((8 + body.length) << 16) | op) >>> 0, 4);
    return Buffer.concat([head, body]);
}

/* 'change' whenever state, camera or screen changes.
 * state: 'off', 'connecting', 'ready' (every surface there at the start is known), 'unsupported' (no ivi_controller).
 * camera: 0, or the id of a camera surface that shows a picture. screen: { w, h } or null. */
class IviWatch extends EventEmitter {
    constructor(opts) {
        super();
        const o = opts || {};
        this.path = o.path || '/run/wayland/wayland-0';
        this.ids = o.surfaces || CAMERA_SURFACES;
        this.log = o.log || (() => {});
        this.retryMs = o.retryMs || RETRY_MS;
        this.state = 'off';
        this.camera = 0;
        this.screen = null;
        this._sock = null;
        this._timer = null;
        this._on = false;
        this._reset();
    }

    _reset() {
        this._buf = Buffer.alloc(0);
        this._next = 2;
        this._kind = { 1: 'display' };
        this._surf = {};      /* our handle -> { id, visible, w, h } */
        this._ctl = 0;
        this._out = 0;
        this._sync = 0;
        this._rounds = 0;
    }

    start() {
        if (this._on) return;
        this._on = true;
        this._open();
    }

    stop() {
        this._on = false;
        if (this._timer) clearTimeout(this._timer);
        this._timer = null;
        const s = this._sock;
        this._sock = null;
        if (s) s.destroy();
        this._reset();
        this._set('off', 0);
    }

    _set(state, camera) {
        if (state === this.state && camera === this.camera) return;
        this.state = state;
        this.camera = camera;
        this.emit('change');
    }

    _id(kind) {
        const id = this._next++;
        this._kind[id] = kind;
        return id;
    }

    _send(obj, op, args) { if (this._sock) this._sock.write(request(obj, op, args)); }

    _open() {
        this._reset();
        this._set('connecting', 0);
        const sock = net.connect(this.path);
        this._sock = sock;
        sock.on('connect', () => {
            if (this._sock !== sock) return;
            this._send(1, 1, [this._id('registry')]);
            this._round();
        });
        sock.on('data', (d) => {
            if (this._sock !== sock) return;
            try { this._data(d); } catch (e) { this._drop(sock, e.message); }
        });
        sock.on('error', () => {});
        sock.on('close', () => { if (this._sock === sock) this._drop(sock, 'closed'); });
    }

    _drop(sock, why) {
        this._sock = null;
        sock.destroy();
        this._reset();
        if (this.state !== 'connecting') this.log('compositor connection lost (' + why + ')');
        this._set('connecting', 0);
        if (this._on && !this._timer) {
            this._timer = setTimeout(() => { this._timer = null; if (this._on) this._open(); }, this.retryMs);
        }
    }

    _round() { this._sync = this._id('callback'); this._send(1, 0, [this._sync]); }

    _data(d) {
        this._buf = this._buf.length ? Buffer.concat([this._buf, d]) : d;
        let off = 0;
        while (this._buf.length - off >= 8) {
            const obj = this._buf.readUInt32LE(off), w = this._buf.readUInt32LE(off + 4), size = w >>> 16;
            if (size < 8 || size % 4) throw new Error('bad message size ' + size);
            if (this._buf.length - off < size) break;
            this._event(obj, w & 0xffff, this._buf.slice(off + 8, off + size));
            if (!this._sock) return;
            off += size;
        }
        this._buf = this._buf.slice(off);
    }

    _string(b, at) {
        const n = b.readUInt32LE(at);
        return { s: n ? b.toString('utf8', at + 4, at + 4 + n - 1) : '', next: at + 4 + pad(n) };
    }

    _event(obj, op, b) {
        const kind = this._kind[obj];
        if (kind === 'display' && op === 0) {
            throw new Error('compositor error ' + b.readUInt32LE(4) + ' on object ' + b.readUInt32LE(0) + ': ' + this._string(b, 8).s);
        } else if (kind === 'registry' && op === 0) {
            const name = b.readUInt32LE(0), i = this._string(b, 4);
            if (i.s === 'ivi_controller' && !this._ctl) {
                this._ctl = this._id('controller');
                this._send(obj, 0, [name, i.s, 1, this._ctl]);
            } else if (i.s === 'wl_output' && !this._out) {   /* the first output is the centre screen */
                this._out = this._id('output');
                this._send(obj, 0, [name, i.s, 1, this._out]);
            }
        } else if (kind === 'callback' && obj === this._sync) {
            /* 1: the globals; 2: the controller's surfaces; 3: what each camera surface is like */
            if (++this._rounds < 3) { this._round(); return; }
            this._set(this._ctl ? 'ready' : 'unsupported', this._cameraNow());
        } else if (kind === 'output' && op === 1) {
            const w = b.readInt32LE(4), h = b.readInt32LE(8);
            if ((b.readUInt32LE(0) & 1) && w > 0 && h > 0 && !(this.screen && this.screen.w === w && this.screen.h === h)) {
                this.screen = { w: w, h: h };
                this.emit('change');
            }
        } else if (kind === 'controller' && op === 2) {
            const id = b.readUInt32LE(0);
            if (this.ids.indexOf(id) < 0 || Object.keys(this._surf).some((k) => this._surf[k].id === id)) return;
            const h = this._id('surface');
            this._surf[h] = { id: id, visible: false, w: 0, h: 0 };
            this._send(this._ctl, 2, [id, h]);
        } else if (kind === 'surface' && this._surf[obj]) {
            const s = this._surf[obj];
            if (op === 0) s.visible = b.readInt32LE(0) !== 0;
            else if (op === 4) { s.w = b.readInt32LE(0); s.h = b.readInt32LE(4); }
            else if (op === 9) { delete this._surf[obj]; delete this._kind[obj]; }
            else return;
            if (this.state === 'ready') this._set('ready', this._cameraNow());
        }
    }

    _cameraNow() {
        const k = Object.keys(this._surf).filter((h) => this._surf[h].visible && this._surf[h].w > 0 && this._surf[h].h > 0)[0];
        return k ? this._surf[k].id : 0;
    }
}

module.exports = { IviWatch, CAMERA_SURFACES, request };
