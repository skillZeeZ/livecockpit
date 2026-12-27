'use strict';
/**
 * efficiency.js - raw instantaneous EV (km/kWh) and Fuel (L/100km) trackers,
 * CDS2.statusInjectionVolume delta calibration, and DFCO detection.
 *
 * When stopped (speedKmh <= 1.5), instantaneous efficiency is undefined and returns null
 * so displays render `--- MPG` / `--- mi/kWh` while live kW or RPM stays on Line 2.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// Stock BMW instantaneous consumption refreshes about once per second.
const DISPLAY_WINDOW_MS = 1000;
const DISPLAY_EMA = 0.6;   // weight of the newest window
// Below this speed l/100 km is not meaningful (creeping in traffic gives 30-60 l/100 km): show l/h instead.
const MIN_L100_KMH = 10;
// Injection-counter calibration against the DME fuel rate: every DME reading is used once, only
// together with a counter rate measured within this time of it, and only in steady flow.
const CAL_MATCH_MS = 1000;
const CAL_STEADY = 1.43;     // consecutive counter rates must agree within this ratio
const CAL_EMA = 0.15;        // weight of one new reading once calibrated
const CAL_OUTLIER = 2.0;     // reject readings off by more than this factor (after CAL_TRUST readings)
const CAL_TRUST = 3;
// A hybrid's own fuel average is only shown if the fuel flow was known on (nearly) all km with the engine on.
const MAX_FUEL_GAP = 0.05;

// More than any BMW battery gives or takes: a wrong reading, which must not end up in the kept sums.
const MAX_BATTERY_KW = 600;

/** Battery power counts as consumption, except energy flowing in at a standstill with the engine off (charging). */
function countsBattery(hvKw, speedKmh, engineOn) {
    return typeof hvKw === 'number' && isFinite(hvKw) && Math.abs(hvKw) <= MAX_BATTERY_KW && (hvKw >= 0 || engineOn || speedKmh > 0.5);
}

/** Electric km of the trip the car's own trip counter shows; null if LiveCockpit was not there from its start. */
class TripEdrive {
    constructor() {
        this.tripKm = null;
        this.baseKm = null;
    }

    /** tripKm: the car's trip counter; edriveKm: EfficiencyTracker's tripEdriveKm (whole app run). */
    update(tripKm, edriveKm) {
        if (typeof tripKm !== 'number' || !isFinite(tripKm) || typeof edriveKm !== 'number' || !isFinite(edriveKm)) return null;
        if (this.tripKm === null || tripKm < this.tripKm || tripKm > this.tripKm + 5) this.baseKm = tripKm < 1 ? edriveKm : null;
        this.tripKm = tripKm;
        return this.baseKm === null ? null : clamp(edriveKm - this.baseKm, 0, tripKm);
    }
}

class EfficiencyTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.lastT = 0;

        // CDS2 16-bit injection volume counter delta + auto-calibrator against DME L/h
        this.lastInjRaw = null;
        this.lastInjChangeT = 0;
        this.injAccCounts = 0;
        this.injAccDtS = 0;
        this.injFlowUlPerSec = null;
        this.injRateT = 0;
        this.ulPerCount = 1.0;
        this.injCalibrated = false;
        this.calN = 0;             // accepted calibration readings
        this.calReject = 0;        // consecutive rejected readings (re-learn after 6)
        this.lastDmeT = null;
        this.lastDmeVal = null;
        this.pendDme = null;       // { lh, t }: DME reading not yet matched with a counter rate
        this.prevFlow = null;
        this.prevFlowT = 0;
        this.fuelSrc = null;

        this.lastBcL100 = null;
        this.isDfco = false;
        this.lastSampleT = 0;
        this.resetTrip();

        // Display stage (BMW-like): integrate over DISPLAY_WINDOW_MS, publish once per window
        this.dispStartT = 0;
        this.dispLastT = 0;
        this.dAccH = 0;
        this.dAccKm = 0;
        this.dAccL = 0;
        this.dAccFuelH = 0;
        this.dAccKwh = 0;
        this.dAccEvH = 0;
        this.dAccNetKwh = 0;
        this.dAccEvKm = 0;
        this.disp = { fuelL100: null, lPerHour: null, isDfco: false, evKmPerKwh: null, evKwh100: null, seq: 0 };
    }

    /** Cumulative current-trip average consumption fallback (integrated from speed & flow/kW) */
    resetTrip() {
        this.tripDistKm = 0;
        this.tripFuelL = 0;
        this.tripEvDistKm = 0;
        this.tripEvKwh = 0;
        // Hybrids and electric cars: battery energy over every km, and the km driven with the engine off
        this.tripNetKm = 0;
        this.tripNetKwh = 0;
        this.tripEdriveKm = 0;
        this.tripNoFuelKm = 0;     // hybrids: km with the engine on but no fuel flow to add
    }

    /**
     * Display values as the stock cluster shows them: one update per second, computed
     * as fuel/distance over that second (ratio of integrals, not an average of noisy
     * instant ratios) plus a light EMA so the number settles instead of jumping.
     */
    _updateDisplay(t, speedKmh, lPerHour, engineOn, hvKw) {
        if (!this.dispStartT) {
            this.dispStartT = t;
            this.dispLastT = t;
            return;
        }
        const dtS = (t - this.dispLastT) / 1000;
        this.dispLastT = t;
        if (dtS > 0 && dtS <= 5.0) {
            const dtH = dtS / 3600;
            this.dAccH += dtH;
            this.dAccKm += speedKmh * dtH;
            if (engineOn && lPerHour !== null && isFinite(lPerHour)) {
                this.dAccL += Math.max(0, lPerHour) * dtH;
                this.dAccFuelH += dtH;
            }
            if (!engineOn && hvKw !== null) {
                this.dAccKwh += Math.max(0, hvKw) * dtH;
                this.dAccNetKwh += hvKw * dtH;
                this.dAccEvH += dtH;
                this.dAccEvKm += speedKmh * dtH;
            }
        } else if (dtS > 5.0) {
            this.dispStartT = t;       // gap in the data: start a fresh window
            this.dAccH = this.dAccKm = this.dAccL = this.dAccFuelH = this.dAccKwh = this.dAccEvH = this.dAccNetKwh = this.dAccEvKm = 0;
            return;
        }
        if (t - this.dispStartT < DISPLAY_WINDOW_MS || this.dAccH <= 0) return;

        const d = this.disp;
        const avgKmh = this.dAccKm / this.dAccH;
        const ema = (prev, v) => (prev === null || v === null) ? v : prev * (1 - DISPLAY_EMA) + v * DISPLAY_EMA;
        if (this.dAccFuelH > 0) {
            const lph = this.dAccL / this.dAccFuelH;
            d.lPerHour = ema(d.lPerHour, lph);
            d.isDfco = engineOn && avgKmh > 20 && lph < 0.15;
            const inst = (engineOn && avgKmh >= MIN_L100_KMH && this.dAccKm > 0)
                ? clamp((this.dAccL / this.dAccKm) * 100, 0, 99.9) : null;
            d.fuelL100 = d.isDfco ? 0 : ema(d.fuelL100, inst);
        } else {
            d.lPerHour = engineOn ? d.lPerHour : 0;
            d.fuelL100 = null;
            d.isDfco = false;
        }
        d.evKmPerKwh = (this.dAccEvH > 0 && avgKmh > 1.5)
            ? ema(d.evKmPerKwh, this.dAccKwh > 0.0005 ? clamp(this.dAccEvKm / this.dAccKwh, 0.8, 19.0) : 19.0)
            : null;
        // kWh/100 km as the driver reads it: 0 while recuperating, nothing below walking pace
        d.evKwh100 = (this.dAccEvKm > 0 && avgKmh >= MIN_L100_KMH)
            ? ema(d.evKwh100, clamp((this.dAccNetKwh / this.dAccEvKm) * 100, 0, 99.9))
            : null;
        d.seq++;
        this.dispStartT = t;
        this.dAccH = this.dAccKm = this.dAccL = this.dAccFuelH = this.dAccKwh = this.dAccEvH = this.dAccNetKwh = this.dAccEvKm = 0;
    }

    _updateInjectionFlow(injRaw, nowMs, dmeFuelLh, rpm, dmeFuelT) {
        if (typeof injRaw === 'number' && isFinite(injRaw) && injRaw >= 0 && injRaw < 65535) {
            if (this.lastInjRaw !== null && this.lastInjChangeT > 0) {
                const dtS = (nowMs - this.lastInjChangeT) / 1000;
                if (dtS > 5.0) {
                    this.injAccCounts = 0;
                    this.injAccDtS = 0;
                    this.lastInjRaw = injRaw;
                    this.lastInjChangeT = nowMs;
                } else if (injRaw !== this.lastInjRaw && dtS >= 0.02) {
                    // UInt16 counter wraps modulo 65536; ignore implausible jumps > 40000
                    const delta = (injRaw >= this.lastInjRaw)
                        ? (injRaw - this.lastInjRaw)
                        : ((injRaw - this.lastInjRaw + 65536) % 65536);
                    if (delta > 0 && delta < 40000) {
                        this.injAccCounts += delta;
                        this.injAccDtS += dtS;
                        if (this.injAccDtS >= 0.20) {
                            this.prevFlow = this.injFlowUlPerSec;
                            this.prevFlowT = this.injRateT;
                            this.injFlowUlPerSec = this.injAccCounts / this.injAccDtS;
                            this.injRateT = nowMs;
                            this.injAccCounts = 0;
                            this.injAccDtS = 0;
                        }
                    }
                    this.lastInjRaw = injRaw;
                    this.lastInjChangeT = nowMs;
                } else if (dtS >= 0.9 && injRaw === this.lastInjRaw) {
                    // Counter stopped advancing (DFCO coasting or engine off)
                    this.prevFlow = this.injFlowUlPerSec;
                    this.prevFlowT = this.injRateT;
                    this.injFlowUlPerSec = 0;
                    this.injRateT = nowMs;
                    this.injAccCounts = 0;
                    this.injAccDtS = 0;
                    this.lastInjChangeT = nowMs;
                }
            } else {
                this.lastInjRaw = injRaw;
                this.lastInjChangeT = nowMs;
            }
        }
        this._calibrate(nowMs, dmeFuelLh, rpm, dmeFuelT);
    }

    /**
     * Fixed physical uL-per-count scale of the injection counter, learned from DME fuel-rate readings.
     * The old way re-used the last DME value on every frame, also seconds later while the driver was
     * already accelerating or coasting: the scale then swung by a factor of several and the display
     * showed 30-40 l/100 km at steady speed. Now each reading counts once, against a counter rate
     * measured at the same moment, only in steady flow, with outlier rejection and a slow average.
     */
    _calibrate(nowMs, dmeFuelLh, rpm, dmeFuelT) {
        if (typeof dmeFuelLh === 'number' && isFinite(dmeFuelLh)) {
            const hasT = typeof dmeFuelT === 'number' && isFinite(dmeFuelT);
            const isNew = hasT ? dmeFuelT !== this.lastDmeT : dmeFuelLh !== this.lastDmeVal;
            if (isNew) this.pendDme = { lh: dmeFuelLh, t: hasT ? dmeFuelT : nowMs };
            this.lastDmeT = hasT ? dmeFuelT : null;
            this.lastDmeVal = dmeFuelLh;
        }
        const p = this.pendDme;
        if (!p) return;
        if (nowMs - p.t > CAL_MATCH_MS + 500 || p.lh <= 0.3 || rpm <= 500) {
            if (nowMs - p.t > CAL_MATCH_MS + 500 || p.lh <= 0.3) this.pendDme = null;
            return;
        }
        const flow = this.injFlowUlPerSec;
        if (flow === null || flow <= 5 || Math.abs(this.injRateT - p.t) > CAL_MATCH_MS) return;
        this.pendDme = null;
        if (this.prevFlow !== null && this.prevFlow > 5 && (this.injRateT - this.prevFlowT) <= 1500) {
            const r = flow / this.prevFlow;
            if (r > CAL_STEADY || r < 1 / CAL_STEADY) return;   // transient: the two do not describe the same moment
        }
        const est = clamp(((p.lh * 1e6) / 3600) / flow, 0.02, 50.0);
        if (this.calN === 0) {
            this.ulPerCount = est;
            this.calN = 1;
        } else if (this.calN >= CAL_TRUST && (est > this.ulPerCount * CAL_OUTLIER || est < this.ulPerCount / CAL_OUTLIER)) {
            this.calReject++;
            if (this.calReject >= 6) {                     // the learned scale itself was wrong: start over
                this.ulPerCount = est;
                this.calN = 1;
                this.calReject = 0;
            }
            return;
        } else {
            const w = this.calN < CAL_TRUST ? 0.5 : CAL_EMA;
            this.ulPerCount = this.ulPerCount * (1 - w) + est * w;
            this.calN++;
        }
        this.calReject = 0;
        this.injCalibrated = true;
    }

    /** Learned calibration, to keep across restarts (the scale is a constant of the engine). */
    calibration() {
        return this.calN >= CAL_TRUST ? { ulPerCount: this.ulPerCount, n: this.calN } : null;
    }

    restoreCalibration(c) {
        if (!c || typeof c.ulPerCount !== 'number' || !isFinite(c.ulPerCount) || c.ulPerCount < 0.02 || c.ulPerCount > 50) return;
        this.ulPerCount = c.ulPerCount;
        this.calN = CAL_TRUST;
        this.injCalibrated = true;
    }

    /**
     * Feed one telemetry sample and return raw instantaneous metrics (held steady at 0 mph).
     * sample.electrified: plug-in hybrid or electric car. Its averages count every km (like BMW's trip
     * computer): fuel over all km, also the electric ones, and battery energy (net of recuperation) over all km.
     * { evKmPerKwh, evInstKmPerKwh, fuelLPer100km, fuelInstLPer100km, lPerHour, isDfco }
     */
    update(sample, nowMs) {
        const s = sample || {};
        const t = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        this.lastT = t;

        const speedKmh = typeof s.speedKmh === 'number' && isFinite(s.speedKmh) ? Math.max(0, s.speedKmh) : 0;
        const rpm = typeof s.rpm === 'number' && isFinite(s.rpm) ? Math.max(0, s.rpm) : 0;
        const engineOn = typeof s.engineOn === 'boolean' ? s.engineOn : (rpm >= 450);
        const hvKw = typeof s.hvKw === 'number' && isFinite(s.hvKw) ? s.hvKw : null;
        // the averages never use the display's estimate between two readings
        const sumKw = s.hvKwMeasured === undefined ? hvKw : s.hvKwMeasured;
        const dmeFuelLh = typeof s.dmeFuelLh === 'number' && isFinite(s.dmeFuelLh) ? s.dmeFuelLh : null;
        const electrified = s.electrified === true;
        const bcL100 = typeof s.bcFuelLPer100km === 'number' && isFinite(s.bcFuelLPer100km) && s.bcFuelLPer100km > 0
            ? s.bcFuelLPer100km : null;
        if (bcL100 !== null) this.lastBcL100 = bcL100;

        this._updateInjectionFlow(s.injVolumeRaw, t, dmeFuelLh, rpm, s.dmeFuelT);

        // Determine instantaneous fuel flow (L/h): prefer fast SOME/IP injection counter once calibrated
        // against DME UDS fuelRate so throttle changes and DFCO respond immediately between UDS reads.
        // An uncalibrated counter (scale 1.0 uL/count is a guess) is never shown: it read far too high.
        let lPerHour = null;
        let src = null;
        const injFresh = this.injFlowUlPerSec !== null && (t - this.injRateT) <= 1800;
        if (!engineOn || rpm < 250) {
            lPerHour = 0;
            src = 'off';
        } else if (this.injCalibrated && injFresh) {
            lPerHour = Math.max(0, (this.injFlowUlPerSec * this.ulPerCount * 3600) / 1e6);
            src = 'inj';
        } else if (dmeFuelLh !== null) {
            lPerHour = Math.max(0, dmeFuelLh);
            src = 'dme';
        } else if (this.lastBcL100 !== null && speedKmh > 3) {
            lPerHour = (this.lastBcL100 * speedKmh) / 100;
            src = 'bc';
        }
        this.fuelSrc = src;

        // 1) Raw instantaneous EV efficiency (returns null when stopped so UI displays '--- mi/kWh')
        let evInstKmPerKwh = null;
        if (!engineOn && hvKw !== null && speedKmh > 1.5) {
            evInstKmPerKwh = hvKw > 0.1 ? clamp(speedKmh / hvKw, 0.8, 19.0) : 19.0;
        }
        const evKmPerKwh = evInstKmPerKwh;

        // 2) Raw instantaneous Fuel efficiency (returns null when stopped so UI displays '--- MPG')
        this.isDfco = Boolean(engineOn && speedKmh > 20 && lPerHour !== null && lPerHour < 0.15);
        let fuelInstLPer100km = null;
        let fuelLPer100km = null;
        if (engineOn && speedKmh > 1.5) {
            if (lPerHour !== null) {
                fuelInstLPer100km = clamp((lPerHour / speedKmh) * 100, 0, 99.9);
                fuelLPer100km = clamp(fuelInstLPer100km, 0.5, 99.9);
            } else if (this.lastBcL100 !== null) {
                fuelLPer100km = clamp(this.lastBcL100, 0.5, 99.9);
            }
        }

        // 3) Cumulative current-trip average consumption fallback
        if (this.lastSampleT > 0 && t > this.lastSampleT) {
            const dtS = (t - this.lastSampleT) / 1000;
            if (dtS > 0 && dtS <= 5.0) {
                const dtH = dtS / 3600;
                const dKm = speedKmh * dtH;
                // a hybrid's own average already covers the electric km: it is no fuel flow to add up
                const fuelKnown = lPerHour !== null && !(electrified && src === 'bc');
                if (engineOn && fuelKnown && isFinite(lPerHour) && lPerHour >= 0) {
                    this.tripDistKm += dKm;
                    this.tripFuelL += lPerHour * dtH;
                } else if (!engineOn && sumKw !== null && isFinite(sumKw) && speedKmh > 0.5) {
                    this.tripEvDistKm += dKm;
                    this.tripEvKwh += Math.max(0, sumKw) * dtH;
                }
                if (electrified) {
                    if (!engineOn) {
                        this.tripDistKm += dKm;
                        this.tripEdriveKm += dKm;
                    } else if (!fuelKnown) {
                        this.tripNoFuelKm += dKm;
                    }
                    if (countsBattery(sumKw, speedKmh, engineOn)) {
                        this.tripNetKm += dKm;
                        this.tripNetKwh += sumKw * dtH;
                    }
                }
            }
        }
        this.lastSampleT = t;
        this._updateDisplay(t, speedKmh, lPerHour, engineOn, hvKw);

        const fuelGap = this.tripNoFuelKm > MAX_FUEL_GAP * (this.tripDistKm + this.tripNoFuelKm);
        const tripAvgFuelL100 = fuelGap ? this.lastBcL100 : (this.tripDistKm >= 0.05 && (this.tripFuelL > 0 || this.tripEdriveKm > 0))
            ? clamp((this.tripFuelL / this.tripDistKm) * 100, this.tripEdriveKm > 0 ? 0 : 0.5, 99.9)
            : null;
        const tripAvgEvKmPerKwh = (this.tripEvDistKm >= 0.05 && this.tripEvKwh > 0.002)
            ? clamp(this.tripEvDistKm / this.tripEvKwh, 0.8, 19.0)
            : null;
        const tripAvgEvKwh100 = (electrified && this.tripNetKm >= 0.2)
            ? clamp((this.tripNetKwh / this.tripNetKm) * 100, 0, 99.9)
            : null;

        return {
            evKmPerKwh,
            evInstKmPerKwh,
            fuelLPer100km,
            fuelInstLPer100km,
            lPerHour,
            isDfco: this.isDfco,
            tripAvgFuelL100,
            tripAvgEvKmPerKwh,
            tripAvgEvKwh100,
            tripEdriveKm: electrified ? this.tripEdriveKm : null,
            // 1 Hz display values (use these for anything the driver reads)
            fuelDispL100: this.disp.fuelL100,
            lPerHourDisp: this.disp.lPerHour,
            isDfcoDisp: this.disp.isDfco,
            evDispKmPerKwh: this.disp.evKmPerKwh,
            evDispKwh100: this.disp.evKwh100,
            dispSeq: this.disp.seq,
            // diagnostics (log only)
            fuelSrc: this.fuelSrc,
            ulPerCount: this.ulPerCount,
            calN: this.calN,
            injFlowUlPerSec: this.injFlowUlPerSec,
        };
    }
}

module.exports = { EfficiencyTracker, TripEdrive, countsBattery, MAX_FUEL_GAP };
