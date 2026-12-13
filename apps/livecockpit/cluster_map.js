'use strict';
// Turn the CarPlay map in the instrument cluster fully off / on.
//
// LiveCockpit's own "map host mode = native" only releases the cluster-render panel host; the SMALL
// stock Apple-CarPlay map keeps showing because waze-on-cluster still ungates CarPlay's second
// display. To remove it entirely we tell waze-on-cluster's patchd (root) to revert the CarPlay
// patch ({"cmd":"revert"}) - CarPlay then runs stock on the centre screen with no cluster stream at
// all. {"cmd":"apply","panel":"high"} re-arms the FullView patch and the map comes back. Both are
// the exact operations patchd's own "Patch" button uses; applying/reverting restarts CarPlay once
// (the phone reconnects), so we only send a command when the state must actually change.
//
// Persistence: boot recovery re-arms the CarPlay patch at every head-unit start, so when the user
// wants the map OFF we must re-send "revert" on each start; we remember whether WE last turned it
// off (STATE_FILE) so that "map on" only re-applies the patch when we were the ones who reverted it,
// never disturbing a car that never used this toggle.
const net = require('net');
const fs = require('fs');
const path = require('path');

const SOCK = process.env.WOC_PATCH_SOCK || '/dev/shm/waze-on-cluster/patch.sock';
const STATE_FILE = 'cluster-map.json';
const SETTLE_MS = 1500;      // let a rapid toggle settle before touching the shared CarPlay patch
const GRACE_MS = 2500;       // no "refused" within this of the write => taken (apply/revert stream status, not a tidy reply)
const RETRY_MS = 20000;
const MAX_TRIES = 4;

class ClusterMap {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info() {}, warn() {} };
        this.sock = o.sock || SOCK;
        this.file = o.dataDir ? path.join(o.dataDir, STATE_FILE) : null;
        this.settleMs = typeof o.settleMs === 'number' ? o.settleMs : SETTLE_MS;
        this.retryMs = typeof o.retryMs === 'number' ? o.retryMs : RETRY_MS;
        this._want = null;          // desired: true = map off (reverted), false = map on (applied)
        this._everReverted = false; // did WE turn it off and not yet turn it back on
        this.state = 'idle';        // idle | waiting | sending | done | failed
        this.reason = '';
        this._timer = null;
        this._tries = 0;
        this._stopped = false;
        try {
            if (this.file) {
                const st = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                this._everReverted = st && st.off === true;
            }
        } catch (e) { /* first run */ }
    }

    status() { return { want: this._want, everReverted: this._everReverted, state: this.state, reason: this.reason }; }

    // off: true = remove the cluster map, false = allow it. immediate: no settle delay (startup sync).
    request(off, immediate) {
        off = !!off;
        if (this._stopped) return;
        // Want the map ON and we never turned it off: leave the installed patch untouched.
        if (!off && !this._everReverted) { this._want = false; return; }
        if (off === this._want && this.state !== 'failed' && this.state !== 'idle') return;
        // Map OFF is re-asserted every start (boot recovery re-arms the patch), so always (re)send it.
        this._want = off;
        this._tries = 0;
        this.state = 'waiting';
        this.reason = '';
        this._schedule(immediate ? 0 : this.settleMs);
    }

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

    _persist() {
        if (!this.file) return;
        try {
            fs.writeFileSync(this.file + '.tmp', JSON.stringify({ off: this._everReverted }) + '\n', { mode: 0o644 });
            fs.renameSync(this.file + '.tmp', this.file);
        } catch (e) { this.log.warn('cluster-map: state not saved: ' + (e.message || e)); }
    }

    _send() {
        if (this._stopped || this._want === null) return;
        const off = this._want;
        const cmd = off ? { cmd: 'revert' } : { cmd: 'apply', panel: 'high' };
        this.state = 'sending';
        this._tries++;
        let done = false;
        let buf = '';
        const s = net.connect(this.sock);
        const finish = (ok, why) => {
            if (done) return;
            done = true;
            clearTimeout(grace);
            clearTimeout(hard);
            try { s.destroy(); } catch (e) { /* ignore */ }
            if (off !== this._want) return;   // changed meanwhile; the newer one is scheduled
            if (ok) {
                this.state = 'done';
                this.reason = '';
                this._everReverted = off;
                this._persist();
                this.log.info('cluster map ' + (off ? 'off (CarPlay reverted)' : 'on (CarPlay FullView re-applied)') + ' (CarPlay restarts)');
                return;
            }
            this.reason = String(why || 'no reply');
            if (this._tries < MAX_TRIES && !this._stopped) {
                this.state = 'waiting';
                this._schedule(this.retryMs);
            } else {
                this.state = 'failed';
                this.log.warn('cluster map ' + (off ? 'off' : 'on') + ' not set: ' + this.reason);
            }
        };
        // apply/revert do not send a single tidy ack (patchd streams status); treat "no refusal within
        // GRACE_MS of a successful write" as taken, and fail only on an explicit refusal or a socket error.
        const hard = setTimeout(() => finish(false, 'patchd did not accept the connection'), GRACE_MS + 8000);
        let grace = null;
        s.setEncoding('utf8');
        s.on('connect', () => {
            s.write(JSON.stringify(cmd) + '\n');
            grace = setTimeout(() => finish(true), GRACE_MS);
            if (grace && typeof grace.unref === 'function') grace.unref();
        });
        s.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let m = null;
                try { m = JSON.parse(line); } catch (e) { continue; }
                if (m && m.ev === 'refused' && (m.cmd === cmd.cmd)) { finish(false, m.reason || 'refused'); return; }
            }
        });
        s.on('error', (e) => finish(false, e.code === 'ENOENT' ? 'waze-on-cluster not installed or too old' : (e.code || e.message)));
        s.on('close', () => { if (!done && grace === null) finish(false, 'patchd closed the connection'); });
    }
}

module.exports = { ClusterMap };
