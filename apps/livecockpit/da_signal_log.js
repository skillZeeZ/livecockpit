'use strict';
/*
 * da_signal_log.js - records the car's raw driver-assistance display signals (ACC, DA+ steering wheel,
 * lane-change arrows, traffic light, ...) into <dataDir>/da-signals.log, so their values can be matched to
 * the KOMBI symbols after a drive (no laptop needed while driving).
 *
 * Only changes are written, one line each: "<ISO time> <signal> <JSON value>". A signal that changes often
 * is written at most every MIN_GAP_MS, its latest value always follows (trailing write), so no final state
 * is lost. The file rotates once at MAX_BYTES (da-signals.log.1), so a long drive cannot fill the disk.
 */
const fs = require('fs');
const path = require('path');

const FILE = 'da-signals.log';
const MAX_BYTES = 1024 * 1024;
const MIN_GAP_MS = 2000;

class DaSignalLog {
    constructor(o) {
        o = o || {};
        this.file = o.dir ? path.join(o.dir, FILE) : null;
        this.log = o.log || null;
        this.now = o.now || (() => Date.now());
        this.last = Object.create(null);     // signal -> { text, t }
        this.pending = Object.create(null);  // signal -> timer
        this.failed = false;
        if (this.file && o.header) this._write('# ' + o.header);
    }

    /* A new value for signal name (any JSON-able value). */
    note(name, value) {
        if (!this.file || this.failed) return;
        let text;
        try { text = JSON.stringify(value === undefined ? null : value); } catch (e) { text = String(value); }
        const prev = this.last[name];
        if (prev && prev.text === text) return;
        const now = this.now();
        if (prev && now - prev.t < MIN_GAP_MS) {
            // too soon: keep only the newest value and write it when the gap is over
            prev.next = text;
            if (!this.pending[name]) {
                this.pending[name] = setTimeout(() => {
                    this.pending[name] = null;
                    const p = this.last[name];
                    if (p && p.next !== undefined && p.next !== p.text) this._emit(name, p.next);
                    if (p) p.next = undefined;
                }, MIN_GAP_MS - (now - prev.t));
                if (this.pending[name] && typeof this.pending[name].unref === 'function') this.pending[name].unref();
            }
            return;
        }
        this._emit(name, text);
    }

    _emit(name, text) {
        this.last[name] = { text, t: this.now() };
        this._write(new Date(this.now()).toISOString() + ' ' + name + ' ' + text);
    }

    _write(line) {
        try {
            let sz = 0;
            try { sz = fs.statSync(this.file).size; } catch (e) { sz = 0; }
            if (sz > MAX_BYTES) {
                try { fs.renameSync(this.file, this.file + '.1'); } catch (e) { /* keep writing */ }
            }
            fs.appendFileSync(this.file, line + '\n');
        } catch (e) {
            this.failed = true;
            if (this.log && typeof this.log.warn === 'function') this.log.warn('da signal log: ' + (e.message || e));
        }
    }

    stop() {
        Object.keys(this.pending).forEach((k) => { if (this.pending[k]) clearTimeout(this.pending[k]); });
        this.pending = Object.create(null);
    }
}

/* The SOME/IP fields recorded: interface -> fields (all optional in app.json "signals"). */
const DA_SIGNALS = {
    'de.bmw.infotainment.fasus.FASuS': ['displayDriverAssistenceSystemLongitudinalGuidance'],
    'de.bmw.infotainment.displaydataserver.DisplayDataServer': ['functionalLibraryData'],
    'de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateralCoordinated':
        ['displaySteeringWheel', 'displayArrows', 'displayHooSymbol', 'displayLaneMarkings', 'displayStoppingFunction'],
    'de.bmw.dass.driverassistanceapplications.DisplayDriverAssistanceLateral': ['driverAssistanceDisplayLateral'],
    'de.bmw.dass.driverassistanceapplications.StatusDisplayXADAndSpeed': ['statusDisplayXAD', 'statusDisplaySpeed'],
    'de.bmw.dass.DisplayForesight': ['displayForesight'],
    'de.bmw.dass.StatusDriverAssistanceFunctions': ['statusForesight'],
    // 0.1.46: the newer display data (traffic light phase in xSpeedLimitAssist.vsliSign), the traffic sign
    // display's foresight (AMPEL_*), and below the front camera's own traffic light recognition (an event)
    'de.bmw.infotainment.displaydata.DisplayDataServer2': ['functionalLibraryData'],
    'de.bmw.dass.driverassistanceapplications.TrafficSignDisplayControl': ['displayForesight', 'displayDriverAssistanceLongitudinal'],
};

/* SOME/IP events recorded (app.json "_broadcasts"): interface -> events. */
const DA_EVENTS = {
    'de.bmw.environmentalmodel.TrafficLightRecognitionFrontCameraLegacy': ['RecognitionTrafficLightCamera'],
};

/* functionalLibraryData also carries speed and rpm (change all the time): keep its assistance parts only. */
const FLD_KEEP = ['activeCruiseControl', 'trafficJamAssist', 'xSpeedLimitAssist', 'statusLimiter', 'cruiseCtrlSpeedHUD',
    'ldmSym', 'ldmSymColor', 'pia', 'warnBrakeCoordinator', 'brakeAssist', 'system'];
/* DisplayDataServer2's version (other members; speed, gear, rpm and power left out the same way). */
const FLD2_KEEP = ['trafficJamAssist', 'warnBrakeCoordinator', 'xSpeedLimitAssist', 'ldmAccBars', 'ldmSetSpeed', 'ldmIconId',
    'ldmIconState', 'assistData', 'assistModeDisplay', 'ldmSymHaf', 'npiData', 'speedWarning'];
function pickFunctionalLibrary(v, keep) {
    if (!v || typeof v !== 'object') return v;
    const out = {};
    (keep || FLD_KEEP).forEach((k) => { if (v[k] !== undefined) out[k] = v[k]; });
    return out;
}

/*
 * DisplayDataServer.functionalLibraryData -> the symbol state of da_symbols.js (acc / steer / laneChange / lane).
 * Matched on a drive (2026-12-15): ACC bars STANDBY = grey, ACTIVE = green, PASSOVER while the driver
 * accelerates; steering wheel LDM_STW_GREY / GREEN (YELLOW / RED = hands-on warnings). The traffic light is
 * not in this field (left to a later drive's log).
 */
const ACC_OF = { LDM_STANDBY: 'ready', LDM_ACTIVE: 'active', LDM_PASSOVER: 'override', LDM_CRITICAL: 'warn' };
const STEER_OF = { LDM_STW_GREY: 'ready', LDM_STW_GREEN: 'active', LDM_STW_YELLOW: 'warn', LDM_STW_RED: 'critical' };
// lane change (drive 2026-12-16): the arrow on the change side is STANDARD = the KOMBI's green arrow, and that
// side's lane marking turns GREY_INTERRUPTED = the grey line beside the wheel (shown from the indicator on)
const ARROW_PHASE = { LDM_SWA_ARROW_STANDARD: 'active', LDM_SWA_ARROW_HIGHLIGHTED: 'active', LDM_SWA_ARROW_INTENSE: 'active', LDM_SWA_ARROW_REDUCED: 'pending' };
function lineState(v) { return /GREEN/.test(v || '') ? 'active' : /GREY/.test(v || '') ? 'ready' : 'off'; }
function daStateFromFld(v) {
    if (!v || typeof v !== 'object') return null;
    const acc = v.activeCruiseControl || {};
    const sta = v.trafficJamAssist || {};
    const steer = STEER_OF[sta.steeringWheel] || 'off';
    let laneChange = null;
    for (const dir of ['left', 'right']) {
        const ph = ARROW_PHASE[sta[dir === 'left' ? 'arrowLeft' : 'arrowRight']];
        if (ph && (!laneChange || ph === 'active')) laneChange = { dir, phase: ph };
    }
    const l = lineState(sta.laneMarkingLeft), r = lineState(sta.laneMarkingRight);
    const gapL = /GREY_INTERRUPTED/.test(sta.laneMarkingLeft || ''), gapR = /GREY_INTERRUPTED/.test(sta.laneMarkingRight || '');
    let laneLine = gapL && !gapR ? 'left' : gapR && !gapL ? 'right' : null;
    if (gapL && gapR) laneLine = laneChange ? laneChange.dir : null;
    return {
        acc: ACC_OF[acc.barsColorACC] || 'off',
        steer,
        laneChange,
        laneLine,
        lane: l === 'active' || r === 'active' ? 'active' : (l === 'ready' || r === 'ready' ? 'ready' : 'off'),
        trafficLight: null,
    };
}

/*
 * The front camera's traffic light (RecognitionTrafficLightCamera, about every 2 s while one is in sight) -> the
 * KOMBI's traffic light symbol. trafficLightColor read from a day's drives (2026-12-16, ~350 events, no BMW
 * documentation): 0 holds 20-25 s at a time (waiting), then turns 2 and the light leaves the view (driven through)
 * = 0 red, 2 green; 3 seen twice, between reds (yellow); 15 = no light / lost. To be confirmed on the test car.
 * Without a new event for LIGHT_STALE_MS the light is gone (passed).
 */
const LIGHT_OF = { 0: 'red', 2: 'green', 3: 'yellow' };
const LIGHT_STALE_MS = 4500;
function trafficLightFromCamera(ev) {
    const e = Array.isArray(ev) ? ev[0] : ev;
    if (!e || typeof e !== 'object' || e.trafficLightColor === undefined || e.trafficLightColor === null) return null;
    return LIGHT_OF[Number(e.trafficLightColor)] || null;
}
/* The symbol state with the camera's light (if fresh) in it; null when there is nothing to show. */
function daWithLight(st, tl, now) {
    const light = tl && tl.color && now - tl.at <= LIGHT_STALE_MS ? tl.color : null;
    if (!st && !light) return null;
    return Object.assign({ acc: 'off', steer: 'off', laneChange: null, laneLine: null, lane: 'off' }, st || {}, { trafficLight: light });
}

/* Short names in the log: last part of the interface + field. */
function shortName(iface, field) { return iface.split('.').pop() + '.' + field; }

module.exports = { DaSignalLog, DA_SIGNALS, DA_EVENTS, FLD_KEEP, FLD2_KEEP, daStateFromFld, trafficLightFromCamera, daWithLight, LIGHT_STALE_MS, pickFunctionalLibrary, shortName, FILE, MAX_BYTES, MIN_GAP_MS };
