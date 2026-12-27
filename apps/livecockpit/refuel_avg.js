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
 * seen while standing or between two starts (the usual case: the car is refuelled with the engine off). The car
 * may still report the old range first and then climb in steps, also after driving off: for the first START_KM
 * after a stop the range is compared with the lowest one since then, at any speed. A forecast can also climb by
 * itself (downhill), so such a slow rise must be larger: LATE_SHARE of the old range.
 *
 * Plug-in hybrids: fuel and battery energy are both averaged over every km, also the electric ones (like
 * BMW's trip computer). Sums kept by 0.1.60 and older left the electric km out: they are dropped at the first
 * electric km. If the car reports fuel and electric range as one number, charging must not look like a refuel.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const fs = require('fs');
const { countsBattery, MAX_FUEL_GAP } = require('./efficiency');

const REFUEL_JUMP_KM = 40;
const START_KM = 3;
const LATE_SHARE = 1 / 3;
const PARKED_MS = 60000;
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
        this.evKwh = 0;           // battery energy, net of recuperation, over evKm
        this.evKm = 0;
        this.edrive = 0;          // km with the engine off
        this.noFuelKm = 0;        // hybrids: km with the engine on but no fuel flow to add
        this.legacy = false;      // loaded sums without the electric km
        this.rangeKm = null;      // last range seen (also kept across starts)
        this.eRangeKm = null;     // electric range at that moment
        this.since = null;        // ISO time of the last reset
        this.lastT = 0;
        this.dirty = false;
        this.lastSaveT = 0;
        this.saveFailed = false;
        this.sawRange = false;    // first range of this start not yet compared with the kept one
        this.startKm = 0;         // km since this start or the last stop of PARKED_MS
        this.stillT = 0;          // standing since
        this._load();
        // lowest range since the kept one, with the electric range at that moment
        this.low = fin(this.rangeKm) ? { km: this.rangeKm, eKm: this.eRangeKm } : null;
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
                if (d.all === true) {
                    if (fin(d.evKwh)) this.evKwh = d.evKwh;
                    if (fin(d.evKm) && d.evKm >= 0) this.evKm = d.evKm;
                    if (fin(d.edrive) && d.edrive >= 0) this.edrive = d.edrive;
                    if (fin(d.noFuelKm) && d.noFuelKm >= 0) this.noFuelKm = d.noFuelKm;
                } else this.legacy = this.distKm > 0;
                if (fin(d.eRangeKm)) this.eRangeKm = d.eRangeKm;
            }
        } catch (e) { /* first start or unreadable: start from zero */ }
    }

    save(nowMs) {
        if (!this.file || !this.dirty) return;
        const body = JSON.stringify({ v: 1, distKm: this.distKm, fuelL: this.fuelL, rangeKm: this.rangeKm, since: this.since,
            all: !this.legacy, evKwh: this.evKwh, evKm: this.evKm, edrive: this.edrive, noFuelKm: this.noFuelKm, eRangeKm: this.eRangeKm });
        try {
            fs.writeFileSync(this.file + '.tmp', body);
            fs.renameSync(this.file + '.tmp', this.file);
            this.dirty = false;
            this.lastSaveT = typeof nowMs === 'number' ? nowMs : Date.now();
        } catch (e) {
            this.lastSaveT = typeof nowMs === 'number' ? nowMs : Date.now();   // try again later, not at every tick
            if (!this.saveFailed) this.log('refuel average not saved: ' + e.message);
            this.saveFailed = true;
        }
    }

    reset(nowMs, why) {
        this.distKm = 0;
        this.fuelL = 0;
        this.evKwh = 0;
        this.evKm = 0;
        this.edrive = 0;
        this.noFuelKm = 0;
        this.legacy = false;
        this.since = new Date(typeof nowMs === 'number' ? nowMs : Date.now()).toISOString();
        this.dirty = true;
        this.log('refuel average reset (' + why + ')');
    }

    /**
     * sample: { speedKmh, lPerHour, engineOn, rangeKm, electrified, hvKw, eRangeKm }; nowMs: clock.
     * Returns the average in l/100 km, or null below MIN_DIST_KM since the refuel.
     */
    update(sample, nowMs) {
        const s = sample || {};
        const t = typeof nowMs === 'number' ? nowMs : Date.now();
        const speed = fin(s.speedKmh) ? Math.max(0, s.speedKmh) : 0;

        // a stop of a minute (also with the head unit asleep) may have been the petrol station
        const parked = (this.stillT > 0 && t - this.stillT >= PARKED_MS) || (this.lastT > 0 && t - this.lastT >= PARKED_MS);
        if (speed >= 1) this.stillT = 0; else if (!this.stillT) this.stillT = t;
        if (parked && this.startKm > 0) {
            if (fin(this.rangeKm)) this.low = { km: this.rangeKm, eKm: this.eRangeKm };
            this.startKm = 0;
        }

        if (fin(s.rangeKm) && s.rangeKm > 0) {
            const rise = (km, eKm) => (fin(km) ? s.rangeKm - km - (fin(s.eRangeKm) && fin(eKm) ? Math.max(0, s.eRangeKm - eKm) : 0) : 0);
            const low = this.startKm < START_KM ? this.low : null;
            const step = rise(this.rangeKm, this.eRangeKm) >= REFUEL_JUMP_KM && (!this.sawRange || speed < 3);
            const late = !step && low !== null && rise(low.km, low.eKm) >= Math.max(REFUEL_JUMP_KM, low.km * LATE_SHARE);
            this.sawRange = true;
            if (step || late) {
                this.reset(t, 'range ' + Math.round(step ? this.rangeKm : low.km) + ' -> ' + Math.round(s.rangeKm) + ' km');
                this.low = null;
            }
            if (!this.low || s.rangeKm < this.low.km) this.low = { km: s.rangeKm, eKm: fin(s.eRangeKm) ? s.eRangeKm : this.eRangeKm };
            if (this.rangeKm !== s.rangeKm) { this.rangeKm = s.rangeKm; this.dirty = true; }
            if (fin(s.eRangeKm)) this.eRangeKm = s.eRangeKm;
        }

        if (this.lastT > 0 && t > this.lastT) {
            const dtS = (t - this.lastT) / 1000;
            if (dtS <= 5) this.startKm += speed * dtS / 3600;
            if (dtS <= 5 && s.engineOn && fin(s.lPerHour) && s.lPerHour >= 0) {
                const dtH = dtS / 3600;
                this.distKm += speed * dtH;
                this.fuelL += s.lPerHour * dtH;
                this.dirty = true;
            }
            if (dtS <= 5 && s.electrified === true) {
                const dtH = dtS / 3600;
                const dKm = speed * dtH;
                if (!s.engineOn && dKm > 0) {
                    if (this.legacy) this.reset(t, 'old sums without the electric km');
                    this.distKm += dKm;
                    this.edrive += dKm;
                    this.dirty = true;
                } else if (s.engineOn && !fin(s.lPerHour) && dKm > 0) {
                    this.noFuelKm += dKm;
                    this.dirty = true;
                }
                if (countsBattery(s.hvKw, speed, s.engineOn)) {
                    this.evKm += dKm;
                    this.evKwh += s.hvKw * dtH;
                    this.dirty = true;
                }
            }
        }
        this.lastT = t;

        if (this.dirty && t - this.lastSaveT >= SAVE_EVERY_MS) this.save(t);
        return this.value();
    }

    value() {
        if (this.distKm < MIN_DIST_KM || !(this.fuelL > 0 || this.edrive > 0)) return null;
        if (this.noFuelKm > MAX_FUEL_GAP * (this.distKm + this.noFuelKm)) return null;
        const v = (this.fuelL / this.distKm) * 100;
        const lo = this.edrive > 0 ? 0 : 0.5;
        return v < lo ? lo : v > 99.9 ? 99.9 : v;
    }

    /** Battery energy in kWh/100 km over the same km, or null (no hybrid, or too few km). */
    evValue() {
        if (this.legacy || this.evKm < MIN_DIST_KM) return null;
        const v = (this.evKwh / this.evKm) * 100;
        return v < 0 ? 0 : v > 99.9 ? 99.9 : v;
    }

    /** km driven with the engine off since the refuel, or null. */
    edriveKm() { return this.legacy || !(this.edrive > 0) ? null : this.edrive; }
}

module.exports = { RefuelAverage, REFUEL_JUMP_KM };
