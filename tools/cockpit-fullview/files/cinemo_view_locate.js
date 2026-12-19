// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* cinemo_view_locate.js — finds, in Cinemo's CarPlay library
 * (/usr/lib/cinemo/libNmeCarPlay.so), what libwocpatch.so's cluster view
 * hooks rely on (PATCH.md "The cluster's map colours and view"), by code
 * and data structure, for the carplay plan's cp-view line. No list of
 * builds decides it. It only reads the buffer.
 *
 * The library keeps its own CoreFoundation. Its constant strings are
 * objects of one 8-byte header (a type byte after a 0x56, a reference count
 * of 0x7fffffff) and the text, NUL-ended; cf("name") is such an object. Each
 * fact below is found from the functions that load those strings and what
 * they call with what (trace: the registers' values along a function's
 * instructions in a row):
 *
 *   send      AirPlayReceiverSessionSetNightMode: the one function loading
 *             cf("setNightMode") that builds the command
 *             {type: setNightMode, params: {nightMode: <boolean>}} with
 *             CFDictionaryCreateMutable(0, 0, <key callbacks>, <value
 *             callbacks>) twice, CFDictionarySetValue and CFRelease, and
 *             hands it, while the session's started byte is set, to the
 *             session's queue (a function and its context, synchronously).
 *             It gives dict, keycb, valcb, set, release, true and false (the
 *             boolean objects, by which branch of the mode's test loads each)
 *             and the session's started and queue fields;
 *   command   AirPlayReceiverSessionSendCommand(session, request, 0, 0):
 *             the one other function that hands the same function to the
 *             same queue call while the started byte is set, building no
 *             dictionary of its own;
 *   night, impl, mutex, state, session, valid, mode
 *             ICinemoCarPlay::SetNightMode: the one function that loads its
 *             own log line "[0x%p]->SetNightMode()" and calls, with
 *             this+impl, the function that under the mutex at impl+mutex
 *             (pthread_mutex_lock) sends the mode (mode byte, valid byte)
 *             through the session at impl+session while the state at
 *             impl+state is 2, by a function taking the session's first
 *             word to send;
 *   info, site
 *             AirPlayCopyServerInfo: the one function loading cf("displays")
 *             that makes a dictionary and sets cf("displays") in it, called
 *             from exactly one call instruction (site) and referenced in no
 *             other way;
 *   get       CFDictionaryGetValue: what AirPlayCopyServerInfo copies its
 *             own server's values with, (dict, key) then set under that key;
 *   cstr      CFStringCreateWithCString(0, text, kCFStringEncodingUTF8),
 *             the one function called with edx 0x8000100 and edi 0;
 *   cptr      CFStringGetCStringPtr(string, kCFStringEncodingUTF8), the one
 *             function called with esi 0x8000100 that tests esi for it;
 *   setint, array, arraycb, append
 *             the function setting a display's cf("nightMode") from a byte
 *             (CFDictionarySetInt64), which makes an array with
 *             CFArrayCreateMutable(0, 0, <callbacks>); CFArrayAppendValue,
 *             what a dictionary made with dict is appended to such an array
 *             with;
 *   typed, count, typedat, getint, arraytype, dicttype
 *             the function reading cf("streams") with
 *             CFDictionaryGetTypedValue(dict, key, CFArrayGetTypeID(), 0),
 *             counting it (CFArrayGetCount) and reading each entry with
 *             CFArrayGetTypedValueAtIndex(array, i, CFDictionaryGetTypeID(),
 *             &err) and its cf("type") with CFDictionaryGetInt64(entry, key,
 *             0).
 *
 * lib(buf) -> { ok, reason, buildId, facts: { name: virtual address or
 * field offset } }; each check has a name (CHECKS), and { off: [names] }
 * skips those for the mutation test. Node 8 on the unit, no dependencies. */
'use strict';

var E = require('./carplay_locate.js').elf;
var X86 = require('./x86_flow.js');

var CHECKS = ['cf-header', 'send-once', 'send-dicts', 'send-type', 'send-params', 'send-bools', 'send-queue', 'command-once',
    'night-once', 'night-impl', 'night-lock', 'night-state', 'night-session', 'night-mode', 'night-sender',
    'info-once', 'info-caller', 'get', 'cstr', 'cptr', 'setint', 'array', 'append', 'typed', 'typed-loop'];
var off = {};
function on(name) { return !off[name]; }

/* The order the plan line carries the facts in (carplay_patch.js, wocpatch.c). */
var FACTS = ['night', 'impl', 'mutex', 'state', 'session', 'valid', 'mode', 'command', 'dict', 'keycb', 'valcb', 'set', 'release',
    'true', 'false', 'info', 'site', 'get', 'cstr', 'cptr', 'setint', 'array', 'arraycb', 'append', 'typed', 'count', 'typedat',
    'getint', 'arraytype', 'dicttype'];
/* the ones that are field offsets, not addresses */
var FIELDS = ['impl', 'mutex', 'state', 'session', 'valid', 'mode'];

var UTF8 = 0x8000100;
var NIGHT_LOG = '[0x%p]->SetNightMode()';
/* A function's instructions are read this far, at most. */
var FN_MAX = 0x4000;
var ARGS = [7, 6, 2, 1, 8, 9];   /* rdi rsi rdx rcx r8 r9 */
var CALLER_SAVED = [0, 1, 2, 6, 7, 8, 9, 10, 11];

function hex(n) { return '0x' + n.toString(16); }

/* ---- the library's constant strings ------------------------------------ */

/* The header of the constant strings: the 8 bytes before "setNightMode\0"
 * that end in a reference count of 0x7fffffff and that at least MIN_CF
 * strings share; null when there is none. */
var MIN_CF = 50;
function cfHeader(buf) {
    var key = Buffer.from('setNightMode\0', 'latin1'), seen = {};
    for (var i = buf.indexOf(key); i >= 8; i = buf.indexOf(key, i + 1)) {
        if (buf.readUInt32LE(i - 4) !== 0x7fffffff || buf[i - 8] !== 0x56) continue;
        seen[buf.toString('hex', i - 8, i)] = buf.slice(i - 8, i);
    }
    var hs = Object.keys(seen).filter(function (h) {
        var n = 0, b = seen[h];
        for (var at = buf.indexOf(b); at >= 0 && n < MIN_CF; at = buf.indexOf(b, at + 1)) n++;
        return n >= MIN_CF;
    });
    return hs.length === 1 ? seen[hs[0]] : null;
}

/* The constant string objects holding `text`: their file offsets. */
function cfStrings(buf, head, text) {
    var want = Buffer.concat([head, Buffer.from(text + '\0', 'latin1')]), out = [];
    for (var at = buf.indexOf(want); at >= 0; at = buf.indexOf(want, at + 1)) out.push(at);
    return out;
}

/* ---- tracing a function ------------------------------------------------- */

/* The instructions of [start, end) in a row, or null when one does not decode. */
function linear(buf, start, end) {
    var out = [];
    for (var p = start; p < end;) { var i = X86.decode(buf, p, end); if (!i) return null; out.push({ at: p, i: i }); p += i.len; }
    return out;
}

/* The ModRM operands of the instruction at p (after prefixes, REX and the
 * opcode of `oplen` bytes): { rex, op, reg, rm, mod, base, disp, rip } or
 * null for an index or a form without ModRM. */
function operands(buf, p, oplen) {
    var q = p;
    while (buf[q] === 0x66 || buf[q] === 0xf2 || buf[q] === 0xf3 || buf[q] === 0x64) q++;
    var rex = (buf[q] & 0xf0) === 0x40 ? buf[q++] : 0, op = buf[q], v = buf[q + oplen], mod = v >> 6, rm = v & 7, r = q + oplen + 1;
    var out = { rex: rex, op: op, op2: buf[q + 1], reg: ((v >> 3) & 7) | ((rex & 4) << 1), mod: mod, rm: rm | ((rex & 1) << 3), base: null, disp: 0, rip: false };
    if (mod === 3) return out;
    if (rm === 4) {
        var sib = buf[r++];
        if (((sib >> 3) & 7) !== 4 || (rex & 2)) return null;
        out.base = (sib & 7) | ((rex & 1) << 3);
        if ((sib & 7) === 5 && mod === 0) return null;
    } else if (rm === 5 && mod === 0) { out.rip = true; out.disp = buf.readInt32LE(r); return out; }
    else out.base = rm | ((rex & 1) << 3);
    out.disp = mod === 1 ? buf.readInt8(r) : mod === 2 ? buf.readInt32LE(r) : 0;
    return out;
}

/* Each register's value along the function `fn` ({ off, end }), along every
 * path through it (a forward data flow over its branches; where paths meet,
 * a register keeps its value only when every path gives it the same):
 * 'arg:<r>' a register as the function got it ('arg:<r>+<n>' plus n),
 * 'imm:<n>' a 32-bit constant, 'lea:<va>' an address in the image, 'ld:<va>'
 * a 64-bit load from one, '[<e>+<d>]' a 64-bit load from e plus d,
 * 'ret:<off>@<at>' what the call at `at` to `off` returned; anything else
 * unknown. Stack slots ([rbp+d], [rsp+d]) keep what is stored there.
 * Returns { ins (in address order), calls: [{ at, to (file offset, or null
 * for an indirect call), args: [rdi, rsi, rdx, rcx, r8, r9] }], state (each
 * instruction's registers on entry, by offset) } for the instructions some
 * path reaches, or null when the function does not decode. */
function trace(im, fn) {
    var buf = im.buf, end = Math.min(fn.end, fn.off + FN_MAX), ins = linear(buf, fn.off, end);
    if (!ins) return null;
    var byAt = {}, idx = {};
    ins.forEach(function (x, k) { byAt[x.at] = x; idx[x.at] = k; });
    function va(next, disp) { var a = im.va(next); return a === null ? null : (a + disp) >>> 0; }
    function slotKey(o) { return o && !o.rip && (o.base === 4 || o.base === 5) ? 's' + o.base + ':' + o.disp : null; }
    /* the state after x, given the state before it */
    function step(x, v) {
        var p = x.at, i = x.i, next = p + i.len, set = {}, q = p;
        v = Object.assign({}, v);
        while (buf[q] === 0x66 || buf[q] === 0xf2 || buf[q] === 0xf3 || buf[q] === 0x64) q++;
        var rex = (buf[q] & 0xf0) === 0x40 ? buf[q] : 0, b = rex ? q + 1 : q, W = !!(rex & 8), o = null;
        if (buf[b] === 0x8d) {                                   /* lea */
            o = operands(buf, p, 1);
            if (o && o.rip) set[o.reg] = 'lea:' + va(next, o.disp);
            else if (o && o.base !== null && v[o.base] !== undefined && o.disp >= 0) set[o.reg] = v[o.base] + '+' + o.disp;
        } else if (buf[b] === 0x8b && W) {                       /* mov r64, r/m64 */
            o = operands(buf, p, 1);
            if (o && o.mod === 3) set[o.reg] = v[o.rm];
            else if (o && o.rip) set[o.reg] = 'ld:' + va(next, o.disp);
            else if (o && slotKey(o)) set[o.reg] = v[slotKey(o)];
            else if (o && o.base !== null && v[o.base] !== undefined) set[o.reg] = '[' + v[o.base] + '+' + o.disp + ']';
        } else if (buf[b] === 0x89 && W) {                       /* mov r/m64, r64 */
            o = operands(buf, p, 1);
            if (o && o.mod === 3) set[o.rm] = v[o.reg];
            else if (o && slotKey(o)) set[slotKey(o)] = v[o.reg];
        } else if (buf[b] === 0x89 && !W) {                      /* mov r/m32, r32 */
            o = operands(buf, p, 1);
            if (o && o.mod === 3) set[o.rm] = v[o.reg] && /^(imm|ret):/.test(v[o.reg]) ? v[o.reg] : undefined;
        } else if ((buf[b] === 0x83 || buf[b] === 0x81) && W && (buf[b + 1] & 0xf8) === 0xc0) {   /* add r64, imm */
            var r0 = (buf[b + 1] & 7) | ((rex & 1) << 3), n = buf[b] === 0x83 ? buf.readInt8(b + 2) : buf.readInt32LE(b + 2);
            set[r0] = v[r0] !== undefined && n >= 0 ? v[r0] + '+' + n : undefined;
        } else if (buf[b] >= 0xb8 && buf[b] <= 0xbf && !W && i.len === b - p + 5) {
            set[(buf[b] & 7) | ((rex & 1) << 3)] = 'imm:' + buf.readUInt32LE(b + 1);
        } else if ((buf[b] === 0x31 || buf[b] === 0x33) && (buf[b + 1] >> 6) === 3 && ((buf[b + 1] >> 3) & 7) === (buf[b + 1] & 7) &&
                   ((rex >> 2) & 1) === (rex & 1)) {
            set[(buf[b + 1] & 7) | ((rex & 1) << 3)] = 'imm:0';
        }
        if (i.kind === 'call' || i.kind === 'icall') {
            CALLER_SAVED.forEach(function (r) { delete v[r]; });
            if (i.kind === 'call') v[0] = 'ret:' + i.to + '@' + p;
            return v;
        }
        if (i.store && i.mem && (i.mem.base === 4 || i.mem.base === 5) && !(o && slotKey(o) && buf[b] === 0x89 && W)) {
            /* another store to the frame: the slots it may overlap are unknown */
            Object.keys(v).forEach(function (k) {
                var m = /^s(\d+):(-?\d+)$/.exec(k);
                var d = m ? +m[2] : 0, n = i.mem.size || 64;
                if (m && +m[1] === i.mem.base && i.mem.disp < d + 8 && d < i.mem.disp + n) delete v[k];
            });
        }
        i.w.forEach(function (r) { delete v[r]; });
        Object.keys(set).forEach(function (r) { if (set[r] === undefined) delete v[r]; else v[r] = set[r]; });
        return v;
    }
    function succ(x) {
        var i = x.i, n = x.at + i.len, out = [];
        if (i.kind === 'exit' || i.kind === 'ijmp') return out;
        if (i.kind === 'jmp') return byAt[i.to] ? [i.to] : out;
        if (byAt[n]) out.push(n);
        if (i.kind === 'jcc' && byAt[i.to]) out.push(i.to);
        return out;
    }
    var start = {}, inState = {}, work = [fn.off], queued = {};
    ARGS.forEach(function (r) { start[r] = 'arg:' + r; });
    inState[fn.off] = start;
    queued[fn.off] = true;
    for (var guard = 0; work.length && guard < 200000; guard++) {
        var at = work.pop();
        queued[at] = false;
        var x = byAt[at], out = step(x, inState[at]);
        succ(x).forEach(function (n) {
            var old = inState[n], changed = false;
            if (!old) { inState[n] = out; changed = true; }
            else {
                var j = {};
                Object.keys(old).forEach(function (k) { if (out[k] === old[k]) j[k] = old[k]; else changed = true; });
                inState[n] = j;
            }
            if (changed && !queued[n]) { queued[n] = true; work.push(n); }
        });
    }
    var calls = [], reached = ins.filter(function (x) { return inState[x.at]; });
    reached.forEach(function (x) {
        var v = inState[x.at];
        if (x.i.kind === 'call' || x.i.kind === 'icall')
            calls.push({ at: x.at, to: x.i.kind === 'call' ? x.i.to : null, args: ARGS.map(function (r) { return v[r]; }) });
    });
    return { ins: reached, calls: calls, state: inState };
}

function leaOf(e) { var m = /^lea:(\d+)$/.exec(e || ''); return m ? +m[1] : null; }
function retOf(e) { var m = /^ret:(\d+)@(\d+)$/.exec(e || ''); return m ? { to: +m[1], at: +m[2] } : null; }

/* The functions holding a rip-relative lea of one of `offs`: [{ off, end }]. */
function funcsLoading(im, offs) {
    var refs = E.leaRefs(im, offs), out = [];
    Object.keys(refs).forEach(function (k) {
        refs[k].forEach(function (p) { var f = im.func(p); if (f && !out.some(function (g) { return g.off === f.off; })) out.push(f); });
    });
    return out;
}

/* ---- the PLT: which stub calls which imported function ------------------- */

function dynamic(im) {
    var buf = im.buf, d = im.dyn, t = {};
    if (!d) return null;
    for (var o = d.off; o + 16 <= d.off + d.size; o += 16) {
        var tag = buf.readUInt32LE(o), val = buf.readUInt32LE(o + 8);
        if (tag === 0 && buf.readUInt32LE(o + 4) === 0) break;
        if (buf.readUInt32LE(o + 4) === 0 && buf.readUInt32LE(o + 12) === 0) t[tag] = val;
    }
    return t;
}
/* The file offset of the PLT stub (`jmp [rip+slot]`) of the imported
 * function `name`, or null. */
function pltStub(im, name) {
    var buf = im.buf, t = dynamic(im);
    if (!t || !t[23] || !t[2] || !t[6] || !t[5]) return null;      /* DT_JMPREL, DT_PLTRELSZ, DT_SYMTAB, DT_STRTAB */
    var rel = im.off(t[23]), sym = im.off(t[6]), str = im.off(t[5]), slot = null;
    if (rel === null || sym === null || str === null) return null;
    for (var o = rel; o + 24 <= rel + t[2]; o += 24) {
        if (buf.readUInt32LE(o + 8) !== 7) continue;                 /* R_X86_64_JUMP_SLOT */
        var s = sym + buf.readUInt32LE(o + 12) * 24, n = str + buf.readUInt32LE(s);
        if (buf.toString('latin1', n, buf.indexOf(0, n)) === name) slot = buf.readUInt32LE(o);
    }
    if (slot === null) return null;
    var hits = [];
    for (var p = buf.indexOf(0xff, im.exec.off); p >= 0 && p + 6 <= im.exec.end; p = buf.indexOf(0xff, p + 1)) {
        if (buf[p + 1] !== 0x25) continue;
        var to = im.va(p + 6);
        if (to !== null && ((to + buf.readInt32LE(p + 2)) >>> 0) === slot) hits.push(p);
    }
    return hits.length === 1 ? hits[0] : null;
}

/* ---- the facts ----------------------------------------------------------- */

function fail(out, why) { out.reason = why; return out; }

/* AirPlayReceiverSessionSetNightMode: { s, dict, keycb, valcb, set, release,
 * true, false, started, queue, run, sync } or { err }. */
function sendOf(im, cf) {
    var hits = [];
    funcsLoading(im, cf.setNightMode).forEach(function (f) {
        var t = trace(im, f);
        if (!t) return;
        var made = t.calls.filter(function (c) {
            return c.args[0] === 'imm:0' && c.args[1] === 'imm:0' && leaOf(c.args[2]) !== null && leaOf(c.args[3]) !== null;
        });
        if (made.length !== 2 && on('send-dicts')) return;
        if (!made.length || made[0].to !== made[made.length - 1].to) return;
        var dict = made[0].to, top = 'ret:' + dict + '@' + made[0].at, params = made.length > 1 ? 'ret:' + dict + '@' + made[1].at : null;
        function isCf(e, list) { var a = leaOf(e); return a !== null && list.some(function (o) { return im.va(o) === a; }); }
        var typed = t.calls.filter(function (c) { return c.args[0] === top && isCf(c.args[1], cf.type) && isCf(c.args[2], cf.setNightMode); });
        if (typed.length !== 1 && (on('send-type') || !typed.length)) return;
        var set = typed[0].to;
        var nested = t.calls.filter(function (c) { return c.to === set && c.args[0] === top && isCf(c.args[1], cf.params) && (!params || c.args[2] === params); });
        if (nested.length !== 1 && on('send-params')) return;
        /* The mode's two boolean slots: the lea + load pairs before the set.
         * Which is true: the one a jcc's taken branch after `test` reaches
         * when that jcc is jne. */
        var slots = [];
        t.ins.forEach(function (x, k) {
            var b = t.ins[k + 1];
            if (!b || im.buf[x.at] !== 0x48 || im.buf[x.at + 1] !== 0x8d || im.buf[b.at] !== 0x48 || im.buf[b.at + 1] !== 0x8b) return;
            var o = operands(im.buf, x.at, 1), o2 = operands(im.buf, b.at, 1);
            if (o && o.rip && o2 && o2.base === o.reg && o2.reg === o.reg && o2.disp === 0) slots.push({ at: x.at, va: (im.va(x.at + x.i.len) + o.disp) >>> 0 });
        });
        if (slots.length !== 2 && on('send-bools')) return;
        var jne = t.ins.filter(function (x) { return x.i.kind === 'jcc' && (im.buf[x.at] === 0x75 || (im.buf[x.at] === 0x0f && im.buf[x.at + 1] === 0x85)); });
        var tr = slots.filter(function (s) { return jne.some(function (j) { return j.i.to === s.at; }); });
        if (tr.length !== 1 || slots.length < 2) return;
        var fa = slots.filter(function (s) { return s !== tr[0]; })[0];
        /* the started byte and the queue: cmp byte [s+started],0 ; mov rdi,[s+queue] ; lea rdx,[run] ; call sync */
        var started = null;
        t.ins.forEach(function (x) {
            var o = im.buf[x.at] === 0x41 || im.buf[x.at] === 0x80 ? operands(im.buf, x.at, 1) : null;
            if (o && o.op === 0x80 && (o.reg & 7) === 7 && o.base !== null && o.mod !== 3 && im.buf[x.at + x.i.len - 1] === 0 && t.state[x.at][o.base] === 'arg:7') started = o.disp;
        });
        var q = t.calls.filter(function (c) { return /^\[arg:7\+\d+\]$/.test(c.args[0] || '') && leaOf(c.args[2]) !== null; });
        if ((started === null || q.length !== 1) && on('send-queue')) return;
        if (started === null || !q.length) return;
        var run = im.off(leaOf(q[0].args[2]));
        if (run === null) return;
        hits.push({ s: f.off, dict: dict, keycb: leaOf(made[0].args[2]), valcb: leaOf(made[0].args[3]), set: set, release: null,
                    rel: { t: t, params: params }, true: tr[0].va, false: fa.va, started: started,
                    queue: +/^\[arg:7\+(\d+)\]$/.exec(q[0].args[0])[1], run: run, sync: q[0].to });
    });
    if (hits.length !== 1 && (on('send-once') || !hits.length))
        return { err: 'AirPlayReceiverSessionSetNightMode: ' + (hits.length ? hits.length + ' functions' : 'no function') + ' build the night mode command' };
    var h = hits[0];
    /* CFRelease: what params is handed to once set into the command */
    var rel = h.rel.t.calls.filter(function (c) { return h.rel.params && c.args[0] === h.rel.params && c.to !== h.set; });
    if (rel.length !== 1) return { err: 'AirPlayReceiverSessionSetNightMode: no release of its params' };
    h.release = rel[0].to;
    return h;
}

/* AirPlayReceiverSessionSendCommand: the file offset, or { err }. */
function commandOf(im, send) {
    var refs = E.leaRefs(im, [send.run])[send.run] || [], hits = [];
    refs.forEach(function (p) {
        var f = im.func(p);
        if (!f || f.off === send.s || hits.indexOf(f.off) >= 0) return;
        var t = trace(im, f);
        if (!t || !t.calls.length) return;
        var first = t.calls[0];
        if (first.to !== send.sync || first.args[0] !== '[arg:7+' + send.queue + ']' || leaOf(first.args[2]) !== im.va(send.run)) return;
        if (t.calls.some(function (c) { return c.to === send.dict; })) return;
        var checks = t.ins.some(function (x) {
            if (x.at >= first.at) return false;
            var o = im.buf[x.at] === 0x80 ? operands(im.buf, x.at, 1) : null;
            return o && (o.reg & 7) === 7 && o.base === 7 && o.disp === send.started && im.buf[x.at + x.i.len - 1] === 0;
        });
        /* the request, its completion and context go into the context it hands over */
        var stores = t.ins.filter(function (x) {
            var o = x.at < first.at && im.buf[x.at] === 0x48 && im.buf[x.at + 1] === 0x89 ? operands(im.buf, x.at, 1) : null;
            return o && o.base === 4 && (o.reg === 6 || o.reg === 2 || o.reg === 1);
        });
        if (checks && stores.length === 3) hits.push(f.off);
    });
    if (hits.length !== 1 && (on('command-once') || !hits.length))
        return { err: 'AirPlayReceiverSessionSendCommand: ' + (hits.length ? hits.length + ' functions' : 'no function') + ' send a request as it is' };
    return hits[0];
}

/* ICinemoCarPlay::SetNightMode and what it sends the mode through: { night,
 * impl, mutex, state, session, valid, mode } or { err }. */
function nightOf(im, send) {
    var buf = im.buf;
    /* the function taking the session's first word to send: mov rdi,[rdi] ; ... ; call send */
    var senders = im.callers(send.s).map(function (p) { return im.func(p); }).filter(function (f) {
        var t = f && trace(im, f);
        return t && t.calls.some(function (c) { return c.to === send.s && c.args[0] === '[arg:7+0]'; });
    }).map(function (f) { return f.off; });
    var lock = pltStub(im, 'pthread_mutex_lock');
    var log = E.leaRefs(im, findText(buf, NIGHT_LOG));
    var logged = [];
    Object.keys(log).forEach(function (k) { log[k].forEach(function (p) { var f = im.func(p); if (f && logged.indexOf(f.off) < 0) logged.push(f.off); }); });
    var hits = [];
    logged.forEach(function (pub) {
        var t = trace(im, { off: pub, end: im.func(pub).end });
        if (!t) return;
        t.calls.forEach(function (c) {
            var m = /^arg:7\+(\d+)$/.exec(c.args[0] || '');
            if (!m || c.to === null) return;
            var f = im.func(c.to), ti = f && f.off === c.to && trace(im, f);
            if (!ti) return;
            var r = implFacts(im, ti, senders, lock);
            if (r) hits.push({ night: pub, impl: +m[1], r: r });
        });
    });
    if (hits.length !== 1 && (on('night-once') || !hits.length))
        return { err: 'ICinemoCarPlay::SetNightMode: ' + (hits.length ? hits.length + ' functions' : 'no function') + ' log it and send the mode' };
    var h = hits[0];
    if (h.r.err) return h.r;
    if (h.impl <= 0 || h.impl > 0xfff8 || (h.impl & 7)) return on('night-impl') ? { err: 'ICinemoCarPlay::SetNightMode: its implementation at ' + hex(h.impl) } : h.r;
    return { night: h.night, impl: h.impl, mutex: h.r.mutex, state: h.r.state, session: h.r.session, valid: h.r.valid, mode: h.r.mode };
}

/* The implementation's fields, from its function's trace: { mutex, state,
 * session, valid, mode } or { err }, or null when it sends nothing. */
function implFacts(im, t, senders, lock) {
    var buf = im.buf, sends = t.calls.filter(function (c) { return senders.indexOf(c.to) >= 0; });
    if (sends.length !== 1) return null;
    var s = sends[0], m = /^\[arg:7\+(\d+)\]$/.exec(s.args[0] || '');
    var locks = t.calls.filter(function (c) { return c.to === lock && /^arg:7\+\d+$/.test(c.args[0] || '') && c.at < s.at; });
    /* the mutex held while it sends: the last one taken before */
    var held = locks.length ? locks[locks.length - 1] : null, mutex = held ? +/\+(\d+)$/.exec(held.args[0])[1] : null;
    if (mutex === null && on('night-lock'))
        return { err: 'ICinemoCarPlay::SetNightMode: no one mutex taken before it sends' };
    /* before the send: cmp dword [this+state],2 ; mov rdi,[this+session] ; cmp byte [this+valid],0 ; movzx esi,byte [this+mode] */
    var state = null, valid = null, md = null, before = t.ins.filter(function (x) { return x.at < s.at; });
    before.forEach(function (x) {
        var vals = t.state[x.at], o;
        var q = x.at, rex = (buf[q] & 0xf0) === 0x40 ? buf[q++] : 0;
        if (buf[q] === 0x83 && (o = operands(buf, x.at, 1)) && (o.reg & 7) === 7 && o.base !== null && vals[o.base] === 'arg:7' &&
            buf[x.at + x.i.len - 1] === 2 && !(rex & 8)) state = o.disp;
        if (buf[q] === 0x80 && (o = operands(buf, x.at, 1)) && (o.reg & 7) === 7 && o.base !== null && vals[o.base] === 'arg:7' &&
            buf[x.at + x.i.len - 1] === 0) valid = o.disp;
        if (buf[q] === 0x0f && buf[q + 1] === 0xb6 && (o = operands(buf, x.at, 2)) && o.reg === 6 && o.base !== null && vals[o.base] === 'arg:7') md = o.disp;
    });
    if (state === null && on('night-state')) return { err: 'ICinemoCarPlay::SetNightMode: no session state compared with 2 before it sends' };
    if (!m && on('night-session')) return { err: 'ICinemoCarPlay::SetNightMode: it sends through no session of its own' };
    if ((valid === null || md === null) && on('night-mode')) return { err: 'ICinemoCarPlay::SetNightMode: no mode and its valid byte read before it sends' };
    if (state === null || !m || valid === null || md === null) return { err: 'ICinemoCarPlay::SetNightMode: not as expected' };
    var session = +m[1];
    if (on('night-sender') && (mutex & 7 || session & 7 || state & 3 || mutex > 0xfff8 || session > 0xfff8 || state > 0xfffc || valid > 0xffff || md > 0xffff))
        return { err: 'ICinemoCarPlay::SetNightMode: fields out of range' };
    return { mutex: mutex === null ? 0 : mutex, state: state, session: session, valid: valid, mode: md };
}

/* The file offsets of the NUL-ended string `text`. */
function findText(buf, text) {
    var want = Buffer.from(text + '\0', 'latin1'), out = [];
    for (var at = buf.indexOf(want); at >= 0; at = buf.indexOf(want, at + 1)) if (at === 0 || buf[at - 1] === 0) out.push(at);
    return out;
}

/* AirPlayCopyServerInfo, its one call site and CFDictionaryGetValue: { info,
 * site, get } or { err }. */
function infoOf(im, cf, send) {
    var hits = [];
    funcsLoading(im, cf.displays).forEach(function (f) {
        var t = trace(im, f);
        if (!t) return;
        var made = t.calls.filter(function (c) { return c.to === send.dict && c.args[0] === 'imm:0' && c.args[1] === 'imm:0'; });
        if (!made.length) return;
        var top = 'ret:' + send.dict + '@' + made[0].at;
        function isCf(e, list) { var a = leaOf(e); return a !== null && list.some(function (o) { return im.va(o) === a; }); }
        var shown = t.calls.filter(function (c) { return c.to === send.set && c.args[0] === top && isCf(c.args[1], cf.displays) && retOf(c.args[2]); });
        if (!shown.length) return;
        /* its server's own values: get(<a field>, key), then set under that
         * key (the value, where paths meet, is the one got or a default) */
        var gets = [];
        t.calls.forEach(function (c, k) {
            if (c.to !== send.set || c.args[0] !== top || leaOf(c.args[1]) === null) return;
            var r = retOf(c.args[2]);
            var g = r ? t.calls.filter(function (d) { return d.at === r.at; })[0] : t.calls.slice(0, k).reverse().filter(function (d) {
                return d.args[1] === c.args[1];
            })[0];
            if (g && g.args[1] === c.args[1] && /^\[/.test(g.args[0] || '') && g.args[2] === undefined) gets.push(g.to);
        });
        hits.push({ f: f, gets: gets });
    });
    if (hits.length !== 1 && (on('info-once') || !hits.length))
        return { err: 'AirPlayCopyServerInfo: ' + (hits.length ? hits.length + ' functions' : 'no function') + ' make a dictionary with cf("displays")' };
    var h = hits[0], callers = im.callers(h.f.off), lea = E.leaRefs(im, [h.f.off])[h.f.off] || [];
    if ((callers.length !== 1 || lea.length) && on('info-caller'))
        return { err: 'AirPlayCopyServerInfo: ' + callers.length + ' call sites and ' + lea.length + ' other references, not one call' };
    if (!callers.length) return { err: 'AirPlayCopyServerInfo: no call site' };
    var gs = h.gets.filter(function (g, i, a) { return a.indexOf(g) === i; });
    if ((gs.length !== 1 || h.gets.length < 2) && on('get'))
        return { err: 'AirPlayCopyServerInfo: no one function its server\'s values are read with (' + gs.length + ')' };
    if (!gs.length) return { err: 'AirPlayCopyServerInfo: no CFDictionaryGetValue' };
    return { info: h.f.off, site: callers[0], get: gs[0] };
}

/* The calls, with their arguments' values, of every function holding a
 * `mov r32,imm32` of `imm`, that `want` keeps: [{ at, to, args }]. */
function callsNear(im, imm, want) {
    var buf = im.buf, b = Buffer.alloc(4), seen = {}, out = [];
    b.writeUInt32LE(imm >>> 0, 0);
    for (var p = buf.indexOf(b, im.exec.off); p > 0 && p < im.exec.end; p = buf.indexOf(b, p + 1)) {
        if (buf[p - 1] < 0xb8 || buf[p - 1] > 0xbf) continue;
        var f = im.func(p);
        if (!f || seen[f.off]) continue;
        seen[f.off] = true;
        var t = trace(im, f);
        if (t) t.calls.forEach(function (c) { if (want(c)) out.push(c); });
    }
    return out;
}

/* The one target the kept calls reach, or null. */
function oneTarget(calls) {
    var ts = calls.map(function (c) { return c.to; }).filter(function (v, i, a) { return a.indexOf(v) === i; });
    return ts.length === 1 ? ts[0] : null;
}

/* CFStringCreateWithCString: called with edi 0 and edx UTF8, rsi set. */
function cstrOf(im) {
    var ts = callsNear(im, UTF8, function (c) { return c.args[0] === 'imm:0' && c.args[2] === 'imm:' + UTF8 && c.args[3] === undefined && c.to !== null; });
    var t = oneTarget(ts);
    if ((t === null || ts.length < 3) && on('cstr')) return { err: 'CFStringCreateWithCString: ' + ts.length + ' calls, not of one function' };
    return t === null ? { err: 'CFStringCreateWithCString: not found' } : t;
}

/* CFStringGetCStringPtr: called with esi UTF8 and edx unset, and testing
 * esi against it itself. */
function cptrOf(im) {
    var ts = callsNear(im, UTF8, function (c) { return c.args[1] === 'imm:' + UTF8 && c.args[0] !== 'imm:0' && c.to !== null; });
    var buf = im.buf, cand = ts.map(function (c) { return c.to; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).filter(function (to) {
        var f = im.func(to), l = f && f.off === to ? linear(buf, to, Math.min(f.end, to + 0x40)) || [] : [];
        return l.some(function (x) { return x.at < to + 0x20 && buf[x.at] === 0x81 && buf[x.at + 1] === 0xfe && buf.readUInt32LE(x.at + 2) === UTF8; });
    });
    if (cand.length !== 1 && (on('cptr') || !cand.length)) return { err: 'CFStringGetCStringPtr: ' + cand.length + ' functions' };
    return cand[0];
}

/* CFDictionarySetInt64, CFArrayCreateMutable and its callbacks, from the
 * function setting a display's nightMode from a byte: { setint, array,
 * arraycb } or { err }. */
function setintOf(im, cf) {
    var buf = im.buf, hits = [];
    funcsLoading(im, cf.nightMode).forEach(function (f) {
        var t = trace(im, f);
        if (!t) return;
        t.ins.forEach(function (x, k) {
            var a = t.ins[k + 1], c = t.ins[k + 2];
            /* movzx edx,byte [r] ; lea rsi,[cf nightMode] ; call setint */
            if (!a || !c || buf[x.at] !== 0x0f || buf[x.at + 1] !== 0xb6 || c.i.kind !== 'call') return;
            var o = operands(buf, x.at, 2), la = operands(buf, a.at, 1);
            if (!o || o.reg !== 2 || buf[a.at + (buf[a.at] === 0x48 ? 1 : 0)] !== 0x8d || !la || !la.rip || la.reg !== 6) return;
            var target = (im.va(a.at + a.i.len) + la.disp) >>> 0;
            if (!cf.nightMode.some(function (o2) { return im.va(o2) === target; })) return;
            var arr = t.calls.filter(function (z) { return z.args[0] === 'imm:0' && z.args[1] === 'imm:0' && leaOf(z.args[2]) !== null && z.args[3] === undefined; });
            hits.push({ setint: c.i.to, arr: arr });
        });
    });
    if (hits.length !== 1 && (on('setint') || !hits.length)) return { err: 'CFDictionarySetInt64: ' + hits.length + ' functions set nightMode from a byte' };
    var a = hits[0].arr;
    if (a.length !== 1 && (on('array') || !a.length)) return { err: 'CFArrayCreateMutable: ' + a.length + ' arrays made where nightMode is set' };
    return { setint: hits[0].setint, array: a[0].to, arraycb: leaOf(a[0].args[2]) };
}

/* The function a call to `to` runs: `to` itself, or where the `jmp rel32`
 * it is goes. */
function through(im, to) {
    var i = X86.decode(im.buf, to, to + 5);
    return i && i.kind === 'jmp' && i.len === 5 && im.func(i.to) && im.func(i.to).off === i.to ? i.to : to;
}

/* CFArrayAppendValue: what a dictionary made with `dict` is handed to with
 * an array made with `array`, in one function, everywhere the same. */
function appendOf(im, send, arr) {
    var callers = im.callers(arr.array).map(function (p) { return im.func(p); }).filter(Boolean), seen = {}, ts = [];
    callers.forEach(function (f) {
        if (seen[f.off]) return;
        seen[f.off] = true;
        var t = trace(im, f);
        if (!t) return;
        t.calls.forEach(function (c) {
            var a = retOf(c.args[0]), d = retOf(c.args[1]);
            if (a && d && a.to === arr.array && d.to === send.dict) ts.push(through(im, c.to));
        });
    });
    var u = ts.filter(function (v, i, x) { return x.indexOf(v) === i; });
    if (u.length !== 1 && (on('append') || !u.length)) return { err: 'CFArrayAppendValue: ' + u.length + ' functions take a new dictionary into a new array' };
    return u[0];
}

/* The typed reads, from the function reading cf("streams"): { typed, count,
 * typedat, getint, arraytype, dicttype } or { err }. */
function typedOf(im, cf) {
    var hits = [];
    function isCf(e, list) { var a = leaOf(e); return a !== null && list.some(function (o) { return im.va(o) === a; }); }
    funcsLoading(im, cf.streams).forEach(function (f) {
        var t = trace(im, f);
        if (!t) return;
        t.calls.forEach(function (c) {
            var tid = retOf(c.args[2]);
            if (!isCf(c.args[1], cf.streams) || !tid) return;
            var arr = 'ret:' + c.to + '@' + c.at;
            var count = t.calls.filter(function (z) { return z.at > c.at && z.args[0] === arr && z.args[1] === undefined; });
            var at = t.calls.filter(function (z) { return z.at > c.at && z.args[0] === arr && retOf(z.args[2]) && z.to !== c.to; });
            if (!count.length || !at.length) return;
            var entry = 'ret:' + at[0].to + '@' + at[0].at;
            var gi = t.calls.filter(function (z) { return z.args[0] === entry && isCf(z.args[1], cf.type) && z.args[2] === 'imm:0'; });
            if (!gi.length) return;
            hits.push({ typed: c.to, count: count[0].to, typedat: at[0].to, getint: gi[0].to, arraytype: tid.to, dicttype: retOf(at[0].args[2]).to });
        });
    });
    var key = function (h) { return [h.typed, h.count, h.typedat, h.getint, h.arraytype, h.dicttype].join(','); };
    var u = hits.map(key).filter(function (v, i, a) { return a.indexOf(v) === i; });
    if (u.length !== 1 && (on('typed') || !u.length)) return { err: 'typed reads: ' + u.length + ' sets found where cf("streams") is read' };
    var h = hits.filter(function (x) { return key(x) === u[0]; })[0];
    if (h.arraytype === h.dicttype && on('typed-loop')) return { err: 'typed reads: one type id for the array and its entries' };
    return h;
}

/* { ok, reason, buildId, facts }. opts.off: the CHECKS not to make. */
function lib(buf, opts) {
    off = {};
    ((opts && opts.off) || []).forEach(function (c) { if (CHECKS.indexOf(c) < 0) throw new Error('no check ' + c); off[c] = true; });
    var elf = E.parseElf(buf), out = { ok: false, buildId: null };
    if (!elf.load) return fail(out, elf.reason);
    out.buildId = E.noteBuildId(buf, elf.notes);
    var im = new E.Image(buf, elf);
    if (!im.starts.length) return fail(out, 'no function table');
    var head = cfHeader(buf);
    if (!head && on('cf-header')) return fail(out, 'no constant strings of one header');
    if (!head) return fail(out, 'no constant strings');
    var cf = {};
    ['setNightMode', 'type', 'params', 'nightMode', 'displays', 'streams'].forEach(function (n) { cf[n] = cfStrings(buf, head, n); });
    var missing = Object.keys(cf).filter(function (n) { return !cf[n].length; });
    if (missing.length) return fail(out, 'no constant string ' + missing.join(', '));
    var send = sendOf(im, cf);
    if (send.err) return fail(out, send.err);
    var command = commandOf(im, send);
    if (command.err) return fail(out, command.err);
    var night = nightOf(im, send);
    if (night.err) return fail(out, night.err);
    var info = infoOf(im, cf, send);
    if (info.err) return fail(out, info.err);
    var cstr = cstrOf(im);
    if (cstr.err) return fail(out, cstr.err);
    var cptr = cptrOf(im);
    if (cptr.err) return fail(out, cptr.err);
    var arr = setintOf(im, cf);
    if (arr.err) return fail(out, arr.err);
    var append = appendOf(im, send, arr);
    if (append.err) return fail(out, append.err);
    var typed = typedOf(im, cf);
    if (typed.err) return fail(out, typed.err);
    var va = function (o) { return im.va(o); };
    var f = {
        night: va(night.night), impl: night.impl, mutex: night.mutex, state: night.state, session: night.session, valid: night.valid, mode: night.mode,
        command: va(command), dict: va(send.dict), keycb: send.keycb, valcb: send.valcb, set: va(send.set), release: va(send.release),
        true: send.true, false: send.false, info: va(info.info), site: va(info.site), get: va(info.get), cstr: va(cstr), cptr: va(cptr),
        setint: va(arr.setint), array: va(arr.array), arraycb: arr.arraycb, append: va(append), typed: va(typed.typed), count: va(typed.count),
        typedat: va(typed.typedat), getint: va(typed.getint), arraytype: va(typed.arraytype), dicttype: va(typed.dicttype),
    };
    var bad = FACTS.filter(function (k) { return typeof f[k] !== 'number' || f[k] === null || isNaN(f[k]); });
    if (bad.length) return fail(out, 'not placed: ' + bad.join(', '));
    out.ok = true;
    out.facts = f;
    return out;
}

module.exports = { lib: lib, CHECKS: CHECKS, FACTS: FACTS, FIELDS: FIELDS };
