'use strict';
/**
 * speed_stats.js - the highest vehicle speed per drive, for the log (Send logs).
 *
 * Fed with every Vehicle2.statusCarSpeed2 sample (km/h after scaling, and the raw signal value),
 * it keeps the top speed of the current drive and of this app start and writes to the log:
 *  - "speed: new top X km/h (raw R)" each time the drive's top speed passes the next 10 km/h
 *    step from 100 km/h on (so a capped reading shows up as the last step it reached);
 *  - "speed: drive ended - top X km/h (raw R) after N min" when the car stood still for STOP_MS.
 * A drive starts above START_KMH. stats() goes into livecockpit-state.json.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const START_KMH = 5;
const STILL_KMH = 1;
const STOP_MS = 60000;
const STEP_FROM_KMH = 100;
const STEP_KMH = 10;
const KEEP_DRIVES = 5;

const r1 = (v) => Math.round(v * 10) / 10;

class SpeedStats {
    constructor(log) {
        this.log = log || null;
        this.drive = null;          // { startAt, maxKmh, maxRaw, maxAt, stepLogged, stillSince }
        this.session = null;        // { maxKmh, maxRaw, maxAt }
        this.drives = [];           // finished drives, newest first
    }

    _info(msg) { if (this.log && typeof this.log.info === 'function') this.log.info(msg); }

    feed(kmh, raw, nowMs) {
        if (typeof kmh !== 'number' || !isFinite(kmh) || kmh < 0) return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (!this.session || kmh > this.session.maxKmh) this.session = { maxKmh: kmh, maxRaw: raw, maxAt: now };
        const d = this.drive;
        if (!d) {
            if (kmh > START_KMH) this.drive = { startAt: now, maxKmh: kmh, maxRaw: raw, maxAt: now, stepLogged: 0, stillSince: 0 };
            return;
        }
        if (kmh > d.maxKmh) {
            d.maxKmh = kmh;
            d.maxRaw = raw;
            d.maxAt = now;
            if (kmh >= STEP_FROM_KMH) {
                const step = Math.floor(kmh / STEP_KMH) * STEP_KMH;
                if (step > d.stepLogged) {
                    d.stepLogged = step;
                    this._info('speed: new top ' + r1(kmh) + ' km/h (raw ' + raw + ')');
                }
            }
        }
        if (kmh <= STILL_KMH) {
            if (!d.stillSince) d.stillSince = now;
            else if (now - d.stillSince >= STOP_MS) this._end(d.stillSince);
        } else {
            d.stillSince = 0;
        }
    }

    _end(endAt) {
        const d = this.drive;
        this.drive = null;
        if (!d) return;
        const min = Math.max(0, Math.round((endAt - d.startAt) / 60000));
        this.drives.unshift({ topKmh: r1(d.maxKmh), topRaw: d.maxRaw, topAt: new Date(d.maxAt).toISOString(), startAt: new Date(d.startAt).toISOString(), minutes: min });
        if (this.drives.length > KEEP_DRIVES) this.drives.length = KEEP_DRIVES;
        this._info('speed: drive ended - top ' + r1(d.maxKmh) + ' km/h (raw ' + d.maxRaw + ') after ' + min + ' min');
    }

    stats() {
        const d = this.drive;
        return {
            topSinceStartKmh: this.session ? r1(this.session.maxKmh) : null,
            topSinceStartRaw: this.session ? this.session.maxRaw : null,
            topSinceStartAt: this.session ? new Date(this.session.maxAt).toISOString() : null,
            currentDrive: d ? { topKmh: r1(d.maxKmh), topRaw: d.maxRaw, startAt: new Date(d.startAt).toISOString() } : null,
            drives: this.drives.slice(),
        };
    }
}

module.exports = { SpeedStats, START_KMH, STOP_MS };
