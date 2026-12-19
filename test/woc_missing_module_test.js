'use strict';
// cockpit-fullview activate puts cinemo_view_locate.js into a waze-on-cluster version that requires it
// but was shipped without it (upstream 0.17.0), so that version's deactivate (and the Store update) works again.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const fv = require('../tools/cockpit-fullview/files/cockpit_fullview.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'woc-fix-'));
const woc = path.join(tmp, 'woc');
const cr = path.join(tmp, 'cr');
const broken = path.join(woc, 'versions', '0.17.0');
const good = path.join(woc, 'versions', '2.9.13');
const old = path.join(woc, 'versions', '0.16.0');
for (const d of [broken, good, old, cr]) fs.mkdirSync(d, { recursive: true });
const SRC = path.join(__dirname, '..', 'tools', 'cockpit-fullview', 'files');
fs.writeFileSync(path.join(broken, 'carplay_patch.js'), "var viewLocate = require('./cinemo_view_locate.js');\n");
fs.writeFileSync(path.join(good, 'carplay_patch.js'), "var viewLocate = require('./cinemo_view_locate.js');\n");
fs.writeFileSync(path.join(good, 'cinemo_view_locate.js'), '// theirs\n');
fs.writeFileSync(path.join(old, 'carplay_patch.js'), '// no such require\n');

const res = fv.activate({ wocDir: woc, crDir: cr, skipSystemctl: true, mockLog: path.join(tmp, 'log') });
assert.ok(/waze-on-cluster repaired: 0\.17\.0\/cinemo_view_locate\.js/.test(res.status), res.status);
assert.ok(fs.readFileSync(path.join(broken, 'cinemo_view_locate.js')).equals(fs.readFileSync(path.join(SRC, 'cinemo_view_locate.js'))));
assert.strictEqual(fs.readFileSync(path.join(good, 'cinemo_view_locate.js'), 'utf8'), '// theirs\n', 'existing file kept');
assert.ok(!fs.existsSync(path.join(old, 'cinemo_view_locate.js')), 'not added where not required');
if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(broken, 'cinemo_view_locate.js')).mode & 0o777, 0o644);

// the bundled module loads on its own deps? It requires carplay_locate.js and x86_flow.js, which 0.17.0 has; here just syntax
childProcess.execFileSync(process.execPath, ['--check', path.join(SRC, 'cinemo_view_locate.js')]);

const res2 = fv.activate({ wocDir: woc, crDir: cr, skipSystemctl: true, mockLog: path.join(tmp, 'log') });
assert.ok(!/repaired:/.test(res2.status), 'idempotent: ' + res2.status);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('woc_missing_module: ok');
