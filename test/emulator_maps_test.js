'use strict';
// The emulator's "Karten im Kombiinstrument": the rules of Robert's page (what is greyed, what waits for a
// restart, how far the HUD map moves) and the rows the display shows for them.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const bench = path.join(__dirname, '..', 'bench');
const maps = require(path.join(bench, 'maps_emulator'));
global.window = {};
require(path.join(bench, 'idrive_maps'));

const set = (key, value) => maps.command({ cmd: 'set', key, value });
const ok = (r) => assert.strictEqual(r.ok, true, r.reason);
const no = (r) => assert.strictEqual(r.ok, false);
const rows = (phoneOn) => window.IDMaps.main(maps.view(), { set, cmd: maps.command, phoneOn: phoneOn !== false, openLogs() {} }).items;
const row = (id, phoneOn) => rows(phoneOn).find((r) => r.id === id);

// defaults and refused values
maps.reset();
let v = maps.view();
assert.deepStrictEqual([v.showOn, v.turnCard, v.colours, v.hudSize, v.cardSize, v.aaDpi, v.hideBmwTurn], ['cluster', 'top', 'night', 0, 100, 180, true]);
no(set('showOn', 'phone')); no(set('turnCard', 'phone')); no(set('aaDpi', 155)); no(set('aaDpi', 410)); no(set('cardSize', true));
no(set('constructor', 1)); no(set('__proto__', 1)); no(maps.command(null)); no(maps.command({ cmd: 'hud-move', dir: 'constructor' }));

// HUD rows are greyed until the HUD is chosen; the cluster's rows when it is not
assert.ok(row('hudKeep').off && row('hudSize').off && row('hud-left').off && row('hud-centre').off);
no(set('hudSize', 60)); no(maps.command({ cmd: 'hud-move', dir: 'left' }));
ok(set('showOn', 'hud'));
assert.ok(!row('hudKeep').off && !row('hud-left').off && row('hud-centre').off, 'centre is greyed at 0,0');
assert.ok(row('guide').off && row('turnCard').off && row('cardSize').off && row('example').off);
assert.strictEqual(row('map').label, 'Karte im Kombi: Aus');
assert.strictEqual(row('hud').label, 'Karte im HUD: Wird angezeigt');
assert.strictEqual(row('hud', false).label, 'Karte im HUD: Warten auf Telefon');

// size: "Standard" until it is moved; the map stays inside the 800x480 HUD
assert.strictEqual(row('hudSize').label(55, false), 'Größe: Standard');
for (let i = 0; i < 60; i++) maps.command({ cmd: 'hud-move', dir: 'right' });
v = maps.view();
assert.strictEqual(v.hudBox.x + v.hudBox.w, 800); assert.ok(v.can.right && v.can.left, 'the arrows stay enabled at the edge');
assert.strictEqual(row('hudPos').label, 'Position: ' + v.hudX + ' px rechts');
ok(set('hudSize', 85));
v = maps.view();
assert.ok(v.hudBox.x >= 0 && v.hudBox.x + v.hudBox.w <= 800, 'a wider map is pulled back into the HUD');
assert.strictEqual(row('hudSize').label(85, false), 'Größe: 85 %');
ok(maps.command({ cmd: 'hud-move', dir: 'centre' }));
assert.strictEqual(row('hudPos').label, 'Position: Mitte');

// turn card: its size row goes with it, the example needs it
ok(set('showOn', 'cluster')); ok(maps.command({ cmd: 'example' })); assert.strictEqual(maps.view().example, true);
ok(set('turnCard', 'off'));
assert.strictEqual(row('cardSize'), undefined); assert.ok(row('example').off); no(maps.command({ cmd: 'example' }));

// patches: what waits for the restart, and which button is greyed meanwhile
const states = () => [row('cp').label, row('cpPatch').off, row('cpUnpatch').off, row('aa').label, row('aaPatch').off, row('aaUnpatch').off, !!row('restart')];
assert.deepStrictEqual(states(), ['Status: Gepatcht', true, false, 'Status: Gepatcht', true, false, false]);
ok(maps.command({ cmd: 'unpatch', phone: 'cp' })); ok(maps.command({ cmd: 'unpatch', phone: 'aa' }));
assert.deepStrictEqual(states(), ['Status: Nach Neustart entfernt', true, true, 'Status: Nach Neustart entfernt', false, true, true]);
no(maps.command({ cmd: 'patch', phone: 'cp' })); no(set('aaDpi', 200));
assert.ok(!row('colours').off && !row('sameView').off, 'the CarPlay patch still runs until the restart');
ok(set('sameView', true));
ok(maps.command({ cmd: 'restart' }));
no(set('colours', 'day')); no(set('sameView', false));
assert.ok(row('colours').off && row('colours').sel === -1 && row('colours').help && row('colours').img, 'greyed colours show "—" and the hint');
assert.ok(row('sameView').off && !row('sameView').on); assert.strictEqual(row('aaDpi').label(180, false), 'Zoom: —');
assert.deepStrictEqual(states(), ['Status: Entfernt', false, true, 'Status: Entfernt', false, true, false]);
assert.strictEqual(row('map').label, 'Karte im Kombi: Aus');
ok(maps.command({ cmd: 'patch', phone: 'cp' })); ok(maps.command({ cmd: 'patch', phone: 'aa' })); ok(maps.command({ cmd: 'restart' }));
ok(set('sameView', false)); ok(maps.command({ cmd: 'phone-connected' }));

// Android Auto's zoom applies after a restart, the same view with the next connection
ok(set('aaDpi', 200)); ok(set('sameView', true));
assert.strictEqual(row('aaDpi').label(200, false), 'Zoom: 200 dpi (nach Neustart)');
assert.strictEqual(row('aa').label, 'Status: Nach Neustart gepatcht'); assert.ok(row('restart'));
assert.ok(/\(ab nächster Verbindung\)$/.test(row('sameView').label));
ok(maps.command({ cmd: 'phone-connected' })); assert.ok(!/Verbindung/.test(row('sameView').label));
ok(set('aaDpi', 180)); assert.strictEqual(row('restart'), undefined, 'back at the running value nothing waits');

// every row is unique, and every preview picture is there
const all = rows().concat(window.IDMaps.logs(maps.view(), { cmd() {} }).items);
assert.strictEqual(new Set(rows().map((r) => r.id)).size, rows().length);
all.concat(...all.map((r) => r.options || [])).filter((r) => r.img).forEach((r) => {
    assert.ok(fs.existsSync(path.join(bench, 'maps-previews', 'preview-' + r.img + '.png')), 'preview-' + r.img + '.png');
    assert.ok(r.help, 'caption for ' + r.label);
});
console.log('emulator_maps: ok');
