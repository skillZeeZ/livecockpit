'use strict';
/*
 * Driving-assistant symbols LiveCockpit shows over the FullView map, where the
 * KOMBI's own ones are hidden under it: ACC, the DA+ steering wheel with its
 * lane-change arrows, lane departure warning, traffic light.
 *
 * Pictures, first one found wins:
 *   1. kombi: the KOMBI's own textures (ADASMinState_*), in the data folder da_kombi
 *      (pictures.json, { name: base64 PNG }; packed to da_kombi.pack by the build).
 *      That folder is made from the user's own programming data by
 *      tools/da-kombi/extract.js and is never part of the repository.
 *   2. iba: the integrated owner's manual on the car, every cluster telltale as a
 *      108 px RGBA PNG under /mnt/iba/ibaroot/common/img/<id>.png.
 * KOMBI pictures are drawn at their own scale (a symbol's box height `size` maps
 * to the KOMBI's box height), so a grey and a green wheel keep their relative
 * sizes; owner's-manual pictures are fitted into the box.
 *
 * State model (normalised; filled from the car's signals or a test scenario):
 *   { acc:   'off' | 'ready' | 'active' | 'warn' | 'override',
 *     steer: 'off' | 'ready' | 'active' | 'warn' | 'critical',
 *     laneChange: null | { dir: 'left' | 'right', phase: 'pending' | 'active' },
 *     lane:  'off' | 'ready' | 'active' | 'warn',
 *     trafficLight: null | 'red' | 'red_yellow' | 'yellow' | 'green' | 'off' }
 */
const fs = require('fs');
const path = require('path');

const ICON_DIR = '/mnt/iba/ibaroot/common/img';
const KOMBI_DIR = path.join(__dirname, 'da_kombi');
const KOMBI_FILE = 'pictures.json';

/* Owner's-manual picture ids (G31 LCI, 2023). */
const ICON = {
    acc: { active: '1585714', ready: '1585717', warn: '1585716', override: '1585715' },
    steer: { active: '1449147', ready: '1817777', warn: '1449244', critical: '1449256' },
    laneChange: { active: '1585720', pending: '1585721' },   // wheel + arrow on the left; mirrored for right
    lane: { active: '1449127', ready: '2009432', warn: '1957522' },
    traffic_light: { red: '1876607', green: '1876608', off: '1876609' },
};

/* KOMBI texture names (tools/da-kombi/extract.js WANTED). */
const KOMBI = {
    acc: { active: 'ADASMinState_ACC_Active', ready: 'ADASMinState_ACC_Inactive', warn: 'ADASMinState_ACC_Critical', override: 'ADASMinState_ACC_Override' },
    steer: { active: 'ADASMinState_LGAIcon_Active', ready: 'ADASMinState_LGAIcon_Inactive', warn: 'ADASMinState_LGAIcon_HOR', critical: 'ADASMinState_LGAIcon_TOR' },
    lc_left: { active: 'ADASMinState_LGA_Arrow_Left_Active', pending: 'ADASMinState_LGA_Arrow_Left_Inactive', critical: 'ADASMinState_LGA_Arrow_Left_TOR' },
    lc_right: { active: 'ADASMinState_LGA_Arrow_Right_Active', pending: 'ADASMinState_LGA_Arrow_Right_Inactive', critical: 'ADASMinState_LGA_Arrow_Right_TOR' },
    line_left: 'ADASMinState_LGA_Line_Left',
    line_right: 'ADASMinState_LGA_Line_Right',
};
/* tex_ucclights: 3 x 2 cells of 90 x 132 (lamps with glow), drawn over the housing as the
 * KOMBI does: tex_uccBG holds two layers of 61 x 102, the dark body (left) and the light
 * frame (right), stacked and centred on the lamps at (14.5, 17.5) in the cell */
const LIGHTS = 'tex_ucclights';
const HOUSING = { name: 'tex_uccBG', crops: [[0, 0, 61, 102], [61, 0, 61, 102]], at: [14.5, 17.5] };
const LIGHT_CELL = { red: [0, 0], red_yellow: [1, 0], off: [2, 0], green: [1, 1], yellow: [2, 1] };

/* Symbols: German label for the tuner, the KOMBI's box (w x h) and its aspect. */
const SYMBOLS = {
    acc: { label: 'Abstandstempomat (ACC)', box: [114, 62] },
    lc_left: { label: 'Spurwechsel-Pfeil links', box: [45, 56] },
    // the grey (ready) wheel; the KOMBI draws the green/yellow/red one larger (78/89 px against 60 px),
    // so that one has its own place and size (steer_on)
    steer: { label: 'Lenkassistent bereit (graues Lenkrad)', box: [89, 89], kombiW: 60 },
    steer_on: { label: 'Lenkassistent aktiv (grünes/gelbes/rotes Lenkrad)', box: [89, 89] },
    lc_right: { label: 'Spurwechsel-Pfeil rechts', box: [45, 56] },
    // the grey line the KOMBI shows beside the wheel on the lane-change side once the indicator is set
    line_left: { label: 'Spurwechsel-Linie links (Blinker)', box: [29, 120] },
    line_right: { label: 'Spurwechsel-Linie rechts (Blinker)', box: [28, 120] },
    lane: { label: 'Spurverlassenswarnung', box: [108, 108] },
    traffic_light: { label: 'Ampel', box: [90, 132] },
};
Object.keys(SYMBOLS).forEach((k) => { SYMBOLS[k].aspect = SYMBOLS[k].box[0] / SYMBOLS[k].box[1]; });

const OFF = { acc: 'off', steer: 'off', laneChange: null, laneLine: null, lane: 'off', trafficLight: null };
const LC = (dir, phase) => ({ acc: 'active', steer: 'active', lane: 'active', laneChange: { dir, phase }, laneLine: dir });

/* Test situations for the tuner (and the on-car preview file). */
const SCENARIOS = {
    off: { label: 'Alles aus', state: {} },
    acc_ready: { label: 'ACC bereit (grau)', state: { acc: 'ready' } },
    da_ready: { label: 'ACC + DA+ an, beide bereit (grau)', state: { acc: 'ready', steer: 'ready' } },
    acc_active: { label: 'Nur Abstandstempomat aktiv', state: { acc: 'active' } },
    acc_override: { label: 'ACC übersteuert (weiß)', state: { acc: 'override' } },
    acc_warn: { label: 'ACC Übernahmeaufforderung (rot)', state: { acc: 'warn' } },
    da_plus: { label: 'DA+ aktiv (ACC + Lenken)', state: { acc: 'active', steer: 'active', lane: 'active' } },
    da_plus_steer_ready: { label: 'DA+: Lenken bereit (grau)', state: { acc: 'active', steer: 'ready', lane: 'ready' } },
    hands_on: { label: 'DA+: Hände ans Lenkrad (gelb)', state: { acc: 'active', steer: 'warn', lane: 'active' } },
    hands_on_critical: { label: 'DA+: Hände ans Lenkrad (rot)', state: { acc: 'active', steer: 'critical', lane: 'active' } },
    lc_left_line: { label: 'Spurwechsel links – Blinker (graue Linie)', state: { acc: 'active', steer: 'active', lane: 'active', laneLine: 'left' } },
    lc_left: { label: 'Spurwechsel links – aktiv (grüner Pfeil + Linie)', state: LC('left', 'active') },
    lc_left_pending: { label: 'Spurwechsel links – grauer Pfeil', state: LC('left', 'pending') },
    lc_right_line: { label: 'Spurwechsel rechts – Blinker (graue Linie)', state: { acc: 'active', steer: 'active', lane: 'active', laneLine: 'right' } },
    lc_right: { label: 'Spurwechsel rechts – aktiv (grüner Pfeil + Linie)', state: LC('right', 'active') },
    lc_right_pending: { label: 'Spurwechsel rechts – grauer Pfeil', state: LC('right', 'pending') },
    lane_only: { label: 'Nur Spurverlassenswarnung', state: { lane: 'active' } },
    lane_warn: { label: 'Spurverlassenswarnung löst aus (gelb)', state: { lane: 'warn' } },
    tl_red: { label: 'Ampel rot (+ ACC)', state: { acc: 'active', trafficLight: 'red' } },
    tl_red_yellow: { label: 'Ampel rot-gelb (+ ACC)', state: { acc: 'active', trafficLight: 'red_yellow' } },
    tl_green: { label: 'Ampel grün (+ ACC)', state: { acc: 'active', trafficLight: 'green' } },
    tl_yellow: { label: 'Ampel gelb (+ ACC)', state: { acc: 'active', trafficLight: 'yellow' } },
    tl_off: { label: 'Ampel erkannt, ohne Phase (+ ACC)', state: { acc: 'active', trafficLight: 'off' } },
};

function scenarioState(id) {
    const s = SCENARIOS[id];
    return Object.assign({}, OFF, s ? s.state : {});
}

function normaliseState(da) {
    const d = da && typeof da === 'object' ? da : {};
    const pick = (v, ok) => (ok.indexOf(v) >= 0 ? v : 'off');
    const lc = d.laneChange && (d.laneChange.dir === 'left' || d.laneChange.dir === 'right')
        ? { dir: d.laneChange.dir, phase: d.laneChange.phase === 'active' ? 'active' : 'pending' } : null;
    return {
        acc: pick(d.acc, ['off', 'ready', 'active', 'warn', 'override']),
        steer: pick(d.steer, ['off', 'ready', 'active', 'warn', 'critical']),
        laneChange: lc,
        laneLine: d.laneLine === 'left' || d.laneLine === 'right' ? d.laneLine : null,
        lane: pick(d.lane, ['off', 'ready', 'active', 'warn']),
        trafficLight: Object.keys(LIGHT_CELL).indexOf(d.trafficLight) >= 0 ? d.trafficLight : null,
    };
}

const K = (name, crop) => ({ src: 'kombi', name, crop: crop || null });
const I = (id, mirror) => (id ? { src: 'iba', id, mirror: !!mirror } : null);

/*
 * The pictures symbol `id` may show in state `da`, best first: [{ src: 'kombi', name, crop } |
 * { src: 'iba', id, mirror }]. Empty: the symbol is not shown.
 */
function symbolCandidates(id, da) {
    const out = [];
    const add = (c) => { if (c) out.push(c); };
    if (id === 'acc' && da.acc !== 'off') { add(K(KOMBI.acc[da.acc])); add(I(ICON.acc[da.acc])); }
    if (id === 'line_left' || id === 'line_right') {
        if (da.laneLine && da.steer !== 'off' && id === 'line_' + da.laneLine) add(K(KOMBI[id]));
    }
    // grey wheel in its own place; green / yellow / red in steer_on's (the KOMBI draws those larger)
    if ((id === 'steer' && da.steer === 'ready') || (id === 'steer_on' && da.steer !== 'off' && da.steer !== 'ready')) {
        add(K(KOMBI.steer[da.steer]));
        // owner's manual: one picture of the wheel with the lane-change arrow
        if (da.laneChange && da.steer === 'active') add(I(ICON.laneChange[da.laneChange.phase], da.laneChange.dir === 'right'));
        else add(I(ICON.steer[da.steer]));
    }
    if ((id === 'lc_left' || id === 'lc_right') && da.laneChange && da.steer !== 'off' && id === 'lc_' + da.laneChange.dir) {
        add(K(KOMBI[id][da.steer === 'critical' ? 'critical' : da.laneChange.phase]));
    }
    if (id === 'lane' && da.lane !== 'off') add(I(ICON.lane[da.lane]));
    if (id === 'traffic_light' && da.trafficLight) {
        const c = LIGHT_CELL[da.trafficLight];
        add(Object.assign(K(LIGHTS, [c[0] * 90, c[1] * 132, 90, 132]), { under: HOUSING }));
        add(I(ICON.traffic_light[da.trafficLight]));
    }
    return out;
}

function candidateKey(c) {
    if (!c) return '-';
    if (c.src === 'iba') return c.id + (c.mirror ? 'm' : '');
    return c.name.replace(/^ADASMinState_/, '') + (c.crop ? '@' + c.crop[0] + ',' + c.crop[1] : '') + (c.under ? '+' + c.under.name : '');
}

/* Box size of a symbol drawn `size` px high (width from the KOMBI box's aspect). */
function symbolSize(id, size) {
    const h = Math.max(8, Math.round(size));
    const s = SYMBOLS[id];
    return { w: Math.max(4, Math.round(h * (s ? s.aspect : 1))), h };
}

/* Every owner's-manual id any state can use (the tuner pulls these from the car). */
function allIconIds() {
    const out = [];
    Object.keys(ICON).forEach((k) => Object.keys(ICON[k]).forEach((s) => { if (out.indexOf(ICON[k][s]) < 0) out.push(ICON[k][s]); }));
    return out;
}

/* Reads the KOMBI pictures: the build's da_kombi.pack, else the plain folder. */
function readKombi(dir) {
    try {
        let pack = null;
        try { pack = require('./kit/pack'); } catch (e) { /* source tree: no kit next to us */ }
        if (pack) {
            const j = pack.open(dir).json(KOMBI_FILE);
            if (j && Object.keys(j).length) return j;
        }
        return JSON.parse(fs.readFileSync(path.join(dir, KOMBI_FILE), 'utf8'));
    } catch (e) {
        return null;
    }
}

/* Loads and caches the pictures ({ w, h, rgba } straight alpha). */
class PictureSource {
    constructor(o) {
        o = o || {};
        this.dir = o.dir || ICON_DIR;
        this.kombiDir = o.kombiDir === undefined ? KOMBI_DIR : o.kombiDir;
        this.log = o.log || null;
        this.decode = o.decode || require('./image_decode').decodeImage;
        this._cache = {};
        this._kombi = undefined;
    }
    kombiAvailable() {
        if (this._kombi === undefined) {
            this._kombi = this.kombiDir ? readKombi(this.kombiDir) : null;
            if (this.log) this.log.info('da symbols: ' + (this._kombi ? Object.keys(this._kombi).length + ' KOMBI pictures' : 'no KOMBI pictures, owner\'s manual only'));
        }
        return !!this._kombi;
    }
    _png(buf) {
        try {
            const d = this.decode(buf);
            return d && d.w && d.h && d.rgba ? d : null;
        } catch (e) { return null; }
    }
    get(c) {
        if (!c) return null;
        const key = c.src + ':' + (c.src === 'iba' ? c.id : c.name);
        if (Object.prototype.hasOwnProperty.call(this._cache, key)) return this._cache[key];
        let img = null;
        if (c.src === 'kombi') {
            if (this.kombiAvailable() && this._kombi[c.name]) img = this._png(Buffer.from(this._kombi[c.name], 'base64'));
        } else {
            try { img = this._png(fs.readFileSync(path.join(this.dir, c.id + '.png'))); } catch (e) { /* not on this car */ }
            if (!img && this.log) this.log.warn('da symbols: picture ' + c.id + ' not found in ' + this.dir);
        }
        this._cache[key] = img;
        return img;
    }
    /* The first candidate whose picture exists: { c, img } or null. */
    pick(cands) {
        for (let i = 0; i < cands.length; i++) {
            const img = this.get(cands[i]);
            if (img) return { c: cands[i], img };
        }
        return null;
    }
}

/*
 * Draws img's rect src [sx, sy, sw, sh] into cv's rect [dx, dy, dw, dh] (fractional) with an
 * area filter on premultiplied alpha; mirror flips the source left/right.
 */
function drawImage(cv, img, src, dst, mirror) {
    const [sx, sy, sw, sh] = src, [dx, dy, dw, dh] = dst;
    const W = cv.w, H = cv.h, s = img.rgba, d = cv.d, iw = img.w;
    const fx = sw / dw, fy = sh / dh;
    const x0 = Math.max(0, Math.floor(dx)), x1 = Math.min(W, Math.ceil(dx + dw));
    const y0 = Math.max(0, Math.floor(dy)), y1 = Math.min(H, Math.ceil(dy + dh));
    for (let y = y0; y < y1; y++) {
        const ty0 = Math.max(y, dy), ty1 = Math.min(y + 1, dy + dh);
        if (ty1 <= ty0) continue;
        const sy0 = sy + (ty0 - dy) * fy, sy1 = sy + (ty1 - dy) * fy;
        for (let x = x0; x < x1; x++) {
            const tx0 = Math.max(x, dx), tx1 = Math.min(x + 1, dx + dw);
            if (tx1 <= tx0) continue;
            const cover = (tx1 - tx0) * (ty1 - ty0);
            const sx0 = (tx0 - dx) * fx, sx1 = (tx1 - dx) * fx;
            let r = 0, g = 0, b = 0, a = 0, wsum = 0;
            for (let yy = Math.floor(sy0); yy < Math.ceil(sy1) && yy < sy + sh; yy++) {
                const wy = Math.min(sy1, yy + 1) - Math.max(sy0, yy);
                if (wy <= 0) continue;
                for (let xx = Math.floor(sx0); xx < Math.ceil(sx1) && xx < sw; xx++) {
                    const wx = Math.min(sx1, xx + 1) - Math.max(sx0, xx);
                    if (wx <= 0) continue;
                    const col = sx + (mirror ? sw - 1 - xx : xx);
                    const w = wx * wy, si = (yy * iw + col) * 4, al = s[si + 3] * w;
                    r += s[si] * al; g += s[si + 1] * al; b += s[si + 2] * al; a += al; wsum += w;
                }
            }
            if (a <= 0 || wsum <= 0) continue;
            // source over what is already there (edge pixels partly covered)
            const di = (y * W + x) * 4, sa = (a / wsum) * cover / 255, da = d[di + 3] / 255;
            const oa = sa + da * (1 - sa);
            if (oa <= 0) continue;
            const kd = da * (1 - sa);
            d[di] = Math.round(((r / a) * sa + d[di] * kd) / oa);
            d[di + 1] = Math.round(((g / a) * sa + d[di + 1] * kd) / oa);
            d[di + 2] = Math.round(((b / a) * sa + d[di + 2] * kd) / oa);
            d[di + 3] = Math.round(oa * 255);
        }
    }
}

/* Where picture choice c of symbol id goes in a W x H box: [dx, dy, dw, dh] and its source rect. */
function placement(id, c, img, W, H) {
    const src = c.crop ? c.crop.slice() : [0, 0, img.w, img.h];
    let scale;
    if (c.src === 'kombi') {
        scale = H / (SYMBOLS[id] ? SYMBOLS[id].box[1] : src[3]);                        // the KOMBI's own scale
        if (SYMBOLS[id] && SYMBOLS[id].kombiW) scale *= SYMBOLS[id].kombiW / src[2];    // all states one size
    }
    else scale = Math.min(W / src[2], H / src[3]);                                     // fit
    const dw = src[2] * scale, dh = src[3] * scale;
    return { src, dst: [(W - dw) / 2, (H - dh) / 2, dw, dh] };
}

/* What symbol id draws for state da with these pictures: { c, img } or null. */
function symbolChoice(id, da, pics) {
    const cands = symbolCandidates(id, da);
    return cands.length && pics ? pics.pick(cands) : null;
}

function symbolShown(id, da) { return symbolCandidates(id, da).length > 0; }

/* A short key of what the symbol draws (repaint only when it changes); '-' = nothing. */
function symbolKey(id, da, pics) {
    if (!pics) return candidateKey(symbolCandidates(id, da)[0]);
    const ch = symbolChoice(id, da, pics);
    return ch ? candidateKey(ch.c) : '-';
}

/* Paints symbol id for state da on cv (its box, cleared first). False: nothing to show. */
/* opts.grey (0..1): opacity of the grey ("Inactive") KOMBI picture; the KOMBI draws grey ACC faint. */
function isGrey(c) { return !!(c && c.src === 'kombi' && /Inactive/.test(c.name)); }
function paintSymbol(cv, id, da, pics, opts) {
    cv.clear([0, 0, 0, 0]);
    const ch = symbolChoice(id, da, pics);
    if (!ch) return false;
    const fade = opts && isGrey(ch.c) && opts.grey >= 0 && opts.grey < 1 ? opts.grey : 1;
    const p = placement(id, ch.c, ch.img, cv.w, cv.h);
    const u = ch.c.under, uImg = u && pics.get({ src: 'kombi', name: u.name });
    if (uImg) {
        // a part drawn first, in the same scale (the traffic light's housing)
        const k = p.dst[2] / p.src[2];
        for (const cr of u.crops) drawImage(cv, uImg, cr, [p.dst[0] + u.at[0] * k, p.dst[1] + u.at[1] * k, cr[2] * k, cr[3] * k], false);
    }
    drawImage(cv, ch.img, p.src, p.dst, !!ch.c.mirror);
    if (fade < 1) for (let i = 3; i < cv.d.length; i += 4) cv.d[i] = Math.round(cv.d[i] * fade);
    return true;
}

module.exports = {
    ICON_DIR, KOMBI_DIR, KOMBI_FILE, ICON, KOMBI, SYMBOLS, SCENARIOS, PictureSource, IconSource: PictureSource, allIconIds,
    scenarioState, normaliseState, symbolCandidates, symbolChoice, symbolShown, symbolKey, symbolSize, paintSymbol, isGrey, drawImage, placement,
};
