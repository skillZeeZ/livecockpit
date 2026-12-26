'use strict';
/*
 * bench/idrive_look.js - how iDrive 7 draws its pages (1920x720), for the emulator's central display.
 *
 * Every number here was read from the pixels of 1920x720 captures of real RHMI pages (the ones in
 * robertnisipeanu/idrive-apps, docs/ and PR #303). Two page types:
 *   wide   LT_State_Wide: rows over the whole width on black, drop-downs as a value box + pop-up list
 *          (the kit builds LiveCockpit's pages so)
 *   split  LT_State_Regular_ContentHidden: a grey list panel left, a preview right, drop-downs open in
 *          the list (Robert's "Karten im Kombiinstrument")
 * The menu, the section lists and the app grid follow photos of the car (about +/-10 px).
 * All icons are drawn here; nothing of BMW's is in the repo. The typeface: the owner's own copy, read by the
 * server from outside the repo (see FONT_DIR in server.js) and sized as in the captures; without it Segoe UI
 * Semilight, whose widths were fitted to the captures.
 */
(function () {
    const W = 1920, H = 720;
    const G_TOP = '#952a00 0,#972b00 2.3%,#9e2f00 5.1%,#ab3700 7.9%,#ba4000 10.7%,#ca4a00 13.5%,#d95300 16.3%,#e35900 19.1%,#e95d00 24.7%,#e35900 33.1%,#d55100 41.5%,#c34500 49.9%,#b53d00 55.5%,#a93600 61%,#9f3000 66.6%,#982b00 72.2%,#942900 77.8%,#942900 100%';
    const G_BOT = '#942900 0,#952a00 2.3%,#992c00 5.1%,#a03000 7.9%,#a93600 10.7%,#b43d00 13.5%,#c14400 16.3%,#cd4c00 19.1%,#da5400 21.9%,#e55a00 24.7%,#ef6100 27.5%,#f76500 30.3%,#ff6a00 35.9%,#ff6a00 44.3%,#fd6900 49.9%,#f66500 55.5%,#eb5e00 61%,#dc5500 66.6%,#cb4a00 72.2%,#ba4000 77.8%,#ab3700 83.4%,#9e2f00 89%,#942900 97%,#942900 100%';
    const F_WIDE = '#391000 0,#3b1100 8%,#3b1000 22%,#391000 33%,#350f00 44%,#310e00 55%,#2e0d00 66%,#2a0c00 78%,#270b00 91%,#260b00 100%';
    const F_PANEL = '#5e210b 0,#62220b 5.5%,#60220b 13%,#5d220c 22.5%,#59210d 32%,#51200e 41.5%,#481e10 51%,#401d11 61%,#3a1c13 70%,#341c14 80%,#2f1c15 90%,#2f1c15 100%';

    const css = `
    @font-face { font-family: "IDR Type"; font-weight: 100 399; src: local("BMWTA_LG"), url("/font/bmw-light.ttf") format("truetype"); }
    @font-face { font-family: "IDR Type"; font-weight: 400 900; src: local("BMWTA_RG"), url("/font/bmw-regular.ttf") format("truetype"); }
    .idr { position: relative; width: ${W}px; height: ${H}px; transform-origin: 0 0; overflow: hidden; background: #000; color: #fff; user-select: none; touch-action: manipulation;
      font-family: "IDR Type", "Segoe UI", "Selawik", "Open Sans", "Helvetica Neue", Arial, sans-serif; font-weight: 350; }
    .idr * { box-sizing: border-box; }
    .idr div, .idr svg, .idr img, .idr canvas { position: absolute; }
    .idr svg { overflow: visible; left: 0; top: 0; pointer-events: none; }
    .idr .hit { cursor: pointer; }
    .idr .t { white-space: pre; line-height: 0; height: 0; pointer-events: none; }
    .idr .sh { text-shadow: 4px 4px 4px rgba(0,0,0,.71); }
    .idr .shs { filter: drop-shadow(4px 4px 2px rgba(0,0,0,.6)); }
    .idr .view { left: 0; width: ${W}px; overflow: hidden; pointer-events: none; }
    .idr .view .scr { left: 0; top: 0; width: ${W}px; height: 0; transition: transform .16s ease-out; }
    .idr .view .hit { pointer-events: auto; }
    .idr .fadeb { -webkit-mask: linear-gradient(180deg,#000 calc(100% - 60px),transparent); mask: linear-gradient(180deg,#000 calc(100% - 60px),transparent); }
    /* a scrolled split page fades out at the top as well */
    .idr .fadet { -webkit-mask: linear-gradient(180deg,transparent 8px,#000 68px,#000 calc(100% - 60px),transparent); mask: linear-gradient(180deg,transparent 8px,#000 68px,#000 calc(100% - 60px),transparent); }
    .idr .fadet.front { -webkit-mask: linear-gradient(180deg,transparent 8px,#000 68px); mask: linear-gradient(180deg,transparent 8px,#000 68px); }
    /* separators */
    .idr .sep { height: 1px; left: 108px; width: 1789px; background: linear-gradient(90deg,transparent,#565659 10%,#565659 90%,transparent); }
    .idr .split .sep { height: 4px; margin-top: -3px; left: 110px; width: 837px; background: linear-gradient(180deg,#0f0f10 3px,#66666a 3px);
      -webkit-mask: linear-gradient(90deg,transparent,#000 11%,#000 90%,rgba(0,0,0,.3)); mask: linear-gradient(90deg,transparent,#000 11%,#000 90%,rgba(0,0,0,.3)); }
    .idr .split .sep.under { height: 1px; margin-top: 0; background: #66666a; }
    .idr .secsep { left: 108px; width: 839px; height: 2px; background: #d2d2d9; box-shadow: 0 1px #565659; }
    /* focused row */
    .idr .foc { left: 108px; width: 1789px; }
    .idr .foc > div { left: 0; right: 0; }
    .idr .foc .bk { top: -2px; bottom: 0; background: #000; }
    .idr .foc .a { top: 0; height: 4px; background: linear-gradient(90deg,${G_TOP}); }
    .idr .foc .b { bottom: 0; height: 4px; background: linear-gradient(90deg,${G_BOT}); }
    .idr .foc .f { top: 6px; bottom: 7px; background: linear-gradient(180deg,transparent 84%,rgba(255,85,0,.09)),linear-gradient(180deg,rgba(0,0,0,.25) 17%,rgba(0,0,0,.19) 29%,rgba(0,0,0,.09) 41%,transparent 58%),linear-gradient(90deg,${F_WIDE}); }
    .idr .foc .u { top: -70px; height: 68px; background: linear-gradient(180deg,rgba(28,4,0,0),rgba(28,4,0,.12) 27%,rgba(28,4,0,.4) 50%,#1c0400);
      -webkit-mask: linear-gradient(90deg,rgba(0,0,0,.44),#000 48%,#000 56%,rgba(0,0,0,.44)); mask: linear-gradient(90deg,rgba(0,0,0,.44),#000 48%,#000 56%,rgba(0,0,0,.44)); }
    .idr .foc .d { bottom: -54px; height: 52px; background: linear-gradient(180deg,#090100 10%,rgba(9,1,0,.1)); -webkit-mask: linear-gradient(90deg,#000 67%,transparent 98%); mask: linear-gradient(90deg,#000 67%,transparent 98%); }
    .idr .foc.panel { left: 108px; width: 839px; }
    .idr .foc.panel .bk { top: -3px; bottom: 0; background: linear-gradient(180deg,#070707 3px,transparent 3px); }
    .idr .foc.panel .f { background: linear-gradient(180deg,rgba(26,26,28,.42),rgba(26,26,28,.12) 50%,transparent 80%),linear-gradient(90deg,${F_PANEL}); }
    .idr .split .foc.panel .f { background: linear-gradient(180deg,rgba(26,26,28,.3),rgba(26,26,28,.08) 50%,transparent 80%),linear-gradient(90deg,#5f220c 0,#5f220c 5%,#592411 35%,#512314 47%,#482417 59%,#41241a 71%,#3b251d 82%,#38251e 94%); }
    .idr .foc.panel .u, .idr .foc.panel .d { width: 520px; right: auto; height: 68px; -webkit-mask: none; mask: none; }
    .idr .foc.panel .u { top: -70px; background: radial-gradient(ellipse 500px 68px at 0 100%,rgba(255,60,0,.125),transparent); }
    .idr .foc.panel .d { bottom: -68px; background: radial-gradient(ellipse 500px 68px at 0 0,rgba(255,60,0,.125),transparent); }
    .idr .foc.panel .edge { left: 0; right: auto; width: 2px; top: -60px; bottom: -100px; background: linear-gradient(180deg,transparent,#7f2e00 40%,#7f2e00 55%,transparent); }
    .idr .foc.flat .u { display: none; } .idr .foc.flat .edge { top: 0; }
    /* drop-down value box (wide pages) */
    .idr .box { left: 666px; width: 1207px; height: 74px; border-style: solid; border-width: 3px 1px 1px; border-color: #ababb2 #212123; background: linear-gradient(180deg,#202022,#000 86%); }
    .idr .box::after { content: ''; position: absolute; right: -1px; bottom: -1px; width: 15px; height: 15px; background: #ababb2; clip-path: polygon(100% 0,100% 100%,0 100%); }
    .idr .box.dim { border-color: #59595e #121213; background: linear-gradient(180deg,#111112,#000 86%); } .idr .box.dim::after { background: #59595e; }
    .idr .box.on { border-color: #ff6a00 #471b00 #ff6a00 #5e2100; background: linear-gradient(180deg,rgba(255,130,0,.12),rgba(255,130,0,.105) 27%,rgba(255,130,0,.06) 41%,rgba(255,130,0,.02) 56%,transparent 70%,rgba(0,0,0,.18) 84%); }
    .idr .box.on::after { background: #ff6a00; }
    .idr .boxsh { left: 670px; width: 1199px; height: 7px; background: rgba(0,0,0,.6); filter: blur(2px); }
    /* pop-up list (wide pages) */
    .idr .pop { left: 666px; background: #000; box-shadow: 0 0 36px #000; }
    .idr .pop .w { left: 0; right: 0; top: 0; height: 5px; background: #fff; }
    .idr .pop .fill { left: 4px; right: 4px; top: 6px; bottom: 4px; background: linear-gradient(180deg,#1d1d1f,#171719); }
    .idr .pop .l, .idr .pop .r { top: 6px; bottom: 4px; width: 2px; background: linear-gradient(180deg,#59595d,#1e1e1f); } .idr .pop .l { left: 0; } .idr .pop .r { right: 0; }
    .idr .pop .bb { left: 0; right: 0; bottom: 0; height: 3px; background: #66666a; }
    .idr .pop .clip { left: 0; right: 0; top: 6px; bottom: 4px; overflow: hidden; }
    .idr .pop .foc.panel { left: 0; right: 11px; width: auto; }
    .idr .pop .foc.panel .bk, .idr .pop .foc.panel .edge { display: none; }
    .idr .pop .foc.panel .u, .idr .pop .foc.panel .d { width: 420px; }
    /* split page */
    .idr .panel-bg { left: 108px; top: 82px; width: 850px; height: 638px; background:
      linear-gradient(90deg,transparent 4px,#1a1a1c 4px,#1f1f21 45%,#242426 838px,#000 838px,#000 840px,#232325 840px,#232325 846px,#000 846px,#000 848px,transparent 848px); }
    .idr .panel-bg::before, .idr .panel-bg::after { content: ''; position: absolute; top: 0; bottom: 0; width: 2px; background: linear-gradient(180deg,#69696a 15%,#3f3f40 58%,#383839); }
    .idr .panel-bg::before { left: 0; } .idr .panel-bg::after { right: 0; }
    .idr .panel-shade { left: 108px; top: 81px; width: 850px; height: 46px; background: linear-gradient(180deg,rgba(0,0,0,.84),rgba(0,0,0,.6) 20%,rgba(0,0,0,.28) 43%,rgba(0,0,0,.1) 70%,transparent); pointer-events: none; }
    .idr .pane img { left: 962px; top: 81px; width: 957px; height: 639px; }
    .idr .pane .fresh { animation: idrin .28s ease-out; }
    @keyframes idrin { from { opacity: 0; } to { opacity: 1; } }
    /* menu, section lists, app grid */
    .idr .bar { left: 0; top: 0; width: 138px; height: ${H}px; background: linear-gradient(90deg,#1c1c1e,#242426); border-right: 2px solid #424344; }
    .idr .strip { left: 0; top: 84px; width: 76px; height: 636px; background: linear-gradient(90deg,#202022,#2c2c2e); border-right: 2px solid #373739; }
    .idr .sect { overflow: hidden; left: 0; top: 84px; width: 637px; height: 636px; background: linear-gradient(90deg,#1a1b1d,#242527); border-right: 2px solid #47484a; }
    .idr .sfoc { left: 0; }
    .idr .sfoc .f { left: 0; right: 0; top: 3px; bottom: 3px; background: linear-gradient(90deg,#4a2411,#45200f 55%,#331a10); }
    .idr .sfoc .a, .idr .sfoc .b { left: 0; right: 0; height: 3px; background: linear-gradient(90deg,#a93d08,#d46a2a 45%,#9a3305); }
    .idr .sfoc .a { top: 0; } .idr .sfoc .b { bottom: 0; }
    .idr .sfoc .u, .idr .sfoc .d { left: 0; right: 0; height: 26px; } .idr .sfoc .u { top: -26px; background: linear-gradient(0deg,rgba(212,90,30,.22),transparent); } .idr .sfoc .d { bottom: -26px; background: linear-gradient(180deg,rgba(212,90,30,.22),transparent); }
    .idr .sect .sfoc .u, .idr .sect .sfoc .d { display: none; }
    .idr .sect .sfoc .a, .idr .sect .sfoc .b { background: linear-gradient(90deg,#742d09,#ec5415 48%,#79310d); }
    .idr .ssep { height: 1px; background: linear-gradient(90deg,#4a4b4d,#4a4b4d 80%,transparent); }
    .idr .gfoc { border: 3px solid #ff5a10; border-radius: 22px; background: #330f04; box-shadow: 0 0 10px rgba(255,80,10,.35); }
    .idr .gname { text-align: center; }
    .idr .dark { inset: 0; background: #000; }
    `;

    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    const NS = 'http://www.w3.org/2000/svg';
    /** an <svg> over the whole page (or a row): inner markup in page coordinates */
    function svg(inner, cls) { const s = document.createElementNS(NS, 'svg'); s.setAttribute('width', 1); s.setAttribute('height', 1); if (cls) s.setAttribute('class', cls); s.innerHTML = inner; return s; }

    /* ---------------- type: placed by baseline and cap height, so any fallback font sits right ---------------- */
    // px: size in the BMW typeface, dx/dy: its fine position measured against the captures; fallback fonts: cap = capital height in px, ls = letter spacing in em
    const KIND = {
        list: { px: 51.93, dx: -0.5, cap: 37.4, ls: 0.005 }, title: { px: 48, dx: -1, dy: 1, cap: 34.5, ls: 0.013 }, info: { px: 45.85, dx: -0.7, dy: -1, cap: 33.3, ls: 0 }, caption: { px: 42, dx: 1, dy: -1, cap: 31, ls: -0.013 }, small: { px: 40, cap: 29, ls: 0 },
        clock: { cap: 30, ls: 0.01 }, sect: { cap: 34, ls: 0 }, grid: { cap: 27, ls: 0 }, bar: { cap: 22, ls: 0 }, quick: { cap: 20, ls: 0 },
        wtitle: { cap: 37, ls: 0.01 }, wsub: { cap: 32, ls: 0.01 }, wbig: { cap: 66, ls: 0 }, wunit: { cap: 34, ls: 0 },
    };
    let metrics = null, bmw = false;
    const mctx = document.createElement('canvas').getContext('2d');
    const family = '"IDR Type", "Segoe UI", "Selawik", "Open Sans", "Helvetica Neue", Arial, sans-serif';
    function measureFont() {
        bmw = !!document.fonts && [...document.fonts].some((f) => /IDR Type/.test(f.family) && f.status === 'loaded' && !/^4/.test(f.weight));
        mctx.font = '350 100px ' + family;
        const m = mctx.measureText('H');
        metrics = { cap: (m.actualBoundingBoxAscent || 70) / 100, off: ((m.fontBoundingBoxAscent || 108) - (m.fontBoundingBoxDescent || 25)) / 200 };
    }
    const sizeOf = (kind) => { if (!metrics) measureFont(); return bmw && KIND[kind].px ? KIND[kind].px : KIND[kind].cap / metrics.cap; };
    const spacing = (kind) => (bmw ? 0 : KIND[kind].ls);
    function width(str, kind) {
        const s = sizeOf(kind);
        mctx.font = '350 100px ' + family;
        return mctx.measureText(str).width * s / 100 + String(str).length * spacing(kind) * s;
    }
    /** cut with an ellipsis so that it fits into maxW px */
    function fit(str, kind, maxW) {
        str = String(str);
        if (!maxW || width(str, kind) <= maxW) return str;
        let lo = 0, hi = str.length;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (width(str.slice(0, mid).trimEnd() + '…', kind) <= maxW) lo = mid; else hi = mid - 1; }
        return str.slice(0, lo).trimEnd() + '…';
    }
    function wrap(str, kind, maxW, maxLines) {
        const words = String(str).split(' '), lines = [''];
        words.forEach((w) => {
            const cur = lines[lines.length - 1], next = cur ? cur + ' ' + w : w;
            if (!cur || width(next, kind) <= maxW) lines[lines.length - 1] = next; else lines.push(w);
        });
        if (maxLines && lines.length > maxLines) { const rest = lines.slice(maxLines - 1).join(' '); lines.length = maxLines - 1; lines.push(fit(rest, kind, maxW)); }
        return lines.map((l) => fit(l, kind, maxW));
    }
    /** text with its baseline at y; o: { color, cls, max, align: 'left' | 'center' | 'right', weight, scale } */
    function T(x, y, str, kind, o) {
        o = o || {};
        const size = sizeOf(kind) * (o.scale || 1), k = KIND[kind];
        if (bmw) { x += k.dx || 0; y += k.dy || 0; }
        const t = el('div', 't' + (o.cls ? ' ' + o.cls : ''), o.max ? fit(str, kind, o.max) : String(str));
        t.style.cssText = 'font-size:' + size.toFixed(2) + 'px;letter-spacing:' + spacing(kind) + 'em;color:' + (o.color || '#fff') + ';top:' + (y - metrics.off * size).toFixed(2) + 'px;left:' + x + 'px;' +
            (o.align === 'center' ? 'transform:translateX(-50%);' : o.align === 'right' ? 'transform:translateX(-100%);' : '') + (o.weight ? 'font-weight:' + o.weight + ';' : '');
        return t;
    }

    /* ---------------- icons (own drawings, 48x48 around 0,0, stroke = currentColor) ---------------- */
    const ICON = {
        media: '<path d="M-10 13V-17L16 -22V8"/><ellipse cx="-15" cy="14" rx="6" ry="4.6"/><ellipse cx="11" cy="9" rx="6" ry="4.6"/><path d="M-10 -9L16 -14"/>',
        com: '<path d="M-4 15L-12 21V13H-20Q-24 13 -24 9V-16Q-24 -20 -20 -20H20Q24 -20 24 -16V-6"/><path d="M-9 -9Q-4 9 14 13L21 18Q25 15 22 10L15 5Q12 5 10 7Q2 4 0 -3Q3 -5 2 -8L-3 -14Q-8 -14 -9 -9Z"/>',
        nav: '<path d="M-14 17A22 22 0 1 1 14 17"/><path d="M4 -12L11 19L-2 11L-12 13Z"/><path d="M4 -12L-2 11"/>',
        car: '<path d="M-22 14V2L-15 -3L-10 -14Q-9 -16 -6 -16H6Q9 -16 10 -14L15 -3L22 2V14H14V10H-14V14Z"/><path d="M-15 -3H15M-19 4H-11M11 4H19M-7 5H7"/>',
        apps: '<circle r="22"/><ellipse rx="10" ry="22"/><path d="M-22 0H22M-19 -11H19M-19 11H19"/>',
        grid: '<path d="M-17 -17H-3V-3H-17ZM3 -17H17V-3H3ZM-17 3H-3V17H-17ZM3 3H17V17H3Z"/>',
        gear: '<circle r="8"/><path d="M-4 -21H4L5 -15L10 -12L16 -15L20 -8L15 -4V4L20 8L16 15L10 12L5 15L4 21H-4L-5 15L-10 12L-16 15L-20 8L-15 4V-4L-20 -8L-16 -15L-10 -12L-5 -15Z"/>',
        gauge: '<path d="M-14 16A22 22 0 1 1 14 16"/><path d="M-8 -9L1 3"/><path d="M-17 -2H-20M0 -17V-20M17 -2H20"/>',
        status: '<path d="M-24 13V6L-15 3L-6 -5H8L17 3L24 6V13H18M-24 13H-19M-9 13H8"/><circle cx="-14" cy="13" r="5"/><circle cx="13" cy="13" r="5"/><path d="M1 -20V-19M1 -15V-9"/>',
        person: '<path d="M0 -20C-7 -20 -9 -15 -9 -10C-9 -3 -4 3 0 3C4 3 9 -3 9 -10C9 -15 7 -20 0 -20Z"/><path d="M-9 4C-18 7 -23 10 -23 19H23C23 10 18 7 9 4"/>',
        book: '<path d="M0 -14C-6 -19 -14 -18 -23 -17V15C-14 14 -6 14 0 18C6 14 14 14 23 15V-17C14 -18 6 -19 0 -14V18"/><path d="M11 -9V-8M11 -3V8"/>',
        phone: '<path d="M-11 -22H11Q14 -22 14 -19V19Q14 22 11 22H-11Q-14 22 -14 19V-19Q-14 -22 -11 -22ZM-14 -15H14M-14 14H14M-1 18H1"/>',
        radio: '<path d="M-22 -8L16 -20M-22 -8H22V18H-22Z"/><circle cx="10" cy="5" r="7"/><path d="M-16 0H-4M-16 5H-4M-16 10H-4"/>',
        disc: '<path d="M-22 6H22V18H-22ZM-22 6L-14 -8H-2M14 12H16"/><path d="M4 0V-18L18 -21V-3"/><ellipse cx="1" cy="0" rx="3.6" ry="2.8"/><ellipse cx="15" cy="-3" rx="3.6" ry="2.8"/>',
        bt: '<path d="M-10 -11L10 11L0 21V-21L10 -11L-10 11"/>',
        dest: '<path d="M-16 21V-20M-16 -18C-6 -24 4 -12 18 -18V2C4 8 -6 -4 -16 2M-5 -20V-1M7 -15V4M-16 -8C-6 -14 4 -2 18 -8"/>',
        map: '<path d="M-22 -14L-8 -19L8 -14L22 -19V14L8 19L-8 14L-22 19ZM-8 -19V14M8 -14V19"/>',
        cam: '<path d="M-22 -11H10V13H-22ZM10 -2L22 -10V12L10 4"/><circle cx="-14" cy="-4" r="3"/>',
        store: '<path d="M-18 -7H18L15 20H-15ZM-9 -7Q-9 -20 0 -20Q9 -20 9 -7"/>',
        call: '<path d="M-20 -14Q-14 14 14 20L20 13L9 4L3 8Q-5 4 -8 -3L-4 -9L-12 -20Z"/>',
        chat: '<path d="M-20 -17H20V11H-4L-13 19V11H-20ZM-12 -8H12M-12 0H6"/>',
    };
    function icon(name, x, y, scale, color, sw) {
        return svg('<g transform="translate(' + x + ' ' + y + ') scale(' + (scale || 1) + ')" fill="none" stroke="' + (color || '#fff') + '" stroke-width="' + (sw || 2.6) / (scale || 1) + '" stroke-linejoin="round" stroke-linecap="round">' + (ICON[name] || ICON.apps) + '</g>');
    }

    /* ---------------- page furniture ---------------- */
    const two = (n) => String(n).padStart(2, '0');
    /** status bar; o: { home, title, line: 'wide' | 'split' | 'section' | '', dim, now, phone, touch } */
    function topBar(o) {
        const g = document.createDocumentFragment();
        const lineCol = o.dim ? '#66666a' : '#ffffff';
        let s = '';
        if (o.home) {
            s += '<path d="M44.8 22.6L63 37.2V60H49V46.4H41V60H27V37.2Z" fill="#fff"/><path d="M0 76H96.5C90 81.5 84 86 74 86H0Z" fill="#66666a"/>';
        }
        if (o.line === 'wide') s += '<path d="M115.2 76H1906.8L1901.4 81H109.2Z" fill="' + lineCol + '"/>';
        if (o.line === 'split') s += '<path d="M115.2 76H960L956 81H109.2Z" fill="' + lineCol + '"/><path d="M966 78H1916L1913 81H963Z" fill="#a3a3a6"/>';
        if (o.line === 'section') s += '<path d="M115.2 76H640L636 81H109.2Z" fill="' + lineCol + '"/><path d="M646 78H1916L1913 81H643Z" fill="#86858a"/>';
        // quick-bar caret and status icons
        s += '<path d="M1522.5 25.4L1541.3 43H1533.6L1522.5 32.8L1511.4 43H1503.7Z" fill="#ff6100"/>';
        s += '<g fill="none" stroke="#ababb3" stroke-width="2" stroke-linejoin="round">' +
            (o.phone ? '<g stroke="none" fill="#ababb3"><path d="M1575 49h5v7h-5zM1584 43h5v13h-5zM1593 37h5v19h-5zM1602 31h5v25h-5z"/><path d="M1611 25h5v31h-5z" opacity=".4"/></g>' : '') +
            '<path d="M1645 33H1639C1635 33 1635 47 1639 47H1645ZM1645 33L1663 24.5V55L1645 47"/>' +
            '<g transform="translate(87 0)"><path d="M1649.5 23C1645 23 1643 26 1643 30C1643 36 1646 41.5 1649.5 41.5C1653 41.5 1656 36 1656 30C1656 26 1654 23 1649.5 23Z"/>' +
            '<path d="M1642.5 44C1636 46.5 1631 49 1631 55.5H1668C1668 49 1663 46.5 1656.5 44M1642.5 44C1643 50.5 1656 50.5 1656.5 44"/></g></g>';
        g.appendChild(svg(s));
        g.appendChild(T(1891, 57, o.now.getHours() + ':' + two(o.now.getMinutes()), 'clock', { color: '#c9c9cf', align: 'right' }));
        if (o.title && !o.dim) g.appendChild(T(111.4, 57, o.title, 'title', { color: '#e05409', max: 1360 }));
        return g;
    }
    /** "<" with its tip at x; right: ">" */
    function chevron(x, cy, right) {
        const d = right ? 'M' + x + ' ' + cy + 'L' + (x - 17.4) + ' ' + (cy - 18.7) + 'V' + (cy - 11.1) + 'L' + (x - 7.4) + ' ' + cy + 'L' + (x - 17.4) + ' ' + (cy + 11.1) + 'V' + (cy + 18.7) + 'Z'
            : 'M' + x + ' ' + cy + 'L' + (x + 17.4) + ' ' + (cy - 18.7) + 'V' + (cy - 11.1) + 'L' + (x + 7.4) + ' ' + cy + 'L' + (x + 17.4) + ' ' + (cy + 11.1) + 'V' + (cy + 18.7) + 'Z';
        return svg('<path d="' + d + '" fill="#ff6100"/>');
    }
    function scrollThumb(x, w, y0, y1, dim) {
        const c = dim ? '#808086' : '#d6d6df', r = x + w;
        return svg('<path d="M' + x + ' ' + (y0 + 4) + 'L' + r + ' ' + y0 + 'V' + (y1 - 5) + 'L' + x + ' ' + y1 + 'Z" fill="' + c + '"/>');
    }
    /** the focused row's frame; panel: on the grey list panel / in a pop-up; flat: no glow above (under a heading) */
    function focusFrame(top, h, panel, flat) {
        const f = el('div', 'foc' + (panel ? ' panel' : '') + (flat ? ' flat' : ''));
        f.style.top = top + 'px'; f.style.height = h + 'px';
        ['u', 'd', 'bk', 'f', 'a', 'b'].concat(panel ? ['edge'] : []).forEach((c) => f.appendChild(el('div', c)));
        return f;
    }
    function checkbox(top, on, st) {
        const y = top, c = st === 'off' ? '#87878d' : st === 'dim' ? (on ? '#7e7e82' : '#6c6c6f') : st === 'focus' ? '#bcb6ba' : on ? '#d2d2d9' : '#b4b4ba';
        const tick = st === 'dim' ? '#953e00' : st === 'off' ? '#8a3500' : '#f86700';
        return svg(on
            ? '<path d="M171.5 ' + (y + 38.8) + 'H140.2V' + (y + 71.8) + 'H173.2V' + (y + 58) + '" fill="none" stroke="' + c + '" stroke-width="2.4"/><path d="M147 ' + (y + 49.5) + 'L159.7 ' + (y + 62.5) + 'L182.3 ' + (y + 37) + '" fill="none" stroke="' + tick + '" stroke-width="5"/>'
            : '<rect x="140.2" y="' + (y + 38.8) + '" width="33" height="33" fill="none" stroke="' + c + '" stroke-width="2.4"/>');
    }
    function radio(top, on) {
        const y = top + 52.5;
        return svg('<circle cx="154.5" cy="' + y + '" r="14" fill="none" stroke="#ceced5" stroke-width="2.6"/>' +
            (on ? '<circle cx="154.5" cy="' + y + '" r="9.6" fill="#b23500" stroke="#d23500" stroke-width="2"/>' : ''), 'shs');
    }
    /** segment slider: n steps, i the chosen one (0-based), edit: while the controller changes it; a greyed row's bar stays bright */
    function slider(top, n, i, edit) {
        const x0 = 208.4, w = 623, p = w / n, yb = top + 137, yt = top + 122, ye = top + 131.5, gap = 2.2;
        const seg = (k, y, slantTop) => {
            // the current step is at least 28 px wide, over the next empty ones
            const l = x0 + k * p + (k ? gap / 2 : 0), r = Math.min(x0 + w, Math.max(x0 + (k + 1) * p - (k < n - 1 ? gap / 2 : 0), k === i ? l + 28 : 0)), s = 10 * (yb - y) / 15;
            return 'M' + l.toFixed(1) + ' ' + yb + 'L' + (l + (k ? s : 0)).toFixed(1) + ' ' + y + 'H' + (r + (k < n - 1 ? s : 0)).toFixed(1) + 'L' + r.toFixed(1) + ' ' + yb + 'Z';
        };
        let full = '', empty = '';
        for (let k = 0; k < n; k++) { if (k < i) full += seg(k, yt); else if (k > i) empty += seg(k, ye); }
        const id = 'sl' + Math.random().toString(36).slice(2, 8);
        const c0 = edit ? '#c44a00' : '#ababb2', c1 = edit ? '#ff7a1a' : '#ededf6';
        return svg('<defs><linearGradient id="' + id + '" gradientUnits="userSpaceOnUse" x1="' + x0 + '" x2="' + (x0 + Math.max(p * i, 240)).toFixed(1) + '"><stop offset="0" stop-color="' + c0 + '"/><stop offset=".45" stop-color="' + c0 + '"/><stop offset="1" stop-color="' + c1 + '"/></linearGradient></defs>' +
            '<path d="' + full + '" fill="url(#' + id + ')"/><path d="' + empty + '" fill="#ababb3" opacity=".55"/><path d="' + seg(i, yt) + '" fill="' + (edit ? '#ffb27a' : '#fff') + '"/>', 'shs');
    }
    /** the small triangle of an in-list drop-down, its bottom right corner at 923, y */
    const triangle = (y, color) => svg('<path d="M923 ' + (y - 15) + 'V' + y + 'H908Z" fill="' + color + '"/>', 'shs');

    let ready = false;
    function install(onFont) {
        if (ready) return;
        ready = true;
        const style = el('style'); style.textContent = css; document.head.appendChild(style);
        measureFont();
        // the BMW typeface arrives a moment later (or not at all): measure again
        if (document.fonts && document.fonts.load) {
            const again = () => { measureFont(); if (onFont) onFont(); };
            document.fonts.load('350 50px "IDR Type"').then(again, () => {});
            document.fonts.load('400 50px "IDR Type"').then(again, () => {});
        }
    }

    window.IDLook = { W, H, el, svg, T, isBmw: () => bmw, width, fit, wrap, icon, topBar, chevron, scrollThumb, focusFrame, checkbox, radio, slider, triangle, install };
}());
