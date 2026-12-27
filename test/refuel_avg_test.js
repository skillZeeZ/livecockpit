#!/usr/bin/env node
'use strict';
// LiveCockpit's own "Ø ab Tanken": integration, persistence and refuel detection.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RefuelAverage } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'refuel_avg.js'));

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

let failed = 0;
for (const [name, fn] of tests) {
    try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
}
if (failed) { console.log(failed + ' refuel average test(s) failed.'); process.exit(1); }
console.log('All ' + tests.length + ' refuel average tests passed.');
