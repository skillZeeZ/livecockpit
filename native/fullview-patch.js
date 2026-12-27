#!/usr/bin/env node
/**
 * Applies deterministic FullView (1632x720) & LiveCockpit patches to pinned
 * upstream open-source trees (`robertnisipeanu/idrive-apps` & `robertnisipeanu/mgu-store`)
 * during cloud CI/Release builds so the repository stays compact (<100 files) while
 * compiling authentic GPL-3.0 / MPL-2.0 native MGU binaries.
 *
 * Usage:
 *   node native/fullview-patch.js --idrive-apps <dir> [--mgu-store <dir>]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const UPSTREAM_PINS = {
  idriveAppsRepo: 'robertnisipeanu/idrive-apps',
  idriveAppsCommit: 'eb99ddf22c21aeb41eaf93d504b05fdddc1baca3',
  mguStoreRepo: 'robertnisipeanu/mgu-store',
  mguStoreCommit: '37702a880f1ed5fd346f4c944127fb276920be9c',
  clusterRenderVersion: '2.9.22',
  wazeOnClusterVersion: '2.9.15',
  robertnWazeAppVersion: '2.9.15',
  mguRenderVersion: '0.6.26'
};

function replaceExactOrThrow(text, target, replacement, label) {
  if (text.indexOf(target) === -1) {
    throw new Error('fullview-patch: expected snippet not found in ' + label);
  }
  return text.split(target).join(replacement);
}

function setIniLine(text, key, newValue) {
  const re = new RegExp('^(' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=).*$', 'm');
  if (!re.test(text)) {
    throw new Error('fullview-patch: INI key not found: ' + key);
  }
  return text.replace(re, '$1 ' + newValue);
}

function patchMapGeometry(crDir) {
  const hPath = path.join(crDir, 'kit', 'map_geometry.h');
  const cppPath = path.join(crDir, 'kit', 'map_geometry.cpp');

  let hText = fs.readFileSync(hPath, 'utf8');
  if (hText.indexOf('kMaxMapTexWidth') === -1) {
    hText = replaceExactOrThrow(
      hText,
      'constexpr uint32_t kMapAreaHeight = 480;',
      'constexpr uint32_t kMapAreaHeight = 480;\nconstexpr uint32_t kMaxMapTexWidth = 1632;\nconstexpr uint32_t kMaxMapTexHeight = 720;',
      'kit/map_geometry.h'
    );
    fs.writeFileSync(hPath, hText, 'utf8');
  }

  let cppText = fs.readFileSync(cppPath, 'utf8');
  if (cppText.indexOf('kMaxMapTexWidth') === -1) {
    cppText = replaceExactOrThrow(
      cppText,
      'if (tex_w > kMapAreaWidth || tex_h > kMapAreaHeight)\n        return "texture larger than the 1088x480 map area";',
      'if (tex_w > kMaxMapTexWidth || tex_h > kMaxMapTexHeight)\n        return "texture larger than 1632x720";',
      'kit/map_geometry.cpp'
    );
    fs.writeFileSync(cppPath, cppText, 'utf8');
  }
}

const MASK_VIDEO_SHADERS_CPP = [
  'const char *const kMaskAtlasFragmentShader = R"(#version 100',
  'precision highp float;',
  'uniform sampler2D u_image;',
  'uniform vec2 u_size;',
  'uniform float u_opacity;',
  'uniform vec4 u_mask;',
  'uniform vec2 u_mask_sz;',
  'uniform vec4 u_cut0;',
  'uniform vec4 u_cut1;',
  'uniform vec4 u_cut2;',
  'uniform vec4 u_cut3;',
  'uniform vec4 u_cut4;',
  'uniform vec4 u_cut5;',
  'uniform float u_cut_soft;',
  'varying vec2 v_uv;',
  'float smin_m(float a, float b, float k) {',
  '    float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);',
  '    return mix(b, a, h) - k * h * (1.0 - h);',
  '}',
  '/* mask_cuts: a rounded rect (x0, y0, x1, y1 in target pixels) the picture is cut out of, so what is',
  ' * drawn under the host shows through; softened outwards by u_cut_soft. x1 <= x0: no cut. */',
  'float cut_a(vec4 c, vec2 p) {',
  '    if (c.z <= c.x || c.w <= c.y) return 1.0;',
  '    vec2 hs = 0.5 * (c.zw - c.xy);',
  '    float r = min(10.0, min(hs.x, hs.y));',
  '    vec2 q = abs(p - 0.5 * (c.xy + c.zw)) - hs + vec2(r);',
  '    float sd = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;',
  '    return smoothstep(0.0, max(u_cut_soft, 1.0), sd);',
  '}',
  'void main() {',
  '    vec2 l = v_uv * u_size;',
  '    float th = u_size.y * 1.5;',
  '    vec2 c = clamp(vec2(l.x * 0.5 + 0.25, l.y * 0.5), vec2(0.5), u_size * 0.5 - 0.5);',
  '    float y = texture2D(u_image, vec2(v_uv.x, clamp(l.y, 0.5, u_size.y - 0.5) / th)).r;',
  '    float u = texture2D(u_image, vec2(c.x / u_size.x, (u_size.y + c.y) / th)).r - 128.0 / 255.0;',
  '    float v = texture2D(u_image, vec2((u_size.x * 0.5 + c.x) / u_size.x, (u_size.y + c.y) / th)).r - 128.0 / 255.0;',
  '    vec3 rgb = vec3(y + 1.402 * v, y - 0.344136 * u - 0.714136 * v, y + 1.772 * u);',
  '    float ma = 1.0;',
  '    if (u_mask.x > 0.5) {',
  '        float wx = u_mask.z + v_uv.x * u_mask_sz.x;',
  '        float wy = u_mask.w + v_uv.y * u_mask_sz.y;',
  '        float ax = abs(wx - 960.0);',
  '        float mPocket = step(199.5, u_mask.y);',
  '        float featherRaw = u_mask.y - 200.0 * mPocket;',
  '        float fPx = clamp(featherRaw > 1.0 ? featherRaw : 52.0, 28.0, 160.0);',
  '        if (u_mask.x < 1.5) {',
  '            if (ax < 620.0 - fPx * 1.4 && wy > 112.0 + fPx * 1.2 && wy < 598.0 - fPx) {',
  '                ma = 1.0;',
  '            } else {',
  '                float halfW;',
  '                float invSec;',
  '                if (wy <= 360.0) {',
  '                    float u = clamp((360.0 - wy) * (1.0 / 237.0), 0.0, 1.4);',
  '                    halfW = 808.0 + u * (-42.11 + u * (-230.84 + u * (172.68 - 157.64 * u)));',
  '                    invSec = clamp(0.9935 + u * (-0.4654 - 0.1617 * u), 0.25, 1.0);',
  '                } else {',
  '                    float v = clamp((wy - 360.0) * (1.0 / 239.0), 0.0, 1.4);',
  '                    halfW = 808.0 + v * (-30.44 + v * (-144.06 + 18.44 * v));',
  '                    invSec = clamp(1.0045 + v * (-0.3488 + 0.0061 * v), 0.60, 1.0);',
  '                }',
  '                float sdSide = (ax - halfW) * invSec;',
  '                float tTop = clamp(ax * (1.0 / 560.0), 0.0, 1.4);',
  '                float topY = 86.0 + 26.0 * tTop * tTop + mPocket * 60.0 * (1.0 - smoothstep(90.0, 150.0, ax));',
  '                float sdTop = topY - wy;',
  '                float tBot = clamp(ax * (1.0 / 560.0), 0.0, 1.0);',
  '                float botY = 606.0 - 8.0 * tBot * tBot;',
  '                float sdBot = wy - botY;',
  '                float luma = dot(rgb, vec3(0.299, 0.587, 0.114));',
  '                float dayBoost = smoothstep(0.60, 0.90, luma);',
  '                float fSide = fPx * (1.0 + 0.35 * dayBoost);',
  '                float fTop = clamp(fPx * (0.85 + 0.25 * dayBoost), 24.0, 92.0);',
  '                float fBot = clamp(fPx * 0.85, 28.0, 64.0);',
  '                float nd = -smin_m(-(sdSide / fSide), -(sdTop / fTop), 0.45);',
  '                nd = -smin_m(-nd, -(sdBot / fBot), 0.45);',
  '                ma = 1.0 - smoothstep(-1.0, 0.0, nd);',
  '                ma = ma * (1.0 - 0.35 * dayBoost * (1.0 - ma));',
  '            }',
  '        } else {',
  '            float dy = (wy - 360.0) / 248.0;',
  '            float sdTop = 112.0 - wy;',
  '            float sdBot = wy - 608.0;',
  '            float fC = clamp(fPx * 0.85, 24.0, 88.0);',
  '            float aDy = sqrt(dy * dy + 0.025);',
  '            float halfW = 560.0 - 220.0 * aDy;',
  '            float dHalf = (-220.0 * (dy / aDy)) / 248.0;',
  '            float sdSide = (ax - halfW) / sqrt(1.0 + dHalf * dHalf);',
  '            float sd = -smin_m(-sdSide, -sdTop, 30.0);',
  '            sd = -smin_m(-sd, -sdBot, 30.0);',
  '            ma = 1.0 - smoothstep(-fC, 0.0, sd);',
  '        }',
  '        vec2 wp = vec2(wx, wy);',
  '        ma *= cut_a(u_cut0, wp) * cut_a(u_cut1, wp) * cut_a(u_cut2, wp) * cut_a(u_cut3, wp) *',
  '              cut_a(u_cut4, wp) * cut_a(u_cut5, wp);',
  '        if (ma <= 0.002) discard;',
  '    }',
  '    gl_FragColor = vec4(clamp(rgb, 0.0, 1.0), u_opacity * ma);',
  '})";',
  '',
  'const char *const kMaskBlockFragmentShader = R"(#version 100',
  'precision highp float;',
  'uniform sampler2D u_image;',
  'uniform vec2 u_size;',
  'uniform float u_opacity;',
  'uniform vec4 u_mask;',
  'uniform vec2 u_mask_sz;',
  'uniform vec4 u_cut0;',
  'uniform vec4 u_cut1;',
  'uniform vec4 u_cut2;',
  'uniform vec4 u_cut3;',
  'uniform vec4 u_cut4;',
  'uniform vec4 u_cut5;',
  'uniform float u_cut_soft;',
  'varying vec2 v_uv;',
  'float byte_of(float s) { return floor(s * 255.0 + 0.5); }',
  'float smin_m(float a, float b, float k) {',
  '    float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);',
  '    return mix(b, a, h) - k * h * (1.0 - h);',
  '}',
  '/* mask_cuts: a rounded rect (x0, y0, x1, y1 in target pixels) the picture is cut out of, so what is',
  ' * drawn under the host shows through; softened outwards by u_cut_soft. x1 <= x0: no cut. */',
  'float cut_a(vec4 c, vec2 p) {',
  '    if (c.z <= c.x || c.w <= c.y) return 1.0;',
  '    vec2 hs = 0.5 * (c.zw - c.xy);',
  '    float r = min(10.0, min(hs.x, hs.y));',
  '    vec2 q = abs(p - 0.5 * (c.xy + c.zw)) - hs + vec2(r);',
  '    float sd = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;',
  '    return smoothstep(0.0, max(u_cut_soft, 1.0), sd);',
  '}',
  'vec3 rgb565(float lo, float hi) {',
  '    float r = floor(hi * 0.125);',
  '    float g_hi = hi - r * 8.0;',
  '    float g_lo = floor(lo * 0.03125);',
  '    float b = lo - g_lo * 32.0;',
  '    float g = g_hi * 8.0 + g_lo;',
  '    return vec3(r * (1.0 / 31.0), g * (1.0 / 63.0), b * (1.0 / 31.0));',
  '}',
  '/* mask_block_shader(true) puts the map dictionary lookup (kMapLookup) in place of the next line */',
  'vec2 map_block(vec2 b) { return b; }',
  'void main() {',
  '    vec2 p = clamp(floor(v_uv * u_size), vec2(0.0), u_size - 1.0);',
  '    vec2 blk = floor(p * 0.25);',
  '    vec2 q = p - blk * 4.0;',
  '    vec2 inv_tex = vec2(2.0, 4.0) / u_size;',
  '    blk = map_block(blk);',
  '    float ty = (blk.y + 0.5) * inv_tex.y;',
  '    vec4 e = texture2D(u_image, vec2((blk.x * 2.0 + 0.5) * inv_tex.x, ty));',
  '    vec4 s = texture2D(u_image, vec2((blk.x * 2.0 + 1.5) * inv_tex.x, ty));',
  '    vec3 c0 = rgb565(byte_of(e.r), byte_of(e.g));',
  '    vec3 c1 = rgb565(byte_of(e.b), byte_of(e.a));',
  '    float row = byte_of(q.y < 1.0 ? s.r : q.y < 2.0 ? s.g : q.y < 3.0 ? s.b : s.a);',
  '    float mul = q.x < 1.0 ? 1.0 : q.x < 2.0 ? 0.25 : q.x < 3.0 ? 0.0625 : 0.015625;',
  '    float shifted = floor(row * mul);',
  '    float sel = shifted - floor(shifted * 0.25) * 4.0;',
  '    float w = sel < 0.5 ? 0.0 : sel < 1.5 ? 1.0 : sel < 2.5 ? (1.0 / 3.0) : (2.0 / 3.0);',
  '    vec3 c = mix(c0, c1, w);',
  '    float ma = 1.0;',
  '    if (u_mask.x > 0.5) {',
  '        float wx = u_mask.z + v_uv.x * u_mask_sz.x;',
  '        float wy = u_mask.w + v_uv.y * u_mask_sz.y;',
  '        float ax = abs(wx - 960.0);',
  '        float mPocket = step(199.5, u_mask.y);',
  '        float featherRaw = u_mask.y - 200.0 * mPocket;',
  '        float fPx = clamp(featherRaw > 1.0 ? featherRaw : 52.0, 28.0, 160.0);',
  '        if (u_mask.x < 1.5) {',
  '            if (ax < 620.0 - fPx * 1.4 && wy > 112.0 + fPx * 1.2 && wy < 598.0 - fPx) {',
  '                ma = 1.0;',
  '            } else {',
  '                float halfW;',
  '                float invSec;',
  '                if (wy <= 360.0) {',
  '                    float u = clamp((360.0 - wy) * (1.0 / 237.0), 0.0, 1.4);',
  '                    halfW = 808.0 + u * (-42.11 + u * (-230.84 + u * (172.68 - 157.64 * u)));',
  '                    invSec = clamp(0.9935 + u * (-0.4654 - 0.1617 * u), 0.25, 1.0);',
  '                } else {',
  '                    float v = clamp((wy - 360.0) * (1.0 / 239.0), 0.0, 1.4);',
  '                    halfW = 808.0 + v * (-30.44 + v * (-144.06 + 18.44 * v));',
  '                    invSec = clamp(1.0045 + v * (-0.3488 + 0.0061 * v), 0.60, 1.0);',
  '                }',
  '                float sdSide = (ax - halfW) * invSec;',
  '                float tTop = clamp(ax * (1.0 / 560.0), 0.0, 1.4);',
  '                float topY = 86.0 + 26.0 * tTop * tTop + mPocket * 60.0 * (1.0 - smoothstep(90.0, 150.0, ax));',
  '                float sdTop = topY - wy;',
  '                float tBot = clamp(ax * (1.0 / 560.0), 0.0, 1.0);',
  '                float botY = 606.0 - 8.0 * tBot * tBot;',
  '                float sdBot = wy - botY;',
  '                float luma = dot(c, vec3(0.299, 0.587, 0.114));',
  '                float dayBoost = smoothstep(0.60, 0.90, luma);',
  '                float fSide = fPx * (1.0 + 0.35 * dayBoost);',
  '                float fTop = clamp(fPx * (0.85 + 0.25 * dayBoost), 24.0, 92.0);',
  '                float fBot = clamp(fPx * 0.85, 28.0, 64.0);',
  '                float nd = -smin_m(-(sdSide / fSide), -(sdTop / fTop), 0.45);',
  '                nd = -smin_m(-nd, -(sdBot / fBot), 0.45);',
  '                ma = 1.0 - smoothstep(-1.0, 0.0, nd);',
  '                ma = ma * (1.0 - 0.35 * dayBoost * (1.0 - ma));',
  '            }',
  '        } else {',
  '            float dy = (wy - 360.0) / 248.0;',
  '            float sdTop = 112.0 - wy;',
  '            float sdBot = wy - 608.0;',
  '            float fC = clamp(fPx * 0.85, 24.0, 88.0);',
  '            float aDy = sqrt(dy * dy + 0.025);',
  '            float halfW = 560.0 - 220.0 * aDy;',
  '            float dHalf = (-220.0 * (dy / aDy)) / 248.0;',
  '            float sdSide = (ax - halfW) / sqrt(1.0 + dHalf * dHalf);',
  '            float sd = -smin_m(-sdSide, -sdTop, 30.0);',
  '            sd = -smin_m(-sd, -sdBot, 30.0);',
  '            ma = 1.0 - smoothstep(-fC, 0.0, sd);',
  '        }',
  '        vec2 wp = vec2(wx, wy);',
  '        ma *= cut_a(u_cut0, wp) * cut_a(u_cut1, wp) * cut_a(u_cut2, wp) * cut_a(u_cut3, wp) *',
  '              cut_a(u_cut4, wp) * cut_a(u_cut5, wp);',
  '        if (ma <= 0.002) discard;',
  '    }',
  '    gl_FragColor = vec4(c, u_opacity * ma);',
  '})";',
  '',
  '/* kMaskBlockFragmentShader for a map dictionary\'s packed pictures too (indexed: compositor.cpp\'s map layer) */',
  'std::string mask_block_shader(bool indexed)',
  '{',
  '    std::string s = kMaskBlockFragmentShader;',
  '    static const char kDirect[] = "vec2 map_block(vec2 b) { return b; }";',
  '    const size_t at = s.find(kDirect);',
  '    if (indexed && at != std::string::npos)',
  '        s.replace(at, sizeof kDirect - 1, crk::kMapLookup);',
  '    return s;',
  '}',
  ''
].join('\n');

function patchHostVideoMask(crDir) {
  // Keep kit/yuv_atlas.cpp and kit/block_pack.cpp 100% untouched so upstream TraceGpu
  // golden shader/call hashes match byte-for-byte; lazily compile dedicated mask shaders
  // only when a host requests mask_mode > 0 (matching Compositor::edge_effects()).

  // 1. src/video_layer.h: mask_mode & mask_feather + dedicated mask shaders + set_mask()
  const vlHPath = path.join(crDir, 'src', 'video_layer.h');
  let vlH = fs.readFileSync(vlHPath, 'utf8');
  if (vlH.indexOf('kMaskAtlasFragmentShader') === -1) {
    vlH = replaceExactOrThrow(
      vlH,
      [
        'struct VideoEdge {',
        '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0;',
        '    bool on() const { return top || bottom; }',
        '    bool operator==(const VideoEdge &o) const',
        '    {',
        '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur;',
        '    }',
        '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
        '};'
      ].join('\n'),
      [
        'struct VideoEdge {',
        '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0, mask_mode = 0, mask_feather = 52;',
        '    uint32_t cut[24] = {};   /* mask_cuts: up to 6 x, y, w, h in target pixels (w 0: none) */',
        '    uint32_t cut_soft = 12;   /* mask_cut_soft: px the cuts soften outwards */',
        '    bool on() const { return top || bottom; }',
        '    bool has_mask() const { return mask_mode > 0; }',
        '    bool any() const { return on() || has_mask(); }',
        '    bool same_cuts(const VideoEdge &o) const',
        '    {',
        '        for (int i = 0; i < 24; i++)',
        '            if (cut[i] != o.cut[i])',
        '                return false;',
        '        return cut_soft == o.cut_soft;',
        '    }',
        '    bool operator==(const VideoEdge &o) const',
        '    {',
        '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur &&',
        '               mask_mode == o.mask_mode && mask_feather == o.mask_feather && same_cuts(o);',
        '    }',
        '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
        '};'
      ].join('\n'),
      'src/video_layer.h VideoEdge'
    );
    vlH = replaceExactOrThrow(
      vlH,
      'extern const char *const kEdgeAtlasFragmentShader;\nstd::string edge_block_shader(bool indexed);',
      'extern const char *const kEdgeAtlasFragmentShader;\nstd::string edge_block_shader(bool indexed);\nextern const char *const kMaskAtlasFragmentShader;\nextern const char *const kMaskBlockFragmentShader;\nstd::string mask_block_shader(bool indexed);',
      'src/video_layer.h mask shader decls'
    );
    vlH = replaceExactOrThrow(
      vlH,
      'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect);',
      'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect, int mask_atlas = 0, int mask_block = 0);',
      'src/video_layer.h set_edge decl'
    );
    vlH = replaceExactOrThrow(
      vlH,
      '    void make_edge_quads();\n    void drop_edge_quads();',
      '    void make_edge_quads();\n    void drop_edge_quads();\n    int mask_fx_[2] = {0, 0};\n    bool masked_quads_ = false;\n    void set_mask();\n    bool cut_uniforms(Graph *g, int quad);',
      'src/video_layer.h set_mask'
    );
    fs.writeFileSync(vlHPath, vlH, 'utf8');
  }

  // 2. src/video_layer.cpp: define mask shaders, swap quads lazily on mask_mode > 0, skip occlude() when masked
  const vlCppPath = path.join(crDir, 'src', 'video_layer.cpp');
  let vlCpp = fs.readFileSync(vlCppPath, 'utf8');
  if (vlCpp.indexOf('kMaskAtlasFragmentShader') === -1) {
    vlCpp = replaceExactOrThrow(
      vlCpp,
      'VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
      MASK_VIDEO_SHADERS_CPP + '\nVideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
      'src/video_layer.cpp mask shaders'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)',
      'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned && !edge_.has_mask())',
      'src/video_layer.cpp occlude'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      [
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
        '}'
      ].join('\n'),
      [
        'bool VideoLayer::make_atlas_quads(Graph *g)',
        '{',
        '    const Rect r = drawn_params().rect;',
        '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
        '    const bool masked = edge_.has_mask() && mask_fx_[0] && (!p_.pan_blocks || mask_fx_[1]);',
        '    atlas_quad_ = g->quad(masked ? mask_fx_[0] : atlas_effect_, r);',
        '    bool ok = atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&',
        '              g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&',
        '              g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);',
        '    if (ok && masked) {',
        '        const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '        const float mask_sz[2] = {(float)r.w, (float)r.h};',
        '        ok = g->uniform(atlas_quad_, "u_mask", mask, 4) && g->uniform(atlas_quad_, "u_mask_sz", mask_sz, 2) &&',
        '             cut_uniforms(g, atlas_quad_);',
        '    }',
        '    masked_quads_ = ok && masked;',
        '    return ok;',
        '}',
        '',
        'bool VideoLayer::make_block_quads(Graph *g)',
        '{',
        '    const Rect r = drawn_params().rect;',
        '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
        '    const bool masked = edge_.has_mask() && mask_fx_[0] && mask_fx_[1];',
        '    block_quad_ = g->quad(masked ? mask_fx_[1] : block_effect_, r);',
        '    bool ok = block_quad_ && g->turn(block_quad_, drawn_params().turn()) && g->texture(block_quad_, "u_image", block_buf_[0]) &&',
        '              (!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1)) &&',
        '              g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&',
        '              g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);',
        '    if (ok && masked) {',
        '        const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '        const float mask_sz[2] = {(float)r.w, (float)r.h};',
        '        ok = g->uniform(block_quad_, "u_mask", mask, 4) && g->uniform(block_quad_, "u_mask_sz", mask_sz, 2) &&',
        '             cut_uniforms(g, block_quad_);',
        '    }',
        '    if (!atlas_quad_)   /* always_packed: the only quad */',
        '        masked_quads_ = ok && masked;',
        '    return ok;',
        '}',
        '',
        'bool VideoLayer::cut_uniforms(Graph *g, int quad)',
        '{',
        '    static const char *const names[6] = {"u_cut0", "u_cut1", "u_cut2", "u_cut3", "u_cut4", "u_cut5"};',
        '    const float soft = (float)edge_.cut_soft;',
        '    bool ok = g->uniform(quad, "u_cut_soft", &soft, 1);',
        '    for (int i = 0; i < 6; i++) {',
        '        const uint32_t *c = edge_.cut + i * 4;',
        '        const float v[4] = {(float)c[0], (float)c[1], (float)(c[0] + c[2]), (float)(c[1] + c[3])};',
        '        ok = g->uniform(quad, names[i], v, 4) && ok;',
        '    }',
        '    return ok;',
        '}',
        '',
        'void VideoLayer::set_mask()',
        '{',
        '    if (!g_ || !masked_quads_)',
        '        return;',
        '    const Rect r = drawn_params().rect;',
        '    const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '    const float mask_sz[2] = {(float)r.w, (float)r.h};',
        '    for (int q : {atlas_quad_, block_quad_}) {',
        '        if (!q)',
        '            continue;',
        '        g_->uniform(q, "u_mask", mask, 4);',
        '        g_->uniform(q, "u_mask_sz", mask_sz, 2);',
        '        cut_uniforms(g_, q);',
        '    }',
        '}',
        '',
        'void VideoLayer::drop_quads()',
        '{',
        '    if (atlas_quad_) g_->drop_quad(atlas_quad_);',
        '    if (block_quad_) g_->drop_quad(block_quad_);',
        '    drop_edge_quads();',
        '}',
        '',
        'bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect, int mask_atlas, int mask_block)',
        '{',
        '    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])) &&',
        '        (!e.has_mask() || (mask_atlas == mask_fx_[0] && mask_block == mask_fx_[1])))',
        '        return false;',
        '    edge_ = e;',
        '    edge_fx_[0] = atlas_effect;',
        '    edge_fx_[1] = block_effect;',
        '    mask_fx_[0] = mask_atlas;',
        '    mask_fx_[1] = mask_block;',
        '    if (g_) {',
        '        const bool want_mask = edge_.has_mask() && mask_fx_[0] && (!p_.pan_blocks || mask_fx_[1]);',
        '        /* always_packed has the packed quad alone, no atlas (upstream #304) */',
        '        if (want_mask != masked_quads_ && (atlas_quad_ || block_quad_)) {',
        '            if (atlas_quad_)',
        '                g_->drop_quad(atlas_quad_);',
        '            if (block_quad_)',
        '                g_->drop_quad(block_quad_);',
        '            atlas_quad_ = block_quad_ = 0;',
        '            if (atlas_buf_)',
        '                make_atlas_quads(g_);',
        '            if (p_.pan_blocks && block_buf_[0]) {',
        '                make_block_quads(g_);',
        '                if (block_quad_)',
        '                    bank_quads(block_buf_[block_bank_]);',
        '            }',
        '            show_quads(blocks_shown_);',
        '            set_opacity();',
        '        } else if (masked_quads_) {',
        '            set_mask();',
        '        }',
        '        drop_edge_quads();',
        '        make_edge_quads();',
        '    }',
        '    return true;',
        '}'
      ].join('\n'),
      'src/video_layer.cpp quads/set_edge'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      '    blocks_shown_ = parked_ = false;',
      '    blocks_shown_ = parked_ = masked_quads_ = false;',
      'src/video_layer.cpp detach'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */\n        drop_edge_quads();\n        make_edge_quads();\n    }\n    set_opacity();',
      '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */\n        drop_edge_quads();\n        make_edge_quads();\n    }\n    set_mask();\n    set_opacity();',
      'src/video_layer.cpp place'
    );
    fs.writeFileSync(vlCppPath, vlCpp, 'utf8');
  }

  // 3. src/compositor.h: lazy mask_fx_[2] & mask_effects() declaration
  const compHPath = path.join(crDir, 'src', 'compositor.h');
  let compH = fs.readFileSync(compHPath, 'utf8');
  if (compH.indexOf('mask_effects()') === -1) {
    compH = replaceExactOrThrow(
      compH,
      '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool edge_tried_ = false;\n    bool edge_effects();',
      '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool edge_tried_ = false;\n    bool edge_effects();\n    int mask_fx_[3] = {};   /* LiveCockpit mask: atlas, direct blocks, indexed blocks */\n    bool mask_tried_ = false;\n    bool mask_effects();',
      'src/compositor.h mask_effects'
    );
    fs.writeFileSync(compHPath, compH, 'utf8');
  }

  // 4. src/compositor.cpp: lazy mask_effects() compile/drop & propagate mask_mode/mask_feather
  const compPath = path.join(crDir, 'src', 'compositor.cpp');
  let comp = fs.readFileSync(compPath, 'utf8');
  if (comp.indexOf('Compositor::mask_effects()') === -1) {
    comp = replaceExactOrThrow(
      comp,
      '    for (int fx : edge_fx_)\n        if (fx) gpu_->drop_effect(fx);',
      '    for (int fx : edge_fx_)\n        if (fx) gpu_->drop_effect(fx);\n    for (int fx : mask_fx_)\n        if (fx) gpu_->drop_effect(fx);',
      'src/compositor.cpp dtor'
    );
    comp = replaceExactOrThrow(
      comp,
      '    return edge_fx_[0] != 0;\n}',
      [
        '    return edge_fx_[0] != 0;',
        '}',
        '',
        'bool Compositor::mask_effects()',
        '{',
        '    if (!mask_tried_) {',
        '        mask_tried_ = true;',
        '        std::string why;',
        '        if (!(mask_fx_[0] = gpu_->effect(kQuadVertexShader, kMaskAtlasFragmentShader, &why)))',
        '            log_warn("compositor: no mask for hosts: %s", why.c_str());',
        '        else if (!(mask_fx_[1] = gpu_->effect(kQuadVertexShader, kMaskBlockFragmentShader, &why)))',
        '            log_warn("compositor: no mask for hosts\' packed videos: %s", why.c_str());',
        '        else if (!(mask_fx_[2] = gpu_->effect(kQuadVertexShader, mask_block_shader(true).c_str(), &why)))',
        '            log_warn("compositor: no mask for hosts\' map dictionary: %s", why.c_str());',
        '    }',
        '    return mask_fx_[0] != 0 && mask_fx_[1] != 0;',
        '}'
      ].join('\n'),
      'src/compositor.cpp mask_effects'
    );
    comp = replaceExactOrThrow(
      comp,
      [
        '                if (ed.on() && !edge_effects())',
        '                    ed = VideoEdge();',
        '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
        '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1])) {'
      ].join('\n'),
      [
        '                if (ed.on() && !edge_effects())',
        '                    ed.top = ed.bottom = ed.fade = ed.dim = ed.blur = 0;',
        '                if (ed.has_mask() && !mask_effects())',
        '                    ed.mask_mode = 0;',
        '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
        '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1], mask_fx_[0],',
        '                                    mask_fx_[video->dictionary() ? 2 : 1])) {'
      ].join('\n'),
      'src/compositor.cpp arrange'
    );
    comp = replaceExactOrThrow(
      comp,
      'if (!h.shown || !h.edge.on() || x0 < h.rect.x',
      'if (!h.shown || !h.edge.any() || x0 < h.rect.x',
      'src/compositor.cpp scene host'
    );
    comp = replaceExactOrThrow(
      comp,
      'return lh && lh->host.edge.on() ? clamped(lh->host.edge) : VideoEdge();',
      'return lh && lh->host.edge.any() ? clamped(lh->host.edge) : VideoEdge();',
      'src/compositor.cpp layer host'
    );
    fs.writeFileSync(compPath, comp, 'utf8');
  }

  // 5. src/server.cpp: advertise host_mask=1 & parse mask_mode / mask_feather in op_host()
  const srvPath = path.join(crDir, 'src', 'server.cpp');
  let srv = fs.readFileSync(srvPath, 'utf8');
  if (srv.indexOf('"host_mask"') === -1) {
    srv = replaceExactOrThrow(
      srv,
      '{"host_edge", "1"},',
      '{"host_edge", "1"},\n                                 {"host_front", "1"},\n                                 {"host_mask", "1"},\n                                 {"host_cuts", "6"},',
      'src/server.cpp hello'
    );
    srv = replaceExactOrThrow(
      srv,
      [
        '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur"};',
        '    static const double edge_max[] = {720, 720, 360, 4096, 32};',
        '    double ev[5] = {0, 0, 0, 0, 0};',
        '    for (size_t i = 0; i < 5; i++)'
      ].join('\n'),
      [
        '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur", "mask_mode", "mask_feather", "mask_cut_soft"};',
        '    static const double edge_max[] = {720, 720, 360, 4096, 32, 3, 360, 64};',
        '    double ev[8] = {0, 0, 0, 0, 0, 0, 52, 12};',
        '    for (size_t i = 0; i < 8; i++)'
      ].join('\n'),
      'src/server.cpp edge_keys'
    );
    srv = replaceExactOrThrow(
      srv,
      '    h.edge.dim = (uint32_t)ev[3];\n    h.edge.blur = (uint32_t)ev[4];',
      '    h.edge.dim = (uint32_t)ev[3];\n    h.edge.blur = (uint32_t)ev[4];\n    h.edge.mask_mode = (uint32_t)ev[5];\n    h.edge.mask_feather = (uint32_t)ev[6];\n    h.edge.cut_soft = (uint32_t)ev[7];\n' +
      '    /* mask_cuts: up to 6 rects "x y w h ..." in target pixels cut out of a masked host */\n' +
      '    {\n' +
      '        std::vector<float> cuts;\n' +
      '        const std::string mc = str(j, "mask_cuts");\n' +
      '        if (!mc.empty() && (!numbers(mc, 24, &cuts) || cuts.size() % 4)) {\n' +
      '            refuse("mask_cuts must be up to 6 rects of x y w h");\n' +
      '            return;\n' +
      '        }\n' +
      '        for (size_t i = 0; i < cuts.size(); i++) {\n' +
      '            if (!(cuts[i] >= 0 && cuts[i] <= 4096)) {\n' +
      '                refuse("mask_cuts values must be from 0 to 4096");\n' +
      '                return;\n' +
      '            }\n' +
      '            h.edge.cut[i] = (uint32_t)cuts[i];\n' +
      '        }\n' +
      '    }',
      'src/server.cpp host edge assign'
    );
    fs.writeFileSync(srvPath, srv, 'utf8');
  }
}

// The CarPlay centre screen in the map's place (cockpit-center, tools/cockpit-fullview): a second producer's video hosted
// with the map's own. Upstream leaves two hosted videos in the order they were made; here one with z above 0 is always in
// front, and once its picture is on the display the others are suspended (nothing uploaded for them, their last picture
// kept), so the phone's own map is back with the next flush when the one in front goes.
function patchHostFrontVideo(crDir) {
  const hPath = path.join(crDir, 'src', 'stack.h');
  let h = fs.readFileSync(hPath, 'utf8');
  if (h.indexOf('bool behind') !== -1) return;
  h = replaceExactOrThrow(
    h,
    '    bool shown = true;   /* its pixels are on the display (Layer::on_display) */',
    [
      '    bool shown = true;   /* its pixels are on the display (Layer::on_display) */',
      '    bool behind = false;   /* LiveCockpit: a hosted video under another shown in its place: suspended */'
    ].join('\n'),
    'src/stack.h behind'
  );
  fs.writeFileSync(hPath, h, 'utf8');

  const sPath = path.join(crDir, 'src', 'stack.cpp');
  fs.writeFileSync(sPath, replaceExactOrThrow(
    fs.readFileSync(sPath, 'utf8'),
    '            (i < floor ? r.suspended : r.drawn).push_back(it.id);',
    '            (i < floor || it.behind ? r.suspended : r.drawn).push_back(it.id);',
    'src/stack.cpp behind'
  ), 'utf8');

  const cPath = path.join(crDir, 'src', 'compositor.cpp');
  let c = fs.readFileSync(cPath, 'utf8');
  c = replaceExactOrThrow(
    c,
    '    const StackItem key = *anchor;\n    bool moved = false;\n',
    [
      '    const StackItem key = *anchor;',
      '    bool moved = false;',
      '    /* LiveCockpit: of several videos hosted here one with z above 0 is in front (the lowest id of them) */',
      '    uint32_t front = 0;',
      '    bool front_shown = false;',
      '    for (const StackItem &it : items) {',
      '        const Entry &e = layers_.at(it.id);',
      '        if (e.owner == lh.owner || e.layer->layer_kind() != LayerKind::Video || e.layer->params.z <= 0 ||',
      '            e.layer->params.hosted != slots_->targets()[target].name || (front && front < it.id))',
      '            continue;',
      '        front = it.id;',
      '        front_shown = it.visible && it.ready && it.shown;',
      '    }',
      ''
    ].join('\n'),
    'src/compositor.cpp host_restack front'
  );
  c = replaceExactOrThrow(
    c,
    '        it.under = over ? (card ? -2 : -1) : (card ? 1 : 2);\n',
    [
      '        it.under = over ? (card ? -2 : -1) : (card ? 1 : 2);',
      '        if (it.id == front)',
      '            it.under = over ? -2 : 1;',
      '        it.behind = front_shown && it.id != front;',
      ''
    ].join('\n'),
    'src/compositor.cpp host_restack behind'
  );
  fs.writeFileSync(cPath, c, 'utf8');
}

// cluster-render's own tests know nothing of our mask: native/cockpit_mask_test.cpp goes into its compositor_test.cpp,
// so `make test` (CI and release.yml) fails when an upstream change to the video layer leaves the map unmasked.
function patchMaskTest(crDir) {
  const p = path.join(crDir, 'test', 'compositor_test.cpp');
  if (!fs.existsSync(p)) return;
  let t = fs.readFileSync(p, 'utf8');
  if (t.indexOf('cockpit_mask(') !== -1) return;
  const main = 'int main()\n{\n    image_first_upload();\n';
  const calls = [[true, false], [true, true], [false, false], [false, true]]
    .map((c) => '    cockpit_mask(' + c[0] + ', ' + c[1] + ');\n').join('') + '    cockpit_front();\n';
  t = replaceExactOrThrow(
    t,
    main,
    fs.readFileSync(path.join(__dirname, 'cockpit_mask_test.cpp'), 'utf8').replace(/\r\n/g, '\n') + main + calls,
    'test/compositor_test.cpp main'
  );
  fs.writeFileSync(p, t, 'utf8');
}

// Upstream 0.21 takes the phone map off cluster and HUD for as long as BMW's own route guides, with no setting for it.
// LiveCockpit has one ("BMW navigation first", bmwNavPriority, off by default) and switches the map itself.
function patchBmwRoute(wocDir) {
  const p = path.join(wocDir, 'src', 'main.cpp');
  const main = fs.readFileSync(p, 'utf8');
  if (main.indexOf('COCKPIT_BMW_ROUTE') !== -1) return;
  fs.writeFileSync(p, replaceExactOrThrow(
    main,
    '        feed.set_bmw_route(guided && guidance.bmw_route());\n',
    '        /* COCKPIT_BMW_ROUTE: no feed.set_bmw_route(); LiveCockpit\'s "BMW navigation first" decides (ctl "cluster") */\n',
    'waze-on-cluster/src/main.cpp set_bmw_route'
  ), 'utf8');
}

function patchCarplayPhysicalSize(wocDir) {
  const cpPath = path.join(wocDir, 'patch', 'carplay_patch.js');
  if (!fs.existsSync(cpPath)) return;
  let cp = fs.readFileSync(cpPath, 'utf8');
  if (cp.indexOf('COCKPIT_PROPORTIONAL_MM') === -1) {
    cp = replaceExactOrThrow(
      cp,
      '    var g = { w: w, h: h, mmw: RES_DEFAULT.mmw, mmh: RES_DEFAULT.mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };',
      [
        '    /* COCKPIT_PROPORTIONAL_MM: keep ~200 PPI at 1632x720 (207x92mm) so iOS stays on @2x instead of @3x */',
        '    var mmw = (w === 1632 && h === 720) ? 207 : RES_DEFAULT.mmw;',
        '    var mmh = (w === 1632 && h === 720) ? 92 : RES_DEFAULT.mmh;',
        '    var g = { w: w, h: h, mmw: mmw, mmh: mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };'
      ].join('\n'),
      'patch/carplay_patch.js resFor'
    );
    cp = replaceExactOrThrow(
      cp,
      '    var ours = g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh;',
      [
        '    var ours = (g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh) ||',
        '        (g.w === 1632 && g.h === 720 && g.mmw === 207 && g.mmh === 92);'
      ].join('\n'),
      'patch/carplay_patch.js resState'
    );
    fs.writeFileSync(cpPath, cp, 'utf8');
  }
}

function patchNativeMapZoom(wocDir) {
  const mfhPath = path.join(wocDir, 'src', 'map_feed.h');
  if (fs.existsSync(mfhPath)) {
    let mfh = fs.readFileSync(mfhPath, 'utf8');
    if (mfh.indexOf('COCKPIT_NATIVE_MAP_ZOOM') === -1) {
      mfh = replaceExactOrThrow(
        mfh,
        '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */\n',
        [
          '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */',
          '    /* COCKPIT_NATIVE_MAP_ZOOM */',
          '    uint32_t native_zoom_pct_ = 140;',
          '    int64_t last_zoom_check_ms_ = 0;',
          ''
        ].join('\n'),
        'waze-on-cluster/src/map_feed.h'
      );
      fs.writeFileSync(mfhPath, mfh, 'utf8');
    }
  }
  const mfPath = path.join(wocDir, 'src', 'map_feed.cpp');
  if (!fs.existsSync(mfPath)) return;
  let mf = fs.readFileSync(mfPath, 'utf8');
  if (mf.indexOf('COCKPIT_NATIVE_MAP_ZOOM') === -1) {
    mf = replaceExactOrThrow(
      mf,
      'const char *const kNotTaken = "the cluster renderer does not take it";\n\n}  // namespace',
      [
        'const char *const kNotTaken = "the cluster renderer does not take it";',
        '',
        'uint32_t read_cockpit_native_zoom_pct()',
        '{',
        '    static const char *const kPaths[] = {"/dev/shm/cockpit-native-zoom", "/tmp/cockpit-native-zoom"};',
        '    for (size_t i = 0; i < 2; i++) {',
        '        FILE *fp = std::fopen(kPaths[i], "r");',
        '        if (!fp)',
        '            continue;',
        '        unsigned val = 0;',
        '        const int ok = std::fscanf(fp, "%u", &val);',
        '        std::fclose(fp);',
        '        if (ok == 1 && val >= 100 && val <= 150)',
        '            return (uint32_t)val;',
        '    }',
        '    return 140;',
        '}',
        '',
        '}  // namespace'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp helper'
    );
    mf = replaceExactOrThrow(
      mf,
      [
        '        shape_.radius = cfg_.hud_round_corners ? (dh / 12 > 6 ? dh / 12 : 6) : 0;',
        '        shape_.black = cfg_.hud_black_background;',
        '    }'
      ].join('\n'),
      [
        '        shape_.radius = cfg_.hud_round_corners ? (dh / 12 > 6 ? dh / 12 : 6) : 0;',
        '        shape_.black = cfg_.hud_black_background;',
        '    /* COCKPIT_NATIVE_MAP_ZOOM: only the stream of the configured size, never a layout\'s frames */',
        '    } else if (cfg_.target == "map" && !layout() && !cfg_.rect.set() && cfg_.video.w > sw && cfg_.video.h > sh && sw >= 64 && sh >= 32) {',
        '        native_zoom_pct_ = read_cockpit_native_zoom_pct();',
        '        const uint32_t raw_cw = (uint32_t)(((uint64_t)cfg_.video.w * 100u + native_zoom_pct_ / 2u) / native_zoom_pct_);',
        '        const uint32_t cw = std::min(cfg_.video.w, std::max(sw, raw_cw & ~3u));',
        '        const uint32_t ch = std::min(cfg_.video.h, std::max(sh, (uint32_t)(((uint64_t)cw * sh + sw / 2u) / sw) & ~1u));',
        '        const uint32_t cx = ((cfg_.video.w - cw) / 2u) & ~1u;',
        '        const uint32_t cy = ((cfg_.video.h - ch) / 2u) & ~1u;',
        '        q.x += (q.w - sw) / 2;',
        '        q.y += (q.h - sh) / 2;',
        '        q.w = sw;',
        '        q.h = sh;',
        '        vo.w = sw;',
        '        vo.h = sh;',
        '        scaling_ = true;',
        '        shape_ = ScaleShape();',
        '        shape_.w = cfg_.video.w;',
        '        shape_.h = cfg_.video.h;',
        '        shape_.dw = sw;',
        '        shape_.dh = sh;',
        '        shape_.crop_x = cx;',
        '        shape_.crop_y = cy;',
        '        shape_.crop_w = cw;',
        '        shape_.crop_h = ch;',
        '        shape_.level_bits = cfg_.video.level_bits;',
        '        if (cfg_.vpp_scale)',
        '            part_ = OutputPart{cx, cy, cw, ch, sw, sh};',
        '    }'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp'
    );
    mf = replaceExactOrThrow(
      mf,
      '    send_pending(now_ms);\n    if (connected_ && !client_.connected()) {',
      [
        '    if (cfg_.target == "map" && !hosted() && layer_ && client_.connected() && now_ms - last_zoom_check_ms_ >= 500) {',
        '        last_zoom_check_ms_ = now_ms;',
        '        const uint32_t zpct = read_cockpit_native_zoom_pct();',
        '        if (zpct != native_zoom_pct_) {',
        '            log_info("render: native map zoom %u%% -> %u%%", native_zoom_pct_, zpct);',
        '            remake_layer();',
        '        }',
        '    }',
        '    send_pending(now_ms);',
        '    if (connected_ && !client_.connected()) {'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp poll'
    );
    fs.writeFileSync(mfPath, mf, 'utf8');
  }
}

// (patchRtpEagerAccessUnit dropped with the move to upstream 0.21: waze-on-cluster ends a picture itself 8 ms
// after its last packet, video_producer kAuIdleFlushMs, which fixes the same one-frame wait.)

function patchIdriveApps(rootDir) {
  const crDir = path.join(rootDir, 'native', 'cluster-render');
  const wocDir = path.join(rootDir, 'native', 'waze-on-cluster');
  const wocAppDir = path.join(rootDir, 'apps', 'robertn_waze_cluster');

  // 1. Unlock native 1632x720 map texture ceiling while keeping 1088x480 map_quad default
  patchMapGeometry(crDir);
  // 1b. Embed alpha-cutout dial/bezel mask + discard directly in video shaders so KOMBI4 dials stay 100% intact
  patchHostVideoMask(crDir);
  // 1c. A second hosted video (cockpit-center: the CarPlay centre screen) in front of the phone's cluster map
  patchHostFrontVideo(crDir);
  patchMaskTest(crDir);

  // 2. Bump cluster-render SemVer cleanly (> 2.0.29 forks) & ensure uninstallable in MGU Store
  const crCompPath = path.join(crDir, 'component.json');
  const crComp = JSON.parse(fs.readFileSync(crCompPath, 'utf8'));
  crComp.version = UPSTREAM_PINS.clusterRenderVersion;
  crComp.uninstallable = true;
  fs.writeFileSync(crCompPath, JSON.stringify(crComp, null, 2) + '\n', 'utf8');

  // 3. Configure waze-on-cluster defaults for crisp 1632x720 hosted FullView & engine-off standby keep-alive (keep opt-in keys = 0 for opt_in_test)
  const wocConfPath = path.join(wocDir, 'waze-on-cluster.conf');
  let wocConf = fs.readFileSync(wocConfPath, 'utf8');
  wocConf = setIniLine(wocConf, 'tex_size', '1632x720');
  wocConf = setIniLine(wocConf, 'idle_ms', '600000');
  wocConf = setIniLine(wocConf, 'stall_ms', '60000');
  fs.writeFileSync(wocConfPath, wocConf, 'utf8');

  // 3b. Scale/crop unhosted 1632x720 frame with live 1.0x..1.5x centered zoom in native 1088x480 mode
  patchNativeMapZoom(wocDir);
  patchBmwRoute(wocDir);
  // 3c. Scale CarPlay physical mm proportionally with --res so 1632x720 stays at ~200 PPI (@2x, never @3x)
  patchCarplayPhysicalSize(wocDir);

  // 4. Patch patchd.js so --panel high defaults to 1632x720 when waze-on-cluster.conf sets tex_size = 1632x720
  // (Leaving mock unit tests without that conf expecting 1088x480 passing 100%)
  const patchdPath = path.join(wocDir, 'patch', 'patchd.js');
  let patchd = fs.readFileSync(patchdPath, 'utf8');
  if (patchd.indexOf('COCKPIT_FULLVIEW_RES') === -1) {
    patchd = replaceExactOrThrow(
      patchd,
      'function planArgs(panel, mode) {',
      [
        "/* COCKPIT_SAFE_AREA: where Apple and Google Maps put their turn card and ETA pill in FullView. LiveCockpit's",
        " * menu picks it ({\"cmd\":\"cockpit-safe\"}); patchd keeps it in LIVECOCKPIT_SAFE_FILE and plans with it. */",
        "var LIVECOCKPIT_SAFE_FILE = '/var/opt/waze-on-cluster/livecockpit-safe';",
        "var LIVECOCKPIT_SAFE_DEFAULT = '800x430+416+138';",
        'function cockpitSafeOk(v) {',
        "    var m = /^(\\d{3,4})x(\\d{3})\\+(\\d{1,4})\\+(\\d{1,3})$/.exec(String(v || ''));",
        '    if (!m) return false;',
        '    var w = +m[1], h = +m[2], x = +m[3], y = +m[4];',
        '    return w >= 320 && h >= 240 && x + w <= 1632 && y + h <= 720;',
        '}',
        'function cockpitSafeArea() {',
        '    try {',
        "        var v = fs.readFileSync(LIVECOCKPIT_SAFE_FILE, 'utf8').trim();",
        '        if (cockpitSafeOk(v)) return v;',
        '    } catch (e) {}',
        '    return LIVECOCKPIT_SAFE_DEFAULT;',
        '}',
        'function cockpitSafeCmd(msg, sock) {',
        "    var v = String(msg.value || '');",
        "    if (!cockpitSafeOk(v)) { reply(sock, { ev: 'cockpit-safe-reply', ok: false, reason: 'safe area must be WxH+X+Y inside 1632x720' }); return null; }",
        "    if (busy || quitting || rebooting) { reply(sock, { ev: 'cockpit-safe-reply', ok: false, reason: 'busy' }); return null; }",
        "    if (v !== cockpitSafeArea()) {",
        '        try {',
        "            fs.writeFileSync(LIVECOCKPIT_SAFE_FILE + '.tmp', v + '\\n', { mode: 420 });",
        "            fs.renameSync(LIVECOCKPIT_SAFE_FILE + '.tmp', LIVECOCKPIT_SAFE_FILE);",
        "        } catch (e) { reply(sock, { ev: 'cockpit-safe-reply', ok: false, reason: e.message }); return null; }",
        "        log('LiveCockpit safe area ' + v);",
        '    }',
        "    var rec = inmem.readRecord('carplay'), a = rec && rec.enabled === true && Array.isArray(rec.args) ? rec.args : null;",
        "    var on = !!(a && a[a.indexOf('--panel') + 1] === 'high' && cockpitFullviewResArgs().length);",
        "    var cur = a ? a[a.indexOf('--safe') + 1] : null;",
        "    var again = on && cur !== v;",
        "    reply(sock, { ev: 'cockpit-safe-reply', ok: true, value: v, reapply: again });",
        '    if (!again) return null;',
        "    return { cmd: 'apply', panel: 'high', mode: a.indexOf('--sink') !== -1 ? 'udp' : a.indexOf('--capture') !== -1 ? 'fifo' : 'avb' };",
        '}',
        'function cockpitFullviewResArgs() {',
        '    try {',
        "        var cf = fs.existsSync('/var/opt/waze-on-cluster/current/waze-on-cluster.conf')",
        "            ? '/var/opt/waze-on-cluster/current/waze-on-cluster.conf'",
        "            : '/var/opt/waze-on-cluster/waze-on-cluster.conf';",
        "        if (fs.existsSync(cf) && /^\\s*tex_size\\s*=\\s*1632x720\\b/m.test(fs.readFileSync(cf, 'utf8'))) {",
        "            return ['--res', '1632x720', '--safe', cockpitSafeArea()];",
        '        }',
        '    } catch (e) {}',
        '    return [];',
        '}',
        'function cockpitMigrateKeepArgs(rawArgs) {',
        '    var out = rawArgs.map(function (a) { return (a === \'690x490+380+110\' || a === \'840x570+396+40\' || a === \'400x460+616+140\' || a === \'560x488+536+118\' || a === \'560x582+536+118\') ? \'800x430+416+138\' : a; });',
        '    var fv = cockpitFullviewResArgs();',
        '    if (!fv.length) return out;',
        '    var pi = out.indexOf(\'--panel\');',
        '    if (pi !== -1 && out[pi + 1] !== \'high\') return out;',
        '    var ri = out.indexOf(\'--res\');',
        '    if (ri === -1) { out.push(\'--res\', \'1632x720\'); }',
        '    else if (out[ri + 1] === \'1088x480\') { out[ri + 1] = \'1632x720\'; }',
        '    var si = out.indexOf(\'--safe\');',
        '    if (si === -1) { out.push(\'--safe\', cockpitSafeArea()); } else { out[si + 1] = cockpitSafeArea(); }',
        '    return out;',
        '}',
        '/* COCKPIT_FULLVIEW_RES */',
        '/* COCKPIT_FULLVIEW_HEAL: cluster-render or waze-on-cluster installed again after LiveCockpit FullView (e.g. a',
        ' * car moving over from another source) drop the shared BMW fonts and the FullView features; put them back. */',
        '(function cockpitFullviewHeal() {',
        '    try {',
        "        var fvJs = '/var/opt/cockpit-fullview/current/cockpit_fullview.js';",
        '        if (!fs.existsSync(fvJs)) return;',
        "        var needFonts = fs.existsSync('/var/opt/cluster-render') && !fs.existsSync('/var/opt/cluster-render/fonts/BMWTARG.ttf');",
        "        var needFeat = !fs.existsSync('/var/opt/waze-on-cluster/features.conf');",
        '        if (!needFonts && !needFeat) return;',
        "        require('child_process').execFile(process.execPath, [fvJs, 'activate'], { timeout: 120000 }, function () {});",
        '    } catch (e) {}',
        '})();',
        'function planArgs(panel, mode) {'
      ].join('\n'),
      'patch/patchd.js'
    );
    patchd = replaceExactOrThrow(
      patchd,
      "    var args = ['--panel', panel];",
      "    var args = ['--panel', panel].concat(panel === 'high' ? cockpitFullviewResArgs() : []);",
      'patch/patchd.js args'
    );
    patchd = replaceExactOrThrow(
      patchd,
      "    if (msg.cmd === 'reboot') { rebootCmd(sock); return; }",
      [
        "    if (msg.cmd === 'reboot') { rebootCmd(sock); return; }",
        "    if (msg.cmd === 'cockpit-safe') { msg = cockpitSafeCmd(msg, sock); if (!msg) return; }",
        "    if (msg.cmd === 'cockpit-logs') { cockpitLogsCmd(sock); return; }"
      ].join('\n'),
      'patch/patchd.js cockpit-safe'
    );
    // LiveCockpit's "Send logs": the code lives in native/patchd_cockpit_logs.js (inserted as it is)
    patchd = replaceExactOrThrow(
      patchd,
      'function planArgs(panel, mode) {',
      fs.readFileSync(path.join(__dirname, 'patchd_cockpit_logs.js'), 'utf8').replace(/\r\n/g, '\n') + 'function planArgs(panel, mode) {',
      'patch/patchd.js cockpit-logs'
    );
    if (patchd.indexOf('var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;') !== -1) {
      patchd = replaceExactOrThrow(
        patchd,
        'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;',
        'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? cockpitMigrateKeepArgs(rec.args) : null;',
        'patch/patchd.js keep migration'
      );
    }
    fs.writeFileSync(patchdPath, patchd, 'utf8');
  }

  // 4b. ShowUI URL. Upstream (0.18+) asks the phone for the map alone (maps:/car/instrumentcluster/map).
  // LiveCockpit's FullView (tex_size = 1632x720) keeps Apple Maps' own cluster UI (turn card + ETA pill,
  // ?showETA=yes), unless the opt-out flag /var/opt/waze-on-cluster/livecockpit-map-only exists.
  // Without FullView upstream's map alone stays.
  // patchd plans the in-memory patch from the stock binary on every install, so switching is safe.
  const locatePath = path.join(wocDir, 'patch', 'carplay_locate.js');
  if (fs.existsSync(locatePath)) {
    let loc = fs.readFileSync(locatePath, 'utf8');
    if (loc.indexOf('COCKPIT_MAP_ONLY_SHOWUI') === -1) {
      loc = replaceExactOrThrow(
        loc,
        "var SHOWUI_URL = MAP_URL;",
        [
          'var COCKPIT_FULLVIEW_ETA_SHOWUI = (function () {',
          '    try {',
          "        var _fs = require('fs');",
          "        var cf = _fs.existsSync('/var/opt/waze-on-cluster/current/waze-on-cluster.conf')",
          "            ? '/var/opt/waze-on-cluster/current/waze-on-cluster.conf'",
          "            : '/var/opt/waze-on-cluster/waze-on-cluster.conf';",
          "        if (_fs.existsSync('/var/opt/waze-on-cluster/livecockpit-map-only')) return false;",
          "        return _fs.existsSync(cf) && /^\\s*tex_size\\s*=\\s*1632x720\\b/m.test(_fs.readFileSync(cf, 'utf8'));",
          '    } catch (e) { return false; }',
          '})();',
          '/* COCKPIT_MAP_ONLY_SHOWUI: FullView keeps the phone\'s turn card and ETA pill */',
          "var SHOWUI_URL = COCKPIT_FULLVIEW_ETA_SHOWUI ? (ALT_URL + '?showETA=yes') : MAP_URL;"
        ].join('\n'),
        'patch/carplay_locate.js'
      );
      fs.writeFileSync(locatePath, loc, 'utf8');
    }
  }

  // 4c. Android Auto safe area for FullView. Upstream asks the phone for 592x432 at (336,84) in the 1280x720
  // stream (its top 1280x564 is the map). FullView shows that map 1.275x on the panel and only its rows ~58-483,
  // so the ETA pill at the area's bottom edge (y 516) sat below the visible part. Same top (turn card stays),
  // 48 px shorter: the pill ends at y 468 (80 px / y 436 in 0.1.51 sat too high; the test car's driver asked for
  // it a bit lower). Visible rows end near 483. Measured on the test car with Waze (Android Auto, 160 dpi).
  // Takes effect with the next plan of the Android Auto patch (install/update, Zoom, turn card) + head-unit start.
  const aaConfPath = path.join(wocDir, 'patch', 'aapd_conf.js');
  if (fs.existsSync(aaConfPath)) {
    let aac = fs.readFileSync(aaConfPath, 'utf8');
    if (aac.indexOf('COCKPIT_AA_SAFE') === -1) {
      aac = replaceExactOrThrow(
        aac,
        "safe: { x: 336, y: 84, w: 592, h: 432 } },",
        "safe: { x: 336, y: 84, w: 592, h: 384 } }, /* COCKPIT_AA_SAFE: FullView, ETA pill in sight */",
        'patch/aapd_conf.js'
      );
      fs.writeFileSync(aaConfPath, aac, 'utf8');
    }
  }

  // 5. Bump waze-on-cluster SemVer (> 2.0.29 forks), ensure uninstallable & align app release/UI
  const wocCompPath = path.join(wocDir, 'component.json');
  const wocComp = JSON.parse(fs.readFileSync(wocCompPath, 'utf8'));
  wocComp.version = UPSTREAM_PINS.wazeOnClusterVersion;
  wocComp.uninstallable = true;
  wocComp.requires = Object.assign({}, wocComp.requires || {}, {
    'cluster-render': UPSTREAM_PINS.clusterRenderVersion
  });
  fs.writeFileSync(wocCompPath, JSON.stringify(wocComp, null, 2) + '\n', 'utf8');

  const wocRelPath = path.join(wocAppDir, 'release.json');
  if (fs.existsSync(wocRelPath)) {
    const wocRel = JSON.parse(fs.readFileSync(wocRelPath, 'utf8'));
    wocRel.requires = Object.assign({}, wocRel.requires || {}, {
      'waze-on-cluster': UPSTREAM_PINS.wazeOnClusterVersion
    });
    fs.writeFileSync(wocRelPath, JSON.stringify(wocRel, null, 2) + '\n', 'utf8');
  }

  // 6. Patch Maps on cluster UI (_outdated) so 1632x720 with LiveCockpit's safe area and Apple's ETA (ShowUI
  // ?showETA=yes, step 4b) shows "Patched" instead of "Update needed"
  const wocCtrlPath = path.join(wocAppDir, 'src', 'waze_cluster_control.js');
  if (fs.existsSync(wocCtrlPath)) {
    let wocCtrl = fs.readFileSync(wocCtrlPath, 'utf8');
    if (wocCtrl.indexOf("'1632x720'") === -1) {
      wocCtrl = replaceExactOrThrow(
        wocCtrl,
        "(ps.res && ps.res !== SIZE) || ps.safe || ps.mapurl === 'outdated'",
        "(ps.res && ps.res !== SIZE && ps.res !== '1632x720') || (ps.safe && ps.res !== '1632x720') ||\n            (ps.mapurl === 'outdated' && ps.res !== '1632x720')",
        'apps/robertn_waze_cluster/src/waze_cluster_control.js'
      );
      // The service draws its turn card on neither a scaled nor a hosted 1632x720 map (Apple's own card shows there):
      // grey out the card's position, size and example instead of offering switches that do nothing
      wocCtrl = replaceExactOrThrow(
        wocCtrl,
        "return !this.native() && this.turnCard() !== null && this.clusterOn() !== false;",
        "return !this.native() && this.turnCard() !== null && this.clusterOn() !== false &&\n            !(this.patchStatus && this.patchStatus.res === '1632x720');",
        'apps/robertn_waze_cluster/src/waze_cluster_control.js canSetTurnCard'
      );
      fs.writeFileSync(wocCtrlPath, wocCtrl, 'utf8');
    }
  }
  const wocAppMetaPaths = [
    path.join(wocAppDir, 'package', 'package.json'),
    path.join(wocAppDir, 'mgu-app.json')
  ];
  for (const mp of wocAppMetaPaths) {
    if (fs.existsSync(mp)) {
      const mj = JSON.parse(fs.readFileSync(mp, 'utf8'));
      mj.version = UPSTREAM_PINS.robertnWazeAppVersion;
      fs.writeFileSync(mp, JSON.stringify(mj, null, 2) + '\n', 'utf8');
    }
  }

  return {
    clusterRenderVersion: crComp.version,
    wazeOnClusterVersion: wocComp.version,
    robertnWazeAppVersion: UPSTREAM_PINS.robertnWazeAppVersion
  };
}

function patchMguStore(rootDir) {
  const mrCompPath = path.join(rootDir, 'native', 'mgu-render', 'component.json');
  const mrComp = JSON.parse(fs.readFileSync(mrCompPath, 'utf8'));
  if (!mrComp.mguHmi) mrComp.mguHmi = ['ID7', 'ID8'];
  mrComp.version = mrComp.version || UPSTREAM_PINS.mguRenderVersion;
  fs.writeFileSync(mrCompPath, JSON.stringify(mrComp, null, 2) + '\n', 'utf8');
  return { mguRenderVersion: mrComp.version };
}

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--idrive-apps' && argv[i + 1]) out.idriveApps = argv[++i];
    else if (argv[i] === '--mgu-store' && argv[i + 1]) out.mguStore = argv[++i];
  }
  return out;
}

if (require.main === module) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts.idriveApps && !opts.mguStore) {
    process.stderr.write('Usage: node native/fullview-patch.js --idrive-apps <dir> [--mgu-store <dir>]\n');
    process.exit(2);
  }
  const summary = {};
  if (opts.idriveApps) summary.idriveApps = patchIdriveApps(path.resolve(opts.idriveApps));
  if (opts.mguStore) summary.mguStore = patchMguStore(path.resolve(opts.mguStore));
  console.log('[fullview-patch]', JSON.stringify(summary));
}

module.exports = {
  UPSTREAM_PINS,
  MASK_VIDEO_SHADERS_CPP,
  patchMapGeometry,
  patchHostVideoMask,
  patchHostFrontVideo,
  patchNativeMapZoom,
  patchIdriveApps,
  patchMguStore
};
