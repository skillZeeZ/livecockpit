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

let failed = 0;
for (const [name, fn] of tests) {
    try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
}
if (failed) { console.log(failed + ' refuel average test(s) failed.'); process.exit(1); }
console.log('All ' + tests.length + ' refuel average tests passed.');
