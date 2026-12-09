/* COCKPIT_LOGS: LiveCockpit's "Send logs" ({"cmd":"cockpit-logs"} on patchd's socket, group tm_oap_app).
 * patchd (root) runs waze-on-cluster's own collect-logs.sh (its tools, cluster-render, carplay, patchd; scrubbed
 * by logs_extra.js), adds what LiveCockpit needs beside it (the log files of the apps it works with, the
 * cockpit-fullview journal, the previous boot's journal of the tools, the installed versions, LiveCockpit's
 * settings for the map), scrubs those the same way and answers with one .tar.gz in base64:
 *   {"ev":"cockpit-logs-reply","ok":true,"name":"lc-logs-<UTC>.tar.gz","size":n,"data":"<base64>"}
 *   {"ev":"cockpit-logs-reply","ok":false,"reason":"..."}
 * One at a time, at most one every COCKPIT_LOGS_GAP_MS. Inserted by LiveCockpit's native/fullview-patch.js. */
var COCKPIT_LOGS_MAX = 12 * 1024 * 1024;
var COCKPIT_LOGS_GAP_MS = 30000;
var COCKPIT_LOGS_APPS = /^(livecockpit|robertn_waze_cluster|mgu[-_]store|mgu[-_]uplink)\.log(\.1)?$/;
var COCKPIT_OAP_ROOT = '/var/opt/public/oap';
var cockpitLogsRunning = false, cockpitLogsLast = 0;
function cockpitLogsCmd(sock) {
    function no(why) { reply(sock, { ev: 'cockpit-logs-reply', ok: false, reason: why }); }
    if (cockpitLogsRunning) { no('busy'); return; }
    if (Date.now() - cockpitLogsLast < COCKPIT_LOGS_GAP_MS) { no('too soon'); return; }
    cockpitLogsRunning = true;
    cockpitLogsLast = Date.now();
    var here = __dirname;
    var stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    var base = '/tmp/lc-logs-' + process.pid + '-' + Date.now(), raw = path.join(base, 'raw'), name = 'lc-logs-' + stamp;
    var out = path.join(base, name);
    function done(err, buf) {
        cockpitLogsRunning = false;
        cp.execFile('rm', ['-rf', base], function () {});
        if (err) { log('LiveCockpit logs: ' + err); no(String(err)); return; }
        log('LiveCockpit logs: ' + buf.length + ' bytes');
        reply(sock, { ev: 'cockpit-logs-reply', ok: true, name: name + '.tar.gz', size: buf.length, data: buf.toString('base64') });
    }
    function run(file, args, ms, cb) {
        cp.execFile(file, args, { timeout: ms, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, function (err, stdout) { cb(err, stdout || ''); });
    }
    function put(n, text) { try { fs.writeFileSync(path.join(raw, n), text, { mode: 384 }); } catch (e) { /* left out */ } }
    try {
        fs.mkdirSync(base, 448);
        fs.mkdirSync(raw, 448);
        fs.mkdirSync(out, 448);
    } catch (e) { done(e.message); return; }

    /* the apps' own log files (only those LiveCockpit works with) */
    var apps = [];
    try {
        fs.readdirSync(COCKPIT_OAP_ROOT).forEach(function (d) {
            var dd = path.join(COCKPIT_OAP_ROOT, d, 'data');
            try {
                fs.readdirSync(dd).forEach(function (f) {
                    if (!COCKPIT_LOGS_APPS.test(f)) return;
                    try { fs.writeFileSync(path.join(raw, 'app-' + f.replace(/\.log/, '') + '.log'), fs.readFileSync(path.join(dd, f)), { mode: 384 }); apps.push(d + '/' + f); } catch (e) { /* left out */ }
                });
            } catch (e) { /* no data folder */ }
        });
    } catch (e) { /* no OAP folder */ }
    var files = ['/var/opt/waze-on-cluster/livecockpit-safe', '/var/opt/waze-on-cluster/features.conf',
        '/var/opt/waze-on-cluster/livecockpit-map-only', '/var/opt/cluster-render/cluster-render.local.conf'];
    var info = 'apps: ' + (apps.join(', ') || 'none') + '\n';
    files.forEach(function (f) {
        try { info += '\n== ' + f + '\n' + fs.readFileSync(f, 'utf8'); } catch (e) { info += '\n== ' + f + ': ' + (e.code || e.message) + '\n'; }
    });
    ['cluster-render', 'waze-on-cluster', 'cockpit-fullview', 'mgu-store', 'mgu-deploy'].forEach(function (c) {
        try { info += '\n== ' + c + ' ' + JSON.parse(fs.readFileSync('/var/opt/' + c + '/current/component.json', 'utf8')).version + '\n'; } catch (e) { /* not installed */ }
    });
    put('lc-info.txt', info);

    var steps = [
        function (next) {
            run('journalctl', ['-b', '-o', 'short-precise', '--no-pager', '-n', '4000', '-u', 'cockpit-fullview*', '-u', 'mgu-*'], 30000, function (e, t) { put('journal-cockpit-mgu.txt', t); next(); });
        },
        function (next) {
            run('journalctl', ['-b', '-1', '-o', 'short-precise', '--no-pager', '-n', '6000', '-u', 'cluster-render', '-u', 'waze-on-cluster*', '-u', 'carplay.service', '-u', 'cockpit-fullview*'], 30000, function (e, t) { put('journal-previous-boot.txt', t); next(); });
        },
        function (next) {
            run('sh', [path.join(here, 'collect-logs.sh'), '-o', base], 150000, function (e, t) {
                var arch = String(t).trim().split('\n').pop();
                if (!e && arch && fs.existsSync(arch)) { try { fs.renameSync(arch, path.join(out, 'woc-logs.tar.gz')); } catch (e2) { /* left out */ } }
                else put('collect-logs-failed.txt', String(e && e.message || 'no archive') + '\n' + t);
                next();
            });
        },
        function (next) {
            run(process.execPath, [path.join(here, 'logs_extra.js'), 'scrub', raw, out], 120000, function () { next(); });
        },
        function () {
            run('tar', ['-czf', path.join(base, 'bundle.tar.gz'), '-C', base, name], 60000, function (e) {
                if (e) { done('tar: ' + e.message); return; }
                var buf;
                try { buf = fs.readFileSync(path.join(base, 'bundle.tar.gz')); } catch (e2) { done(e2.message); return; }
                if (buf.length > COCKPIT_LOGS_MAX) { done('too large (' + buf.length + ' bytes)'); return; }
                done(null, buf);
            });
        }
    ];
    var i = 0;
    (function next() { var f = steps[i++]; if (f) f(next); })();
}
/* COCKPIT_LOGS_END */
