'use strict';
// Where Apple Maps and Google Maps put their turn card and ETA pill in FullView.
//
// CarPlay apps place both at the leading or trailing edge of the safe area the head unit reports
// (centre of the area at or left of x=816: leading/left edge, right of it: trailing/right edge), and they need
// an area about 800 px wide for the pill (Apple) or anything at all (Google). So the menu offers fixed places
// rather than free X/Y. waze-on-cluster's patchd (root) owns the CarPlay patch: LiveCockpit sends
// {"cmd":"cockpit-safe","value":"WxH+X+Y"} on its socket; patchd keeps the value and, with FullView on, plans the
// patch again, which restarts CarPlay once (the phone reconnects).
const net = require('net');

const SOCK = process.env.WOC_PATCH_SOCK || '/dev/shm/waze-on-cluster/patch.sock';
// [w, h, x, y] in the 1632x720 frame; the visible centre is x=816
const PRESETS = {
    left: [800, 430, 416, 138],
    right: [800, 430, 417, 138],
    center: [560, 488, 536, 118],
};
const HEIGHTS = { higher2: -60, higher: -30, default: 0, lower: 30, lower2: 60 };
const SETTLE_MS = 4000;      // wait for the last menu change before CarPlay is restarted
const REPLY_MS = 10000;
const RETRY_MS = 20000;
const MAX_TRIES = 6;

function safeAreaFor(pos, height, nx, ny) {
    const p = PRESETS[pos] || PRESETS.left;
    const dy = Object.prototype.hasOwnProperty.call(HEIGHTS, height) ? HEIGHTS[height] : 0;
    const ox = Math.round(Number(nx) || 0);
    const oy = Math.round(Number(ny) || 0);
    // Free nudge on top of the preset: the phone snaps its card/pill to the leading or trailing
    // edge of this area, so shifting the area shifts where Apple/Google/Waze draw the turn card.
    const x = Math.max(0, Math.min(1632 - p[0], p[2] + ox));
    const y = Math.max(0, Math.min(720 - p[1], p[3] + dy + oy));
    return p[0] + 'x' + p[1] + '+' + x + '+' + y;
}

class CarplaySafeArea {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info() {}, warn() {} };
        this.sock = o.sock || SOCK;
        this.settleMs = typeof o.settleMs === 'number' ? o.settleMs : SETTLE_MS;
        this.retryMs = typeof o.retryMs === 'number' ? o.retryMs : RETRY_MS;
        this.wanted = null;
        this.state = 'idle';   // idle | waiting | sending | applied | saved | failed
        this.reason = '';
        this._timer = null;
        this._tries = 0;
        this._stopped = false;
    }

    // value from the settings; immediate: the first sync after start (no settle delay)
    request(pos, height, nx, ny, immediate) {
        const v = safeAreaFor(pos, height, nx, ny);
        if (v === this.wanted && this.state !== 'failed') return v;
        this.wanted = v;
        this._tries = 0;
        this.state = 'waiting';
        this.reason = '';
        this._schedule(immediate ? 0 : this.settleMs);
        return v;
    }

    status() { return { value: this.wanted, state: this.state, reason: this.reason }; }

    stop() {
        this._stopped = true;
        if (this._timer) clearTimeout(this._timer);
        this._timer = null;
    }

    _schedule(ms) {
        if (this._timer) clearTimeout(this._timer);
        this._timer = setTimeout(() => { this._timer = null; this._send(); }, ms);
        if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    }

    _send() {
        if (this._stopped || !this.wanted) return;
        const value = this.wanted;
        this.state = 'sending';
        this._tries++;
        let buf = '';
        let done = false;
        const s = net.connect(this.sock);
        const finish = (ok, reapply, why) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            try { s.destroy(); } catch (e) { /* ignore */ }
            if (value !== this.wanted) return;   // changed meanwhile: that one is scheduled
            if (ok) {
                this.state = reapply ? 'applied' : 'saved';
                this.reason = '';
                this.log.info('CarPlay safe area ' + value + (reapply ? ' (CarPlay restarts)' : ''));
                return;
            }
            this.reason = String(why || 'no reply');
            if (this._tries < MAX_TRIES && !this._stopped) {
                this.state = 'waiting';
                this._schedule(this.retryMs);
            } else {
                this.state = 'failed';
                this.log.warn('CarPlay safe area ' + value + ' not set: ' + this.reason);
            }
        };
        const t = setTimeout(() => finish(false, false, 'patchd did not answer'), REPLY_MS);
        s.setEncoding('utf8');
        s.on('connect', () => { s.write(JSON.stringify({ cmd: 'cockpit-safe', value }) + '\n'); });
        s.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let m = null;
                try { m = JSON.parse(line); } catch (e) { continue; }
                if (!m) continue;
                if (m.ev === 'cockpit-safe-reply') { finish(m.ok === true, m.reapply === true, m.reason); return; }
                if (m.ev === 'refused' && m.cmd === 'apply') { finish(false, false, m.reason || 'refused'); return; }
            }
        });
        s.on('error', (e) => finish(false, false, e.code === 'ENOENT' ? 'waze-on-cluster not installed or too old' : (e.code || e.message)));
        s.on('close', () => finish(false, false, 'patchd closed the connection'));
    }
}

module.exports = { CarplaySafeArea, safeAreaFor, PRESETS, HEIGHTS };
