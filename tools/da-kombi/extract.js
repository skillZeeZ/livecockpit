#!/usr/bin/env node
'use strict';
/*
 * extract.js - pull the driving-assistant pictures LiveCockpit draws over the FullView map out of
 * the KOMBI's own graphics flash, from programming data you already have (PSdZData):
 *
 *   node tools/da-kombi/extract.js <psdzdata>/swe/swfl/swfl_000084ee.bin.<version> [outDir]
 *
 * outDir defaults to apps/livecockpit/da_kombi (gitignored). It gets pictures.json
 * ({ name: base64 PNG }), fonts.json ({ name: base64 TTF }, the KOMBI's speed digits, converted
 * with otf2ttf.py / fontTools) and a contact sheet preview.png. Nothing BMW's is part of this repository;
 * the build packs the folder into da_kombi.pack only where it exists.
 *
 * The SWFL is a tar holding swfl_gc.bin: RAMSES 27 scenes. A texture record is
 *   ... hash16 (p-44) ... u32 w, u32 h, u32 format (5 = RGBA8) | 00 01 02 03 (p) | ...
 * and its name is the string record just before it ("<name>_bitmap__<scene>"). Each scene's
 * resource table holds hash16, u32 size, u32 compressed size, u32 offset (from the scene's
 * "[RamsesVersion" header), u32 blob size, u32 3; the pixels are LZ4 a few bytes into the blob,
 * rows bottom-up.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..', '..');

/* Texture names (without "Shape_bitmap__…") LiveCockpit uses; see apps/livecockpit/da_symbols.js. */
const WANTED = [
    'ADASMinState_ACC_Active', 'ADASMinState_ACC_Inactive', 'ADASMinState_ACC_Critical', 'ADASMinState_ACC_Override',
    'ADASMinState_LGAIcon_Active', 'ADASMinState_LGAIcon_Inactive', 'ADASMinState_LGAIcon_HOR', 'ADASMinState_LGAIcon_TOR',
    'ADASMinState_LGA_Arrow_Left_Active', 'ADASMinState_LGA_Arrow_Left_Inactive', 'ADASMinState_LGA_Arrow_Left_TOR',
    'ADASMinState_LGA_Arrow_Right_Active', 'ADASMinState_LGA_Arrow_Right_Inactive', 'ADASMinState_LGA_Arrow_Right_TOR',
    'ADASMinState_LGA_Line_Left', 'ADASMinState_LGA_Line_Right',
    'tex_ucclights', 'tex_uccBG',
];

/* Fonts LiveCockpit uses from the KOMBI (sfnt full name -> key in fonts.json): the speed digits. */
const WANTED_FONTS = { BMWTA_BDCN: 'BMW_TA_BDCN' };

/* Embedded OpenType (CFF) fonts: { fullName: Buffer }. */
function findFonts(gc) {
    const out = {};
    for (let i = -1; (i = gc.indexOf('OTTO', i + 1)) >= 0;) {
        const nt = gc.readUInt16BE(i + 4);
        if (nt < 6 || nt > 40) continue;
        let end = 0, name = '';
        for (let k = 0; k < nt; k++) {
            const r = i + 12 + k * 16, tag = gc.toString('latin1', r, r + 4), off = gc.readUInt32BE(r + 8), len = gc.readUInt32BE(r + 12);
            end = Math.max(end, off + len);
            if (tag !== 'name') continue;
            const b = i + off, cnt = gc.readUInt16BE(b + 2), so = gc.readUInt16BE(b + 4);
            for (let n = 0; n < cnt; n++) {
                const e = b + 6 + n * 12;
                if (gc.readUInt16BE(e) === 3 && gc.readUInt16BE(e + 6) === 4) {
                    const l = gc.readUInt16BE(e + 8), o = gc.readUInt16BE(e + 10);
                    name = Buffer.from(gc.subarray(b + so + o, b + so + o + l)).swap16().toString('utf16le');
                }
            }
        }
        if (name && !out[name] && end > 0 && i + end <= gc.length) out[name] = Buffer.from(gc.subarray(i, i + end));
    }
    return out;
}

/* CFF -> TrueType with otf2ttf.py (fontTools), as bmw_font.js reads glyf outlines only. */
function convertFont(otf) {
    const os = require('os'), { spawnSync } = require('child_process');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kombi-font-'));
    const src = path.join(tmp, 'in.otf'), dst = path.join(tmp, 'out.ttf');
    try {
        fs.writeFileSync(src, otf);
        for (const py of process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python']) {
            const r = spawnSync(py, [path.join(__dirname, 'otf2ttf.py'), src, dst], { encoding: 'utf8' });
            if (r.status === 0 && fs.existsSync(dst)) return fs.readFileSync(dst);
            if (r.stderr && /fontTools/.test(r.stderr)) throw new Error('fontTools fehlt: pip install --user fonttools');
        }
        throw new Error('otf2ttf.py failed');
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* temp */ }
    }
}

function untar(buf, want) {
    for (let o = 0; o + 512 <= buf.length;) {
        const name = buf.toString('latin1', o, o + 100).replace(/\0.*$/, '');
        if (!name) break;
        const size = parseInt(buf.toString('latin1', o + 124, o + 136).replace(/\0.*$/, '').trim() || '0', 8);
        if (name === want) return buf.subarray(o + 512, o + 512 + size);
        o += 512 + Math.ceil(size / 512) * 512;
    }
    return null;
}

function lz4(src, n) {
    const d = Buffer.alloc(n);
    let i = 0, o = 0;
    while (i < src.length) {
        const t = src[i++];
        let l = t >> 4;
        if (l === 15) { let x; do { x = src[i++]; l += x; } while (x === 255); }
        if (o + l > n || i + l > src.length) throw new Error('lz4');
        src.copy(d, o, i, i + l); i += l; o += l;
        if (i >= src.length || o >= n) break;
        const off = src[i] | (src[i + 1] << 8); i += 2;
        let m = t & 15;
        if (m === 15) { let x; do { x = src[i++]; m += x; } while (x === 255); }
        m += 4;
        if (!off || o - off < 0 || o + m > n) throw new Error('lz4');
        for (let k = 0; k < m; k++) d[o + k] = d[o - off + k];
        o += m;
    }
    if (o !== n) throw new Error('lz4 size');
    return d;
}

/* Minimal RGBA PNG writer (no dependencies). */
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(b) { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function extract(gc, wanted) {
    const heads = [];
    for (let i = 0, s = Buffer.from('[RamsesVersion'); (i = gc.indexOf(s, i)) >= 0; i++) heads.push(i);
    const mk = Buffer.from([0, 1, 2, 3]);
    const recs = [];
    for (let i = 0; (i = gc.indexOf(mk, i)) >= 0;) {
        const p = i; i += 4;
        if (p + 12 > gc.length) break;
        const L = gc.readUInt32LE(p + 8);
        if (L < 3 || L > 200) continue;
        const name = gc.toString('latin1', p + 12, p + 12 + L);
        if (/^[\x20-\x7e]+$/.test(name)) recs.push({ p, name, end: p + 12 + L });
    }
    const out = {};
    for (let r = 0; r < recs.length - 1; r++) {
        const R = recs[r], N = recs[r + 1];
        const key = R.name.replace(/(Shape)?_bitmap__.*$/, '');
        if (wanted.indexOf(key) < 0 || out[key] || N.p - R.end > 200) continue;
        const p = N.p, w = gc.readUInt32LE(p - 12), h = gc.readUInt32LE(p - 8);
        if (!w || !h || w > 4096 || h > 4096) continue;
        const hash = gc.subarray(p - 44, p - 28), us = w * h * 4;
        let pix = null;
        for (let j = 0; !pix && (j = gc.indexOf(hash, j)) >= 0; j++) {
            if (j + 36 > gc.length || gc.readUInt32LE(j + 16) !== us || gc.readUInt32LE(j + 32) !== 3) continue;
            const cs = gc.readUInt32LE(j + 20), off = gc.readUInt32LE(j + 24), bs = gc.readUInt32LE(j + 28);
            let hb = 0;
            heads.forEach((x) => { if (x < j) hb = x; });
            for (let k = 0; k <= bs - cs + 8 && !pix; k++) {
                try { pix = cs === us ? Buffer.from(gc.subarray(hb + off + k, hb + off + k + us)) : lz4(gc.subarray(hb + off + k, hb + off + k + cs), us); } catch (e) { /* next */ }
            }
        }
        if (!pix) continue;
        const rgba = Buffer.alloc(us);
        for (let y = 0; y < h; y++) pix.copy(rgba, y * w * 4, (h - 1 - y) * w * 4, (h - y) * w * 4);
        out[key] = { w, h, rgba };
    }
    return out;
}

function sheet(pics) {
    const keys = Object.keys(pics), cell = 150, cols = 6, rows = Math.ceil(keys.length / cols);
    const W = cols * cell, H = rows * cell, d = Buffer.alloc(W * H * 4);
    for (let i = 0; i < W * H; i++) { d[i * 4] = 32; d[i * 4 + 1] = 36; d[i * 4 + 2] = 40; d[i * 4 + 3] = 255; }
    keys.forEach((k, n) => {
        const { w, h, rgba } = pics[k], s = Math.min(1, (cell - 10) / Math.max(w, h));
        const ox = (n % cols) * cell + 5, oy = Math.floor(n / cols) * cell + 5;
        for (let y = 0; y < Math.floor(h * s); y++) for (let x = 0; x < Math.floor(w * s); x++) {
            const si = (Math.floor(y / s) * w + Math.floor(x / s)) * 4, di = ((oy + y) * W + ox + x) * 4, a = rgba[si + 3] / 255;
            for (let c = 0; c < 3; c++) d[di + c] = Math.round(rgba[si + c] * a + d[di + c] * (1 - a));
        }
    });
    return png(W, H, d);
}

function main() {
    const [src, outArg] = process.argv.slice(2);
    if (!src) { console.error('usage: node tools/da-kombi/extract.js <swfl_000084ee.bin.xxx_xxx_xxx> [outDir]'); process.exit(2); }
    const buf = fs.readFileSync(src);
    const gc = untar(buf, 'swfl_gc.bin') || buf;
    const pics = extract(gc, WANTED);
    const missing = WANTED.filter((k) => !pics[k]);
    const outDir = path.resolve(outArg || path.join(ROOT, 'apps', 'livecockpit', 'da_kombi'));
    fs.mkdirSync(outDir, { recursive: true });
    const json = {};
    Object.keys(pics).sort().forEach((k) => { json[k] = png(pics[k].w, pics[k].h, pics[k].rgba).toString('base64'); });
    fs.writeFileSync(path.join(outDir, 'pictures.json'), JSON.stringify(json));
    fs.writeFileSync(path.join(outDir, '.packignore'), 'preview.png\n');
    fs.writeFileSync(path.join(outDir, 'preview.png'), sheet(pics));
    console.log('%d pictures -> %s', Object.keys(pics).length, outDir);
    const found = findFonts(gc), fonts = {};
    for (const [full, key] of Object.entries(WANTED_FONTS)) {
        if (!found[full]) { console.error('font missing: ' + full); continue; }
        try { fonts[key] = convertFont(found[full]).toString('base64'); } catch (e) { console.error('font ' + full + ': ' + e.message); }
    }
    fs.writeFileSync(path.join(outDir, 'fonts.json'), JSON.stringify(fonts));
    console.log('%d fonts -> fonts.json', Object.keys(fonts).length);
    if (missing.length) { console.error('missing: ' + missing.join(', ')); process.exit(1); }
}

if (require.main === module) main();
module.exports = { WANTED, WANTED_FONTS, extract, findFonts, untar, png };
