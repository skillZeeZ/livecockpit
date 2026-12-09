'use strict';
// Are the tools LiveCockpit's FullView needs the ones from LiveCockpit's catalog?
//
// MGU Store: an installed tool belongs to the source it came from, and only that source updates it. A car that
// had "Maps on cluster" from robertnisipeanu/idrive-apps keeps that source's cluster-render / waze-on-cluster,
// which lack LiveCockpit's patches (no 1632x720 FullView, no safe-area or log commands). LiveCockpit's builds of
// them carry versions 2.x; upstream's are 0.x. The cure needs no uninstall: remove that other source in the
// Store (the apps stay), then LiveCockpit's catalog updates them in place.
const fs = require('fs');

const TOOLS = [
    { id: 'cluster-render', file: '/var/opt/cluster-render/current/component.json' },
    { id: 'waze-on-cluster', file: '/var/opt/waze-on-cluster/current/component.json' },
];
const CHECK_MS = 60000;

function majorOf(v) {
    const m = /^(\d+)\./.exec(String(v || ''));
    return m ? Number(m[1]) : null;
}

class InstallCheck {
    constructor(opts) {
        const o = opts || {};
        this.tools = o.tools || TOOLS;
        this.readFile = o.readFile || ((f) => fs.readFileSync(f, 'utf8'));
        this._at = -Infinity;
        this._last = { ok: true, foreign: [], missing: [] };
    }

    // { ok, foreign: [{id, version}], missing: [id] }; missing tools are not an error here (no FullView chosen)
    status(now) {
        const t = typeof now === 'number' ? now : Date.now();
        if (t - this._at < CHECK_MS) return this._last;
        this._at = t;
        const foreign = [];
        const missing = [];
        this.tools.forEach((tool) => {
            let v = null;
            try { v = JSON.parse(this.readFile(tool.file)).version; } catch (e) { missing.push(tool.id); return; }
            const major = majorOf(v);
            if (major === null || major < 2) foreign.push({ id: tool.id, version: String(v) });
        });
        this._last = { ok: foreign.length === 0, foreign, missing };
        return this._last;
    }
}

module.exports = { InstallCheck, majorOf };
