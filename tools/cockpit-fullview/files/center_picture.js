// SPDX-License-Identifier: GPL-3.0-only
/*
 * center_picture.js — the picture work of cockpit-center (Node 8): cut a piece out of a raw centre-screen frame,
 * turn it into cluster-render's 4:2:0 frame, and tell a satellite picture from a drawn map or a menu.
 */
'use strict';

/* The piece of the centre screen that goes to the cluster: exactly 1.5 times smaller than LiveCockpit's map window
 * (1632x540), so every fetched pixel is drawn. Places are given for a 1920x720 screen and scaled to the real one.
 * x 812 puts Google Maps' own-position arrow (about 1356,595 with the dock on the left) in the middle of the window. */
const REF = { w: 1920, h: 720 };
const PIECE = { x: 812, y: 310, w: 1088, h: 360 };

/* The piece on a screen of sw x sh, moved by dx, dy (in 1920x720 pixels), always inside the screen; x, y even,
 * w and h multiples of 4 (cluster-render's packed 4x4 blocks). */
function pieceFor(sw, sh, dx, dy) {
    const k = Math.min(sw / REF.w, sh / REF.h);
    const w = Math.min(sw, Math.round(PIECE.w * k / 4) * 4), h = Math.min(sh, Math.round(PIECE.h * k / 4) * 4);
    const at = (v, max) => Math.max(0, Math.min(max, Math.round(v))) & ~1;
    return { x: at((PIECE.x + (Number(dx) || 0)) * sw / REF.w, sw - w), y: at((PIECE.y + (Number(dy) || 0)) * sh / REF.h, sh - h),
        w: w, h: h };
}

/* px: the frame's pixels as 32-bit words (B, G, R, X in memory, so 0xXXRRGGBB), sw words a line. out: w x h luma,
 * then U and V side by side (cluster-render PROTOCOL.md "video"), BT.601 full range as its shader takes it. */
function toAtlas(px, sw, p, out) {
    const w = p.w, h = p.h, half = w >> 1;
    for (let r = 0; r < h; r += 2) {
        let a = (p.y + r) * sw + p.x, b = a + sw, y0 = r * w, y1 = y0 + w, u = w * h + (r >> 1) * w, v = u + half;
        for (let c = 0; c < w; c += 2) {
            const p0 = px[a], p1 = px[a + 1], p2 = px[b], p3 = px[b + 1];
            const r0 = (p0 >> 16) & 255, g0 = (p0 >> 8) & 255, b0 = p0 & 255;
            const r1 = (p1 >> 16) & 255, g1 = (p1 >> 8) & 255, b1 = p1 & 255;
            const r2 = (p2 >> 16) & 255, g2 = (p2 >> 8) & 255, b2 = p2 & 255;
            const r3 = (p3 >> 16) & 255, g3 = (p3 >> 8) & 255, b3 = p3 & 255;
            out[y0] = (77 * r0 + 150 * g0 + 29 * b0 + 128) >> 8;
            out[y0 + 1] = (77 * r1 + 150 * g1 + 29 * b1 + 128) >> 8;
            out[y1] = (77 * r2 + 150 * g2 + 29 * b2 + 128) >> 8;
            out[y1 + 1] = (77 * r3 + 150 * g3 + 29 * b3 + 128) >> 8;
            const R = r0 + r1 + r2 + r3, G = g0 + g1 + g2 + g3, B = b0 + b1 + b2 + b3;
            out[u++] = (-43 * R - 85 * G + 128 * B + 131583) >> 10;
            out[v++] = (128 * R - 107 * G - 21 * B + 131583) >> 10;
            a += 2; b += 2; y0 += 2; y1 += 2;
        }
    }
    return out;
}

/* How the piece looks, from its luma: flat: the share of 8x8 blocks with next to no detail (a drawn map's land and
 * water, a menu's background: many; an aerial photo: few); mean: brightness. */
function look(atlas, w, h) {
    let flat = 0, n = 0, sum = 0;
    for (let y = 0; y + 8 <= h; y += 8) {
        for (let x = 0; x + 8 <= w; x += 8) {
            let s = 0, q = 0;
            for (let r = 0; r < 8; r++) {
                for (let i = (y + r) * w + x, e = i + 8; i < e; i++) { const v = atlas[i]; s += v; q += v * v; }
            }
            n++;
            sum += s;
            if (q * 64 - s * s < 9216) flat++;   /* deviation below 1.5 levels */
        }
    }
    return { flat: n ? flat / n : 1, mean: n ? sum / (n * 64) : 0 };
}

module.exports = { REF, PIECE, pieceFor, toAtlas, look };
