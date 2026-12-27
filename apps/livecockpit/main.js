'use strict';
/**
 * main.js - Cluster+ entry point for BMW iDrive 7 (MGU OAP).
 *
 * Uses BMW's native full-screen-width RHMI list (`LT_State_Wide`):
 *   - MAIN: native switches, dropdowns, live status summary, and a button to open Diagnostics.
 *   - DIAG: native full-width Live Telemetry & Diagnostics view to inspect live sensors & UDS reads.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const mgu = require('./kit/mgu');
const fontsMod = require('./kit/fonts');
const { t: tr, getLanguage, setLanguage } = require('./kit/i18n');
const { installStockBmwFonts, getFontStatus } = require('./bmw_font');
const { SignalHub } = require('./signals');
const { EfficiencyTracker, TripEdrive } = require('./efficiency');
const { RefuelAverage } = require('./refuel_avg');
const { CarplaySafeArea } = require('./carplay_safe');
const { ClusterMap } = require('./cluster_map');
const { BmwNavPriority } = require('./bmw_nav_priority');
const fs = require('fs');
const path = require('path');
const { VehicleProfile } = require('./vehicle_profile');
const { OverlayRenderer } = require('./overlay_renderer');
const { formatTemp, formatSpeed } = require('./units');
const { VehicleGate, uplinkLookup } = require('./vehicle_gate');
const { LogSender } = require('./log_sender');
const { InstallCheck } = require('./install_check');
const logUploadKey = require('./log_upload_key');
const gateKey = require('./gate_key');
let gateBundled = null;
try { gateBundled = require('./gate_allowlist'); } catch (e) { gateBundled = null; }

function asciiOnly(str) {
    const out = tr(String(str == null ? '' : str));
    if (getLanguage() === 'en') {
        return out.replace(/\u00B0/g, ' ').replace(/[^\x20-\x7e]/g, '');
    }
    return out.replace(/[\x00-\x1f\x7f]/g, '');
}

function fmtTempAscii(tempC, units) {
    return asciiOnly(formatTemp(tempC, units).text);
}

function buildPreviewTpms(liveTpms, overrideCorner, overrideVal) {
    const base = {
        FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
        RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
    };
    const src = liveTpms && typeof liveTpms === 'object' ? liveTpms : {};
    ['FL', 'FR', 'RL', 'RR'].forEach((k) => {
        if (src[k] && typeof src[k].pressureBar === 'number') {
            base[k] = Object.assign({}, base[k], src[k]);
        }
    });
    if (overrideCorner && base[overrideCorner]) {
        base[overrideCorner] = Object.assign({}, base[overrideCorner], overrideVal);
    }
    return base;
}

function buildPreviewAlertByKey(key, units, seq, liveTpms) {
    const isBar = units && units.pressUnit === 'bar';
    const isF = units && units.tempUnit === 'F';
    if (key === 'tpms_low') {
        return {
            id: 'tpms', severity: 'amber', corner: 'FL', seq,
            label: isBar ? 'FL 1.9b' : 'FL 28psi',
            hudText: 'Tire Pressure Low',
            title: 'TIRE PRESSURE LOW',
            heroVal: isBar ? '1.9 bar' : '28 psi',
            detail: isBar ? 'Front Left: 1.9 bar (Target 2.4 bar)' : 'Front Left: 28 psi (Target 35 psi)',
            advice: 'Inflate tire when safe',
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.93, targetBar: 2.41 }),
            desc: 'TPMS Low Pressure (Amber)',
        };
    }
    if (key === 'tpms_crit') {
        return {
            id: 'tpms', severity: 'red', corner: 'FL', seq,
            label: isBar ? 'FL 1.4b' : 'FL 21psi',
            hudText: 'Tire Pressure Critical',
            title: 'TIRE FLAT - CRITICAL',
            heroVal: isBar ? '1.4 bar' : '21 psi',
            detail: isBar ? 'Front Left: 1.4 bar (Target 2.4 bar)' : 'Front Left: 21 psi (Target 35 psi)',
            advice: 'Stop safely & inspect tire',
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.44, targetBar: 2.41 }),
            desc: 'TPMS Critical Flat (Red)',
        };
    }
    if (key === 'tpms_hot') {
        return {
            id: 'tpms_temp', severity: 'amber', corner: 'FR', seq,
            label: isF ? 'FR 187\u00B0F' : 'FR 86\u00B0C',
            hudText: 'Tire Temp High',
            title: 'TIRE TEMP HIGH',
            heroVal: isF ? '187\u00B0F' : '86\u00B0C',
            detail: isF ? 'Front Right: 187\u00B0F (Limit 185\u00B0F)' : 'Front Right: 86\u00B0C (Limit 85\u00B0C)',
            advice: 'Reduce speed & let tire cool',
            previewTpms: buildPreviewTpms(liveTpms, 'FR', { tempC: 86 }),
            desc: 'TPMS Hot Tire (Amber)',
        };
    }
    if (key === 'gbx_warn') {
        return {
            id: 'gbox', severity: 'amber', seq,
            label: isF ? 'GBX 226\u00B0F' : 'GBX 108\u00B0C',
            hudText: 'Gearbox Hot',
            title: 'GEARBOX OIL HOT',
            heroVal: isF ? '226\u00B0F' : '108\u00B0C',
            detail: isF ? 'Transmission oil > 221\u00B0F' : 'Transmission oil > 105\u00B0C',
            advice: 'Reduce load & allow cooling',
            desc: 'Gearbox Hot (Amber)',
        };
    }
    if (key === 'gbx_crit') {
        return {
            id: 'gbox', severity: 'red', seq,
            label: isF ? 'GBX 244\u00B0F' : 'GBX 118\u00B0C',
            hudText: 'Gearbox Critical',
            title: 'GEARBOX TEMP CRITICAL',
            heroVal: isF ? '244\u00B0F' : '118\u00B0C',
            detail: isF ? 'Transmission oil > 239\u00B0F' : 'Transmission oil > 115\u00B0C',
            advice: 'Pull over safely & cool down',
            desc: 'Gearbox Critical (Red)',
        };
    }
    if (key === 'soc12') {
        return {
            id: 'soc12', severity: 'amber', seq,
            label: '12V 52%',
            hudText: '12V Battery Low',
            title: '12V BATTERY LOW',
            heroVal: '52%',
            detail: '12V Aux State of Charge < 55%',
            advice: 'Drive or charge to replenish 12V',
            desc: '12V Battery Low % (Amber)',
        };
    }
    if (key === 'v12') {
        return {
            id: 'v12', severity: 'red', seq,
            label: '12V 11.5V',
            hudText: '12V Battery Critical',
            title: '12V VOLTAGE CRITICAL',
            heroVal: '11.5 V',
            detail: '12V Aux Voltage < 11.7 V',
            advice: 'Check charging system / battery',
            desc: '12V Battery Critical V (Red)',
        };
    }
    return null;
}

function createBackgroundRuntime(bg) {
    const { settings, log, dataDir } = bg;
    setLanguage(settings.get('uiLanguage') || 'auto');
    installStockBmwFonts(fontsMod, { cacheDir: dataDir, log });

    // Migrate legacy v0.6/v0.7.0 rightWidgetMode dropdown into widgetMedia + widgetTrip checkboxes once
    if (settings.values && settings.values.rightWidgetMode !== undefined) {
        const leg = settings.values.rightWidgetMode;
        delete settings.values.rightWidgetMode;
        if (leg === 'media') {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', false);
        } else if (leg === 'trip') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', true);
        } else if (leg === 'off') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', false);
        } else {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', true);
        }
    }

    const hub = new SignalHub(bg);
    const effTracker = new EfficiencyTracker();
    // the injection counter's scale is a constant of the engine: keep what was learned across restarts
    const fuelCalFile = dataDir ? path.join(dataDir, 'fuel-cal.json') : null;
    let fuelCalSavedN = 0;
    let fuelLogT = 0;
    let energyLogT = 0;
    let hvSeen = false;    // this car has reported a high voltage battery (the type alone is 'phev' until it is known)
    let wasDemo = false;
    if (fuelCalFile) {
        try { effTracker.restoreCalibration(JSON.parse(fs.readFileSync(fuelCalFile, 'utf8'))); } catch (e) { /* none yet */ }
    }
    const refuelAvg = new RefuelAverage({ file: dataDir ? path.join(dataDir, 'refuel-avg.json') : null, log: (m) => log.info(m) });
    const tripEdrive = new TripEdrive();
    const profileEval = new VehicleProfile();
    const renderer = new OverlayRenderer({ log, dataDir });
    // where Apple / Google Maps draw their turn card and ETA pill in FullView (waze-on-cluster patchd)
    const cpSafe = new CarplaySafeArea({ log });
    // Fully turn the small CarPlay cluster map off/on (waze-on-cluster patchd revert/apply)
    const clusterMap = new ClusterMap({ log, dataDir });
    const bmwNavFirst = new BmwNavPriority({ log, dataDir });
    // Send logs (DIAG menu): patchd collects the tools' and apps' logs, this encrypts and uploads them
    const logSender = new LogSender({
        log, dataDir,
        publicKeyPem: logUploadKey.PUBLIC_KEY_PEM,
        uploadUrl: logUploadKey.UPLOAD_URL,
        appVersion: (mgu.SPEC && mgu.SPEC.version) || '',
        codeOf: () => (gate.status().code || null),
        lookupOf: () => uplinkLookup(dataDir),
        stateOf: () => {
            const sum = renderer.lastSummary || {};
            const pick = {};
            Object.keys(sum).forEach((k) => { const v = sum[k]; if (v === null || ['string', 'number', 'boolean'].indexOf(typeof v) >= 0) pick[k] = v; });
            return {
                version: (mgu.SPEC && mgu.SPEC.version) || '',
                settings: settings.values,
                gate: gate.status(),
                cpSafe: cpSafe.status(),
                centerMap: { mode: renderer.centerMirror.mode, chosen: renderer.centerMirror.chosen, status: renderer.centerMirror.status },
                renderer: { ready: renderer.ready, connected: renderer.connected, refused: renderer.refused, slotStatus: renderer.slotStatus, summary: pick },
                uds: (hub.uds && hub.uds.stats) || null,
                speed: hub.speedStats ? hub.speedStats.stats() : null,
                node: process.version,
                uptimeSec: Math.round(process.uptime()),
                rssMB: Math.round(process.memoryUsage().rss / 1048576),
            };
        },
    });
    const syncCpSafe = () => cpSafe.request(settings.get('cpHintPos') || 'left', settings.get('cpHintHeight') || 'default', Number(settings.get('cpTurnCardNudgeX')) || 0, Number(settings.get('cpTurnCardNudgeY')) || 0);
    syncCpSafe();
    // LiveCockpit vehicle approval: nothing is drawn on a car whose approval code is not on the signed allowlist.
    // LIVECOCKPIT_GATE=off only for the desktop bench and the unit tests (no car, no UDS).
    const gate = new VehicleGate({
        log, dataDir,
        publicKeyPem: gateKey.PUBLIC_KEY_PEM,
        urls: gateKey.URLS,
        bundled: gateBundled,
        linkOf: () => hub.diag,
        bypass: process.env.LIVECOCKPIT_GATE === 'off',
    });
    const gatedValues = () => (gate.isApproved() ? settings.values : Object.assign({}, settings.values, { enabled: false }));
    const gatedEnabled = () => gate.isApproved() && settings.get('enabled') !== false;
    let prevEnabled = settings.get('enabled') !== false;

    const state = {
        hub,
        effTracker,
        profileEval,
        renderer,
        gate,
        cpSafe,
        logSender,
        installCheck: new InstallCheck(),
        diagVisible: false,
        alertPreviewKey: null,
        alertPreviewSeq: 0,
        alertPreviewUntilMs: 0,
        onUiTick: null,
        setAlertPreview(key, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            if (!key) {
                state.alertPreviewKey = null;
                state.alertPreviewUntilMs = 0;
                return false;
            }
            state.alertPreviewKey = key;
            state.alertPreviewSeq = (state.alertPreviewSeq + 1) % 1000000;
            state.alertPreviewUntilMs = now + 30000;
            return true;
        },
        computeModel(nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const telemetry = hub.snapshot(now);
            // BMW navigation first: a route in the car's own navigation takes the cluster back (no CarPlay restart)
            const hn = telemetry.hudNav || {};
            telemetry.bmwNavYield = bmwNavFirst.update(now, settings.get('bmwNavPriority') === true,
                Boolean(hn.routeActive && hn.guide === 'BMW'));
            const units = hub.resolvedUnits();
            // the demo picture until the first car signal must not leave anything behind: neither the vehicle type
            // nor km, energy or the demo's fuel range (410 km) in the averages
            if (wasDemo && !telemetry.demo) {
                profileEval.reset();
                effTracker.resetTrip();
            }
            wasDemo = Boolean(telemetry.demo);
            const profile = profileEval.evaluate(telemetry, settings.values, units, now);
            if (!telemetry.demo && (typeof telemetry.hvKw === 'number' || typeof telemetry.soc === 'number' || telemetry.erangeKm > 0)) hvSeen = true;
            const electrified = hvSeen && !telemetry.demo && profile.vehicleType !== 'ice';
            const efficiency = effTracker.update({
                speedKmh: telemetry.speedKmh,
                rpm: telemetry.rpm,
                engineOn: profile.engineOn,
                electrified,
                hvKw: telemetry.hvKw,
                hvKwMeasured: telemetry.hvKwMeasured,
                dmeFuelLh: telemetry.dmeFuelLh,
                dmeFuelT: telemetry.dmeFuelT,
                injVolumeRaw: telemetry.injVolumeRaw,
                bcFuelLPer100km: telemetry.demo ? null : telemetry.bcFuelLPer100km,
            }, now);
            const cal = effTracker.calibration();
            if (fuelCalFile && cal && cal.n >= fuelCalSavedN + 10) {
                fuelCalSavedN = cal.n;
                try { fs.writeFileSync(fuelCalFile, JSON.stringify(cal)); } catch (e) { /* read-only: learn again next start */ }
            }
            // consumption diagnostics for "Logs senden": which source feeds the display, and its scale
            if (profile.engineOn && now - fuelLogT >= 20000) {
                fuelLogT = now;
                const f1 = (v) => (typeof v === 'number' && isFinite(v) ? v.toFixed(2) : '-');
                log.info('fuel: src=' + efficiency.fuelSrc + ' cal=' + f1(efficiency.ulPerCount) + '/' + efficiency.calN +
                    ' dme=' + f1(telemetry.dmeFuelLh) + ' inj=' + f1(efficiency.injFlowUlPerSec) +
                    ' lh=' + f1(efficiency.lPerHour) + ' l100=' + f1(efficiency.fuelDispL100) +
                    ' bc=' + f1(telemetry.bcFuelLPer100km) + ' v=' + f1(telemetry.speedKmh));
            }
            // own averages: the car's BC fields only carry the trip computer picked in iDrive
            efficiency.refuelAvgFuelL100 = telemetry.demo ? refuelAvg.value() : refuelAvg.update({
                speedKmh: telemetry.speedKmh,
                lPerHour: electrified && efficiency.fuelSrc === 'bc' ? null : efficiency.lPerHour,
                engineOn: profile.engineOn,
                rangeKm: telemetry.frangeKm,
                electrified,
                hvKw: telemetry.hvKwMeasured,
                eRangeKm: telemetry.erangeKm,
            }, now);
            efficiency.refuelAvgEvKwh100 = refuelAvg.evValue();
            efficiency.carTripEdriveKm = tripEdrive.update(telemetry.tripDistKm, efficiency.tripEdriveKm);
            // the same for hybrids and electric cars: our averages next to what the car itself reports
            if (electrified && telemetry.speedKmh > 3 && now - energyLogT >= 20000) {
                energyLogT = now;
                const f1 = (v) => (typeof v === 'number' && isFinite(v) ? v.toFixed(1) : '-');
                log.info('energy: ' + profile.vehicleType + ' engine=' + (profile.engineOn ? 1 : 0) + ' kw=' + f1(telemetry.hvKw) + '/' + f1(telemetry.hvKwMeasured) + (telemetry.ipcActive ? '(app)' : '') +
                    ' kwh100=' + f1(efficiency.evDispKwh100) + ' start=' + f1(efficiency.tripAvgFuelL100) + '/' + f1(efficiency.tripAvgEvKwh100) +
                    ' refuel=' + f1(efficiency.refuelAvgFuelL100) + '/' + f1(efficiency.refuelAvgEvKwh100) +
                    ' edrive=' + f1(efficiency.tripEdriveKm) + '/' + f1(refuelAvg.edriveKm()) + ' src=' + efficiency.fuelSrc + ' car=' + f1(telemetry.bcFuelLPer100km) + '/' + (telemetry.bcEvRaw || '-') +
                    ' range=' + f1(telemetry.frangeKm) + '/' + f1(telemetry.erangeKm) + ' v=' + f1(telemetry.speedKmh));
            }
            let previewAlert = null;
            let alertPreviewRemSec = 0;
            if (state.alertPreviewKey && state.alertPreviewUntilMs > now) {
                previewAlert = buildPreviewAlertByKey(state.alertPreviewKey, units, state.alertPreviewSeq, telemetry.tpms);
                alertPreviewRemSec = Math.ceil((state.alertPreviewUntilMs - now) / 1000);
            } else if (state.alertPreviewUntilMs > 0) {
                state.alertPreviewKey = null;
                state.alertPreviewUntilMs = 0;
            }
            return { telemetry, units, profile, efficiency, previewAlert, alertPreviewRemSec };
        },
        tick(nowMs, forceUi) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const model = state.computeModel(now);
            renderer.render(model, gatedValues(), now);
            const animating = Boolean(
                (model.telemetry && model.telemetry.hudNav && model.telemetry.hudNav.laneAnimating) ||
                renderer.ruleAnimating
            );
            syncLaneAnimTimer(animating);
            syncMediaMarqueeTimer(Boolean(renderer.mediaMarqueeActive));
            if (typeof state.onUiTick === 'function') {
                state.onUiTick(model, now, Boolean(forceUi));
            }
            return model;
        },
        cleanup() {
            refuelAvg.save();
            cpSafe.stop();
            clearInterval(timer);
            if (speedFastTimer) {
                clearTimeout(speedFastTimer);
                speedFastTimer = null;
            }
            if (mediaFastTimer) {
                clearTimeout(mediaFastTimer);
                mediaFastTimer = null;
            }
            syncLaneAnimTimer(false);
            syncMediaMarqueeTimer(false);
            clusterMap.stop();
            gate.stop();
            hub.stop();
            renderer.close();
        },
    };

    let laneAnimTimer = null;
    function syncLaneAnimTimer(active) {
        if (active && !laneAnimTimer) {
            laneAnimTimer = setInterval(() => {
                try { state.tick(Date.now(), false); } catch (e) { log.warn('anim tick: ' + (e.message || e)); }
            }, 50);
            if (laneAnimTimer && typeof laneAnimTimer.unref === 'function') laneAnimTimer.unref();
        } else if (!active && laneAnimTimer) {
            clearInterval(laneAnimTimer);
            laneAnimTimer = null;
        }
    }

    let mediaMarqueeTimer = null;
    function syncMediaMarqueeTimer(active) {
        if (active && !mediaMarqueeTimer) {
            mediaMarqueeTimer = setInterval(() => {
                try { flushMediaFast(); } catch (e) { log.warn('marquee tick: ' + (e.message || e)); }
            }, 66);
            if (mediaMarqueeTimer && typeof mediaMarqueeTimer.unref === 'function') mediaMarqueeTimer.unref();
        } else if (!active && mediaMarqueeTimer) {
            clearInterval(mediaMarqueeTimer);
            mediaMarqueeTimer = null;
        }
    }

    let lastSpeedFastAt = 0;
    let speedFastTimer = null;
    let pendingSpeedKmh = null;
    const flushSpeedFast = () => {
        speedFastTimer = null;
        if (pendingSpeedKmh === null) return;
        const spd = pendingSpeedKmh;
        pendingSpeedKmh = null;
        lastSpeedFastAt = Date.now();
        try {
            if (gatedEnabled() && typeof renderer.renderSpeedFast === 'function') {
                renderer.renderSpeedFast(spd, hub.resolvedUnits(), gatedValues(), lastSpeedFastAt);
            }
        } catch (e) { log.warn('speed fast: ' + (e.message || e)); }
    };
    hub.onSpeedChange = (val, nowMs) => {
        pendingSpeedKmh = val;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const elapsed = now - lastSpeedFastAt;
        if (elapsed >= 33 && !speedFastTimer) {
            flushSpeedFast();
        } else if (!speedFastTimer) {
            speedFastTimer = setTimeout(flushSpeedFast, Math.max(5, 33 - elapsed));
            if (speedFastTimer && typeof speedFastTimer.unref === 'function') speedFastTimer.unref();
        }
    };

    let mediaFastTimer = null;
    const flushMediaFast = () => {
        mediaFastTimer = null;
        const now = Date.now();
        try {
            if (!gatedEnabled()) return;
            if (hub.mediaTracker && typeof renderer.renderMediaFast === 'function') {
                const snap = hub.mediaTracker.snapshot(now, Boolean(settings.get('demoMode')));
                const handled = renderer.renderMediaFast(snap, gatedValues(), now);
                if (!handled && renderer._lastMediaCtx && renderer._lastMediaCtx.panelAllowed &&
                    renderer._lastMediaCtx.page === 'media') {
                    return;
                }
            }
        } catch (e) { log.warn('media fast: ' + (e.message || e)); }
    };

    hub.onCallStateChange = () => {
        try { state.tick(Date.now(), false); } catch (e) { log.warn('call tick: ' + (e.message || e)); }
    };
    hub.start();
    if (hub.mediaTracker) {
        hub.mediaTracker.onBcClick = () => {
            try { state.tick(Date.now(), false); } catch (e) { log.warn('bc tick: ' + (e.message || e)); }
        };
        hub.mediaTracker.onMediaChange = () => {
            if (!mediaFastTimer) {
                mediaFastTimer = setTimeout(flushMediaFast, 25);
                if (mediaFastTimer && typeof mediaFastTimer.unref === 'function') mediaFastTimer.unref();
            }
        };
    }
    renderer.onHostStateChange = () => {
        try { state.tick(Date.now(), false); } catch (e) { log.warn('host tick: ' + (e.message || e)); }
    };
    renderer.connect();
    hub.syncDemand(settings.values, { diagVisible: false });

    settings.onChange(() => {
        setLanguage(settings.get('uiLanguage') || 'auto');
        syncCpSafe();
        clusterMap.request(settings.get('clusterMapDisable') === true);
        hub.syncDemand(settings.values, { diagVisible: state.diagVisible });
        const nowEnabled = settings.get('enabled') !== false;
        if (!prevEnabled && nowEnabled) {
            if (hub.mediaTracker && typeof hub.mediaTracker.refresh === 'function') {
                hub.mediaTracker.refresh();
            }
            hub.pollNow().then(() => state.tick(Date.now(), true)).catch(() => {});
        }
        prevEnabled = nowEnabled;
        state.tick(Date.now(), true);
    });

    const timer = setInterval(() => {
        try { state.tick(Date.now(), false); } catch (e) { log.warn('tick: ' + (e.message || e)); }
    }, 250);
    state.tick(Date.now(), false);

    gate.onChange = () => {
        try { state.tick(Date.now(), true); } catch (e) { log.warn('gate tick: ' + (e.message || e)); }
    };
    gate.start();
    clusterMap.request(settings.get('clusterMapDisable') === true, true);

    return state;
}

mgu.run({
    async background(bg) {
        return createBackgroundRuntime(bg);
    },
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const runtime = ctx.background || createBackgroundRuntime(ctx);
        const { hub, renderer, computeModel, tick, gate } = runtime;

        let mainVisible = true;
        let clusterVisible = false;
        let alertsVisible = false;
        let layoutPosVisible = false;
        let navVisible = false;
        let lastCpSafeKey = '';
        let diagVisible = false;
        let lastProbeActive = false;
        let lastMainUpdate = 0;
        let lastDiagUpdate = 0;
        let lastChargingActive = null;
        const lastRowCache = Object.create(null);

        let lastAppliedLangPref = null;
        const syncUiLanguage = (force) => {
            const pref = settings.get('uiLanguage') || 'auto';
            if (!force && pref === lastAppliedLangPref) return;
            lastAppliedLangPref = pref;
            Object.keys(lastRowCache).forEach((k) => { delete lastRowCache[k]; });
            if (ui && typeof ui.applyLanguage === 'function') {
                ui.applyLanguage(pref).catch(() => {});
            } else {
                setLanguage(pref);
            }
            try { ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now')); } catch (e) { /* ignore */ }
            if (!lastProbeActive) {
                try { ui.text('BTN_PROBE_BRAKE', tr('Record 30s Brake Probe')); } catch (e) { /* ignore */ }
            }
        };
        syncUiLanguage(true);
        settings.onChange((key) => {
            if (key === 'uiLanguage') {
                syncUiLanguage(true);
                tick(Date.now(), true);
            }
        });
        if (typeof ctx.onSystemLanguageChange === 'function') {
            ctx.onSystemLanguageChange(() => {
                if ((settings.get('uiLanguage') || 'auto') === 'auto') {
                    syncUiLanguage(true);
                    tick(Date.now(), true);
                }
            });
        }

        function setTwoRow(name, row1, row2) {
            const r1 = asciiOnly(row1);
            const r2 = asciiOnly(row2);
            const key = r1 + '\n' + r2;
            if (lastRowCache[name] === key) return;
            lastRowCache[name] = key;
            ui.cells(name, 0, { Text1stRow: r1, Text2ndRow: r2 });
        }

        function syncChargingWidgetCheckbox(model, force) {
            const active = Boolean(model && model.telemetry && model.telemetry.charging && model.telemetry.charging.active);
            if (!force && lastChargingActive === active) return;
            lastChargingActive = active;
            ui.enabled('WIDGET_CHARGING', false);
            ui.checked('WIDGET_CHARGING', active);
        }

        const POS_TARGETS = {
            turn_card:      { label: 'Top-center iOS turn card', xKey: 'turnCardNudgeX',      yKey: 'turnCardNudgeY',     minX: -520, maxX: 520, minY: -18,  maxY: 500 },
            turn_card_text: { label: 'Turn card text offset',    xKey: 'turnCardTextOffsetX', yKey: 'turnCardNudgeY',     minX: -80,  maxX: 80,  minY: -18,  maxY: 500 },
            eta_pill:       { label: 'Bottom ETA capsule',       xKey: 'etaPillNudgeX',       yKey: 'etaPillNudgeY',      minX: -520, maxX: 520, minY: -560, maxY: 60  },
            speed_overlay:  { label: 'Digital speed (number + line)', xKey: 'speedOverlayNudgeX',  yKey: 'speedOverlayNudgeY', minX: -300, maxX: 960, minY: -300, maxY: 220 },
            // the speed digits (+ km/h) and the gear only; the rule stays where it is (outside ECO PRO)
            speed_digits:   { label: 'Speed number + gear (line stays)', xKey: null, yKey: 'speedDigitNudgeY', minX: 0, maxX: 0, minY: -60, maxY: 40 },
            gear_d:         { label: 'Gear display',             xKey: 'gearNudgeX',          yKey: 'gearNudgeY',         minX: -300, maxX: 960, minY: -360, maxY: 220 },
            cluster_all:    { label: 'Cluster outer readouts',   xKey: 'clusterNudgeX',       yKey: 'clusterNudgeY',      minX: -12,  maxX: 12,  minY: -12,  maxY: 12  },
            hud_all:        { label: 'HUD telemetry & nav',      xKey: 'hudNudgeX',           yKey: 'hudNudgeY',          minX: -40,  maxX: 40,  minY: -40,  maxY: 40  },
            cp_turn_card:   { label: 'CarPlay turn card & ETA',  xKey: 'cpTurnCardNudgeX',    yKey: 'cpTurnCardNudgeY',   minX: -400, maxX: 400, minY: -200, maxY: 200 },
        };

        // reset goes back to the app's default place (e.g. gear Y -30), not to 0
        function posDefault(key) {
            const it = typeof settings.item === 'function' ? settings.item(key) : null;
            const d = it && Number(it.default);
            return Number.isFinite(d) ? d : 0;
        }

        function currentPosTarget() {
            const k = String(settings.get('posTarget') || 'turn_card');
            return POS_TARGETS[k] || POS_TARGETS.turn_card;
        }

        function currentPosStep() {
            const n = Number(settings.get('posStep'));
            return (n === 2 || n === 10 || n === 30) ? n : 10;
        }

        function syncLayoutPosStatus() {
            const cfg = currentPosTarget();
            const step = currentPosStep();
            const vx = cfg.xKey ? Math.round(Number(settings.get(cfg.xKey)) || 0) : 0;
            const vy = Math.round(Number(settings.get(cfg.yKey)) || 0);
            const fmtSigned = (n) => (n > 0 ? ('+' + n) : String(n));
            setTwoRow(
                'POS_STATUS',
                tr(cfg.label) + '  |  X ' + fmtSigned(vx) + ' px, Y ' + fmtSigned(vy) + ' px',
                tr('Step') + ': ' + step + ' px  |  X [' + cfg.minX + '..+' + cfg.maxX + '], Y [' + cfg.minY + '..+' + cfg.maxY + ']'
            );
        }

        function nudgeSelectedPos(dx, dy) {
            const cfg = currentPosTarget();
            const step = currentPosStep();
            if (dx && cfg.xKey) {
                const curX = Math.round(Number(settings.get(cfg.xKey)) || 0);
                const nextX = Math.max(cfg.minX, Math.min(cfg.maxX, curX + dx * step));
                settings.set(cfg.xKey, nextX);
            }
            if (dy) {
                const curY = Math.round(Number(settings.get(cfg.yKey)) || 0);
                const nextY = Math.max(cfg.minY, Math.min(cfg.maxY, curY + dy * step));
                settings.set(cfg.yKey, nextY);
            }
            syncLayoutPosStatus();
        }

        const CP_POS_NAMES = { left: 'Left', right: 'Right', center: 'Center' };
        const CP_STATE_TEXT = {
            idle: 'Not sent yet',
            waiting: 'Taken over in a few seconds...',
            sending: 'Sending to CarPlay...',
            applied: 'Set - CarPlay reconnects; restart navigation if needed',
            saved: 'Set',
            failed: 'Not set',
        };
        function syncCpSafeStatus(force) {
            const st = runtime.cpSafe ? runtime.cpSafe.status() : { value: null, state: 'idle', reason: '' };
            const pos = String(settings.get('cpHintPos') || 'left');
            const key = pos + '|' + st.value + '|' + st.state + '|' + st.reason + '|' + getLanguage();
            if (!force && key === lastCpSafeKey) return;
            lastCpSafeKey = key;
            setTwoRow(
                'CP_SAFE_STATUS',
                tr('CarPlay turn card & ETA') + ': ' + tr(CP_POS_NAMES[pos] || 'Left') + (st.value ? ' (' + st.value + ')' : ''),
                tr(CP_STATE_TEXT[st.state] || st.state) + (st.reason && st.state !== 'applied' && st.state !== 'saved' ? ' - ' + st.reason : '')
            );
        }

        let lastCenterKey = '';
        function syncCenterMapStatus(force) {
            const d = renderer.centerMirror.describe();
            const line = (d.last ? tr('Last with CarPlay in front') + ': ' + tr(d.last) : tr(d.text)) + (d.fps ? ' (' + d.fps + ' fps)' : '');
            if (!force && line === lastCenterKey) return;
            lastCenterKey = line;
            setTwoRow('CENTER_MAP_STATUS', tr('Satellite map from the centre screen'), line);
        }

        const LOG_STATE_TEXT = {
            idle: 'Collects the logs of LiveCockpit and the apps it uses, encrypted',
            collecting: 'Collecting logs (up to 3 min)...',
            uploading: 'Uploading...',
            sent: 'Sent - tell the developer this ID',
            failed: 'Not sent',
        };
        let lastLogKey = '';
        function syncLogStatus(force) {
            const ls = runtime.logSender ? runtime.logSender.status() : { state: 'idle', id: null, reason: '' };
            const key = ls.state + '|' + ls.id + '|' + ls.reason + '|' + getLanguage();
            if (!force && key === lastLogKey) return;
            lastLogKey = key;
            const row1 = ls.state === 'sent' ? (tr('Upload ID') + ': ' + ls.id) : tr('Send logs');
            setTwoRow('LOG_STATUS', row1, tr(LOG_STATE_TEXT[ls.state] || ls.state) + (ls.state === 'failed' && ls.reason ? ': ' + ls.reason : ''));
        }

        function syncAlertPreviewStatus(model) {
            const pa = model && model.previewAlert;
            const rem = model && model.alertPreviewRemSec ? model.alertPreviewRemSec : 0;
            const dismissed = Boolean(renderer.lastSummary && renderer.lastSummary.alertDismissed);
            if (pa && rem > 0) {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr(dismissed ? 'Dismissed via BC: ' : 'Showing: ') + tr(pa.hudText || pa.label) + ' (' + rem + 's)',
                    tr(pa.desc || 'Preview active') + (dismissed ? (' - ' + tr('Tap any alert to re-trigger')) : (' - ' + tr('Press BC to dismiss')))
                );
            } else {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr('No Alert Preview Active'),
                    tr('Tap any alert below to auto-switch Right Widget & HUD for 30s')
                );
            }
        }

        function updateMainSummary(model) {
            const t = model.telemetry;
            const units = model.units;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const enabled = settings.get('enabled') !== false;

            if (gate && !gate.isApproved()) {
                const gs = gate.status();
                const head = gs.state === 'blocked' ? tr('Vehicle not approved') : tr('Checking vehicle approval...');
                const codeLine = gs.code ? (tr('Approval code') + ': ' + gs.code) : tr('Reading vehicle identification...');
                const netNote = gs.lastFetchOk === false ? ('  |  ' + tr('Approval list offline')) : '';
                setTwoRow('STATUS_SUMMARY', head, codeLine + netNote);
                return;
            }

            const inst = runtime.installCheck ? runtime.installCheck.status() : { ok: true, foreign: [] };
            if (!inst.ok) {
                setTwoRow(
                    'STATUS_SUMMARY',
                    tr('Action needed: map tools from another source') + ' (' + inst.foreign.map((f) => f.id + ' ' + f.version).join(', ') + ')',
                    tr('MGU Store: remove the source "idrive-apps" (apps stay installed), then open LiveCockpit in the Store and update')
                );
                return;
            }

            if (renderer.slotStatus && (renderer.slotStatus.conflictSlot || renderer.slotStatus.conflictScene)) {
                const isScene = Boolean(renderer.slotStatus.conflictScene && !renderer.slotStatus.conflictSlot);
                setTwoRow(
                    'STATUS_SUMMARY',
                    isScene
                        ? (tr('Action Needed: Stale cluster-render.local.conf') + ' (' + renderer.slotStatus.sceneId + ')')
                        : (tr('Action Needed: Revert cluster-render.local.conf') + ' (' + renderer.slotStatus.panelSlot + ')'),
                    isScene
                        ? tr('panel_scene_id 0x010004f0 conflicts with map; reinstall cockpit-fullview or set 0x010004f8')
                        : tr('Slot 0x202 hides Power Gauge; reinstall cockpit-fullview to restore 0x203')
                );
                return;
            }

            const clusterNote = (sum.showMapOverlay || sum.nativePanelReleased) ? ('  |  ' + tr('Map 0x100 (BC OK)'))
                : (sum.isCharging ? ('  |  ' + tr('Charging (auto)'))
                    : (sum.hudYieldedToNav ? ('  |  ' + tr('HUD yielded') + ' (' + (sum.hudYieldReason || 'mini-map') + ')')
                        : (sum.wocHudOverlay ? ('  |  ' + tr('HUD over Waze'))
                            : (sum.showOwnHudNav ? ('  |  ' + tr('HUD + Nav')) : ''))));
            const stateTag = !enabled ? tr('Metrics Paused')
                : (renderer.ready ? tr('Metrics Active') : tr('Waiting for cluster-render')) +
                  '  |  ' + (t.demo ? tr('Demo') : tr('Live')) + ' ' + model.profile.mode.toUpperCase().replace('_', ' ') +
                  clusterNote;

            const socPart = (typeof t.soc === 'number' && isFinite(t.soc)) ? ('SOC ' + Math.round(t.soc) + '%')
                : (tr('OIL') + ' ' + fmtTempAscii(t.oilTempC, units));
            const gearPart = sum.isCharging ? (tr('Stage') + ' P') : (sum.inNormalD ? (tr('Gear') + ' D' + Math.round(t.gear)) : (tr('Stage') + ' ' + (t.stage || '--')));
            const detailLine = hero.value + ' ' + hero.unit +
                '  |  ' + asciiOnly(sum.subText || '--') +
                '  |  ' + socPart +
                '  |  ' + gearPart;

            setTwoRow('STATUS_SUMMARY', stateTag, detailLine);

            const targetNames = { both: tr('Cluster + HUD'), cluster: tr('Cluster only'), hud: tr('HUD only') };
            const genLine = (enabled ? tr('Enabled') : tr('Paused')) + '  |  ' +
                (targetNames[settings.get('displayTarget') || 'both'] || tr('Cluster + HUD')) +
                '  |  ' + tr('Units') + ': ' + units.system.toUpperCase();
            setTwoRow('TAB_GENERAL', tr('General'), genLine);

            const rwParts = [];
            if (settings.get('widgetMedia') !== false) rwParts.push(tr('Media'));
            if (settings.get('widgetTrip') !== false) rwParts.push(tr('Trip'));
            if (settings.get('widgetTpms') !== false) rwParts.push(tr('Tires'));
            if (sum.isCharging) rwParts.push(tr('Charging'));
            const clusExtras = [];
            if (settings.get('clusterTurnCard') !== false) clusExtras.push(tr('Turn'));
            if (settings.get('clusterEtaPill') !== false) clusExtras.push('ETA');
            if (sum.showClusterSpeed) clusExtras.push(tr('Spd'));
            if (settings.get('cabinTempDisplay') !== false) clusExtras.push(tr('Cabin'));
            if (settings.get('hvSocGauge') !== false && (model.profile.vehicleType === 'phev' || model.profile.vehicleType === 'bev')) clusExtras.push('HV%');
            const mapModeVal = String(settings.get('mapHostMode') || 'fullview_dials');
            const mapModeLbl = mapModeVal === 'center_panel' ? tr('Center Map')
                : (mapModeVal === 'native' ? tr('Native Map') : tr('FullView'));
            const clusLine = mapModeLbl +
                '  |  ' + tr('Widgets') + ': ' + (rwParts.length ? rwParts.join('+') : tr('Off')) +
                (clusExtras.length ? ('  |  +' + clusExtras.join('/')) : '') +
                '  |  ' + tr('Gear') + ': ' + (settings.get('gearDisplay') || 'below_speed');
            setTwoRow('TAB_CLUSTER', tr('Cluster'), clusLine);

            const hwMode = settings.get('hudHeadway') || 'full';
            const hudLine = tr('Nav') + ': ' + (settings.get('hudNavMode') || 'own_nav_minimap') +
                '  |  ' + tr('Headway') + ': ' + hwMode +
                '  |  ' + (settings.get('hudLine1') || 'efficiency_gear') +
                '/' + (settings.get('hudLine2') || 'power') +
                '/' + (settings.get('hudLine3') || 'brake');
            setTwoRow('TAB_HUD', tr('HUD'), hudLine);
        }

        function updateDiagRows(model) {
            const t = model.telemetry;
            const units = model.units;
            const profile = model.profile;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const spd = formatSpeed(t.speedKmh, units);
            const diagStats = (hub.uds && hub.uds.stats) || {};

            const connState = renderer.ready ? tr('Connected') : (renderer.connected ? tr('Handshake') : tr('Disconnected'));
            const clusterModeNote = renderer.slotStatus.conflictSlot
                ? (renderer.slotStatus.panelSlot + ' (BLOCKS POWER GAUGE - revert local.conf!)')
                : (renderer.slotStatus.conflictScene
                    ? (renderer.slotStatus.sceneId + ' (CONFLICTS WITH MAP - set 0x010004f8!)')
                    : (sum.nativePanelReleased ? 'native 0x100 (0x203 off -> stock BC 0x200)'
                        : (sum.showMapOverlay ? 'map 0x100 (BC widget OK)'
                            : (sum.panelAllowed ? ('panel ' + renderer.slotStatus.panelSlot + ' [RW:' + (sum.rightWidgetPage || 'off') + ']') : 'cluster idle'))));
            const hudNote = sum.hudYieldedToNav ? ('HUD yielded (' + (sum.hudYieldReason || 'nav') + ')')
                : (sum.wocHudOverlay ? 'HUD 3-line over Waze'
                    : (sum.showOwnHudNav ? ('HUD ' + (sum.showHudRoad ? 'RoadBanner+Nav' : 'FullNav')) : (sum.showHud ? 'HUD 3-line' : 'HUD off')));
            const fSt = getFontStatus();
            const fontTag = fSt.source === 'bmw_stock_ttf'
                ? 'BMW TTF'
                : (fSt.source === 'bundled_vector_sans'
                    ? 'Vector Sans'
                    : ('Ubuntu' + (fSt.error ? ' (' + fSt.error + ')' : '')));
            const refusedNote = renderer.refused.length ? (' | Refused: ' + renderer.refused[renderer.refused.length - 1]) : '';
            const hostStateWord = sum.hostingState === 'live' ? 'active' : sum.hostingState;
            const hostTag = !sum.crHostLayers
                ? 'host=no-host-layers'
                : (hostStateWord
                    ? ('host=' + hostStateWord + (sum.hostingReason ? '(' + sum.hostingReason + ')' : ''))
                    : ('host=' + (sum.hostModeActive || 'native')));
            const maskTag = (sum.crHostLayers && sum.bezelMaskMode && sum.bezelMaskMode !== 'off')
                ? (' mask=' + sum.bezelMaskMode + (sum.crHostMask ? '(shader)' : '(hm=0)'))
                : '';
            const wocTag = sum.wazeStatus
                ? ('woc=' + (sum.wazeStatus.state || '?') + '@' + (sum.wazeStatus.target || '?') + (sum.wazeStatus.error ? '(' + sum.wazeStatus.error + ')' : ''))
                : 'woc=absent';
            setTwoRow(
                'DIAG_RENDER',
                'Cluster & HUD Renderer (' + connState + ' - Font: ' + fontTag + ')',
                clusterModeNote + ' | ' + hostTag + (sum.mapHostedInto ? '->' + sum.mapHostedInto : '') + maskTag + ' | ' + wocTag + ' | ' + hudNote + ' | Layers: ' + renderer.layerCount() + '/64 (' +
                    (renderer.pixelBytesTotal() / 1048576).toFixed(2) + ' MiB)' + refusedNote
            );

            const hn = t.hudNav || {};
            const navModeLabel = settings.get('hudNavMode') || 'own_nav_minimap';
            const cockpitNavNote = (sum.standbyRescue ? ' | Standby:On' : '') +
                (sum.showClusterTurnCard ? ' | Card:On' : '') +
                (sum.showClusterEtaPill ? ' | ETA:On' : '') +
                (typeof sum.turnDistMeters === 'number' ? (' | Turn:' + sum.turnDistMeters + 'm') : '') +
                (hn.show && hn.show.src ? (' | Src:' + hn.show.src) : '') +
                (hn.routeActive ? (' | ev=' + (hn.lastEventCount || 0) + '/' + (hn.lastEventRaw || 0) + (hn.lastEventKinds && hn.lastEventKinds.length ? '(' + hn.lastEventKinds.join(',') + ')' : '')) : '');
            const navDetail = (hn.summary || 'No active route') +
                cockpitNavNote +
                (hn.hudSlots ? (' | DCSM: ' + hn.hudSlots) : '') +
                ' | Mode: ' + navModeLabel;
            setTwoRow(
                'DIAG_NAV',
                'HUD Navigation & Mini-Map Detector',
                navDetail
            );

            const lv = t.leadVehicle || {};
            const hwSetting = settings.get('hudHeadway') || 'full';
            let lvDetail;
            if (hwSetting === 'off' && !hub.activeWatchers().gapAhead) {
                lvDetail = 'Disabled in HUD settings (GapVehicleAhead unsubscribed)';
            } else if (lv.active && typeof lv.gapM === 'number') {
                const distTxt = units.distUnit === 'mi'
                    ? (Math.round(lv.gapM * 3.28084) + ' ft')
                    : (lv.gapM.toFixed(1) + ' m');
                const hwTxt = typeof lv.headwaySec === 'number' ? (lv.headwaySec.toFixed(2) + 's') : 'low-spd';
                const relTxt = typeof lv.relSpeedKmh === 'number'
                    ? ((lv.relSpeedKmh >= 0 ? '+' : '') + (units.speedUnit === 'mph' ? (lv.relSpeedKmh * 0.621371).toFixed(1) + ' mph' : lv.relSpeedKmh.toFixed(1) + ' km/h'))
                    : '--';
                lvDetail = 'Headway: ' + hwTxt + ' | Dist: ' + distTxt + ' | Rel: ' + relTxt +
                    (lv.rawGapX !== null && lv.rawGapX !== undefined ? (' | gapX=' + lv.rawGapX) : '');
            } else {
                lvDetail = 'No lead vehicle (st=' + (lv.status || 'idle') +
                    (lv.rawGap8 !== null && lv.rawGap8 !== undefined ? ', g8=' + lv.rawGap8 : '') + ')';
            }
            setTwoRow(
                'DIAG_HEADWAY',
                'HUD Lead-Car Headway (' + (lv.active ? 'TRACKING' : 'Clear') + ' - mode: ' + hwSetting + ')',
                lvDetail
            );

            const md = t.media || {};
            const rwPage = sum.rightWidgetPage || 'off';
            const mdTrack = md.active
                ? (md.title + (md.artist ? (' - ' + md.artist) : '') + (md.cover ? ' [Art OK]' : ' [No Art]'))
                : 'No active media';
            const bcInfo = 'Page: ' + rwPage.toUpperCase() + ' (BC clicks: ' + (md.bcClicks || 0) +
                (md.lastBcSource ? ' via ' + md.lastBcSource : '') +
                ', meta=' + (md.rawShape || '--') +
                ', stalk=' + (md.rawStalk !== null && md.rawStalk !== undefined ? md.rawStalk : '--') +
                ', sel=' + (md.rawKombiSel || '--') + ')';
            setTwoRow(
                'DIAG_MEDIA',
                'Right Widget (' + bcInfo + ')',
                mdTrack
            );

            const chg = t.charging || {};
            const chgKw = (typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw)) ? (chg.chargeKw.toFixed(1) + ' kW') : '-- kW';
            const chgAmps = chg.maxAmps ? (' (' + Math.round(chg.maxAmps) + 'A)') : '';
            const chgRem = chg.remainText ? (' (' + chg.remainText + ' left)') : '';
            const chgHvV = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? (' | Pack: ' + Math.round(t.hvVolts) + 'V') : '';
            const tzOff = typeof t.localClockOffsetMin === 'number'
                ? (' | TZ: UTC' + (t.localClockOffsetMin >= 0 ? '+' : '') + (t.localClockOffsetMin / 60).toFixed(t.localClockOffsetMin % 60 === 0 ? 0 : 1) +
                    (t.carClockSource ? ' (' + t.carClockSource + ')' : ''))
                : '';
            const chgDetail = chg.active
                ? ('Finish: ' + (chg.finishTimeText || '--:--') + chgRem + chgHvV + ' | ' + chgKw + chgAmps + tzOff)
                : ('Plug: ' + (chg.plugConnected ? 'Connected (' + (chg.source || 'idle') + ')' : 'Unplugged') + tzOff);
            setTwoRow(
                'DIAG_CHARGING',
                'Plug-In Charging (' + (chg.active ? 'ACTIVE - ' + (chg.source || 'charging') : 'Inactive') + ')',
                chgDetail
            );

            const dsc = t.dscBrake || {};
            const fmtBar = (v) => (typeof v === 'number' && isFinite(v) ? v.toFixed(1) + 'b' : '--');
            const dscTitle = 'Brake ECU (DSC 0x29' + (dsc.sgbd ? ' SGBD ' + dsc.sgbd : '') + (dsc.did ? ' DID 0x' + dsc.did : '') + ')';
            const pedPart = (typeof dsc.wegIstMm === 'number')
                ? (' | Pedal: ' + dsc.wegIstMm.toFixed(1) + '/' + (typeof dsc.wegLeerMm === 'number' ? dsc.wegLeerMm.toFixed(1) : '--') + 'mm')
                : '';
            const regPart = (typeof dsc.regenIstNm === 'number')
                ? (' | Regen: ' + dsc.regenIstNm + 'Nm')
                : '';
            const dscLine = t.demo
                ? 'Demo mode (connect to car for live DSC 0x29 hydraulic pressure & 30s probe)'
                : ('Caliper: ' + fmtBar(dsc.caliperBar) + ' | K1/K2: ' + fmtBar(dsc.k1Bar) + '/' + fmtBar(dsc.k2Bar) +
                    ' | VA/HA: ' + fmtBar(dsc.ch4Bar) + '/' + fmtBar(dsc.ch8Bar) + pedPart + regPart +
                    (dsc.nrc ? (' | NRC ' + dsc.nrc) : ''));
            setTwoRow('DIAG_BRAKE_ECU', dscTitle, dscLine);

            if (t.probeRemainingSec > 0) {
                ui.text('BTN_PROBE_BRAKE', 'Recording Probe (' + t.probeRemainingSec + 's)...');
            } else if (lastProbeActive) {
                lastProbeActive = false;
                ui.text('BTN_PROBE_BRAKE', 'Saved ' + asciiOnly(t.probeSavedPath || '/tmp/cluster-metrics-probe.log'));
            }

            const tripDiag = (typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm))
                ? (' | Trip: ' + (units.distUnit === 'mi' ? (t.tripDistKm * 0.621371).toFixed(1) + ' mi' : t.tripDistKm.toFixed(1) + ' km') +
                    (typeof t.rawWayPassed === 'number' ? ' (raw=' + t.rawWayPassed + ')' : ''))
                : '';
            setTwoRow(
                'DIAG_POWERTRAIN',
                'Powertrain (' + profile.vehicleType.toUpperCase() + (t.demo ? ' DEMO' : ' LIVE') + ' - ' + profile.mode.toUpperCase() + ')',
                'Efficiency: ' + hero.value + ' ' + hero.unit + ' | Secondary: ' + (sum.subText || '--') +
                    ' | Speed: ' + spd.value + ' ' + spd.unit + ' @ ' + Math.round(t.rpm || 0) + ' rpm' + tripDiag
            );

            const socStr = (typeof t.soc === 'number' && isFinite(t.soc)) ? (t.soc.toFixed(1) + '%') : '--';
            const kwStr = (typeof t.hvKw === 'number' && isFinite(t.hvKw))
                ? (t.hvKw < -0.05 ? ('+' + Math.abs(t.hvKw).toFixed(1) + ' kW CHG') : (Math.abs(t.hvKw).toFixed(1) + ' kW'))
                : '--';
            const erangeStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                ? (units.distUnit === 'mi' ? Math.round(t.erangeKm * 0.621371) + ' mi' : Math.round(t.erangeKm) + ' km')
                : '--';
            const hybExtra = (t.opModeHybrid !== null && t.opModeHybrid !== undefined ? ' | Op:' + t.opModeHybrid : '') +
                (t.iceStartReason && t.iceStartReason !== 'NONE' ? ' | ICE:' + t.iceStartReason : '');
            setTwoRow(
                'DIAG_BATTERY',
                'HV Battery (Charge / Power / Temp)',
                'SoC: ' + socStr + ' | Power: ' + kwStr + ' | Temp: ' + fmtTempAscii(t.battTempC, units) + ' | EV Range: ' + erangeStr + hybExtra
            );

            const hvacTag = t.cabinHvacMode === 'cooling' ? ' [AC]'
                : (t.cabinHvacMode === 'heating' ? ' [HEAT]'
                    : (t.cabinHvacMode === 'fan' ? ' [FAN]'
                        : (t.cabinHvacMode === 'off' ? ' [OFF]' : '')));
            const rawCabinTag = typeof t.rawCabinTemp === 'number' ? (' (raw=' + t.rawCabinTemp + ')') : '';
            setTwoRow(
                'DIAG_TEMPS',
                'Engine, Gearbox & Cabin Temperatures',
                'Oil: ' + fmtTempAscii(t.oilTempC, units) +
                    ' | Cool: ' + fmtTempAscii(t.coolantTempC, units) +
                    ' | GBX: ' + fmtTempAscii(t.gearboxOilC, units) +
                    ' | Cabin: ' + fmtTempAscii(t.cabinTempC, units) + rawCabinTag + hvacTag +
                    ' | IAT: ' + fmtTempAscii(t.iatC, units)
            );

            const gearDesc = sum.inNormalD
                ? ('D' + Math.round(t.gear) + ' (white digit shown next to D)')
                : ((t.stage || '--') + ' / prog=' + (t.program || 'D') + ' / gear=' + (t.gear !== null ? t.gear : '--') + ' (hidden)');
            const swTag = t.driverBraking === true ? 'ON' : (t.driverBraking === false ? 'OFF' : '--');
            const barTag = (typeof t.brakeBar === 'number' && isFinite(t.brakeBar)) ? (t.brakeBar.toFixed(1) + ' bar, ') : '';
            const brakeDesc = sum.brakeMode === 'off'
                ? 'Off'
                : (sum.isParked ? 'Hidden in Park'
                    : (sum.brakeHold ? ('Pedal hold 1/20 (' + barTag + 'sw=' + swTag + ')')
                        : (t.frictionG > 0.02
                            ? (barTag + t.frictionG.toFixed(2) + 'g (' + sum.brakeLit + '/20, sw=' + swTag + ')' + (t.absActive ? ' ABS' : ''))
                            : (sum.iceChargeActive
                                ? ('ICE Chg +' + sum.iceChargeKw.toFixed(1) + ' kW (' + sum.iceChargeLit + '/20)')
                                : ('0.00g idle (' + barTag + 'sw=' + swTag + ')')))));
            setTwoRow(
                'DIAG_CHASSIS',
                'Gearbox & Friction Brake',
                'Gear: ' + gearDesc + ' | Brake: ' + brakeDesc
            );

            const v12Parts = [];
            if (typeof t.v12 === 'number' && isFinite(t.v12)) v12Parts.push(t.v12.toFixed(2) + 'V');
            if (typeof t.soc12 === 'number' && isFinite(t.soc12)) v12Parts.push(Math.round(t.soc12) + '%');
            const v12Str = v12Parts.length ? v12Parts.join(' ') : '--';
            const alertStr = profile.alert ? profile.alert.label : 'Nominal';
            const srcTag = t.ipcActive ? 'IPC+UDS' : ((hub.uds && hub.uds.smeSilentSince) ? 'UDS(auto-wake)' : 'UDS');
            setTwoRow(
                'DIAG_UDS',
                'Read-Only UDS & Aux Telemetry (Units: ' + units.system.toUpperCase() + ')',
                srcTag + ' sent=' + (diagStats.sent || 0) + ' ok=' + (diagStats.replies || 0) +
                    ' miss=' + (diagStats.missed || 0) + ' blk=' + (diagStats.blocked || 0) +
                    ' | 12V: ' + v12Str + ' | Alerts: ' + alertStr
            );
        }

        runtime.onUiTick = (model, now, forceUi) => {
            const sum = renderer.lastSummary || {};
            const heroStr = sum.hero ? (sum.hero.value + ' ' + sum.hero.unit) : '--';
            if (process.env.COCKPIT_PLUS_BENCH === '1' || process.env.CLUSTER_METRICS_BENCH === '1') {
                const statusLine = (settings.get('enabled') === false ? 'OFF' : model.profile.mode.toUpperCase()) +
                    '  |  ' + heroStr +
                    '  |  ' + (renderer.canUsePanel() ? 'Cluster+HUD' : 'HUD only');
                try { ui.text('STATUS', asciiOnly(statusLine)); } catch (e) { /* optional bench hook */ }
            }

            syncChargingWidgetCheckbox(model, clusterVisible || forceUi);
            if (alertsVisible || forceUi) syncAlertPreviewStatus(model);
            if (layoutPosVisible || forceUi) syncLayoutPosStatus();
            if (navVisible || forceUi) {
                syncCpSafeStatus(false);
                syncCenterMapStatus(false);
            }

            if ((mainVisible || forceUi) && (forceUi || now - lastMainUpdate >= 1000)) {
                lastMainUpdate = now;
                try { updateMainSummary(model); } catch (e) { log.warn('main summary: ' + (e.message || e)); }
            }
            if ((diagVisible || forceUi) && (forceUi || now - lastDiagUpdate >= 240)) {
                lastDiagUpdate = now;
                try { updateDiagRows(model); } catch (e) { log.warn('diag update: ' + (e.message || e)); }
                try { syncLogStatus(false); } catch (e) { /* ignore */ }
            }
        };

        ui.onClick('TAB_GENERAL', () => {
            ui.open('GENERAL');
        });

        ui.onClick('BTN_UNITS_MENU', () => {
            ui.open('UNITS');
        });

        ui.onClick('BTN_ALERTS_MENU', () => {
            alertsVisible = true;
            syncAlertPreviewStatus(computeModel(Date.now()));
            ui.open('ALERTS');
        });

        const alertButtons = [
            ['ALERT_TPMS_LOW', 'tpms_low'],
            ['ALERT_TPMS_CRIT', 'tpms_crit'],
            ['ALERT_TPMS_HOT', 'tpms_hot'],
            ['ALERT_GBX_WARN', 'gbx_warn'],
            ['ALERT_GBX_CRIT', 'gbx_crit'],
            ['ALERT_12V_SOC', 'soc12'],
            ['ALERT_12V_VOLT', 'v12'],
            ['ALERT_CLEAR', null],
        ];
        alertButtons.forEach((pair) => {
            ui.onClick(pair[0], () => {
                runtime.setAlertPreview(pair[1], Date.now());
                tick(Date.now(), true);
            });
        });

        ui.onClick('TAB_CLUSTER', () => {
            clusterVisible = true;
            syncChargingWidgetCheckbox(computeModel(Date.now()), true);
            ui.open('CLUSTER');
        });

        ui.onClick('BTN_COCKPIT_NAV', () => {
            navVisible = true;
            syncCpSafeStatus(true);
            syncCenterMapStatus(true);
            ui.open('COCKPIT_NAV');
        });

        ui.onClick('BTN_NAV_OWN', () => {
            ui.open('NAV_OWN');
        });

        ui.onClick('BTN_WIDGETS_MENU', () => {
            clusterVisible = true;
            syncChargingWidgetCheckbox(computeModel(Date.now()), true);
            ui.open('WIDGETS');
        });

        ui.onClick('BTN_SPEED_MENU', () => {
            ui.open('SPEED');
        });

        ui.onClick('BTN_EXTRAS_MENU', () => {
            ui.open('EXTRAS');
        });

        function openLayoutPos(targetKey) {
            if (targetKey && POS_TARGETS[targetKey] && settings.get('posTarget') !== targetKey) {
                settings.set('posTarget', targetKey);
            }
            layoutPosVisible = true;
            syncLayoutPosStatus();
            ui.open('LAYOUT_POS');
        }

        ui.onClick('BTN_LAYOUT_POS', () => {
            openLayoutPos(null);
        });

        ui.onClick('BTN_HUD_TO_POS', () => {
            openLayoutPos('hud_all');
        });

        ui.onClick('BTN_POS_LEFT', () => { nudgeSelectedPos(-1, 0); });
        ui.onClick('BTN_POS_RIGHT', () => { nudgeSelectedPos(1, 0); });
        ui.onClick('BTN_POS_UP', () => { nudgeSelectedPos(0, -1); });
        ui.onClick('BTN_POS_DOWN', () => { nudgeSelectedPos(0, 1); });
        ui.onClick('BTN_POS_RESET_ONE', () => {
            const cfg = currentPosTarget();
            if (cfg.xKey) settings.set(cfg.xKey, posDefault(cfg.xKey));
            settings.set(cfg.yKey, posDefault(cfg.yKey));
            syncLayoutPosStatus();
        });
        ui.onClick('BTN_POS_RESET_ALL', () => {
            Object.keys(POS_TARGETS).forEach((k) => {
                if (POS_TARGETS[k].xKey) settings.set(POS_TARGETS[k].xKey, posDefault(POS_TARGETS[k].xKey));
                settings.set(POS_TARGETS[k].yKey, posDefault(POS_TARGETS[k].yKey));
            });
            syncLayoutPosStatus();
        });

        ui.onClick('TAB_HUD', () => {
            ui.open('HUD');
        });

        ui.onClick('WIDGET_CHARGING', () => {
            // Auto-managed read-only status indicator: cannot be turned off while charging or enabled when not charging
            ui.enabled('WIDGET_CHARGING', false);
            ui.checked('WIDGET_CHARGING', Boolean(lastChargingActive));
        });

        ui.onClick('BTN_DIAG', () => {
            diagVisible = true;
            runtime.diagVisible = true;
            hub.syncDemand(settings.values, { diagVisible: true });
            tick(Date.now(), true);
            ui.open('DIAG');
        });

        ui.onClick('BTN_SEND_LOGS', () => {
            if (!runtime.logSender) return;
            const p = runtime.logSender.send();
            syncLogStatus(true);
            p.then(() => syncLogStatus(true)).catch(() => syncLogStatus(true));
        });

        ui.onClick('BTN_READ_NOW', () => {
            ui.text('BTN_READ_NOW', tr('Reading UDS...'));
            hub.pollNow().then(() => {
                ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now'));
                tick(Date.now(), true);
            }).catch(() => {
                ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now'));
            });
        });

        ui.onClick('BTN_PROBE_BRAKE', () => {
            lastProbeActive = true;
            ui.text('BTN_PROBE_BRAKE', tr('Recording Probe (30s)...'));
            hub.startProbe(30000).then(() => {
                tick(Date.now(), true);
            }).catch(() => {});
        });

        ui.onVisible((name, shown) => {
            if (name === 'MAIN') {
                mainVisible = shown;
                if (shown) tick(Date.now(), true);
            } else if (name === 'COCKPIT_NAV') {
                navVisible = shown;
                if (shown) {
                    syncCpSafeStatus(true);
                    syncCenterMapStatus(true);
                }
            } else if (name === 'CLUSTER' || name === 'WIDGETS') {
                clusterVisible = shown;
                if (shown) {
                    syncChargingWidgetCheckbox(computeModel(Date.now()), true);
                }
            } else if (name === 'ALERTS') {
                alertsVisible = shown;
                if (shown) syncAlertPreviewStatus(computeModel(Date.now()));
            } else if (name === 'LAYOUT_POS') {
                layoutPosVisible = shown;
                if (shown) syncLayoutPosStatus();
            } else if (name === 'DIAG') {
                diagVisible = shown;
                runtime.diagVisible = shown;
                hub.syncDemand(settings.values, { diagVisible: shown });
                if (shown) tick(Date.now(), true);
            }
        });

        tick(Date.now(), true);

        ctx.stop = runtime.cleanup;
        return runtime.cleanup;
    },
});
