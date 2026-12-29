#!/usr/bin/env node
/**
 * Unit & integration tests for cockpit-fullview companion tool,
 * Schema 2 catalog.json output, and dual-package MGU Store tarballs.
 */
'use strict';
// LiveCockpit: the vehicle gate needs a car (VIN over UDS); these suites test everything else. See test/vehicle_gate_test.js.
process.env.LIVECOCKPIT_GATE = 'off';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const {
  PROFILE_NAME,
  buildCockpitProfileText,
  activate,
  deactivate
} = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_fullview.js'));
const { readTarEntries, verifyToolPackage, loadExtraCatalogEntries } = require(path.join(ROOT, 'release', 'build_catalog.js'));
const { patchIdriveApps, patchMguStore } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
const { EventEmitter } = require('events');

const SAMPLE_ID7_CONF = [
  '# FullView ID7 profile',
  'fullview_mode = panel-safe',
  'panel_pos = 144,0',
  'shape_bottom = 408x168',
  'shape_top = 374x354',
  '',
  '[waze-on-cluster]',
  'speed_pod = 1',
  'guidance_pod = 1',
  'trip_pod = 1',
  'alert = 1',
  'units = km/h',
  ''
].join('\n');

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-fv-test-'));
}

function testBuildCockpitProfileDisablesPodsOnly() {
  const out = buildCockpitProfileText(SAMPLE_ID7_CONF);
  assert.ok(out.includes('fullview_mode = panel-safe'), 'preserves fullview_mode');
  assert.ok(out.includes('shape_top = 374x354'), 'preserves KOMBI4 top contour mask');
  assert.ok(out.includes('shape_bottom = 408x168'), 'preserves KOMBI4 bottom contour mask');
  assert.ok(out.includes('alert = 1'), 'preserves overspeed red halo alert');
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(out), 'sets speed_pod = 0');
  assert.ok(/^\s*guidance_pod\s*=\s*0\s*$/m.test(out), 'sets guidance_pod = 0');
  assert.ok(/^\s*trip_pod\s*=\s*0\s*$/m.test(out), 'sets trip_pod = 0');
}

function testActivateAndDeactivateWithExistingLocalConf() {
  const tmp = mkTempDir();
  const wocDir = path.join(tmp, 'waze-on-cluster');
  const mockLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(path.join(wocDir, 'vehicles'), { recursive: true });
  fs.writeFileSync(path.join(wocDir, 'vehicles', 'ID7.conf'), SAMPLE_ID7_CONF, 'utf8');
  const origLocal = '# User custom settings\nunits = km/h\nhud_width_pct = 85\n';
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), origLocal, 'utf8');

  const actRes = activate({ wocDir, skipSystemctl: true, mockLog });
  assert.ok(actRes.status.includes(PROFILE_NAME));

  const generatedProfile = fs.readFileSync(path.join(wocDir, 'vehicles', `${PROFILE_NAME}.conf`), 'utf8');
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(generatedProfile));
  assert.ok(/^\s*guidance_pod\s*=\s*0\s*$/m.test(generatedProfile));
  assert.ok(/^\s*trip_pod\s*=\s*0\s*$/m.test(generatedProfile));

  const updatedLocal = fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), 'utf8');
  assert.ok(updatedLocal.includes('units = km/h'), 'preserves existing local.conf settings');
  assert.ok(updatedLocal.includes('hud_width_pct = 85'), 'preserves hud setting');
  assert.ok(/^\s*fullview_profile\s*=\s*ID7-cockpit\s*$/m.test(updatedLocal));
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(updatedLocal));
  const featuresOut = fs.readFileSync(path.join(wocDir, 'features.conf'), 'utf8');
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*1\s*$/m.test(featuresOut), 'must enable hosted_vpp_scale in features.conf');
  assert.ok(/^\s*always_packed\s*=\s*1\s*$/m.test(featuresOut), 'must enable always_packed in features.conf');

  // Idempotent second activate must not overwrite .cockpit-bak backup
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), updatedLocal + '\nspeed_pod = 0\n', 'utf8');
  activate({ wocDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf.cockpit-bak'), 'utf8'), origLocal);

  const deactRes = deactivate({ wocDir, skipSystemctl: true, mockLog });
  assert.ok(deactRes.status.includes('Restored'));
  assert.strictEqual(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), 'utf8'), origLocal);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'features.conf')), false, 'must remove generated features.conf on deactivate');
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'vehicles', `${PROFILE_NAME}.conf`)), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'waze-on-cluster.local.conf.cockpit-bak')), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'cockpit-fullview.state.json')), false);

  const calls = fs.readFileSync(mockLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.length >= 2 && calls.every((c) => c === 'systemctl try-restart waze-on-cluster.service'));

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testRepairAndRestoreStaleClusterRenderLocalConf() {
  const tmp = mkTempDir();
  const wocDir = path.join(tmp, 'waze-on-cluster');
  const crDir = path.join(tmp, 'cluster-render');
  const mockLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(wocDir, { recursive: true }); // open-source woc: no vehicles/ID7.conf
  fs.mkdirSync(crDir, { recursive: true });
  const staleCr = 'panel_scene_id = 0x010004f0\npanel_fallback_scene_id = 0x01000400\n';
  fs.writeFileSync(path.join(crDir, 'cluster-render.local.conf'), staleCr, 'utf8');

  const actRes = activate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.ok(actRes.status.includes('repaired stale cluster-render.local.conf'), 'must report stale cluster-render repair');
  const repaired = fs.readFileSync(path.join(crDir, 'cluster-render.local.conf'), 'utf8');
  assert.ok(/^\s*panel_scene_id\s*=\s*0x010004f8\s*$/m.test(repaired), 'must repair panel_scene_id to 0x010004f8');
  assert.ok(/^\s*panel_yield_slots\s*=\s*0x202\s*$/m.test(repaired), 'must configure panel_yield_slots = 0x202 for steering-wheel Phone/Media list');
  assert.ok(/^\s*hud_yield_slots\s*=\s*0x321,0x322\s*$/m.test(repaired), 'must configure hud_yield_slots = 0x321,0x322 for HUD calls/lists');
  assert.ok(/^\s*panel_linger_ms\s*=\s*300\s*$/m.test(repaired), 'must configure panel_linger_ms = 300 for fast call yield');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak'), 'utf8'), staleCr);
  const featOpen = fs.readFileSync(path.join(wocDir, 'features.conf'), 'utf8');
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*1\s*$/m.test(featOpen) && /^\s*always_packed\s*=\s*1\s*$/m.test(featOpen), 'open-source woc without vehicles/ID7.conf must still get features.conf acceleration');

  // Idempotent second run must not clobber backup
  activate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak'), 'utf8'), staleCr);

  const deactRes = deactivate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.ok(deactRes.status.includes('Restored'));
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf'), 'utf8'), staleCr);
  assert.strictEqual(fs.existsSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak')), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'features.conf')), false, 'must remove generated features.conf on deactivate');

  // Fresh cluster-render dir without pre-existing cluster-render.local.conf: creates it and removes it cleanly on deactivate
  const crFreshDir = path.join(tmp, 'cluster-render-fresh');
  fs.mkdirSync(crFreshDir, { recursive: true });
  activate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog });
  const freshConf = fs.readFileSync(path.join(crFreshDir, 'cluster-render.local.conf'), 'utf8');
  assert.ok(/^\s*panel_yield_slots\s*=\s*0x202\s*$/m.test(freshConf), 'fresh crDir must get panel_yield_slots = 0x202');
  assert.ok(/^\s*hud_yield_slots\s*=\s*0x321,0x322\s*$/m.test(freshConf), 'fresh crDir must get hud_yield_slots = 0x321,0x322');
  assert.ok(/^\s*panel_linger_ms\s*=\s*300\s*$/m.test(freshConf), 'fresh crDir must get panel_linger_ms = 300');
  activate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog }); // idempotent second call
  deactivate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.existsSync(path.join(crFreshDir, 'cluster-render.local.conf')), false, 'deactivate must remove newly generated cluster-render.local.conf');

  const calls = fs.readFileSync(mockLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.includes('systemctl try-restart cluster-render.service'), 'must try-restart cluster-render.service');
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testSharesBmwFontsReadablyAndRemovesThem() {
  const tmp = mkTempDir();
  const src = path.join(tmp, 'hmi-font');
  const crDir = path.join(tmp, 'cluster-render');
  const wocDir = path.join(tmp, 'woc-absent');
  fs.mkdirSync(src);
  fs.mkdirSync(crDir);
  fs.writeFileSync(path.join(src, 'BMWTARG.ttf'), Buffer.from('regular-font'));
  fs.writeFileSync(path.join(src, 'BMWTALG.ttf'), Buffer.from('light-font'));
  // The whole HMI font dir is mirrored, not only the Regular/Light pair: any extra BMW face
  // (bold/medium/drive-mode labels/... under whatever name) must be copied too, and ignored non-fonts.
  fs.writeFileSync(path.join(src, 'BMWTABG.otf'), Buffer.from('bold-font'));
  fs.writeFileSync(path.join(src, 'readme.txt'), Buffer.from('not-a-font'));
  const res = activate({ wocDir, crDir, skipSystemctl: true, fontSrcDir: src });
  assert.ok(res.status.includes('shared BMW fonts'), res.status);
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'fonts', 'BMWTARG.ttf'), 'utf8'), 'regular-font');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'fonts', 'BMWTALG.ttf'), 'utf8'), 'light-font');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'fonts', 'BMWTABG.otf'), 'utf8'), 'bold-font');
  assert.strictEqual(fs.existsSync(path.join(crDir, 'fonts', 'readme.txt')), false, 'non-font not mirrored');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(path.join(crDir, 'fonts', 'BMWTARG.ttf')).mode & 0o777, 0o644);
    assert.strictEqual(fs.statSync(path.join(crDir, 'fonts')).mode & 0o777, 0o755);
  }
  const again = activate({ wocDir, crDir, skipSystemctl: true, fontSrcDir: src });
  assert.ok(!again.status.includes('shared BMW fonts'), 'second activate copies nothing');
  const missing = activate({ wocDir, crDir: path.join(tmp, 'cr2'), skipSystemctl: true, fontSrcDir: path.join(tmp, 'none') });
  assert.ok(!/BMW fonts not shared/.test(missing.status), 'no source fonts: silent');
  deactivate({ wocDir, crDir, skipSystemctl: true });
  assert.strictEqual(fs.existsSync(path.join(crDir, 'fonts')), false, 'deactivate removes the copies');
  assert.strictEqual(fs.existsSync(path.join(src, 'BMWTARG.ttf')), true, 'originals untouched');
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testActivateNoOpWhenWazeAbsent() {
  const tmp = mkTempDir();
  const missingWoc = path.join(tmp, 'does-not-exist');
  const missingCr = path.join(tmp, 'cr-absent');
  const res = activate({ wocDir: missingWoc, crDir: missingCr, skipSystemctl: true });
  assert.ok(res.status.includes('skipped'));
  assert.strictEqual(fs.existsSync(missingWoc), false);
  const deact = deactivate({ wocDir: missingWoc, crDir: missingCr, skipSystemctl: true });
  assert.ok(deact.status.includes('nothing to restore'));
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testAppRequiresAndSchema2Catalog() {
  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'livecockpit', 'app.json'), 'utf8'));
  assert.strictEqual(appJson.requires['cluster-render'], '2.9.22');
  assert.strictEqual(appJson.requires['waze-on-cluster'], '2.9.15');
  assert.strictEqual(appJson.requires['cockpit-fullview'], '1.3.0');

  const dryRes = childProcess.execFileSync(
    process.execPath,
    [path.join(ROOT, 'release', 'build_catalog.js'), '--repo', 'skillZeeZ/livecockpit', '--dry-run'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.ok(dryRes.includes('Schema 2 catalog.json'));

  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'catalog.json'), 'utf8'));
  assert.strictEqual(catalog.schema, 2);
  assert.ok(Array.isArray(catalog.components), 'Schema 2 catalog components must be an array');
  assert.strictEqual(catalog.components.length, 2);

  const toolEntry = catalog.components.find((c) => c.id === 'cockpit-fullview');
  const appEntry = catalog.components.find((c) => c.id === 'livecockpit');
  assert.ok(toolEntry && toolEntry.kind === 'tool' && toolEntry.artifact && toolEntry.artifact.sha256);
  assert.ok(appEntry && appEntry.kind === 'app' && appEntry.artifact && appEntry.artifact.sha256);
  assert.ok(toolEntry.texts && toolEntry.texts['zh-CN'] && toolEntry.texts['zh-CN'].title, 'tool catalog entry must include zh-CN texts');
  assert.ok(appEntry.texts && appEntry.texts['zh-CN'] && appEntry.texts['zh-CN'].title, 'app catalog entry must include zh-CN texts');
  assert.ok(toolEntry.texts && toolEntry.texts['zh-TW'] && toolEntry.texts['zh-TW'].title, 'tool catalog entry must include zh-TW texts');
  assert.ok(appEntry.texts && appEntry.texts['zh-TW'] && appEntry.texts['zh-TW'].title, 'app catalog entry must include zh-TW texts');
  assert.strictEqual(appEntry.requires['cockpit-fullview'], toolEntry.version);

  const toolTgz = path.join(ROOT, 'dist', toolEntry.artifact.name);
  const verifiedTool = verifyToolPackage(toolTgz);
  assert.strictEqual(verifiedTool.id, 'cockpit-fullview');
  const entries = readTarEntries(toolTgz);
  assert.ok(entries.has('component.json'));
  assert.ok(entries.has('files/cockpit_fullview.js'));
  assert.ok(entries.has('files/center_mirror.js') && entries.has('units/cockpit-fullview-center.service'), 'mgu-deploy refuses a listed unit that is not packed');

  const mguStoreMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'mgu-store.json'), 'utf8'));
  assert.ok(mguStoreMeta.apps && mguStoreMeta.apps.livecockpit);
}

function testFullviewUpstreamPatcherAndExtraCatalog() {
  const tmp = mkTempDir();
  const idriveRoot = path.join(tmp, 'idrive-apps');
  const crDir = path.join(idriveRoot, 'native', 'cluster-render');
  const wocDir = path.join(idriveRoot, 'native', 'waze-on-cluster');
  const wocAppDir = path.join(idriveRoot, 'apps', 'robertn_waze_cluster');
  fs.mkdirSync(path.join(crDir, 'kit'), { recursive: true });
  fs.mkdirSync(path.join(crDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocDir, 'patch'), { recursive: true });
  fs.mkdirSync(path.join(wocDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocAppDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocAppDir, 'package'), { recursive: true });

  fs.writeFileSync(path.join(crDir, 'kit', 'map_geometry.h'), 'constexpr uint32_t kMapAreaWidth = 1088;\nconstexpr uint32_t kMapAreaHeight = 480;\n', 'utf8');
  fs.writeFileSync(path.join(crDir, 'kit', 'map_geometry.cpp'), 'if (tex_w > kMapAreaWidth || tex_h > kMapAreaHeight)\n        return "texture larger than the 1088x480 map area";\n', 'utf8');
  const origAtlas = 'const char *const kAtlasFragmentShader = R"(#version 100\nvoid main() { gl_FragColor = vec4(1.0); })";\n';
  const origBlock = 'const char *const kBlockFragmentShader = R"(#version 100\nvoid main() { gl_FragColor = vec4(1.0); })";\n';
  fs.writeFileSync(path.join(crDir, 'kit', 'yuv_atlas.cpp'), origAtlas, 'utf8');
  fs.writeFileSync(path.join(crDir, 'kit', 'block_pack.cpp'), origBlock, 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'video_layer.h'), [
    'struct VideoEdge {',
    '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0;',
    '    bool on() const { return top || bottom; }',
    '    bool operator==(const VideoEdge &o) const',
    '    {',
    '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur;',
    '    }',
    '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
    '};',
    'extern const char *const kEdgeAtlasFragmentShader;',
    'std::string edge_block_shader(bool indexed);',
    'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect);',
    '    void make_edge_quads();',
    '    void drop_edge_quads();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'video_layer.cpp'), [
    'VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
    'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)',
    'bool VideoLayer::make_atlas_quads(Graph *g)',
    '{',
    '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
    '    atlas_quad_ = g->quad(atlas_effect_, drawn_params().rect);',
    '    return atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&',
    '           g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&',
    '           g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);',
    '}',
    '',
    'bool VideoLayer::make_block_quads(Graph *g)',
    '{',
    '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
    '    block_quad_ = g->quad(block_effect_, drawn_params().rect);',
    '    return block_quad_ && g->turn(block_quad_, drawn_params().turn()) && g->texture(block_quad_, "u_image", block_buf_[0]) &&',
    '           (!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1)) &&',
    '           g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&',
    '           g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);',
    '}',
    '',
    'void VideoLayer::drop_quads()',
    '{',
    '    if (atlas_quad_) g_->drop_quad(atlas_quad_);',
    '    if (block_quad_) g_->drop_quad(block_quad_);',
    '    drop_edge_quads();',
    '}',
    '',
    'bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect)',
    '{',
    '    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])))',
    '        return false;',
    '    edge_ = e;',
    '    edge_fx_[0] = atlas_effect;',
    '    edge_fx_[1] = block_effect;',
    '    if (g_) {',
    '        drop_edge_quads();',
    '        make_edge_quads();',
    '    }',
    '    return true;',
    '}',
    '    blocks_shown_ = parked_ = false;',
    '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */',
    '        drop_edge_quads();',
    '        make_edge_quads();',
    '    }',
    '    set_opacity();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'compositor.h'), [
    '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */',
    '    bool edge_tried_ = false;',
    '    bool edge_effects();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'stack.h'),
    'struct StackItem {\n    bool shown = true;   /* its pixels are on the display (Layer::on_display) */\n};\n', 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'stack.cpp'),
    '            (i < floor ? r.suspended : r.drawn).push_back(it.id);\n', 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'compositor.cpp'), [
    '    const StackItem key = *anchor;',
    '    bool moved = false;',
    '        it.under = over ? (card ? -2 : -1) : (card ? 1 : 2);',
    '    for (int fx : edge_fx_)',
    '        if (fx) gpu_->drop_effect(fx);',
    '    return edge_fx_[0] != 0;',
    '}',
    '                if (ed.on() && !edge_effects())',
    '                    ed = VideoEdge();',
    '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
    '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1])) {',
    'if (!h.shown || !h.edge.on() || x0 < h.rect.x',
    'return lh && lh->host.edge.on() ? clamped(lh->host.edge) : VideoEdge();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'server.cpp'), [
    '{"host_edge", "1"},',
    '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur"};',
    '    static const double edge_max[] = {720, 720, 360, 4096, 32};',
    '    double ev[5] = {0, 0, 0, 0, 0};',
    '    for (size_t i = 0; i < 5; i++)',
    '    h.edge.dim = (uint32_t)ev[3];',
    '    h.edge.blur = (uint32_t)ev[4];'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'component.json'), JSON.stringify({ id: 'cluster-render', kind: 'tool', version: '0.8.13' }), 'utf8');
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'tex_size = 1088x480\nhosted_vpp_scale = 0\nalways_packed = 0\nidle_ms = 60000\nstall_ms = 6000\n', 'utf8');
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'patchd.js'),
    "function planArgs(panel, mode) {\n    var args = ['--panel', panel];\n    return args;\n}\nvar keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;\nfunction handle(msg, sock) {\n    if (msg.cmd === 'reboot') { rebootCmd(sock); return; }\n    return msg;\n}\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'aapd_conf.js'),
    "var G = {\n    shown: { codec: STREAM, ui: { x: 0, y: 0, w: 1280, h: 564 }, safe: { x: 336, y: 84, w: 592, h: 432 } },\n};\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'carplay_locate.js'),
    "var MAP_URL = 'maps:/car/instrumentcluster/map';\nvar ALT_URL = 'maps:/car/instrumentcluster';\nvar SHOWUI_URL = MAP_URL;\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'carplay_patch.js'),
    [
      'var RES_DEFAULT = { w: 1088, h: 480, mmw: 138, mmh: 61 };',
      'function resState(buf, r) {',
      '    var g = readRes(buf, r);',
      '    var ours = g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh;',
      '    return ours;',
      '}',
      'function resFor(panel, res, safe) {',
      '    var w = 1632, h = 720, dw = 1088, dh = 480, x0 = 0, x1 = 100, y0 = 0, y1 = 100;',
      '    var d = { safew: 100, safeh: 100, safex: 0, safey: 0 };',
      '    var g = { w: w, h: h, mmw: RES_DEFAULT.mmw, mmh: RES_DEFAULT.mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };',
      '    return g;',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feed.h'),
    'class MapFeed {\n    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */\n    bool unseen_ = false;\n};\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feed.cpp'),
    [
      'namespace {',
      'const char *const kNotTaken = "the cluster renderer does not take it";',
      '',
      '}  // namespace',
      '    } else if (cfg_.target == "hud" && cfg_.scale_down) {',
      '        shape_.radius = cfg_.hud_round_corners ? (dh / 12 > 6 ? dh / 12 : 6) : 0;',
      '        shape_.black = cfg_.hud_black_background;',
      '    }',
      'void MapFeed::poll(int64_t now_ms) {',
      '    send_pending(now_ms);',
      '    if (connected_ && !client_.connected()) {',
      '    }',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(wocDir, 'src', 'main.cpp'), '        server.tick(now, guided && guidance.guiding() == 1);\n        feed.set_bmw_route(guided && guidance.bmw_route());\n', 'utf8');
  fs.writeFileSync(path.join(wocDir, 'component.json'), JSON.stringify({ id: 'waze-on-cluster', kind: 'tool', version: '0.14.15', requires: { 'cluster-render': '0.5.3' } }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'release.json'), JSON.stringify({ requires: { 'waze-on-cluster': '0.14.2' } }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'package', 'package.json'), JSON.stringify({ name: 'robertn_waze_cluster', version: '0.6.16' }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'mgu-app.json'), JSON.stringify({ id: 'robertn_waze_cluster', version: '0.6.16' }), 'utf8');
  fs.writeFileSync(
    path.join(wocAppDir, 'src', 'waze_cluster_control.js'),
    "const SIZE = '1088x480';\nfunction outdated(ps) { return !!((ps.mode && ps.mode !== 'avb') || (ps.panel && ps.panel !== 'high') ||\n            (ps.res && ps.res !== SIZE) || ps.safe || ps.mapurl === 'outdated'); }\nfunction canSetTurnCard() {\n        return !this.native() && this.turnCard() !== null && this.clusterOn() !== false;\n}\nmodule.exports = canSetTurnCard;\n",
    'utf8'
  );

  const res = patchIdriveApps(idriveRoot);
  assert.strictEqual(res.clusterRenderVersion, '2.9.22');
  assert.strictEqual(res.wazeOnClusterVersion, '2.9.15');
  assert.strictEqual(res.robertnWazeAppVersion, '2.9.15');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'kit', 'yuv_atlas.cpp'), 'utf8'), origAtlas, 'kit/yuv_atlas.cpp must stay untouched for upstream TraceGpu shader hash parity');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'kit', 'block_pack.cpp'), 'utf8'), origBlock, 'kit/block_pack.cpp must stay untouched for upstream TraceGpu shader hash parity');
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('kMaskAtlasFragmentShader'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('masked_quads_'));
  const vlCppOut = fs.readFileSync(path.join(crDir, 'src', 'video_layer.cpp'), 'utf8');
  assert.ok(vlCppOut.includes('if (ma <= 0.002) discard;'));
  assert.ok(vlCppOut.includes('ax < 620.0 - fPx * 1.4') && vlCppOut.includes('-42.11') && vlCppOut.includes('topY = 86.0 + 26.0 * tTop * tTop + mPocket * 60.0 * (1.0 - smoothstep(90.0, 150.0, ax))') && vlCppOut.includes('botY = 606.0 - 8.0 * tBot * tBot') && vlCppOut.includes('dayBoost') && vlCppOut.includes('fSide') && vlCppOut.includes('fTop') && vlCppOut.includes('fBot'));
  assert.ok(vlCppOut.includes('halfW = 560.0 - 220.0 * aDy') && vlCppOut.includes('sqrt(dy * dy + 0.025)') && !vlCppOut.includes('leftX = 612.0') && vlCppOut.includes('112.0 - wy') && vlCppOut.includes('wy - 608.0'));
  assert.ok(vlCppOut.includes('VideoLayer::set_mask()'));
  // always_packed (the car's setting) has no atlas quad: the mask must not depend on one (0.1.58 drew the map unmasked;
  // native/cockpit_mask_test.cpp runs the real thing in CI)
  assert.ok(vlCppOut.includes('if (want_mask != masked_quads_ && (atlas_quad_ || block_quad_)) {'));
  assert.ok(vlCppOut.includes('if (!g_ || !masked_quads_)') && !vlCppOut.includes('!g_ || !atlas_quad_ || !masked_quads_'));
  const mainOut = fs.readFileSync(path.join(wocDir, 'src', 'main.cpp'), 'utf8');
  assert.ok(mainOut.includes('COCKPIT_BMW_ROUTE') && !/^\s*feed\.set_bmw_route/m.test(mainOut), 'only LiveCockpit\'s setting takes the map off for a BMW route');
  const canSetTurnCard = require(path.join(wocAppDir, 'src', 'waze_cluster_control.js'));
  const card = (res) => canSetTurnCard.call({ native: () => false, turnCard: () => 'top', clusterOn: () => true, patchStatus: res && { res } });
  assert.deepStrictEqual([card(null), card('1088x480'), card('1632x720')], [true, true, false], 'turn card settings grey at 1632x720');
  const mfOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feed.cpp'), 'utf8');
  assert.ok(mfOut.includes('COCKPIT_NATIVE_MAP_ZOOM') && mfOut.includes('read_cockpit_native_zoom_pct()') && mfOut.includes('remake_layer()'));
  // upstream's layouts (another frame size) keep their own fitting: the zoom is for the configured stream only
  assert.ok(mfOut.includes('cfg_.target == "map" && !layout() && !cfg_.rect.set()'));
  const mfhOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feed.h'), 'utf8');
  assert.ok(mfhOut.includes('native_zoom_pct_') && mfhOut.includes('last_zoom_check_ms_'));
  const cpOut = fs.readFileSync(path.join(wocDir, 'patch', 'carplay_patch.js'), 'utf8');
  assert.ok(cpOut.includes('COCKPIT_PROPORTIONAL_MM') && cpOut.includes('w === 1632 && h === 720') && cpOut.includes('207') && cpOut.includes('92'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('mask_effects()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('Compositor::mask_effects()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('h.edge.any()'));
  // a second hosted video (the CarPlay centre screen) in front of the phone's map: native/cockpit_mask_test.cpp runs it in CI
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'stack.h'), 'utf8').includes('bool behind = false;'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'stack.cpp'), 'utf8').includes('(i < floor || it.behind ? r.suspended : r.drawn)'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('it.behind = front_shown && it.id != front;'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'server.cpp'), 'utf8').includes('{"host_front", "1"}'), 'the hello tells cockpit-fullview-center');
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'server.cpp'), 'utf8').includes('"host_mask"'));
  // mask_feather host-op validation must accept the +200 M-logo-pocket flag (up to 360), else the
  // "show M logo" host op is refused ("mask_feather must be a number from 0 to 160") and the map shrinks.
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'server.cpp'), 'utf8').includes('3, 360, 64}'),
    'op_host edge_max must allow mask_feather up to 360 for the +200 pocket flag (and mask_cut_soft up to 64)');
  // mask_cuts (2.9.18): up to 6 rects cut out of the masked host, advertised as hello host_cuts=6
  const srvOut = fs.readFileSync(path.join(crDir, 'src', 'server.cpp'), 'utf8');
  assert.ok(srvOut.includes('{"host_cuts", "6"}') && srvOut.includes('numbers(mc, 24, &cuts)') && srvOut.includes('h.edge.cut[i]'), 'op_host parses mask_cuts');
  const vlHOut = fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8');
  assert.ok(vlHOut.includes('uint32_t cut[24]') && vlHOut.includes('same_cuts(o)'), 'VideoEdge compares its cuts, else set_edge() skips a moved cut');
  assert.ok(vlCppOut.includes('float cut_a(vec4 c, vec2 p)') && vlCppOut.includes('cut_a(u_cut5, wp)') && vlCppOut.includes('VideoLayer::cut_uniforms'), 'mask shaders cut the rects');
  assert.ok(vlCppOut.includes('mPocket * 60.0'), 'the M-logo pocket is back in the shader (0.1.42)');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(crDir, 'component.json'), 'utf8')).uninstallable, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocDir, 'component.json'), 'utf8')).uninstallable, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocAppDir, 'package', 'package.json'), 'utf8')).version, '2.9.15');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocAppDir, 'mgu-app.json'), 'utf8')).version, '2.9.15');
  assert.ok(fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("ps.res !== '1632x720'"));
  assert.ok(fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("(ps.safe && ps.res !== '1632x720')") &&
    fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("(ps.mapurl === 'outdated' && ps.res !== '1632x720')"));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes("800x430+416+138"));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'aapd_conf.js'), 'utf8').includes('safe: { x: 336, y: 84, w: 592, h: 384 } }, /* COCKPIT_AA_SAFE'), 'Android Auto safe area shortened');
  assert.ok(fs.readFileSync(path.join(crDir, 'kit', 'map_geometry.h'), 'utf8').includes('kMaxMapTexWidth = 1632'));
  assert.ok(fs.readFileSync(path.join(crDir, 'kit', 'map_geometry.cpp'), 'utf8').includes('tex_h > kMaxMapTexHeight'));
  assert.ok(/^\s*tex_size\s*=\s*1632x720\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*idle_ms\s*=\s*600000\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*stall_ms\s*=\s*60000\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*0\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*always_packed\s*=\s*0\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes('cockpitFullviewResArgs'));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes('cockpitMigrateKeepArgs'));
  testCockpitSafeCmd(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8'));
  const pdOut = fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8');
  assert.ok(pdOut.includes("if (msg.cmd === 'cockpit-logs') { cockpitLogsCmd(sock); return; }") && pdOut.includes('function cockpitLogsCmd(sock)'), 'Send logs command in patchd');
  assert.ok(pdOut.includes("'collect-logs.sh'") && pdOut.includes("'logs_extra.js'), 'scrub'"), 'Send logs reuses collect-logs.sh and its scrubber');
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'carplay_locate.js'), 'utf8').includes("COCKPIT_FULLVIEW_ETA_SHOWUI ? (ALT_URL + '?showETA=yes') : MAP_URL"));
  // the map dictionary (upstream 0.10+): masked packed pictures look their blocks up like the stock shader
  assert.ok(vlCppOut.includes('std::string mask_block_shader(bool indexed)') && vlCppOut.includes('crk::kMapLookup'));
  assert.ok(vlCppOut.includes('bank_quads(block_buf_[block_bank_]);'));
  const compOut = fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8');
  assert.ok(compOut.includes('mask_block_shader(true)') && compOut.includes('mask_fx_[video->dictionary() ? 2 : 1]'));
  assert.ok(pdOut.includes("var args = ['--panel', panel].concat(panel === 'high' ? cockpitFullviewResArgs() : []);"));

  const mguRoot = path.join(tmp, 'mgu-store');
  fs.mkdirSync(path.join(mguRoot, 'native', 'mgu-render'), { recursive: true });
  fs.writeFileSync(path.join(mguRoot, 'native', 'mgu-render', 'component.json'), JSON.stringify({ id: 'mgu-render', kind: 'tool', version: '0.6.26' }), 'utf8');
  const mguRes = patchMguStore(mguRoot);
  assert.strictEqual(mguRes.mguRenderVersion, '0.6.26');

  // Verify loadExtraCatalogEntries merges upstream-built tool & app artifacts cleanly
  const upDir = path.join(tmp, 'upstream-out');
  const distTmp = path.join(tmp, 'dist-out');
  fs.mkdirSync(upDir, { recursive: true });
  fs.mkdirSync(distTmp, { recursive: true });
  fs.writeFileSync(path.join(upDir, 'cluster-render@2.9.0.tgz'), 'cr-tgz');
  fs.writeFileSync(path.join(upDir, 'extra.json'), JSON.stringify({
    components: [{
      id: 'cluster-render',
      kind: 'tool',
      title: 'Cluster renderer',
      description: 'FullView renderer',
      version: '2.9.0',
      artifact: { name: 'cluster-render@2.9.0.tgz' },
      mguHmi: ['ID7']
    }]
  }));
  const merged = loadExtraCatalogEntries([path.join(upDir, 'extra.json')], 'https://github.com/skillZeeZ/livecockpit/releases/download/v0.9.6', distTmp);
  assert.strictEqual(merged.entries.length, 1);
  assert.strictEqual(merged.entries[0].artifact.url, 'https://github.com/skillZeeZ/livecockpit/releases/download/v0.9.6/cluster-render@2.9.0.tgz');
  assert.strictEqual(fs.existsSync(path.join(distTmp, 'cluster-render@2.9.0.tgz')), true);

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testOverlayRendererFullviewMapHost() {
  const builtJsDir = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
  assert.ok(fs.existsSync(path.join(builtJsDir, 'overlay_renderer.js')), 'run build.py --stub-sdk before fullview_companion_test.js');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits, decodeCarUnits } = require(path.join(builtJsDir, 'units.js'));

  const calls = { hosts: [], unhosts: [], effects: [], sets: [], uniforms: [] };
  class StubCR extends EventEmitter {
    constructor() { super(); this._next = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.renderState = true; }
    connect() { this.emit('ready'); }
    close() {}
    image() { return this._next++; }
    effect(opts) { const ref = this._next++; calls.effects.push(Object.assign({ ref }, opts)); return ref; }
    pixels() { return true; }
    set(ref, opts) { calls.sets.push({ ref, opts }); }
    uniform(ref, name, values) { calls.uniforms.push({ ref, name, values }); }
    host(into, opts) { calls.hosts.push({ into, opts }); }
    unhost(target) { calls.unhosts.push(target); }
  }

  const r = new OverlayRenderer({ ClusterRender: StubCR, allowPanel: true });
  r.connect();
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  const model = { units, profile, telemetry: { speedKmh: 62, gear: 3 }, efficiency: {} };

  // 1a. Cold-boot guard: before hosting state reports 'live', auto redrawn speed stays hidden so OEM speed is not covered
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' }, 960);
  assert.strictEqual(r.lastSummary.showClusterSpeed, false, 'cold-boot guard must suppress auto speed before map hosting is live');

  // 1b. Once hosting reports live, default fullview_dials sends cropped 1632x540 (y=76..616) mask_mode: 1 (dials) with a +200 M-logo-pocket feather flag
  //     (dials mask + M-logo cutout pocket, on by default) and auto-enables speed overlay
  r.cr.emit('hosting', 'map', { state: 'live' });
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' }, 1000);
  assert.ok(calls.hosts.length >= 1);
  const lastHost = calls.hosts[calls.hosts.length - 1];
  assert.strictEqual(lastHost.into, 'panel');
  assert.deepStrictEqual(lastHost.opts, {
    target: 'map', x: 144, y: 76, w: 1632, h: 540, src_x: 0, src_y: 50, src_w: 1088, src_h: 360, shown: 1, mask_mode: 1, mask_feather: 252
  });
  assert.strictEqual(calls.effects.length, 0, 'video-shader cutout must NOT create any separate effect layer');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'dials');
  assert.strictEqual(r.lastSummary.showClusterSpeed, true, 'speed overlay auto-enables in calibrated fullview_dials mode once map is live');

  // 1b2. showMLogo off -> plain dials mask (mask_mode 1) with the BASE feather, no +200 pocket flag
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', showMLogo: false }, 1020);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1, 'dials mask_mode stays 1 regardless of M-logo');
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 52, 'showMLogo off -> base feather 52 (no +200 pocket flag)');

  // 2. Legacy fullview normalizes to fullview_dials (mask_mode stays 1; M-logo pocket rides on +200 feather) and adjusts tight/wide feathering
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview', mapBezelFeather: 'tight' }, 1040);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 236);
  assert.strictEqual(r.lastSummary.hostModeActive, 'fullview_dials');
  assert.strictEqual(r.lastSummary.showClusterSpeed, true);

  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', mapBezelFeather: 'wide' }, 1080);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 284);

  // 2b. Custom feather width ('custom' + mapBezelFeatherCustomPx = 44 -> sends mask_feather: 44)
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 44 }, 1090);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 244);

  // 3. Center Small Map ('center_panel' / legacy 'center') unhosts map to native 0x100 (authentic OEM trapezoid cutout)
  // while keeping panel 0x203 active (outer vitals + self-drawn BC right_widget) and NOT auto-enabling redrawn speed!
  const unhostsBeforeCenter = calls.unhosts.length;
  r.render(model, { enabled: true, mapHostMode: 'center_panel', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 72 }, 1100);
  assert.strictEqual(r.lastSummary.isCenterPanelMode, true);
  assert.strictEqual(r.lastSummary.panelAllowed, true);
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
  assert.ok(calls.unhosts.length > unhostsBeforeCenter && calls.unhosts[calls.unhosts.length - 1] === 'map', 'center_panel must unhost map to native 0x100');
  assert.strictEqual(r.lastSummary.showClusterSpeed, false, 'Center Small Map must use native OEM speed by default (auto)');
  assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'off', 'center_panel keeps the BC right_widget active');

  // 3b. Engine-off in center_panel stays cleanly in native 0x100 + 0x203 right_widget (zero shader standby jump)
  const parkedCenterModel = { units, profile, telemetry: { speedKmh: 0, rpm: 0, stage: null, navRouteActive: true }, efficiency: {} };
  r.render(parkedCenterModel, { enabled: true, mapHostMode: 'center_panel' }, 1130);
  assert.strictEqual(r.lastSummary.panelAllowed, true);
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
  assert.strictEqual(r.lastSummary.showClusterSpeed, false);
  assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'off');

  // 3c. Pure Stock Mode ('native' / legacy 'off') releases panel 0x203 and unhosts to 0x100 in BOTH driving & engine-off
  // so BMW KOMBI4 restores genuine stock 0x100 map + 0x200 right BC card!
  for (const mTest of [model, parkedCenterModel]) {
    r.render(mTest, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'native', clusterSpeedOverlay: 'on' }, 1160);
    assert.strictEqual(r.lastSummary.isPureNativeMode, true);
    assert.strictEqual(r.lastSummary.nativePanelReleased, true);
    assert.strictEqual(r.lastSummary.panelAllowed, false);
    assert.strictEqual(r.lastSummary.hostModeActive, 'native');
    assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
    assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
    assert.strictEqual(r.lastSummary.showClusterSpeed, false);
    assert.ok(calls.unhosts.includes('map'), 'Pure Stock Mode must unhost back to 0x100');
    for (const lname of ['corner_left', 'corner_right', 'below_speed', 'right_widget', 'speed']) {
      if (r.layers[lname]) assert.strictEqual(r.layers[lname].visible, false, `${lname} must be hidden in Pure Stock Mode`);
    }
  }

  // 4. Disabled unhost check
  r.render(model, { enabled: false, clusterSlotMode: 'panel_only', mapHostMode: 'native' }, 1200);
  assert.ok(calls.unhosts.length >= 1 && calls.unhosts.every((t) => t === 'map'), 'unhost must follow real ClusterRender.unhost(target) 1-arg signature');
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(calls.effects.length, 0);

  // 4. Metric unit inference when car reports Celsius temperature without explicit distance enum
  const partialMetric = decodeCarUnits({ unitOfMeasurementTemperature: 1 });
  assert.strictEqual(partialMetric.tempUnit, 'C');
  assert.strictEqual(partialMetric.distUnit, 'km', 'Celsius-only car signal must infer km distance unit');
  assert.strictEqual(partialMetric.speedUnit, 'kmh', 'Celsius-only car signal must infer km/h speed unit');
  const resolvedPartial = resolveUnits({ unitSystem: 'auto' }, partialMetric);
  assert.strictEqual(resolvedPartial.speedUnit, 'kmh');
  assert.strictEqual(resolvedPartial.distUnit, 'km');
  r.close();
}

function testClusterWidgetPlateToggles() {
  const builtJsDir = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits } = require(path.join(builtJsDir, 'units.js'));

  const r = new OverlayRenderer({ allowPanel: true });
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  // Use real NavTracker.snapshot() shape: `guide` is the provider string ('CAR_PLAY'), `show` is the maneuver object!
  const routeHudNav = {
    routeActive: true,
    turnDistMeters: 180,
    guide: 'CAR_PLAY',
    lanes: { lanes: [{ follow: 'RIGHT', others: [], hi: true, info: 'NONE' }], markers: ['DASHED', 'DASHED'], rec: 0 },
    eta: { text: '14:20', remainSec: 600, remainMeters: 5400 },
    show: { kind: 'turn', dir: 'RIGHT', dist: '180', unit: 'm', road: 'Test Road', src: 'events' }
  };
  const model = {
    units,
    profile,
    telemetry: { speedKmh: 62, gear: 3, stage: 'D', navRouteActive: true, hudNav: routeHudNav },
    efficiency: {}
  };

  function pxAt(cv, x, y) {
    const o = (y * cv.w + x) * 4;
    return [cv.d[o], cv.d[o + 1], cv.d[o + 2], cv.d[o + 3]];
  }
  function countNonZero(cv) {
    let n = 0;
    for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 40) n++;
    return n;
  }

  // 1. Default plate configuration: speed frameless, nav widgets light translucent glass ('glass_light', neutral RGB)
  //    (showMLogo:false keeps the turn card at its 5AU pocket base so this plate test is independent of the M-logo auto-offset)
  r.render(model, { enabled: true, mapHostMode: 'fullview_dials', clusterSpeedOverlay: 'on', showMLogo: false }, 2000);
  assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must read maneuver from hn.show when hn.guide is provider string');
  assert.strictEqual(r.layers.guidance_turn_card.rect.y, 18, 'turn card relocated into 5AU top-center pocket');
  assert.strictEqual(r.layers.lane_guidance, undefined, 'cluster lane_guidance layer must be removed (stock OEM cluster lanes used)');
  assert.strictEqual(pxAt(r.layers.speed.cv, 24, 10)[3], 0, 'speed default frameless body sample must be transparent');
  assert.strictEqual(pxAt(r.layers.guidance_turn_card.cv, 6, 10)[3], 0, 'auto_fit turn card outer left margin must stay transparent');
  for (const name of ['guidance_turn_card']) {
    const cv = r.layers[name].cv;
    const p = pxAt(cv, Math.round(cv.w / 2), 10);
    assert.ok(p[3] >= 80 && p[3] <= 130, `${name} glass_light plate must be lighter translucent (got alpha=${p[3]})`);
    assert.ok(Math.abs(p[2] - p[0]) <= 14, `${name} glass plate must be neutral charcoal without blue tint (rgb=${p.slice(0, 3).join(',')})`);
  }

  // 2. Test deep 'glass', frosted 'glass_frost', 'outline_only', and frameless 'none' plate styles
  r.render(model, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterSpeedOverlay: 'on',
    speedPlate: 'glass',
    turnCardPlate: 'glass_frost'
  }, 2100);
  const spGlass = pxAt(r.layers.speed.cv, 24, 10);
  assert.ok(spGlass[3] >= 160 && Math.abs(spGlass[2] - spGlass[0]) <= 14, 'speed glass plate must render cleanly with neutral deep fill');
  const tcFrost = pxAt(r.layers.guidance_turn_card.cv, Math.round(r.layers.guidance_turn_card.cv.w / 2), 10);
  assert.ok(tcFrost[3] >= 105 && tcFrost[3] <= 165 && tcFrost[0] >= 20, `turnCardPlate=glass_frost must render smoky lighter plate (got rgba=${tcFrost.join(',')})`);

  r.render(model, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterSpeedOverlay: 'on',
    speedPlate: 'none',
    turnCardPlate: 'none'
  }, 2200);
  for (const name of ['guidance_turn_card']) {
    const cv = r.layers[name].cv;
    assert.strictEqual(pxAt(cv, Math.round(cv.w / 2), 10)[3], 0, `${name} frameless background sample must be transparent`);
    assert.ok(countNonZero(cv) > 200, `${name} frameless mode must still render foreground glyphs`);
  }

  // 3. When hn.show is null (even though hn.guide === 'CAR_PLAY'), turn card MUST stay hidden instead of drawing placeholder '-- / Ahead'
  const noManeuverModel = Object.assign({}, model, {
    telemetry: Object.assign({}, model.telemetry, {
      hudNav: Object.assign({}, routeHudNav, { show: null })
    })
  });
  r.render(noManeuverModel, { enabled: true, clusterSlotMode: 'panel_only', turnCardTriggerM: 'always' }, 6000);
  assert.strictEqual(r.layers.guidance_turn_card.visible, false, 'turn card must hide cleanly when hn.show is null');
  r.close();
}

function testSimplifiedChineseLocaleAndPackage() {
  // After testAppRequiresAndSchema2Catalog ran build_catalog.js (LiveCockpit default --language de with full multi-lang RHMI),
  // inspect the built package tarball & staged files for genuine en / zh-CN / zh-TW multi-language support.
  const appSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'livecockpit', 'app.json'), 'utf8'));
  const builtLocalePath = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript', 'kit', 'locale.json');
  assert.ok(fs.existsSync(builtLocalePath), 'release build must emit kit/locale.json');
  const builtLocale = JSON.parse(fs.readFileSync(builtLocalePath, 'utf8'));
  assert.strictEqual(builtLocale.language, 'de', 'LiveCockpit releases default to German (auto falls back to it)');
  assert.ok(builtLocale.strings && builtLocale.strings['TRIP & POWERTRAIN'], 'German strings bundled as default locale');

  const appTgz = path.join(ROOT, 'dist', `livecockpit@${appSpec.version}.tgz`);
  const entries = readTarEntries(appTgz);
  const pkgJson = JSON.parse(entries.get('package/package.json').toString('utf8'));
  assert.strictEqual(pkgJson.version, appSpec.version, 'release package must preserve clean SemVer');
  assert.ok(entries.has('package/javascript/kit/locales/zh-CN.json'), 'package must bundle runtime zh-CN locale');
  assert.ok(entries.has('package/javascript/kit/locales/zh-TW.json'), 'package must bundle runtime zh-TW locale');
  assert.ok(entries.has('package/javascript/kit/rhmi-strings.json'), 'package must bundle rhmi-strings.json for submenu switching');

  const enBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/en_US.json');
  const deBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/de_DE.json');
  assert.ok(enBundleEntry && deBundleEntry, 'package must include en_US.json and de_DE.json');
  const enVals = Object.values(JSON.parse(enBundleEntry.toString('utf8')));
  const deVals = Object.values(JSON.parse(deBundleEntry.toString('utf8')));
  assert.ok(enVals.includes('General') && enVals.includes('Map & navigation') && enVals.includes('Speed display'), 'en_US RHMI StringBundle must contain English titles');
  assert.ok(deVals.includes('Karte & Navigation') && deVals.includes('Zusatzanzeigen'), 'de_DE RHMI StringBundle carries the new submenu titles');
  assert.ok(deVals.includes('Allgemein') && !deVals.includes('通用设置'), 'LiveCockpit: de_DE RHMI StringBundle must carry German titles');
  const frBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/fr_FR.json');
  const frVals = Object.values(JSON.parse(frBundleEntry.toString('utf8')));
  assert.ok(!frVals.includes('General') && !frVals.includes('通用设置'), 'LiveCockpit: fr_FR RHMI StringBundle carries the French titles');
  const jaBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/ja_JP.json');
  const jaVals = Object.values(JSON.parse(jaBundleEntry.toString('utf8')));
  assert.ok(jaVals.includes('General') && !jaVals.includes('通用设置'), 'a language without catalog must default to English, not Chinese');

  const zhBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/zh_CN.json');
  assert.ok(zhBundleEntry, 'release package must include rhmiData/variantGroups/Common/texts/zh_CN.json');
  const bundleStrings = JSON.parse(zhBundleEntry.toString('utf8'));
  const vals = Object.values(bundleStrings);
  assert.ok(vals.includes('通用设置') && vals.includes('地图与导航'), 'RHMI StringBundle must contain Simplified Chinese titles');
  assert.ok(Object.prototype.hasOwnProperty.call(bundleStrings, 'SID_CN_DYNAMIC_0000'), 'SID_CN_DYNAMIC pool must be pre-allocated');

  const twBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/zh_TW.json');
  assert.ok(twBundleEntry, 'release package must also include rhmiData/variantGroups/Common/texts/zh_TW.json');
  const twBundleStrings = JSON.parse(twBundleEntry.toString('utf8'));
  const twVals = Object.values(twBundleStrings);
  assert.ok(twVals.includes('通用設定') && twVals.includes('地圖與導航'), 'zh_TW RHMI StringBundle must contain Traditional Chinese titles');

  // Verify 100% of app.json UI strings have zh-CN AND zh-TW translations
  const zhDict = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'zh-CN.json'), 'utf8'));
  const twDict = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'zh-TW.json'), 'utf8'));
  const missingAppKeys = [];
  const checkKey = (s) => { if (s && /[A-Za-z]/.test(s) && (!zhDict[s] || !twDict[s])) missingAppKeys.push(s); };
  checkKey(appSpec.title);
  for (const sc of appSpec.screens || []) {
    checkKey(sc.title);
    for (const it of sc.items || []) if (it[2]) checkKey(it[2]);
    for (const it of sc.settings || []) if (Array.isArray(it) && it[2]) checkKey(it[2]);
  }
  for (const st of appSpec.settings || []) {
    checkKey(st.label);
    if (st.key === 'uiLanguage') continue; // the languages' own names, the same in every language
    for (const opt of st.options || []) checkKey(opt[1]);
  }
  assert.strictEqual(missingAppKeys.length, 0, 'Missing zh-CN/zh-TW translations for app.json keys: ' + missingAppKeys.join(', '));

  // Verify every Chinese translation character in zh-CN.json and zh-TW.json is covered by baked cjk_gothic.pack
  const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
  const fontsMod = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'fonts'));
  const { installStockBmwFonts } = require(path.join(ROOT, 'apps', 'livecockpit', 'bmw_font'));
  installStockBmwFonts(fontsMod, { cacheDir: os.tmpdir(), fontDir: path.join(ROOT, 'apps', 'livecockpit') });
  const cv = new Canvas(400, 100);
  const missing = [];
  for (const dictObj of [zhDict, twDict]) {
    for (const val of Object.values(dictObj)) {
      for (const ch of val) {
        if (ch.charCodeAt(0) > 0x7f && cv.textWidth(ch, 22, { font: 'bold' }) <= 0) {
          missing.push(ch);
        }
      }
    }
  }
  assert.strictEqual(missing.length, 0, 'Missing CJK glyphs in cjk_gothic.pack: ' + missing.join(','));

  // Verify runtime setLanguage('zh-TW') switches translated terms dynamically
  const builtI18nPath = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript', 'kit', 'i18n.js');
  delete require.cache[require.resolve(builtLocalePath)];
  delete require.cache[require.resolve(builtI18nPath)];
  const builtI18n = require(builtI18nPath);
  builtI18n.setLanguage('zh-TW');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-TW');
  assert.strictEqual(builtI18n.t('TIRE PRESSURE & TEMP'), '胎壓與胎溫');
  assert.strictEqual(builtI18n.t('Cluster'), '儀表板');
  builtI18n.setLanguage('zh-CN');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-CN');
  assert.strictEqual(builtI18n.t('TIRE PRESSURE & TEMP'), '胎压与胎温');
  builtI18n.setSystemLanguage('zh_CN');
  builtI18n.setLanguage('auto');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-CN');
  builtI18n.setSystemLanguage(null);
  builtI18n.setLanguage('auto');
  assert.strictEqual(builtI18n.getLanguage(), 'de', 'auto without a reported HU language -> German build default');
  assert.strictEqual(builtI18n.t('Range'), 'Reichweite');

  // Verify HUD road banner preserves Chinese road names instead of stripping via foldAscii
  const builtJsDir = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
  const { drawHudRoadBanner, cleanDisplayText, ROAD_W, ROAD_H } = require(path.join(builtJsDir, 'hud_nav_renderer.js'));
  assert.strictEqual(cleanDisplayText('进入 非机动车道'), '进入 非机动车道');
  const roadCv = new Canvas(ROAD_W, ROAD_H);
  assert.strictEqual(drawHudRoadBanner(roadCv, { road: '中环高架路' }), true, 'HUD road banner must render Chinese road names');
  let litPx = 0;
  for (let i = 3; i < roadCv.d.length; i += 4) if (roadCv.d[i] > 100) litPx++;
  assert.ok(litPx > 200, 'HUD Chinese road name must produce visible glyphs (got ' + litPx + ' px)');
}

function testBmwOriginalStyleAndMenu() {
  const jsDir = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
  const { resolveRightWidgetPage } = require(path.join(jsDir, 'media_tracker.js'));
  // BC cycle: trip -> efficiency -> off
  const s = { widgetMedia: false, widgetTrip: true, widgetEfficiency: true };
  const pages = [0, 1, 2].map((i) => resolveRightWidgetPage(s, { bcStep: i }, false, 0));
  assert.deepStrictEqual(pages, ['trip', 'efficiency', 'off']);
  assert.deepStrictEqual(resolveRightWidgetPage(Object.assign({}, s, { widgetEfficiency: false }), { bcStep: 1 }, false, 0), 'off');

  // painters draw something with the bundled font and never throw on missing data
  const { Canvas } = require(path.join(jsDir, 'kit', 'canvas'));
  const OR = require(path.join(jsDir, 'overlay_renderer.js'));
  const R = Object.values(OR).find((v) => typeof v === 'function' && v.prototype && v.prototype._paintRightTripOem);
  const self = Object.create(R.prototype);
  self._oemStyle = true;
  const units = { distUnit: 'km', fuelEffUnit: 'l_100km' };
  const lit = (cv) => { let n = 0; for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 100) n++; return n; };
  const cv1 = new Canvas(400, 420);
  self._tripCardEta = { text: '22:06', remainSec: 2160, remainMeters: 49000 };
  self._paintRightTripOem(cv1, { frangeKm: 305, tripDistKm: 648, bcFuelLPer100km: 6.9, bcAvgSpeedKmh: 50.7 }, { value: '--', unit: 'L/100km' }, { vehicleType: 'ice' }, units, null);
  assert.ok(lit(cv1) > 1500, 'BMW trip card renders');
  const cv2 = new Canvas(400, 420);
  self._paintRightEfficiencyOem(cv2, { speedKmh: 0 }, units, null);
  assert.ok(lit(cv2) > 500, 'efficiency page renders without data');
  const cv3 = new Canvas(332, 121);
  self._paintClusterSpeed(cv3, { value: '88', unit: 'km/h' }, true, 94, 'none', 'bmw', false);
  let ruleRow = -1;
  // the OEM rule starts at 0.364 * size (measured on the stock cluster), probe inside it
  for (let y = 0; y < 40 && ruleRow < 0; y++) { if (cv3.d[(y * cv3.w + 60) * 4 + 3] > 100) ruleRow = y; }
  assert.ok(ruleRow >= 0, 'BMW speed draws the rule above the digits');

  // menu: every setting reachable, new submenus opened from main.js
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'livecockpit', 'app.json'), 'utf8'));
  const placed = new Set();
  spec.screens.forEach((sc) => (Array.isArray(sc.settings) ? sc.settings : []).forEach((it) => { if (typeof it === 'string') placed.add(it); }));
  const hidden = new Set(['posTarget', 'posStep']);
  const menuKeys = spec.settings.filter((st) => !st.hidden && st.type !== 'hidden').map((st) => st.key);
  ['widgetEfficiency', 'gearDisplay', 'mapHostMode'].forEach((k) => assert.ok(placed.has(k), k + ' is in a menu'));
  assert.ok(menuKeys.length > 0 && hidden.size === 2);
  const cluster = spec.screens.find((sc) => sc.name === 'CLUSTER');
  assert.ok(!spec.settings.some((st) => ['clusterStyle', 'speedFontStyle'].includes(st.key)), 'removed colored-style settings stay gone');
  const mainJs = fs.readFileSync(path.join(ROOT, 'apps', 'livecockpit', 'main.js'), 'utf8');
  assert.ok(/onClick\('BTN_SPEED_MENU'[\s\S]{0,60}open\('SPEED'\)/.test(mainJs));
  assert.ok(/onClick\('BTN_EXTRAS_MENU'[\s\S]{0,60}open\('EXTRAS'\)/.test(mainJs));
}

// patchd's {"cmd":"cockpit-safe"}: LiveCockpit's menu picks the CarPlay safe area; patchd keeps it and plans again
function testCockpitSafeCmd(src) {
  const vm = require('vm');
  const files = { '/var/opt/waze-on-cluster/current/waze-on-cluster.conf': 'tex_size = 1632x720\n' };
  const fakeFs = {
    existsSync: (p) => Object.prototype.hasOwnProperty.call(files, p),
    readFileSync: (p) => { if (!(p in files)) throw new Error('ENOENT ' + p); return files[p]; },
    writeFileSync: (p, d) => { files[p] = String(d); },
    renameSync: (a, b) => { files[b] = files[a]; delete files[a]; },
  };
  let rec = { enabled: true, args: ['--panel', 'high', '--coding', 'x', '--unproven', '--res', '1632x720', '--safe', '800x430+416+138'] };
  const replies = [];
  const ctx = {
    fs: fakeFs, require: () => ({ execFile() {} }), process: { execPath: 'node' },
    inmem: { readRecord: () => rec }, reply: (sock, o) => replies.push(JSON.parse(JSON.stringify(o))), log() {},
    busy: null, quitting: false, rebooting: false, rebootCmd() {}, CODING: 'x', rec: null,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const plain = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
  const h = (m) => plain(vm.runInContext('handle', ctx)(m, {}));
  assert.strictEqual(vm.runInContext('cockpitSafeArea()', ctx), '800x430+416+138', 'default safe area');
  assert.strictEqual(h({ cmd: 'cockpit-safe', value: '9999x1+0+0' }), undefined);
  assert.strictEqual(replies.pop().ok, false, 'a safe area outside the frame is refused');
  assert.strictEqual(h({ cmd: 'cockpit-safe', value: '800x430+416+138' }), undefined, 'the area in effect: no apply');
  assert.deepStrictEqual(replies.pop(), { ev: 'cockpit-safe-reply', ok: true, value: '800x430+416+138', reapply: false });
  const next = h({ cmd: 'cockpit-safe', value: '800x430+417+168' });
  assert.deepStrictEqual(next, { cmd: 'apply', panel: 'high', mode: 'avb' }, 'a new area plans CarPlay again');
  assert.strictEqual(replies.pop().reapply, true);
  assert.strictEqual(files['/var/opt/waze-on-cluster/livecockpit-safe'], '800x430+417+168\n');
  assert.deepStrictEqual(plain(vm.runInContext('cockpitFullviewResArgs()', ctx)), ['--res', '1632x720', '--safe', '800x430+417+168']);
  const kept = vm.runInContext('cockpitMigrateKeepArgs', ctx)(rec.args.slice());
  assert.strictEqual(kept[kept.indexOf('--safe') + 1], '800x430+417+168', 'an install plans with the chosen area');
  rec = { enabled: false, args: rec.args };
  assert.strictEqual(h({ cmd: 'cockpit-safe', value: '560x488+536+118' }), undefined, 'patch off: only saved');
  assert.strictEqual(replies.pop().reapply, false);
  ctx.busy = 'carplay';
  rec = { enabled: true, args: rec.args };
  assert.strictEqual(h({ cmd: 'cockpit-safe', value: '800x430+416+138' }), undefined);
  assert.strictEqual(replies.pop().reason, 'busy');
  assert.strictEqual(h({ cmd: 'reboot' }), undefined);
}

function testOverlayRendererMaskCuts() {
  const builtJsDir = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits } = require(path.join(builtJsDir, 'units.js'));
  const { parseConfig } = require(path.join(builtJsDir, 'mask_cutouts.js'));
  const hosts = [];
  class CutsCR extends EventEmitter {
    constructor() { super(); this._next = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.hostCuts = 6; this.renderState = true; }
    connect() { this.emit('ready'); }
    close() {}
    image() { return this._next++; }
    effect() { return this._next++; }
    pixels() { return true; }
    set() {}
    uniform() {}
    host(into, opts) { hosts.push({ into, opts }); }
    unhost() {}
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cuts-'));
  const r = new OverlayRenderer({ ClusterRender: CutsCR, allowPanel: true, dataDir });
  r.connect();
  const model = { units: resolveUnits({ unitSystem: 'metric' }, {}), profile: { kind: 'ice', isPhev: false, isCold: false }, telemetry: { speedKmh: 62, gear: 3 }, efficiency: {} };
  const s = { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' };
  r.cr.emit('hosting', 'map', { state: 'live' });

  // 1. host_cuts: the M logo keeps the shader pocket (+200, grows with the fade); no default rects
  r.render(model, s, 1000);
  let h = hosts[hosts.length - 1].opts;
  assert.strictEqual(h.mask_mode, 1);
  assert.strictEqual(h.mask_feather, 252, 'M-logo pocket flag even with host_cuts');
  assert.ok(!h.mask_cuts, 'no default cut rects');
  assert.strictEqual(h.mask_cut_soft, 12);
  r.render(model, Object.assign({}, s, { mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 96 }), 1010);
  assert.strictEqual(hosts[hosts.length - 1].opts.mask_feather, 296, 'pocket follows the custom fade');

  // 2. showMLogo off drops the pocket
  r.render(model, Object.assign({}, s, { showMLogo: false }), 1020);
  h = hosts[hosts.length - 1].opts;
  assert.strictEqual(h.mask_feather, 52);
  assert.ok(!h.mask_cuts);

  // 3. cutouts.json is picked up live (tuner), max 6 switched-on rects, sanitized
  const file = path.join(dataDir, 'cutouts.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, soft: 20, cutouts: [
    { id: 'mlogo', x: 850, y: 60, w: 220, h: 90 },
    { id: 'acc', x: 600, y: 200, w: 120, h: 60 },
    { id: 'off', x: 10, y: 10, w: 50, h: 50, on: false },
    { id: 'lane', x: 300, y: 150, w: 80, h: 80 },
    { id: 'tl', x: 700, y: 500, w: 60, h: 100 },
    { id: 'fifth', x: 1, y: 1, w: 9, h: 9 },
    { id: 'sixth', x: 20, y: 20, w: 9, h: 9 },
    { id: 'seventh', x: 40, y: 40, w: 9, h: 9 },
    { id: 'bad', x: 'x', y: 2, w: 3, h: 4 }
  ] }));
  r.maskCutouts._lastPoll = -Infinity;
  r.render(model, s, 1040);
  h = hosts[hosts.length - 1].opts;
  assert.strictEqual(h.mask_cuts, '600 200 120 60 300 150 80 80 700 500 60 100 1 1 9 9 20 20 9 9 40 40 9 9', 'an "mlogo" rect is ignored (pocket)');
  assert.strictEqual(h.mask_cut_soft, 20);
  const n = hosts.length;
  r.render(model, s, 1060);
  assert.strictEqual(hosts.length, n, 'unchanged cuts do not resend the host op');

  // 4. a broken file keeps the last good cuts; a deleted file goes back to defaults
  fs.writeFileSync(file, '{ nope');
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  r.maskCutouts._lastPoll = -Infinity;
  r.render(model, s, 1080);
  assert.strictEqual(hosts.length, n, 'broken cutouts.json is ignored');
  fs.unlinkSync(file);
  r.maskCutouts._lastPoll = -Infinity;
  r.render(model, s, 1100);
  assert.ok(!hosts[hosts.length - 1].opts.mask_cuts, 'back to no rects');

  // 5. parseConfig clamps into the 1920x720 target
  const cfg = parseConfig(JSON.stringify({ soft: 999, cutouts: [{ id: 'edge', x: 1900, y: 700, w: 500, h: 500 }] }));
  assert.deepStrictEqual([cfg.cutouts[0].w, cfg.cutouts[0].h, cfg.soft], [20, 20, 64]);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

function testBmwNavPriority() {
  const { BmwNavPriority } = require(path.join(ROOT, 'apps', 'livecockpit', 'bmw_nav_priority.js'));
  const { EventEmitter } = require('events');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bnp-'));
  const sent = [];
  let busy = false;
  const connect = () => {
    const s = new EventEmitter();
    s.write = (line) => {
      const m = JSON.parse(line); sent.push(m.cmd + ':' + m.on);
      setImmediate(() => s.emit('data', JSON.stringify({ ev: 'status', state: 'showing', cluster: Number(m.on) }) + String.fromCharCode(10)));
    };
    s.destroy = () => {};
    setImmediate(() => {
      if (busy) { s.emit('data', '{"ev":"status","state":"error","target":null,"page":null,"reason":"busy"}' + String.fromCharCode(10)); return; }
      s.emit('connect');
    });
    return s;
  };
  const b = new BmwNavPriority({ dataDir: dir, connect, retryMs: 0 });
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return Promise.resolve()
    .then(() => {
      assert.strictEqual(b.update(1000, true, true), false, 'not before the route has run ON_AFTER_MS');
      assert.strictEqual(b.update(4000, true, true), true, 'BMW route -> yield');
      return flush();
    })
    .then(() => {
      assert.deepStrictEqual(sent, ['cluster:0'], 'phone map off the cluster through the live switch (no patch revert)');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'bmw-nav-priority.json'), 'utf8')).off, true);
      assert.strictEqual(b.update(5000, true, false), true, 'a short gap (rerouting) keeps it');
      assert.strictEqual(b.update(20000, true, false), false, 'route over -> phone map back');
      busy = true;
      return flush();
    })
    .then(() => {
      assert.deepStrictEqual(sent, ['cluster:0'], 'busy owner slot: nothing written');
      assert.strictEqual(b.status().state, 'failed');
      busy = false;
      b.update(21000, true, false);
      return flush();
    })
    .then(() => {
      assert.deepStrictEqual(sent, ['cluster:0', 'cluster:1']);
      // the setting off: back at once; a fresh start after an app restart mid-route puts the map back
      fs.writeFileSync(path.join(dir, 'bmw-nav-priority.json'), JSON.stringify({ off: true }));
      const b2 = new BmwNavPriority({ dataDir: dir, connect, retryMs: 0 });
      assert.strictEqual(b2.update(1000, false, false), false);
      return flush();
    })
    .then(() => {
      assert.deepStrictEqual(sent, ['cluster:0', 'cluster:1', 'cluster:1']);
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function testDaSignalLog() {
  const { DaSignalLog, DA_SIGNALS, pickFunctionalLibrary, MAX_BYTES } = require(path.join(ROOT, 'apps', 'livecockpit', 'da_signal_log.js'));
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'livecockpit', 'app.json'), 'utf8'));
  for (const iface of Object.keys(DA_SIGNALS)) {
    assert.ok(app.signals[iface] && app.signals[iface]._optional, iface + ' is an optional signal in app.json');
    DA_SIGNALS[iface].forEach((fld) => assert.strictEqual(app.signals[iface][fld], 's', iface + '.' + fld + ' subscribed'));
  }
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'da-log-'));
  let now = 1000000;
  const dl = new DaSignalLog({ dir, now: () => now, header: 'test' });
  const file = path.join(dir, 'da-signals.log');
  const lines = () => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  dl.note('FASuS.x', { a: 1 });
  dl.note('FASuS.x', { a: 1 });              // unchanged: nothing
  now += 500; dl.note('FASuS.x', { a: 2 });  // too soon: held back for the trailing write
  assert.deepStrictEqual(lines().map((l) => l.split(' ').slice(1).join(' ')), ['test', 'FASuS.x {"a":1}']);
  now += 5000; dl.note('Other.y', 3);
  assert.strictEqual(lines().length, 3);
  dl.stop();
  // the functional library keeps its assistance parts only (no speed / rpm)
  assert.deepStrictEqual(pickFunctionalLibrary({ speed: 1, rpm: 2, activeCruiseControl: { symbolACC: 1 }, ldmSym: 0 }),
    { activeCruiseControl: { symbolACC: 1 }, ldmSym: 0 });
  // symbol state from the car's display data (values as logged on the 2026-12-15 drive)
  const { daStateFromFld } = require(path.join(ROOT, 'apps', 'livecockpit', 'da_signal_log.js'));
  const fld = (bars, stw, line, arrowL) => ({ activeCruiseControl: { symbolACC: 'LDM_CAR_OFF', barsColorACC: bars },
    trafficJamAssist: { steeringWheel: stw, laneMarkingLeft: line, laneMarkingRight: line, arrowLeft: arrowL || 'LDM_SWA_ARROW_OFF', arrowRight: 'LDM_SWA_ARROW_OFF' } });
  assert.deepStrictEqual(daStateFromFld(fld('LDM_OFF', 'LDM_STW_OFF', 'LDM_LINE_OFF')),
    { acc: 'off', steer: 'off', laneChange: null, laneLine: null, lane: 'off', trafficLight: null });
  assert.deepStrictEqual(daStateFromFld(fld('LDM_STANDBY', 'LDM_STW_GREY', 'LDM_LINE_GREY_CONTINOUS')),
    { acc: 'ready', steer: 'ready', laneChange: null, laneLine: null, lane: 'ready', trafficLight: null });
  const act = daStateFromFld(fld('LDM_ACTIVE', 'LDM_STW_GREEN', 'LDM_LINE_GREEN_CONTINOUS', 'LDM_SWA_ARROW_HIGHLIGHTED'));
  assert.strictEqual(act.acc, 'active'); assert.strictEqual(act.steer, 'active');
  assert.deepStrictEqual(act.laneChange, { dir: 'left', phase: 'active' });
  // lane change as logged 2026-12-16: arrow STANDARD (= green) + that side's marking GREY_INTERRUPTED (= grey line)
  const chg = daStateFromFld({ activeCruiseControl: { barsColorACC: 'LDM_ACTIVE' }, trafficJamAssist: { steeringWheel: 'LDM_STW_GREEN',
    laneMarkingLeft: 'LDM_LINE_GREEN_CONTINOUS', laneMarkingRight: 'LDM_LINE_GREY_INTERRUPTED', arrowLeft: 'LDM_SWA_ARROW_OFF', arrowRight: 'LDM_SWA_ARROW_STANDARD' } });
  assert.deepStrictEqual(chg.laneChange, { dir: 'right', phase: 'active' });
  assert.strictEqual(chg.laneLine, 'right');
  const over = daStateFromFld(fld('LDM_PASSOVER', 'LDM_STW_YELLOW', 'LDM_LINE_OFF'));
  assert.strictEqual(over.acc, 'override'); assert.strictEqual(over.steer, 'warn');
  // rotates once past MAX_BYTES
  fs.writeFileSync(file, Buffer.alloc(MAX_BYTES + 10, 0x41));
  const dl2 = new DaSignalLog({ dir, now: () => now });
  dl2.note('Z.z', 1);
  assert.ok(fs.existsSync(file + '.1') && fs.statSync(file).size < 200, 'rotated to da-signals.log.1');
  fs.rmSync(dir, { recursive: true, force: true });
}

function testDaSymbolsScenarioAndLayout() {
  const builtJsDir = path.join(ROOT, 'dist', 'livecockpit', 'source', 'javascript');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits } = require(path.join(builtJsDir, 'units.js'));
  const da = require(path.join(builtJsDir, 'da_symbols.js'));
  const images = [];
  class DaCR extends EventEmitter {
    constructor() { super(); this._next = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.hostCuts = 6; this.renderState = true; }
    connect() { this.emit('ready'); }
    close() {}
    image(o) { const ref = this._next++; images.push(Object.assign({ ref }, o)); return ref; }
    effect() { return this._next++; }
    pixels() { return true; }
    set() {}
    drop() {}
    uniform() {}
    host() {}
    unhost() {}
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-da-'));
  // stand-ins only: no BMW pictures in the repo (owner's manual: 108 px squares; KOMBI: their real sizes)
  const { Canvas } = require(path.join(builtJsDir, 'kit', 'canvas.js'));
  const block = (w, h, col) => { const c = new Canvas(w, h); c.clear([0, 0, 0, 0]); c.fillRect(Math.round(w * 0.2), Math.round(h * 0.2), Math.round(w * 0.6), Math.round(h * 0.6), col); return c.png(); };
  const iconDir = path.join(dataDir, 'iba');
  fs.mkdirSync(iconDir);
  da.allIconIds().filter((id) => id !== '1876608').forEach((id) => fs.writeFileSync(path.join(iconDir, id + '.png'), block(108, 108, [80, 213, 0, 255])));
  const kombiDir = path.join(dataDir, 'da_kombi');
  fs.mkdirSync(kombiDir);
  const kombi = {
    ADASMinState_ACC_Active: block(114, 62, [120, 200, 0, 255]), ADASMinState_ACC_Inactive: block(114, 62, [120, 120, 120, 255]),
    ADASMinState_LGAIcon_Active: block(78, 78, [120, 200, 0, 255]), ADASMinState_LGAIcon_Inactive: block(60, 60, [120, 120, 120, 255]),
    ADASMinState_LGA_Arrow_Left_Inactive: block(41, 48, [120, 120, 120, 255]), ADASMinState_LGA_Arrow_Left_Active: block(45, 56, [120, 200, 0, 255]), ADASMinState_LGA_Line_Left: block(29, 120, [150, 150, 150, 255]), ADASMinState_LGA_Arrow_Right_Active: block(44, 56, [120, 200, 0, 255]),
    tex_ucclights: block(270, 264, [255, 0, 0, 255]),
  };
  Object.keys(kombi).forEach((k) => { kombi[k] = kombi[k].toString('base64'); });
  fs.writeFileSync(path.join(kombiDir, 'pictures.json'), JSON.stringify(kombi));
  const r = new OverlayRenderer({ ClusterRender: DaCR, allowPanel: true, dataDir, daIconDir: iconDir, daKombiDir: kombiDir });
  r.connect();
  const model = { units: resolveUnits({ unitSystem: 'metric' }, {}), profile: { kind: 'ice', isPhev: false, isCold: false }, telemetry: { speedKmh: 62, gear: 3 }, efficiency: {} };
  const s = { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' };
  r.cr.emit('hosting', 'map', { state: 'live' });
  const vis = (n) => Boolean(r.layers[n] && r.layers[n].visible);
  const px = (n, x, y) => { const l = r.layers[n], i = (y * l.cv.w + x) * 4; return [l.cv.d[i], l.cv.d[i + 1], l.cv.d[i + 2], l.cv.d[i + 3]]; };

  // 1. no signals, no scenario: nothing drawn
  r.render(model, s, 1000);
  assert.deepStrictEqual(r.daSymbolsShown, []);

  // 2. scenario file: DA+ changing lanes to the left -> KOMBI pictures: ACC, green left arrow, green wheel
  //    (its own place, steer_on), grey line on the left
  fs.writeFileSync(path.join(dataDir, 'da-scenario.json'), JSON.stringify({ scenario: 'lc_left' }));
  r._daScenarioPoll = -Infinity;
  r.render(model, s, 1020);
  assert.deepStrictEqual(r.daSymbolsShown, ['acc:ACC_Active', 'lc_left:LGA_Arrow_Left_Active', 'steer_on:LGAIcon_Active', 'line_left:LGA_Line_Left']);
  assert.ok(vis('da_acc') && vis('da_steer_on') && !vis('da_steer') && vis('da_lc_left') && !vis('da_lc_right') && vis('da_line_left') && !vis('da_traffic_light'));
  assert.deepStrictEqual(r.layers.da_steer_on.rect, { x: 477, y: 430, w: 90, h: 90 });
  assert.deepStrictEqual(r.layers.da_acc.rect, { x: 368, y: 456, w: 90, h: 49 }, 'ACC box keeps the KOMBI aspect (114 x 62)');
  assert.deepStrictEqual(px('da_steer_on', 45, 45), [120, 200, 0, 255], 'wheel scaled into the layer');
  assert.strictEqual(px('da_steer_on', 0, 0)[3], 0, 'transparent outside the picture');
  // the green wheel at the KOMBI's own size (78/89 of the box), centred: its edge (20 % in) lands near
  // (90 - 78*90/89)/2 + 0.2*78*90/89
  const edge = Math.round((90 - 78 * 90 / 89) / 2 + 0.2 * 78 * 90 / 89);
  assert.strictEqual(px('da_steer_on', edge - 2, 45)[3], 0);
  assert.strictEqual(px('da_steer_on', edge + 2, 45)[3], 255);
  assert.strictEqual(images.find((i) => i.ref === r.layers.da_steer_on.ref).target, 'panel');

  // 2b. ECO PRO: ACC / wheel / arrows move to their "eco" place (tuned ECO PRO places); back in comfort
  const mEco = Object.assign({}, model, { telemetry: Object.assign({}, model.telemetry, { driveMode: 'eco' }) });
  r.render(mEco, s, 1025);
  assert.deepStrictEqual(r.layers.da_steer_on.rect, { x: 477, y: 259, w: 90, h: 90 });
  assert.deepStrictEqual(r.layers.da_acc.rect, { x: 366, y: 285, w: 90, h: 49 });
  const mCom = Object.assign({}, model, { telemetry: Object.assign({}, model.telemetry, { driveMode: 'comfort' }) });
  r.render(mCom, s, 1030);
  assert.deepStrictEqual(r.layers.da_steer_on.rect, { x: 477, y: 430, w: 90, h: 90 });

  // 3. telemetry.da is used when there is no scenario; a moved/resized symbol follows cutouts.json;
  //    the traffic light is one cell of the KOMBI sprite sheet
  fs.unlinkSync(path.join(dataDir, 'da-scenario.json'));
  fs.writeFileSync(path.join(dataDir, 'cutouts.json'), JSON.stringify({ cutouts: [], symbols: { traffic_light: { x: 700, y: 400, size: 66 }, lane: { on: false } } }));
  r._daScenarioPoll = -Infinity; r.maskCutouts._lastPoll = -Infinity;
  const m2 = Object.assign({}, model, { telemetry: Object.assign({}, model.telemetry, { da: { acc: 'ready', lane: 'active', trafficLight: 'red' } }) });
  r.render(m2, s, 1040);
  assert.deepStrictEqual(r.daSymbolsShown, ['acc:ACC_Inactive', 'traffic_light:tex_ucclights@0,0+tex_uccBG']);
  assert.deepStrictEqual(r.layers.da_traffic_light.rect, { x: 700, y: 400, w: 45, h: 66 });
  assert.ok(!vis('da_lane'), 'a switched-off symbol is not drawn');

  // 3b. a KOMBI picture missing (override) -> the owner's manual one; both missing (IBA green light
  //     here, KOMBI green is present) -> KOMBI; owner's manual only and missing -> hidden
  const m3 = Object.assign({}, m2, { telemetry: Object.assign({}, m2.telemetry, { da: { acc: 'override', trafficLight: 'green' } }) });
  r.render(m3, s, 1050);
  assert.deepStrictEqual(r.daSymbolsShown, ['acc:1585715', 'traffic_light:tex_ucclights@90,132+tex_uccBG']);

  // 4. map not hosted (native) -> symbols hidden
  r.render(m2, Object.assign({}, s, { mapHostMode: 'native' }), 1060);
  assert.deepStrictEqual(r.daSymbolsShown, []);
  assert.ok(!vis('da_acc') && !vis('da_traffic_light'));

  // 5. without KOMBI pictures: owner's manual only (wheel with the arrow, mirrored for right; no arrow layers)
  const pics = new da.PictureSource({ dir: iconDir, kombiDir: path.join(dataDir, 'none') });
  const st = da.scenarioState('lc_right');
  assert.strictEqual(da.symbolKey('steer_on', st, pics), '1585720m');
  assert.strictEqual(da.symbolKey('steer', st, pics), '-', 'the grey wheel only when ready');
  assert.strictEqual(da.symbolKey('lc_right', st, pics), '-');
  assert.strictEqual(da.symbolKey('traffic_light', da.scenarioState('tl_green'), pics), '-', 'missing picture: nothing');
  assert.strictEqual(da.symbolKey('traffic_light', da.scenarioState('tl_yellow'), pics), '-', 'the manual has no yellow light');

  // 6. every scenario is sane
  Object.keys(da.SCENARIOS).forEach((id) => {
    const sc = da.scenarioState(id);
    Object.keys(da.SYMBOLS).forEach((sym) => { da.symbolKey(sym, sc, pics); da.symbolKey(sym, sc); });
  });
  assert.deepStrictEqual(da.normaliseState({ acc: 'bogus', laneChange: { dir: 'up' } }), { acc: 'off', steer: 'off', laneChange: null, laneLine: null, lane: 'off', trafficLight: null });
  assert.deepStrictEqual(da.symbolCandidates('lc_right', da.scenarioState('lc_right')), [{ src: 'kombi', name: 'ADASMinState_LGA_Arrow_Right_Active', crop: null }]);
  assert.deepStrictEqual(da.symbolCandidates('lc_left', da.scenarioState('lc_right')), []);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

function main() {
  const tests = [
    testBuildCockpitProfileDisablesPodsOnly,
    testActivateAndDeactivateWithExistingLocalConf,
    testRepairAndRestoreStaleClusterRenderLocalConf,
    testActivateNoOpWhenWazeAbsent,
    testSharesBmwFontsReadablyAndRemovesThem,
    testOverlayRendererFullviewMapHost,
    testOverlayRendererMaskCuts,
    testDaSymbolsScenarioAndLayout,
    testDaSignalLog,
    testBmwNavPriority,
    testClusterWidgetPlateToggles,
    testAppRequiresAndSchema2Catalog,
    testFullviewUpstreamPatcherAndExtraCatalog,
    testSimplifiedChineseLocaleAndPackage,
    testBmwOriginalStyleAndMenu
  ];
  // tests may return a promise (socket fakes); run them one after another
  return tests.reduce((p, fn) => p.then(() => fn()).then(() => console.log(`PASS ${fn.name}`)), Promise.resolve())
    .then(() => console.log(`All ${tests.length} fullview companion & Schema 2 catalog tests passed.`));
}

main().catch((e) => { console.error(e); process.exit(1); });
