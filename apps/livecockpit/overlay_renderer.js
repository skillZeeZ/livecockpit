'use strict';
/**
 * overlay_renderer.js - manages ClusterRender layers across:
 *   - hud (800x480 on 0x323):
 *       * hud_road (132, 100, 544x38) : Full-width top-row road name + green highway exit square [14B],
 *         matching stock BMW HUD's full-width top street banner so long road names never clip.
 *       * hud_main (136, 100, 260x100): 3-line configurable upper-left telemetry (y=100..200, strictly above ACC y=202);
 *         automatically shifts into compact Row-2 layout (y=140..198) whenever `hud_road` occupies Row 1,
 *         and overlays cleanly on top of waze-on-cluster's HUD projection.
 *       * hud_nav  (412, 140, 264x232): Right-side vector turn-by-turn & 6-lane guidance
 *         (auto-yielding 0x323 ONLY when BMW HUD switches to an intersection mini-map, or hiding hud_nav over Waze HUD).
 *   - panel (1920x720 on slot 0x203, scene 0x010004f8): 5 outer zones + Right-Wing Media / Trip Widget
 *       1. below_speed  (392, 429, 214x84)  : Aligned under speed digits, clear of center map
 *       2. gear_d       (1463, 650, 74x56)  : White shift position 1..8 strictly right of GEAR_WIN (1380..1460)
 *       3. brake_rail   (1280, 609, 296x31) : 20-segment right-to-left DSC hydraulic brake bar (hidden in Park)
 *       4. corner_left  (8, 643, 116x66)    : Large Oil + Coolant temperatures (always visible)
 *       5. corner_right (1816, 643, 98x66)  : Large HV Battery % SoC (or Batt Temp / IAT / GBX / 12V)
 *       6. right_widget (1244, 214, 312x266): Re-implemented Right-Wing Widget (Full-color Album Art + Song +
 *          Progress Bar & Trip/Powertrain view, cycled with the left-stalk BC button).
 *   - map (1088x480 on 0x100, contend: 0): optional Map-Slot-Only mode over waze-on-cluster when user prefers
 *       KOMBI4's stock right-side BC widget.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const path = require('path');
const { ClusterRender, DEFAULT_PATH } = require('./cluster_render_client');
const { Canvas } = require('./kit/canvas');
const fontsMod = require('./kit/fonts');
const { t: tr, getLanguage } = require('./kit/i18n');
const { installStockBmwFonts, getFontSource } = require('./bmw_font');
const {
    formatTemp, formatSpeed, formatEvEff, formatEvKwh100, formatFuelEff, formatPress, formatPowerKw,
} = require('./units');
// Vehicle Health tile: top-down car (Hyperionism Cockpit+ v0.9.29)
const { getCarTopSchematic } = require('./car_schematic');
const {
    NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
    drawHudNav, drawHudRoadBanner, drawExitBadge, measureExitBadge, hudNavKey, hudRoadKey,
} = require('./hud_nav_renderer');
const { drawArrow } = require('./redline_hud_nav');
const { metres } = require('./redline_nav');
const { buildStockBackdrop } = require('./image_decode');
const { MaskCutouts } = require('./mask_cutouts');
const { CenterMirrorLink } = require('./center_mirror_link');
const daSymbols = require('./da_symbols');

/* <dataDir>/da-scenario.json: { "scenario": "<da_symbols SCENARIOS id>" } shows that
 * test situation on the car (written by the PC cutout tuner); delete it to go back. */
const DA_SCENARIO_FILE = 'da-scenario.json';
const { COVER_SIDE, computeTitleMarquee, resolveRightWidgetPage } = require('./media_tracker');
const { computeIceBatteryCharge } = require('./signals');
const { LayoutStore, resolveWidgetRect } = require('./layout_config');

const DEFAULT_CONF_DIR = '/var/opt/cluster-render';
const DEFAULT_CR_STATUS = '/run/cluster-render/status.txt';
const DEFAULT_WAZE_STATUS = '/run/waze-on-cluster/status.json';
const ICE_CHARGE_MAX_KW = 15.0;
const BOLT_ROWS = [
    [4, 3], [3, 4], [3, 3], [2, 4], [1, 4],
    [0, 8], [0, 8],
    [3, 4], [3, 3], [2, 4], [2, 3], [1, 3], [1, 2],
];

function boltWidth(heightPx) {
    const h = typeof heightPx === 'number' && heightPx > 0 ? heightPx : 13;
    return h <= 14 ? 8 : Math.max(8, Math.round(h * 0.60));
}

const SPEED_GLYPH_CHARS = ['-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** Speed digit font family: 'heavy' (BMW original), 'num' (Classic BMW OEM) or 'sport'. */
function speedFontKey(styleOpt) {
    if (styleOpt === 'bmw') return 'heavy';
    return (styleOpt === 'oem' || styleOpt === 'num') ? 'num' : 'sport';
}

function buildSpeedGlyphAtlas(fontFamily, pxSize) {
    const sz = clamp(Math.round(Number(pxSize) || 84), 32, 128);
    const f = fontsMod.get(fontFamily, sz, '0123456789-');
    if (!f) return null;

    const items = [];
    let minOy = 0;
    let maxBot = 8;
    let widest = 2;
    let sumW = 2;

    for (let i = 0; i < SPEED_GLYPH_CHARS.length; i++) {
        const ch = SPEED_GLYPH_CHARS[i];
        const cp = ch.charCodeAt(0);
        const rg = fontsMod.resolveGlyph(f, cp);
        if (!rg || !rg.g || !rg.font || !rg.font.alpha) return null;
        const rf = rg.font;
        const sc = sz / rf.size;
        const [gx, gy, gw, gh, ox, oy, adv] = rg.g;
        const w = Math.max(1, Math.ceil(gw * sc));
        const h = Math.max(1, Math.ceil(gh * sc));
        const oxScaled = Math.round(ox * sc);
        const oyScaled = Math.round(oy * sc);
        const advScaled = Math.max(1, Math.round(adv * sc));
        if (oyScaled < minOy) minOy = oyScaled;
        if (oyScaled + h > maxBot) maxBot = oyScaled + h;
        if (w + 4 > widest) widest = w + 4;
        sumW += w + 2;
        items.push({ cp, rf, gx, gy, gw, gh, sc, w, h, ox: oxScaled, oy: oyScaled, adv: advScaled, x: 0, y: 0 });
    }

    const baselineY = Math.max(2, -Math.floor(minOy) + 2);
    const line = Math.max(16, baselineY + Math.ceil(maxBot) + 2);
    // Shelf-pack glyphs with 4px empty padding so 2px shadow dilation & bilinear filtering never bleed
    const pad = 4;
    const targetW = Math.min(1024, Math.max(widest + pad * 2, sumW + items.length * pad));
    let atlasW = 64;
    while (atlasW < targetW && atlasW < 1024) atlasW *= 2;
    if (widest + pad * 2 > atlasW && atlasW < 2048) {
        while (atlasW < widest + pad * 2 && atlasW < 2048) atlasW *= 2;
    }

    let curX = pad;
    let curY = pad;
    let shelfH = 0;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const cellW = it.w + 4;
        const cellH = it.h + 4;
        if (curX + cellW + pad > atlasW) {
            curX = pad;
            curY += shelfH + pad;
            shelfH = 0;
        }
        it.cellX = curX;
        it.cellY = curY;
        it.cellW = cellW;
        it.cellH = cellH;
        it.x = curX + 2;
        it.y = curY + 2;
        curX += cellW + pad;
        if (cellH > shelfH) shelfH = cellH;
    }
    const rawH = Math.max(16, curY + shelfH + pad);
    const atlasH = (rawH + 3) & ~3;
    if (atlasW > 2048 || atlasH > 2048) return null;

    const pixels = Buffer.alloc(atlasW * atlasH);
    const shadowPixels = Buffer.alloc(atlasW * atlasH);
    const glyphSpecs = [];
    const shadowSpecs = [];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const lineTop = baselineY + it.oy;
        const src = it.rf.alpha;
        const srcAtlasW = it.rf.atlasW || it.gw;
        if (it.gw > 0 && it.gh > 0 && it.y >= 0 && it.y + it.h <= atlasH && it.x >= 0 && it.x + it.w <= atlasW) {
            for (let y = 0; y < it.h; y++) {
                const sy = it.gy + Math.min(it.gh - 1, Math.floor(y / it.sc));
                const dstOff = (it.y + y) * atlasW + it.x;
                const srcRow = sy * srcAtlasW;
                for (let x = 0; x < it.w; x++) {
                    const sx = it.gx + Math.min(it.gw - 1, Math.floor(x / it.sc));
                    pixels[dstOff + x] = src[srcRow + sx] || 0;
                }
            }
            // Build 2px dilated bold shadow glyph inside [cellX..cellX+cellW, cellY..cellY+cellH]
            for (let cy = 0; cy < it.cellH; cy++) {
                const gyOut = it.cellY + cy;
                const dstRow = gyOut * atlasW;
                for (let cx = 0; cx < it.cellW; cx++) {
                    const gxOut = it.cellX + cx;
                    let mx = 0;
                    for (let dy = -2; dy <= 2; dy++) {
                        const py = gyOut + dy;
                        if (py < it.y || py >= it.y + it.h) continue;
                        const pRow = py * atlasW;
                        for (let dx = -2; dx <= 2; dx++) {
                            if (dx * dx + dy * dy > 5) continue;
                            const px = gxOut + dx;
                            if (px < it.x || px >= it.x + it.w) continue;
                            const v = pixels[pRow + px];
                            if (v > mx) mx = v;
                        }
                    }
                    shadowPixels[dstRow + gxOut] = mx;
                }
            }
        }
        glyphSpecs.push(
            it.cp + ':' + it.x + ',' + it.y + ',' + it.w + ',' + it.h + ',' + it.ox + ',' + lineTop + ',' + it.adv
        );
        shadowSpecs.push(
            it.cp + ':' + it.cellX + ',' + it.cellY + ',' + it.cellW + ',' + it.cellH + ',' + (it.ox - 2) + ',' + (lineTop - 2) + ',' + it.adv
        );
    }

    return {
        w: atlasW,
        h: atlasH,
        pixels,
        shadowPixels,
        line,
        baselineY,
        glyphs: glyphSpecs.join(' '),
        shadowGlyphs: shadowSpecs.join(' '),
    };
}

function drawLightningBolt(cv, x0, y0, col, heightPx) {
    const h = typeof heightPx === 'number' && heightPx > 0 ? heightPx : 13;
    if (h <= 14) {
        cv.fillRect(x0 + 3, y0 - 1, 5, 1, COL.outline);
        for (let r = 0; r < BOLT_ROWS.length; r++) {
            const dx = BOLT_ROWS[r][0];
            const w = BOLT_ROWS[r][1];
            cv.fillRect(x0 + dx - 1, y0 + r, w + 2, 1, COL.outline);
        }
        cv.fillRect(x0, y0 + BOLT_ROWS.length, 4, 1, COL.outline);
        for (let r = 0; r < BOLT_ROWS.length; r++) {
            cv.fillRect(x0 + BOLT_ROWS[r][0], y0 + r, BOLT_ROWS[r][1], 1, col);
        }
        return 8;
    }
    const w = boltWidth(h);
    const drawPair = (ox, oy, c) => {
        const x = x0 + ox;
        const y = y0 + oy;
        cv.triangle([
            [x + w * 0.66, y],
            [x, y + h * 0.55],
            [x + w * 0.54, y + h * 0.55],
        ], c);
        cv.triangle([
            [x + w, y + h * 0.45],
            [x + w * 0.34, y + h],
            [x + w * 0.46, y + h * 0.45],
        ], c);
    };
    const r = h >= 24 ? 1.5 : 1;
    drawPair(-r, 0, COL.outline);
    drawPair(r, 0, COL.outline);
    drawPair(0, -r, COL.outline);
    drawPair(0, r, COL.outline);
    drawPair(-1, -1, COL.outline);
    drawPair(1, 1, COL.outline);
    drawPair(0, 0, col);
    return w;
}

// Shifted +16px down so there is generous breathing room under the main digital speed digits while clearing the traffic light sign (>=536)
const BELOW_SPEED_BASE = { x: 392, y: 445, w: 214, h: 84 };
// Strictly x >= 1461 so we NEVER overlap KOMBI4's GEAR_WIN (1380..1460), which both clips digits
// and latches BMW's safety BLACK_BOX over the Right Wing (1406..1597, 342..419).
const GEAR_D_BASE = { x: 1461, y: 650, w: 26, h: 56 };
// Compact stacked OEM 'CABIN' micro-header + HVAC-colored interior temp between gear_d (1461..1487) and stock ambient (+57°F at 1540+)
const CABIN_TEMP_BASE = { x: 1488, y: 654, w: 51, h: 50 };
const BRAKE_RAIL_BASE = { x: 1280, y: 609, w: 296, h: 31 };
const CORNER_LEFT_BASE = { x: 8, y: 643, w: 116, h: 66 };
// Bottom-right corner readout below battery icon (12V SoC % by default now that PHEV HV SoC overlays the HV battery gauge)
const CORNER_RIGHT_BASE = { x: 1816, y: 646, w: 98, h: 66 };
// PHEV-only HV Battery SoC % overlay centered inside the upper dark pocket of the bottom-right HV battery sub-gauge (well above the 50 mark)
const HV_SOC_GAUGE_BASE = { x: 1796, y: 452, w: 92, h: 56 };
// Right-Wing Gauge & Widget pocket (1244..1780, 88..608): full-wing calibrated gauge-face artwork backdrop
// (including pointed top-left eyebrow handle & full outer-right bezel curve down to y=601) with cover top-left at world (1376, 164)
const RIGHT_WIDGET_BASE = { x: 1244, y: 88, w: 536, h: 520 };
// Frameless motorsport speedometer digits + right-aligned OEM-style unit
const SPEED_BASE = { x: 334, y: 310, w: 296, h: 108 };
// Per-drive-mode vertical nudge of the speed block (the gear block rides along, anchored to it). The
// rule sits above the digits in Eco and below them in the other modes, which shifts the visual centre,
// so each mode needs its own offset to land on the stock digit line. Tuned on-car by the user.
const MODE_SPEED_NUDGE_Y = { eco: 20, sport: -10, comfort: -10, electric: -10 };
function modeSpeedNudgeY(mode) { return (mode && MODE_SPEED_NUDGE_Y[mode] !== undefined) ? MODE_SPEED_NUDGE_Y[mode] : -10; }
// Freely movable gear badge when gearDisplay='below_speed' is nudged or lines 1&2 are off
const GEAR_BADGE_BASE = { x: 460, y: 472, w: 76, h: 40 };
// Top-center 5AU camera pocket iOS turn card (stock OEM KOMBI4 already renders bottom lane bar)
const TURN_CARD_BASE = { x: 760, y: 18, w: 400, h: 96 };
// Auto-drop (px) applied to the top-centre turn card when the M-logo cutout pocket is on,
// so the card clears the exposed stock M-logo. Tunable; only used when the user has not set
// their own turnCardNudgeY or a custom guidance_turn_card layout position.
const MLOGO_TURN_CARD_AUTO_DY = 72;
// No-phone gate: keep the cluster layout this long after the phone's cluster stream was last live.
const PHONE_GATE_HOLD_MS = 8000;
// Bottom-center iOS arrival ETA capsule (lifted +20px to clear parked 'Total ... km' odometer row)
const ETA_PILL_BASE = { x: 760, y: 628, w: 400, h: 46 };
// BMW original: inside the CarPlay map, above the lower edge of the visible map (panel y ~590), centred
const ETA_PILL_BASE_OEM = { x: 690, y: 526, w: 540, h: 50 };

// Strictly y=100..200 (<= 202 Assisted Driving / ACC set-speed & green car keep-out)
const HUD_BASE = { x: 136, y: 100, w: 268, h: 100 };
// Dedicated Lead-Car Headway badge right above BMW's green ACC car (x=284..404 < 405 nav, y=139..180 > 138 road & well above Row 3 brake)
const HUD_HEADWAY_BASE = { x: 284, y: 139, w: 120, h: 41 };
// Full-width top-row street & highway exit badge banner (x=132..676 <= 680, y=100..138)
const HUD_ROAD_BASE = { x: 132, y: 100, w: HUD_ROAD_W, h: HUD_ROAD_H };
// Right-side HUD turn-by-turn arrow & lane guidance below road banner (x=412..676 <= 680, y=140..372 <= 380)
const HUD_NAV_BASE = { x: 412, y: 140, w: HUD_NAV_W, h: HUD_NAV_H };

// Slot 0x100 (1088x480 at world 416,120): borderless side-bottom readouts leaving center route x=368..680 100% clear
const MAP_SPEED_RECT = { x: 16, y: 325, w: 204, h: 84 };
const MAP_LEFT_RECT = { x: 186, y: 380, w: 182, h: 68 };
const MAP_RIGHT_RECT = { x: 680, y: 374, w: 228, h: 74 };
// Slot 0x100 (1088x480) Pure Native mode navigation cards (centered at x=544, contend: false)
const MAP_TURN_CARD_BASE = { x: 354, y: 12, w: 380, h: 90 };
const MAP_ETA_PILL_BASE = { x: 364, y: 422, w: 360, h: 44 };

const CLUSTER_LAYER_NAMES = ['below_speed', 'gear_d', 'brake_rail', 'corner_left', 'corner_right'];
const PANEL_ALL_LAYERS = [
    'below_speed', 'gear_d', 'gear_badge', 'cabin_temp', 'brake_rail', 'corner_left', 'corner_right',
    'hv_soc_gauge', 'right_widget', 'speed', 'guidance_turn_card', 'eta_pill',
];
const MAP_LAYER_NAMES = ['map_speed', 'map_left', 'map_right'];
const MAP_NAV_LAYER_NAMES = ['map_turn_card', 'map_eta_pill'];

const COL = {
    clear: [0, 0, 0, 0],
    outline: [2, 6, 12, 242],
    shadow: [4, 8, 14, 224],
    white: '#f2f5fa',
    cyan: '#38c7ff',
    mediaCyan: '#45d6ff',
    icyBlue: '#5bc8ff',
    softBlue: '#9ec5eb',
    tagBlue: '#7fb8f0',
    tagGray: '#b4bcc6',
    mediaSub: '#cbd2dc',
    mediaTime: '#d4dbe4',
    amber: '#ffb347',
    orange: '#f97316',
    red: '#ef4444',
    dim: '#9ec5eb',
    label: '#7fb8f0',
    railDim: [48, 66, 90, 125],
    mapRailDim: [38, 62, 92, 185],
    progTrack: [36, 56, 78, 175],
    tileBg: [16, 28, 46, 235],
    tileRim: [68, 112, 160, 180],
    divider: [80, 125, 175, 105],
};

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// media card geometry shared by the painter and the marquee fast path
const MEDIA_FG_CX = 220;                 // coverX 132 + 176 / 2
const MEDIA_TITLE_BASELINE = 338;
const MEDIA_TITLE_BAND_Y0 = MEDIA_TITLE_BASELINE - 42;   // marquee strip top (stripBaseY 42)
const MEDIA_TITLE_BAND_Y1 = MEDIA_TITLE_BAND_Y0 + 56;    // strip height 56
const MEDIA_PROG_BAND_Y0 = 398;                           // remaining-time label (baseline 426) ..
const MEDIA_PROG_BAND_Y1 = 458;                           // .. progress bar (440..452)

/**
 * Big number of the curved gauge while driving electrically: the same net kWh/100 km as the BMW page. The km/kWh
 * value stops at 19 (5.3 kWh/100 km); it stays for mi/kWh and below 10 km/h, where there is no net value.
 */
function evHeadline(e, units) {
    const calm = formatEvEff(e && e.evKmPerKwh, units);
    const net = e && e.evKwh100;
    return (typeof net === 'number' && isFinite(net) && calm.value !== '---' && calm.unit !== 'mi/kWh') ? formatEvKwh100(net, units) : calm;
}

/**
 * Efficiency values as the driver should read them: the tracker's 1 Hz display stage
 * (BMW-like) replaces the raw per-sample instant values, so every widget shows the
 * same calm number and render keys change at most once per second.
 */
function effDisplayView(e) {
    if (!e) return {};
    if (typeof e.dispSeq !== 'number' || e.dispSeq < 1) return e;   // no display window yet
    const fin = (v) => typeof v === 'number' && isFinite(v);
    return Object.assign({}, e, {
        fuelInstLPer100km: e.fuelDispL100,
        fuelLPer100km: fin(e.fuelDispL100) ? clamp(e.fuelDispL100, 0.5, 99.9) : (fin(e.lPerHour) ? null : e.fuelLPer100km),
        lPerHour: e.lPerHourDisp,
        isDfco: Boolean(e.isDfcoDisp),
        evInstKmPerKwh: e.evDispKmPerKwh,
        evKmPerKwh: e.evDispKmPerKwh,
        evKwh100: e.evDispKwh100,
    });
}

// "BMW original" palette, sampled from the stock KOMBI4 on-board computer card.
// remaining time in the arrival capsule: the green of the phone's own CarPlay pill
const ETA_GREEN = '#34c759';
// BMW original right cards (range, efficiency): first line. A gentle drop below the original 150 for
// breathing room under the ETA line; 246 (stock oem2.jpeg range card) sat far too low on the car.
const OEM_CARD_TOP = 185;
const OEM = {
    value: '#f4f5f7',
    label: '#c9ced6',
    rule: [142, 147, 156, 215],   // native mid-grey (KI_3D_SCALES_SECONDAY #8e939c): greyer than before, lighter than km/h
    accent: '#46b4f5',
    accentRgba: [70, 180, 245, 255],
    icon: [214, 220, 228, 255],
};

// Native KOMBI4 speed-unit grey (KI_CURSPEED_UNIT from bmw/id7/widget/KI_HUD_colorregistry.pbc).
// The stock cluster draws the "km/h" unit in a muted grey, not white, next to the white speed digits.
const KI_SPEED_UNIT = '#66666a';

// --- Drive-mode theming engine -------------------------------------------------
// The native KOMBI4 recolours its arcs / accents / mode labels per Erlebniswahlschalter
// (verified from stock photos + bmw/id7/widget/KI_HUD_colorregistry.pbc). Value text and
// widget content stay white/grey; only accent/arc/needle/mode-label change.
//   sport    -> red           (KI_3D_SAIL_NEEDLELIGHT_SPORT_CV / KI_3D_NEEDLE_MSPORT #ff0000)
//   eco      -> ecopro blue   (KI_ECO_BLUE #5fa2d1, needle KI_3D_SAIL_NEEDLELIGHT_ECOPRO_CV #4bbaf6)
//   comfort  -> neutral white arcs, amber highlight, orange needle (KI_3D_NEEDLE_COMFORT #ff5d00)
//   electric -> eDrive cyan   (KI_3D_SAIL_NEEDLELIGHT_HYBRID_PHEV #4bbaf6)
// `value` is always pure white (KI_3D_DIGITS_BMWAG_ILLUMINATED #ffffff).
const DRIVE_MODE_THEMES = {
    sport:    { mode: 'sport',    accent: '#ff0000', accentRgba: [255, 0, 0, 255],    arc: '#ff0000', needle: '#ff0000', value: '#ffffff' },
    eco:      { mode: 'eco',      accent: '#5fa2d1', accentRgba: [95, 162, 209, 255], arc: '#5fa2d1', needle: '#4bbaf6', value: '#ffffff' },
    comfort:  { mode: 'comfort',  accent: '#ff9d00', accentRgba: [255, 157, 0, 255],  arc: '#ffffff', needle: '#ff5d00', value: '#ffffff' },
    electric: { mode: 'electric', accent: '#4bbaf6', accentRgba: [75, 186, 246, 255], arc: '#4bbaf6', needle: '#4bbaf6', value: '#ffffff' },
};
const DEFAULT_DRIVE_THEME = DRIVE_MODE_THEMES.comfort;

function driveModeTheme(mode) {
    return (mode && DRIVE_MODE_THEMES[mode]) || DEFAULT_DRIVE_THEME;
}

// Digital speed in "bmw" style = drawn exactly on top of the stock KOMBI4 centre
// speed. Measured from a photo where both readouts overlap (ak.jpeg, 2026-12-08)
// and cross-checked with BMW's how-to video (rule 0.24 H above the digits,
// unit flush with the digit tops, notch at 74 % of the rule).
// All values are in units of the digit font size `sz` (99 px at standard size)
// and in the layer's own coordinates; the layer origin stays at SPEED_BASE.
const BMW_SPEED_SCALE = 1.18;                 // 84 * 1.18 = 99 px digits
const BMW_SPEED_GEOM = {
    w: 3.70, h: 1.30,                         // layer size
    digitBaseline: 1.202, digitRight: 1.947,  // digits right-aligned (advance edge)
    unitRight: 2.747, unitBaseline: 0.677, unitSize: 0.285,
    // The native rule sits ABOVE the digits in Eco and BELOW them in the other modes, and
    // slides between the two on a mode change. ruleAbove/ruleBelow are the two Y targets (in sz
    // units); both stay inside the layer height h so the line never clips. Tune on-car if needed.
    ruleAbove: 0.222, ruleBelow: 1.24, ruleX0: 0.364, ruleX1: 3.636, notchAt: 0.74,
    ruleThickness: 3, notchGap: 3,
    // The digit (and unit) also shift minimally with the rule: a touch lower when the rule is above
    // (Eco), a touch higher when it is below (other modes). Small; tune on-car.
    digitShift: 0.06,
};
function bmwSpeedUnitSize(sz) { return clamp(Math.round(sz * BMW_SPEED_GEOM.unitSize), 18, 34); }

/**
 * Pixel layout of the BMW-style speed layer for digit font size `sz`. `ruleAnim` (0..1) slides the
 * rule from above the digits (0, Eco) to below them (1, other modes); digits/unit stay put.
 */
function bmwSpeedLayout(sz, ruleAnim, digitDy) {
    const G = BMW_SPEED_GEOM;
    const r = (f) => Math.round(sz * f);
    const a = clamp(typeof ruleAnim === 'number' && isFinite(ruleAnim) ? ruleAnim : 0, 0, 1);
    // user offset of the digits + km/h (and so the gear, which follows the digit baseline), not the rule;
    // only with the rule below (not ECO PRO, where the rule sits right above the digits)
    const dy = Math.round((typeof digitDy === 'number' && isFinite(digitDy) ? digitDy : 0) * a);
    const ruleFrac = G.ruleAbove + (G.ruleBelow - G.ruleAbove) * a;
    const shift = (G.digitShift || 0) * a;   // digit/unit move up a touch as the rule goes below
    // km/h sits as a superscript (up) in Eco; in the other modes it drops down to the number's
    // own line level, so it rides from unitBaseline (a=0) to the digit baseline (a=1).
    const unitFrac = G.unitBaseline + (G.digitBaseline - G.unitBaseline) * a;
    return {
        w: r(G.w), h: r(G.h),
        digitY: r(G.digitBaseline - shift) + dy, digitRight: r(G.digitRight),
        unitRight: r(G.unitRight), unitY: r(unitFrac - shift) + dy, unitSz: bmwSpeedUnitSize(sz),
        ruleY: r(ruleFrac), ruleX0: r(G.ruleX0), ruleX1: r(G.ruleX1),
    };
}

/**
 * Stock BC card rule (measured on the car + BMW video): slanted notch at 23 %,
 * the short left part ~1 px heavier than the long right part, both centred.
 */
function paintBmwCardRule(cv, x0, y, w, col) {
    const notchX = x0 + Math.round(w * 0.23);
    for (let i = -1; i <= 1; i++) {                // left part: 3 px
        cv.fillRect(x0, y + i, notchX - 1 + i - x0, 1, col);
    }
    for (let i = 0; i <= 1; i++) {                 // right part: 2 px
        const cut = notchX + i + 3;
        cv.fillRect(cut, y + i, x0 + w - cut, 1, col);
    }
}

// The speed/gear rule is grey in every mode except Sport, where it is white (matches the native).
const OEM_RULE_SPORT = [248, 250, 252, 235];
function ruleColorFor(mode) { return mode === 'sport' ? OEM_RULE_SPORT : OEM.rule; }

// Reference label for the Total/trip card's "Werte ab <X>" line (which BC memory the MGU Fahrdaten
// menu points at). Enum comes from t.bcTripRef; default is the stock "ab Fahrtbeginn" travel data.
// Short hour / minute units as each language writes them in a car (German like BMW's own ETA: "1 Std. 5 Min.").
const TIME_UNITS = {
    de: ['Std.', 'Min.'], fr: ['h', 'min'], it: ['h', 'min'], es: ['h', 'min'], pt: ['h', 'min'], nl: ['u', 'min'],
    sv: ['tim', 'min'], da: ['t', 'min'], nb: ['t', 'min'], fi: ['h', 'min'], pl: ['godz.', 'min'], cs: ['h', 'min'],
    sk: ['h', 'min'], sl: ['h', 'min'], hu: ['óra', 'perc'], ro: ['h', 'min'], el: ['ώ.', 'λ.'], tr: ['sa', 'dk'],
    ru: ['ч', 'мин'], uk: ['год', 'хв'], 'zh-CN': ['小时', '分钟'], 'zh-TW': ['小時', '分鐘'],
};
function timeUnits() { return TIME_UNITS[getLanguage()] || ['h', 'min']; }

// In the car's language (German: Tanken / Werk / Individuell / Fahrtbeginn).
function bcTripRefLabel(ref) {
    switch (ref) {
        case 'refuel': return tr('Refuelling');
        case 'factory': return tr('Factory');
        case 'individual': return tr('Individual');
        case 'start': default: return tr('Trip start');
    }
}

/** OEM speed rule: one line on a single height, slanted notch ("\") at notchAt. */
function paintBmwSpeedRule(cv, y, x0, x1, col, notchAtOpt) {
    const G = BMW_SPEED_GEOM;
    const notchAt = (typeof notchAtOpt === 'number' && isFinite(notchAtOpt)) ? notchAtOpt : G.notchAt;
    const notchX = x0 + Math.round((x1 - x0) * notchAt);
    for (let i = 0; i < G.ruleThickness; i++) {
        const cut = notchX - 1 + i;                // slant: each row shifts 1 px right
        cv.fillRect(x0, y + i, cut - x0, 1, col);
        cv.fillRect(cut + G.notchGap, y + i, x1 - cut - G.notchGap, 1, col);
    }
}

/** Stock BC icon "distance": dotted lead-in, arrow, end bar ( ··→| ). (x, y) = top-left of a 34x26 box. */
function oemIconDistance(cv, x, y) {
    const c = OEM.icon;
    for (let i = 0; i < 3; i++) cv.fillRect(x + i * 5, y + 12, 3, 2, c);
    cv.fillRect(x + 15, y + 12, 12, 2, c);
    cv.triangle([[x + 24, y + 6], [x + 32, y + 13], [x + 24, y + 20]], c);
    cv.fillRect(x + 33, y + 4, 2, 18, c);
}

/** Stock BC icon "average consumption": fuel pump outline with hose. */
function oemIconConsumption(cv, x, y) {
    const c = OEM.icon;
    cv.strokeRoundRect(x + 4, y + 2, 15, 22, 2, 2, c);
    cv.fillRect(x + 7, y + 6, 9, 6, c);
    cv.line(x + 19, y + 8, x + 26, y + 13, 2, c);
    cv.line(x + 26, y + 13, x + 26, y + 22, 2, c);
}

/** Stock BC icon "average speed": half dial with a needle. */
function oemIconAvgSpeed(cv, x, y) {
    const c = OEM.icon;
    cv.arc(x + 17, y + 19, 11, 13, -100, 100, c);
    cv.line(x + 17, y + 19, x + 25, y + 10, 2, c);
    cv.circle(x + 17, y + 19, 3, c);
}

/** Fuel drop (efficiency page headline). */
function oemIconDrop(cv, x, y) {
    const c = OEM.accentRgba;
    cv.triangle([[x + 14, y + 2], [x + 6, y + 15], [x + 22, y + 15]], c);
    cv.circle(x + 14, y + 17, 8, c);
}

/** Destination flag (arrival time row). */
function oemIconFlag(cv, x, y) {
    const c = OEM.icon;
    cv.fillRect(x + 6, y + 2, 2, 24, c);
    cv.convex([[x + 8, y + 3], [x + 26, y + 8], [x + 8, y + 14]], c);
}

function resolvePlateStyle(val, defStyle) {
    if (val === 'none' || val === false) return 'none';
    if (val === 'glass' || val === 'glass_light' || val === 'glass_frost' || val === 'outline_only') return val;
    if (val === true) return defStyle || 'glass_light';
    return defStyle || 'glass_light';
}

function scaleFactorOf(v) {
    if (v === 'compact') return 0.85;
    if (v === 'large') return 1.15;
    if (v === 'xlarge') return 1.30;
    return 1.0;
}

function cabinHvacPalette(hvacMode) {
    if (hvacMode === 'cooling') {
        return { val: '#5bc8ff', unit: '#7fb8e6' };
    }
    if (hvacMode === 'heating') {
        return { val: '#ff9f43', unit: '#d9924e' };
    }
    return { val: '#f2f5fa', unit: '#9aa6b6' };
}

function formatDuration(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const rs = r < 10 ? '0' + r : String(r);
    if (h > 0) return h + ':' + (m < 10 ? '0' + m : String(m)) + ':' + rs;
    return m + ':' + rs;
}

/**
 * Inspect /var/opt/cluster-render/cluster-render.conf + cluster-render.local.conf.
 */
function inspectClusterSlotConfig(confDir) {
    const dir = confDir || process.env.CLUSTER_RENDER_CONF_DIR || DEFAULT_CONF_DIR;
    const files = ['cluster-render.conf', 'cluster-render.local.conf'];
    let panelSlot = null;
    let sceneId = null;
    let foundLocal = false;

    for (let i = 0; i < files.length; i++) {
        const p = path.join(dir, files[i]);
        let txt = '';
        try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
        if (i === 1) foundLocal = true;
        const lines = txt.split(/\r?\n/);
        for (let k = 0; k < lines.length; k++) {
            const line = lines[k].replace(/#.*/, '').trim();
            if (!line) continue;
            const m = line.match(/^([a-zA-Z0-9_]+)\s*=\s*(\S+)/);
            if (!m) continue;
            if (m[1] === 'panel_slot') panelSlot = m[2].toLowerCase();
            else if (m[1] === 'panel_scene_id') sceneId = m[2].toLowerCase();
        }
    }

    const resolvedSlot = panelSlot || '0x203';
    const resolvedScene = sceneId || '0x010004f8';
    const conflictSlot = resolvedSlot === '0x202' || resolvedSlot === '0x201';
    const conflictScene = resolvedScene === '0x010004f0';
    const safe = resolvedSlot === '0x203' && !conflictSlot && !conflictScene;
    return {
        safe,
        conflictSlot,
        conflictScene,
        foundLocal,
        panelSlot: panelSlot || '0x203 (default)',
        sceneId: resolvedScene,
    };
}

/**
 * Compute single bounding dirty rectangle between two equal-sized RGBA buffers.
 * Returns null if identical.
 */
function changes(was, now, w, h) {
    if (!was || was.length !== now.length) return { x: 0, y: 0, w, h };
    const row = w * 4;
    let top = 0;
    while (top < h && Buffer.compare(now.subarray(top * row, (top + 1) * row), was.subarray(top * row, (top + 1) * row)) === 0) top++;
    if (top === h) return null;
    let bot = h - 1;
    while (bot > top && Buffer.compare(now.subarray(bot * row, (bot + 1) * row), was.subarray(bot * row, (bot + 1) * row)) === 0) bot--;
    let left = w, right = -1;
    for (let y = top; y <= bot; y++) {
        const rStart = y * row;
        for (let x = 0; x < left; x++) {
            const o = rStart + x * 4;
            if (now[o] !== was[o] || now[o + 1] !== was[o + 1] || now[o + 2] !== was[o + 2] || now[o + 3] !== was[o + 3]) {
                left = x;
                break;
            }
        }
        for (let x = w - 1; x > right && x >= left; x--) {
            const o = rStart + x * 4;
            if (now[o] !== was[o] || now[o + 1] !== was[o + 1] || now[o + 2] !== was[o + 2] || now[o + 3] !== was[o + 3]) {
                right = x;
                break;
            }
        }
        if (left === 0 && right === w - 1) break;
    }
    if (right < left) return null;
    return { x: left, y: top, w: right - left + 1, h: bot - top + 1 };
}

function packRect(buf, iw, r) {
    const out = Buffer.allocUnsafe(r.w * r.h * 4);
    for (let y = 0; y < r.h; y++) {
        const srcOff = ((r.y + y) * iw + r.x) * 4;
        buf.copy(out, y * r.w * 4, srcOff, srcOff + r.w * 4);
    }
    return out;
}

function drawTextOutline(cv, str, x, y, size, color, opts) {
    const o = Object.assign({ literal: true }, opts || {});
    const r = size >= 26 ? 2 : 1;
    cv.text(str, x - r, y, size, COL.outline, o);
    cv.text(str, x + r, y, size, COL.outline, o);
    cv.text(str, x, y - r, size, COL.outline, o);
    cv.text(str, x, y + r, size, COL.outline, o);
    cv.text(str, x - 1, y - 1, size, COL.outline, o);
    cv.text(str, x + 1, y - 1, size, COL.outline, o);
    cv.text(str, x - 1, y + 1, size, COL.outline, o);
    cv.text(str, x + 1, y + 1, size, COL.outline, o);
    return cv.text(str, x, y, size, color, o);
}

/**
 * Uniform, subtle OEM text shadow for BC cards: consistent weight across all standard sizes (14..42px)
 * so 24px fields (TRIP AVG, EFFICIENCY, 12V AUX) match 28px fields (GEARBOX, TRIP DIST, FUEL RANGE).
 */
function drawTextBoldShadow(cv, str, x, y, size, color, opts) {
    const o = Object.assign({ literal: true }, opts || {});
    const shFar = [0, 2, 6, 115];
    const shNear = [0, 2, 6, 165];
    const shHalo = [0, 2, 6, 130];
    if (size >= 52) {
        cv.text(str, x + 2, y + 3, size, [0, 2, 6, 105], o);
    }
    cv.text(str, x + 2, y + 2, size, shFar, o);
    cv.text(str, x + 1, y + 1, size, shNear, o);
    cv.text(str, x - 1, y, size, shHalo, o);
    cv.text(str, x + 1, y, size, shHalo, o);
    cv.text(str, x, y - 1, size, shHalo, o);
    cv.text(str, x, y + 1, size, shHalo, o);
    return cv.text(str, x, y, size, color, o);
}

function drawTextClean(cv, str, x, y, size, color, opts) {
    const o = Object.assign({ literal: true }, opts || {});
    cv.text(str, x + 1, y + 2, size, [2, 5, 10, 185], o);
    cv.text(str, x, y + 1, size, [2, 5, 10, 135], o);
    return cv.text(str, x, y, size, color, o);
}

// Fatter, slightly rounder text: paint the fill colour a few times at 1px offsets so the strokes
// thicken and the corners soften (a faux-heavy cut), over a soft drop shadow.
function drawFatText(cv, str, x, y, size, color, align) {
    const o = { literal: true, align: align || 'left' };
    cv.text(str, x + 1, y + 2, size, [0, 2, 6, 120], o);   // soft drop shadow
    cv.text(str, x - 1, y, size, color, o);
    cv.text(str, x + 1, y, size, color, o);
    cv.text(str, x, y - 1, size, color, o);
    cv.text(str, x, y + 1, size, color, o);
    return cv.text(str, x, y, size, color, o);
}

function fitTextLine(cv, str, maxW, sizes, fontName) {
    const clean = String(str || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return { text: '', size: sizes[0] };
    const fOpt = { font: fontName || 'bold' };
    for (let i = 0; i < sizes.length; i++) {
        const sz = sizes[i];
        if (cv.textWidth(clean, sz, fOpt) <= maxW) {
            return { text: clean, size: sz };
        }
    }
    const minSz = sizes[sizes.length - 1];
    const cps = Array.from(clean);
    while (cps.length > 3 && cv.textWidth(cps.join('').trim() + '...', minSz, fOpt) > maxW) {
        cps.pop();
    }
    return { text: cps.join('').trim() + '...', size: minSz };
}

function paintRadialGlow(cv, cx, cy, radius, rgb, peakAlpha) {
    const r0 = rgb && typeof rgb[0] === 'number' ? rgb[0] : 56;
    const g0 = rgb && typeof rgb[1] === 'number' ? rgb[1] : 178;
    const b0 = rgb && typeof rgb[2] === 'number' ? rgb[2] : 246;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + radius));
    const invR = 1 / Math.max(1, radius);
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * invR;
        const dy2 = dy * dy;
        if (dy2 >= 1) continue;
        const rowOff = y * cv.w;
        for (let x = x0; x <= x1; x++) {
            const dx = (x - cx) * invR;
            const d2 = dx * dx + dy2;
            if (d2 >= 1) continue;
            const fall = 1 - d2;
            const a = Math.round(peakAlpha * fall * fall);
            if (a <= 0) continue;
            const o = (rowOff + x) * 4;
            d[o] = r0;
            d[o + 1] = g0;
            d[o + 2] = b0;
            d[o + 3] = a;
        }
    }
}

/**
 * Multi-style OEM glass/frosted/outline background plate:
 *   - 'glass_light'  : light smoked neutral glass (translucent, shows map softly)
 *   - 'glass_frost'  : cool BMW frosted blue-tinted translucent glass
 *   - 'glass'        : dark smoked glass (highest text contrast)
 *   - 'outline_only' : ultra-clear tint + crisp 1.5px hairline border
 *   - 'none'         : frameless (zero plate drawn)
 */
function paintNaturalGlassPlate(cv, radius, opts) {
    const o = opts || {};
    const style = o.style === 'none' ? 'none' : (o.style || 'glass');
    if (style === 'none') return;
    const box = o.box || o;
    const bx = typeof box.x === 'number' ? Math.round(box.x) : 0;
    const by = typeof box.y === 'number' ? Math.round(box.y) : 0;
    const bw = typeof box.w === 'number' ? Math.round(box.w) : cv.w;
    const bh = typeof box.h === 'number' ? Math.round(box.h) : cv.h;
    const inset = 3;
    const w = bw - inset * 2;
    const h = bh - inset * 2;
    if (w <= 4 || h <= 4) return;
    const r = Math.min(Math.max(4, radius || 16), Math.floor(Math.min(w, h) / 2));

    let fillRgb = [10, 12, 16];
    let alpha = typeof o.alpha === 'number' ? o.alpha : 168;
    let shadows = [24, 48, 76];
    let rimCol = [255, 255, 255, 36];
    let rimWidth = 1;
    let sheenPeak = 14;
    if (style === 'glass_light') {
        fillRgb = [18, 22, 28];
        alpha = 72;
        shadows = [6, 12, 20];
        rimCol = [255, 255, 255, 58];
        sheenPeak = 16;
    } else if (style === 'glass_frost') {
        fillRgb = [28, 40, 56];
        alpha = 92;
        shadows = [8, 16, 26];
        rimCol = [160, 210, 255, 82];
        sheenPeak = 20;
    } else if (style === 'outline_only') {
        fillRgb = [12, 16, 22];
        alpha = 16;
        shadows = [0, 0, 0];
        rimCol = [235, 244, 255, 132];
        rimWidth = 1.5;
        sheenPeak = 0;
    }

    if (shadows[0] > 0) cv.roundRect(bx, by, bw, bh, r + 3, [0, 0, 0, shadows[0]]);
    if (shadows[1] > 0) cv.roundRect(bx + 1, by + 1, bw - 2, bh - 2, r + 2, [0, 0, 0, shadows[1]]);
    if (shadows[2] > 0) cv.roundRect(bx + 2, by + 2, bw - 4, bh - 4, r + 1, [0, 0, 0, shadows[2]]);
    cv.roundRect(bx + inset, by + inset, w, h, r, [fillRgb[0], fillRgb[1], fillRgb[2], alpha]);

    if (sheenPeak > 0) {
        const sheenRows = Math.max(1, Math.round(h * 0.38));
        const minBodyA = Math.max(24, alpha - 20);
        const d = cv.d;
        for (let row = 0; row < sheenRows; row++) {
            const py = by + inset + row;
            if (py < 0 || py >= cv.h) continue;
            const t = row / sheenRows;
            const lift = Math.round(sheenPeak * (1 - t) * (1 - t));
            if (lift <= 0) break;
            const rowOff = py * cv.w;
            const pxEnd = Math.min(cv.w, bx + inset + w);
            for (let px = Math.max(0, bx + inset); px < pxEnd; px++) {
                const p = (rowOff + px) * 4;
                if (d[p + 3] >= minBodyA) {
                    d[p] = Math.min(255, d[p] + lift);
                    d[p + 1] = Math.min(255, d[p + 1] + lift);
                    d[p + 2] = Math.min(255, d[p + 2] + lift);
                }
            }
        }
    }

    cv.strokeRoundRect(bx + inset, by + inset, w, h, r, rimWidth, rimCol);
}

function fillSlantBar(cv, x0, y, w, h, fillW, col) {
    if (fillW <= 0) return;
    const rgba = Array.isArray(col) ? col : [69, 214, 255, 255];
    const [r, g, b, a] = [rgba[0], rgba[1], rgba[2], rgba[3] !== undefined ? rgba[3] : 255];
    const maxW = Math.min(w, Math.max(1, fillW));
    const d = cv.d;
    for (let row = 0; row < h; row++) {
        const py = y + row;
        if (py < 0 || py >= cv.h) continue;
        // BMW '/' forward-slash slant on right end: top row (row=0) extends furthest right; lower rows step left
        const slant = Math.min(Math.max(0, row), w - 1);
        const rowEnd = Math.min(x0 + w, Math.max(x0 + 1, x0 + maxW - row));
        for (let px = x0; px < rowEnd; px++) {
            if (px < 0 || px >= cv.w) continue;
            const o = (py * cv.w + px) * 4;
            d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
        }
        // Subtle 1px dark outline at slant edge
        if (slant >= 0 && rowEnd >= x0 && rowEnd < cv.w) {
            const o = (py * cv.w + rowEnd) * 4;
            if (d[o + 3] < 220) {
                d[o] = 2; d[o + 1] = 6; d[o + 2] = 12; d[o + 3] = 220;
            }
        }
    }
}

function blitCoverArt(cv, ox, oy, cover, radius) {
    const side = cover.w;
    const src = cover.d;
    const dst = cv.d;
    const rad = radius || 10;
    for (let y = 0; y < side; y++) {
        const dy = y < rad ? (rad - 0.5 - y) : (y >= side - rad ? (y - (side - rad - 0.5)) : 0);
        const py = oy + y;
        if (py < 0 || py >= cv.h) continue;
        for (let x = 0; x < side; x++) {
            const dx = x < rad ? (rad - 0.5 - x) : (x >= side - rad ? (x - (side - rad - 0.5)) : 0);
            let cov = 1;
            if (dx > 0 && dy > 0) {
                const dist = Math.sqrt(dx * dx + dy * dy);
                if (dist >= rad + 0.5) continue;
                if (dist > rad - 0.5) cov = rad + 0.5 - dist;
            }
            const px = ox + x;
            if (px < 0 || px >= cv.w) continue;
            const so = (y * side + x) * 4;
            const sa = Math.round(src[so + 3] * cov);
            if (sa <= 0) continue;
            const doff = (py * cv.w + px) * 4;
            if (sa >= 254) {
                dst[doff] = src[so];
                dst[doff + 1] = src[so + 1];
                dst[doff + 2] = src[so + 2];
                dst[doff + 3] = 255;
            } else {
                const inv = 255 - sa;
                const da = dst[doff + 3];
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    dst[doff] = Math.round((src[so] * sa + ((dst[doff] * da * inv) / 255)) / outA);
                    dst[doff + 1] = Math.round((src[so + 1] * sa + ((dst[doff + 1] * da * inv) / 255)) / outA);
                    dst[doff + 2] = Math.round((src[so + 2] * sa + ((dst[doff + 2] * da * inv) / 255)) / outA);
                    dst[doff + 3] = outA;
                }
            }
        }
    }
    cv.strokeRoundRect(ox, oy, side, side, rad, 1, [255, 255, 255, 52]);
}

function resolveCornerRightMode(settingVal, profile, t, hvSocGaugeOn) {
    const mode = settingVal || 'auto';
    if (mode === 'off') return 'off';
    if (mode !== 'auto') return mode;
    const isPhev = Boolean((profile && profile.vehicleType === 'phev') ||
        typeof (t && t.soc) === 'number' ||
        typeof (t && t.battTempC) === 'number');
    // Now that PHEV HV Battery % overlays the HV battery gauge by default, bottom-right auto-selects 12V % (or 12V V)
    if (t && typeof t.soc12 === 'number' && isFinite(t.soc12)) return 'soc12';
    if (t && typeof t.v12 === 'number' && isFinite(t.v12)) return 'v12';
    if (isPhev) {
        if (hvSocGaugeOn === false) return 'soc';
        if (t && typeof t.battTempC === 'number' && isFinite(t.battTempC)) return 'batt';
        return 'soc12';
    }
    return 'iat';
}

function formatCornerRightMetric(t, units, mode) {
    let tag = '12V';
    let valText = '--';
    let col = COL.dim;

    if (mode === 'soc12') {
        tag = '12V';
        if (typeof t.soc12 === 'number' && isFinite(t.soc12)) {
            const pct12 = clamp(Math.round(t.soc12), 0, 100);
            valText = pct12 + '%';
            col = pct12 < 40 ? COL.red : (pct12 < 55 ? COL.amber : COL.white);
        } else {
            valText = '--%';
        }
    } else if (mode === 'soc') {
        tag = 'SOC';
        if (typeof t.soc === 'number' && isFinite(t.soc)) {
            const pct = clamp(Math.round(t.soc), 0, 100);
            valText = pct + '%';
            col = pct <= 10 ? COL.red : (pct <= 20 ? COL.amber : COL.white);
        } else {
            valText = '--%';
        }
    } else if (mode === 'batt') {
        tag = 'BAT';
        valText = formatTemp(t.battTempC, units).text;
        if (typeof t.battTempC === 'number') {
            col = t.battTempC < 18 ? COL.icyBlue
                : t.battTempC > 32 ? (t.battTempC >= 40 ? COL.red : COL.amber)
                : COL.white;
        }
    } else if (mode === 'gbx') {
        tag = 'GBX';
        valText = formatTemp(t.gearboxOilC, units).text;
        col = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= 105) ? COL.amber : COL.white;
    } else if (mode === 'v12') {
        tag = '12V';
        valText = (typeof t.v12 === 'number' && isFinite(t.v12)) ? (t.v12.toFixed(1) + 'V') : '--';
        col = (typeof t.v12 === 'number' && t.v12 < 12.1) ? COL.amber : COL.white;
    } else {
        tag = 'IAT';
        valText = formatTemp(t.iatC, units).text;
        col = COL.white;
    }
    return { tag, valText, col };
}

function formatLeadHeadwayParts(lead, units, mode) {
    if (!lead || !lead.active || typeof lead.gapM !== 'number' || !isFinite(lead.gapM)) return null;
    const isMi = units && units.distUnit === 'mi';
    const isMph = units && units.speedUnit === 'mph';
    let distStr;
    if (isMi) {
        const ft = Math.round(lead.gapM * 3.28084);
        distStr = ft >= 528 ? ((lead.gapM * 0.000621371).toFixed(1) + ' mi') : (ft + ' ft');
    } else {
        distStr = lead.gapM < 10 ? (lead.gapM.toFixed(1) + ' m') : (Math.round(lead.gapM) + ' m');
    }

    const hasHw = typeof lead.headwaySec === 'number' && isFinite(lead.headwaySec);
    const primaryStr = hasHw ? (lead.headwaySec.toFixed(1) + 's') : distStr;
    const primaryCol = hasHw
        ? (lead.headwaySec < 1.0 ? COL.red : (lead.headwaySec < 1.5 ? COL.amber : COL.cyan))
        : (lead.gapM < 3.0 ? COL.amber : COL.cyan);
    const secDistStr = hasHw ? distStr : '';

    let deltaStr = '';
    let deltaCol = COL.softBlue;
    if (mode === 'full' && typeof lead.relSpeedKmh === 'number' && isFinite(lead.relSpeedKmh)) {
        const rv = Math.round(isMph ? lead.relSpeedKmh * 0.621371 : lead.relSpeedKmh);
        const dead = isMph ? 2 : 3;
        if (Math.abs(rv) >= dead) {
            deltaStr = (rv > 0 ? '+' : '') + rv + (isMph ? ' mph' : ' km/h');
            deltaCol = rv <= (isMph ? -10 : -16) ? COL.red : (rv < 0 ? COL.amber : COL.softBlue);
        }
    }
    return { primaryStr, primaryCol, secDistStr, deltaStr, deltaCol, distStr };
}

// ---- From Hyperionism Cockpit+ v0.9.29 (GPL-3.0): curved efficiency gauge + Vehicle Health tile ----

function paintEllipticalGlow(cv, cx, cy, rx, ry, rgb, peakAlpha) {
    if (!rgb || peakAlpha <= 0 || rx <= 0 || ry <= 0) return;
    const r0 = rgb[0];
    const g0 = rgb[1];
    const b0 = rgb[2];
    const x0 = Math.max(0, Math.floor(cx - rx));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + rx));
    const y0 = Math.max(0, Math.floor(cy - ry));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + ry));
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * invRy;
        const dy2 = dy * dy;
        if (dy2 >= 1) continue;
        const rowOff = y * cv.w;
        for (let x = x0; x <= x1; x++) {
            const dx = (x - cx) * invRx;
            const d2 = dx * dx + dy2;
            if (d2 >= 1) continue;
            const fall = 1 - d2;
            const sa = Math.round(peakAlpha * fall * fall);
            if (sa <= 0) continue;
            const doff = (rowOff + x) * 4;
            const da = d[doff + 3];
            if (da === 0) {
                d[doff] = r0;
                d[doff + 1] = g0;
                d[doff + 2] = b0;
                d[doff + 3] = sa;
            } else {
                const inv = 255 - sa;
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    d[doff] = Math.round((r0 * sa + ((d[doff] * da * inv) / 255)) / outA);
                    d[doff + 1] = Math.round((g0 * sa + ((d[doff + 1] * da * inv) / 255)) / outA);
                    d[doff + 2] = Math.round((b0 * sa + ((d[doff + 2] * da * inv) / 255)) / outA);
                    d[doff + 3] = outA;
                }
            }
        }
    }
}

function paintWingContrastBackdrop(cv, cx, cy, glowRgb, glowAlpha, opts) {
    const o = opts || {};
    const rx = typeof o.rx === 'number' ? o.rx : 204;
    const ry = typeof o.ry === 'number' ? o.ry : 196;
    const scrimMax = typeof o.scrimAlpha === 'number' ? o.scrimAlpha : 146;
    const glowR = typeof o.glowR === 'number' ? o.glowR : 192;
    const minX = typeof o.minX === 'number' ? o.minX : 6;
    const maxX = typeof o.maxX === 'number' ? o.maxX : 420;
    const minY = typeof o.minY === 'number' ? o.minY : 52;
    const maxY = typeof o.maxY === 'number' ? o.maxY : 454;
    const r0 = glowRgb && typeof glowRgb[0] === 'number' ? glowRgb[0] : 56;
    const g0 = glowRgb && typeof glowRgb[1] === 'number' ? glowRgb[1] : 178;
    const b0 = glowRgb && typeof glowRgb[2] === 'number' ? glowRgb[2] : 246;
    const x0 = Math.max(minX, Math.floor(Math.min(cx - rx, cx - glowR)));
    const x1 = Math.min(Math.min(cv.w - 1, maxX), Math.ceil(Math.max(cx + rx, cx + glowR)));
    const y0 = Math.max(minY, Math.floor(Math.min(cy - ry, cy - glowR)));
    const y1 = Math.min(Math.min(cv.h - 1, maxY), Math.ceil(Math.max(cy + ry, cy + glowR)));
    const invRx = 1 / Math.max(1, rx);
    const invRy = 1 / Math.max(1, ry);
    const invGr = 1 / Math.max(1, glowR);
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const sy = (y - cy) * invRy;
        const sy2 = sy * sy;
        const gy = (y - cy) * invGr;
        const gy2 = gy * gy;
        const rowOff = y * cv.w;
        const botFade = (maxY - y) < 14 ? clamp((maxY - y) / 14, 0, 1) : 1;
        for (let x = x0; x <= x1; x++) {
            const sx = (x - cx) * invRx;
            const s2 = sx * sx + sy2;
            const da = s2 < 1 ? ((1 - s2) * (1 - s2) * scrimMax * botFade) / 255 : 0;
            const gx = (x - cx) * invGr;
            const g2 = gx * gx + gy2;
            const sa = g2 < 1 ? ((1 - g2) * (1 - g2) * glowAlpha * botFade) / 255 : 0;
            if (da <= 0.004 && sa <= 0.004) continue;
            const oa = sa + da * (1 - sa);
            if (oa <= 0.004) continue;
            const idx = (rowOff + x) * 4;
            d[idx] = Math.round((r0 * sa + 6 * da * (1 - sa)) / oa);
            d[idx + 1] = Math.round((g0 * sa + 11 * da * (1 - sa)) / oa);
            d[idx + 2] = Math.round((b0 * sa + 19 * da * (1 - sa)) / oa);
            d[idx + 3] = Math.round(oa * 255);
        }
    }
}

function blitRgbaSprite(cv, ox, oy, sprite) {
    if (!sprite || !sprite.d || !sprite.w || !sprite.h) return;
    const sw = sprite.w;
    const sh = sprite.h;
    const src = sprite.d;
    const dst = cv.d;
    const xStart = Math.max(0, -ox);
    const xEnd = Math.min(sw, cv.w - ox);
    const yStart = Math.max(0, -oy);
    const yEnd = Math.min(sh, cv.h - oy);
    for (let y = yStart; y < yEnd; y++) {
        const dstRow = (oy + y) * cv.w;
        const srcRow = y * sw;
        for (let x = xStart; x < xEnd; x++) {
            const so = (srcRow + x) * 4;
            const sa = src[so + 3];
            if (sa === 0) continue;
            const doff = (dstRow + ox + x) * 4;
            if (sa >= 254) {
                dst[doff] = src[so];
                dst[doff + 1] = src[so + 1];
                dst[doff + 2] = src[so + 2];
                dst[doff + 3] = 255;
            } else {
                const inv = 255 - sa;
                const da = dst[doff + 3];
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    dst[doff] = Math.round((src[so] * sa + ((dst[doff] * da * inv) / 255)) / outA);
                    dst[doff + 1] = Math.round((src[so + 1] * sa + ((dst[doff + 1] * da * inv) / 255)) / outA);
                    dst[doff + 2] = Math.round((src[so + 2] * sa + ((dst[doff + 2] * da * inv) / 255)) / outA);
                    dst[doff + 3] = outA;
                }
            }
        }
    }
}

function resolveTempThresholds(settingsObj) {
    const s = settingsObj || {};
    const coldOilC = clamp(Math.round(Number(s.coldOilC !== undefined && s.coldOilC !== '' ? s.coldOilC : 75) || 75), 50, 100);
    const oilWarnC = clamp(Math.round(Number(s.oilWarnC !== undefined && s.oilWarnC !== '' ? s.oilWarnC : 118) || 118), 90, 150);
    const coolantWarnC = clamp(Math.round(Number(s.coolantWarnC !== undefined && s.coolantWarnC !== '' ? s.coolantWarnC : 108) || 108), 85, 130);
    const gearboxWarnC = clamp(Math.round(Number(s.gearboxWarnC !== undefined && s.gearboxWarnC !== '' ? s.gearboxWarnC : 105) || 105), 85, 140);
    return { coldOilC, oilWarnC, coolantWarnC, gearboxWarnC };
}

function drawTopDownCarTpms(cv, opts) {
    const midX = opts.midX;
    const topCarY = opts.topCarY;
    const tpMap = opts.tpMap || {};
    const units = opts.units;
    const severityFn = opts.severityFn;
    const isTempOnlyFn = opts.isTempOnlyFn || null;
    const isBar = Boolean(units && units.pressUnit === 'bar');
    const unitStr = isBar ? 'bar' : 'psi';

    const schematic = getCarTopSchematic();
    const carW = schematic ? schematic.w : 108;
    const carH = schematic ? schematic.h : 216;
    const carX = midX - Math.round(carW / 2);

    const frontCy = topCarY + (schematic ? schematic.frontAxleY : 47);
    const rearCy = topCarY + (schematic ? schematic.rearAxleY : 167);
    const barW = 11;
    const barH = 34;
    const leftBarX = carX + 7;
    const rightBarX = carX + carW - 7 - barW;
    const leftTickX0 = leftBarX - 18;
    const rightTickX0 = rightBarX + barW + 4;
    const leftTextX = leftTickX0 - 7;
    const rightTextX = rightTickX0 + 14 + 7;

    const corners = [
        { key: 'FL', side: 'left', wx: leftBarX, cy: frontCy, tickX: leftTickX0, tx: leftTextX, align: 'right' },
        { key: 'FR', side: 'right', wx: rightBarX, cy: frontCy, tickX: rightTickX0, tx: rightTextX, align: 'left' },
        { key: 'RL', side: 'left', wx: leftBarX, cy: rearCy, tickX: leftTickX0, tx: leftTextX, align: 'right' },
        { key: 'RR', side: 'right', wx: rightBarX, cy: rearCy, tickX: rightTickX0, tx: rightTextX, align: 'left' },
    ];

    const cornerStates = [];
    let anyLive = false;
    for (let i = 0; i < corners.length; i++) {
        const c = corners[i];
        const it = tpMap[c.key] || null;
        const sev = severityFn(c.key, it);
        if (sev !== 'none') anyLive = true;
        cornerStates.push({ c, it, sev });
    }

    paintEllipticalGlow(cv, midX, topCarY + Math.round(carH * 0.52), 56, Math.round(carH * 0.54), [2, 5, 10], 145);

    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        if (st.sev === 'red' || st.sev === 'amber') {
            const gcx = st.c.wx + Math.round(barW / 2);
            const gRgb = st.sev === 'red' ? [239, 68, 68] : [255, 179, 71];
            paintEllipticalGlow(cv, gcx, st.c.cy, 34, 42, gRgb, st.sev === 'red' ? 105 : 88);
        }
    }

    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        const c = st.c;
        const sev = st.sev;
        const wy = c.cy - Math.round(barH / 2);

        if (sev === 'red' || sev === 'amber') {
            const haloCol = sev === 'red' ? [239, 68, 68, 110] : [255, 179, 71, 95];
            const fillCol = sev === 'red' ? [239, 68, 68, 255] : [255, 179, 71, 255];
            cv.roundRect(c.wx - 2, wy - 2, barW + 4, barH + 4, 6, haloCol);
            cv.roundRect(c.wx, wy, barW, barH, 4, fillCol);
        } else if (sev === 'ok') {
            cv.roundRect(c.wx, wy, barW, barH, 4, [38, 46, 58, 245]);
            cv.strokeRoundRect(c.wx, wy, barW, barH, 4, 1.5, [196, 210, 226, 225]);
        } else {
            cv.roundRect(c.wx, wy, barW, barH, 4, [16, 22, 32, 165]);
            cv.strokeRoundRect(c.wx, wy, barW, barH, 4, 1.2, [86, 102, 122, 140]);
        }
    }

    if (schematic) {
        blitRgbaSprite(cv, carX, topCarY, schematic);
    }

    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        const c = st.c;
        const it = st.it;
        const sev = st.sev;

        const tickCol = sev === 'red' ? [239, 68, 68, 215]
            : (sev === 'amber' ? [255, 179, 71, 205]
                : (sev === 'ok' ? [142, 160, 182, 105] : [84, 100, 120, 75]));
        cv.fillRect(c.tickX, c.cy - 1, 14, 2, tickCol);

        const hasPress = Boolean(it && typeof it.pressureBar === 'number' && isFinite(it.pressureBar) && it.pressureBar > 0.1 && it.pressureBar <= 7);
        const hasTemp = Boolean(it && typeof it.tempC === 'number' && isFinite(it.tempC) && it.tempC >= -45 && it.tempC <= 160);
        const isTempOnly = Boolean(isTempOnlyFn && isTempOnlyFn(c.key, it));
        const pLow = hasPress && (
            (typeof it.targetBar === 'number' && it.targetBar > 0.5 && (it.targetBar - it.pressureBar) >= 0.28) ||
            it.pressureBar < 1.72
        );
        const pCol = (isTempOnly && !pLow)
            ? COL.white
            : (sev === 'red' ? COL.red : (sev === 'amber' ? COL.amber : (hasPress ? COL.white : '#6e849c')));
        const uCol = (isTempOnly && !pLow)
            ? '#8aa3be'
            : (sev === 'red' ? '#f87171' : (sev === 'amber' ? '#f6ba67' : '#8aa3be'));
        const tCol = isTempOnly
            ? (sev === 'red' ? COL.red : COL.amber)
            : ((hasTemp && it.tempC >= 85) ? (it.tempC >= 98 ? COL.red : COL.amber) : '#84a9ce');

        const line1Y = c.cy + 8;
        const line2Y = c.cy + 32;
        if (hasPress) {
            const numStr = isBar ? it.pressureBar.toFixed(1) : String(Math.round(it.pressureBar * 14.5038));
            const numSz = 38;
            const unitSz = 16;
            const gap = 4;
            if (c.align === 'right') {
                const uw = cv.textWidth(unitStr, unitSz, { font: 'bold' });
                drawTextOutline(cv, unitStr, c.tx, line1Y - 1, unitSz, uCol, { font: 'bold', align: 'right' });
                drawTextOutline(cv, numStr, c.tx - uw - gap, line1Y, numSz, pCol, { font: 'num', align: 'right' });
            } else {
                const vw = cv.textWidth(numStr, numSz, { font: 'num' });
                drawTextOutline(cv, numStr, c.tx, line1Y, numSz, pCol, { font: 'num', align: 'left' });
                drawTextOutline(cv, unitStr, c.tx + vw + gap, line1Y - 1, unitSz, uCol, { font: 'bold', align: 'left' });
            }
        } else {
            drawTextOutline(cv, '--', c.tx, line1Y - 2, 34, '#6e849c', { font: 'num', align: c.align });
        }

        if (hasTemp) {
            drawTextOutline(cv, formatTemp(it.tempC, units).text, c.tx, line2Y, isTempOnly ? 23 : 20, tCol, { font: 'bold', align: c.align });
        }
    }

    return { anyLive, carBottomY: topCarY + carH };
}

function drawValueWithUnitCentered(cv, valStr, unitStr, cx, baselineY, valSize, unitSize, valCol, unitCol) {
    if (!unitStr) {
        drawTextOutline(cv, valStr, cx, baselineY, valSize, valCol, { font: 'num', align: 'center' });
        return;
    }
    const gap = 5;
    const vw = cv.textWidth(valStr, valSize, { font: 'num' });
    const uw = cv.textWidth(unitStr, unitSize, { font: 'bold' });
    const x0 = Math.round(cx - (vw + gap + uw) / 2);
    drawTextOutline(cv, valStr, x0, baselineY, valSize, valCol, { font: 'num', align: 'left' });
    drawTextOutline(cv, unitStr, x0 + vw + gap, baselineY - 1, unitSize, unitCol, { font: 'bold', align: 'left' });
}

function formatEfficiencyStatus(t, eff, profile, units) {
    const tel = t || {};
    const isEv = Boolean(profile && profile.isEv);
    const isPhev = Boolean(profile && profile.vehicleType === 'phev');
    const isDfco = Boolean(!isEv && eff && eff.isDfco);
    const hvKw = (typeof tel.hvKw === 'number' && isFinite(tel.hvKw)) ? tel.hvKw : null;
    const isRegen = isEv
        ? Boolean((profile && profile.mode === 'ev_regen') || (hvKw !== null && hvKw <= -0.5))
        : Boolean(isDfco || (hvKw !== null && hvKw <= -1.0));

    if (tel.sailing === true) {
        return { text: tr('SAILING  -  COASTING FREE'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
    }
    if (isEv) {
        if (typeof tel.regenRecoveryPct === 'number' && isFinite(tel.regenRecoveryPct)) {
            return {
                text: tr('eDRIVE') + '  -  ' + Math.round(tel.regenRecoveryPct) + '% ' + tr('REGEN RECOVERY'),
                color: COL.cyan,
                dotRgb: [56, 199, 255, 255],
            };
        }
        return {
            text: isRegen ? tr('eDRIVE  -  REGEN ACTIVE') : tr('eDRIVE ACTIVE'),
            color: COL.cyan,
            dotRgb: [56, 199, 255, 255],
        };
    }
    if (isPhev) {
        const r = String(tel.iceStartReason || '').toUpperCase();
        const reasonMap = {
            LOW_SOC: 'ENGINE ON  -  LOW BATTERY',
            COLD_ENG: 'ENGINE ON  -  WARM-UP',
            COLD_HV: 'ENGINE ON  -  COLD BATTERY',
            HVAC: 'ENGINE ON  -  CLIMATE CONTROL',
            DRIVER: 'ENGINE ON  -  POWER DEMAND',
            SYSTEM: 'ENGINE ON  -  SYSTEM REQUEST',
        };
        if (reasonMap[r]) {
            return { text: tr(reasonMap[r]), color: COL.amber, dotRgb: [255, 179, 71, 255] };
        }
        if (isDfco) {
            return { text: tr('COASTING  -  FUEL CUT'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
        }
        if (hvKw !== null && hvKw <= -1.0) {
            return { text: tr('HYBRID  -  BATTERY CHARGING'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
        }
        return { text: tr('HYBRID DRIVE'), color: '#cbd5e1', dotRgb: [165, 185, 210, 235] };
    }
    if (isDfco) {
        return { text: tr('COASTING  -  FUEL CUT'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
    }
    return null;
}

class OverlayRenderer {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info: () => {}, warn: () => {}, error: () => {} };
        installStockBmwFonts(fontsMod, { cacheDir: o.dataDir, fontDir: o.fontDir, log: this.log });
        this.maskCutouts = new MaskCutouts({ dataDir: o.dataDir, file: o.cutoutsFile, log: this.log });
        this.daScenarioFile = o.dataDir ? path.join(o.dataDir, DA_SCENARIO_FILE) : null;
        this.daIcons = new daSymbols.PictureSource({ dir: o.daIconDir, kombiDir: o.daKombiDir, log: this.log });
        this._daScenario = null;
        this._daScenarioMtime = -1;
        this._daScenarioPoll = -Infinity;
        this.socketPath = o.socketPath || process.env.COCKPIT_PLUS_SOCKET || process.env.CLUSTER_METRICS_SOCKET || process.env.HUD_CLUSTER_SOCKET || DEFAULT_PATH;
        this.confDir = o.confDir || process.env.CLUSTER_RENDER_CONF_DIR || DEFAULT_CONF_DIR;
        this.crStatusPath = o.crStatusPath || process.env.CLUSTER_RENDER_STATUS_PATH || DEFAULT_CR_STATUS;
        this.wazeStatusPath = o.wazeStatusPath || process.env.WAZE_STATUS_PATH || DEFAULT_WAZE_STATUS;
        this.nativeZoomPath = o.nativeZoomPath || process.env.COCKPIT_NATIVE_ZOOM_PATH ||
            (fs.existsSync('/dev/shm') ? '/dev/shm/cockpit-native-zoom' : '/tmp/cockpit-native-zoom');
        this.nativeMapZoomPct = 140;
        this._mapShownAt = -Infinity;
        this.centerMirror = o.centerMirror || new CenterMirrorLink();   // Google Maps' satellite view in the map's place
        this._writtenNativeZoom = null;
        this.mediaMarqueeActive = false;
        this._marqueeCv = null;
        this.ClusterRenderCtor = o.ClusterRender || ClusterRender;
        this.layoutStore = new LayoutStore(o.layoutPath);
        this.isBench = Boolean(o.allowPanel || process.env.COCKPIT_PLUS_BENCH === '1' || process.env.CLUSTER_METRICS_BENCH === '1');
        this.cr = null;
        this.connected = false;
        this.ready = false;
        this.targets = '';
        this.layers = {}; // name -> { ref, target, rect, cv, prevBuf, visible }
        this.refused = [];
        this.wazeShowing = false;
        this.lastWazeCheck = 0;
        // No-phone gate: the cluster layout only runs while the phone's (CarPlay/AA) cluster stream is live.
        this.phoneGateEnabled = o.phoneGate !== false;
        this.phoneLive = false;
        this._phoneLastSeen = -Infinity;
        this._phoneGateLogged = null;
        this.lastCrStatusCheck = 0;
        this.lastSlotCheck = 0;
        this.slotStatus = inspectClusterSlotConfig(this.confDir);
        this.bytesSent = 0;
        this.lastHudNavKey = '';
        this.lastHudRoadKey = '';
        this.lastRightWidgetKey = '';
        this.lastTurnCardKey = '';
        this.lastEtaPillKey = '';
        this.lastSpeedKey = '';
        this._turnCardHold = null;
        this._wasCharging = false;
        this._bcBase = 0;
        this._activeAlertKey = '';
        this._alertBcBase = 0;
        this._alertDismissed = false;
        this._iceChgState = {};
        this._backdropCache = null;
        this.hostConfigKey = '';
        this.userMapMode = 'fullview_dials';
        this.hostModeActive = 'native';
        this.crHostLayers = false;
        this.crHostMask = false;
        this.crHostCuts = 0;
        this.crRenderState = false;
        this.crTexts = false;
        this._speedGpu = null;
        this._lastSpeedCtx = null;
        this.hostingState = '';
        this.hostingReason = '';
        this.mapHostedInto = '';
        this.mapTargetState = '';
        this.mapTargetReason = '';
        this.mapSlotLocked = false;
        this._standbyRescueActive = false;
        this.standbyRescue = false;
        this.wazeStatus = null;
        this.bezelMaskMode = 'off';
        this._lastDriveMode = null;
        this.driveTheme = DEFAULT_DRIVE_THEME;
        this._speedRuleAnim = 0;     // 0 = rule above digits (Eco), 1 = below (other modes)
        this._speedRuleAnimT = 0;
        this.ruleAnimating = false;  // main.js keeps the 50ms anim timer running while the rule slides
        this.lastSummary = {};
    }

    isMapHostedLive() {
        return (this.hostModeActive === 'fullview_dials' || this.hostModeActive === 'center_masked' || this.hostModeActive === 'standby_center') &&
            (this.hostingState === 'live' || this.mapHostedInto === 'panel');
    }

    _parseMapTargetSize() {
        const m = /(?:^|,)\s*map\s*:\s*(\d+)x(\d+)/i.exec(String(this.targets || ''));
        if (m) {
            const w = parseInt(m[1], 10);
            const h = parseInt(m[2], 10);
            if (w >= 64 && h >= 32) return { w, h };
        }
        return { w: 1088, h: 480 };
    }

    _fullviewHostRect() {
        // Crop hosted map vertically to the visible contour band (y=76..616, matching topY=86..112 & botY=598..606)
        // with 1:1 aspect ratio so VPP/packed upload drops 25% invisible rows and GPU shading drops 19% at zero visual cost.
        const ms = this._parseMapTargetSize();
        const dstY = 76;
        const dstH = 540;
        const srcY = Math.max(0, Math.min(ms.h - 32, Math.floor((ms.h * dstY) / 720) & ~1));
        const srcH = Math.max(32, Math.min(ms.h - srcY, Math.floor((ms.h * dstH) / 720) & ~1));
        return {
            target: 'map',
            x: 144,
            y: dstY,
            w: 1632,
            h: dstH,
            src_x: 0,
            src_y: srcY,
            src_w: ms.w,
            src_h: srcH,
            shown: 1,
        };
    }

    _syncNativeMapZoom(rawVal) {
        const parsed = Math.round(Number(rawVal));
        const pct = (isFinite(parsed) && parsed >= 100 && parsed <= 150) ? parsed : 140;
        this.nativeMapZoomPct = pct;
        if (this._writtenNativeZoom === pct || !this.nativeZoomPath) return;
        this._writtenNativeZoom = pct;
        try {
            const tmpPath = this.nativeZoomPath + '.tmp';
            fs.writeFileSync(tmpPath, String(pct) + '\n', 'utf8');
            try { fs.chmodSync(tmpPath, 0o644); } catch (e) { /* windows / non-posix */ }
            fs.renameSync(tmpPath, this.nativeZoomPath);
        } catch (e) { /* non-fatal on read-only / Windows test paths */ }
    }

    _syncMapHost(mode, featherMode, standbyCenter, panelAllowed, customFeatherPx, mlogoOn) {
        const cleanMode = (mode === 'native' || mode === 'off')
            ? 'native'
            : ((mode === 'center_panel' || mode === 'center') ? 'center_panel' : 'fullview_dials');
        this.userMapMode = cleanMode;
        const canShaderHost = Boolean(panelAllowed) && (!this.ready || this.crHostMask);
        let effectiveMode = 'native';
        let maskModeNum = 0;
        if (canShaderHost && cleanMode === 'fullview_dials') {
            effectiveMode = 'fullview_dials';
            maskModeNum = this.crHostMask ? 1 : 0;
        }
        this.hostModeActive = effectiveMode;

        const wantsHost = effectiveMode !== 'native';
        const featherPx = featherMode === 'tight' ? 36
            : (featherMode === 'wide' ? 84
                : (featherMode === 'custom' ? clamp(Math.round(Number(customFeatherPx) || 52), 28, 160) : 52));
        this.mapFeatherPx = featherPx;
        this.bezelMaskMode = maskModeNum === 1 ? 'dials' : (maskModeNum === 2 ? 'center' : (maskModeNum === 3 ? 'standby' : 'off'));
        if (!this.cr) return;

        // M-logo cutout pocket: the top-centre stock M-logo is kept visible by cutting a pocket
        // into the dials mask. mask_mode STAYS 1 so the dials mask is always chosen. The pocket flag
        // rides on mask_feather (+200): cluster-render 2.9.13+ accepts feather up to 360 (op_host
        // edge_max) and its shader decodes featherRaw = feather - 200 then cuts the pocket. NOTE:
        // this REQUIRES cluster-render >= 2.9.13 — earlier builds cap mask_feather at 160 and REFUSE
        // the host op ("mask_feather must be a number from 0 to 160"), which drops the map host and
        // shrinks the map. app.json requires cluster-render 2.9.13 so the two deploy together.
        // Only meaningful in dials mode; default on.
        // The M logo always uses this pocket: it grows with the bezel fade (a fixed rect clipped the
        // logo at 96 px). cluster-render 2.9.18+ (hello host_cuts) adds real cutout rects for anything
        // else (mask_cutouts.js, tunable live via <dataDir>/cutouts.json); an "mlogo" rect is ignored.
        const useCuts = this.crHostCuts > 0 && maskModeNum > 0;
        if (useCuts) this.maskCutouts.poll(Date.now());
        const cutsText = useCuts ? this.maskCutouts.text(false) : '';
        const cutSoft = useCuts ? this.maskCutouts.soft : 0;
        const sendFeather = (maskModeNum === 1 && mlogoOn !== false) ? featherPx + 200 : featherPx;
        const key = effectiveMode + '|' + maskModeNum + '|' + sendFeather + '|' + (this.crHostMask ? '1' : '0') + '|' + cutsText + '|' + cutSoft;
        if (key === this.hostConfigKey) return;
        this.hostConfigKey = key;

        if (wantsHost) {
            if (typeof this.cr.host === 'function') {
                const hostOpts = maskModeNum > 0
                    ? Object.assign(this._fullviewHostRect(), { mask_mode: maskModeNum, mask_feather: sendFeather },
                        useCuts ? { mask_cuts: cutsText, mask_cut_soft: cutSoft } : {})
                    : this._fullviewHostRect();
                this.cr.host('panel', hostOpts);
            }
        } else if (typeof this.cr.unhost === 'function') {
            this.cr.unhost('map');
        }
    }

    canUsePanel() {
        return this.isBench || this.slotStatus.safe;
    }

    pixelBytesTotal() {
        let sum = 0;
        const keys = Object.keys(this.layers);
        for (let i = 0; i < keys.length; i++) {
            const r = this.layers[keys[i]].rect;
            sum += r.w * r.h * 8; // Compositor counts image layers 2x RGBA
        }
        return sum;
    }

    layerCount() {
        return Object.keys(this.layers).length;
    }

    // The cluster-render slot config is static at runtime (only the companion's
    // activate/deactivate rewrites it). Re-reading + parsing two files on every
    // render tick (up to 20x/s while a lane animation runs) is pure disk churn
    // that starves the HU; cache it and refresh at most every 2s.
    _inspectSlotThrottled(nowMs) {
        if (nowMs - this.lastSlotCheck < 2000) return this.slotStatus;
        this.lastSlotCheck = nowMs;
        this.slotStatus = inspectClusterSlotConfig(this.confDir);
        return this.slotStatus;
    }

    _readWazeStatus(nowMs) {
        if (nowMs - this.lastWazeCheck < 500) return this.wazeShowing;
        this.lastWazeCheck = nowMs;
        try {
            const st = JSON.parse(fs.readFileSync(this.wazeStatusPath, 'utf8'));
            this.wazeStatus = st && typeof st === 'object' ? {
                state: String(st.state || ''),
                target: String(st.target || ''),
                reason: st.reason ? String(st.reason) : '',
                error: st.error ? String(st.error) : '',
            } : null;
            // Behind the centre screen's picture (center_mirror_link.js) the phone's map is there, only covered. The two
            // services write their files on their own, up to a second apart: what was shown just now still counts.
            const live = Boolean(st && st.state === 'showing') || this.centerMirror.shown;
            if (live) this._mapShownAt = nowMs;
            const covered = Boolean(st && st.state === 'starting' && st.reason === 'under an alert on the cluster' &&
                this.centerMirror.mode !== 'off' && nowMs - this._mapShownAt < 2500);
            this.wazeShowing = Boolean(st && (st.state === 'showing' || covered) && (st.target === 'map' || st.target === 'panel'));
        } catch (e) {
            this.wazeStatus = null;
            this.wazeShowing = false;
        }
        return this.wazeShowing;
    }

    _readClusterRenderStatus(nowMs) {
        if (nowMs - this.lastCrStatusCheck < 1000) return this.mapSlotLocked;
        this.lastCrStatusCheck = nowMs;
        try {
            const txt = fs.readFileSync(this.crStatusPath, 'utf8');
            const lines = txt.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!/\btarget\s+map\b/i.test(line) && !/\bslot\s+0x100\b/i.test(line)) continue;
                if (/locked/i.test(line)) {
                    this.mapSlotLocked = true;
                } else if (/\bshown\b/i.test(line) || /\bstatus\s+2\b/i.test(line)) {
                    this.mapSlotLocked = false;
                }
            }
        } catch (e) { /* keep cr.on('target') state when status.txt is absent */ }
        return this.mapSlotLocked;
    }

    _ensureLayer(name, opts) {
        const existing = this.layers[name];
        if (existing) {
            if (existing.rect.w !== opts.w || existing.rect.h !== opts.h) {
                if (this.cr && typeof this.cr.drop === 'function') {
                    this.cr.drop(existing.ref);
                }
                delete this.layers[name];
            } else {
                if (existing.rect.x !== opts.x || existing.rect.y !== opts.y) {
                    existing.rect.x = opts.x;
                    existing.rect.y = opts.y;
                    if (this.cr) this.cr.set(existing.ref, { x: opts.x, y: opts.y });
                }
                return existing;
            }
        }
        if (!this.cr) return null;
        const ref = this.cr.image({
            target: opts.target,
            klass: opts.klass || 'overlay',
            z: opts.z || 10,
            x: opts.x,
            y: opts.y,
            w: opts.w,
            h: opts.h,
            iw: opts.w,
            ih: opts.h,
            visible: opts.visible !== false,
            contend: opts.contend !== undefined ? opts.contend : false,
        });
        if (!ref) return null;
        const entry = {
            ref,
            target: opts.target,
            rect: { x: opts.x, y: opts.y, w: opts.w, h: opts.h },
            cv: new Canvas(opts.w, opts.h),
            prevBuf: null,
            visible: opts.visible !== false,
        };
        this.layers[name] = entry;
        return entry;
    }

    /* The test scenario file (tuner), re-read at most every second. */
    _readDaScenario() {
        const nowMs = Date.now();
        if (!this.daScenarioFile || nowMs - this._daScenarioPoll < 1000) return this._daScenario;
        this._daScenarioPoll = nowMs;
        let st = null;
        try { st = fs.statSync(this.daScenarioFile); } catch (e) { st = null; }
        const mtime = st ? st.mtimeMs : 0;
        if (mtime === this._daScenarioMtime) return this._daScenario;
        this._daScenarioMtime = mtime;
        this._daScenario = null;
        if (st) {
            try {
                const j = JSON.parse(fs.readFileSync(this.daScenarioFile, 'utf8'));
                if (j && daSymbols.SCENARIOS[j.scenario]) this._daScenario = daSymbols.scenarioState(j.scenario);
                else if (j && j.state) this._daScenario = daSymbols.normaliseState(j.state);
                this.log.info('da symbols: test scenario ' + (j && (j.scenario || 'custom')) + ' from ' + this.daScenarioFile);
            } catch (e) {
                this.log.warn('da symbols: ignoring ' + this.daScenarioFile + ': ' + e.message);
            }
        } else {
            this.log.info('da symbols: test scenario off');
        }
        return this._daScenario;
    }

    /* Driving-assistant state: a test scenario wins, else telemetry.da (from the car's
     * signals once wired up), else nothing. */
    _daState(t) {
        const sc = this._readDaScenario();
        if (sc) return sc;
        return t && t.da ? daSymbols.normaliseState(t.da) : null;
    }

    /* LiveCockpit's own driving-assistant symbols over the hosted map (the KOMBI's are under it). */
    _renderDaSymbols(t, allowed) {
        const da = allowed ? this._daState(t) : null;
        const syms = this.maskCutouts.symbols || {};
        const ids = Object.keys(daSymbols.SYMBOLS);
        const shown = [];
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i], name = 'da_' + id;
            // ECO PRO: the KOMBI moves its symbols above the speed rule; ours follow (cutouts.json "eco")
            const cfg = syms[id] && syms[id].eco && this._lastDriveMode === 'eco' ? Object.assign({}, syms[id], syms[id].eco) : syms[id];
            if (!da || !cfg || cfg.on === false || !daSymbols.symbolShown(id, da)) {
                this._setVisible(name, false);
                continue;
            }
            const sz = daSymbols.symbolSize(id, cfg.size);
            const l = this._ensureOrLocal(name, { target: 'panel', klass: 'overlay', x: cfg.x, y: cfg.y, w: sz.w, h: sz.h, visible: true, z: 14 });
            if (!l) continue;
            const key = daSymbols.symbolKey(id, da, this.daIcons);
            if (key === '-') { this._setVisible(name, false); continue; }
            const grey = Number.isFinite(cfg.grey) ? cfg.grey / 100 : 1;
            const paintKey = key + '@' + sz.w + 'x' + sz.h + '/' + (l.cv ? l.cv.w + 'x' + l.cv.h : '') + '~' + grey;
            if (l.daKey !== paintKey) {
                l.daPainted = daSymbols.paintSymbol(l.cv, id, da, this.daIcons, { grey });
                l.daKey = paintKey;
                if (l.daPainted) this._upload(name, true);
            }
            if (!l.daPainted) { this._setVisible(name, false); continue; }
            this._setVisible(name, true);
            shown.push(id + ':' + key);
        }
        this.daSymbolsShown = shown;
    }

    _setVisible(name, vis) {
        const l = this.layers[name];
        if (!l) return;
        if (l.visible !== vis) {
            l.visible = vis;
            if (this.cr) this.cr.set(l.ref, { visible: vis });
        }
    }

    _upload(name, forceWhole) {
        const l = this.layers[name];
        if (!l || !this.cr) return;
        const nowBuf = Buffer.from(l.cv.d.buffer, l.cv.d.byteOffset, l.cv.d.length);
        if (forceWhole || !l.prevBuf) {
            this.cr.pixels(l.ref, null, nowBuf);
            l.prevBuf = Buffer.from(nowBuf);
            this.bytesSent += nowBuf.length;
            return;
        }
        const rect = changes(l.prevBuf, nowBuf, l.rect.w, l.rect.h);
        if (!rect) return;
        const areaFrac = (rect.w * rect.h) / (l.rect.w * l.rect.h);
        if (areaFrac > 0.72) {
            this.cr.pixels(l.ref, null, nowBuf);
            this.bytesSent += nowBuf.length;
        } else {
            const packed = packRect(nowBuf, l.rect.w, rect);
            this.cr.pixels(l.ref, [rect], packed);
            this.bytesSent += packed.length;
        }
        nowBuf.copy(l.prevBuf);
    }

    connect() {
        if (this.cr) return;
        const cr = new this.ClusterRenderCtor('livecockpit', this.socketPath);
        this.cr = cr;
        cr.on('ready', () => {
            this.ready = true;
            this.connected = true;
            this.targets = cr.targets || '';
            this.crHostLayers = Boolean(cr.hostLayers);
            this.crHostMask = Boolean(cr.hostMask);
            this.crHostCuts = Number(cr.hostCuts) || 0;
            this.crRenderState = Boolean(cr.renderState);
            this.crTexts = Boolean(cr.texts);
            if (!this.crTexts && this._speedGpu) {
                this._dropSpeedGpu();
            }
            this.hostConfigKey = '';
            const keys = Object.keys(this.layers);
            for (let i = 0; i < keys.length; i++) {
                this.layers[keys[i]].prevBuf = null;
            }
            this.log.info('cluster-render ready (panelSlot=' + this.slotStatus.panelSlot + ', canPanel=' + this.canUsePanel() + ', hostLayers=' + this.crHostLayers + ', hostMask=' + this.crHostMask + ', hostCuts=' + this.crHostCuts + ', texts=' + this.crTexts + ')');
        });
        cr.on('hosting', (target, ev) => {
            if (target !== 'map') return;
            const prev = this.hostingState;
            this.hostingState = (ev && ev.state) ? String(ev.state) : '';
            this.hostingReason = (ev && ev.reason) ? String(ev.reason) : '';
            this.hostConfigKey = '';
            if (this.hostingState !== prev && typeof this.onHostStateChange === 'function') {
                try { this.onHostStateChange(); } catch (e) { /* ignore */ }
            }
        });
        cr.on('host', (target, ev) => {
            if (target !== 'map') return;
            const prev = this.mapHostedInto;
            this.mapHostedInto = (ev && ev.into) ? String(ev.into) : '';
            this.hostConfigKey = '';
            if (this.mapHostedInto !== prev && typeof this.onHostStateChange === 'function') {
                try { this.onHostStateChange(); } catch (e) { /* ignore */ }
            }
        });
        cr.on('target', (target, state, holder, reason) => {
            if (target !== 'map') return;
            this.mapTargetState = String(state || '');
            this.mapTargetReason = String(reason || '');
            if (this.mapTargetState === 'waiting' && /locked/i.test(this.mapTargetReason)) {
                this.mapSlotLocked = true;
            } else if (this.mapTargetState === 'shown' || this.mapTargetState === 'parked') {
                this.mapSlotLocked = false;
            }
        });
        cr.on('disconnected', () => {
            this.ready = false;
            this.connected = false;
            this.crHostLayers = false;
            this.crHostMask = false;
            this.crHostCuts = 0;
            this.crRenderState = false;
            this.crTexts = false;
            this.hostingState = '';
            this.hostingReason = '';
            this.mapHostedInto = '';
            this.mapTargetState = '';
            this.mapTargetReason = '';
            this.mapSlotLocked = false;
            this._standbyRescueActive = false;
            this.standbyRescue = false;
            this.bezelMaskMode = 'off';
        });
        cr.on('refused', (op, ref, reason) => {
            const msg = op + ' ref=' + ref + ': ' + reason;
            if (this.refused.length < 16) this.refused.push(msg);
            this.log.warn('cluster-render refused ' + msg);
        });
        cr.connect();
    }

    /**
     * Draw all enabled zones offscreen into Canvases and upload changed regions to cluster-render.
     * Safe to invoke headlessly in unit tests (when connect() hasn't been called).
     */
    render(model, settingsObj, nowMs) {
        this._oemStyle = true;   // BMW original style is the only cluster style
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const s = settingsObj || {};
        this._inspectSlotThrottled(now);
        const enabled = s.enabled !== false;
        const targetPref = s.displayTarget || 'both';
        const wantHud = enabled && (targetPref === 'both' || targetPref === 'hud');
        const wantCluster = enabled && (targetPref === 'both' || targetPref === 'cluster');
        this.centerMirror.poll(now);
        const wazeOn = this._readWazeStatus(now);

        const units = model.units;
        const profile = model.profile;
        const t = model.telemetry || {};
        const eff = effDisplayView(model.efficiency);
        this._rawEff = model.efficiency || {};   // instantaneous values: the curved gauge's bar follows these

        // Drive-mode theme for this frame (Eco/Sport/Comfort/Electric -> native accent colours).
        // Keep the last real theme when the mode signal is briefly absent/unfilled.
        if (t.driveMode && t.driveMode !== this._lastDriveMode) {
            // logged on change: the cutout tuner follows it (ECO PRO has its own symbol places)
            if (this.log && typeof this.log.info === 'function') this.log.info('drive mode: ' + t.driveMode);
        }
        if (t.driveMode) this._lastDriveMode = t.driveMode;
        this.driveTheme = driveModeTheme(this._lastDriveMode || t.driveMode);

        // Native speed/gear rule: above the digits in Eco, below them in the other modes, SLIDING
        // between the two on a mode change. Advance a 0..1 param toward its target each frame;
        // ruleAnimating keeps main.js' 50 ms anim timer alive so the slide is smooth, not a jump.
        const ruleTarget = (this._lastDriveMode === 'eco') ? 0 : 1;
        const ruleDt = this._speedRuleAnimT ? clamp(now - this._speedRuleAnimT, 0, 120) : 16;
        this._speedRuleAnimT = now;
        const ruleStep = ruleDt / 320;   // ~320 ms full slide
        if (this._speedRuleAnim < ruleTarget) this._speedRuleAnim = Math.min(ruleTarget, this._speedRuleAnim + ruleStep);
        else if (this._speedRuleAnim > ruleTarget) this._speedRuleAnim = Math.max(ruleTarget, this._speedRuleAnim - ruleStep);
        this.ruleAnimating = this._speedRuleAnim !== ruleTarget;

        // Consistent Cluster Map Display Modes:
        //   - 'fullview_dials' (default): FullView Map on 0x203 (mask_mode=1) + all outer vitals, nav cards & right BC widget.
        //   - 'center_panel': Center Small Map kept consistently on 0x203 in both driving (mask_mode=2 with 0 km/h pocket)
        //     and engine-off (mask_mode=3 symmetric contour without 0 km/h pocket), keeping right BC widget & overlays active.
        //   - 'native': Pure Stock Mode on 0x100 — completely releases panel 0x203 in both driving and engine-off
        //     so KOMBI4 displays genuine stock 0x100 map + stock 0x200 right BC card while HUD (0x323) stays active.
        const clusterSlotMode = 'panel_only';
        const isOuterOnlyMode = false;
        const canPanel = this.canUsePanel();
        const basePanelAvailable = Boolean(wantCluster && canPanel);

        // HUD navigation & route state (needed before standby map check):
        const hudNavMode = s.hudNavMode || 'own_nav_minimap';
        const hn = t.hudNav || null;
        const wocHudOn = Boolean(hn && hn.wocHudShowing);
        const miniMapOn = Boolean(hn && hn.miniMapActive);
        const fallbackNavOn = Boolean(hn && hn.noTurnFallback);
        const routeOn = Boolean((hn && hn.routeActive) || t.navRouteActive);
        const lanesOn = Boolean((hn && hn.hasLanes) || t.navHasLanes);

        this._readClusterRenderStatus(now);
        const rawMapMode = (s.mapHostMode === 'native' || s.mapHostMode === 'off')
            ? 'native'
            : ((s.mapHostMode === 'center_panel' || s.mapHostMode === 'center') ? 'center_panel' : 'fullview_dials');
        const isPureNativeMode = rawMapMode === 'native';
        const isCenterPanelMode = rawMapMode === 'center_panel';
        const isNativeMapMode = isPureNativeMode || isCenterPanelMode;
        const wazeSlotLocked = Boolean(this.wazeStatus && /locked/i.test((this.wazeStatus.error || '') + ' ' + (this.wazeStatus.reason || '')));
        const drivingActive = Boolean(
            (typeof t.rpm === 'number' && t.rpm > 100) ||
            t.stage === 'D' ||
            t.stage === 'R' ||
            (typeof t.speedKmh === 'number' && t.speedKmh > 1.5)
        );
        const engineOffStandby = Boolean(
            !t.demo &&
            !t.stage &&
            (t.rpm === 0 || t.rpm === null || t.rpm === undefined) &&
            (t.speedKmh === null || t.speedKmh === undefined || t.speedKmh < 0.5)
        );
        this._standbyRescueActive = false;
        this.standbyRescue = false;
        const nativePanelReleased = Boolean(basePanelAvailable && !isOuterOnlyMode && isPureNativeMode);
        // The original project released the whole cluster panel during calls so BMW's call card shows; LiveCockpit keeps
        // its widgets by default (callYield 'keep'), 'bmw' restores the old behaviour.
        const phoneCallYield = Boolean(s.callYield === 'bmw' && (t.callHoldActive || t.callActive));
        const hudCallYield = Boolean(
            t.callRinging ||
            (typeof t.callEndedAt === 'number' && t.callEndedAt > 0 && now >= t.callEndedAt && (now - t.callEndedAt) < 2000)
        );
        // No phone (CarPlay/Android Auto) connected -> no LiveCockpit cluster layout at all: release the panel so the
        // stock KOMBI shows untouched. waze-on-cluster reports state 'showing' only while the phone's cluster stream
        // is drawn ('frozen' = phone still there, stream stalled). Re-acquire at once, release only after
        // PHONE_GATE_HOLD_MS without a live stream so short CarPlay stalls/alerts don't flicker the layout.
        // Skipped when no waze status exists (waze-on-cluster absent) or the user turned the cluster map off.
        const phoneGateActive = this.phoneGateEnabled && Boolean(this.wazeStatus) && s.clusterMapDisable !== true && s.hideWithoutPhone !== false;
        // 'starting' with the stock map in the slot: the phone's picture is there, but BMW's own view keeps it off slot
        // 0x100 (since cluster-render 2.9.20 the assisted driving view, 0x111). FullView draws on the panel instead.
        const waitsForStock = Boolean(this.wazeStatus && this.wazeStatus.state === 'starting' &&
            this.wazeStatus.reason === 'the stock map holds the slot');
        const wazeLiveNow = Boolean(wazeOn || waitsForStock || (this.wazeStatus && this.wazeStatus.state === 'frozen'));
        if (wazeLiveNow) this._phoneLastSeen = now;
        this.phoneLive = !phoneGateActive || wazeLiveNow || (now - this._phoneLastSeen) < PHONE_GATE_HOLD_MS;
        // BMW navigation first (bmw_nav_priority.js): a BMW route -> no LiveCockpit layout, the stock KOMBI with BMW's map
        if (t.bmwNavYield === true) this.phoneLive = false;
        if (this._phoneGateLogged !== this.phoneLive) {
            this._phoneGateLogged = this.phoneLive;
            const ws = this.wazeStatus || {};
            this.log.info('phone gate: ' + (this.phoneLive ? 'layout ON' : 'layout OFF (no phone stream)') +
                ' waze=' + (ws.state || 'none') + '/' + (ws.target || '-') + (ws.reason ? ' (' + ws.reason + ')' : '') +
                ' host=' + this.hostingState + ' gate=' + (phoneGateActive ? 'on' : 'off'));
        }
        let panelAllowed = false;
        let showMapOverlay = false;
        if (wantCluster) {
            panelAllowed = canPanel && !nativePanelReleased && !phoneCallYield && this.phoneLive;
            showMapOverlay = !canPanel && s.fallbackMapBar !== false && wazeOn && !phoneCallYield;
        }
        const wantHostMode = (panelAllowed && !isOuterOnlyMode) ? rawMapMode : 'native';
        this._syncMapHost(wantHostMode, s.mapBezelFeather || 'standard', false, panelAllowed && !isOuterOnlyMode, s.mapBezelFeatherCustomPx, s.showMLogo !== false);
        this._syncNativeMapZoom(s.nativeMapZoom);
        // only while our layout hosts the phone's map: without a host there is no place for the picture
        this.centerMirror.request({
            mode: enabled ? s.centerMap : 'off',
            possible: panelAllowed && this.hostModeActive !== 'native' && s.clusterMapDisable !== true,
            dx: s.centerMapX, dy: s.centerMapY, reverse: t.stage === 'R', front: !(hn && hn.screenOwner === 'NATIVE'),
        }, now);
        this.maskCutouts.poll(Date.now());
        this._renderDaSymbols(t, panelAllowed && !isOuterOnlyMode && this.hostModeActive !== 'native');

        let hudYieldedToNav = false;
        let hudYieldReason = '';
        if (hudCallYield) {
            hudYieldedToNav = true;
            hudYieldReason = 'phone_call';
        } else if (hudNavMode === 'yield_route') {
            hudYieldedToNav = routeOn || wocHudOn;
            hudYieldReason = wocHudOn ? 'waze_hud' : (routeOn ? 'route' : '');
        } else if (!wocHudOn && hudNavMode === 'own_nav_minimap') {
            hudYieldedToNav = miniMapOn || fallbackNavOn;
            hudYieldReason = miniMapOn ? (hn.miniMapReason || 'minimap') : (fallbackNavOn ? 'bmw_nav_fallback' : '');
        } else if (!wocHudOn && hudNavMode === 'yield_lanes') {
            hudYieldedToNav = lanesOn || miniMapOn || fallbackNavOn;
            hudYieldReason = miniMapOn ? (hn.miniMapReason || 'minimap') : (lanesOn ? 'lanes' : (fallbackNavOn ? 'bmw_nav_fallback' : ''));
        }
        const showHud = wantHud && !hudYieldedToNav;
        const showOwnHudNav = showHud && !wocHudOn && hudNavMode !== 'yield_route' && hudNavMode !== 'keep' &&
            Boolean(hn && hn.show);
        // Full-width top-row street, highway shield & exit badge banner when active maneuver has any road/shield/exit
        const showHudRoad = Boolean(showOwnHudNav && hn && hn.show && (
            (hn.show.road && hn.show.road.length > 0) ||
            (hn.show.exitBadge && hn.show.exitBadge.length > 0) ||
            (Array.isArray(hn.show.shields) && hn.show.shields.length > 0)
        ));
        const wocHudOverlay = Boolean(showHud && wocHudOn);

        const hx = clamp(Number(s.hudNudgeX) || 0, -40, 40);
        const hy = clamp(Number(s.hudNudgeY) || 0, -40, 40);
        const cx = clamp(Number(s.clusterNudgeX) || 0, -12, 12);
        const cy = clamp(Number(s.clusterNudgeY) || 0, -12, 12);
        const layoutState = this.layoutStore.get(now);

        const legacyProfileCompat = s.clusterProfile === 'm_compat' || s.clusterProfile === 'safe_minimal';
        const safeMinimal = s.clusterProfile === 'safe_minimal';
        const isBevCar = Boolean(profile && profile.vehicleType === 'bev');
        const isPhevCar = Boolean(profile && profile.vehicleType === 'phev');
        const autoSafeBottom = Boolean(isBevCar || t.mdriveActive || legacyProfileCompat);
        const rawClusterProfile = safeMinimal ? 'safe_minimal' : (autoSafeBottom ? 'm_compat' : 'standard');
        const rawGearDisplay = s.gearDisplay === 'left_of_speed' ? 'below_speed' : (s.gearDisplay || 'below_speed');
        const gearDisplay = isBevCar ? 'off' : ((autoSafeBottom && rawGearDisplay === 'next_to_d') ? 'below_speed' : rawGearDisplay);
        const belowSpeedLine1 = s.belowSpeedLine1 || 'off';
        const belowSpeedLine2 = s.belowSpeedLine2 || 'off';
        const showBsLine1 = belowSpeedLine1 !== 'off';
        const showBsLine2 = belowSpeedLine2 !== 'off';
        const brakeMode = s.brakeIndicator || 'bar_num';
        const cornerLeftMode = s.cornerLeftDisplay || 'oil_cool';
        const hvSocGaugeEnabled = !safeMinimal && s.hvSocGauge !== false;
        const cabinTempEnabled = !safeMinimal && s.cabinTempDisplay !== false;
        const speedMode = s.clusterSpeedOverlay;
        const wazeStatusPresent = Boolean(this.wazeStatus);
        const fullviewMapLive = this.hostModeActive === 'fullview_dials' && (
            !this.cr
                ? (!wazeStatusPresent || wazeOn)
                : (wazeStatusPresent
                    ? (wazeOn && this.hostingState !== 'waiting' && this.hostingState !== 'stopped')
                    : (this.hostingState === 'live'))
        );
        const autoSpeedEligible = fullviewMapLive;
        const speedSettingOn = isPureNativeMode ? false
            : ((speedMode === false || speedMode === 'off') ? false
                : ((speedMode === true || speedMode === 'on') ? true : autoSpeedEligible));
        const clusterSpeedEnabled = speedSettingOn && layoutState.widgets.speed.enabled !== false;
        const clusterTurnCardEnabled = s.clusterTurnCard !== false && layoutState.widgets.guidance_turn_card.enabled !== false;
        const clusterEtaEnabled = s.clusterEtaPill !== false && layoutState.widgets.eta_pill.enabled !== false;
        const speedScale = scaleFactorOf(s.speedScale);
        const speedFontStyle = this._oemStyle ? 'bmw' : ((s.speedFontStyle === 'oem' || s.speedFontStyle === 'num') ? 'oem' : 'sport');
        const showMediaBackdrop = s.mediaBackdrop !== false;
        this._tripRef = s.widgetTripRef || 'start';
        this._effStyle = s.efficiencyStyle === 'bmw' ? 'bmw' : 'curved';   // "Werte ab" reference for the Total/trip card (HU doesn't expose it)
        const turnCardScale = scaleFactorOf(s.turnCardScale);
        const turnCardAlign = (s.turnCardAlign === 'center' || s.turnCardAlign === 'left') ? s.turnCardAlign : 'auto_fit';
        const turnCardTextOffsetX = clamp(Math.round(Number(s.turnCardTextOffsetX) || 0), -80, 80);
        const etaPillScale = scaleFactorOf(s.etaPillScale);
        const speedPlate = resolvePlateStyle(s.speedPlate, 'none');
        const belowSpeedPlate = resolvePlateStyle(s.belowSpeedPlate, 'none');
        const turnCardPlate = resolvePlateStyle(s.turnCardPlate, 'glass_light');
        const etaPillPlate = resolvePlateStyle(s.etaPillPlate, 'glass_light');
        const cornerRightMode = resolveCornerRightMode(s.cornerRightDisplay, profile, t, hvSocGaugeEnabled);
        const rightWidgetMode = s.rightWidgetMode || (((s.widgetMedia !== false ? 'M' : '') + (s.widgetTrip !== false ? 'T' : '') + (s.widgetTpms ? 'P' : '')) || 'off');
        const hudHeadwayMode = s.hudHeadway || 'full';
        const hudLine1 = s.hudLine1 || 'off';
        const hudLine2 = s.hudLine2 || 'off';
        const hudLine3 = s.hudLine3 || 'off';

        const chg = t.charging || null;
        const isCharging = Boolean(chg && chg.active);

        // Smart Anomaly Alert auto-switch & left-stalk BC dismissal:
        //   - New alert (or new preview trigger) auto-switches Right-Wing Widget to `'tpms'` (Tire & Alerts)
        //     and displays a readable plain-English alert message on HUD Line 3.
        //   - Pressing BC dismisses the HUD alert AND immediately switches the Right-Wing Widget to the next enabled page.
        const media = t.media || null;
        const curBcStep = (media && typeof media.bcStep === 'number') ? media.bcStep
            : (media && typeof media.bcClicks === 'number' ? media.bcClicks : 0);
        if (isCharging && !this._wasCharging) {
            this._bcBase = curBcStep;
        } else if (!isCharging && this._wasCharging) {
            this._bcBase = 0;
        }
        this._wasCharging = isCharging;

        const rawAlert = model.previewAlert || (s.smartAlerts !== false ? (profile && profile.alert) : null);
        const alertKey = rawAlert
            ? (rawAlert.seq !== undefined ? ('P:' + rawAlert.seq) : ((rawAlert.id || 'a') + ':' + (rawAlert.severity || 'amber') + ':' + (rawAlert.corner || '')))
            : '';
        if (!alertKey) {
            this._activeAlertKey = '';
            this._alertDismissed = false;
        } else if (alertKey !== this._activeAlertKey) {
            this._activeAlertKey = alertKey;
            this._alertBcBase = curBcStep;
            this._alertDismissed = false;
        } else if (!this._alertDismissed && curBcStep !== this._alertBcBase) {
            this._alertDismissed = true;
            this._bcBase = curBcStep;
        }
        const activeAlert = (rawAlert && !this._alertDismissed) ? rawAlert : null;
        const rightWidgetPage = (!panelAllowed || isOuterOnlyMode || isPureNativeMode) ? 'off'
            : (activeAlert ? 'tpms' : resolveRightWidgetPage(s, media, isCharging, this._bcBase));

        let hero;
        let heroCol;
        let heroUnitCol = COL.softBlue;
        let subText = '';
        let subCol = COL.softBlue;
        let subBolt = false;

        if (isCharging) {
            const hasChgKw = typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw);
            hero = {
                value: hasChgKw ? ('+' + chg.chargeKw.toFixed(1)) : '--',
                unit: 'kW',
                bolt: hasChgKw,
            };
            heroCol = COL.cyan;
            subText = chg.maxAmps ? (tr('CHARGING') + ' ' + Math.round(chg.maxAmps) + 'A') : tr('CHARGING');
            subCol = COL.softBlue;
        } else {
            hero = profile.isEv
                ? formatEvEff(eff.evKmPerKwh, units)
                : formatFuelEff(eff.fuelLPer100km, eff.isDfco, units);
            heroCol = profile.mode === 'ev_regen' ? COL.cyan : COL.white;
            heroUnitCol = profile.isEv ? COL.softBlue : COL.white;

            if (profile.isEv) {
                const pFmt = formatPowerKw(t.hvKw);
                subText = pFmt.text;
                subBolt = Boolean(pFmt.charging);
                subCol = (t.hvKw !== null && t.hvKw > 55) ? COL.amber : COL.cyan;
            } else {
                const rpmLive = (typeof t.rpm === 'number' && isFinite(t.rpm) && t.rpm > 0)
                    ? Math.round(t.rpm)
                    : null;
                const rpmStr = rpmLive !== null ? String(rpmLive) : '--';
                if (profile.isCold && profile.coldCeilingRpm) {
                    const ceilRpm = Math.round(profile.coldCeilingRpm);
                    subText = rpmStr + ' / ' + ceilRpm + ' RPM';
                    subCol = (rpmLive !== null && rpmLive >= ceilRpm) ? COL.amber : COL.white;
                } else if (typeof t.boostBar === 'number' && isFinite(t.boostBar)) {
                    const bFmt = formatPress(t.boostBar, true, units);
                    subText = rpmStr + ' RPM  ' + bFmt.value + ' ' + String(bFmt.unit || 'psi').toUpperCase();
                    subCol = COL.white;
                } else {
                    subText = rpmStr + ' RPM';
                    subCol = COL.white;
                }
            }
        }

        const inNormalD = t.stage === 'D' && t.program !== 'S' && t.program !== 'M' &&
            typeof t.gear === 'number' && t.gear >= 1 && t.gear <= 8;
        const dGearText = inNormalD ? ('D' + Math.round(t.gear)) : '';
        const isParked = t.stage === 'P' || (
            !t.stage &&
            (t.speedKmh === null || t.speedKmh === undefined || t.speedKmh < 0.5) &&
            !(typeof t.gear === 'number' && t.gear !== 0)
        );
        const fg = typeof t.frictionG === 'number' && isFinite(t.frictionG) ? Math.max(0, t.frictionG) : 0;
        const brakeHold = !isParked && Boolean(t.brakeHold) && fg <= 0.02;
        const brakeLit = (!isParked && fg > 0.02) ? clamp(Math.round((fg / 0.55) * 20), 1, 20) : (brakeHold ? 1 : 0);
        const showBrakeRail = !safeMinimal && brakeMode !== 'off' && !isParked;

        const iceChargeBarEnabled = s.iceChargeBar !== false;
        const isPhevForIceChg = Boolean(profile && profile.vehicleType === 'phev');
        const iceChgEval = (iceChargeBarEnabled && isPhevForIceChg && !isCharging && !isParked && brakeLit === 0)
            ? computeIceBatteryCharge({
                rpm: t.rpm,
                engineOn: Boolean(profile && profile.engineOn),
                speedKmh: t.speedKmh,
                hvKw: t.hvKw,
                pedalPct: t.pedalPct,
                torqueNm: t.torqueNm,
                recupPct: t.recupPct,
                gLong: t.gLong,
                driverBraking: t.driverBraking,
                absActive: t.absActive,
                frictionG: fg,
                brakeBar: t.brakeBar,
                isDfco: Boolean(eff.isDfco),
                pureRegen: Boolean(t.pureRegen),
                plugConnected: Boolean(chg && chg.plugConnected),
                chargingActive: isCharging,
            }, this._iceChgState, now)
            : computeIceBatteryCharge({ chargingActive: true }, this._iceChgState, now);
        const iceChargeActive = Boolean(iceChgEval && iceChgEval.active && brakeLit === 0);
        const iceChargeKw = iceChargeActive ? iceChgEval.chargeKw : 0;
        const iceChargeLit = iceChargeActive ? clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * 20), 1, 20) : 0;

        const showHvSocGauge = Boolean(
            panelAllowed &&
            hvSocGaugeEnabled &&
            (isPhevCar || isBevCar) &&
            typeof t.soc === 'number' && isFinite(t.soc)
        );
        const showCabinTemp = Boolean(
            panelAllowed &&
            cabinTempEnabled &&
            typeof t.cabinTempC === 'number' && isFinite(t.cabinTempC)
        );
        const showHudHeadway = Boolean(
            showHud &&
            hudHeadwayMode !== 'off' &&
            t.leadVehicle && t.leadVehicle.active
        );

        const gearNudgeX = Math.round(Number(s.gearNudgeX) || 0);
        const gearNudgeY = Math.round(Number(s.gearNudgeY) || 0);
        const useStandaloneGearBadge = Boolean(
            gearDisplay === 'below_speed' && inNormalD &&
            (gearNudgeX !== 0 || gearNudgeY !== 0 || (!showBsLine1 && !showBsLine2))
        );
        const bsGearStr = (gearDisplay === 'below_speed' && !useStandaloneGearBadge) ? dGearText : '';
        const showBelowSpeed = showBsLine1 || showBsLine2 || Boolean(bsGearStr);

        const turnCardCfg = (layoutState.widgets && layoutState.widgets.guidance_turn_card) || {};
        const trigRaw = s.turnCardTriggerM !== undefined ? s.turnCardTriggerM
            : (turnCardCfg.autoTriggerDistanceMeters !== undefined ? turnCardCfg.autoTriggerDistanceMeters : 350);
        const turnAlwaysOn = s.clusterTurnCard === 'always' || trigRaw === 'always' || Number(trigRaw) >= 99999;
        const turnTriggerM = turnAlwaysOn ? 999999 : clamp(Number(trigRaw) || 350, 50, 5000);
        const turnHoldMs = Math.round(clamp(Number(turnCardCfg.dismissDelaySeconds) || 2.5, 0, 15) * 1000);
        const turnDistMeters = (hn && typeof hn.turnDistMeters === 'number' && isFinite(hn.turnDistMeters)) ? hn.turnDistMeters : null;
        // NavTracker.snapshot() stores the maneuver object in `hn.show` (`hn.guide` is the provider string like 'CAR_PLAY').
        const rawGuideObj = (routeOn && hn && hn.show && typeof hn.show === 'object') ? hn.show : null;
        let activeGuide = rawGuideObj;
        if (rawGuideObj && turnDistMeters !== null && turnDistMeters >= 0) {
            const existingM = metres(rawGuideObj);
            if (!rawGuideObj.dist || (existingM !== null && Math.abs(existingM - turnDistMeters) >= 20 && turnDistMeters < 1000)) {
                let dTxt;
                let uTxt;
                if (units && units.distUnit === 'mi') {
                    const ft = Math.round(turnDistMeters * 3.28084);
                    if (ft >= 528) {
                        const mi = turnDistMeters / 1609.344;
                        dTxt = mi >= 10 ? mi.toFixed(0) : mi.toFixed(1);
                        uTxt = 'mi';
                    } else {
                        dTxt = String(Math.max(10, Math.round(ft / 10) * 10));
                        uTxt = 'ft';
                    }
                } else if (turnDistMeters >= 1000) {
                    const km = turnDistMeters / 1000;
                    dTxt = km >= 10 ? km.toFixed(0) : km.toFixed(1);
                    uTxt = 'km';
                } else {
                    dTxt = String(Math.max(10, Math.round(turnDistMeters / 10) * 10));
                    uTxt = 'm';
                }
                activeGuide = Object.assign({}, rawGuideObj, { dist: dTxt, unit: uTxt });
            }
        }
        const allowNativeMapNav = Boolean(!panelAllowed && wantCluster && isPureNativeMode && !phoneCallYield);
        const allowClusterNavCards = Boolean(panelAllowed || allowNativeMapNav);
        let turnCardGuide = null;
        if (!routeOn || !clusterTurnCardEnabled || !allowClusterNavCards) {
            this._turnCardHold = null;
        } else if (activeGuide && (turnAlwaysOn || (turnDistMeters !== null && turnDistMeters <= turnTriggerM))) {
            this._turnCardHold = { untilMs: now + turnHoldMs, guide: activeGuide };
            turnCardGuide = activeGuide;
        } else if (this._turnCardHold && now < this._turnCardHold.untilMs) {
            turnCardGuide = activeGuide || this._turnCardHold.guide;
        } else {
            this._turnCardHold = null;
        }

        const showClusterSpeed = Boolean(panelAllowed && clusterSpeedEnabled);
        const showPanelTurnCard = Boolean(panelAllowed && clusterTurnCardEnabled && turnCardGuide);
        const clusterEtaObj = (routeOn && hn && hn.eta && (hn.eta.text || typeof hn.eta.remainMeters === 'number')) ? hn.eta : null;
        // BMW original: the CarPlay map shows the phone's own arrival pill (Google Maps fits it into FullView's safe
        // area), so LiveCockpit draws no arrival time of its own: neither a capsule nor a row in the right trip card.
        this._tripCardEta = null;
        const showPanelEtaPill = Boolean(panelAllowed && clusterEtaEnabled && clusterEtaObj && !this._oemStyle);
        const showNativeMapTurnCard = Boolean(allowNativeMapNav && clusterTurnCardEnabled && turnCardGuide);
        const showNativeMapEtaPill = Boolean(allowNativeMapNav && clusterEtaEnabled && clusterEtaObj);
        const showClusterTurnCard = Boolean(showPanelTurnCard || showNativeMapTurnCard);
        const showClusterEtaPill = Boolean(showPanelEtaPill || showNativeMapEtaPill);
        const showHudMain = Boolean(
            showHud && (
                hudLine1 !== 'off' ||
                hudLine2 !== 'off' ||
                hudLine3 !== 'off' ||
                Boolean(activeAlert && (activeAlert.hudText || activeAlert.label))
            )
        );

        this.lastSummary = {
            hero, heroCol, heroUnitCol, subText, subCol, subBolt, inNormalD, dGearText,
            isParked, isCharging, showBrakeRail, brakeHold,
            belowSpeedLine1, belowSpeedLine2, showBelowSpeed,
            iceChargeActive, iceChargeKw, iceChargeLit,
            panelAllowed, phoneCallYield, hudCallYield,
            showHud, showHudMain, showOwnHudNav, showHudRoad, showHudHeadway, hudHeadwayMode,
            showHvSocGauge, showCabinTemp,
            showClusterSpeed, showClusterTurnCard, showClusterEtaPill, showNativeMapTurnCard, showNativeMapEtaPill,
            nativeMapZoomPct: this.nativeMapZoomPct, turnDistMeters,
            hostModeActive: this.hostModeActive,
            userMapMode: this.userMapMode,
            isNativeMapMode,
            isPureNativeMode,
            isCenterPanelMode,
            isOuterOnlyMode,
            nativePanelReleased,
            driveMode: this.driveTheme ? this.driveTheme.mode : 'comfort',
            driveThemeAccent: this.driveTheme ? this.driveTheme.accent : DEFAULT_DRIVE_THEME.accent,
            standbyRescue: this.standbyRescue,
            crHostLayers: this.crHostLayers,
            crHostMask: this.crHostMask,
            crRenderState: this.crRenderState,
            bezelMaskMode: this.bezelMaskMode,
            clusterProfile: rawClusterProfile,
            mapFeatherPx: this.mapFeatherPx || 52,
            hostingState: this.hostingState,
            hostingReason: this.hostingReason,
            mapHostedInto: this.mapHostedInto,
            wazeStatus: this.wazeStatus,
            phoneLive: this.phoneLive,
            wocHudOverlay, hudYieldedToNav, hudYieldReason,
            showFallbackMap: showMapOverlay, showMapOverlay, clusterSlotMode,
            rightWidgetMode, rightWidgetPage,
            activeAlert, alertDismissed: this._alertDismissed, fontSource: getFontSource(),
            brakeMode, brakeLit, frictionG: fg, brakeBar: t.brakeBar,
            cornerLeftMode, cornerRightMode,
            hudLine1, hudLine2, hudLine3,
        };

        // 1. CLUSTER PANEL LAYERS (slot 0x203)
        if (panelAllowed) {
            // 1a. Zone 1: Below Speed Indicator (392..606, 445..529; clear gap under speed & above traffic light sign)
            if (showBelowSpeed) {
                const bsRect = resolveWidgetRect(layoutState, 'below_speed', BELOW_SPEED_BASE, cx, cy, {
                    minX: 387, maxX: 412, minY: 433, maxY: 452,
                });
                const lBs = this._ensureOrLocal('below_speed', Object.assign({ target: 'panel', visible: true, z: 12 }, bsRect));
                this._paintBelowSpeed(lBs.cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, bsGearStr, gearDisplay === 'below_speed' && !useStandaloneGearBadge, 108, showBsLine1, showBsLine2, belowSpeedPlate);
                this._setVisible('below_speed', true);
                this._upload('below_speed');
            } else {
                this._setVisible('below_speed', false);
            }

            // 1a2. Motorsport Digital Speed Overlay (334..630, 318..426 by default; OEM-style right unit + GPU text layer)
            if (showClusterSpeed) {
                this._speedDigitDy = clamp(Math.round(Number(s.speedDigitNudgeY) || 0), -60, 40);
                const spNx = clamp(Number(s.speedOverlayNudgeX) || 0, -300, 960);
                const spNy = clamp((Number(s.speedOverlayNudgeY) || 0) + (speedFontStyle === 'bmw' ? modeSpeedNudgeY(this._lastDriveMode) : 0), -300, 220);
                const spCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.speed);
                const spW = Math.round(SPEED_BASE.w * speedScale);
                const spH = Math.round(SPEED_BASE.h * speedScale);
                const spScaledBase = {
                    x: (SPEED_BASE.x + Math.round(SPEED_BASE.w / 2)) - Math.round(spW / 2),
                    y: (SPEED_BASE.y + Math.round(SPEED_BASE.h / 2)) - Math.round(spH / 2),
                    w: spW,
                    h: spH,
                };
                const spRect0 = resolveWidgetRect(layoutState, 'speed', spCustom ? SPEED_BASE : spScaledBase, cx + spNx, cy + spNy, {
                    minX: 140, maxX: 1780 - spScaledBase.w, minY: 40, maxY: 580 - spScaledBase.h,
                });
                const spdFmt = formatSpeed(t.speedKmh, units, s.speedDisplayOffset);
                const spCfg = layoutState.widgets.speed || SPEED_BASE;
                const showSpdUnit = spCfg.showUnit !== false;
                const effFontSz = spCustom ? (spCfg.fontSize || 84)
                    : clamp(Math.round((spCfg.fontSize || 84) * speedScale * (speedFontStyle === 'bmw' ? BMW_SPEED_SCALE : 1)), 48, 112);
                const plateOnSpd = speedPlate !== 'none' && speedPlate !== 'outline_only';
                const unitStrSpd = (showSpdUnit && spdFmt.unit) ? String(spdFmt.unit) : '';
                const bmwSpd = speedFontStyle === 'bmw';
                // BMW style: own layer size so rule/digits/unit land exactly on the stock readout
                const spLayout = bmwSpd ? bmwSpeedLayout(clamp(effFontSz, 48, 112), this._speedRuleAnim, this._speedDigitDy) : null;
                const spRect = spLayout ? { x: spRect0.x, y: spRect0.y, w: spLayout.w, h: spLayout.h } : spRect0;
                const unitSzSpd = bmwSpd ? bmwSpeedUnitSize(effFontSz) : clamp(Math.round(effFontSz * 0.29), 18, 30);
                const padXSpd = bmwSpd ? 10 : (plateOnSpd ? 16 : 10);
                const gapSpd = bmwSpd ? Math.max(6, Math.round(effFontSz * 0.07)) : Math.max(8, Math.round(effFontSz * 0.11));
                const tmpCv = (this.layers.speed && this.layers.speed.cv) || new Canvas(16, 16);
                const unitWSpd = unitStrSpd ? Math.ceil(tmpCv.textWidth(unitStrSpd, unitSzSpd, { font: bmwSpd ? 'label' : 'bold' })) : 0;
                const digitRightX = spLayout ? spLayout.digitRight
                    : (unitStrSpd ? Math.max(48, spRect.w - padXSpd - unitWSpd - gapSpd) : spRect.w);
                const digitAlignSpd = (unitStrSpd || spLayout) ? 'right' : 'center';
                const digitY = spLayout ? spLayout.digitY : Math.round(spRect.h * 0.77);
                const gpuTextOn = this._syncSpeedGpu(spRect, spdFmt.value, effFontSz, speedFontStyle, digitY, digitAlignSpd, digitRightX);

                if (gpuTextOn) {
                    if (speedPlate !== 'none' || showSpdUnit) {
                        const lSpd = this._ensureOrLocal('speed', Object.assign({ target: 'panel', visible: true, z: 11 }, spRect));
                        const spKey = ['GPU', spdFmt.unit, effFontSz, speedFontStyle, showSpdUnit ? 1 : 0, speedPlate, spRect.w, spRect.h, (bmwSpd ? Math.round(this._speedRuleAnim * 24) + (this._lastDriveMode === 'sport' ? 's' : '') : 0), this._speedDigitDy].join('|');
                        if (spKey !== lSpd._renderedKey || (this.cr && !lSpd.prevBuf)) {
                            this._paintClusterSpeed(lSpd.cv, spdFmt, showSpdUnit, effFontSz, speedPlate, speedFontStyle, true);
                            lSpd._renderedKey = spKey;
                        }
                        this._setVisible('speed', true);
                        this._upload('speed');
                    } else {
                        this._setVisible('speed', false);
                    }
                } else {
                    this._setSpeedGpuVisible(false);
                    const lSpd = this._ensureOrLocal('speed', Object.assign({ target: 'panel', visible: true, z: 12 }, spRect));
                    const spKey = [spdFmt.value, spdFmt.unit, effFontSz, speedFontStyle, showSpdUnit ? 1 : 0, speedPlate, spRect.w, spRect.h, (bmwSpd ? Math.round(this._speedRuleAnim * 24) + (this._lastDriveMode === 'sport' ? 's' : '') : 0), this._speedDigitDy].join('|');
                    if (spKey !== lSpd._renderedKey || (this.cr && !lSpd.prevBuf)) {
                        this._paintClusterSpeed(lSpd.cv, spdFmt, showSpdUnit, effFontSz, speedPlate, speedFontStyle, false);
                        lSpd._renderedKey = spKey;
                    }
                    this._setVisible('speed', true);
                    this._upload('speed');
                }
                this._lastSpeedCtx = {
                    show: true,
                    spRect,
                    showUnit: showSpdUnit,
                    effFontSz,
                    speedPlate,
                    speedFontStyle,
                    gpuTextOn,
                    valStr: spdFmt.value,
                };
            } else {
                this._setVisible('speed', false);
                this._setSpeedGpuVisible(false);
                if (this._lastSpeedCtx) this._lastSpeedCtx.show = false;
            }
            this.lastSummary.speedGpuText = Boolean(this._speedGpu && this._speedGpu.visible);

            // 1a3. Top-Center 5AU Pocket iOS Turn Card (760..1160, 18..114 by default; scalable & alignable above GEAR_WIN)
            if (showPanelTurnCard) {
                const tcNx = clamp(Number(s.turnCardNudgeX) || 0, -520, 520);
                const tcUserNy = Number(s.turnCardNudgeY) || 0;
                const tcCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.guidance_turn_card);
                // Auto-shift the card clear of the M-logo pocket unless the user positioned it themselves.
                const tcAutoNy = (s.showMLogo !== false && !tcCustom && tcUserNy === 0) ? MLOGO_TURN_CARD_AUTO_DY : 0;
                const tcNy = clamp(tcUserNy + tcAutoNy, -18, 500);
                const tcW = Math.round(TURN_CARD_BASE.w * turnCardScale);
                const tcH = Math.round(TURN_CARD_BASE.h * turnCardScale);
                const tcScaledBase = {
                    x: 960 - Math.round(tcW / 2),
                    y: TURN_CARD_BASE.y,
                    w: tcW,
                    h: tcH,
                };
                const tcRect = resolveWidgetRect(layoutState, 'guidance_turn_card', tcCustom ? TURN_CARD_BASE : tcScaledBase, cx + tcNx, cy + tcNy, {
                    minX: 220, maxX: 1740 - tcScaledBase.w, minY: 0, maxY: 540,
                });
                const lTc = this._ensureOrLocal('guidance_turn_card', Object.assign({ target: 'panel', visible: true, z: 15 }, tcRect));
                const tk = [hudNavKey(turnCardGuide), turnCardPlate, turnCardAlign, turnCardTextOffsetX, tcRect.w + 'x' + tcRect.h, getLanguage()].join('|');
                if (tk !== lTc._renderedKey || (this.cr && !lTc.prevBuf)) {
                    this._paintClusterTurnCard(lTc.cv, turnCardGuide, units, turnCardPlate, turnCardScale, turnCardAlign, turnCardTextOffsetX);
                    lTc._renderedKey = tk;
                }
                this._setVisible('guidance_turn_card', true);
                this._upload('guidance_turn_card');
            } else {
                this._setVisible('guidance_turn_card', false);
            }

            // 1a5. Bottom-Center iOS Arrival ETA Capsule (760..1160, 628..674 by default; scalable with GEAR_WIN guard)
            if (showPanelEtaPill) {
                const epNx = clamp(Number(s.etaPillNudgeX) || 0, -520, 520);
                const epNy = clamp(Number(s.etaPillNudgeY) || 0, -560, 60);
                const epCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.eta_pill);
                const epBase = this._oemStyle ? ETA_PILL_BASE_OEM : ETA_PILL_BASE;
                const epW = Math.round(epBase.w * etaPillScale);
                const epH = Math.round(epBase.h * etaPillScale);
                const epScaledBase = {
                    x: 960 - Math.round(epW / 2),
                    y: epBase.y - Math.round((epH - epBase.h) / 2),
                    w: epW,
                    h: epH,
                };
                const epRect = resolveWidgetRect(layoutState, 'eta_pill', epCustom ? epBase : epScaledBase, cx + epNx, cy + epNy, {
                    minX: 220, maxX: 1740 - epScaledBase.w, minY: 60, maxY: 716 - epScaledBase.h,
                });
                // Never allow ETA capsule to enter KOMBI4 GEAR_WIN (x=1380..1460, y=648..720)
                if (autoSafeBottom) {
                    if (epRect.y + epRect.h > 642 && epRect.x + epRect.w > 1258) {
                        epRect.x = Math.max(220, 1258 - epRect.w);
                    }
                } else if (epRect.y + epRect.h > 646 && epRect.x + epRect.w > 1378) {
                    epRect.x = Math.max(220, 1378 - epRect.w);
                }
                const lEp = this._ensureOrLocal('eta_pill', Object.assign({ target: 'panel', visible: true, z: 14 }, epRect));
                const remMinKey = typeof clusterEtaObj.remainSec === 'number' ? Math.round(clusterEtaObj.remainSec / 60) : -1;
                const remKmKey = typeof clusterEtaObj.remainMeters === 'number' ? Math.round(clusterEtaObj.remainMeters / 100) : -1;
                const epKey = [this._oemStyle ? 'oem' : 'cp', clusterEtaObj.text || '', remMinKey, remKmKey, units.distUnit, etaPillPlate, epRect.w, epRect.h, getLanguage()].join('|');
                if (epKey !== lEp._renderedKey || (this.cr && !lEp.prevBuf)) {
                    this._paintClusterEtaPill(lEp.cv, clusterEtaObj, units, etaPillPlate, etaPillScale);
                    lEp._renderedKey = epKey;
                }
                this._setVisible('eta_pill', true);
                this._upload('eta_pill');
            } else {
                this._setVisible('eta_pill', false);
            }

            // 1b. Zone 2: Shift Position — freely movable gear_badge in below_speed mode, or GEAR_WIN-safe next_to_d
            const showGearDigit = !autoSafeBottom && gearDisplay === 'next_to_d' && inNormalD;
            if (showGearDigit) {
                const gdNx = clamp(gearNudgeX, 0, 120);
                const gdNy = clamp(gearNudgeY, -12, 12);
                const gdRect = resolveWidgetRect(layoutState, 'gear_d', GEAR_D_BASE, cx + gdNx, cy + gdNy, {
                    minX: 1461,
                    maxX: gdNx > 0 ? 1580 : 1464,
                    minY: gdNy !== 0 ? 638 : 648,
                    maxY: gdNy !== 0 ? 662 : 654,
                });
                gdRect.x = Math.max(1461, gdRect.x);
                const lGd = this._ensureOrLocal('gear_d', Object.assign({ target: 'panel', visible: true, z: 14 }, gdRect));
                this._paintGearNextToD(lGd.cv, String(Math.round(t.gear)));
                this._setVisible('gear_d', true);
                this._upload('gear_d');
            } else {
                this._setVisible('gear_d', false);
            }

            if (useStandaloneGearBadge) {
                const gbNx = clamp(gearNudgeX, -300, 960);
                const gbNy = clamp(gearNudgeY, -360, 220);
                const gbRect = resolveWidgetRect(layoutState, 'gear_badge', GEAR_BADGE_BASE, cx + gbNx, cy + gbNy, {
                    minX: 140, maxX: 1760 - GEAR_BADGE_BASE.w, minY: 40, maxY: 642 - GEAR_BADGE_BASE.h,
                });
                if (gbRect.y + gbRect.h > 646 && gbRect.x < 1461 && gbRect.x + gbRect.w > 1378) {
                    gbRect.y = 646 - gbRect.h;
                }
                const lGb = this._ensureOrLocal('gear_badge', Object.assign({ target: 'panel', visible: true, z: 14 }, gbRect));
                const gbKey = dGearText + '|' + gbRect.w + 'x' + gbRect.h;
                if (gbKey !== lGb._renderedKey || (this.cr && !lGb.prevBuf)) {
                    lGb.cv.clear(COL.clear);
                    drawTextBoldShadow(lGb.cv, dGearText, Math.round(lGb.cv.w / 2), 30, 26, COL.white, { font: 'bold', align: 'center' });
                    lGb._renderedKey = gbKey;
                }
                this._setVisible('gear_badge', true);
                this._upload('gear_badge');
            } else {
                this._setVisible('gear_badge', false);
            }

            // 1b2. Stacked 'CABIN' Interior Temperature (HVAC-mode colored):
            //   - ICE cars: x=1712..1763 (empty black pocket right of stock ambient +14.5°C [1510..1674] & left of 12V [1816+])
            //   - Metric / autoSafeBottom PHEV / BEV cars: x=1170..1221 (left of COMFORT [1230+], clear of ETA pill, +14.5°C & EV_RANGE)
            //   - US PHEV cars: x=1488..1539 (between gear_d [1461..1487] and shorter stock +57°F [1540+])
            if (showCabinTemp) {
                const isMetricTemp = Boolean(units && units.tempUnit === 'C');
                const defaultCabinX = autoSafeBottom
                    ? ((isPhevCar || isBevCar) ? 1170 : 1712)
                    : (!isPhevCar ? 1712 : (isMetricTemp ? 1170 : 1488));
                const cabinCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.cabin_temp);
                const cabinBase = Object.assign({}, CABIN_TEMP_BASE, { x: defaultCabinX });
                const minCabinX = defaultCabinX === 1488 ? 1487 : defaultCabinX - 12;
                const maxCabinX = defaultCabinX === 1488 ? 1489 : defaultCabinX + 12;
                const ctRect = cabinCustom
                    ? resolveWidgetRect(layoutState, 'cabin_temp', cabinBase, cx, cy, null)
                    : {
                        x: clamp(defaultCabinX + cx, minCabinX, maxCabinX),
                        y: clamp(CABIN_TEMP_BASE.y + cy, 650, 658),
                        w: CABIN_TEMP_BASE.w,
                        h: CABIN_TEMP_BASE.h,
                    };
                const lCt = this._ensureOrLocal('cabin_temp', Object.assign({ target: 'panel', visible: true, z: 14 }, ctRect));
                this._paintCabinTemp(lCt.cv, t.cabinTempC, units, t.cabinHvacMode);
                this._setVisible('cabin_temp', true);
                this._upload('cabin_temp');
            } else {
                this._setVisible('cabin_temp', false);
            }

            // 1c. Zone 3: Slim Friction Brake Force Rail (1280..1576, 609..640; hidden in Park; alerts now live in right_widget!)
            const brRect = resolveWidgetRect(layoutState, 'brake_rail', BRAKE_RAIL_BASE, cx, cy, {
                minX: 1276, maxX: 1288, minY: 599, maxY: 617,
            });
            const lBr = this._ensureOrLocal('brake_rail', Object.assign({ target: 'panel', visible: showBrakeRail, z: 13 }, brRect));
            if (showBrakeRail) {
                this._paintBrakeRail(
                    lBr.cv, fg, brakeLit, Boolean(t.absActive),
                    brakeMode === 'bar_num' && (brakeLit === 0 || !brakeHold),
                    t.brakeBar, iceChargeKw, iceChargeLit
                );
                this._setVisible('brake_rail', true);
                this._upload('brake_rail');
            } else {
                this._setVisible('brake_rail', false);
            }

            // 1d. Zone 4: Bottom-Left Oil + Coolant Temperatures (8..124, 643..709)
            const clRect = resolveWidgetRect(layoutState, 'corner_left', CORNER_LEFT_BASE, cx, cy, {
                minX: 6, maxX: 9, minY: 643, maxY: 648,
            });
            const lCl = this._ensureOrLocal('corner_left', Object.assign({ target: 'panel', visible: cornerLeftMode !== 'off', z: 12 }, clRect));
            if (cornerLeftMode !== 'off') {
                this._paintCornerLeft(lCl.cv, t, units, cornerLeftMode, Number(s.coldOilC) || 75, isBevCar);
                this._setVisible('corner_left', true);
                this._upload('corner_left');
            } else {
                this._setVisible('corner_left', false);
            }

            // 1e. Zone 5: Bottom-Right 12V Battery % / Vital (1816..1914, 646..712; separated from battery icon)
            const crRect = resolveWidgetRect(layoutState, 'corner_right', CORNER_RIGHT_BASE, cx, cy, {
                minX: 1815, maxX: 1820, minY: 644, maxY: 651,
            });
            const lCr = this._ensureOrLocal('corner_right', Object.assign({ target: 'panel', visible: cornerRightMode !== 'off', z: 12 }, crRect));
            if (cornerRightMode !== 'off') {
                this._paintCornerRight(lCr.cv, t, units, cornerRightMode);
                this._setVisible('corner_right', true);
                this._upload('corner_right');
            } else {
                this._setVisible('corner_right', false);
            }

            // 1e2. PHEV HV Battery SoC % Overlay Inside HV Battery Sub-Gauge (1796..1888, 452..508; well above 50 mark)
            if (showHvSocGauge) {
                const hgRect = resolveWidgetRect(layoutState, 'hv_soc_gauge', HV_SOC_GAUGE_BASE, cx, cy, {
                    minX: 1788, maxX: 1804, minY: 446, maxY: 458,
                });
                const lHg = this._ensureOrLocal('hv_soc_gauge', Object.assign({ target: 'panel', visible: true, z: 15 }, hgRect));
                this._paintHvSocGauge(lHg.cv, t.soc);
                this._setVisible('hv_soc_gauge', true);
                this._upload('hv_soc_gauge');
            } else {
                this._setVisible('hv_soc_gauge', false);
            }

            // 1f. Zone 6: Right-Wing Charging / Media / Trip / TPMS Widget (LOCKED at calibrated chyiz v0.9.3 geometry)
            if (rightWidgetPage !== 'off') {
                const rwRect = {
                    x: clamp(RIGHT_WIDGET_BASE.x + cx, 1232, 1256),
                    y: clamp(RIGHT_WIDGET_BASE.y + cy, 86, 96),
                    w: RIGHT_WIDGET_BASE.w,
                    h: RIGHT_WIDGET_BASE.h,
                };
                const lRw = this._ensureOrLocal('right_widget', Object.assign({ target: 'panel', visible: true, z: 11 }, rwRect));
                if (rightWidgetPage === 'charging') {
                    const hvVKey = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? Math.round(t.hvVolts) : -1;
                    const battTKey = (typeof t.battTempC === 'number' && isFinite(t.battTempC)) ? Math.round(t.battTempC) : -99;
                    const rwKey = 'C|' + getLanguage() + '|' + [
                        chg ? chg.finishTimeText : '--:--',
                        chg ? chg.remainText : '',
                        chg && chg.plugLocked ? 1 : 0,
                        chg && chg.preconActive ? 1 : 0,
                        hvVKey,
                        battTKey,
                        units.tempUnit,
                    ].join('|');
                    if (rwKey !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        this._paintRightCharging(lRw.cv, chg, t, units);
                        this.lastRightWidgetKey = rwKey;
                    }
                } else if (rightWidgetPage === 'media') {
                    const remKey = media && typeof media.remainSec === 'number' ? Math.ceil(media.remainSec) : -1;
                    const totKey = media && typeof media.totalSec === 'number' ? Math.floor(media.totalSec) : -1;
                    const tElapsed = media ? Math.max(0, now - (media.titleSinceMs || media.trackSinceMs || 0)) : 0;
                    const titleInfo = (media && media.active && media.title)
                        ? computeTitleMarquee(lRw.cv, media.title, 392, [38, 35, 32], 32, tElapsed)
                        : null;
                    this.mediaMarqueeActive = Boolean(titleInfo && titleInfo.scrolling && media.playing !== false);
                    const offKey = titleInfo ? (titleInfo.scrolling ? Math.round(titleInfo.offsetPx / 2) : 0) : 0;
                    const rwKey = 'M|' + getLanguage() + '|' + rwRect.x + ',' + rwRect.y + '|' + (showMediaBackdrop ? 1 : 0) + '|' + (media
                        ? [media.active ? 1 : 0, media.playing ? 1 : 0, media.title, media.artist, media.coverRev,
                            media.cover && media.cover.id ? media.cover.id : '',
                            offKey, remKey, totKey].join('|')
                        : 'none');
                    if (rwKey !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        this._renderMediaCard(lRw.cv, media, titleInfo, rwRect.x, rwRect.y, showMediaBackdrop, rwKey.slice(0, rwKey.lastIndexOf('|' + offKey + '|' + remKey + '|')) + '|' + totKey);
                        this.lastRightWidgetKey = rwKey;
                    }
                    this._lastMediaCtx = { rwRect, showMediaBackdrop, page: rightWidgetPage, panelAllowed: true };
                } else if (rightWidgetPage === 'tpms') {
                    this.mediaMarqueeActive = false;
                    const tp = (rawAlert && rawAlert.previewTpms) || t.tpms || {};
                    const cKey = ['FL', 'FR', 'RL', 'RR'].map((c) => {
                        const it = tp[c];
                        if (!it) return '-';
                        const pb = typeof it.pressureBar === 'number' ? Math.round(it.pressureBar * 20) : -1;
                        const tc = typeof it.tempC === 'number' ? Math.round(it.tempC) : -99;
                        return pb + ':' + tc;
                    }).join(',');
                    const tempThresh = resolveTempThresholds(s);
                    const rwKey = 'P|' + getLanguage() + '|' + (profile ? profile.vehicleType : '') + '|' + [
                        units.pressUnit, units.tempUnit, cKey,
                        rawAlert ? [rawAlert.id, rawAlert.severity, rawAlert.title || rawAlert.label, rawAlert.heroVal || '', rawAlert.detail || ''].join(':') : 'ok',
                        Math.round(t.oilTempC || -99), Math.round(t.coolantTempC || -99),
                        Math.round(t.gearboxOilC || -99), Math.round(t.battTempC || -99),
                        typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : -1,
                        typeof t.hvSocPct === 'number' ? Math.round(t.hvSocPct) : -1,
                        typeof t.v12 === 'number' ? t.v12.toFixed(1) : '--',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.coolantWarnC, tempThresh.gearboxWarnC,
                    ].join('|');
                    if (rwKey !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        this._paintRightTpmsAlerts(lRw.cv, t, rawAlert, units, { profile, thresholds: tempThresh });
                        this.lastRightWidgetKey = rwKey;
                    }
                } else if (rightWidgetPage === 'gearmode') {
                    this.mediaMarqueeActive = false;
                    const gmLabel = t.driveModeLabel || (this._lastDriveMode ? this._lastDriveMode.toUpperCase() : '');
                    const gmGear = t.stage ? String(t.stage) : '';
                    // label colour: blue accent only for the blue-family modes (Eco/Electric); white otherwise (Sport/Comfort)
                    const gmBlueFamily = (this._lastDriveMode === 'eco' || this._lastDriveMode === 'electric');
                    const gmAccent = (gmBlueFamily && this.driveTheme) ? this.driveTheme.accent : OEM.value;
                    const gmGearSz = clamp(Math.round(((layoutState.widgets.speed && layoutState.widgets.speed.fontSize) || 84) * speedScale * (speedFontStyle === 'bmw' ? BMW_SPEED_SCALE : 1)), 48, 112);
                    const gmFontKey = speedFontKey(speedFontStyle);
                    // mirror the speed block: same rule length/height + gear baseline, anchored to the speed layer
                    const gmL = bmwSpeedLayout(gmGearSz, this._speedRuleAnim, this._speedDigitDy);
                    const spR = (this._lastSpeedCtx && this._lastSpeedCtx.spRect) || null;
                    const gmYOff = spR ? (spR.y - lRw.rect.y) : Math.round((lRw.rect.h - gmL.h) / 2);
                    const rwKey = 'G|' + [gmLabel, gmGear, gmAccent, gmGearSz, gmFontKey, gmYOff, this._lastDriveMode, Math.round(this._speedRuleAnim * 24), this._speedDigitDy].join('|');
                    if (rwKey !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        this._paintGearModeBlock(lRw.cv, gmLabel, gmGear, gmAccent, gmGearSz, gmFontKey, gmL, gmYOff);
                        this.lastRightWidgetKey = rwKey;
                    }
                } else if (rightWidgetPage === 'efficiency' && this._effStyle === 'curved') {
                    this.mediaMarqueeActive = false;
                    const cg = this._curvedEfficiencyModel(t, eff, profile, units, now);
                    if (cg.key !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        this._paintRightTripCurved(lRw.cv, cg.t, cg.hero, profile, units, cg.eff);
                        this.lastRightWidgetKey = cg.key;
                    }
                } else if (rightWidgetPage === 'efficiency') {
                    this.mediaMarqueeActive = false;
                    const fx = (v) => (typeof v === 'number' && isFinite(v)) ? v.toFixed(1) : '-';
                    const rwKey = 'E|' + getLanguage() + '|' + [
                        units.fuelEffUnit, units.distUnit, eff && eff.isDfco ? 1 : 0,
                        fx(eff && eff.fuelInstLPer100km), fx(eff && eff.lPerHour), fx(t.speedKmh >= 3 ? 1 : 0),
                        fx(eff && eff.refuelAvgFuelL100), fx(eff && eff.tripAvgFuelL100),
                    ].concat(this._efficiencyEvKey(t, units, eff, profile)).join('|');
                    if (rwKey !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        this._paintRightEfficiencyOem(lRw.cv, t, units, eff, profile);
                        this.lastRightWidgetKey = rwKey;
                    }
                } else {
                    this.mediaMarqueeActive = false;
                    const tripAvgL100 = (typeof t.bcFuelLPer100km === 'number' && isFinite(t.bcFuelLPer100km) && t.bcFuelLPer100km > 0)
                        ? t.bcFuelLPer100km
                        : (eff && typeof eff.tripAvgFuelL100 === 'number' && isFinite(eff.tripAvgFuelL100) && eff.tripAvgFuelL100 > 0
                            ? eff.tripAvgFuelL100 : -1);
                    const tcEta = this._tripCardEta;
                    const rwKey = 'T|' + getLanguage() + '|' + (this._oemStyle ? 'oem' : 'cp') + '|' + (profile ? profile.vehicleType : '') + '|' + [
                        tcEta ? [tcEta.text || '', Math.round((tcEta.remainSec || 0) / 60), Math.round((tcEta.remainMeters || 0) / 100)].join('/') : '-',
                        Math.round((t.bcAvgSpeedKmh || -1) * 10),
                        units.system, units.tempUnit, units.distUnit, units.fuelEffUnit,
                        Math.round(t.erangeKm || -1), Math.round(t.frangeKm || -1),
                        Math.round((t.tripDistKm || -1) * 10), t.tripMinutes || -1,
                        Math.round(t.gearboxOilC || -99), Math.round(t.battTempC || -99),
                        Math.round(tripAvgL100 * 10), typeof t.v12 === 'number' ? t.v12.toFixed(1) : '--',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        Math.round(t.hvVolts || -1),
                        hero.value, hero.unit,
                    ].join('|');
                    if (rwKey !== this.lastRightWidgetKey || !lRw.prevBuf) {
                        if (this._oemStyle) this._paintRightTripOem(lRw.cv, t, hero, profile, units, eff);
                        else this._paintRightTrip(lRw.cv, t, hero, profile, units, eff);
                        this.lastRightWidgetKey = rwKey;
                    }
                }
                // Sobald eine andere Seite (Trip/Reichweite, Effizienz, TPMS, Charging) in diese Ebene
                // gezeichnet hat, Media-Zustand invalidieren:
                //  - _lastMediaCtx, damit der Media-Fastpath nach einem Wechsel nicht mehr greift;
                //  - _mediaBase, sonst stellt der Band-Copy-Cache beim Zurück auf Media nur Titel- und
                //    Fortschritts-Streifen wieder her und laesst den Rest der fremden Seite (z. B.
                //    Effizienz) stehen -> Media erscheint nie allein, sondern ueber der anderen Karte.
                if (rightWidgetPage !== 'media') { this._lastMediaCtx = null; this._mediaBase = null; }
                this._setVisible('right_widget', true);
                this._upload('right_widget');
            } else {
                this.mediaMarqueeActive = false;
                this._setVisible('right_widget', false);
            }
        } else {
            this.mediaMarqueeActive = false;
            PANEL_ALL_LAYERS.forEach((n) => this._setVisible(n, false));
            this._setSpeedGpuVisible(false);
            if (this._lastSpeedCtx) this._lastSpeedCtx.show = false;
        }
        this.lastSummary.speedGpuText = Boolean(this._speedGpu && this._speedGpu.visible);

        // 2a. HUD FULL-WIDTH TOP-ROW ROAD + HIGHWAY EXIT BADGE BANNER (544x38 at x=132..676, y=100..138)
        const hudTopY = clamp(HUD_BASE.y + hy, 100, 102);
        if (showHudRoad) {
            const roadX = clamp(HUD_ROAD_BASE.x + hx, 120, 680 - HUD_ROAD_W);
            const lHudRoad = this._ensureOrLocal('hud_road', {
                target: 'hud', klass: 'overlay', x: roadX, y: hudTopY, w: HUD_ROAD_W, h: HUD_ROAD_H, visible: true, z: 14,
            });
            const rk = hudRoadKey(hn.show);
            if (rk !== this.lastHudRoadKey || !lHudRoad.prevBuf) {
                drawHudRoadBanner(lHudRoad.cv, hn.show);
                this.lastHudRoadKey = rk;
            }
            this._setVisible('hud_road', true);
            this._upload('hud_road');
        } else {
            this._setVisible('hud_road', false);
        }

        // 2b. HUD TELEMETRY LAYER (268x100 at y=100..200 <= 202 ACC; uniform non-jumping layout below hud_road & strictly left of hud_headway)
        const hudX = clamp(HUD_BASE.x + hx, 120, 140);
        if (showHudMain) {
            const lHud = this._ensureOrLocal('hud_main', {
                target: 'hud', klass: 'overlay', x: hudX, y: hudTopY, w: HUD_BASE.w, h: HUD_BASE.h, visible: true, z: 12,
            });
            this._paintHud(
                lHud.cv,
                [hudLine1, hudLine2, hudLine3],
                hero, heroCol, heroUnitCol, subText, subCol, subBolt,
                gearDisplay !== 'off' ? dGearText : '',
                t, profile, units, fg, brakeLit, brakeHold, activeAlert,
                showHudRoad, showHudHeadway, iceChargeKw
            );
            this._setVisible('hud_main', true);
            this._upload('hud_main');
        } else {
            if (this.layers.hud_main && this.layers.hud_main.cv) {
                this.layers.hud_main.cv.clear(COL.clear);
            }
            this._setVisible('hud_main', false);
        }

        // 2b2. HUD LEAD-CAR HEADWAY BADGE (120x41 at x=284..404 < 405 nav, y=139..180 > 138 road & < 202 ACC)
        if (showHudHeadway) {
            const hwX = clamp(HUD_HEADWAY_BASE.x + hx, 268, 404 - HUD_HEADWAY_BASE.w);
            const hwMinY = hudTopY + HUD_ROAD_H + 1;
            const hwY = clamp(HUD_HEADWAY_BASE.y + hy, hwMinY, 201 - HUD_HEADWAY_BASE.h);
            const lHudHw = this._ensureOrLocal('hud_headway', {
                target: 'hud', klass: 'overlay', x: hwX, y: hwY, w: HUD_HEADWAY_BASE.w, h: HUD_HEADWAY_BASE.h, visible: true, z: 13,
            });
            this._paintHudHeadway(lHudHw.cv, t.leadVehicle, units, hudHeadwayMode);
            this._setVisible('hud_headway', true);
            this._upload('hud_headway');
        } else {
            this._setVisible('hud_headway', false);
        }

        // 2c. HUD NAVIGATION LAYER (264x232 right-side slot x=412..676, y=140..372 below road banner; yields for mini-map)
        if (showOwnHudNav) {
            const navX = clamp(HUD_NAV_BASE.x + hx, 406, 680 - HUD_NAV_W);
            const baseNavY = showHudRoad ? HUD_NAV_BASE.y : 116;
            const navY = clamp(baseNavY + hy, showHudRoad ? (hudTopY + HUD_ROAD_H + 1) : 100, 380 - HUD_NAV_H);
            const lHudNav = this._ensureOrLocal('hud_nav', {
                target: 'hud', klass: 'overlay', x: navX, y: navY, w: HUD_NAV_W, h: HUD_NAV_H, visible: true, z: 13,
            });
            const nk = hudNavKey(hn.show) + '|hr=' + (showHudRoad ? 1 : 0);
            if (nk !== this.lastHudNavKey || !lHudNav.prevBuf) {
                drawHudNav(lHudNav.cv, hn.show, { hideRoad: showHudRoad });
                this.lastHudNavKey = nk;
            }
            this._setVisible('hud_nav', true);
            this._upload('hud_nav');
        } else {
            this._setVisible('hud_nav', false);
        }

        // 3. MAP SLOT SIDE-BOTTOM OVERLAYS (0x100, contend: false — optional Map-Slot-Only mode)
        if (showMapOverlay) {
            if (showBelowSpeed) {
                const msRect = {
                    x: clamp(MAP_SPEED_RECT.x + cx, 8, 32),
                    y: clamp(MAP_SPEED_RECT.y + cy, 313, 335),
                    w: MAP_SPEED_RECT.w,
                    h: MAP_SPEED_RECT.h,
                };
                const lMapSpd = this._ensureOrLocal('map_speed', {
                    target: 'map', klass: 'overlay', contend: false,
                    x: msRect.x, y: msRect.y, w: msRect.w, h: msRect.h,
                    visible: true, z: 20,
                });
                this._paintBelowSpeed(lMapSpd.cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, bsGearStr, gearDisplay === 'below_speed', 84, showBsLine1, showBsLine2);
                this._setVisible('map_speed', true);
                this._upload('map_speed');
            } else {
                this._setVisible('map_speed', false);
            }

            const mlRect = {
                x: clamp(MAP_LEFT_RECT.x + cx, 176, 204),
                y: clamp(MAP_LEFT_RECT.y + cy, 368, 392),
                w: MAP_LEFT_RECT.w,
                h: MAP_LEFT_RECT.h,
            };
            const lMapLeft = this._ensureOrLocal('map_left', {
                target: 'map', klass: 'overlay', contend: false,
                x: mlRect.x, y: mlRect.y, w: mlRect.w, h: mlRect.h,
                visible: cornerLeftMode !== 'off', z: 20,
            });
            if (cornerLeftMode !== 'off') {
                this._paintMapLeft(lMapLeft.cv, t, units, cornerLeftMode, Number(s.coldOilC) || 75);
                this._setVisible('map_left', true);
                this._upload('map_left');
            } else {
                this._setVisible('map_left', false);
            }

            const mrRect = {
                x: clamp(MAP_RIGHT_RECT.x + cx, 664, 696),
                y: clamp(MAP_RIGHT_RECT.y + cy, 362, 386),
                w: MAP_RIGHT_RECT.w,
                h: MAP_RIGHT_RECT.h,
            };
            const alertMap = activeAlert;
            const gearOnMapRight = gearDisplay === 'next_to_d' ? dGearText : '';
            const showMapRight = Boolean(showBrakeRail || cornerRightMode !== 'off' || gearOnMapRight || alertMap);
            const lMapRight = this._ensureOrLocal('map_right', {
                target: 'map', klass: 'overlay', contend: false,
                x: mrRect.x, y: mrRect.y, w: mrRect.w, h: mrRect.h,
                visible: showMapRight, z: 20,
            });
            if (showMapRight) {
                this._paintMapRight(
                    lMapRight.cv, gearOnMapRight, t, units, cornerRightMode,
                    showBrakeRail, brakeMode === 'bar_num' && (brakeLit === 0 || !brakeHold),
                    fg, brakeLit, Boolean(t.absActive), alertMap, iceChargeKw
                );
                this._setVisible('map_right', true);
                this._upload('map_right');
            } else {
                this._setVisible('map_right', false);
            }
        } else {
            MAP_LAYER_NAMES.forEach((n) => this._setVisible(n, false));
        }

        // 3b. PURE NATIVE MODE (0x100, 1088x480, contend: false) TURN CARD & ETA PILL
        if (showNativeMapTurnCard) {
            const tcNx = clamp(Number(s.turnCardNudgeX) || 0, -520, 520);
            const tcNy = clamp(Number(s.turnCardNudgeY) || 0, -18, 500);
            const tcW = Math.min(1080, Math.round(MAP_TURN_CARD_BASE.w * turnCardScale));
            const tcH = Math.min(220, Math.round(MAP_TURN_CARD_BASE.h * turnCardScale));
            const tcX = clamp(544 - Math.round(tcW / 2) + cx + tcNx, 4, 1084 - tcW);
            const tcY = clamp(MAP_TURN_CARD_BASE.y + cy + tcNy, 0, 480 - tcH);
            const lMtc = this._ensureOrLocal('map_turn_card', {
                target: 'map', klass: 'overlay', contend: false,
                x: tcX, y: tcY, w: tcW, h: tcH, visible: true, z: 22,
            });
            const mtk = [hudNavKey(turnCardGuide), turnCardPlate, turnCardAlign, turnCardTextOffsetX, tcW + 'x' + tcH, getLanguage()].join('|');
            if (mtk !== lMtc._renderedKey || (this.cr && !lMtc.prevBuf)) {
                this._paintClusterTurnCard(lMtc.cv, turnCardGuide, units, turnCardPlate, turnCardScale, turnCardAlign, turnCardTextOffsetX);
                lMtc._renderedKey = mtk;
            }
            this._setVisible('map_turn_card', true);
            this._upload('map_turn_card');
        } else {
            this._setVisible('map_turn_card', false);
        }

        if (showNativeMapEtaPill) {
            const epNx = clamp(Number(s.etaPillNudgeX) || 0, -520, 520);
            const epNy = clamp(Number(s.etaPillNudgeY) || 0, -560, 60);
            const epW = Math.min(1080, Math.round(MAP_ETA_PILL_BASE.w * etaPillScale));
            const epH = Math.min(120, Math.round(MAP_ETA_PILL_BASE.h * etaPillScale));
            const epX = clamp(544 - Math.round(epW / 2) + cx + epNx, 4, 1084 - epW);
            const epY = clamp(MAP_ETA_PILL_BASE.y - Math.round((epH - MAP_ETA_PILL_BASE.h) / 2) + cy + epNy, 0, 480 - epH);
            const lMep = this._ensureOrLocal('map_eta_pill', {
                target: 'map', klass: 'overlay', contend: false,
                x: epX, y: epY, w: epW, h: epH, visible: true, z: 21,
            });
            const remMinKey = typeof clusterEtaObj.remainSec === 'number' ? Math.round(clusterEtaObj.remainSec / 60) : -1;
            const remKmKey = typeof clusterEtaObj.remainMeters === 'number' ? Math.round(clusterEtaObj.remainMeters / 100) : -1;
            const mepk = [this._oemStyle ? 'oem' : 'cp', clusterEtaObj.text || '', remMinKey, remKmKey, units.distUnit, etaPillPlate, epW, epH, getLanguage()].join('|');
            if (mepk !== lMep._renderedKey || (this.cr && !lMep.prevBuf)) {
                this._paintClusterEtaPill(lMep.cv, clusterEtaObj, units, etaPillPlate, etaPillScale);
                lMep._renderedKey = mepk;
            }
            this._setVisible('map_eta_pill', true);
            this._upload('map_eta_pill');
        } else {
            this._setVisible('map_eta_pill', false);
        }
    }

    _ensureOrLocal(name, opts) {
        if (this.cr) return this._ensureLayer(name, opts);
        const existing = this.layers[name];
        if (!existing || existing.rect.w !== opts.w || existing.rect.h !== opts.h) {
            this.layers[name] = {
                ref: existing ? existing.ref : (Object.keys(this.layers).length + 1),
                target: opts.target,
                rect: { x: opts.x, y: opts.y, w: opts.w, h: opts.h },
                cv: new Canvas(opts.w, opts.h),
                prevBuf: null,
                visible: opts.visible !== false,
            };
        } else {
            existing.rect.x = opts.x;
            existing.rect.y = opts.y;
        }
        return this.layers[name];
    }

    _paintBelowSpeed(cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, gearStr, reserveGearSlot, heroRightX, showLine1, showLine2, plateStyle) {
        cv.clear(COL.clear);
        const style = resolvePlateStyle(plateStyle, 'none');
        if (style !== 'none') {
            paintNaturalGlassPlate(cv, 14, { style });
        }
        const drawL1 = showLine1 !== false;
        const drawL2 = showLine2 !== false;
        const baseRx = typeof heroRightX === 'number' ? heroRightX : 108;
        const heroValStr = String(hero.value || '');
        const heroValW = cv.textWidth(heroValStr, 44, { font: 'num' });
        const heroBoltH = 28;
        const heroBoltW = hero.bolt ? (boltWidth(heroBoltH) + 5) : 0;
        const rx = drawL1 ? Math.max(baseRx, 6 + heroBoltW + Math.ceil(heroValW)) : baseRx;
        if (drawL1) {
            if (hero.bolt) {
                const bx = Math.max(4, Math.round(rx - heroValW - heroBoltW));
                drawLightningBolt(cv, bx, 13, heroCol, heroBoltH);
            }
            drawTextOutline(cv, heroValStr, rx, 43, 44, heroCol, { font: 'num', align: 'right' });
            const unitSize = String(hero.unit || '').length > 6 ? 17 : 21;
            drawTextOutline(cv, hero.unit, rx + 7, 39, unitSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
        }

        const line2Y = drawL1 ? 75 : 44;
        if (drawL2) {
            const subBoltH = 17;
            const subBoltPad = subBolt ? (boltWidth(subBoltH) + 4) : 0;
            if (reserveGearSlot) {
                const sFit = fitTextLine(cv, subText, Math.max(40, rx + 16 - subBoltPad), [21, 19, 17, 15], 'bold');
                const sw = drawTextOutline(cv, sFit.text, rx + 22, line2Y, sFit.size, subCol, { font: 'bold', align: 'right' });
                if (subBolt) {
                    const bx = Math.max(2, Math.round(rx + 22 - sw - subBoltPad));
                    drawLightningBolt(cv, bx, line2Y - subBoltH + 1, subCol, subBoltH);
                }
                if (gearStr) {
                    drawTextOutline(cv, gearStr, rx + 32, line2Y, 22, COL.white, { font: 'bold', align: 'left' });
                }
            } else {
                const sFit = fitTextLine(cv, subText, Math.max(40, cv.w - 12 - subBoltPad), [22, 20, 18, 16], 'bold');
                if (subBolt) {
                    const tw = cv.textWidth(sFit.text, sFit.size, { font: 'bold' });
                    const totalW = subBoltPad + tw;
                    const x0 = Math.max(4, Math.round((cv.w - totalW) / 2));
                    drawLightningBolt(cv, x0, line2Y - subBoltH + 1, subCol, subBoltH);
                    drawTextOutline(cv, sFit.text, x0 + subBoltPad, line2Y, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, Math.round(cv.w / 2), line2Y, sFit.size, subCol, { font: 'bold', align: 'center' });
                }
            }
        } else if (gearStr) {
            drawTextOutline(cv, gearStr, Math.round(cv.w / 2), line2Y, 24, COL.white, { font: 'bold', align: 'center' });
        }
    }

    // Native-style drive-mode + gear block ("ECO PRO / INDIVIDUAL   D") with the same sliding rule as
    // the speed. The gear stage is drawn as large as the speed digits (gearSz) with a soft shadow; the
    // mode label splits "... INDIVIDUAL" onto a second line; both shift minimally with the rule.
    // Positions are fractions of the layer (tune via GEAR_MODE_BASE / the H-fractions).
    // Drive-mode + gear block as a MIRROR of the speed block: the rule has the same length/height and
    // the gear baseline matches the speed digit baseline (L from bmwSpeedLayout, yOff converts the
    // speed-layer Y into this pocket-layer's coordinates). The notch mirrors to the left (~0.25). The
    // label ("ECO PRO" / "INDIVIDUAL") is a tight 2-line, heavier cut; the gear carries an extra shadow.
    _paintGearModeBlock(cv, modeLabel, gearStr, accent, gearSz, gearFontKey, L, yOff) {
        cv.clear(COL.clear);
        const gSz = clamp(Math.round(gearSz || 84), 48, 112);
        const x0 = -2;                                  // whole gear block shifted 10px left (user request)
        const ruleW = (L.ruleX1 - L.ruleX0);            // same length as the speed rule
        const ruleY = yOff + L.ruleY;                   // same height as the speed rule (slides with it)
        const blkDy = (L.ruleY < L.digitY) ? -3 : 0;    // Eco (rule above): nudge label+gear 3px up toward the line
        const gearBaseY = yOff + L.digitY + blkDy;      // gear baseline = speed digit baseline (Eco: -3)
        const gearRightX = x0 + ruleW - 3;              // gear 3px closer to the label; rule's right end trims to match
        // large gear stage, white: a DEEP downward drop shadow (depth, no sideways spread) + a clean,
        // narrow glyph (same weight as the speed digit -> not widened by a bold halo).
        if (gearStr) {
            const go = { literal: true, align: 'right', font: 'gearnum' };   // narrow gear glyph (slimmer P bowl)
            cv.text(gearStr, gearRightX + 2, gearBaseY + 7, gSz, [0, 0, 0, 180], go);
            cv.text(gearStr, gearRightX + 2, gearBaseY + 5, gSz, [0, 0, 0, 165], go);
            cv.text(gearStr, gearRightX + 1, gearBaseY + 3, gSz, [0, 1, 4, 150], go);
            cv.text(gearStr, gearRightX, gearBaseY, gSz, OEM.value, go);
        }
        // mode label: tight lines; sits at the SAME height as the km/h unit (yOff + L.unitY). Colour is
        // passed in (blue for Eco/Electric, white else).
        const lblSz = 27;
        const col = accent || OEM.value;
        let l1 = (modeLabel || '').trim(), l2 = '';
        // split a trailing qualifier (INDIVIDUAL / PLUS / BOOST) onto a second line, like the stock cluster
        const _qm = l1.match(/ (INDIVIDUAL|PLUS|BOOST)$/);
        if (_qm) { l2 = _qm[1]; l1 = l1.slice(0, -_qm[0].length); }
        const pitch = lblSz;                               // tight line pitch
        // Label hugs the rule on the gear side: just under it in Eco (rule above), and stacked up from
        // it in the other modes (rule below) so a 2-line label never collides with the line.
        const gearCenterY = gearBaseY - Math.round(gSz * 0.34);
        const labelBelow = ruleY < gearCenterY;
        // Eco (rule above): drop the label so its cap-top lines up with the gear's cap-top (both ~0.726 em).
        // Other modes (rule below): stack it up from the rule so a 2-line label never hits the line.
        const line1 = labelBelow ? (gearBaseY - Math.round(0.726 * (gSz - lblSz))) : ((ruleY - 8) - (l2 ? pitch : 0));
        const lblOpts = { literal: true, align: 'left', font: 'heavy' };   // drive-mode labels bolder than regular
        if (l1) drawTextClean(cv, l1, x0, line1, lblSz, col, lblOpts);
        if (l2) drawTextClean(cv, l2, x0, line1 + pitch, lblSz, col, lblOpts);
        // rule: right end trimmed to the gear (3px shorter than the speed rule), white in Sport / grey else
        paintBmwSpeedRule(cv, ruleY, x0, gearRightX, ruleColorFor(this._lastDriveMode), 0.25);
    }

    _paintGearNextToD(cv, digitStr) {
        cv.clear(COL.clear);
        if (!digitStr) return;
        drawTextOutline(cv, digitStr, 0, 46, 38, COL.white, { font: 'bold', align: 'left' });
        // Trim left glyph side-bearing so the first visible ink pixel sits flush at x=0
        // (panel x=1461, literally 1px outside KOMBI4 GEAR_WIN 1380..1460) for tightest safe spacing to 'D'.
        const d = cv.d;
        const w = cv.w;
        const h = cv.h;
        let minX = w;
        for (let y = 0; y < h; y++) {
            const row = y * w * 4;
            for (let x = 0; x < minX; x++) {
                if (d[row + x * 4 + 3] > 0) {
                    minX = x;
                    break;
                }
            }
        }
        if (minX > 0 && minX < w) {
            for (let y = 0; y < h; y++) {
                const row = y * w * 4;
                for (let x = 0; x < w; x++) {
                    const dst = row + x * 4;
                    if (x + minX < w) {
                        const src = row + (x + minX) * 4;
                        d[dst] = d[src];
                        d[dst + 1] = d[src + 1];
                        d[dst + 2] = d[src + 2];
                        d[dst + 3] = d[src + 3];
                    } else {
                        d[dst] = 0;
                        d[dst + 1] = 0;
                        d[dst + 2] = 0;
                        d[dst + 3] = 0;
                    }
                }
            }
        }
    }

    /**
     * Option A: Unboxed OEM two-row stacked interior cabin temperature (`51x50` at 1488..1539),
     * matching `12V` and `SOC` micro-header hierarchy, with HVAC thermal color coding:
     *   - `'cooling'` (AC cooling) -> Blue (`#5bc8ff`)
     *   - `'heating'` (Heating/Defrost) -> Orange (`#ff9f43`)
     *   - `'fan'` / `'off'` / `null` -> White (`#f2f5fa`)
     */
    _paintCabinTemp(cv, cabinTempC, units, hvacMode) {
        cv.clear(COL.clear);
        const tf = formatTemp(cabinTempC, units);
        const numPart = String(tf.value);
        const unitPart = tf.unit;
        const pal = cabinHvacPalette(hvacMode);
        const cx = Math.round(cv.w / 2);

        drawTextOutline(cv, tr('CABIN'), cx, 17, 11, '#9ab0c9', { font: 'bold', align: 'center' });

        let numSz = 20;
        let unitSz = 14;
        let nw = cv.textWidth(numPart, numSz, { font: 'bold' });
        let uw = cv.textWidth(unitPart, unitSz, { font: 'bold' });
        if (nw + uw + 1 > cv.w - 3) {
            numSz = 18;
            unitSz = 13;
            nw = cv.textWidth(numPart, numSz, { font: 'bold' });
            uw = cv.textWidth(unitPart, unitSz, { font: 'bold' });
        }
        const total = nw + uw + 1;
        const x0 = Math.max(1, Math.round(cx - total / 2));
        drawTextOutline(cv, numPart, x0, 42, numSz, pal.val, { font: 'bold', align: 'left' });
        drawTextOutline(cv, unitPart, x0 + nw + 1, 42, unitSz, pal.unit, { font: 'bold', align: 'left' });
    }

    /**
     * PHEV-only HV Battery State of Charge (%) centered in the upper dark pocket of the bottom-right HV battery gauge,
     * with the 'SOC' micro-label tucked tightly above the digits and ample clearance above the '50' mark.
     */
    _paintHvSocGauge(cv, soc) {
        cv.clear(COL.clear);
        const pct = clamp(Math.round(soc), 0, 100);
        const col = pct <= 10 ? COL.red : (pct <= 20 ? COL.amber : COL.white);
        drawTextOutline(cv, 'SOC', 46, 20, 13, COL.tagBlue, { font: 'bold', align: 'center' });
        drawTextOutline(cv, pct + '%', 46, 47, 29, col, { font: 'num', align: 'center' });
    }

    _paintBrakeRail(cv, fg, litCount, absActive, showNum, brakeBar, iceChargeKw, iceChargeLit) {
        cv.clear(COL.clear);
        const SEG_N = 20;
        const barX0 = 2;
        const barX1 = 294;
        const segW = (barX1 - barX0) / SEG_N;
        const chgLit = (litCount === 0 && typeof iceChargeLit === 'number' && iceChargeLit > 0) ? iceChargeLit : 0;

        for (let i = 0; i < SEG_N; i++) {
            const sx1 = Math.round(barX1 - i * segW) - 1;
            const sx0 = Math.round(barX1 - (i + 1) * segW) + 2;
            let col = COL.railDim;
            if (litCount > 0 && i < litCount) {
                col = i >= 13 ? COL.red : (i >= 6 ? COL.orange : COL.amber);
            } else if (chgLit > 0 && (SEG_N - 1 - i) < chgLit) {
                col = COL.cyan;
            }
            cv.fillRect(sx0, 21, Math.max(2, sx1 - sx0), 7, col);
        }

        if (litCount > 0 && showNum) {
            const hasBar = typeof brakeBar === 'number' && isFinite(brakeBar) && brakeBar >= 1.5;
            const valStr = hasBar ? (Math.round(brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
            const lbl = (absActive ? 'ABS ' : '') + valStr;
            const col = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
            drawTextOutline(cv, lbl, 3, 15, 15, col, { font: 'bold', align: 'left' });
        } else if (chgLit > 0 && showNum && typeof iceChargeKw === 'number' && isFinite(iceChargeKw)) {
            drawLightningBolt(cv, 3, 2, COL.cyan);
            drawTextOutline(cv, 'CHG +' + iceChargeKw.toFixed(1) + ' kW', 14, 15, 15, COL.cyan, { font: 'bold', align: 'left' });
        }
    }

    _paintCornerLeft(cv, t, units, mode, coldOilC, isBev) {
        cv.clear(COL.clear);
        const maxW = Math.max(40, cv.w - 6);
        if (isBev && typeof t.oilTempC !== 'number' && typeof t.coolantTempC !== 'number') {
            const bt = formatTemp(t.battTempC, units);
            const btFit = fitTextLine(cv, tr('BAT') + ' ' + bt.text, maxW, [22, 20, 18, 16], 'bold');
            drawTextOutline(cv, btFit.text, 3, 24, btFit.size, COL.cyan, { font: 'bold', align: 'left' });

            const socStr = (typeof t.hvSocPct === 'number' && isFinite(t.hvSocPct))
                ? (Math.round(t.hvSocPct) + '%') : '--%';
            const socFit = fitTextLine(cv, tr('SOC') + ' ' + socStr, maxW, [22, 20, 18, 16], 'bold');
            drawTextOutline(cv, socFit.text, 3, 53, socFit.size, COL.softBlue, { font: 'bold', align: 'left' });
            return;
        }
        const oil = formatTemp(t.oilTempC, units);
        const isColdOil = typeof t.oilTempC === 'number' && t.oilTempC < coldOilC;
        const isHotOil = typeof t.oilTempC === 'number' && t.oilTempC >= 118;
        const colOil = isColdOil ? COL.icyBlue : (isHotOil ? COL.amber : COL.white);
        const oilFit = fitTextLine(cv, tr('OIL') + ' ' + oil.text, maxW, [22, 20, 18, 16], 'bold');
        drawTextOutline(cv, oilFit.text, 3, 24, oilFit.size, colOil, { font: 'bold', align: 'left' });

        if (mode === 'oil_gbx') {
            const gbx = formatTemp(t.gearboxOilC, units);
            const colGbx = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= 105) ? COL.amber : COL.softBlue;
            const gbxFit = fitTextLine(cv, tr('GBX') + ' ' + gbx.text, maxW, [21, 19, 17, 15], 'bold');
            drawTextOutline(cv, gbxFit.text, 3, 53, gbxFit.size, colGbx, { font: 'bold', align: 'left' });
        } else {
            const cool = formatTemp(t.coolantTempC, units);
            const colCool = (typeof t.coolantTempC === 'number' && t.coolantTempC >= 108) ? COL.red : COL.softBlue;
            const coolFit = fitTextLine(cv, tr('CL') + ' ' + cool.text, maxW, [22, 20, 18, 16], 'bold');
            drawTextOutline(cv, coolFit.text, 3, 53, coolFit.size, colCool, { font: 'bold', align: 'left' });
        }
    }

    _paintCornerRight(cv, t, units, mode) {
        cv.clear(COL.clear);
        const m = formatCornerRightMetric(t, units, mode);
        drawTextOutline(cv, m.tag, cv.w - 4, 21, 16, COL.tagGray, { font: 'bold', align: 'right' });
        drawTextOutline(cv, m.valText, cv.w - 4, 55, 28, m.col, { font: 'num', align: 'right' });
    }

    /**
     * Re-implemented OEM-scale Right-Wing Media Playback Widget (536x520 at 1244,88):
     *   - Gauge-edge translucent album-art backdrop filling the right-wing face cleanly (y=91..599, out to x=1772)
     *   - Enlarged 176x176 album artwork centered vertically at world (1376, 186) -> (1552, 362) for balanced margins
     *   - Track title (38 -> 35 -> 32px bold) + artist (31 -> 28 -> 25px) below artwork
     *   - Compact right-aligned remaining/PAUSED time (22px) above a '/' forward-slash cyan progress bar (356x12)
     */
    _drawMarqueeTitle(cv, tInfo, centerX, baselineY, maxW) {
        if (!tInfo || !tInfo.text) return;
        if (!tInfo.scrolling) {
            drawTextBoldShadow(cv, tInfo.text, centerX, baselineY, tInfo.size, COL.white, { font: 'bold', align: 'center' });
            return;
        }
        const stripW = maxW + 8;
        const stripH = 56;
        if (!this._marqueeCv || this._marqueeCv.w !== stripW || this._marqueeCv.h !== stripH) {
            this._marqueeCv = new Canvas(stripW, stripH);
        }
        const strip = this._marqueeCv;
        const stripBaseY = 42;
        // the whole title is rasterised once into a wide strip; each scroll step copies a window
        const offPx = Math.max(0, Math.round(tInfo.offsetPx));
        const wideKey = tInfo.text + '|' + tInfo.size;
        let wide = this._marqueeWide;
        if (!wide || wide.key !== wideKey) {
            const ww = Math.ceil(strip.textWidth(tInfo.text, tInfo.size, { font: 'bold' })) + stripW + 16;
            const wcv = new Canvas(ww, stripH);
            wcv.clear(COL.clear);
            drawTextBoldShadow(wcv, tInfo.text, 4, stripBaseY, tInfo.size, COL.white, { font: 'bold', align: 'left' });
            wide = this._marqueeWide = { key: wideKey, cv: wcv };
        }
        strip.clear(COL.clear);
        {
            const wcv = wide.cv;
            const n = Math.max(0, Math.min(stripW, wcv.w - offPx));
            const wb = Buffer.from(wcv.d.buffer, wcv.d.byteOffset, wcv.d.length);
            const sb = Buffer.from(strip.d.buffer, strip.d.byteOffset, strip.d.length);
            for (let y = 0; y < stripH && n > 0; y++) {
                const src = (y * wcv.w + offPx) * 4;
                wb.copy(sb, y * stripW * 4, src, src + n * 4);
            }
        }

        // Soft 14px horizontal alpha fade on clipped edges
        const fadeW = 14;
        const fadeLeft = tInfo.offsetPx > 2;
        const fadeRight = tInfo.offsetPx < (tInfo.overflow - 2);
        const sd = strip.d;
        if (fadeLeft || fadeRight) {
            for (let y = 0; y < stripH; y++) {
                const rowOff = y * stripW * 4;
                if (fadeLeft) {
                    for (let x = 0; x < fadeW; x++) {
                        const aIdx = rowOff + x * 4 + 3;
                        if (sd[aIdx] > 0) sd[aIdx] = Math.round(sd[aIdx] * (x / fadeW));
                    }
                }
                if (fadeRight) {
                    for (let x = stripW - fadeW; x < stripW; x++) {
                        const aIdx = rowOff + x * 4 + 3;
                        if (sd[aIdx] > 0) sd[aIdx] = Math.round(sd[aIdx] * ((stripW - 1 - x) / fadeW));
                    }
                }
            }
        }

        const dstX0 = centerX - Math.round(stripW / 2);
        const dstY0 = baselineY - stripBaseY;
        const dd = cv.d;
        for (let y = 0; y < stripH; y++) {
            const dy = dstY0 + y;
            if (dy < 0 || dy >= cv.h) continue;
            const sRow = y * stripW * 4;
            const dRow = dy * cv.w * 4;
            for (let x = 0; x < stripW; x++) {
                const dx = dstX0 + x;
                if (dx < 0 || dx >= cv.w) continue;
                const si = sRow + x * 4;
                const sa = sd[si + 3];
                if (sa === 0) continue;
                const di = dRow + dx * 4;
                if (sa === 255 || dd[di + 3] === 0) {
                    dd[di] = sd[si];
                    dd[di + 1] = sd[si + 1];
                    dd[di + 2] = sd[si + 2];
                    dd[di + 3] = sa;
                } else {
                    const a = sa / 255;
                    const da = dd[di + 3] / 255;
                    const outA = a + da * (1 - a);
                    if (outA > 0) {
                        dd[di] = Math.round((sd[si] * a + dd[di] * da * (1 - a)) / outA);
                        dd[di + 1] = Math.round((sd[si + 1] * a + dd[di + 1] * da * (1 - a)) / outA);
                        dd[di + 2] = Math.round((sd[si + 2] * a + dd[di + 2] * da * (1 - a)) / outA);
                        dd[di + 3] = Math.round(outA * 255);
                    }
                }
            }
        }
    }

    /**
     * Media card with a cheap marquee: while the title scrolls, the card is painted once
     * without the title and cached; each scroll step then only restores the title band
     * (rows 296..352) from that cache and redraws the title, instead of repainting
     * backdrop, cover art and progress bar 15x per second.
     */
    _renderMediaCard(cv, media, titleInfo, ox, oy, showBackdrop, baseKey) {
        const hasMedia = Boolean(media && media.active && media.title);
        if (!hasMedia) {
            this._mediaBase = null;
            this._paintRightMedia(cv, media, titleInfo, ox, oy, showBackdrop, false);
            return;
        }
        const tInfo = titleInfo || computeTitleMarquee(cv, media.title, 392, [38, 35, 32], 32, 0);
        const B = this._mediaBase;
        const rowB = cv.w * 4;
        if (B && B.key === baseKey && B.buf.length === cv.d.length) {
            const cb = Buffer.from(cv.d.buffer, cv.d.byteOffset, cv.d.length);
            B.buf.copy(cb, MEDIA_TITLE_BAND_Y0 * rowB, MEDIA_TITLE_BAND_Y0 * rowB, MEDIA_TITLE_BAND_Y1 * rowB);
            B.buf.copy(cb, MEDIA_PROG_BAND_Y0 * rowB, MEDIA_PROG_BAND_Y0 * rowB, Math.min(cv.h, MEDIA_PROG_BAND_Y1) * rowB);
        } else {
            this._paintRightMedia(cv, media, tInfo, ox, oy, showBackdrop, true);
            this._mediaBase = { key: baseKey, buf: Buffer.from(cv.d) };
        }
        if (tInfo && tInfo.text) this._drawMarqueeTitle(cv, tInfo, MEDIA_FG_CX, MEDIA_TITLE_BASELINE, 392);
        this._paintMediaProgress(cv, media);
    }

    /** Remaining time + progress bar of the media card (rows MEDIA_PROG_BAND_*). */
    _paintMediaProgress(cv, media) {
        const drawMediaTxt = drawTextBoldShadow;
        const fgCx = MEDIA_FG_CX;
        const barW = 356;
        const barX0 = fgCx - Math.round(barW / 2); // 42 -> world x = 1286..1642
        const barX1 = barX0 + barW;
        const barY = 440; // world y = 528..540 (balanced top/bottom clearance above stock '20 mi' at y=556 & 'Power %' at y=586)
        const barH = 12;

        if (typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number') {
            const frac = clamp(media.frac || 0, 0, 1);
            const fillW = Math.max(barH + 2, Math.round(barW * frac));
            const rem = typeof media.remainSec === 'number' ? Math.max(0, media.remainSec) : Math.max(0, media.totalSec - media.elapsedSec);
            const remLabel = media.playing === false ? (tr('PAUSED') + '  -' + formatDuration(rem)) : ('-' + formatDuration(rem));
            drawMediaTxt(cv, remLabel, barX1, 426, 22, media.playing === false ? COL.amber : '#e4eaf2', { font: 'label', align: 'right' });

            fillSlantBar(cv, barX0, barY, barW, barH, barW, COL.progTrack);
            fillSlantBar(cv, barX0, barY, barW, barH, fillW, media.playing === false ? [255, 179, 71, 255] : [69, 214, 255, 255]);
        } else {
            const liveTag = media.playing === false ? tr('PAUSED') : (media.source || tr('LIVE AUDIO'));
            drawMediaTxt(cv, liveTag, barX1, 428, 20, media.playing === false ? COL.amber : COL.mediaTime, { font: 'label', align: 'right' });
        }
    }

    _paintRightMedia(cv, media, titleInfoPre, ox, oy, showBackdropOpt, skipTitle) {
        cv.clear(COL.clear);
        const showBackdrop = showBackdropOpt !== false;
        const drawMediaTxt = drawTextBoldShadow;
        const coverSide = COVER_SIDE; // 176
        const coverX = 132; // world x = 1244 + 132 = 1376
        const coverY = 98;  // world y = 88 + 98 = 186 -> 362 (balanced top/bottom margins inside wing)
        const fgCx = coverX + Math.round(coverSide / 2); // 220 (world x = 1464)

        const hasMedia = Boolean(media && media.active && media.title);
        const cover = hasMedia ? media.cover : null;

        if (cover && cover.d && cover.w === coverSide && cover.h === coverSide) {
            if (showBackdrop) {
                const coverId = (cover.id !== undefined && cover.id !== null) ? String(cover.id) : '';
                const coverRevKey = (media.coverRev !== undefined && media.coverRev !== null) ? String(media.coverRev) : '';
                const coverSig = coverId + '|' + coverRevKey + '|' + coverSide + '|' +
                    cv.w + 'x' + cv.h + '|' + (typeof ox === 'number' ? ox : 1244) + ',' +
                    (typeof oy === 'number' ? oy : 88) + ',' + fgCx;
                let bgBuf = null;
                if (this._backdropCache && this._backdropCache.sig === coverSig &&
                    this._backdropCache.coverRef === cover.d &&
                    this._backdropCache.buf && this._backdropCache.buf.length === cv.d.length) {
                    bgBuf = this._backdropCache.buf;
                } else {
                    bgBuf = buildStockBackdrop(cover, cv.w, cv.h, {
                        ox: typeof ox === 'number' ? ox : 1244,
                        oy: typeof oy === 'number' ? oy : 88,
                        vx: fgCx,
                        vy: 274,
                    });
                    if (bgBuf && bgBuf.length === cv.d.length) {
                        this._backdropCache = { sig: coverSig, coverRef: cover.d, buf: bgBuf };
                    }
                }
                if (bgBuf && bgBuf.length === cv.d.length) {
                    bgBuf.copy(cv.d);
                }
            }
            blitCoverArt(cv, coverX, coverY, cover, 4);
        } else {
            if (showBackdrop) {
                paintRadialGlow(cv, fgCx, coverY + Math.round(coverSide / 2), 138, [56, 178, 246], hasMedia ? 38 : 24);
            }
            cv.roundRect(coverX, coverY, coverSide, coverSide, 4, COL.tileBg);
            cv.strokeRoundRect(coverX, coverY, coverSide, coverSide, 4, 2, COL.tileRim);
            cv.roundRect(fgCx - 29, coverY + 98, 26, 22, 11, COL.icyBlue);
            cv.roundRect(fgCx + 7, coverY + 90, 26, 22, 11, COL.icyBlue);
            cv.fillRect(fgCx - 8, coverY + 52, 5, 56, COL.icyBlue);
            cv.fillRect(fgCx + 28, coverY + 46, 5, 54, COL.icyBlue);
            cv.fillRect(fgCx - 8, coverY + 46, 41, 8, COL.icyBlue);
        }

        if (!hasMedia) {
            drawMediaTxt(cv, tr('No Media Playing'), fgCx, 338, 30, COL.mediaSub, { font: 'bold', align: 'center' });
            drawMediaTxt(cv, tr('Press BC for Trip Info'), fgCx, 376, 21, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        const tInfo = skipTitle ? null : (titleInfoPre || computeTitleMarquee(cv, media.title, 392, [38, 35, 32], 32, 0));
        if (tInfo && tInfo.text) {
            this._drawMarqueeTitle(cv, tInfo, fgCx, 338, 392);
        }

        const subRaw = media.artist || media.source || '';
        if (subRaw) {
            const aFit = fitTextLine(cv, subRaw, 388, [31, 28, 25], 'label');
            drawMediaTxt(cv, aFit.text, fgCx, 382, aFit.size, '#dde3ec', { font: 'label', align: 'center' });
        }

        if (!skipTitle) this._paintMediaProgress(cv, media);
    }

    renderMediaFast(mediaSnap, settingsObj, nowMs) {
        const ctx = this._lastMediaCtx;
        if (!ctx || !ctx.panelAllowed || ctx.page !== 'media' || !this.lastSummary || !this.lastSummary.panelAllowed) return false;
        if (this.lastSummary.rightWidgetPage !== 'media') return false;
        const s = settingsObj || {};
        if (s.enabled === false) return false;
        const lRw = this.layers.right_widget;
        if (!lRw || !lRw.visible) return false;
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const media = mediaSnap || null;
        // Beim BC-Umschalten hinkt lastSummary.rightWidgetPage dem Klick bis zum naechsten Full-Render
        // hinterher; der Snapshot traegt den neuen bcStep aber sofort. Die aktuelle Seite daraus neu
        // aufloesen und den Media-Fastpath stoppen, sobald sie nicht mehr 'media' ist - sonst bleibt
        // Media kurz ueber der Trip/Reichweite-Karte stehen (Overlap beim Umschalten).
        const isChargingNow = Boolean(this.lastSummary && this.lastSummary.isCharging);
        if (resolveRightWidgetPage(s, media, isChargingNow, this._bcBase) !== 'media') return false;
        const showMediaBackdrop = s.mediaBackdrop !== false;
        const remKey = media && typeof media.remainSec === 'number' ? Math.ceil(media.remainSec) : -1;
        const totKey = media && typeof media.totalSec === 'number' ? Math.floor(media.totalSec) : -1;
        const tElapsed = media ? Math.max(0, now - (media.titleSinceMs || media.trackSinceMs || 0)) : 0;
        const titleInfo = (media && media.active && media.title)
            ? computeTitleMarquee(lRw.cv, media.title, 392, [38, 35, 32], 32, tElapsed)
            : null;
        this.mediaMarqueeActive = Boolean(titleInfo && titleInfo.scrolling && media.playing !== false);
        const offKey = titleInfo ? (titleInfo.scrolling ? Math.round(titleInfo.offsetPx / 2) : 0) : 0;
        const rwKey = 'M|' + getLanguage() + '|' + ctx.rwRect.x + ',' + ctx.rwRect.y + '|' + (showMediaBackdrop ? 1 : 0) + '|' + (media
            ? [media.active ? 1 : 0, media.playing ? 1 : 0, media.title, media.artist, media.coverRev,
                media.cover && media.cover.id ? media.cover.id : '',
                offKey, remKey, totKey].join('|')
            : 'none');
        if (rwKey === this.lastRightWidgetKey && (!this.cr || lRw.prevBuf)) return false;
        this._renderMediaCard(lRw.cv, media, titleInfo, ctx.rwRect.x, ctx.rwRect.y, showMediaBackdrop, rwKey.slice(0, rwKey.lastIndexOf('|' + offKey + '|' + remKey + '|')) + '|' + totKey);
        this.lastRightWidgetKey = rwKey;
        this._upload('right_widget');
        return true;
    }

    /**
     * LiveCockpit "BMW original" trip card, modelled on the stock KOMBI4 on-board computer card:
     * white BMW type, no colour tags, no caps; a headline value over a thin rule, then icon rows.
     */
    // Themed copy of the OEM card palette for the current drive mode: the accent / accentRgba
    // follow the Erlebniswahlschalter (eco blue, sport red, comfort amber, electric cyan) while
    // value text stays pure white, matching the native KOMBI4 BC cards.
    _themedOem() {
        const th = this.driveTheme || DEFAULT_DRIVE_THEME;
        return { value: th.value || '#ffffff', label: OEM.label, rule: OEM.rule, accent: th.accent, accentRgba: th.accentRgba, icon: OEM.icon };
    }

    _paintRightTripOem(cv, t, hero, profile, units, eff) {
        cv.clear(COL.clear);
        // sizes measured from the stock card in the car (cap height ~27 px on the 1920x720 cluster)
        const TXT = 34;
        const UNIT = 30;
        const x0 = 62;
        const xv = 116;
        const isMi = units.distUnit === 'mi';
        const dScale = isMi ? 0.621371 : 1;
        const dUnit = isMi ? 'mi' : 'km';
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const fin = (v) => typeof v === 'number' && isFinite(v);
        const put = (str, x, y, size, col, font) => drawTextClean(cv, str, x, y, size, col, { font: font || 'label', align: 'left' });
        // stock BC cards: numbers in a heavier cut, labels and units regular
        const putVal = (str, x, y, size, col) => put(str, x, y, size, col, 'value');

        // 1:1 stock "Total" BC card: "Total <odometer> km" headline (constant), a thin rule, then the
        // trip values "Werte ab <reference>" (distance + average speed) for the memory picked in the MGU.
        // Colours: numbers + the selected reference are white; labels & units ("Total", "Werte ab",
        // "km", "km/h") are a native mid-grey.
        const GREY = '#939399';   // KI_COMMON_GREY
        let y = OEM_CARD_TOP;
        const odoVal = fin(t.odoKm) ? String(Math.round(t.odoKm * dScale)) : '--';
        let x = x0;
        x += put(tr('Total') + ' ', x, y, TXT, GREY);
        x += putVal(odoVal, x, y, TXT, OEM.value);
        put(' ' + dUnit, x, y, UNIT, GREY);
        paintBmwCardRule(cv, x0 - 8, y + 16, 316, OEM.rule);

        // "Werte ab <reference>" (label grey, reference white). Reference is the user's setting
        // (widgetTripRef) because the HU exposes the selected memory's DATA but not its name.
        const ref = this._tripRef || 'start';
        put(tr('Values from'), x0, y + 58, UNIT - 2, GREY);
        put(bcTripRefLabel(ref), x0, y + 90, TXT - 2, OEM.value);

        const row = (yy, icon, val, unit) => {
            icon(cv, x0 + 12, yy - 24);
            const w = putVal(val, xv, yy, TXT, OEM.value);
            if (unit) put(' ' + unit, xv + w, yy, UNIT, GREY);
        };

        // distance since the reference; "Werk" shows the real odometer, not the BC counter
        let tripStr = '--';
        if (ref === 'factory' && fin(t.odoKm)) tripStr = String(Math.round(t.odoKm * dScale));
        else if (fin(t.tripDistKm)) tripStr = (t.tripDistKm * dScale).toFixed(1);
        row(y + 146, oemIconDistance, tripStr, dUnit);

        // average speed since the reference
        if (fin(t.bcAvgSpeedKmh) && t.bcAvgSpeedKmh > 0) {
            const v = isMi ? t.bcAvgSpeedKmh * 0.621371 : t.bcAvgSpeedKmh;
            row(y + 198, oemIconAvgSpeed, v.toFixed(1), isMi ? 'mph' : 'km/h');
        }
    }

    /** 'bev', 'phev' or 'ice' for the "BMW original" efficiency page. No battery reading at all: the fuel page as ever. */
    _efficiencyPageType(t, eff, profile) {
        const type = profile && profile.vehicleType;
        const known = (v) => typeof v === 'number' && isFinite(v);
        return type === 'bev' || (type === 'phev' && (known(t.hvKw) || known(eff && eff.tripAvgEvKwh100))) ? type : 'ice';
    }

    /** What the "BMW original" efficiency page of a hybrid / electric car shows on top (repaint key); [] for combustion. */
    _efficiencyEvKey(t, units, eff, profile) {
        const type = this._efficiencyPageType(t, eff, profile);
        if (type === 'ice') return [];
        const e = eff || {};
        const f1 = (v) => (typeof v === 'number' && isFinite(v)) ? v.toFixed(1) : '-';
        return [type, profile.isEv ? 1 : 0, units.evEffUnit, f1(e.evKwh100),
            profile.isEv && (!(t.speedKmh >= 10) || f1(e.evKwh100) === '-') ? f1(t.hvKw) : '',
            f1(e.tripAvgEvKwh100), f1(e.refuelAvgEvKwh100)];
    }

    /**
     * LiveCockpit "BMW original" efficiency page (BC button), modelled on the stock EfficientDynamics card:
     * blue headline with the current consumption and a bar, a thin rule, then the BC averages.
     * Hybrids: the headline is electric while the engine is off, and every average has a fuel and an electric line.
     */
    _paintRightEfficiencyOem(cv, t, units, eff, profile) {
        cv.clear(COL.clear);
        const TXT = 34;
        const UNIT = 30;
        const x0 = 62;
        const xv = 116;
        const fin = (v) => typeof v === 'number' && isFinite(v);
        const put = (str, x, y, size, col, font) => drawTextClean(cv, str, x, y, size, col, { font: font || 'label', align: 'left' });
        // stock BC cards: numbers in a heavier cut, labels and units regular
        const putVal = (str, x, y, size, col) => put(str, x, y, size, col, 'value');
        const unitOf = (u) => (u === 'L/100km' ? 'l/100 km' : u);
        const e = eff || {};
        const oem = this._themedOem();
        // below 10 km/h l/100 km is meaningless (creeping gives 30-60): l/h, like the efficiency tracker
        const moving = fin(t.speedKmh) && t.speedKmh >= 10;
        const pageType = this._efficiencyPageType(t, eff, profile);
        const isBev = pageType === 'bev';
        const isHybrid = pageType === 'phev';
        const isEv = isBev || Boolean(isHybrid && profile.isEv);
        const evUnitOf = (u) => (u === 'kWh/100km' ? 'kWh/100 km' : u);

        // headline in the drive-mode accent (eco blue / sport red / ...): current consumption,
        // l/h when standing, "Schubbetrieb" on fuel cut
        let y = OEM_CARD_TOP;
        if (isEv) drawLightningBolt(cv, x0 + 20, y - 27, oem.accentRgba, 30);
        else oemIconDrop(cv, x0 + 14, y - 26);
        if (isEv && (!moving || (!fin(e.evKwh100) && fin(t.hvKw)))) {      // kW until the first kWh/100 km value is there
            const w = putVal(fin(t.hvKw) ? t.hvKw.toFixed(1) : '---', xv, y, TXT, oem.accent);
            put(' kW', xv + w, y, UNIT, oem.accent);
        } else if (isEv) {
            const f = formatEvKwh100(e.evKwh100, units);
            const w = putVal(f.value, xv, y, TXT, oem.accent);
            put(' ' + evUnitOf(f.unit), xv + w, y, 26, oem.accent);
        } else if (e.isDfco && moving) {
            put(tr('Coasting'), xv, y, TXT, oem.accent);
        } else if (!moving && fin(e.lPerHour)) {
            const w = putVal(e.lPerHour.toFixed(1), xv, y, TXT, oem.accent);
            put(' l/h', xv + w, y, UNIT, oem.accent);
        } else {
            const f = formatFuelEff(fin(e.fuelInstLPer100km) ? e.fuelInstLPer100km : null, false, units);
            const w = putVal(f.value, xv, y, TXT, oem.accent);
            put(' ' + unitOf(f.unit), xv + w, y, UNIT, oem.accent);
        }
        // bar 0..20 l/100 km (electric 0..40 kWh/100 km) under the headline
        const barX = xv;
        const barW = 230;
        cv.fillRect(barX, y + 12, barW, 4, [214, 220, 228, 70]);
        const inst = isEv ? (moving && fin(e.evKwh100) ? e.evKwh100 / 2 : null)
            : ((e.isDfco && moving) ? 0 : (moving && fin(e.fuelInstLPer100km) ? e.fuelInstLPer100km : null));
        if (inst !== null) cv.fillRect(barX, y + 12, Math.max(2, Math.round(barW * clamp(inst / 20, 0, 1))), 4, oem.accentRgba);
        paintBmwCardRule(cv, x0 - 8, y + 32, 316, oem.rule);

        // label line above its value, like the stock card's "Werte ab / Tanken" block
        const avgRow = (yy, label, l100) => {
            const f = formatFuelEff(fin(l100) && l100 > 0 ? l100 : null, false, units);
            put(label, x0, yy, 26, oem.label);
            const w = putVal(f.value, xv, yy + 40, TXT, oem.value);
            put(' ' + unitOf(f.unit), xv + w, yy + 40, UNIT, oem.value);
        };
        // LiveCockpit's own averages: KombiIF's BC fields both follow the trip computer picked in iDrive
        if (isBev || isHybrid) {
            const block = (yy, label, l100, kwh100) => {
                put(label, x0, yy, 26, oem.label);
                let ly = yy + 36;
                if (isHybrid) {
                    const f = formatFuelEff(fin(l100) && l100 > 0 ? l100 : null, fin(l100) && l100 < 0.05, units);
                    const w = putVal(f.value, xv, ly, 31, oem.value);
                    put(' ' + unitOf(f.unit), xv + w, ly, 27, oem.value);
                    ly += 36;
                }
                const g = formatEvKwh100(kwh100, units);
                const w = putVal(g.value, xv, ly, 31, oem.value);
                put(' ' + evUnitOf(g.unit), xv + w, ly, 27, oem.value);
            };
            block(y + 66, tr('Avg. since start'), e.tripAvgFuelL100, e.tripAvgEvKwh100);
            // an electric car is never refuelled: that average would only be a long-term one
            if (isHybrid) block(y + 182, tr('Avg. since refuel'), e.refuelAvgFuelL100, e.refuelAvgEvKwh100);
            return;
        }
        avgRow(y + 76, tr('Avg. since start'), e.tripAvgFuelL100);
        avgRow(y + 168, tr('Avg. since refuel'), e.refuelAvgFuelL100);
    }

    /**
     * Inputs for the curved gauge. The bar follows the instantaneous consumption (fast, light EMA);
     * the number is LiveCockpit's 1 s BMW-like value. Below 10 km/h both are empty (l/100 km meaningless).
     * The average pointer uses the "Values from" setting (trip start / refuelling), like the Total card.
     */
    _curvedEfficiencyModel(t, eff, profile, units, now) {
        const fin = (v) => typeof v === 'number' && isFinite(v);
        const e = eff || {};
        const raw = this._rawEff || {};
        const isEvNow = Boolean(profile && profile.isEv);
        const barSrc = Object.assign({}, e, {
            fuelLPer100km: (fin(e.fuelLPer100km) && fin(raw.fuelInstLPer100km) && raw.fuelInstLPer100km > 0) ? raw.fuelInstLPer100km : null,
            evKmPerKwh: (fin(e.evKmPerKwh) && fin(raw.evInstKmPerKwh)) ? raw.evInstKmPerKwh : null,
        });
        const sm = this._smoothTripEfficiency(barSrc, profile, now);
        const dispEff = Object.assign({}, sm, { fuelLPer100km: fin(e.fuelLPer100km) ? e.fuelLPer100km : null, evKmPerKwh: fin(e.evKmPerKwh) ? e.evKmPerKwh : null });
        const ref = this._tripRef || 'start';
        const ownAvg = ref === 'refuel' ? e.refuelAvgFuelL100 : e.tripAvgFuelL100;
        const avg = (fin(ownAvg) && ownAvg > 0) ? ownAvg : ((fin(t.bcFuelLPer100km) && t.bcFuelLPer100km > 0) ? t.bcFuelLPer100km : null);
        // hybrids and electric cars: the average pointer while driving electrically, and the electric km
        const evAvg100 = ref === 'refuel' && !(profile && profile.vehicleType === 'bev') ? e.refuelAvgEvKwh100 : e.tripAvgEvKwh100;
        const evAvg = fin(evAvg100) && evAvg100 > 0 ? 100 / evAvg100 : null;
        const edriveKm = e.carTripEdriveKm;     // next to the car's own TRIP: the same trip
        const tt = Object.assign({}, t, { avgFuelL100: avg, avgEvKmPerKwh: evAvg, bcEdriveKm: fin(edriveKm) ? edriveKm : null });
        const hero = isEvNow ? evHeadline(dispEff, units) : formatFuelEff(dispEff.fuelLPer100km, dispEff.isDfco, units);
        const isRegenNow = isEvNow
            ? Boolean((profile && profile.mode === 'ev_regen') || (fin(t.hvKw) && t.hvKw <= -0.5))
            : Boolean(dispEff.isDfco || (fin(t.hvKw) && t.hvKw <= -1.0));
        const key = 'C|' + getLanguage() + '|' + (profile ? profile.vehicleType : '') + '|' + [
            isEvNow ? 'E' : 'F', isRegenNow ? 1 : 0, t.iceStartReason || '',
            units.system, units.distUnit, units.speedUnit, units.evEffUnit, units.fuelEffUnit,
            Math.round(t.erangeKm || -1), Math.round(t.frangeKm || -1),
            Math.round((t.tripDistKm || -1) * 10), t.tripMinutes || -1,
            fin(t.bcAvgSpeedKmh) ? Math.round(t.bcAvgSpeedKmh) : '-',
            avg === null ? '-' : Math.round(avg * 10),
            evAvg === null ? '-' : Math.round(evAvg100 * 10), fin(edriveKm) ? Math.round(edriveKm * 10) : '-',
            isRegenNow && fin(t.hvKw) ? Math.round(t.hvKw) : 0,
            isEvNow
                ? (fin(dispEff.evBarKmPerKwh) ? Math.round(dispEff.evBarKmPerKwh * 4) : '-')
                : (fin(dispEff.fuelBarLPer100km) ? Math.round(dispEff.fuelBarLPer100km * 4) : '-'),
            hero.value, hero.unit,
        ].join('|');
        return { t: tt, eff: dispEff, hero, key };
    }

    _smoothTripEfficiency(eff, profile, nowMs) {
        const e = eff || {};
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const st = this._effDisplay || (this._effDisplay = { numAtMs: 0, barFuelL100: null, barEvKmKwh: null, numFuelL100: null, numEvKmKwh: null, mode: '' });
        const modeKey = (profile && profile.isEv ? 'E' : 'F') + ':' + (e.isDfco ? 'D' : 'N');
        const rawFuel = (typeof e.fuelLPer100km === 'number' && isFinite(e.fuelLPer100km) && e.fuelLPer100km > 0) ? e.fuelLPer100km : null;
        const rawEv = (typeof e.evKmPerKwh === 'number' && isFinite(e.evKmPerKwh) && e.evKmPerKwh > 0) ? e.evKmPerKwh : null;
        const immediate = (st.numAtMs === 0) || (now < st.numAtMs) || (modeKey !== st.mode) ||
            ((rawFuel === null) !== (st.barFuelL100 === null)) ||
            ((rawEv === null) !== (st.barEvKmKwh === null));
        if (immediate) {
            st.mode = modeKey;
            st.barFuelL100 = rawFuel;
            st.barEvKmKwh = rawEv;
            st.numFuelL100 = rawFuel;
            st.numEvKmKwh = rawEv;
            st.numAtMs = now;
        } else {
            // Responsive 250ms curved bar with light EMA (alpha=0.38)
            st.barFuelL100 = rawFuel !== null ? (st.barFuelL100 !== null ? (st.barFuelL100 * 0.62 + rawFuel * 0.38) : rawFuel) : null;
            st.barEvKmKwh = rawEv !== null ? (st.barEvKmKwh !== null ? (st.barEvKmKwh * 0.62 + rawEv * 0.38) : rawEv) : null;
            // Calm 600ms numeric readout sampled from smoothed bar value
            if ((now - st.numAtMs) >= 600) {
                st.numFuelL100 = st.barFuelL100;
                st.numEvKmKwh = st.barEvKmKwh;
                st.numAtMs = now;
            }
        }
        return Object.assign({}, e, {
            fuelLPer100km: st.numFuelL100,
            evKmPerKwh: st.numEvKmKwh,
            fuelBarLPer100km: st.barFuelL100,
            evBarKmPerKwh: st.barEvKmKwh,
        });
    }

    /** Curved "Boomerang" efficiency gauge (Hyperionism Cockpit+ v0.9.29), BC page "efficiency" with efficiencyStyle=curved. */
    /**
     * Right-Wing Curved BMW Boomerang Efficiency Widget (chyiz-aligned + BEV/PHEV/ICE adaptive):
     */
    _paintRightTripCurved(cv, t, hero, profile, units, eff) {
        cv.clear(COL.clear);
        const tel = t || {};
        const leftX = 26;
        const botLeft = 30;
        const botRight = 396;
        const midX = 212;
        const botCx = 213;
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isIce = Boolean(profile && profile.vehicleType === 'ice');
        const isPhev = Boolean(profile && profile.vehicleType === 'phev');
        const isEv = Boolean(profile && profile.isEv);
        const evMode = (units && units.evEffUnit) || 'mi_kwh';
        const fuelMode = (units && units.fuelEffUnit) || 'mpg_us';
        const isMiDist = units && units.distUnit === 'mi';
        const dScale = isMiDist ? 0.6213711922 : 1;
        const dUnit = isMiDist ? ' mi' : ' km';
        const isDfco = Boolean(!isEv && eff && eff.isDfco);
        const hvKw = (typeof tel.hvKw === 'number' && isFinite(tel.hvKw)) ? tel.hvKw : null;
        const isRegen = isEv
            ? Boolean((profile && profile.mode === 'ev_regen') || (hvKw !== null && hvKw <= -0.5))
            : Boolean(isDfco || (hvKw !== null && hvKw <= -1.0));

        // 1. Scale & unit config matching BMW's stock wide instrument-cluster ranges
        let scale;
        if (isEv) {
            if (evMode === 'kwh_100km') scale = { max: 40, mid: '20', top: '40', unit: 'kWh/100km', higherBetter: false };
            else if (evMode === 'wh_mi') scale = { max: 600, mid: '300', top: '600', unit: 'Wh/mi', higherBetter: false };
            else scale = { max: 20, mid: '10', top: '20', unit: 'mi/kWh', higherBetter: true };
        } else {
            if (fuelMode === 'l_100km') scale = { max: 20, mid: '10', top: '20', unit: 'l/100km', higherBetter: false };
            else if (fuelMode === 'km_l') scale = { max: 30, mid: '15', top: '30', unit: 'km/L', higherBetter: true };
            else if (fuelMode === 'mpg_uk') scale = { max: 90, mid: '45', top: '90', unit: 'MPG UK', higherBetter: true };
            else scale = { max: 90, mid: '45', top: '90', unit: 'MPG', higherBetter: true };
        }

        // 2. Instantaneous value (responsive curved bar) + formatted display text (calm numeric readout)
        let instNum = null;
        let instText = '---';
        if (isEv) {
            instText = evHeadline(eff, units).value;
            const barEv = (eff && typeof eff.evBarKmPerKwh === 'number' && isFinite(eff.evBarKmPerKwh)) ? eff.evBarKmPerKwh : (eff && eff.evKmPerKwh);
            if (typeof barEv === 'number' && isFinite(barEv) && barEv > 0) {
                if (evMode === 'kwh_100km') instNum = isRegen ? 0 : (100 / barEv);
                else if (evMode === 'wh_mi') instNum = isRegen ? 0 : (1000 / (barEv * 0.6213711922));
                else instNum = barEv * 0.6213711922;
            }
        } else {
            const ff = formatFuelEff(eff && eff.fuelLPer100km, isDfco, units);
            instText = ff.value;
            const barFuel = (eff && typeof eff.fuelBarLPer100km === 'number' && isFinite(eff.fuelBarLPer100km)) ? eff.fuelBarLPer100km : (eff && eff.fuelLPer100km);
            if (isDfco) {
                instNum = scale.higherBetter ? scale.max : 0;
            } else if (typeof barFuel === 'number' && isFinite(barFuel) && barFuel > 0) {
                if (fuelMode === 'l_100km') instNum = barFuel;
                else if (fuelMode === 'km_l') instNum = 100 / barFuel;
                else if (fuelMode === 'mpg_uk') instNum = 282.480936 / barFuel;
                else instNum = 235.214583 / barFuel;
            }
        }

        // 3. Trip / Car-Status average value for Ø pointer
        let avgNum = null;
        let avgText = '';
        const rawAvgFuel = (typeof tel.avgFuelL100 === 'number' && isFinite(tel.avgFuelL100) && tel.avgFuelL100 > 0)
            ? tel.avgFuelL100
            : ((typeof tel.bcFuelLPer100km === 'number' && isFinite(tel.bcFuelLPer100km) && tel.bcFuelLPer100km > 0)
                ? tel.bcFuelLPer100km
                : (eff && typeof eff.tripAvgFuelL100 === 'number' && isFinite(eff.tripAvgFuelL100) && eff.tripAvgFuelL100 > 0
                    ? eff.tripAvgFuelL100 : null));
        if (isEv && typeof tel.avgEvKmPerKwh === 'number' && isFinite(tel.avgEvKmPerKwh) && tel.avgEvKmPerKwh > 0) {
            if (evMode === 'kwh_100km') avgNum = 100 / tel.avgEvKmPerKwh;
            else if (evMode === 'wh_mi') avgNum = 1000 / (tel.avgEvKmPerKwh * 0.6213711922);
            else avgNum = tel.avgEvKmPerKwh * 0.6213711922;
            avgText = formatEvKwh100(100 / tel.avgEvKmPerKwh, units).value;
        } else if (!isEv && rawAvgFuel !== null) {
            if (fuelMode === 'l_100km') avgNum = rawAvgFuel;
            else if (fuelMode === 'km_l') avgNum = 100 / rawAvgFuel;
            else if (fuelMode === 'mpg_uk') avgNum = 282.480936 / rawAvgFuel;
            else avgNum = 235.214583 / rawAvgFuel;
            // a hybrid's fuel average starts near 0: 99.9 km/L / 99+ MPG like the BMW page, not 1223.0
            avgText = formatFuelEff(rawAvgFuel, false, units).value;
        }

        const glowRgb = isEv ? [56, 199, 255] : (isIce ? [255, 138, 48] : [172, 198, 228]);
        paintWingContrastBackdrop(cv, 210, 260, glowRgb, isEv ? 28 : 20);

        const rangeLbl = (tel && tel.bcResetLabel) ? String(tel.bcResetLabel).trim() : '';
        if (rangeLbl) {
            const rngFit = fitTextLine(cv, tr(rangeLbl), 148, [16, 15, 14], 'bold');
            drawTextOutline(cv, rngFit.text, leftX, 92, rngFit.size, COL.tagBlue, { font: 'bold', align: 'left' });
        }

        // 4. Stock-Matched Asymmetric BMW Boomerang Efficiency Gauge
        const yTop = 98;
        const yBot = 324;
        const yMid = Math.round((yTop + yBot) / 2);
        const yRegTop = 330;
        const yRegBot = 362;
        const bandW = 32;
        const outerXAt = (py) => {
            const dy = py - 220;
            const lTop = 342 + 0.84 * dy;
            const lBot = 342 - 0.58 * dy;
            const dL = lTop - lBot;
            return Math.round(0.5 * (lTop + lBot) - 0.5 * Math.sqrt(dL * dL + 1600));
        };

        const fillFrac = (instNum !== null && isFinite(instNum)) ? clamp(instNum / scale.max, 0, 1) : 0;
        const yFill = instNum !== null ? Math.round(yBot - fillFrac * (yBot - yTop)) : (yBot + 1);
        const regenFrac = isRegen
            ? (hvKw !== null && hvKw < -0.3 ? clamp(Math.abs(hvKw) / 35, 0.35, 1) : 0.74)
            : 0;
        const yRegFill = yRegTop + Math.round(regenFrac * (yRegBot - yRegTop));

        const d = cv.d;
        const setPx = (px, py, r, g, b, a) => {
            if (px < 0 || px >= cv.w || py < 0 || py >= cv.h) return;
            const o = (py * cv.w + px) * 4;
            d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
        };

        for (let py = yTop; py <= yBot; py++) {
            const ox = outerXAt(py);
            const ix = ox - bandW;
            const fRow = (yBot - py) / (yBot - yTop);
            const isSubTick = (py > yTop + 4 && py < yBot - 4) && (Math.abs((fRow * 4) - Math.round(fRow * 4)) < 0.014);
            const isLit = instNum !== null && py >= yFill;
            const isCap = instNum !== null && fillFrac > 0.01 && (py === yFill || py === yFill + 1);

            for (let px = ix; px <= ox; px++) {
                const edgeOut = px >= ox - 2;
                const edgeIn = px === ix;
                if (edgeOut) {
                    setPx(px, py, isLit ? 246 : 210, isLit ? 252 : 224, 255, isLit ? 252 : 230);
                } else if (edgeIn) {
                    setPx(px, py, 86, 108, 134, 145);
                } else if (isCap) {
                    setPx(px, py, isEv ? 215 : 252, isEv ? 250 : (isIce ? 228 : 254), isIce ? 196 : 255, 255);
                } else if (isSubTick && px >= ox - 9) {
                    setPx(px, py, 232, 240, 252, 235);
                } else if (isLit) {
                    const depth = (px - ix) / bandW;
                    if (isEv) {
                        setPx(px, py, Math.round(28 + depth * 42), Math.round(162 + depth * 62), Math.round(234 + depth * 21), 238);
                    } else if (isIce) {
                        setPx(px, py, Math.round(212 + depth * 43), Math.round(112 + depth * 56), Math.round(28 + depth * 34), 236);
                    } else {
                        setPx(px, py, Math.round(162 + depth * 62), Math.round(172 + depth * 60), Math.round(186 + depth * 56), 232);
                    }
                } else {
                    const depth = (px - ix) / bandW;
                    setPx(px, py, Math.round(18 + depth * 14), Math.round(28 + depth * 18), Math.round(42 + depth * 22), 206);
                }
            }
        }
        const oxTop = outerXAt(yTop);
        cv.fillRect(oxTop - bandW - 14, yTop, bandW + 16, 2, [226, 236, 248, 242]);
        const oxMid = outerXAt(yMid);
        cv.fillRect(oxMid - 12, yMid - 1, 13, 3, [236, 244, 255, 245]);
        const oxBot = outerXAt(yBot);
        cv.fillRect(oxBot - bandW - 14, yBot, bandW + 16, 2, [226, 236, 248, 242]);

        for (let py = yRegTop; py <= yRegBot; py++) {
            const ox = outerXAt(py);
            const ix = ox - bandW;
            const isLit = isRegen && py <= yRegFill;
            for (let px = ix; px <= ox; px++) {
                if (px >= ox - 2) {
                    setPx(px, py, isLit ? 85 : 118, isLit ? 218 : 142, isLit ? 255 : 170, isLit ? 248 : 185);
                } else if (px === ix) {
                    setPx(px, py, 72, 96, 126, 145);
                } else if (isLit) {
                    const depth = (px - ix) / bandW;
                    setPx(px, py, Math.round(28 + depth * 40), Math.round(148 + depth * 68), 255, 240);
                } else {
                    setPx(px, py, 14, 24, 38, 198);
                }
            }
        }
        const oxRegBot = outerXAt(yRegBot);
        cv.fillRect(oxRegBot - bandW, yRegBot, bandW + 1, 1, [118, 142, 170, 185]);

        const batX = oxRegBot + 26;
        const batY = 338;
        const batCol = isRegen ? [56, 199, 255, 255] : [86, 124, 162, 195];
        cv.strokeRoundRect(batX, batY + 4, 26, 15, 2, 1.8, batCol);
        cv.fillRect(batX + 5, batY, 4, 4, batCol);
        cv.fillRect(batX + 17, batY, 4, 4, batCol);
        cv.fillRect(batX + 5, batY + 10, 5, 2, batCol);
        cv.fillRect(batX + 15, batY + 10, 6, 2, batCol);
        cv.fillRect(batX + 17, batY + 8, 2, 6, batCol);

        drawTextOutline(cv, scale.top, oxTop - bandW - 19, yTop + 7, 19, '#d0dced', { font: 'bold', align: 'right' });
        drawTextOutline(cv, scale.mid, oxMid - bandW - 11, yMid + 7, 19, '#b8cae0', { font: 'bold', align: 'right' });
        drawTextOutline(cv, '0', oxBot - bandW - 19, yBot + 7, 19, '#d0dced', { font: 'bold', align: 'right' });

        if (avgNum !== null && isFinite(avgNum)) {
            const avgFrac = clamp(avgNum / scale.max, 0, 1);
            const yAvg = Math.round(yBot - avgFrac * (yBot - yTop));
            const oxA = outerXAt(yAvg);
            const ixA = oxA - bandW;
            cv.fillRect(ixA - 7, yAvg + 2, bandW + 17, 2, [2, 6, 12, 225]);
            cv.fillRect(ixA - 7, yAvg - 2, bandW + 17, 4, [248, 252, 255, 255]);

            const avgLabelY = clamp(yAvg + 10, yTop + 26, yBot + 4);
            const phiCx = oxA + 17;
            const phiCy = avgLabelY - 9;
            cv.arc(phiCx, phiCy, 5.2, 7.1, 0, 360, [236, 244, 252, 250]);
            cv.line(phiCx - 6.5, phiCy + 6.5, phiCx + 6.5, phiCy - 6.5, 1.8, [236, 244, 252, 250]);
            const avgMaxW = Math.max(44, 398 - (phiCx + 11));
            const avgFit = fitTextLine(cv, avgText, avgMaxW, [30, 26, 22], 'num');
            drawTextOutline(cv, avgFit.text, phiCx + 11, avgLabelY, avgFit.size, COL.white, { font: 'num', align: 'left' });
        }

        const heroX = 214;
        const heroCol = isRegen ? COL.cyan : COL.white;
        const heroFit = fitTextLine(cv, instText, 188, instText.length >= 4 ? [48, 44, 38] : [54, 48, 42], 'num');
        drawTextOutline(cv, heroFit.text, heroX, 210, heroFit.size, heroCol, { font: 'num', align: 'right' });
        const unitFit = fitTextLine(cv, scale.unit, 188, [21, 19, 17], 'bold');
        drawTextOutline(cv, unitFit.text, heroX, 242, unitFit.size, isEv ? COL.softBlue : '#d6e0ec', { font: 'bold', align: 'right' });
        const pwrTag = isEv ? (isRegen ? tr('EV REGEN') : tr('EV DRIVE')) : (isDfco ? tr('COASTING') : tr('GAS ENGINE'));
        const pwrCol = isEv ? COL.cyan : (isDfco ? COL.cyan : (isIce ? '#f6ba67' : '#b6c6d8'));
        drawTextOutline(cv, pwrTag, heroX, 270, 16, pwrCol, { font: 'bold', align: 'right' });

        const stInfo = formatEfficiencyStatus(tel, eff, profile, units);
        let divY = 378;
        let lblY = 397;
        let valY = 423;
        if (stInfo && stInfo.text) {
            const stFit = fitTextLine(cv, stInfo.text, 354, [18, 17, 16, 15], 'bold');
            const stW = cv.textWidth(stFit.text, stFit.size, { font: 'bold' });
            const dotX = Math.max(leftX + 2, Math.round(midX - (stW + 16) / 2) + 5);
            cv.circle(dotX, 373, 4.6, stInfo.dotRgb);
            drawTextOutline(cv, stFit.text, dotX + 12, 379, stFit.size, stInfo.color, { font: 'bold', align: 'left' });
            divY = 392;
            lblY = 410;
            valY = 435;
        }

        cv.fillRect(botLeft, divY, botRight - botLeft, 1, COL.divider);
        const fmtDist = (km) => (typeof km === 'number' && isFinite(km) && km >= 0)
            ? ((km * dScale).toFixed(1) + dUnit) : '--';
        const fmtTime = (mins) => {
            if (typeof mins !== 'number' || !isFinite(mins) || mins < 0) return '--';
            const m = Math.round(mins);
            const h = Math.floor(m / 60);
            const lang = getLanguage();
            if (lang === 'zh-CN') return h > 0 ? (h + '时' + (m % 60) + '分') : (m + '分钟');
            if (lang === 'zh-TW') return h > 0 ? (h + '時' + (m % 60) + '分') : (m + '分鐘');
            return h > 0 ? (h + 'h ' + (m % 60) + 'm') : (m + ' ' + (lang === 'de' ? 'min' : timeUnits()[1].replace(/\.$/, '')));
        };
        const avgSpdStr = (typeof tel.bcAvgSpeedKmh === 'number' && isFinite(tel.bcAvgSpeedKmh) && tel.bcAvgSpeedKmh > 0.5)
            ? (formatSpeed(tel.bcAvgSpeedKmh, units).value + ' ' + formatSpeed(tel.bcAvgSpeedKmh, units).unit) : '--';
        const hasCoast = Boolean(typeof tel.bcCoastingKm === 'number' && isFinite(tel.bcCoastingKm) && tel.bcCoastingKm >= 0);
        const tripVal = (typeof tel.tripDistKm === 'number' && isFinite(tel.tripDistKm) && tel.tripDistKm >= 0)
            ? fmtDist(tel.tripDistKm) : fmtTime(tel.tripMinutes);

        let cols;
        if (isPhev) {
            cols = [
                // LiveCockpit: the eDRIVE distance is not read here -> trip time, like the ICE layout
                (typeof tel.bcEdriveKm === 'number' && isFinite(tel.bcEdriveKm))
                    ? { lbl: tr('eDRIVE'), val: fmtDist(tel.bcEdriveKm), col: COL.cyan }
                    : { lbl: tr('TIME'), val: fmtTime(tel.tripMinutes), col: COL.cyan },
                hasCoast
                    ? { lbl: tr('COAST'), val: fmtDist(tel.bcCoastingKm), col: COL.white }
                    : { lbl: tr('AVG SPD'), val: avgSpdStr, col: COL.white },
                { lbl: tr('TRIP'), val: tripVal, col: COL.white },
            ];
        } else if (isBev) {
            const evRStr = (typeof tel.erangeKm === 'number' && isFinite(tel.erangeKm))
                ? (Math.round(tel.erangeKm * dScale) + dUnit) : ('--' + dUnit);
            cols = [
                hasCoast
                    ? { lbl: tr('COAST'), val: fmtDist(tel.bcCoastingKm), col: COL.cyan }
                    : { lbl: tr('EV RANGE'), val: evRStr, col: COL.cyan },
                { lbl: tr('AVG SPD'), val: avgSpdStr, col: COL.white },
                { lbl: tr('TRIP'), val: tripVal, col: COL.white },
            ];
        } else {
            cols = [
                hasCoast
                    ? { lbl: tr('COAST'), val: fmtDist(tel.bcCoastingKm), col: COL.white }
                    : { lbl: tr('TIME'), val: fmtTime(tel.tripMinutes), col: COL.white },
                { lbl: tr('AVG SPD'), val: avgSpdStr, col: COL.white },
                { lbl: tr('TRIP'), val: tripVal, col: COL.white },
            ];
        }
        const xs = [botLeft, botCx, botRight];
        const aligns = ['left', 'center', 'right'];
        for (let i = 0; i < 3; i++) {
            drawTextOutline(cv, cols[i].lbl, xs[i], lblY, 14, COL.tagBlue, { font: 'bold', align: aligns[i] });
            const vFit = fitTextLine(cv, cols[i].val, 118, [24, 22, 20], 'num');
            drawTextOutline(cv, vFit.text, xs[i], valY, vFit.size, cols[i].col, { font: 'num', align: aligns[i] });
        }
    }

    /** "22:49 · 38 min · 49 km" (no "Ankunft" prefix: the flag icon says it, like BMW's own nav). */
    _oemEtaParts(eta, units, withMinutes) {
        const parts = [];
        if (eta.text) parts.push(eta.text);
        if (withMinutes !== false && typeof eta.remainSec === 'number' && isFinite(eta.remainSec) && eta.remainSec > 0) {
            const mins = Math.max(1, Math.round(eta.remainSec / 60));
            parts.push(mins >= 60 ? (Math.floor(mins / 60) + ' h ' + (mins % 60 ? (mins % 60) + ' min' : '')).trim() : (mins + ' min'));
        }
        if (typeof eta.remainMeters === 'number' && isFinite(eta.remainMeters) && eta.remainMeters > 0) {
            if (units && units.distUnit === 'mi') {
                const mi = eta.remainMeters / 1609.344;
                parts.push((mi >= 10 ? mi.toFixed(0) : mi.toFixed(1)) + ' mi');
            } else if (eta.remainMeters >= 1000) {
                const km = eta.remainMeters / 1000;
                parts.push((km >= 10 ? km.toFixed(0) : km.toFixed(1)) + ' km');
            } else {
                parts.push(Math.round(eta.remainMeters) + ' m');
            }
        }
        return parts.join(' \u00b7 ');
    }

    /**
     * "BMW original" arrival capsule, in the look of the phone's own CarPlay cluster pill (Apple Maps / Google Maps):
     * dark rounded capsule, "21:14 Ankunft" white, remaining time green, remaining distance white.
     * Drawn by LiveCockpit for every map app, because FullView's safe area puts the phone's own pill out of sight.
     */
    _paintClusterEtaOem(cv, eta, units, scaleOpt) {
        const sc = clamp(Number(scaleOpt) || 1.0, 0.75, 1.45);
        const segs = [];   // [text, colour]
        if (eta.text) segs.push([eta.text + ' ' + tr('Arrival'), OEM.value]);
        if (typeof eta.remainSec === 'number' && isFinite(eta.remainSec) && eta.remainSec > 0) {
            const mins = Math.max(1, Math.round(eta.remainSec / 60));
            const h = Math.floor(mins / 60);
            const m = mins % 60;
            const hm = timeUnits();
            segs.push([h > 0 ? (h + ' ' + hm[0] + (m ? ' ' + m + ' ' + hm[1] : '')) : (mins + ' ' + hm[1]), ETA_GREEN]);
        }
        if (typeof eta.remainMeters === 'number' && isFinite(eta.remainMeters) && eta.remainMeters > 0) {
            let d;
            if (units && units.distUnit === 'mi') {
                const mi = eta.remainMeters / 1609.344;
                d = (mi >= 10 ? mi.toFixed(0) : mi.toFixed(1)) + ' mi';
            } else if (eta.remainMeters >= 1000) {
                const km = eta.remainMeters / 1000;
                d = (km >= 10 ? km.toFixed(0) : km.toFixed(1).replace('.', ',')) + ' km';
            } else {
                d = Math.round(eta.remainMeters) + ' m';
            }
            segs.push([d, OEM.value]);
        }
        if (!segs.length) return false;

        // capsule: dark, slightly translucent, hairline edge (like the phone's own pill)
        const r = Math.floor(cv.h / 2) - 1;
        cv.roundRect(0, 0, cv.w, cv.h, r, [18, 21, 26, 228]);
        cv.strokeRoundRect(0, 0, cv.w, cv.h, r, 1, [255, 255, 255, 38]);

        const gap = Math.round(26 * sc);
        const pad = Math.round(22 * sc);
        let size = Math.max(14, Math.round(24 * sc));
        const widthAt = (sz) => segs.reduce((w, s) => w + cv.textWidth(s[0], sz, { font: 'label' }), 0) + gap * (segs.length - 1);
        while (size > 14 && widthAt(size) > cv.w - 2 * pad) size--;
        while (segs.length > 1 && widthAt(size) > cv.w - 2 * pad) segs.pop();   // drop the distance, then the time left
        const y = Math.round(cv.h / 2 + size * 0.36);
        let x = Math.max(pad, Math.round((cv.w - widthAt(size)) / 2));
        for (const s of segs) {
            x += drawTextClean(cv, s[0], x, y, size, s[1], { font: 'label', align: 'left' }) + gap;
        }
        return true;
    }

    /**
     * Right-Wing Trip & Powertrain Summary Widget (centered identically at world x=1438, BC-cycled):
     */
    _paintRightTrip(cv, t, hero, profile, units, eff) {
        cv.clear(COL.clear);
        const midX = 194;
        const leftX = 48;
        const rightX = 340;
        const isMi = units.distUnit === 'mi';
        const dUnit = isMi ? ' mi' : ' km';
        const dScale = isMi ? 0.621371 : 1;

        drawTextBoldShadow(cv, tr('TRIP & POWERTRAIN'), midX, 122, 17, COL.tagGray, { font: 'bold', align: 'center' });
        cv.fillRect(leftX, 136, rightX - leftX, 2, [0, 2, 6, 125]);
        cv.fillRect(leftX, 134, rightX - leftX, 2, COL.divider);

        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isPhev = Boolean(profile && profile.vehicleType === 'phev');

        if (isBev) {
            drawTextBoldShadow(cv, tr('EFFICIENCY'), leftX, 168, 15, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextBoldShadow(cv, hero.value + ' ' + hero.unit, leftX, 202, 24, COL.white, { font: 'bold', align: 'left' });

            const evStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                ? (Math.round(t.erangeKm * dScale) + dUnit) : ('--' + dUnit);
            drawTextBoldShadow(cv, tr('EV RANGE'), rightX, 168, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextBoldShadow(cv, evStr, rightX, 202, 28, COL.cyan, { font: 'num', align: 'right' });
        } else {
            if (isPhev) {
                const evStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                    ? (Math.round(t.erangeKm * dScale) + dUnit) : ('--' + dUnit);
                drawTextBoldShadow(cv, tr('EV RANGE'), leftX, 168, 15, COL.tagBlue, { font: 'bold', align: 'left' });
                drawTextBoldShadow(cv, evStr, leftX, 202, 28, COL.cyan, { font: 'num', align: 'left' });
            } else {
                drawTextBoldShadow(cv, tr('EFFICIENCY'), leftX, 168, 15, COL.tagBlue, { font: 'bold', align: 'left' });
                drawTextBoldShadow(cv, hero.value + ' ' + hero.unit, leftX, 202, 24, COL.white, { font: 'bold', align: 'left' });
            }

            const fuelStr = (typeof t.frangeKm === 'number' && isFinite(t.frangeKm))
                ? (Math.round(t.frangeKm * dScale) + dUnit) : ('--' + dUnit);
            drawTextBoldShadow(cv, tr('FUEL RANGE'), rightX, 168, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextBoldShadow(cv, fuelStr, rightX, 202, 28, COL.white, { font: 'num', align: 'right' });
        }

        let tripStr = '--';
        if (typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm)) {
            tripStr = (t.tripDistKm * dScale).toFixed(1) + dUnit;
        } else if (typeof t.tripMinutes === 'number' && t.tripMinutes >= 0) {
            tripStr = Math.floor(t.tripMinutes / 60) + 'h ' + (t.tripMinutes % 60) + 'm';
        }
        drawTextBoldShadow(cv, tr('TRIP DIST'), leftX, 254, 15, COL.tagBlue, { font: 'bold', align: 'left' });
        drawTextBoldShadow(cv, tripStr, leftX, 288, 28, COL.white, { font: 'num', align: 'left' });

        if (isBev) {
            const socStr = (typeof t.hvSocPct === 'number' && isFinite(t.hvSocPct))
                ? (Math.round(t.hvSocPct) + '%') : '--%';
            drawTextBoldShadow(cv, tr('HV PACK'), rightX, 254, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextBoldShadow(cv, socStr, rightX, 288, 28, COL.cyan, { font: 'num', align: 'right' });

            const btStr = formatTemp(t.battTempC, units).text;
            drawTextBoldShadow(cv, tr('HV BATT'), leftX, 340, 15, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextBoldShadow(cv, btStr, leftX, 374, 28, COL.white, { font: 'num', align: 'left' });
        } else {
            const gbxStr = formatTemp(t.gearboxOilC, units).text;
            const gbxCol = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= 105) ? COL.amber : COL.white;
            drawTextBoldShadow(cv, tr('GEARBOX'), rightX, 254, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextBoldShadow(cv, gbxStr, rightX, 288, 28, gbxCol, { font: 'num', align: 'right' });

            if (isPhev) {
                const btStr = formatTemp(t.battTempC, units).text;
                drawTextBoldShadow(cv, tr('HV BATT'), leftX, 340, 15, COL.tagBlue, { font: 'bold', align: 'left' });
                drawTextBoldShadow(cv, btStr, leftX, 374, 28, COL.white, { font: 'num', align: 'left' });
            } else {
                const avgL100 = (typeof t.bcFuelLPer100km === 'number' && isFinite(t.bcFuelLPer100km) && t.bcFuelLPer100km > 0)
                    ? t.bcFuelLPer100km
                    : (eff && typeof eff.tripAvgFuelL100 === 'number' && isFinite(eff.tripAvgFuelL100) && eff.tripAvgFuelL100 > 0
                        ? eff.tripAvgFuelL100 : null);
                const avgFmt = formatFuelEff(avgL100, false, units);
                const avgStr = avgFmt.value === '--' ? ('-- ' + avgFmt.unit) : (avgFmt.value + ' ' + avgFmt.unit);
                const avgFit = fitTextLine(cv, avgStr, 166, [24, 22, 20, 18], 'bold');
                drawTextBoldShadow(cv, tr('TRIP AVG'), leftX, 340, 15, COL.tagBlue, { font: 'bold', align: 'left' });
                drawTextBoldShadow(cv, avgFit.text, leftX, 374, avgFit.size, COL.white, { font: 'bold', align: 'left' });
            }
        }

        const hasV12 = typeof t.v12 === 'number' && isFinite(t.v12);
        const hasSoc12 = typeof t.soc12 === 'number' && isFinite(t.soc12);
        let v12Str = '--';
        if (hasV12 && hasSoc12) {
            v12Str = t.v12.toFixed(1) + 'V ' + Math.round(t.soc12) + '%';
        } else if (hasSoc12) {
            v12Str = Math.round(t.soc12) + '%';
        } else if (hasV12) {
            v12Str = t.v12.toFixed(1) + 'V';
        }
        const v12Low = (hasV12 && t.v12 < 12.1) || (hasSoc12 && t.soc12 < 55);
        const v12Col = (hasSoc12 && t.soc12 < 40) ? COL.red : (v12Low ? COL.amber : COL.white);
        drawTextBoldShadow(cv, tr('12V AUX'), rightX, 340, 15, COL.tagBlue, { font: 'bold', align: 'right' });
        drawTextBoldShadow(cv, v12Str, rightX, 374, (hasV12 && hasSoc12) ? 23 : 28, v12Col, { font: (hasV12 && hasSoc12) ? 'bold' : 'num', align: 'right' });
    }

    _paintRightAlertBanner(cv, alertObj, opts) {
        const o = opts || {};
        const midX = 212;
        const bannerX0 = 26;
        const bannerW = 372;
        const baselineY = typeof o.baselineY === 'number' ? o.baselineY : 242;
        const isRed = alertObj && alertObj.severity === 'red';
        const bannerFill = isRed ? [92, 16, 22, 232] : [80, 48, 10, 232];
        const bannerRim = isRed ? [239, 68, 68, 245] : [255, 179, 71, 245];
        const triStroke = isRed ? [255, 118, 118, 255] : [255, 206, 98, 255];
        const triFill = isRed ? [168, 24, 34, 250] : [148, 88, 12, 250];
        const textCol = isRed ? '#ffd6d6' : '#ffefbf';

        const boxY = baselineY - 31;
        cv.roundRect(bannerX0, boxY, bannerW, 42, 9, bannerFill);
        cv.strokeRoundRect(bannerX0, boxY, bannerW, 42, 9, 1.8, bannerRim);

        const rawTitle = String((alertObj && (alertObj.title || alertObj.hudText || alertObj.label)) || 'VEHICLE ALERT')
            .replace(/^!\s*/, '');
        const cleanTitle = tr(rawTitle).toUpperCase();
        const iconW = 26;
        const iconGap = 10;
        const bFit = fitTextLine(cv, cleanTitle, bannerW - 24 - iconW - iconGap, [25, 23, 21, 19], 'bold');
        const tw = cv.textWidth(bFit.text, bFit.size, { font: 'bold' });
        const totalW = iconW + iconGap + tw;
        const startX = Math.max(bannerX0 + 12, Math.round(midX - totalW / 2));

        const triCx = startX + Math.round(iconW / 2);
        const triTop = baselineY - 22;
        const triBot = baselineY + 2;
        const triHalf = 12;
        const triPts = [
            [triCx, triTop],
            [triCx + triHalf, triBot],
            [triCx - triHalf, triBot],
        ];
        cv.convex(triPts, triFill);
        cv.polyline([triPts[0], triPts[1], triPts[2], triPts[0]], 2.1, triStroke);
        cv.fillRect(triCx - 1, triTop + 7, 2, 9, '#fff5e6');
        cv.fillRect(triCx - 1, triBot - 5, 2, 2, '#fff5e6');

        drawTextOutline(cv, bFit.text, startX + iconW + iconGap, baselineY - 2, bFit.size, textCol, { font: 'bold', align: 'left' });
    }

    /**
     * Right-Wing Vehicle Health & Smart Alerts Widget (`'tpms'`):
     *   - Normal view: studio-lit universal top-down car schematic (`topCarY=104`) with integrated tires +
     *     3 clean centered vitals columns (`12V / HV|OIL / GBX|SOC`).
     *   - Alert view (auto-switched on anomaly or preview): illuminated wheel + alert banner (TPMS alerts)
     *     or large hero metric + warning banner + context vitals (Gearbox / 12V alerts).
     */
    _paintRightTpmsAlerts(cv, t, alertObj, units, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const tel = t || {};
        const profile = o.profile || null;
        const thresh = o.thresholds || resolveTempThresholds(null);
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isPhev = Boolean(profile && profile.vehicleType === 'phev');
        const hasHvSignal = isPhev || isBev || typeof tel.hvVolts === 'number' || typeof tel.battTempC === 'number';
        const midX = 212;
        const leftX = 26;

        const cornerSeverity = (cornerKey, item) => {
            if (alertObj && (alertObj.id === 'tpms' || alertObj.id === 'tpms_temp' || alertObj.id === 'tpms_leak' || alertObj.id === 'tpms_imbalance') && alertObj.corner === cornerKey) {
                return alertObj.severity === 'red' ? 'red' : 'amber';
            }
            if (!item) return 'none';
            const p = item.pressureBar;
            const tgt = item.targetBar;
            const tc = item.tempC;
            if (typeof p === 'number' && isFinite(p) && p > 0.2 && p <= 6.5) {
                const hasTgt = typeof tgt === 'number' && isFinite(tgt) && tgt > 0.5 && tgt <= 6.5;
                const def = hasTgt ? (tgt - p) : (p < 1.72 ? 1.72 - p : 0);
                if (def >= 0.50 || p < 1.50) return 'red';
                if (def >= 0.28) return 'amber';
            }
            if (typeof tc === 'number' && isFinite(tc) && tc >= 85) {
                return tc >= 98 ? 'red' : 'amber';
            }
            return (typeof p === 'number' && isFinite(p) && p > 0.2) ? 'ok' : 'none';
        };
        const isTempOnlyFn = (cornerKey) => Boolean(alertObj && alertObj.id === 'tpms_temp' && alertObj.corner === cornerKey);

        // 1. NORMAL VEHICLE HEALTH VIEW (no active alert)
        if (!alertObj) {
            const tpMap = tel.tpms || {};
            const hasV12 = typeof tel.v12 === 'number' && isFinite(tel.v12);
            const hasSoc12 = typeof tel.soc12 === 'number' && isFinite(tel.soc12);
            const hasHvV = typeof tel.hvVolts === 'number' && isFinite(tel.hvVolts);
            const v12Crit = (hasV12 && tel.v12 < 11.7) || (hasSoc12 && tel.soc12 < 40);
            const v12Warn = (hasV12 && tel.v12 < 12.1) || (hasSoc12 && tel.soc12 < 55);
            const gbxWarn = typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= thresh.gearboxWarnC;
            const gbxCrit = typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= (thresh.gearboxWarnC + 10);
            const oilWarn = typeof tel.oilTempC === 'number' && tel.oilTempC >= thresh.oilWarnC;
            const hvHot = hasHvSignal && typeof tel.battTempC === 'number' && tel.battTempC >= 42;
            let anyTireCrit = false;
            let anyTireWarn = false;
            const cKeys = ['FL', 'FR', 'RL', 'RR'];
            for (let i = 0; i < cKeys.length; i++) {
                const sv = cornerSeverity(cKeys[i], tpMap[cKeys[i]]);
                if (sv === 'red') anyTireCrit = true;
                if (sv === 'amber' || sv === 'red') anyTireWarn = true;
            }
            const anyCrit = anyTireCrit || v12Crit || gbxCrit;
            const anyCheck = anyTireWarn || v12Crit || v12Warn || gbxWarn || oilWarn || hvHot;

            paintWingContrastBackdrop(
                cv,
                midX,
                260,
                anyCrit ? [239, 68, 68] : (anyCheck ? [255, 179, 71] : [56, 178, 246]),
                anyCrit ? 28 : (anyCheck ? 24 : 20)
            );

            if (anyCheck) {
                const badgeRgb = anyCrit ? [239, 68, 68, 255] : [255, 179, 71, 255];
                cv.circle(leftX + 6, 86, 5, badgeRgb);
                drawTextOutline(cv, tr('CHECK'), leftX + 18, 92, 17, anyCrit ? COL.red : COL.amber, { font: 'bold', align: 'left' });
            }

            const carRes = drawTopDownCarTpms(cv, {
                midX,
                topCarY: 104,
                tpMap,
                units,
                severityFn: cornerSeverity,
            });
            if (!carRes.anyLive) {
                drawTextOutline(cv, tr('Updates when driving'), midX, 328, 14, COL.tagGray, { font: 'label', align: 'center' });
            }

            cv.fillRect(36, 338, 352, 1, COL.divider);
            cv.fillRect(152, 354, 1, 84, [68, 102, 142, 75]);
            cv.fillRect(272, 354, 1, 84, [68, 102, 142, 75]);

            const v12Val = hasV12 ? tel.v12.toFixed(1) : (hasSoc12 ? (Math.round(tel.soc12) + '%') : '--');
            const v12Unit = hasV12 ? 'V' : '';
            const v12Sub = hasV12 && hasSoc12
                ? (Math.round(tel.soc12) + '%' + (v12Crit || v12Warn ? (' ' + tr('LOW')) : ''))
                : ((v12Crit || v12Warn) ? tr('LOW') : '');
            const v12Col = v12Crit ? COL.red : (v12Warn ? COL.amber : COL.white);
            const v12SubCol = v12Crit ? COL.red : (v12Warn ? COL.amber : '#88acc9');

            let midVital;
            if (hasHvSignal) {
                const hvVal = hasHvV ? String(Math.round(tel.hvVolts)) : '--';
                const btOk = typeof tel.battTempC === 'number' && isFinite(tel.battTempC);
                const hvCold = btOk && tel.battTempC <= 0 && tel.battTempC > -45;
                const btTxt = btOk ? formatTemp(tel.battTempC, units).text : '';
                const hvSub = btOk ? (btTxt + (hvHot ? (' ' + tr('HOT')) : (hvCold ? (' ' + tr('COLD')) : ''))) : '';
                midVital = {
                    lbl: tr('HV'),
                    val: hvVal,
                    unit: hasHvV ? 'V' : '',
                    sub: hvSub,
                    col: hvHot ? COL.amber : COL.cyan,
                    unitCol: hvHot ? '#f6ba67' : '#65b7db',
                    subCol: hvHot ? COL.amber : (hvCold ? COL.icyBlue : '#88acc9'),
                };
            } else {
                const hasOil = typeof tel.oilTempC === 'number' && isFinite(tel.oilTempC);
                const oCold = hasOil && tel.oilTempC < thresh.coldOilC;
                midVital = {
                    lbl: tr('OIL'),
                    val: hasOil ? formatTemp(tel.oilTempC, units).text : '--',
                    unit: '',
                    sub: hasOil ? (oilWarn ? tr('HOT') : (oCold ? tr('COLD') : '')) : '',
                    col: oilWarn ? COL.red : (oCold ? COL.icyBlue : COL.white),
                    unitCol: '#7fa3c7',
                    subCol: oilWarn ? COL.red : (oCold ? COL.icyBlue : '#88acc9'),
                };
            }

            let rightVital;
            const hasGbx = typeof tel.gearboxOilC === 'number' && isFinite(tel.gearboxOilC);
            if (isBev && !hasGbx && typeof tel.hvSocPct === 'number' && isFinite(tel.hvSocPct)) {
                const socPct = clamp(Math.round(tel.hvSocPct), 0, 100);
                const isMi = units && units.distUnit === 'mi';
                const rngSub = (typeof tel.erangeKm === 'number' && isFinite(tel.erangeKm))
                    ? (Math.round(tel.erangeKm * (isMi ? 0.621371 : 1)) + (isMi ? ' mi' : ' km'))
                    : '';
                rightVital = {
                    lbl: tr('SOC'),
                    val: socPct + '%',
                    unit: '',
                    sub: rngSub,
                    col: socPct <= 10 ? COL.red : (socPct <= 20 ? COL.amber : COL.cyan),
                    unitCol: '#65b7db',
                    subCol: '#88acc9',
                };
            } else {
                const gCold = hasGbx && tel.gearboxOilC < 40;
                rightVital = {
                    lbl: tr('GBX'),
                    val: hasGbx ? formatTemp(tel.gearboxOilC, units).text : '--',
                    unit: '',
                    sub: hasGbx ? (gbxCrit ? tr('HOT') : (gbxWarn ? tr('WARM') : (gCold ? tr('COLD') : ''))) : '',
                    col: gbxCrit ? COL.red : (gbxWarn ? COL.red : (gCold ? COL.icyBlue : COL.white)),
                    unitCol: '#7fa3c7',
                    subCol: gbxCrit ? COL.red : (gbxWarn ? COL.red : (gCold ? COL.icyBlue : '#88acc9')),
                };
            }

            const vitals = [
                { lbl: tr('12V'), val: v12Val, unit: v12Unit, sub: v12Sub, col: v12Col, unitCol: v12Crit ? '#f87171' : (v12Warn ? '#f6ba67' : '#7fa3c7'), subCol: v12SubCol },
                midVital,
                rightVital,
            ];
            const colXs = [90, 212, 334];
            for (let i = 0; i < 3; i++) {
                const v = vitals[i];
                drawTextOutline(cv, v.lbl, colXs[i], 362, 15, '#8eb0d4', { font: 'bold', align: 'center' });
                if (v.unit) {
                    drawValueWithUnitCentered(cv, v.val, v.unit, colXs[i], 406, 34, 16, v.col, v.unitCol);
                } else {
                    const mFit = fitTextLine(cv, v.val, 110, [34, 30, 26], 'num');
                    drawTextOutline(cv, mFit.text, colXs[i], 406, mFit.size, v.col, { font: 'num', align: 'center' });
                }
                if (v.sub) {
                    const sFit = fitTextLine(cv, v.sub, 110, [19, 17, 15], 'bold');
                    drawTextOutline(cv, sFit.text, colXs[i], 436, sFit.size, v.subCol, { font: 'bold', align: 'center' });
                }
            }
            return;
        }

        // 2. DETAILED ANOMALY ALERT VIEW (auto-switched on alert or preview)
        const isRed = alertObj.severity === 'red';
        const aCol = isRed ? COL.red : COL.amber;
        const isTireAlert = alertObj.id === 'tpms' || alertObj.id === 'tpms_temp' ||
            alertObj.id === 'tpms_leak' || alertObj.id === 'tpms_imbalance';

        if (isTireAlert) {
            paintWingContrastBackdrop(cv, midX, 250, isRed ? [239, 68, 68] : [255, 179, 71], 38);
            const tpMap = alertObj.previewTpms || tel.tpms || {};
            drawTopDownCarTpms(cv, {
                midX,
                topCarY: 104,
                tpMap,
                units,
                severityFn: cornerSeverity,
                isTempOnlyFn,
            });
            this._paintRightAlertBanner(cv, alertObj, { baselineY: 366 });
            if (alertObj.detail) {
                const dFit = fitTextLine(cv, tr(alertObj.detail), 372, [22, 20, 18], 'bold');
                drawTextOutline(cv, dFit.text, midX, 412, dFit.size, COL.white, { font: 'bold', align: 'center' });
            }
            drawTextOutline(cv, tr('Press BC to dismiss'), midX, 447, 17, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        // Non-TPMS Detailed Alert (Gearbox Oil Hot/Critical, 12V Battery Low/Critical)
        paintWingContrastBackdrop(cv, midX, 255, isRed ? [239, 68, 68] : [255, 179, 71], 44);
        this._paintRightAlertBanner(cv, alertObj, { baselineY: 118 });
        const heroTxt = alertObj.heroVal || tr(alertObj.label) || '--';
        const heroFit = fitTextLine(cv, heroTxt, 340, [82, 70, 58], 'num');
        drawTextOutline(cv, heroFit.text, midX, 224, heroFit.size, aCol, { font: 'num', align: 'center' });

        if (alertObj.detail) {
            const dFit = fitTextLine(cv, tr(alertObj.detail), 360, [22, 20, 18], 'bold');
            drawTextOutline(cv, dFit.text, midX, 272, dFit.size, COL.white, { font: 'bold', align: 'center' });
        }
        if (alertObj.advice) {
            const advFit = fitTextLine(cv, tr(alertObj.advice), 360, [20, 18, 16], 'label');
            drawTextOutline(cv, advFit.text, midX, 304, advFit.size, COL.softBlue, { font: 'label', align: 'center' });
        }

        cv.fillRect(36, 325, 352, 1, [0, 2, 6, 195]);
        cv.fillRect(36, 324, 352, 1, COL.divider);

        if (alertObj.id === 'gbox') {
            drawTextOutline(cv, tr('ENGINE OIL'), 46, 350, 15, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, formatTemp(tel.oilTempC, units).text, 46, 382, 26, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr('COOLANT'), 378, 350, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, formatTemp(tel.coolantTempC, units).text, 378, 382, 26, COL.white, { font: 'num', align: 'right' });
        } else {
            const vTxt = (typeof tel.v12 === 'number' && isFinite(tel.v12)) ? (tel.v12.toFixed(1) + ' V')
                : (alertObj.id === 'v12' && alertObj.heroVal ? alertObj.heroVal : '-- V');
            const sTxt = (typeof tel.soc12 === 'number' && isFinite(tel.soc12)) ? (Math.round(tel.soc12) + '%')
                : (alertObj.id === 'soc12' && alertObj.heroVal ? alertObj.heroVal : '--%');
            drawTextOutline(cv, tr('12V VOLTS'), 46, 350, 15, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, vTxt, 46, 382, 26, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr('12V CHARGE'), 378, 350, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, sTxt, 378, 382, 26, COL.white, { font: 'num', align: 'right' });
        }

        drawTextOutline(cv, tr('Press BC to dismiss'), midX, 424, 17, COL.tagGray, { font: 'label', align: 'center' });
    }

    /**
     * Right-Wing Plug-In Charging Widget (auto-opens on charge, BC-cyclable to Media/Trip):
     *   - Drops all redundant items (progress bar, kW/A speed, current SoC/range, charging target, partial session kWh)
     *   - Ultra-legible enlarged EST. FINISH clock (`92px` / `104px`) + remaining duration (`32px` / `36px`)
     *   - Keeps only live non-redundant HV sensors (`HV PACK` V + `BATT TEMP`) below a subtle divider (`ry <= 402`,
     *     world `y <= 490`, leaving 60px clearance above BMW's stock `19 mi  21 mi` range text at `world y = 550`).
     */
    _paintRightCharging(cv, chg, t, units) {
        cv.clear(COL.clear);
        const c = chg || {};
        const midX = 206;
        const leftX = 52;
        const rightX = 360;

        paintRadialGlow(cv, midX, 232, 172, [56, 178, 246], 38);
        const hdr = c.preconActive
            ? tr('CHARGING  -  PRECOND')
            : (c.plugLocked ? tr('CHARGING  -  LOCKED') : tr('CHARGING'));
        drawTextBoldShadow(cv, hdr, midX, 108, 20, COL.cyan, { font: 'bold', align: 'center' });
        cv.fillRect(62, 124, 288, 2, [0, 2, 6, 195]);
        cv.fillRect(62, 122, 288, 2, COL.divider);

        const cards = [];
        if (t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) {
            cards.push({
                label: tr('HV PACK'),
                val: Math.round(t.hvVolts) + ' V',
                col: COL.white,
            });
        }
        if (t && typeof t.battTempC === 'number' && isFinite(t.battTempC)) {
            const btCol = t.battTempC < 10 ? COL.icyBlue : (t.battTempC >= 42 ? COL.amber : COL.white);
            cards.push({
                label: tr('BATT TEMP'),
                val: formatTemp(t.battTempC, units).text,
                col: btCol,
            });
        }

        const finStr = c.finishTimeText || '--:--';
        const remLabel = c.remainText
            ? (getLanguage() === 'zh-CN' ? ('\u5269\u4f59 ' + c.remainText) : (c.remainText + ' ' + tr('remaining')))
            : tr('Plugged in');

        if (!cards.length) {
            drawTextBoldShadow(cv, tr('EST. FINISH'), midX, 178, 20, COL.tagGray, { font: 'bold', align: 'center' });
            drawTextBoldShadow(cv, finStr, midX, 280, 104, COL.white, { font: 'num', align: 'center' });
            drawTextBoldShadow(cv, remLabel, midX, 334, 36, COL.icyBlue, { font: 'bold', align: 'center' });
            return;
        }

        drawTextBoldShadow(cv, tr('EST. FINISH'), midX, 156, 18, COL.tagGray, { font: 'bold', align: 'center' });
        drawTextBoldShadow(cv, finStr, midX, 248, 92, COL.white, { font: 'num', align: 'center' });
        drawTextBoldShadow(cv, remLabel, midX, 294, 32, COL.icyBlue, { font: 'bold', align: 'center' });

        cv.fillRect(leftX + 12, 319, rightX - leftX - 24, 1, [0, 2, 6, 195]);
        cv.fillRect(leftX + 12, 318, rightX - leftX - 24, 1, COL.divider);

        if (cards.length === 1) {
            drawTextBoldShadow(cv, cards[0].label, midX, 356, 17, COL.tagBlue, { font: 'bold', align: 'center' });
            drawTextBoldShadow(cv, cards[0].val, midX, 398, 36, cards[0].col, { font: 'num', align: 'center' });
        } else {
            drawTextBoldShadow(cv, cards[0].label, leftX, 356, 17, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextBoldShadow(cv, cards[0].val, leftX, 398, 34, cards[0].col, { font: 'num', align: 'left' });
            drawTextBoldShadow(cv, cards[1].label, rightX, 356, 17, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextBoldShadow(cv, cards[1].val, rightX, 398, 34, cards[1].col, { font: 'num', align: 'right' });
        }
    }

    /**
     * Dedicated HUD Lead-Car Headway badge (`120x41`) right above BMW's green ACC car:
     *   - Row 1: crisp rear-car outline + perspective headway bars + headway timer (`1.8s`, or distance below 12 km/h)
     *   - Row 2: physical following distance (`118 ft` / `36 m`) + optional closing/opening delta (`-6 mph`)
     */
    _paintHudHeadway(cv, lead, units, mode) {
        cv.clear(COL.clear);
        const p = formatLeadHeadwayParts(lead, units, mode);
        if (!p) return;

        const rx = cv.w - 3;
        const mainW = drawTextOutline(cv, p.primaryStr, rx, 20, 22, p.primaryCol, { font: 'num', align: 'right' });

        // Crisp rear-car outline (hollow rear window + tires) + 2 tapered perspective headway bars
        const icX = Math.max(2, Math.round(rx - mainW - 24));
        const carRoof = [[icX + 4, 2], [icX + 14, 2], [icX + 17, 7], [icX + 1, 7], [icX + 4, 2]];
        cv.polyline(carRoof, 3.0, COL.outline);
        cv.fillRect(icX, 6, 18, 6, COL.outline);
        cv.polyline(carRoof, 1.5, p.primaryCol);
        cv.fillRect(icX + 1, 7, 16, 4, p.primaryCol);
        // Rear window dark cutout + two tire ticks
        cv.convex([[icX + 5, 3.5], [icX + 13, 3.5], [icX + 14.5, 6.5], [icX + 3.5, 6.5]], COL.outline);
        cv.fillRect(icX + 1, 11, 3, 2, p.primaryCol);
        cv.fillRect(icX + 14, 11, 3, 2, p.primaryCol);
        // Perspective headway range bars below rear bumper
        cv.fillRect(icX + 2, 14, 14, 3, COL.outline);
        cv.fillRect(icX + 3, 15, 12, 1.6, p.primaryCol);
        cv.fillRect(icX, 18, 18, 3, COL.outline);
        cv.fillRect(icX + 1, 19, 16, 1.6, p.primaryCol);

        if (p.deltaStr && p.secDistStr) {
            const dW = drawTextOutline(cv, p.deltaStr, rx, 36, 13, p.deltaCol, { font: 'bold', align: 'right' });
            drawTextOutline(cv, p.secDistStr, rx - dW - 6, 36, 13, COL.softBlue, { font: 'bold', align: 'right' });
        } else if (p.secDistStr) {
            drawTextOutline(cv, p.secDistStr, rx, 36, 13, COL.softBlue, { font: 'bold', align: 'right' });
        } else if (p.deltaStr) {
            drawTextOutline(cv, p.deltaStr, rx, 36, 13, p.deltaCol, { font: 'bold', align: 'right' });
        }
    }

    _paintHud(cv, lineModes, hero, heroCol, heroUnitCol, subText, subCol, subBolt, gearStr, t, profile, units, fg, brakeLit, brakeHold, alertObj, compactBelowRoad, headwayShown, iceChargeKw) {
        cv.clear(COL.clear); // Borderless 3-line black-outlined text (strictly y=100..200 <= 202 ACC)
        const modes = Array.isArray(lineModes) ? lineModes.slice(0, 3) : ['efficiency_gear', 'power', 'brake'];
        // Always use one uniform, non-jumping layout below hud_road (py >= 38) and strictly left of hud_headway
        // (local x <= 144 < 148 on Rows 1-2; Row 3 sits cleanly below hud_headway at py=82..97).
        const baselines = [56, 72, 95];
        const socStr = (typeof t.soc === 'number' && isFinite(t.soc)) ? ('SOC ' + Math.round(t.soc) + '%') : 'SOC --%';
        const socCol = (typeof t.soc === 'number' && t.soc <= 10) ? COL.red : ((typeof t.soc === 'number' && t.soc <= 20) ? COL.amber : COL.white);
        const oilStr = tr('OIL') + ' ' + formatTemp(t.oilTempC, units).text;
        const coolStr = tr('CL') + ' ' + formatTemp(t.coolantTempC, units).text;
        const tempCol = profile.isCold ? COL.icyBlue : COL.softBlue;

        for (let idx = 0; idx < 3; idx++) {
            const by = baselines[idx];
            const m = modes[idx] || 'off';
            const rowMaxW = idx <= 1 ? 138 : (cv.w - 12);
            // Never let a passive alert overwrite Line 3 while the driver is actively pressing the brake!
            const rawHudAlert = alertObj && (alertObj.hudText || alertObj.label);
            const hudAlertTxt = rawHudAlert ? tr(rawHudAlert) : '';
            if (idx === 2 && hudAlertTxt && !(m === 'brake' && brakeLit > 0)) {
                const aCol = alertObj.severity === 'red' ? COL.red : COL.amber;
                const hFit = fitTextLine(cv, hudAlertTxt, cv.w - 10, [16, 15, 14], 'bold');
                drawTextOutline(cv, hFit.text, 6, by, hFit.size, aCol, { font: 'bold', align: 'left' });
                continue;
            }
            if (m === 'off') continue;
            if (m === 'efficiency_gear' || m === 'efficiency') {
                const nSize = idx === 0 ? 23 : 17;
                const uLen = String(hero.unit || '').length;
                const uSize = uLen >= 8 ? 10 : (uLen >= 6 ? 12 : 14);
                if (hero.bolt) {
                    const bH = idx === 0 ? 17 : 13;
                    const bPad = boltWidth(bH) + 3;
                    const vW = cv.textWidth(String(hero.value || ''), nSize, { font: 'num' });
                    const rx = Math.max(55, 6 + bPad + Math.ceil(vW));
                    drawLightningBolt(cv, Math.max(4, Math.round(rx - vW - bPad)), by - bH + 1, heroCol, bH);
                    drawTextOutline(cv, hero.value, rx, by, nSize, heroCol, { font: 'num', align: 'right' });
                    drawTextOutline(cv, hero.unit, rx + 5, by - 1, uSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
                } else {
                    // Fixed non-shifting horizontal anchors wide enough for 2-digit '34.6' and strictly clear of hud_headway (x < 148)
                    const valRightX = 55;
                    const unitX = 59;
                    const gearX = 113;
                    drawTextOutline(cv, hero.value, valRightX, by, nSize, heroCol, { font: 'num', align: 'right' });
                    drawTextOutline(cv, hero.unit, unitX, by - 1, uSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
                    if (m === 'efficiency_gear' && gearStr) {
                        const gSize = idx === 0 ? 21 : 16;
                        drawTextOutline(cv, gearStr, gearX, by, gSize, COL.white, { font: 'bold', align: 'left' });
                    }
                }
            } else if (m === 'power_gear') {
                const sz = idx === 0 ? 18 : 15;
                const gx = 113;
                const bH = 13;
                const bPad = subBolt ? (boltWidth(bH) + 3) : 0;
                const sFit = fitTextLine(cv, subText, Math.max(40, gx - 10 - bPad), [sz, Math.max(13, sz - 2), Math.max(11, sz - 4)], 'bold');
                if (subBolt) {
                    drawLightningBolt(cv, 6, by - bH + 1, subCol, bH);
                    drawTextOutline(cv, sFit.text, 6 + bPad, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, 6, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                }
                if (gearStr) {
                    drawTextOutline(cv, gearStr, gx, by, idx === 0 ? 20 : 16, COL.white, { font: 'bold', align: 'left' });
                }
            } else if (m === 'power') {
                const sz = idx === 0 ? 18 : 15;
                const bH = 13;
                const bPad = subBolt ? (boltWidth(bH) + 3) : 0;
                const sFit = fitTextLine(cv, subText, Math.max(40, rowMaxW - bPad), [sz, Math.max(13, sz - 1), Math.max(12, sz - 2), Math.max(11, sz - 3)], 'bold');
                if (subBolt) {
                    drawLightningBolt(cv, 6, by - bH + 1, subCol, bH);
                    drawTextOutline(cv, sFit.text, 6 + bPad, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, 6, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                }
            } else if (m === 'gear') {
                if (gearStr) {
                    const sz = idx === 0 ? 21 : 16;
                    drawTextOutline(cv, gearStr, 6, by, sz, COL.white, { font: 'bold', align: 'left' });
                }
            } else if (m === 'soc') {
                const sz = idx === 0 ? 19 : 16;
                drawTextOutline(cv, socStr, 6, by, sz, socCol, { font: 'bold', align: 'left' });
            } else if (m === 'soc12') {
                const s12Str = (typeof t.soc12 === 'number' && isFinite(t.soc12)) ? ('12V ' + Math.round(t.soc12) + '%') : '12V --%';
                const s12Col = (typeof t.soc12 === 'number' && t.soc12 < 40) ? COL.red : ((typeof t.soc12 === 'number' && t.soc12 < 55) ? COL.amber : COL.white);
                const sz = idx === 0 ? 19 : 16;
                drawTextOutline(cv, s12Str, 6, by, sz, s12Col, { font: 'bold', align: 'left' });
            } else if (m === 'headway') {
                const hp = formatLeadHeadwayParts(t.leadVehicle, units, 'full');
                if (hp) {
                    const hwTxt = hp.primaryStr + (hp.secDistStr ? ('  ' + hp.secDistStr) : '') + (hp.deltaStr ? ('  ' + hp.deltaStr) : '');
                    const hFit = fitTextLine(cv, hwTxt, rowMaxW, [16, 14, 13], 'bold');
                    drawTextOutline(cv, hFit.text, 6, by, hFit.size, hp.primaryCol, { font: 'bold', align: 'left' });
                }
            } else if (m === 'soc_oil') {
                const f = fitTextLine(cv, socStr + '  ' + oilStr, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, COL.softBlue, { font: 'bold', align: 'left' });
            } else if (m === 'temps') {
                const f = fitTextLine(cv, oilStr + '  ' + coolStr, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, tempCol, { font: 'bold', align: 'left' });
            } else if (m === 'brake') {
                const hSegs = 12;
                const stepX = 14;
                const segH = 6;
                const segY = by - 9;
                if (brakeLit > 0) {
                    const hLit = brakeHold ? 1 : clamp(Math.round((fg / 0.55) * hSegs), 1, hSegs);
                    // Grow RIGHT-to-LEFT (amber -> orange -> red), matching instrument cluster _paintBrakeRail
                    for (let i = 0; i < hSegs; i++) {
                        const sx = 6 + i * stepX;
                        const fromRight = hSegs - 1 - i;
                        const sc = fromRight < hLit
                            ? (fromRight >= 8 ? COL.red : (fromRight >= 4 ? COL.orange : COL.amber))
                            : COL.mapRailDim;
                        cv.fillRect(sx - 1, segY - 1, stepX - 1, segH + 2, COL.outline);
                        cv.fillRect(sx, segY, stepX - 3, segH, sc);
                    }
                    if (!brakeHold && fg > 0.02) {
                        const hasBar = typeof t.brakeBar === 'number' && isFinite(t.brakeBar) && t.brakeBar >= 1.5;
                        const bStr = hasBar ? (Math.round(t.brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
                        drawTextOutline(cv, bStr, 6 + hSegs * stepX + 4, by, 14, fg >= 0.36 ? COL.red : COL.amber, { font: 'bold', align: 'left' });
                    }
                } else if (typeof iceChargeKw === 'number' && isFinite(iceChargeKw) && iceChargeKw > 0) {
                    const hChgLit = clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * hSegs), 1, hSegs);
                    // Grow LEFT-to-RIGHT in cyan, matching instrument cluster _paintBrakeRail
                    for (let i = 0; i < hSegs; i++) {
                        const sx = 6 + i * stepX;
                        const sc = i < hChgLit ? COL.cyan : COL.mapRailDim;
                        cv.fillRect(sx - 1, segY - 1, stepX - 1, segH + 2, COL.outline);
                        cv.fillRect(sx, segY, stepX - 3, segH, sc);
                    }
                    const boltX = 6 + hSegs * stepX + 3;
                    drawLightningBolt(cv, boltX, by - 12, COL.cyan, 13);
                    drawTextOutline(cv, '+' + iceChargeKw.toFixed(1) + ' kW', boltX + 11, by, 14, COL.cyan, { font: 'bold', align: 'left' });
                }
            }
        }
    }

    _paintMapLeft(cv, t, units, mode, coldOilC) {
        cv.clear(COL.clear);
        const oil = formatTemp(t.oilTempC, units);
        const isColdOil = typeof t.oilTempC === 'number' && t.oilTempC < coldOilC;
        const isHotOil = typeof t.oilTempC === 'number' && t.oilTempC >= 118;
        const colOil = isColdOil ? COL.icyBlue : (isHotOil ? COL.amber : COL.white);
        const oilTag = tr('OIL');
        const oilTagW = drawTextOutline(cv, oilTag, 4, 27, 18, COL.tagBlue, { font: 'bold', align: 'left' });
        drawTextOutline(cv, oil.text, Math.max(50, Math.ceil(4 + oilTagW + 6)), 28, 24, colOil, { font: 'bold', align: 'left' });

        if (mode === 'oil_gbx') {
            const gbx = formatTemp(t.gearboxOilC, units);
            const colGbx = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= 105) ? COL.amber : COL.white;
            const gbxTag = tr('GBX');
            const gbxTagW = drawTextOutline(cv, gbxTag, 4, 58, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, gbx.text, Math.max(50, Math.ceil(4 + gbxTagW + 6)), 59, 24, colGbx, { font: 'bold', align: 'left' });
        } else {
            const cool = formatTemp(t.coolantTempC, units);
            const colCool = (typeof t.coolantTempC === 'number' && t.coolantTempC >= 108) ? COL.red : COL.white;
            const clTag = tr('CL');
            const clTagW = drawTextOutline(cv, clTag, 4, 58, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, cool.text, Math.max(50, Math.ceil(4 + clTagW + 6)), 59, 24, colCool, { font: 'bold', align: 'left' });
        }
    }

    _paintMapRight(cv, gearStr, t, units, cornerRightMode, showBrakeRail, showBrakeNum, fg, litCount, absActive, alertObj, iceChargeKw) {
        cv.clear(COL.clear);

        const rawMapAlert = alertObj && (alertObj.hudText || alertObj.label);
        const mapAlertTxt = rawMapAlert ? tr(rawMapAlert) : '';
        if (mapAlertTxt && !(showBrakeRail && litCount > 0)) {
            const aCol = alertObj.severity === 'red' ? COL.red : COL.amber;
            const mFit = fitTextLine(cv, mapAlertTxt, cv.w - 10, [18, 16, 14], 'bold');
            drawTextOutline(cv, mFit.text, cv.w - 6, 21, mFit.size, aCol, { font: 'bold', align: 'right' });
        } else if (showBrakeRail) {
            const segN = 14;
            const mLit = litCount > 0
                ? (litCount === 1 && fg <= 0.02 ? 1 : clamp(Math.round((fg / 0.55) * segN), 1, segN))
                : 0;
            const mChgLit = (mLit === 0 && typeof iceChargeKw === 'number' && isFinite(iceChargeKw) && iceChargeKw > 0)
                ? clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * segN), 1, segN)
                : 0;
            const rightX = cv.w - 6;
            for (let i = 0; i < segN; i++) {
                const sx = rightX - (i + 1) * 10 + 3;
                let sc = COL.mapRailDim;
                if (i < mLit) {
                    sc = i >= 9 ? COL.red : (i >= 4 ? COL.orange : COL.amber);
                } else if (mChgLit > 0 && (segN - 1 - i) < mChgLit) {
                    sc = COL.cyan;
                }
                cv.fillRect(sx - 1, 9, 9, 10, COL.outline);
                cv.fillRect(sx, 10, 7, 8, sc);
            }
            if (litCount > 0 && showBrakeNum) {
                const hasBar = typeof t.brakeBar === 'number' && isFinite(t.brakeBar) && t.brakeBar >= 1.5;
                const valStr = hasBar ? (Math.round(t.brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
                const lbl = (absActive ? 'ABS ' : '') + valStr;
                const bCol = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
                drawTextOutline(cv, lbl, rightX - segN * 10 - 6, 20, 16, bCol, { font: 'bold', align: 'right' });
            } else if (mChgLit > 0 && showBrakeNum) {
                const chgStr = '+' + iceChargeKw.toFixed(1) + ' kW';
                const txRight = rightX - segN * 10 - 6;
                const tw = drawTextOutline(cv, chgStr, txRight, 20, 15, COL.cyan, { font: 'bold', align: 'right' });
                drawLightningBolt(cv, Math.max(2, Math.round(txRight - tw - 11)), 8, COL.cyan, 13);
            }
        }

        if (gearStr) {
            drawTextOutline(cv, gearStr, 84, 60, 28, COL.white, { font: 'bold', align: 'right' });
        }

        if (cornerRightMode !== 'off') {
            const m = formatCornerRightMetric(t, units, cornerRightMode);
            const valX = cv.w - 6;
            const valW = drawTextOutline(cv, m.valText, valX, 60, 28, m.col, { font: 'num', align: 'right' });
            drawTextOutline(cv, m.tag, valX - valW - 6, 58, 18, COL.tagGray, { font: 'bold', align: 'right' });
        }
    }

    _dropSpeedGpu() {
        const g = this._speedGpu;
        if (!g) return;
        this._speedGpu = null;
        if (this.cr && typeof this.cr.drop === 'function') {
            if (g.textRef) this.cr.drop(g.textRef);
            if (g.shadowRef) this.cr.drop(g.shadowRef);
            if (g.fontRef) this.cr.drop(g.fontRef);
            if (g.shadowFontRef) this.cr.drop(g.shadowFontRef);
        }
    }

    _setSpeedGpuVisible(vis) {
        const g = this._speedGpu;
        if (!g || g.visible === Boolean(vis)) return;
        g.visible = Boolean(vis);
        if (this.cr && typeof this.cr.set === 'function') {
            if (g.shadowRef) this.cr.set(g.shadowRef, { visible: g.visible });
            if (g.textRef) this.cr.set(g.textRef, { visible: g.visible });
        }
    }

    _syncSpeedGpu(spRect, valStr, effFontSz, fontStyleOpt, digitY, alignOpt, digitBoxW) {
        if (!this.cr || !this.crTexts ||
            typeof this.cr.font !== 'function' ||
            typeof this.cr.text !== 'function' ||
            typeof this.cr.setText !== 'function') {
            return false;
        }
        const fKey = speedFontKey(fontStyleOpt);
        const alignMode = alignOpt === 'right' ? 'right' : 'center';
        const fontKey = fKey + '|' + effFontSz + '|' + alignMode;
        const txt = String(valStr !== undefined ? valStr : '--');
        const tw = (typeof digitBoxW === 'number' && digitBoxW >= 32) ? digitBoxW : spRect.w;

        if (!this._speedGpu || this._speedGpu.fontKey !== fontKey) {
            this._dropSpeedGpu();
            const atlas = buildSpeedGlyphAtlas(fKey, effFontSz);
            if (!atlas) return false;
            const fontRef = this.cr.font({
                target: 'panel',
                w: atlas.w,
                h: atlas.h,
                pixels: atlas.pixels,
                line: atlas.line,
                glyphs: atlas.glyphs,
            });
            if (!fontRef) return false;
            const shadowFontRef = this.cr.font({
                target: 'panel',
                w: atlas.w,
                h: atlas.h,
                pixels: atlas.shadowPixels || atlas.pixels,
                line: atlas.line,
                glyphs: atlas.shadowGlyphs || atlas.glyphs,
            });
            if (!shadowFontRef) {
                if (typeof this.cr.drop === 'function') this.cr.drop(fontRef);
                return false;
            }
            const tx = spRect.x;
            const ty = spRect.y + (digitY - atlas.baselineY);
            const th = atlas.line + 4;
            const shadowRef = this.cr.text({
                target: 'panel',
                klass: 'overlay',
                z: 12,
                x: tx + 2,
                y: ty + 3,
                w: tw,
                h: th,
                font: shadowFontRef,
                max: 6,
                align: alignMode,
                size: atlas.line,
                color: [0, 0, 0, 0.96],
                visible: true,
                contend: false,
                text: txt,
            });
            const textRef = this.cr.text({
                target: 'panel',
                klass: 'overlay',
                z: 13,
                x: tx,
                y: ty,
                w: tw,
                h: th,
                font: fontRef,
                max: 6,
                align: alignMode,
                size: atlas.line,
                color: [1, 1, 1, 1],
                visible: true,
                contend: false,
                text: txt,
            });
            if (!shadowRef || !textRef) {
                if (textRef && typeof this.cr.drop === 'function') this.cr.drop(textRef);
                if (shadowRef && typeof this.cr.drop === 'function') this.cr.drop(shadowRef);
                if (typeof this.cr.drop === 'function') this.cr.drop(fontRef);
                if (typeof this.cr.drop === 'function') this.cr.drop(shadowFontRef);
                return false;
            }
            this._speedGpu = {
                fontKey,
                fontRef,
                shadowFontRef,
                shadowRef,
                textRef,
                atlas,
                x: tx,
                y: ty,
                w: tw,
                h: th,
                text: txt,
                visible: true,
            };
            return true;
        }

        const g = this._speedGpu;
        const tx = spRect.x;
        const ty = spRect.y + (digitY - g.atlas.baselineY);
        const th = g.atlas.line + 4;
        if (g.x !== tx || g.y !== ty || g.w !== tw || g.h !== th) {
            g.x = tx;
            g.y = ty;
            g.w = tw;
            g.h = th;
            this.cr.set(g.shadowRef, { x: tx + 2, y: ty + 3, w: tw, h: th });
            this.cr.set(g.textRef, { x: tx, y: ty, w: tw, h: th });
        }
        this._setSpeedGpuVisible(true);
        if (g.text !== txt) {
            g.text = txt;
            this.cr.setText(g.shadowRef, txt);
            this.cr.setText(g.textRef, txt);
        }
        return true;
    }

    renderSpeedFast(speedKmh, units, settingsObj) {
        const ctx = this._lastSpeedCtx;
        if (!ctx || !ctx.show || !this.lastSummary || !this.lastSummary.panelAllowed) return false;
        const s = settingsObj || {};
        if (s.enabled === false) return false;
        const spdFmt = formatSpeed(speedKmh, units, s.speedDisplayOffset);
        if (spdFmt.value === ctx.valStr) return false;
        ctx.valStr = spdFmt.value;

        if (ctx.gpuTextOn && this._speedGpu && this.cr && typeof this.cr.setText === 'function') {
            this._speedGpu.text = spdFmt.value;
            this.cr.setText(this._speedGpu.shadowRef, spdFmt.value);
            this.cr.setText(this._speedGpu.textRef, spdFmt.value);
            return true;
        }

        const lSpd = this.layers.speed;
        if (!lSpd) return false;
        this._paintClusterSpeed(
            lSpd.cv, spdFmt, ctx.showUnit, ctx.effFontSz,
            ctx.speedPlate, ctx.speedFontStyle, false
        );
        lSpd._renderedKey = [
            spdFmt.value, spdFmt.unit, ctx.effFontSz, ctx.speedFontStyle,
            ctx.showUnit ? 1 : 0, ctx.speedPlate, lSpd.rect.w, lSpd.rect.h,
        ].join('|');
        this._upload('speed');
        return true;
    }

    _paintClusterSpeed(cv, spd, showUnit, fontSizeOpt, plateOpt, fontStyleOpt, skipDigits) {
        cv.clear(COL.clear);
        const plateStyle = resolvePlateStyle(plateOpt, 'none');
        if (plateStyle !== 'none') {
            paintNaturalGlassPlate(cv, 18, { style: plateStyle });
        }
        const plateOn = plateStyle !== 'none' && plateStyle !== 'outline_only';
        const isOem = (fontStyleOpt === 'oem' || fontStyleOpt === 'num' || fontStyleOpt === 'bmw');
        const isBmw = fontStyleOpt === 'bmw';
        const fKey = speedFontKey(fontStyleOpt);
        const valStr = String(spd && spd.value !== undefined ? spd.value : '--');
        const unitStr = (showUnit !== false && spd && spd.unit) ? String(spd.unit) : '';
        const sz = clamp(Number(fontSizeOpt) || 84, 48, 112);
        const unitSz = clamp(Math.round(sz * 0.29), 18, 30);
        const digitY = Math.round(cv.h * 0.77);

        if (isBmw) {
            // drawn exactly over the stock KOMBI4 speed (see BMW_SPEED_GEOM); the rule slides
            // above the digits in Eco and below them in the other modes (this._speedRuleAnim).
            const L = bmwSpeedLayout(sz, this._speedRuleAnim, this._speedDigitDy);
            paintBmwSpeedRule(cv, L.ruleY, L.ruleX0, Math.min(cv.w, L.ruleX1), ruleColorFor(this._lastDriveMode));
            if (!skipDigits) {
                drawTextClean(cv, valStr, L.digitRight, L.digitY, sz, OEM.value, { font: fKey, align: 'right' });
            }
            if (unitStr) {
                // native cluster draws the km/h unit in a muted grey (KI_CURSPEED_UNIT), digits stay white
                drawTextClean(cv, unitStr, L.unitRight, L.unitY, L.unitSz, KI_SPEED_UNIT, { font: 'label', align: 'right' });
            }
        } else if (unitStr) {
            const padX = plateOn ? 16 : 10;
            const gap = Math.max(8, Math.round(sz * 0.11));
            const unitW = Math.ceil(cv.textWidth(unitStr, unitSz, { font: 'bold' }));
            const digitRightX = Math.max(48, cv.w - padX - unitW - gap);
            if (!skipDigits) {
                drawTextBoldShadow(cv, valStr, digitRightX, digitY, sz, COL.white, { font: fKey, align: 'right' });
            }
            const unitY = digitY - (isOem ? 0 : Math.round(sz * 0.05));
            drawTextBoldShadow(cv, unitStr, digitRightX + gap, unitY, unitSz, '#eef3f9', { font: 'bold', align: 'left' });
        } else if (!skipDigits) {
            drawTextBoldShadow(cv, valStr, Math.round(cv.w / 2), digitY, sz, COL.white, { font: fKey, align: 'center' });
        }
    }

    _paintClusterTurnCard(cv, guide, units, plateOpt, scaleOpt, alignOpt, textOffsetXOpt) {
        cv.clear(COL.clear);
        if (!guide) return false;

        const plateStyle = resolvePlateStyle(plateOpt, 'glass_light');
        const plateOn = plateStyle !== 'none' && plateStyle !== 'outline_only';
        const drawTxt = plateOn ? drawTextClean : drawTextOutline;
        const sc = clamp(Number(scaleOpt) || 1.0, 0.75, 1.45);
        const alignMode = (alignOpt === 'center' || alignOpt === 'left') ? alignOpt : 'auto_fit';
        const txtOff = clamp(Math.round(Number(textOffsetXOpt) || 0), -80, 80);

        const padX = Math.max(10, Math.round(14 * sc));
        const arrowSlotW = Math.round(52 * sc);
        const innerGap = Math.max(6, Math.round(10 * sc));

        const badge = guide.exitBadge ? String(guide.exitBadge).trim() : '';
        const badgeFont = Math.max(12, Math.round(16 * sc));
        const badgeH = Math.max(20, Math.round(26 * sc));
        const bw = badge ? measureExitBadge(cv, badge, badgeFont) : 0;
        const badgeGap = bw ? Math.max(6, Math.round(10 * sc)) : 0;

        const distStr = guide.dist ? String(guide.dist) : '--';
        const unitStr = guide.unit ? String(guide.unit) : '';
        const unitFont = Math.max(14, Math.round(20 * sc));
        const unitW = unitStr ? cv.textWidth(unitStr, unitFont, { font: 'bold' }) : 0;
        const unitGap = Math.max(4, Math.round(6 * sc));
        const unitReserve = unitStr ? (unitW + unitGap) : 0;

        const distSizes = [36, 30, 26, 22].map((v) => Math.max(15, Math.round(v * sc)));
        const roadSizes = [22, 19, 17, 15].map((v) => Math.max(12, Math.round(v * sc)));
        const maxFullTextW = Math.max(60, cv.w - padX * 2 - arrowSlotW - innerGap);
        const maxDistW = Math.max(40, maxFullTextW - (bw + badgeGap) - unitReserve);
        const dFit = fitTextLine(cv, distStr, maxDistW, distSizes, 'bold');

        const fallbackRoad = guide.kind === 'destination'
            ? tr('Destination')
            : ((guide.kind === 'turn' && guide.dir === 'STRAIGHT_ON') ? tr('Continue straight') : tr('Ahead'));
        const roadRaw = (guide.road && String(guide.road).trim()) ? String(guide.road).trim() : fallbackRoad;
        const rFit = fitTextLine(cv, roadRaw, maxFullTextW, roadSizes, 'bold');

        const dwEst = cv.textWidth(dFit.text, dFit.size, { font: 'bold' });
        const topRowW = dwEst + unitReserve + bw + badgeGap;
        const roadW = cv.textWidth(rFit.text, rFit.size, { font: 'bold' });
        const contentTextW = Math.max(topRowW, roadW);

        const boxW = alignMode === 'auto_fit'
            ? clamp(padX * 2 + arrowSlotW + innerGap + contentTextW + 8, Math.min(cv.w, Math.round(190 * sc)), cv.w)
            : cv.w;
        const boxX = Math.round((cv.w - boxW) / 2);

        if (plateStyle !== 'none') {
            paintNaturalGlassPlate(cv, Math.max(12, Math.round(18 * sc)), {
                style: plateStyle,
                box: { x: boxX, y: 0, w: boxW, h: cv.h },
            });
        }

        const arrowCx = boxX + padX + Math.round(arrowSlotW * 0.44);
        const arrowCy = Math.round(cv.h / 2);
        const arrowScale = Math.min(1.25, Math.max(0.62, (cv.h - Math.round(14 * sc)) / 96));
        drawArrow(cv, guide, arrowCx, arrowCy, arrowScale, [244, 248, 255, 255], [108, 126, 150, 225]);

        const rxBase = boxX + padX + arrowSlotW + innerGap;
        const rightEdge = boxX + boxW - padX;
        if (badge) {
            drawExitBadge(cv, badge, rightEdge - bw, Math.max(6, Math.round(14 * sc)), badgeH, badgeFont);
        }

        const distY = Math.round(cv.h * 0.46);
        const roadY = Math.round(cv.h * 0.80);

        if (alignMode === 'center') {
            const availEnd = rightEdge - (bw ? (bw + badgeGap) : 0);
            const zoneMid = Math.round((rxBase + rightEdge) / 2) + txtOff;
            const distBlockW = dwEst + unitReserve;
            const distStartX = clamp(
                Math.round((rxBase + availEnd) / 2 - distBlockW / 2) + txtOff,
                Math.max(4, boxX + 6),
                Math.max(4, availEnd - distBlockW)
            );
            const dw = drawTxt(cv, dFit.text, distStartX, distY, dFit.size, COL.white, { font: 'bold', align: 'left' });
            if (unitStr) {
                drawTxt(cv, unitStr, distStartX + dw + unitGap, distY - Math.max(1, Math.round(2 * sc)), unitFont, '#7dc4ff', { font: 'bold', align: 'left' });
            }
            const halfRoad = Math.round(roadW / 2);
            const roadCx = clamp(zoneMid, Math.max(4, rxBase - 16) + halfRoad, Math.max(Math.max(4, rxBase - 16) + halfRoad, rightEdge - halfRoad));
            drawTxt(cv, rFit.text, roadCx, roadY, rFit.size, '#dbe7f5', { font: 'bold', align: 'center' });
        } else {
            const rx = clamp(rxBase + txtOff, Math.max(4, boxX + arrowSlotW + 2), Math.max(Math.max(4, boxX + arrowSlotW + 2), rightEdge - 48));
            const dw = drawTxt(cv, dFit.text, rx, distY, dFit.size, COL.white, { font: 'bold', align: 'left' });
            if (unitStr) {
                drawTxt(cv, unitStr, rx + dw + unitGap, distY - Math.max(1, Math.round(2 * sc)), unitFont, '#7dc4ff', { font: 'bold', align: 'left' });
            }
            drawTxt(cv, rFit.text, rx, roadY, rFit.size, '#dbe7f5', { font: 'bold', align: 'left' });
        }
        return true;
    }

    _paintClusterEtaPill(cv, eta, units, plateOpt, scaleOpt) {
        cv.clear(COL.clear);
        if (!eta || (!eta.text && typeof eta.remainMeters !== 'number')) return false;
        if (this._oemStyle && getLanguage() !== 'zh-CN' && getLanguage() !== 'zh-TW') return this._paintClusterEtaOem(cv, eta, units, scaleOpt);

        const plateStyle = resolvePlateStyle(plateOpt, 'glass_light');
        const plateOn = plateStyle !== 'none' && plateStyle !== 'outline_only';
        if (plateStyle !== 'none') {
            const rad = Math.floor((cv.h - 6) / 2);
            paintNaturalGlassPlate(cv, rad, { style: plateStyle });
        }
        const drawTxt = plateOn ? drawTextClean : drawTextOutline;
        const sc = clamp(Number(scaleOpt) || 1.0, 0.75, 1.45);

        const lang = getLanguage();
        const isTw = lang === 'zh-TW';
        const isZh = lang === 'zh-CN' || isTw;
        const arriveWord = isTw ? '\u5230\u9054' : '\u5230\u8fbe';
        const hourWord = isTw ? '\u5c0f\u6642' : '\u5c0f\u65f6';
        const minLongWord = isTw ? '\u5206\u9418' : '\u5206\u949f';
        const etaPrefix = eta.text ? (isZh ? (eta.text + ' ' + arriveWord) : ('ETA ' + eta.text)) : '';
        const parts = [];
        if (typeof eta.remainSec === 'number' && isFinite(eta.remainSec) && eta.remainSec > 0) {
            const mins = Math.max(1, Math.round(eta.remainSec / 60));
            if (mins >= 60) {
                const h = Math.floor(mins / 60);
                const m = mins % 60;
                parts.push(isZh ? (h + hourWord + (m > 0 ? (m + '\u5206') : '')) : (h + 'h' + (m > 0 ? (' ' + m + 'm') : '')));
            } else {
                parts.push(isZh ? (mins + minLongWord) : (mins + ' min'));
            }
        }
        if (typeof eta.remainMeters === 'number' && isFinite(eta.remainMeters) && eta.remainMeters > 0) {
            if (units && units.distUnit === 'mi') {
                const mi = eta.remainMeters / 1609.344;
                parts.push((mi >= 10 ? mi.toFixed(0) : mi.toFixed(1)) + ' mi');
            } else if (eta.remainMeters >= 1000) {
                const km = eta.remainMeters / 1000;
                parts.push((km >= 10 ? km.toFixed(0) : km.toFixed(1)) + ' km');
            } else {
                parts.push(Math.round(eta.remainMeters) + ' m');
            }
        }
        const tailStr = parts.length ? ((etaPrefix ? '  |  ' : '') + parts.join('  |  ')) : '';
        const rawFull = etaPrefix + tailStr;
        if (!rawFull) return false;

        const etaSizes = [22, 20, 18, 16].map((v) => Math.max(12, Math.round(v * sc)));
        const fit = fitTextLine(cv, rawFull, Math.max(80, cv.w - Math.round(28 * sc)), etaSizes, 'bold');
        const baseY = Math.round(cv.h / 2 + fit.size * 0.35);
        if (etaPrefix && fit.text.indexOf(etaPrefix) === 0) {
            const fullW = cv.textWidth(fit.text, fit.size, { font: 'bold' });
            const startX = Math.max(10, Math.round((cv.w - fullW) / 2));
            const pw = drawTxt(cv, etaPrefix, startX, baseY, fit.size, '#5bc8ff', { font: 'bold', align: 'left' });
            const rem = fit.text.slice(etaPrefix.length);
            if (rem) drawTxt(cv, rem, startX + pw, baseY, fit.size, COL.white, { font: 'bold', align: 'left' });
        } else {
            drawTxt(cv, fit.text, Math.round(cv.w / 2), baseY, fit.size, COL.white, { font: 'bold', align: 'center' });
        }
        return true;
    }

    close() {
        this.centerMirror.clear();
        if (this.cr) {
            this.cr.close();
            this.cr = null;
        }
        this.connected = false;
        this.ready = false;
        this.hostConfigKey = '';
        this.userMapMode = 'fullview_dials';
        this.hostModeActive = 'native';
        this.crHostLayers = false;
        this.crHostMask = false;
        this.crHostCuts = 0;
        this.crRenderState = false;
        this.crTexts = false;
        this._speedGpu = null;
        this._lastSpeedCtx = null;
        this.hostingState = '';
        this.hostingReason = '';
        this.mapHostedInto = '';
        this.mapTargetState = '';
        this.mapTargetReason = '';
        this.mapSlotLocked = false;
        this._standbyRescueActive = false;
        this.standbyRescue = false;
        this.wazeStatus = null;
        this.bezelMaskMode = 'off';
        this.lastHudNavKey = '';
        this.lastHudRoadKey = '';
        this.lastRightWidgetKey = '';
        this.lastTurnCardKey = '';
        this.lastEtaPillKey = '';
        this.lastSpeedKey = '';
        this._turnCardHold = null;
        this._iceChgState = {};
        this._backdropCache = null;
        this.layers = {};
    }
}

module.exports = {
    formatEfficiencyStatus,
    OverlayRenderer,
    inspectClusterSlotConfig,
    changes,
    resolveCornerRightMode,
    formatLeadHeadwayParts,
    cabinHvacPalette,
    driveModeTheme,
    DRIVE_MODE_THEMES,
    bmwSpeedLayout,
    speedFontKey,
    BMW_SPEED_SCALE,
    BELOW_SPEED_BASE,
    GEAR_D_BASE,
    CABIN_TEMP_BASE,
    BRAKE_RAIL_BASE,
    CORNER_LEFT_BASE,
    CORNER_RIGHT_BASE,
    HV_SOC_GAUGE_BASE,
    RIGHT_WIDGET_BASE,
    SPEED_BASE,
    TURN_CARD_BASE,
    ETA_PILL_BASE,
    HUD_BASE,
    HUD_HEADWAY_BASE,
    HUD_ROAD_BASE,
    HUD_NAV_BASE,
    MAP_SPEED_RECT,
    MAP_LEFT_RECT,
    MAP_RIGHT_RECT,
    MAP_FALLBACK_RECT: MAP_RIGHT_RECT,
    CLUSTER_LAYER_NAMES,
    PANEL_ALL_LAYERS,
    MAP_LAYER_NAMES,
};
