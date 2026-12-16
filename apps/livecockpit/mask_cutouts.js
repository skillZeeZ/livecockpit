'use strict';
/*
 * Mask cutouts: rectangles cut out of the hosted FullView map so whatever the
 * KOMBI draws underneath (M logo, driving-assistant symbols, ...) shows through.
 *
 * cluster-render 2.9.18+ takes them in the host op as
 *   mask_cuts     "x y w h x y w h ..."   (up to 6 rects, 1920x720 target pixels)
 *   mask_cut_soft 0..64                   (px each cut softens outwards)
 * and advertises that with hello host_cuts=6.
 *
 * The rects live in <dataDir>/cutouts.json so they can be tuned live from a PC
 * (tools/cutout-tuner) without a release: the file is re-read when its mtime
 * changes (checked at most every POLL_MS).
 *
 *   { "version": 1, "soft": 12,
 *     "cutouts": [ { "id": "mlogo", "label": "M-Logo", "x": 810, "y": 60, "w": 300, "h": 100, "on": true } ],
 *     "symbols": { "acc": { "x": 400, "y": 252, "size": 44, "on": true }, ... } }
 *
 * "symbols" places LiveCockpit's own driving-assistant symbols (da_symbols.js);
 * x, y top-left in 1920x720 target pixels, size = height in px.
 */
const fs = require('fs');
const path = require('path');

const FILE = 'cutouts.json';
const MAX_CUTS = 6;
const POLL_MS = 1000;
const TARGET_W = 1920;
const TARGET_H = 720;

/* No default rects: the stock M logo keeps the shader "pocket" (overlay_renderer
 * _syncMapHost, feather +200), which grows with the bezel fade; a rect with id
 * "mlogo" is ignored. Rects are for further KOMBI content (tuner). */
const DEFAULT_CUTOUTS = [];
const DEFAULT_SOFT = 12;

/* Tuned on the reference car (G31, 15.12.2026) over the KOMBI's own symbols in
 * COMFORT / SPORT / ADAPTIVE: ACC + DA+ wheel below the speed rule, the traffic
 * light above the speed-limit sign; lane departure off (the KOMBI's own telltale). */
const DEFAULT_SYMBOLS = {
    acc: { x: 368, y: 456, size: 49, on: true, grey: 35, eco: { x: 366, y: 285, size: 49 } },
    lc_left: { x: 453, y: 459, size: 36, on: true, eco: { x: 453, y: 288, size: 36 } },
    steer: { x: 477, y: 430, size: 90, on: true, eco: { x: 477, y: 259, size: 90 } },
    // green wheel: same box as the grey one, the KOMBI's picture is larger in it (78 vs 60 px)
    steer_on: { x: 477, y: 430, size: 90, on: true, eco: { x: 477, y: 259, size: 90 } },
    lc_right: { x: 562, y: 459, size: 36, on: true, eco: { x: 562, y: 288, size: 36 } },
    // grey indicator line beside the wheel (first guess, to be tuned on the car)
    line_left: { x: 440, y: 415, size: 120, on: true, eco: { x: 440, y: 244, size: 120 } },
    line_right: { x: 580, y: 415, size: 120, on: true, eco: { x: 580, y: 244, size: 120 } },
    /* "eco": where they sit in ECO PRO (the KOMBI moves them above the speed rule there) */
    lane: { x: 232, y: 148, size: 50, on: false },
    traffic_light: { x: 502, y: 485, size: 104, on: true },
};
/* ECO PRO places (x, y, size), default: 110 px higher. Symbols without one keep their place. */
/* ECO PRO places above (tuned on the reference car); a cutouts.json without "eco" for a moved
 * symbol gets its standard place shifted by the typical ECO PRO offset */
const ECO_DY = -171;

function clampInt(v, lo, hi, def) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, n));
}

function sanitizeCut(c) {
    if (!c || typeof c !== 'object') return null;
    const x = clampInt(c.x, 0, TARGET_W - 1, -1);
    const y = clampInt(c.y, 0, TARGET_H - 1, -1);
    if (x < 0 || y < 0) return null;
    const w = clampInt(c.w, 0, TARGET_W - x, 0);
    const h = clampInt(c.h, 0, TARGET_H - y, 0);
    if (w < 2 || h < 2) return null;
    return {
        id: String(c.id || '').slice(0, 32),
        label: String(c.label || c.id || '').slice(0, 64),
        x, y, w, h,
        on: c.on !== false
    };
}

function parseConfig(text) {
    const j = JSON.parse(text);
    const list = Array.isArray(j && j.cutouts) ? j.cutouts : [];
    const cuts = [];
    for (let i = 0; i < list.length; i++) {
        const c = sanitizeCut(list[i]);
        if (c) cuts.push(c);
    }
    return { cutouts: cuts, soft: clampInt(j && j.soft, 0, 64, DEFAULT_SOFT), symbols: parseSymbols(j && j.symbols) };
}

function defaultSymbols() {
    const out = {};
    Object.keys(DEFAULT_SYMBOLS).forEach((k) => {
        out[k] = Object.assign({}, DEFAULT_SYMBOLS[k]);
        if (out[k].eco) out[k].eco = Object.assign({}, out[k].eco);
    });
    return out;
}

function parsePlace(v, d) {
    return {
        x: clampInt(v.x, 0, TARGET_W - 1, d.x),
        y: clampInt(v.y, 0, TARGET_H - 1, d.y),
        size: clampInt(v.size, 12, 240, d.size),
    };
}

/* Known ids only; anything missing keeps its default. */
function parseSymbols(s) {
    const out = defaultSymbols();
    if (!s || typeof s !== 'object') return out;
    Object.keys(out).forEach((k) => {
        const v = s[k];
        if (!v || typeof v !== 'object') return;
        const d = out[k];
        const p = Object.assign(parsePlace(v, d), { on: v.on !== false });
        // grey: opacity in % of the grey (ready) picture
        const g = v.grey !== undefined ? clampInt(v.grey, 10, 100, d.grey || 100) : d.grey;
        if (g !== undefined) p.grey = g;
        // ECO PRO place: from the file, else derived from this (maybe moved) standard place
        const ecoDef = { x: p.x, y: clampInt(p.y + ECO_DY, 0, TARGET_H - 1, p.y), size: p.size };
        if (v.eco && typeof v.eco === 'object') p.eco = parsePlace(v.eco, ecoDef);
        else if (d.eco) p.eco = ecoDef;
        out[k] = p;
    });
    // a file from before steer_on existed: the green wheel takes the (tuned) grey wheel's place
    if (s.steer && typeof s.steer === 'object' && !(s.steer_on && typeof s.steer_on === 'object')) {
        const st = out.steer;
        out.steer_on = Object.assign({}, st, { grey: undefined });
        delete out.steer_on.grey;
        if (st.eco) out.steer_on.eco = Object.assign({}, st.eco);
    }
    return out;
}

class MaskCutouts {
    constructor(o) {
        o = o || {};
        this.log = o.log || null;
        this.file = o.file || (o.dataDir ? path.join(o.dataDir, FILE) : null);
        this.cutouts = DEFAULT_CUTOUTS.map((c) => Object.assign({}, c));
        this.soft = DEFAULT_SOFT;
        this.symbols = defaultSymbols();
        this.version = 0;   /* bumps on every (re)load, so users can tell the config changed */
        this.source = 'default';
        this._mtime = -1;
        this._lastPoll = -Infinity;
    }

    /* Re-reads the file when it changed (at most every POLL_MS). */
    poll(nowMs) {
        if (!this.file || nowMs - this._lastPoll < POLL_MS) return;
        this._lastPoll = nowMs;
        let st;
        try { st = fs.statSync(this.file); } catch (e) { st = null; }
        const mtime = st ? st.mtimeMs : 0;
        if (mtime === this._mtime) return;
        this._mtime = mtime;
        if (!st) {
            if (this.source !== 'default') this._log('cutouts: ' + this.file + ' gone, back to defaults');
            this.cutouts = DEFAULT_CUTOUTS.map((c) => Object.assign({}, c));
            this.soft = DEFAULT_SOFT;
            this.symbols = defaultSymbols();
            this.source = 'default';
            this.version++;
            return;
        }
        try {
            const cfg = parseConfig(fs.readFileSync(this.file, 'utf8'));
            this.cutouts = cfg.cutouts;
            this.soft = cfg.soft;
            this.symbols = cfg.symbols;
            this.source = 'file';
            this.version++;
            this._log('cutouts: loaded ' + cfg.cutouts.length + ' from ' + this.file + ' (' + this.text(true) + ', soft ' + cfg.soft + ')');
        } catch (e) {
            this._log('cutouts: ignoring ' + this.file + ': ' + e.message);
        }
    }

    /* The host op's mask_cuts text: the first MAX_CUTS switched-on rects.
     * mlogoOn false drops the "mlogo" cut (the app's showMLogo setting). */
    text(mlogoOn) {
        const parts = [];
        for (let i = 0; i < this.cutouts.length && parts.length < MAX_CUTS; i++) {
            const c = this.cutouts[i];
            if (!c.on) continue;
            if (c.id === 'mlogo' && mlogoOn === false) continue;
            parts.push(c.x + ' ' + c.y + ' ' + c.w + ' ' + c.h);
        }
        return parts.join(' ');
    }

    _log(msg) {
        if (this.log && typeof this.log.info === 'function') this.log.info(msg);
    }
}

module.exports = { MaskCutouts, parseConfig, defaultSymbols, DEFAULT_CUTOUTS, DEFAULT_SOFT, DEFAULT_SYMBOLS, MAX_CUTS, FILE };
