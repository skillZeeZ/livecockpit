'use strict';
// SpeedStats: top speed per drive into the log and the Send-logs state.
const assert = require('assert');
const path = require('path');
const { SpeedStats, STOP_MS } = require(path.join(__dirname, '..', 'apps', 'livecockpit', 'speed_stats'));

function mk() {
    const lines = [];
    return { lines, stats: new SpeedStats({ info: (m) => lines.push(m) }) };
}
const raw = (kmh) => Math.round(kmh * 64);

// a drive up to 213 km/h: steps logged from 100 on, once each; drive end after a minute standing
{
    const { lines, stats } = mk();
    let t = 0;
    const feed = (k) => { stats.feed(k, raw(k), t); t += 100; };
    [0, 3, 30, 80, 99.9, 100.2, 104, 109, 111, 150, 180.5, 181, 213.4, 200, 120, 50].forEach(feed);
    assert.deepStrictEqual(lines, [
        'speed: new top 100.2 km/h (raw 6413)',
        'speed: new top 111 km/h (raw 7104)',
        'speed: new top 150 km/h (raw 9600)',
        'speed: new top 180.5 km/h (raw 11552)',
        'speed: new top 213.4 km/h (raw 13658)',
    ]);
    assert.strictEqual(stats.stats().currentDrive.topKmh, 213.4);
    feed(0);
    t += STOP_MS - 1000; feed(0.5);   // not yet a minute
    assert.strictEqual(stats.stats().drives.length, 0);
    t += 1000; feed(0);
    assert.strictEqual(lines[lines.length - 1].indexOf('speed: drive ended - top 213.4 km/h (raw 13658)'), 0);
    const st = stats.stats();
    assert.strictEqual(st.currentDrive, null);
    assert.strictEqual(st.drives.length, 1);
    assert.strictEqual(st.drives[0].topKmh, 213.4);
    assert.strictEqual(st.topSinceStartKmh, 213.4);
}

// a reading that sticks at 180: the log shows 180 as the last step, the raw value with it
{
    const { lines, stats } = mk();
    let t = 0;
    [20, 120, 170, 180, 180, 180, 180].forEach((k) => { stats.feed(k, raw(k), t); t += 1000; });
    assert.strictEqual(lines[lines.length - 1], 'speed: new top 180 km/h (raw 11520)');
    assert.strictEqual(stats.stats().currentDrive.topRaw, 11520);
}

// a short stop (traffic light) does not end the drive; a new drive after the end starts fresh
{
    const { lines, stats } = mk();
    let t = 0;
    stats.feed(130, raw(130), t); t += 1000;
    stats.feed(0, 0, t); t += 30000;
    stats.feed(0, 0, t); t += 1000;
    stats.feed(60, raw(60), t); t += 1000;
    assert.strictEqual(stats.stats().drives.length, 0);
    stats.feed(0, 0, t); t += STOP_MS;
    stats.feed(0, 0, t);
    assert.strictEqual(stats.stats().drives.length, 1);
    stats.feed(40, raw(40), t + 1000);
    stats.feed(105, raw(105), t + 2000);
    assert.strictEqual(lines[lines.length - 1], 'speed: new top 105 km/h (raw 6720)');
    assert.strictEqual(stats.stats().currentDrive.topKmh, 105);
    assert.strictEqual(stats.stats().topSinceStartKmh, 130);
}

// junk is ignored; no log object is fine
{
    const s = new SpeedStats(null);
    s.feed(NaN, 0, 0); s.feed(-3, 0, 0); s.feed(undefined, 0, 0);
    assert.strictEqual(s.stats().topSinceStartKmh, null);
    s.feed(150, raw(150), 0); s.feed(160, raw(160), 1);
    assert.strictEqual(s.stats().topSinceStartKmh, 160);
}

console.log('speed_stats_test: ok');
