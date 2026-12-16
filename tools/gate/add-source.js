#!/usr/bin/env node
'use strict';
/*
 * Adds a car's personal LiveCockpit source (its catalog address) to the car's MGU Store over SSH,
 * so nobody has to type the address on the iDrive.
 *
 *   node tools/gate/add-source.js <CODE | VIN> [--host 169.254.68.60] [--identity <key>] [--print]
 *
 * It works out the catalog address as gate.js catalog-url does (needs the pepper: env CATALOG_PEPPER
 * or ~/livecockpit-private/catalog-pepper.txt), then runs a small Node script on the head unit as
 * root. That script reads the MGU updater's secret from the Store's data folder
 * (<oap>/oap_<uid>/data/updater-secret, written at each updater start) and sends
 * {"op":"source-add","type":"https","url":...} to /dev/shm/mgu-updater/updater.sock - the request the
 * Store's own "Add source" sends (mgu-store native/mgu-updater/README.md, "The socket"). The updater
 * then reads the source, so LiveCockpit shows up in the Store right away.
 *
 * --print: only print the address and a command to paste into an SSH session on the car.
 * Adding a source that is already there is harmless (the updater answers with its state).
 */
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const gate = require(path.join(ROOT, 'apps', 'livecockpit', 'vehicle_gate.js'));
const keys = require(path.join(ROOT, 'tools', 'pages', 'catalog_keys.js'));
const REPO = process.env.LIVECOCKPIT_REPO || 'skillZeeZ/livecockpit';
const PRIVATE_DIR = process.env.LIVECOCKPIT_PRIVATE || path.join(os.homedir(), 'livecockpit-private');
const DEFAULT_HOST = '169.254.68.60';
const DEFAULT_KEY = 'C:/Users/Abdu/Desktop/MGU-SSH/data/assets/05_SSH_ROOT_KEY.pem';

/* Runs on the head unit (its Node), last argument = the catalog address. Old-Node safe.
 * A copy (base64) is in the booking admin (vectratech-mobility.github.de terminbuchung/admin.js, LC_ADD_B64): keep both in step. */
const ON_CAR = [
    "var fs = require('fs'), net = require('net'), url = process.argv[process.argv.length - 1], OAP = '/var/opt/public/oap', SOCK = '/dev/shm/mgu-updater/updater.sock', secret = '';",
    "if (process.platform !== 'linux') { console.log('FEHLER: Das ist der PC, nicht das Auto. Zuerst per SSH auf die Headunit (ssh -i <Schluessel> root@<MGU-IP>), dann diese Zeile DORT einfuegen.'); process.exit(6); }",
    "if (!fs.existsSync(OAP)) { console.log('FEHLER: Das ist keine iDrive-Headunit (kein ' + OAP + '). Per SSH auf der richtigen IP (MGU IP aus dem SSH-Freischalten)?'); process.exit(6); }",
    "try { fs.readdirSync(OAP).forEach(function (d) { if (secret) return; try { secret = fs.readFileSync(OAP + '/' + d + '/data/updater-secret', 'utf8').trim(); } catch (e) {} }); } catch (e) {}",
    "if (!secret) { try { secret = fs.readFileSync('/run/mgu-updater/web-secret', 'utf8').trim(); } catch (e) {} }",
    "if (!secret) { console.log(fs.existsSync(SOCK) ? 'FEHLER: Der MGU-Store-Updater laeuft, hat dem Store aber noch keinen Schluessel gegeben (updater-secret fehlt). Headunit neu starten, dann nochmal.' : 'FEHLER: Der MGU-Store-Updater laeuft nicht. Ist der MGU Store installiert? Nach first-install die Headunit neu starten, dann nochmal.'); process.exit(2); }",
    "var s = net.createConnection(SOCK), buf = '';",
    "var t = setTimeout(function () { console.log('FEHLER: der MGU Store antwortet nicht'); process.exit(3); }, 30000);",
    "s.on('error', function (e) { console.log('FEHLER: ' + e.message); process.exit(4); });",
    "s.on('connect', function () { s.write(JSON.stringify({ op: 'source-add', type: 'https', url: url, secret: secret, rid: 'lc-add' }) + '\\n'); });",
    "s.on('data', function (d) { buf += d; var i; while ((i = buf.indexOf('\\n')) >= 0) { var line = buf.slice(0, i), m = null; buf = buf.slice(i + 1);",
    "  try { m = JSON.parse(line); } catch (e) { continue; } if (!m || m.rid !== 'lc-add') continue; clearTimeout(t);",
    "  if (m.type === 'error') { var why = String(m.error || 'abgelehnt'); console.log(/already|exists|schon/i.test(why) ? 'OK: die Quelle ist schon eingetragen' : 'FEHLER: ' + why); process.exit(/already|exists|schon/i.test(why) ? 0 : 5); }",
    "  var src = (m.sources || []).filter(function (x) { return x && (x.url === url || x.label === url); })[0];",
    "  console.log('OK: Quelle eingetragen' + (src ? ' (' + src.id + ')' : '') + ' - der Store liest sie jetzt ein'); process.exit(0); } });",
].join('\n');

function pasteLine(url) {
    // the head unit's busybox shell takes at most ~1000 characters per input line (a longer paste is cut and leaves an open quote),
    // so the base64 is split into lines of 600 joined with '+ inside the double-quoted script
    const b64 = Buffer.from(ON_CAR).toString('base64').match(/.{1,600}/g).join("'+\n'");
    return `node -e "eval(Buffer.from('${b64}','base64').toString())" '${url}'`;
}

function die(msg) { process.stderr.write(msg + '\n'); process.exit(1); }

function readPepper() {
    if (process.env.CATALOG_PEPPER) return process.env.CATALOG_PEPPER.trim();
    try { return fs.readFileSync(path.join(PRIVATE_DIR, 'catalog-pepper.txt'), 'utf8').trim(); } catch (e) { return die('no CATALOG_PEPPER (env) and no ' + path.join(PRIVATE_DIR, 'catalog-pepper.txt')); }
}

function catalogFor(arg) {
    const isVin = String(arg || '').replace(/[^0-9A-Za-z]/g, '').length === 17;
    const code = isVin ? gate.codeFromVin(arg) : gate.normalizeCode(arg);
    if (!code) die('neither an approval code nor a VIN: ' + arg);
    return { code, url: keys.catalogUrl(REPO, keys.catalogKey(readPepper(), code)) };
}

function main() {
    const args = process.argv.slice(2);
    const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args.splice(i, 2)[1] : def; };
    const host = opt('--host', DEFAULT_HOST);
    const identity = opt('--identity', DEFAULT_KEY);
    const print = args.indexOf('--print') >= 0;
    const target = args.filter((a) => !a.startsWith('--'))[0];
    if (!target) die('usage: node tools/gate/add-source.js <CODE | VIN> [--host <MGU IP>] [--identity <key>] [--print]');
    const { code, url } = catalogFor(target);
    process.stdout.write('Fahrzeug ' + gate.formatCode(code) + '\nQuelle  ' + url + '\n');
    if (print) {
        // one line for an SSH session on the car: the script as base64, decoded by the car's own Node (no base64 tool needed)
        process.stdout.write('\n1) Am PC per SSH auf die Headunit:\nssh -i "' + identity + '" root@' + host +
            '\n\n2) Wenn die Eingabe root@...# zeigt, DORT einfügen (nicht in PowerShell am PC):\n' + pasteLine(url) + '\n');
        return;
    }
    const r = childProcess.spawnSync('ssh', ['-i', identity, '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new',
        'root@' + host, "node - '" + url + "'"], { input: ON_CAR, encoding: 'utf8' });
    if (r.error) die('ssh: ' + r.error.message);
    process.stdout.write((r.stdout || '') + (r.status ? (r.stderr || '') : ''));
    process.exit(r.status || 0);
}

main();
