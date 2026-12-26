'use strict';
/**
 * bench/maps_emulator.js - the state behind the emulator's "Maps on cluster" page (Robert Nisipeanu's
 * robertn_waze_cluster 2.9.14 / upstream 0.11.4, iDrive 7), as patchd and the render would keep it.
 * It drives the emulator's map preview (colours, turn card, HUD box). Nothing here talks to a car.
 *
 *   view()          -> the page's state (JSON)
 *   command(msg)    -> { ok, reason? }; msg: { cmd: 'set', key, value } | { cmd: 'patch' | 'unpatch', phone: 'cp' | 'aa' }
 *                      | { cmd: 'example' } | { cmd: 'hud-move', dir: 'left' | 'right' | 'up' | 'down' | 'centre' }
 */

const SHOW_ON = ['cluster', 'hud', 'both', 'off'];
/* 'phone' (from map app) needs a CarPlay layout at 1088x480; FullView (1632x720) has none, so it is not offered */
const TURN_CARD = ['off', 'bottom', 'top'];
const COLOURS = ['auto', 'day', 'night'];
const HUD_SIZE = { min: 30, max: 85, step: 5 };
const CARD_SIZE = { min: 75, max: 150, step: 5 };
const AA_DPI = { min: 100, max: 220, step: 10 };
const EXAMPLE_MS = 10000;

const state = {
    showOn: 'cluster',
    ownSettings: false,
    hideBmwTurn: true,
    turnCard: 'top',
    cardSize: 100,
    hudKeep: false,
    hudSize: 55,
    hudX: 0,
    hudY: 0,
    cp: 'patched',
    aa: 'patched',
    colours: 'night',
    sameView: false,
    aaDpi: 160,
    aaHideCard: false,
    exampleUntil: 0,
    restartPending: false,
};

function inRange(v, r) {
    const n = Number(v);
    return Number.isFinite(n) && n >= r.min && n <= r.max && (n - r.min) % r.step === 0 ? n : null;
}

const SETTERS = {
    showOn: (v) => (SHOW_ON.includes(v) ? v : null),
    ownSettings: (v) => (typeof v === 'boolean' ? v : null),
    hideBmwTurn: (v) => (typeof v === 'boolean' ? v : null),
    turnCard: (v) => (TURN_CARD.includes(v) ? v : null),
    cardSize: (v) => inRange(v, CARD_SIZE),
    hudKeep: (v) => (typeof v === 'boolean' ? v : null),
    hudSize: (v) => inRange(v, HUD_SIZE),
    colours: (v) => (COLOURS.includes(v) ? v : null),
    sameView: (v) => (typeof v === 'boolean' ? v : null),
    aaDpi: (v) => inRange(v, AA_DPI),
    aaHideCard: (v) => (typeof v === 'boolean' ? v : null),
};

/* Android Auto's changes wait for a head-unit restart, as on the car */
const NEEDS_RESTART = ['aaDpi', 'aaHideCard'];

function view() {
    return Object.assign({}, state, {
        example: Date.now() < state.exampleUntil,
        choices: { showOn: SHOW_ON, turnCard: TURN_CARD, colours: COLOURS, hudSize: HUD_SIZE, cardSize: CARD_SIZE, aaDpi: AA_DPI },
    });
}

function command(msg) {
    if (!msg || typeof msg !== 'object') return { ok: false, reason: 'no command' };
    if (msg.cmd === 'set') {
        const set = SETTERS[msg.key];
        if (!set) return { ok: false, reason: 'unknown setting ' + String(msg.key) };
        const v = set(msg.value);
        if (v === null) return { ok: false, reason: 'value not allowed for ' + msg.key };
        state[msg.key] = v;
        if (NEEDS_RESTART.includes(msg.key)) state.restartPending = true;
        return { ok: true };
    }
    if (msg.cmd === 'patch' || msg.cmd === 'unpatch') {
        if (msg.phone !== 'cp' && msg.phone !== 'aa') return { ok: false, reason: 'phone must be cp or aa' };
        state[msg.phone] = msg.cmd === 'patch' ? 'patched-after-restart' : 'removed-after-restart';
        state.restartPending = true;
        return { ok: true };
    }
    if (msg.cmd === 'restart') {
        ['cp', 'aa'].forEach((k) => {
            if (state[k] === 'patched-after-restart') state[k] = 'patched';
            if (state[k] === 'removed-after-restart') state[k] = 'removed';
        });
        state.restartPending = false;
        return { ok: true };
    }
    if (msg.cmd === 'example') {
        if (state.turnCard === 'off') return { ok: false, reason: 'turn card is off' };
        state.exampleUntil = Date.now() + EXAMPLE_MS;
        return { ok: true };
    }
    if (msg.cmd === 'hud-move') {
        const d = { left: [-10, 0], right: [10, 0], up: [0, -10], down: [0, 10] }[msg.dir];
        if (msg.dir === 'centre') { state.hudX = 0; state.hudY = 0; return { ok: true }; }
        if (!d) return { ok: false, reason: 'dir must be left, right, up, down or centre' };
        state.hudX = Math.max(-200, Math.min(200, state.hudX + d[0]));
        state.hudY = Math.max(-120, Math.min(120, state.hudY + d[1]));
        return { ok: true };
    }
    return { ok: false, reason: 'unknown command ' + String(msg.cmd) };
}

module.exports = { view, command, EXAMPLE_MS };
