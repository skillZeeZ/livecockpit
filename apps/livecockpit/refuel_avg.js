'use strict';
/**
 * refuel_avg.js - LiveCockpit's own "Ø ab Tanken" (average consumption since the last refuel).
 *
 * The car's KombiIF.statusBordcomputerAverage only carries the trip computer the driver picked in iDrive
 * ("Fahrdaten"), so it cannot give "since start" and "since refuel" side by side. LiveCockpit therefore
 * integrates the fuel flow it already computes (efficiency.js: l/h from the DME / injection counter) over
 * the distance driven, keeps the sums in its data folder across starts, and starts again at a refuel.
 *
 * A refuel is a jump of the fuel range (KombiIF.statusRangeTankStatus.range) by REFUEL_JUMP_KM or more,
 * seen while standing or between two starts (the usual case: the car is refuelled with the engine off).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const fs = require('fs');

const REFUEL_JUMP_KM = 40;
const SAVE_EVERY_MS = 30000;
const MIN_DIST_KM = 1;

function fin(v) { return typeof v === 'number' && isFinite(v); }

class RefuelAverage {
    /** opts: { file: path of the JSON state file or null (not kept), log } */
    constructor(opts) {
        const o = opts || {};
        this.file = o.file || null;
        this.log = typeof o.log === 'function' ? o.log : function () {};
        this.distKm = 0;
        this.fuelL = 0;
        this.rangeKm = null;      // last range seen (also kept across starts)
        this.since = null;        // ISO time of the last reset
        this.lastT = 0;
        this.dirty = false;
        this.lastSaveT = 0;
        this.sawRange = false;    // first range of this start not yet compared with the kept one
        this._load();
    }

    _load() {
        if (!this.file) return;
        try {
            const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (d && d.v === 1) {
                if (fin(d.distKm) && d.distKm >= 0) this.distKm = d.distKm;
                if (fin(d.fuelL) && d.fuelL >= 0) this.fuelL = d.fuelL;
                if (fin(d.rangeKm)) this.rangeKm = d.rangeKm;
                if (typeof d.since === 'string') this.since = d.since;
            }
        } catch (e) { /* first start or unreadable: start from zero */ }
    }

    save(nowMs) {
        if (!this.file || !this.dirty) return;
        const body = JSON.stringify({ v: 1, distKm: this.distKm, fuelL: this.fuelL, rangeKm: this.rangeKm, since: this.since });
        try {
            fs.writeFileSync(this.file + '.tmp', body);
            fs.renameSync(this.file + '.tmp', this.file);
            this.dirty = false;
            this.lastSaveT = typeof nowMs === 'number' ? nowMs : Date.now();
        } catch (e) {
            this.log('refuel average not saved: ' + e.message);
        }
    }

    reset(nowMs, why) {
        this.distKm = 0;
        this.fuelL = 0;
        this.since = new Date(typeof nowMs === 'number' ? nowMs : Date.now()).toISOString();
        this.dirty = true;
        this.log('refuel average reset (' + why + ')');
    }

    /**
     * sample: { speedKmh, lPerHour, engineOn, rangeKm }; nowMs: clock.
     * Returns the average in l/100 km, or null below MIN_DIST_KM since the refuel.
     */
    update(sample, nowMs) {
        const s = sample || {};
        const t = typeof nowMs === 'number' ? nowMs : Date.now();
        const speed = fin(s.speedKmh) ? Math.max(0, s.speedKmh) : 0;

        if (fin(s.rangeKm) && s.rangeKm > 0) {
            const first = !this.sawRange;
            this.sawRange = true;
            if (fin(this.rangeKm) && s.rangeKm - this.rangeKm >= REFUEL_JUMP_KM && (first || speed < 3)) {
                this.reset(t, 'range ' + Math.round(this.rangeKm) + ' -> ' + Math.round(s.rangeKm) + ' km');
            }
            if (this.rangeKm !== s.rangeKm) { this.rangeKm = s.rangeKm; this.dirty = true; }
        }

        if (this.lastT > 0 && t > this.lastT) {
            const dtS = (t - this.lastT) / 1000;
            if (dtS <= 5 && s.engineOn && fin(s.lPerHour) && s.lPerHour >= 0) {
                const dtH = dtS / 3600;
                this.distKm += speed * dtH;
                this.fuelL += s.lPerHour * dtH;
                this.dirty = true;
            }
        }
        this.lastT = t;

        if (this.dirty && t - this.lastSaveT >= SAVE_EVERY_MS) this.save(t);
        return this.value();
    }

    value() {
        if (this.distKm < MIN_DIST_KM || !(this.fuelL > 0)) return null;
        const v = (this.fuelL / this.distKm) * 100;
        return v < 0.5 ? 0.5 : v > 99.9 ? 99.9 : v;
    }
}

module.exports = { RefuelAverage, REFUEL_JUMP_KM };
