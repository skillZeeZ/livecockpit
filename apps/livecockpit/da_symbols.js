'use strict';
/*
 * Driving-assistant symbols LiveCockpit shows over the FullView map, where the
 * KOMBI's own ones are hidden under it: ACC, steering assistant (DA+) with the
 * lane-change arrow, lane departure warning, traffic light.
 *
 * The pictures are BMW's own, read at run time from the car they run on: the
 * integrated owner's manual (IBA) carries every cluster telltale as a 108 px
 * RGBA PNG under /mnt/iba/ibaroot/common/img/<id>.png. Nothing of BMW's travels
 * in the package (same rule as bmw_font.js); a car without that file just
 * shows no symbol.
 *
 * State model (normalised; filled from the car's signals or a test scenario):
 *   { acc:   'off' | 'ready' | 'active' | 'warn',
 *     steer: 'off' | 'ready' | 'active' | 'warn' | 'critical',
 *     laneChange: null | { dir: 'left' | 'right', phase: 'pending' | 'active' },
 *     lane:  'off' | 'ready' | 'active' | 'warn',
 *     trafficLight: null | 'red' | 'green' | 'off' }
 */
const fs = require('fs');
const path = require('path');

const ICON_DIR = '/mnt/iba/ibaroot/common/img';

/* IBA picture ids (G31 LCI owner's manual, 2023). */
const ICON = {
    acc: { active: '1585714', ready: '1585717', warn: '1585716' },
    steer: { active: '1449147', ready: '1817777', warn: '1449244', critical: '1449256' },
    laneChange: { active: '1585720', pending: '1585721' },   // arrow on the left; mirrored for right
    lane: { active: '1449127', ready: '2009432', warn: '1957522' },
    traffic_light: { red: '1876607', green: '1876608', off: '1876609' },
};

/* Symbol ids and a German label for the tuner (all pictures are square). */
const SYMBOLS = {
    acc: { label: 'Abstandstempomat (ACC)' },
    steer: { label: 'Lenkassistent / Spurwechsel' },
    lane: { label: 'Spurverlassenswarnung' },
    traffic_light: { label: 'Ampel' },
};

const OFF = { acc: 'off', steer: 'off', laneChange: null, lane: 'off', trafficLight: null };

/* Test situations for the tuner (and the on-car preview file). */
const SCENARIOS = {
    off: { label: 'Alles aus', state: {} },
    acc_ready: { label: 'ACC bereit (grau)', state: { acc: 'ready' } },
    acc_active: { label: 'Nur Abstandstempomat aktiv', state: { acc: 'active' } },
    acc_warn: { label: 'ACC Übernahmeaufforderung (rot)', state: { acc: 'warn' } },
    da_plus: { label: 'DA+ aktiv (ACC + Lenken)', state: { acc: 'active', steer: 'active', lane: 'active' } },
    da_plus_steer_ready: { label: 'DA+: Lenken bereit (grau)', state: { acc: 'active', steer: 'ready', lane: 'ready' } },
    hands_on: { label: 'DA+: Hände ans Lenkrad (gelb)', state: { acc: 'active', steer: 'warn', lane: 'active' } },
    hands_on_critical: { label: 'DA+: Hände ans Lenkrad (rot)', state: { acc: 'active', steer: 'critical', lane: 'active' } },
    lc_left_pending: { label: 'Spurwechsel links – wartet', state: { acc: 'active', steer: 'active', lane: 'active', laneChange: { dir: 'left', phase: 'pending' } } },
    lc_left: { label: 'Spurwechsel links – aktiv', state: { acc: 'active', steer: 'active', lane: 'active', laneChange: { dir: 'left', phase: 'active' } } },
    lc_right_pending: { label: 'Spurwechsel rechts – wartet', state: { acc: 'active', steer: 'active', lane: 'active', laneChange: { dir: 'right', phase: 'pending' } } },
    lc_right: { label: 'Spurwechsel rechts – aktiv', state: { acc: 'active', steer: 'active', lane: 'active', laneChange: { dir: 'right', phase: 'active' } } },
    lane_only: { label: 'Nur Spurverlassenswarnung', state: { lane: 'active' } },
    lane_warn: { label: 'Spurverlassenswarnung löst aus (gelb)', state: { lane: 'warn' } },
    tl_red: { label: 'Ampel rot (+ ACC)', state: { acc: 'active', trafficLight: 'red' } },
    tl_green: { label: 'Ampel grün (+ ACC)', state: { acc: 'active', trafficLight: 'green' } },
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
        acc: pick(d.acc, ['off', 'ready', 'active', 'warn']),
        steer: pick(d.steer, ['off', 'ready', 'active', 'warn', 'critical']),
        laneChange: lc,
        lane: pick(d.lane, ['off', 'ready', 'active', 'warn']),
        trafficLight: ['red', 'green', 'off'].indexOf(d.trafficLight) >= 0 ? d.trafficLight : null,
    };
}

/* Which picture a symbol shows in this state: { id, mirror } or null (nothing). */
function symbolIcon(id, da) {
    if (id === 'acc') return da.acc !== 'off' ? { id: ICON.acc[da.acc] } : null;
    if (id === 'steer') {
        if (da.steer === 'off') return null;
        // the lane-change pictures are the green wheel with the arrow: only while steering is active
        if (da.laneChange && da.steer === 'active') return { id: ICON.laneChange[da.laneChange.phase], mirror: da.laneChange.dir === 'right' };
        return { id: ICON.steer[da.steer] };
    }
    if (id === 'lane') return da.lane !== 'off' ? { id: ICON.lane[da.lane] } : null;
    if (id === 'traffic_light') return da.trafficLight ? { id: ICON.traffic_light[da.trafficLight] } : null;
    return null;
}

function symbolShown(id, da) { return !!symbolIcon(id, da); }

/* A short key of what the symbol draws (repaint only when it changes). */
function symbolKey(id, da) {
    const ic = symbolIcon(id, da);
    return ic ? ic.id + (ic.mirror ? 'm' : '') : '-';
}

/* Box size of a symbol drawn `size` px high (pictures are square). */
function symbolSize(id, size) {
    const h = Math.max(8, Math.round(size));
    return { w: h, h };
}

/* Every picture id any state can use (the tuner pulls these from the car). */
function allIconIds() {
    const out = [];
    Object.keys(ICON).forEach((k) => Object.keys(ICON[k]).forEach((s) => { if (out.indexOf(ICON[k][s]) < 0) out.push(ICON[k][s]); }));
    return out;
}

/* Loads and caches the IBA pictures ({ w, h, rgba } straight alpha) from a folder. */
class IconSource {
    constructor(o) {
        o = o || {};
        this.dir = o.dir || ICON_DIR;
        this.log = o.log || null;
        this.decode = o.decode || require('./image_decode').decodeImage;
        this._cache = {};
    }
    get(id) {
        if (Object.prototype.hasOwnProperty.call(this._cache, id)) return this._cache[id];
        let img = null;
        try {
            const d = this.decode(fs.readFileSync(path.join(this.dir, id + '.png')));
            if (d && d.w && d.h && d.rgba) img = d;
        } catch (e) { /* not on this car */ }
        if (!img && this.log) this.log.warn('da symbols: picture ' + id + ' not found in ' + this.dir);
        this._cache[id] = img;
        return img;
    }
}

/*
 * Scales img into cv (cleared) with an area filter on premultiplied alpha, so the
 * 108 px pictures stay smooth at any size. mirror flips them left/right.
 */
function drawScaled(cv, img, mirror) {
    const W = cv.w, H = cv.h, sw = img.w, sh = img.h, s = img.rgba, d = cv.d;
    const fx = sw / W, fy = sh / H;
    for (let y = 0; y < H; y++) {
        const sy0 = y * fy, sy1 = sy0 + fy;
        for (let x = 0; x < W; x++) {
            const sx0 = x * fx, sx1 = sx0 + fx;
            let r = 0, g = 0, b = 0, a = 0, wsum = 0;
            for (let yy = Math.floor(sy0); yy < Math.ceil(sy1) && yy < sh; yy++) {
                const wy = Math.min(sy1, yy + 1) - Math.max(sy0, yy);
                if (wy <= 0) continue;
                for (let xx = Math.floor(sx0); xx < Math.ceil(sx1) && xx < sw; xx++) {
                    const wx = Math.min(sx1, xx + 1) - Math.max(sx0, xx);
                    if (wx <= 0) continue;
                    const w = wx * wy, si = (yy * sw + (mirror ? sw - 1 - xx : xx)) * 4, al = s[si + 3] * w;
                    r += s[si] * al; g += s[si + 1] * al; b += s[si + 2] * al; a += al; wsum += w;
                }
            }
            const di = (y * W + x) * 4;
            if (a <= 0 || wsum <= 0) { d[di] = d[di + 1] = d[di + 2] = d[di + 3] = 0; continue; }
            d[di] = Math.round(r / a); d[di + 1] = Math.round(g / a); d[di + 2] = Math.round(b / a);
            d[di + 3] = Math.round(a / wsum);
        }
    }
}

/* Paints symbol `id` for state `da` on cv (its box, cleared first). False: nothing to show. */
function paintSymbol(cv, id, da, icons) {
    cv.clear([0, 0, 0, 0]);
    const ic = symbolIcon(id, da);
    if (!ic || !icons) return false;
    const img = icons.get(ic.id);
    if (!img) return false;
    drawScaled(cv, img, !!ic.mirror);
    return true;
}

module.exports = {
    ICON_DIR, ICON, SYMBOLS, SCENARIOS, IconSource, allIconIds,
    scenarioState, normaliseState, symbolIcon, symbolShown, symbolKey, symbolSize, paintSymbol, drawScaled,
};
