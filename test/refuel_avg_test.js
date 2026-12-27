#!/usr/bin/env node
'use strict';
// LiveCockpit's own "Ø ab Tanken": integration, persistence and refuel detection.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { RefuelAverage } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'refuel_avg.js'));
const { TripEdrive } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'efficiency.js'));

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-refuel-')), 'refuel-avg.json');

// drive at speed with lPerHour for seconds, one sample per second
function drive(r, t0, seconds, speed, lph, range) {
    let t = t0;
    for (let i = 0; i < seconds; i++) { t += 1000; r.update({ speedKmh: speed, lPerHour: lph, engineOn: true, rangeKm: range }, t); }
    return t;
}

test('average = fuel / distance, null below 1 km', () => {
    const r = new RefuelAverage({ file: null });
    let t = drive(r, 1000, 30, 100, 6, 500);          // 0.83 km
    assert.strictEqual(r.value(), null);
    t = drive(r, t, 600, 100, 6, 500);                 // 6 l/h at 100 km/h = 6 l/100 km
    assert.ok(Math.abs(r.value() - 6) < 0.05, String(r.value()));
});

test('kept across starts; a range jump between starts resets it', () => {
    const f = tmpFile();
    const a = new RefuelAverage({ file: f });
    drive(a, 1000, 600, 100, 8, 300);
    a.save();
    const b = new RefuelAverage({ file: f });
    b.update({ speedKmh: 0, lPerHour: 0.8, engineOn: true, rangeKm: 305 }, 5000);  // same tank: +5 km is no refuel
    assert.ok(Math.abs(b.value() - 8) < 0.1, 'kept: ' + b.value());
    b.save();
    const c = new RefuelAverage({ file: f });
    c.update({ speedKmh: 0, lPerHour: 0.8, engineOn: true, rangeKm: 820 }, 9000);  // refuelled while off
    assert.strictEqual(c.value(), null, 'reset after refuel');
});

test('range jump while standing resets, while driving does not', () => {
    const r = new RefuelAverage({ file: null });
    let t = drive(r, 1000, 600, 100, 7, 400);
    t = drive(r, t, 5, 80, 7, 450);                    // +50 km while driving (recalculated range): no reset
    assert.ok(r.value() !== null);
    r.update({ speedKmh: 0, lPerHour: 0.7, engineOn: true, rangeKm: 900 }, t + 1000);
    assert.strictEqual(r.value(), null);
});

// plug-in hybrid: one sample per second, engine off, battery power kw
function electric(r, t0, seconds, speed, kw, range, erange) {
    let t = t0;
    for (let i = 0; i < seconds; i++) { t += 1000; r.update({ speedKmh: speed, lPerHour: 0, engineOn: false, electrified: true, hvKw: kw, rangeKm: range, eRangeKm: erange }, t); }
    return t;
}
const near = (v, want, tol, what) => assert.ok(typeof v === 'number' && Math.abs(v - want) <= tol, what + ': ' + v);

test('hybrid: electric km count for fuel and battery energy', () => {
    const r = new RefuelAverage({ file: null });
    let t = electric(r, 1000, 361, 50, 8, 420, 40);     // 5 km, 0.8 kWh
    assert.strictEqual(r.value(), 0, 'no fuel burnt is 0, not empty');
    near(r.evValue(), 16, 0.1, 'electric average');
    near(r.edriveKm(), 5, 0.05, 'electric km');
    for (let i = 0; i < 180; i++) { t += 1000; r.update({ speedKmh: 100, lPerHour: 6, engineOn: true, electrified: true, hvKw: -4, rangeKm: 420, eRangeKm: 38 }, t); }
    near(r.value(), 3, 0.05, 'fuel over all 10 km');          // 0.3 l / 10 km
    near(r.evValue(), 6, 0.1, 'battery energy net of charging by the engine');   // (0.8 - 0.2) kWh / 10 km
});

test('hybrid: charging at the plug is no consumption, standing with the heater on is', () => {
    const r = new RefuelAverage({ file: null });
    let t = electric(r, 1000, 361, 50, 8, 420, 40);
    t = electric(r, t, 3600, 0, -3.5, 420, 40);
    near(r.evValue(), 16, 0.1, 'unchanged by charging');
    electric(r, t, 360, 0, 2, 420, 40);
    near(r.evValue(), 20, 0.1, 'heater counted');
});

test('hybrid: sums of 0.1.60 without the electric km are dropped once, a combustion car keeps them', () => {
    const f = tmpFile();
    fs.writeFileSync(f, JSON.stringify({ v: 1, distKm: 100, fuelL: 6, rangeKm: 420, since: null }));
    const ice = new RefuelAverage({ file: f });
    drive(ice, 1000, 10, 50, 3, 420);
    near(ice.value(), 6, 0.05, 'combustion car keeps its average');
    assert.strictEqual(ice.evValue(), null);
    ice.save();
    const h = new RefuelAverage({ file: f });
    electric(h, 1000, 361, 50, 8, 420, 40);
    assert.strictEqual(h.value(), 0, 'old sums dropped at the first electric km');
    h.save();
    const h2 = new RefuelAverage({ file: f });
    near(h2.evValue(), 16, 0.1, 'electric sums kept across starts');
    near(h2.edriveKm(), 5, 0.05, 'electric km kept');
});

test('hybrid: a charged battery is no refuel', () => {
    const f = tmpFile();
    const a = new RefuelAverage({ file: f });
    electric(a, 1000, 361, 50, 8, 425, 5);
    a.save();
    const b = new RefuelAverage({ file: f });
    b.update({ speedKmh: 0, lPerHour: 0, engineOn: false, electrified: true, hvKw: 1, rangeKm: 475, eRangeKm: 55 }, 9000);   // total range +50 from the plug
    near(b.evValue(), 16, 0.2, 'kept after charging');
    b.save();
    const c = new RefuelAverage({ file: f });
    c.update({ speedKmh: 0, lPerHour: 0, engineOn: false, electrified: true, hvKw: 1, rangeKm: 800, eRangeKm: 55 }, 9000);
    assert.strictEqual(c.evValue(), null, 'reset after a real refuel');
});

test('a refuel is also seen when the new range comes late or in steps after a start', () => {
    const kept = () => { const f = tmpFile(); fs.writeFileSync(f, JSON.stringify({ v: 1, distKm: 700, fuelL: 56, rangeKm: 60, since: null })); return new RefuelAverage({ file: f }); };
    let r = kept();
    let t = drive(r, 1000, 5, 0, 0.8, 60);
    t = drive(r, t, 10, 50, 5, 60);
    drive(r, t, 100, 100, 6, 660);
    near(r.value(), 6, 0.3, 'old range first, new one after driving off');
    r = kept();
    t = 1000;
    for (let km = 60; km <= 660; km += 30) t = drive(r, t, 2, 0, 0.8, km);
    drive(r, t, 100, 100, 6, 660);
    near(r.value(), 6, 0.6, 'in steps of 30 km');
    r = kept();
    t = drive(r, 1000, 400, 100, 6, 60);
    drive(r, t, 60, 100, 6, 110);
    assert(r.value() > 7.8, 'a better forecast later in the drive is no refuel');
    // no valid range for the first 4 km
    r = kept();
    t = drive(r, 1000, 150, 100, 6, null);
    drive(r, t, 100, 100, 6, 660);
    near(r.value(), 6, 0.1, 'first range of the start after 4 km');
    // the app keeps running at the petrol station (head unit asleep), the new range comes after driving off
    r = kept();
    t = drive(r, 1000, 400, 100, 6, 60);
    t = drive(r, t, 2, 0, 0.8, 50) + 8 * 60000;
    t = drive(r, t, 10, 50, 5, 50);
    drive(r, t, 100, 100, 6, 660);
    near(r.value(), 6, 0.3, 'app still running');
    // downhill from home: the forecast climbs by itself
    const f = tmpFile();
    fs.writeFileSync(f, JSON.stringify({ v: 1, distKm: 400, fuelL: 24, rangeKm: 800, since: null }));
    r = new RefuelAverage({ file: f });
    t = 1000;
    for (let i = 0; i < 216; i++) t = drive(r, t, 1, 50, 1.2, 800 + Math.floor(i / 4.8));
    near(r.value(), 6, 0.1, 'kept');
});

test('hybrid: charging stays no refuel over the first km', () => {
    const f = tmpFile();
    fs.writeFileSync(f, JSON.stringify({ v: 1, all: true, distKm: 100, fuelL: 2, evKwh: 10, evKm: 100, edrive: 60, rangeKm: 425, eRangeKm: 5, since: null }));
    const r = new RefuelAverage({ file: f });
    let t = 1000;
    for (let i = 0; i < 300; i++) t = electric(r, t, 1, 50, 8, 475 - Math.floor(i / 72), 55 - Math.floor(i / 72));
    assert(r.edriveKm() > 60, 'kept');
});

test('hybrid: km with an unknown fuel flow give no average instead of a too low one', () => {
    const f = tmpFile();
    const r = new RefuelAverage({ file: f });
    let t = electric(r, 1000, 361, 50, 8, 420, 40);
    for (let i = 0; i < 180; i++) { t += 1000; r.update({ speedKmh: 100, lPerHour: null, engineOn: true, electrified: true, hvKw: 0, rangeKm: 420, eRangeKm: 38 }, t); }
    assert.strictEqual(r.value(), null);
    r.save();
    assert.strictEqual(new RefuelAverage({ file: f }).value(), null, 'also after the next start');
});

test('a folder that cannot be written is reported once, not at every tick', () => {
    const lines = [];
    const r = new RefuelAverage({ file: path.join(os.tmpdir(), 'lc-refuel-missing-' + process.pid, 'x', 'refuel-avg.json'), log: (m) => lines.push(m) });
    drive(r, 1000, 200, 100, 6, 500);
    assert.strictEqual(lines.length, 1, lines.join(' / '));
});

test('electric km next to the car\'s trip counter belong to the same trip', () => {
    const e = new TripEdrive();
    assert.strictEqual(e.update(0, 0), 0);
    let v;
    for (let i = 1; i <= 100; i++) v = e.update(i / 10, i / 10);
    near(v, 10, 0.001, 'all electric');
    for (let i = 101; i <= 120; i++) v = e.update(i / 10, 10);
    near(v, 10, 0.001, 'engine km do not count');
    assert.strictEqual(e.update(0, 10), 0, 'a new trip starts at 0 while the app keeps running');
    near(e.update(2, 12), 2, 0.001, 'new trip');
    assert.strictEqual(e.update(2.1, null), null, 'no electric car');
    const mid = new TripEdrive();
    assert.strictEqual(mid.update(300, 0), null, 'joined in the middle of a trip: unknown');
    assert.strictEqual(mid.update(301, 1), null);
});

// ---- the app's real start: the demo picture is shown until the first car signal ----
const APP = path.join(__dirname, '..', 'apps', 'livecockpit');
let appDef = null;
let snap = null;          // what the car reports now
const noop = () => {};
class Dummy {}
const anyMethod = new Proxy(Dummy.prototype, { get: (o, k) => (k in o || typeof k === 'symbol' ? o[k] : noop) });
const Stub = function () { return Object.create(anyMethod); };
const STUBS = {
    './kit/mgu': { SPEC: { version: 'test' }, run: (d) => { appDef = d; } },
    './kit/fonts': {}, './kit/i18n': { t: (s) => s, getLanguage: () => 'en', setLanguage: noop }, './bmw_font': { installStockBmwFonts: noop, getFontStatus: noop },
    './signals': { SignalHub: class { start() {} stop() {} syncDemand() {} resolvedUnits() { return {}; } snapshot() { return Object.assign({}, snap); } } },
    './overlay_renderer': { OverlayRenderer: Stub }, './carplay_safe': { CarplaySafeArea: Stub }, './cluster_map': { ClusterMap: Stub },
    './bmw_nav_priority': { BmwNavPriority: Stub }, './vehicle_gate': { VehicleGate: Stub, uplinkLookup: noop }, './log_sender': { LogSender: Stub },
    './install_check': { InstallCheck: Stub },
};
async function startApp(stored, logs) {
    const load = Module._load;
    Module._load = function (req, parent, isMain) { return Object.prototype.hasOwnProperty.call(STUBS, req) ? STUBS[req] : load.call(this, req, parent, isMain); };
    try { require(path.join(APP, 'main.js')); } finally { Module._load = load; }
    const file = tmpFile();
    if (stored) fs.writeFileSync(file, JSON.stringify(stored));
    const log = { info: (m) => logs.push(m), warn: noop, error: noop, debug: noop };
    const values = { vehicle: 'auto', enabled: true };
    snap = DEMO;
    const app = await appDef.background({ dataDir: path.dirname(file), log, settings: { values, get: (k) => values[k], set: noop, onChange: noop } });
    let t = Date.now() + 1000;
    return { app, file, run: (sec, s) => { snap = s; let m; for (let i = 0; i < sec * 4; i++) { t += 250; m = app.computeModel(t); } return m; } };
}
const NONE = { demo: false, rpm: 0, speedKmh: 0, hvKw: null, hvKwMeasured: null, soc: null, erangeKm: null, frangeKm: null, oilTempC: null, tripDistKm: null, bcFuelLPer100km: null, dmeFuelLh: null };
const DEMO = Object.assign({}, NONE, { demo: true, smeAnswered: true, speedKmh: 72, hvKw: 14.2, hvKwMeasured: 14.2, soc: 60, erangeKm: 31, frangeKm: 410, oilTempC: 80, gear: 5, tripDistKm: 42.6 });

test('app start: the demo picture leaves nothing behind in a combustion car', async () => {
    for (const range of [300, 400, 600]) {
        const logs = [];
        const a = await startApp({ v: 1, distKm: 300, fuelL: 24, rangeKm: range, since: null }, logs);
        near(a.run(5, DEMO).efficiency.refuelAvgFuelL100, 8, 0.001, 'kept during the demo, range ' + range);
        // speed before the engine speed: the type is still the default 'phev'
        a.run(1, Object.assign({}, NONE, { speedKmh: 50 }));
        const m = a.run(120, Object.assign({}, NONE, { speedKmh: 90, rpm: 1800, oilTempC: 80, frangeKm: range, dmeFuelLh: 6 }));
        a.app.cleanup();
        assert.strictEqual(m.profile.vehicleType, 'ice');
        near(m.efficiency.tripAvgFuelL100, 6.67, 0.05, 'since start');
        near(m.efficiency.refuelAvgFuelL100, 7.99, 0.02, 'since refuel, range ' + range);
        const d = JSON.parse(fs.readFileSync(a.file, 'utf8'));
        assert.deepStrictEqual([d.edrive, d.evKm, d.evKwh], [0, 0, 0]);
        assert.deepStrictEqual(logs.filter((l) => /energy:|refuel average/.test(l)), []);
    }
});

test('app start: a hybrid keeps its sums, an electric car is not taken for a hybrid', async () => {
    const logs = [];
    const a = await startApp({ v: 1, all: true, distKm: 100, fuelL: 2, evKwh: 10, evKm: 100, edrive: 60, rangeKm: 560, eRangeKm: 20, since: null }, logs);
    a.run(3, DEMO);
    const m = a.run(360, Object.assign({}, NONE, { speedKmh: 50, hvKw: 12, hvKwMeasured: 8, erangeKm: 20, frangeKm: 560, oilTempC: 60, tripDistKm: 0.5 }));
    a.app.cleanup();
    assert.strictEqual(m.profile.vehicleType, 'phev');
    near(m.efficiency.tripAvgEvKwh100, 16, 0.1, 'electric average since start');
    assert.strictEqual(m.efficiency.tripAvgFuelL100, 0);
    near(m.efficiency.refuelAvgFuelL100, 100 * 2 / 105, 0.02, 'fuel since refuel');
    near(m.efficiency.refuelAvgEvKwh100, 100 * 10.8 / 105, 0.05, 'battery since refuel');
    assert(logs.some((l) => /^energy: phev engine=0 kw=12\.0\/8\.0/.test(l)), logs.join('\n'));
    const b = await startApp(null, []);
    b.run(3, DEMO);
    assert.strictEqual(b.run(10, Object.assign({}, NONE, { speedKmh: 50, hvKw: 9, soc: 70, erangeKm: 300 })).profile.vehicleType, 'bev');
    b.app.cleanup();
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try { await fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
    }
    if (failed) { console.log(failed + ' refuel average test(s) failed.'); process.exit(1); }
    console.log('All ' + tests.length + ' refuel average tests passed.');
})();
