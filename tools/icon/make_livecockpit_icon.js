#!/usr/bin/env node
'use strict';
/*
 * LiveCockpit app icon (140x140 PNG): the KOMBI4 silhouette, both dials as arcs, a route with a
 * navigation arrow running through the middle ("the map lives in the cockpit").
 *   node tools/icon/make_livecockpit_icon.js [out.png]      (default apps/livecockpit/icon.png)
 * Drawn with the vendored kit canvas, so no image tools are needed.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas.js'));

const S = 140;
const W = [236, 242, 250, 255];
const BLUE = [63, 176, 255, 255];
const BLUE_SOFT = [63, 176, 255, 90];
const DIM = [236, 242, 250, 70];

function draw() {
    const cv = new Canvas(S, S);
    cv.clear([0, 0, 0, 0]);
    // tile: deep navy, rounded like the iDrive app tiles
    cv.card(2, 2, S - 4, S - 4, 30, [[0, [22, 36, 58, 255]], [1, [5, 9, 16, 255]]]);
    cv.strokeRoundRect(2, 2, S - 4, S - 4, 30, 2, [120, 160, 210, 70]);

    // left dial (speed): white scale, blue band on the lower part like the BMW speed scale
    const lc = [42, 76];
    cv.arc(lc[0], lc[1], 34, 40, 195, 345, DIM);
    cv.arc(lc[0], lc[1], 34, 40, 195, 285, BLUE, { round: true });
    cv.arc(lc[0], lc[1], 40, 47, 195, 285, BLUE_SOFT);
    // right dial (rev counter)
    const rc = [98, 76];
    cv.arc(rc[0], rc[1], 34, 40, 15, 165, DIM);
    cv.arc(rc[0], rc[1], 34, 40, 75, 165, W, { round: true });

    // route through the middle (smooth S), ending in the navigation arrow
    const route = [];
    for (let i = 0; i <= 24; i++) {
        const t = i / 24;
        route.push([70 - 9 * Math.sin(t * Math.PI * 1.6), 124 - t * 56]);
    }
    cv.polyline(route, 12, [8, 30, 60, 255]);
    cv.polyline(route, 8, BLUE);
    // two-tone chevron like the CarPlay / BMW navigation arrow
    cv.triangle([[70, 24], [70, 58], [48, 70]], W);
    cv.triangle([[70, 24], [92, 70], [70, 58]], [176, 196, 222, 255]);
    return cv;
}

if (require.main === module) {
    const out = process.argv[2] || path.join(ROOT, 'apps', 'livecockpit', 'icon.png');
    const png = draw().png();
    if (png.length > 128 * 1024) throw new Error('icon larger than 128 KiB');
    fs.writeFileSync(out, png);
    process.stdout.write(out + ' (' + png.length + ' bytes)\n');
}

module.exports = { draw };
