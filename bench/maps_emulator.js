'use strict';
/**
 * bench/maps_emulator.js - the state behind the emulator's "Karten im Kombiinstrument" page (Robert
 * Nisipeanu's robertn_waze_cluster, upstream 0.11.4 = our 2.9.14, iDrive 7), as patchd and the render
 * keep it on the car: choices, ranges and defaults, what waits for a restart, and when a row is greyed.
 * It drives the emulator's map preview (colours, turn card, HUD box). Nothing here talks to a car.
 *
 *   view()          -> the page's state (JSON); view().can: which controls are enabled
 *   command(msg)    -> { ok, reason? }; msg: { cmd: 'set', key, value } | { cmd: 'patch' | 'unpatch', phone: 'cp' | 'aa' }
 *                      | { cmd: 'restart' } | { cmd: 'example' } | { cmd: 'hud-move', dir: 'left' | 'right' | 'up' | 'down' | 'centre' }
 *                      | { cmd: 'phone-connected' } | { cmd: 'capture' } | { cmd: 'save-logs' }
 */

const SHOW_ON = ['cluster', 'hud', 'both', 'off'];
/* 'phone' (from map app) needs a CarPlay layout at 1088x480; FullView (1632x720) has none, so it is not offered */
const TURN_CARD = ['off', 'bottom', 'top'];
const COLOURS = ['auto', 'day', 'night'];
const HUD_SIZE = { min: 30, max: 85, step: 5 };
const HUD_STANDARD = 57;             // what "Standard" (value 0, never chosen again once moved) looks like
const CARD_SIZE = { min: 75, max: 150, step: 5 };
const AA_DPI = { min: 150, max: 400, step: 10 };
const EXAMPLE_MS = 10000;
const CAPTURE_MS = 5 * 60000;
const HUD_W = 800, HUD_H = 480;

function initial() {
    return {
        showOn: 'cluster',
        ownSettings: false,
        hideBmwTurn: true,
        turnCard: 'top',
        cardSize: 100,
        hudKeep: false,
        hudSize: 0,
        hudX: 0,
        hudY: 0,
        colours: 'night',
        sameView: false,
        aaDpi: 180,
        aaHideCard: false,
    };
}
const state = initial();
/* what the phone apps' patches are to be (want) and what has run since the last restart (run) */
const want = { cp: true, aa: true };
const run = { cp: true, aa: true, sameView: false, aaDpi: 180, aaHideCard: false };
let exampleUntil = 0, captureUntil = 0, logs = [];

function inRange(v, r) {
    const n = Number(v);
    return typeof v !== 'boolean' && v !== '' && v !== null && Number.isFinite(n) && n >= r.min && n <= r.max && (n - r.min) % r.step === 0 ? n : null;
}
const bool = (v) => (typeof v === 'boolean' ? v : null);
const oneOf = (list) => (v) => (list.includes(v) ? v : null);

const SETTERS = {
    showOn: oneOf(SHOW_ON),
    ownSettings: bool,
    hideBmwTurn: bool,
    turnCard: oneOf(TURN_CARD),
    cardSize: (v) => inRange(v, CARD_SIZE),
    hudKeep: bool,
    hudSize: (v) => inRange(v, HUD_SIZE),
    colours: oneOf(COLOURS),
    sameView: bool,
    aaDpi: (v) => inRange(v, AA_DPI),
    aaHideCard: bool,
};

const aaDirty = () => want.aa && run.aa && (state.aaDpi !== run.aaDpi || state.aaHideCard !== run.aaHideCard);
function status(phone) {
    if (want[phone]) return run[phone] && !(phone === 'aa' && aaDirty()) ? 'patched' : 'patched-after-restart';
    return run[phone] ? 'removed-after-restart' : 'removed';
}

/** the HUD map's box in the 800x480 HUD; the render keeps it inside */
function hudBox() {
    const w = Math.round(HUD_W * (state.hudSize || HUD_STANDARD) / 100) & ~3, h = Math.round(w * 720 / 1632) & ~3;
    const mx = (HUD_W - w) / 2, my = (HUD_H - h) / 2;
    const cx = Math.max(-mx, Math.min(mx, state.hudX)), cy = Math.max(-my, Math.min(my, state.hudY));
    return { w, h, x: mx + cx, y: my + cy, roomL: mx + cx, roomR: mx - cx, roomU: my + cy, roomD: my - cy };
}

function can() {
    const onCluster = state.showOn === 'cluster' || state.showOn === 'both';
    const hud = state.showOn === 'hud' || state.showOn === 'both';
    return {
        showOn: true, ownSettings: true,
        hideBmwTurn: onCluster, turnCard: onCluster, cardSize: onCluster && state.turnCard !== 'off',
        example: onCluster && state.turnCard !== 'off',
        hudKeep: hud, hudSize: hud,
        /* the render reports the room from the middle, so these stay enabled at the HUD's edge: a press does nothing there */
        left: hud, right: hud, up: hud, down: hud,
        centre: hud && (state.hudX !== 0 || state.hudY !== 0),
        /* CarPlay: Patch only once the removal has taken effect; Android Auto: also while it still waits */
        patchCp: !want.cp && !run.cp, unpatchCp: want.cp,
        patchAa: !want.aa, unpatchAa: want.aa,
        /* until the restart the patch still runs in CarPlay */
        colours: run.cp, sameView: run.cp,
        aaDpi: want.aa, aaHideCard: want.aa,
    };
}

function view() {
    const now = Date.now();
    return Object.assign({}, state, {
        cp: status('cp'), aa: status('aa'),
        cpRunning: run.cp, aaRunning: run.aa,
        aaDpiPending: want.aa && state.aaDpi !== run.aaDpi,
        aaHideCardPending: want.aa && state.aaHideCard !== run.aaHideCard,
        sameViewPending: state.sameView !== run.sameView,
        restartPending: want.cp !== run.cp || want.aa !== run.aa || aaDirty(),
        hudBox: hudBox(),
        example: now < exampleUntil,
        capture: now < captureUntil,
        logs: logs.slice(),
        can: can(),
        choices: { showOn: SHOW_ON, turnCard: TURN_CARD, colours: COLOURS, hudSize: HUD_SIZE, cardSize: CARD_SIZE, aaDpi: AA_DPI },
    });
}

const refused = (reason) => ({ ok: false, reason });

function command(msg) {
    if (!msg || typeof msg !== 'object') return refused('no command');
    const c = can();
    if (msg.cmd === 'set') {
        if (typeof msg.key !== 'string' || !Object.prototype.hasOwnProperty.call(SETTERS, msg.key)) return refused('unknown setting ' + String(msg.key));
        const v = SETTERS[msg.key](msg.value);
        if (v === null) return refused('value not allowed for ' + msg.key);
        if (!c[msg.key]) return refused(msg.key + ' is greyed out now');
        state[msg.key] = v;
        if (msg.key === 'hudSize') { const b = hudBox(); state.hudX = b.x - (HUD_W - b.w) / 2; state.hudY = b.y - (HUD_H - b.h) / 2; }
        return { ok: true };
    }
    if (msg.cmd === 'patch' || msg.cmd === 'unpatch') {
        if (msg.phone !== 'cp' && msg.phone !== 'aa') return refused('phone must be cp or aa');
        if (!c[msg.cmd + (msg.phone === 'cp' ? 'Cp' : 'Aa')]) return refused(msg.cmd + ' is greyed out now');
        want[msg.phone] = msg.cmd === 'patch';
        return { ok: true };
    }
    if (msg.cmd === 'restart') {
        run.cp = want.cp; run.aa = want.aa;
        run.aaDpi = state.aaDpi; run.aaHideCard = state.aaHideCard; run.sameView = state.sameView;
        exampleUntil = 0; captureUntil = 0;
        return { ok: true };
    }
    if (msg.cmd === 'phone-connected') { run.sameView = state.sameView; return { ok: true }; }
    if (msg.cmd === 'example') {
        if (!c.example) return refused('turn card is off or the map is not on the cluster');
        exampleUntil = Date.now() + EXAMPLE_MS;
        return { ok: true };
    }
    if (msg.cmd === 'hud-move') {
        const d = Object.prototype.hasOwnProperty.call(MOVES, msg.dir) ? MOVES[msg.dir] : null;
        if (!d) return refused('dir must be left, right, up, down or centre');
        if (!c[msg.dir]) return refused(msg.dir === 'centre' ? 'the HUD map is in the middle already or off' : 'the HUD map is off');
        if (msg.dir === 'centre') { state.hudX = 0; state.hudY = 0; return { ok: true }; }
        const b = hudBox();
        state.hudX += d[0] < 0 ? -Math.min(10, b.roomL) : d[0] > 0 ? Math.min(10, b.roomR) : 0;
        state.hudY += d[1] < 0 ? -Math.min(10, b.roomU) : d[1] > 0 ? Math.min(10, b.roomD) : 0;
        return { ok: true };
    }
    if (msg.cmd === 'capture') { captureUntil = Date.now() < captureUntil ? 0 : Date.now() + CAPTURE_MS; return { ok: true }; }
    if (msg.cmd === 'save-logs') {
        logs = [{ t: Date.now(), kb: 840 + (logs.length * 37) % 300 }].concat(logs).slice(0, 5);
        return { ok: true };
    }
    return refused('unknown command ' + String(msg.cmd));
}
const MOVES = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1], centre: [0, 0] };

/** back to the defaults (tests) */
function reset() {
    Object.assign(state, initial());
    want.cp = want.aa = run.cp = run.aa = true;
    run.sameView = false; run.aaDpi = state.aaDpi; run.aaHideCard = false;
    exampleUntil = 0; captureUntil = 0; logs = [];
}

module.exports = { view, command, reset, EXAMPLE_MS, HUD_STANDARD };
