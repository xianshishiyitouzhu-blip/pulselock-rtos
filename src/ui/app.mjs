/**
 * PulseLock RTOS — Pure ESM Interactive 5-Tab Clinical & Surgical Workbench
 * Zero external CDN dependencies; every dynamic HTML string is escaped via esc().
 */

import { formatHex32, verifyBlackboxChain } from '../core/blackbox.mjs';
import {
  ALARM,
  DERS,
  DRUG_LIBRARY,
  MAX_JOINT_TORQUE_NM,
  PulseLockController,
  STATE,
  evaluateSurgicalArm,
  getDrugProfile,
} from '../core/safety-kernel.mjs';
import {
  DEFAULT_QNX_TASKS,
  QNX_APS_PARTITIONS,
  QNX_IPC_NODES,
  computeRta,
} from '../core/rta-scheduler.mjs';
import {
  QNX_BUILDFILE_PREVIEW,
  QNX_DEVCTL_TABLE,
  QNX_SECPOL_PREVIEW,
  SCENARIOS,
  runScenarioById,
} from '../core/scenarios.mjs';
import { buildBlackboxCsv, buildVerificationMarkdown } from '../core/exporter.mjs';

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function downloadText(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 500);
}

// Application state
let ctrl = createFreshController();
let autoTimer = null;
let sweepTimer = null;
let lastVoterCmd = 12.0;
let lastVoterMon = 12.0;
let lastBattPct = 96;
let pendingPressure = 121;

let armInput = { theta1Deg: 25, theta2Deg: -30, extTorque1Nm: 1.5, extTorque2Nm: 0.8 };
let rtaState = { apsEnabled: true, stormExtraMs: 0 };

let activeScenarioId = SCENARIOS[0].id;
let blackboxMode = 'scenario'; // 'scenario' | 'live'
let displayedRecords = [];
let displayedTitle = '';
let displayedSnapshot = null;
let lastScenarioResult = null;

function createFreshController() {
  const c = new PulseLockController({ drugId: 'heparin', vtbiMl: 250 });
  c.runSelfTest();
  c.start();
  for (let i = 0; i < 14; i++) {
    c.step({
      rateCmdMlh: 12.0,
      rateMonMlh: 12.0,
      pressureMmhg: 120 + Math.sin(i * 0.5) * 3.0,
      batteryPct: 96,
      theta1Deg: 25,
      theta2Deg: -30,
    });
  }
  return c;
}

// DOM refs
const el = (id) => document.getElementById(id);

function initTabs() {
  const btns = document.querySelectorAll('.tab-btn');
  btns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      btns.forEach((b) => {
        const isAct = b === btn;
        b.classList.toggle('active', isAct);
        b.setAttribute('aria-selected', isAct ? 'true' : 'false');
      });
      document.querySelectorAll('.panel').forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${target}`);
      });
      if (target === 'blackbox' && blackboxMode === 'live') {
        loadLiveBlackbox();
      }
      renderAll();
    });
  });
}

function initDrugDropdown() {
  const sel = el('drug-select');
  sel.innerHTML = DRUG_LIBRARY.map(
    (d) => `<option value="${esc(d.id)}">${esc(d.name)} — ${esc(d.careArea)}</option>`
  ).join('');
  sel.value = ctrl.drugId;
  sel.addEventListener('change', () => {
    ctrl.selectDrug(sel.value);
    const prof = getDrugProfile(sel.value);
    el('rate-slider').value = String(prof.defaultRate);
    el('rate-input').value = prof.defaultRate.toFixed(1);
    lastVoterCmd = prof.defaultRate;
    lastVoterMon = prof.defaultRate;
    setDersFeedback('ok', `Loaded ${prof.name} (nominal ${prof.defaultRate.toFixed(1)} mL/h; hard max ${prof.hardMax.toFixed(1)} mL/h).`);
    renderAll();
  });
}

function setDersFeedback(kind, msg) {
  const box = el('ders-feedback');
  box.className = `status-box ${kind}`;
  box.textContent = msg;
}

function renderAlarmStrip(snap) {
  const strip = el('alarm-strip');
  const cls =
    snap.alarmCode === ALARM.HIGH
      ? 'high'
      : snap.alarmCode === ALARM.MEDIUM
        ? 'med'
        : snap.alarmCode === ALARM.LOW
          ? 'low'
          : 'ok';
  strip.className = `alarm-strip ${cls}`;
  const faultTag =
    snap.decodedFaults.length > 0
      ? ` | FAULTS: ${snap.decodedFaults.map((f) => f.code).join(', ')}`
      : '';
  el('alarm-text').textContent =
    `STATE: ${snap.state} | ALARM: ${snap.alarm} (${snap.alarmCadence}) | Valve: ${snap.valveClamped ? 'CLAMPED' : 'OPEN'} | Servo: ${snap.servoBraked ? 'BRAKED' : 'ENABLED'}${faultTag}`;
  el('alarm-meta').textContent =
    `100 Hz | Tick #${snap.tickCount} (${snap.clockMs} ms) | Last CRC: ${formatHex32(snap.lastCrc)}`;
}

function renderPumpTab(snap) {
  const kpis = [
    {
      label: 'FSM Safety State',
      value: snap.state,
      sub: snap.valveClamped ? 'Pinch valve CLAMPED' : 'Flow valve OPEN',
      cls: snap.stateCode >= STATE.SAFE_HOLD ? 'danger' : snap.stateCode === STATE.ACTIVE ? 'good' : '',
    },
    {
      label: 'Target / Active Rate',
      value: `${snap.stateCode === STATE.ACTIVE ? snap.targetRateMlh.toFixed(1) : '0.0'} mL/h`,
      sub: `Programmed: ${snap.targetRateMlh.toFixed(1)} mL/h (${snap.drug.name})`,
      cls: snap.stateCode === STATE.ACTIVE ? 'good' : 'warn',
    },
    {
      label: 'Line Pressure',
      value: `${snap.pressureMmhg.toFixed(1)} mmHg`,
      sub: 'Occlusion trip >= 750.0 mmHg',
      cls: snap.pressureMmhg >= 750 ? 'danger' : snap.pressureMmhg >= 500 ? 'warn' : '',
    },
    {
      label: 'Air-in-Line Window',
      value: `${snap.bubbleWindowUl.toFixed(1)} µL`,
      sub: 'Ultrasonic trip >= 50.0 µL',
      cls: snap.bubbleWindowUl >= 50 ? 'danger' : snap.bubbleWindowUl >= 25 ? 'warn' : 'good',
    },
  ];
  el('pump-kpis').innerHTML = kpis
    .map(
      (k) => `<div class="kpi ${esc(k.cls)}">
        <div class="label">${esc(k.label)}</div>
        <div class="value">${esc(k.value)}</div>
        <div class="sub">${esc(k.sub)}</div>
      </div>`
    )
    .join('');

  el('pump-tick-pill').textContent = `t = ${snap.clockMs} ms (${ctrl.waveform.length} samples)`;
  el('drug-conc').textContent = snap.drug.concentration;

  // Proposed rate & DERS range bar
  const proposed = Number(el('rate-input').value);
  el('rate-proposed-val').textContent = `${(Number.isFinite(proposed) ? proposed : 0).toFixed(1)} mL/h`;
  const prof = snap.drug;
  const barMax = Math.max(prof.hardMax * 1.4, proposed * 1.05, 50);
  const pct = (v) => Math.max(0, Math.min(100, (v / barMax) * 100)).toFixed(2);
  el('ders-bar-wrap').innerHTML = `
    <div style="display:flex;justify-content:space-between;font-size:11px;font-family:var(--mono);color:var(--muted);">
      <span>HardMin ${esc(prof.hardMin)}</span>
      <span>Soft ${esc(prof.softMin)}–${esc(prof.softMax)}</span>
      <span>HardMax ${esc(prof.hardMax)} mL/h</span>
    </div>
    <div class="ders-bar">
      <div style="position:absolute;left:0;width:${pct(prof.hardMin)}%;height:100%;background:#ef4444;"></div>
      <div style="position:absolute;left:${pct(prof.hardMin)}%;width:${(pct(prof.softMin) - pct(prof.hardMin)).toFixed(2)}%;height:100%;background:#f59e0b;"></div>
      <div style="position:absolute;left:${pct(prof.softMin)}%;width:${(pct(prof.softMax) - pct(prof.softMin)).toFixed(2)}%;height:100%;background:#14b8a6;"></div>
      <div style="position:absolute;left:${pct(prof.softMax)}%;width:${(pct(prof.hardMax) - pct(prof.softMax)).toFixed(2)}%;height:100%;background:#f59e0b;"></div>
      <div style="position:absolute;left:${pct(prof.hardMax)}%;width:${(100 - pct(prof.hardMax)).toFixed(2)}%;height:100%;background:#ef4444;"></div>
      <div class="ders-marker" style="left:${pct(Number.isFinite(proposed) ? proposed : 0)}%;"></div>
    </div>
  `;

  // Oscilloscope SVG
  const W = 760;
  const H = 280;
  const padL = 54;
  const padR = 20;
  const padT = 22;
  const padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const wf = ctrl.waveform;
  const maxP = 1000;
  const yP = (p) => padT + plotH - (Math.max(0, Math.min(maxP, p)) / maxP) * plotH;
  const yFlow = (f) => padT + plotH - (Math.max(0, Math.min(80, f)) / 80) * plotH;
  const xAt = (i) => padL + (wf.length > 1 ? (i / (wf.length - 1)) * plotW : plotW);

  const pLine = wf.map((s, i) => `${xAt(i).toFixed(1)},${yP(s.pressureMmhg).toFixed(1)}`).join(' ');
  const fLine = wf.map((s, i) => `${xAt(i).toFixed(1)},${yFlow(s.flowMlh).toFixed(1)}`).join(' ');
  const bBars = wf
    .map((s, i) => {
      if (s.bubbleUl <= 0.2) return '';
      const bh = Math.min(plotH, (s.bubbleUl / 100) * plotH);
      return `<rect x="${(xAt(i) - 4).toFixed(1)}" y="${(padT + plotH - bh).toFixed(1)}" width="8" height="${bh.toFixed(1)}" fill="${s.bubbleUl >= 50 ? '#ef4444' : '#f59e0b'}" opacity="0.65" />`;
    })
    .join('');

  el('pump-scope-svg').innerHTML = `
    <g stroke="#1a334a" stroke-width="1">
      ${[0, 250, 500, 750, 1000]
        .map(
          (v) => `<line x1="${padL}" y1="${yP(v).toFixed(1)}" x2="${W - padR}" y2="${yP(v).toFixed(1)}" />
                  <text x="${padL - 8}" y="${(yP(v) + 4).toFixed(1)}" text-anchor="end" fill="#7c98b0" font-size="10.5" font-family="monospace" stroke="none">${v}</text>`
        )
        .join('')}
    </g>
    <line x1="${padL}" y1="${yP(750).toFixed(1)}" x2="${W - padR}" y2="${yP(750).toFixed(1)}" stroke="#ef4444" stroke-dasharray="6,4" stroke-width="1.4" />
    <text x="${W - padR - 4}" y="${(yP(750) - 5).toFixed(1)}" text-anchor="end" fill="#fca5a5" font-size="10" font-family="monospace">Occlusion Limit (750 mmHg)</text>
    ${bBars}
    ${wf.length > 1 ? `<polyline fill="none" stroke="#38bdf8" stroke-width="2.4" points="${pLine}" />` : ''}
    ${wf.length > 1 ? `<polyline fill="none" stroke="#14b8a6" stroke-width="2.2" points="${fLine}" />` : ''}
    <g font-family="monospace" font-size="11">
      <rect x="${padL}" y="6" width="10" height="4" fill="#38bdf8" /><text x="${padL + 15}" y="12" fill="#bfe7ff">Pressure (mmHg)</text>
      <rect x="${padL + 145}" y="6" width="10" height="4" fill="#14b8a6" /><text x="${padL + 160}" y="12" fill="#99f6e4">Active Flow (mL/h, 0–80 scale)</text>
      <rect x="${padL + 385}" y="4" width="10" height="8" fill="#ef4444" opacity="0.7" /><text x="${padL + 400}" y="12" fill="#fecaca">Air Bubble Window (µL)</text>
    </g>
    <text x="${padL}" y="${H - 9}" fill="#7c98b0" font-size="10.5" font-family="monospace">Delivered VTBI: ${esc(snap.infusedMl.toFixed(5))} / ${esc(snap.vtbiMl.toFixed(0))} mL | Battery: ${esc(lastBattPct)}%</text>
  `;

  // Fault list
  const fl = el('pump-fault-list');
  if (snap.decodedFaults.length === 0) {
    fl.className = 'status-box ok';
    fl.textContent = 'No active or latched safety faults. Dual-channel voter nominal.';
  } else {
    fl.className = `status-box ${snap.alarmCode === ALARM.HIGH ? 'high' : 'warn'}`;
    fl.innerHTML = snap.decodedFaults
      .map((f) => {
        const isAct = (snap.activeFaults & f.bit) !== 0;
        const isLat = (snap.latchedFaults & f.bit) !== 0;
        const tag = isAct ? 'ACTIVE' : isLat ? 'LATCHED (ACK to clear)' : '';
        return `<div><strong>[${esc(f.prio)}] ${esc(f.code)}</strong> &mdash; ${esc(f.text)} <em>(${esc(tag)})</em></div>`;
      })
      .join('');
  }

  // Dual-channel voter box
  const diffPct = lastVoterCmd > 0.05 ? (Math.abs(lastVoterCmd - lastVoterMon) / lastVoterCmd) * 100 : 0;
  const voterOk = diffPct <= 2.0;
  const vp = el('voter-panel');
  vp.className = `status-box ${voterOk ? 'ok' : 'high'}`;
  vp.innerHTML = `
    <div>Channel A (Command): <strong>${esc(lastVoterCmd.toFixed(2))} mL/h</strong></div>
    <div>Channel B (Monitor): <strong>${esc(lastVoterMon.toFixed(2))} mL/h</strong></div>
    <div>Divergence: <strong>${esc(diffPct.toFixed(2))}%</strong> &mdash; ${voterOk ? 'AGREE (&le; 2.0%)' : 'DISAGREE FAULT TRIPPED'}</div>
  `;
}

function renderArmTab() {
  const zone = ctrl.organZone;
  const ev = evaluateSurgicalArm({ ...armInput, zone });

  const kpis = [
    {
      label: 'Commanded Tip (x, y)',
      value: `(${ev.tipX.toFixed(0)}, ${ev.tipY.toFixed(0)})`,
      sub: 'millimeters from shoulder',
      cls: '',
    },
    {
      label: 'Organ Clearance',
      value: `${ev.clearanceMm.toFixed(1)} mm`,
      sub: ev.hardGeofenceTrip ? 'BREACH: Servo hard-braked!' : ev.boundaryClamped ? 'Inside 18 mm guard band' : 'Safe margin outside fixture',
      cls: ev.hardGeofenceTrip ? 'danger' : ev.boundaryClamped ? 'warn' : 'good',
    },
    {
      label: 'Virtual Fixture Force',
      value: `${ev.repulsiveTorqueNm.toFixed(2)} Nm`,
      sub: ev.boundaryClamped ? `Clamped to (${ev.clampedX.toFixed(0)}, ${ev.clampedY.toFixed(0)})` : 'Passive (no contact)',
      cls: ev.boundaryClamped ? 'warn' : 'good',
    },
    {
      label: 'Peak Joint Torque',
      value: `${Math.max(ev.joint1TorqueNm, ev.joint2TorqueNm).toFixed(1)} Nm`,
      sub: `Hard limit: ${MAX_JOINT_TORQUE_NM.toFixed(1)} Nm`,
      cls: ev.torqueTrip ? 'danger' : 'good',
    },
  ];

  el('arm-kpis').innerHTML = kpis
    .map(
      (k) => `<div class="kpi ${esc(k.cls)}">
        <div class="label">${esc(k.label)}</div>
        <div class="value">${esc(k.value)}</div>
        <div class="sub">${esc(k.sub)}</div>
      </div>`
    )
    .join('');

  el('arm-t1-val').textContent = `${ev.theta1Deg.toFixed(1)}°`;
  el('arm-t2-val').textContent = `${ev.theta2Deg.toFixed(1)}°`;
  el('arm-e1-val').textContent = `${armInput.extTorque1Nm.toFixed(1)} Nm`;
  el('arm-e2-val').textContent = `${armInput.extTorque2Nm.toFixed(1)} Nm`;

  // Map workspace coords (x: -100..360, y: -120..300) into SVG (680x420)
  const scale = 1.1;
  const ox = 165;
  const oy = 315;
  const sx = (x) => ox + x * scale;
  const sy = (y) => oy - y * scale;

  const gridLines = [];
  for (let gx = -100; gx <= 400; gx += 50) {
    gridLines.push(`<line x1="${sx(gx)}" y1="15" x2="${sx(gx)}" y2="405" stroke="#132a3e" stroke-width="1" />`);
  }
  for (let gy = -50; gy <= 250; gy += 50) {
    gridLines.push(`<line x1="15" y1="${sy(gy)}" x2="665" y2="${sy(gy)}" stroke="#132a3e" stroke-width="1" />`);
  }

  el('arm-svg').innerHTML = `
    ${gridLines.join('')}
    <!-- Reach boundary circle (L1+L2 = 320 mm) -->
    <circle cx="${sx(0)}" cy="${sy(0)}" r="${320 * scale}" fill="none" stroke="#1f415d" stroke-dasharray="4,5" stroke-width="1.2" />
    <!-- Haptic guard band (radius + margin) -->
    <circle cx="${sx(zone.centerX)}" cy="${sy(zone.centerY)}" r="${(zone.radius + zone.margin) * scale}"
            fill="rgba(245, 158, 11, 0.12)" stroke="#f59e0b" stroke-dasharray="7,4" stroke-width="2" />
    <!-- Critical organ keep-out zone -->
    <circle cx="${sx(zone.centerX)}" cy="${sy(zone.centerY)}" r="${zone.radius * scale}"
            fill="rgba(239, 68, 68, 0.24)" stroke="#ef4444" stroke-width="2.5" />
    <text x="${sx(zone.centerX)}" y="${sy(zone.centerY) - 4}" text-anchor="middle" fill="#fecaca" font-size="11" font-family="monospace" font-weight="bold">KEEP-OUT</text>
    <text x="${sx(zone.centerX)}" y="${sy(zone.centerY) + 11}" text-anchor="middle" fill="#fca5a5" font-size="9.5" font-family="monospace">r = ${esc(zone.radius)} mm</text>

    <!-- Link 1 & Link 2 -->
    <line x1="${sx(0)}" y1="${sy(0)}" x2="${sx(ev.elbowX).toFixed(1)}" y2="${sy(ev.elbowY).toFixed(1)}"
          stroke="#38bdf8" stroke-width="9" stroke-linecap="round" />
    <line x1="${sx(ev.elbowX).toFixed(1)}" y1="${sy(ev.elbowY).toFixed(1)}" x2="${sx(ev.tipX).toFixed(1)}" y2="${sy(ev.tipY).toFixed(1)}"
          stroke="${ev.hardGeofenceTrip ? '#ef4444' : ev.boundaryClamped ? '#f59e0b' : '#14b8a6'}" stroke-width="7" stroke-linecap="round" />

    <!-- Joints -->
    <circle cx="${sx(0)}" cy="${sy(0)}" r="10" fill="#0f283d" stroke="#7dd3fc" stroke-width="2.5" />
    <circle cx="${sx(ev.elbowX).toFixed(1)}" cy="${sy(ev.elbowY).toFixed(1)}" r="7" fill="#0f283d" stroke="#7dd3fc" stroke-width="2" />
    <circle cx="${sx(ev.tipX).toFixed(1)}" cy="${sy(ev.tipY).toFixed(1)}" r="6"
            fill="${ev.hardGeofenceTrip ? '#ef4444' : '#ffffff'}" stroke="#041019" stroke-width="1.5" />

    ${ev.boundaryClamped
      ? `<line x1="${sx(ev.tipX).toFixed(1)}" y1="${sy(ev.tipY).toFixed(1)}" x2="${sx(ev.clampedX).toFixed(1)}" y2="${sy(ev.clampedY).toFixed(1)}"
               stroke="#22c55e" stroke-width="2.5" stroke-dasharray="3,2" />
         <circle cx="${sx(ev.clampedX).toFixed(1)}" cy="${sy(ev.clampedY).toFixed(1)}" r="7"
                 fill="#22c55e" stroke="#04131c" stroke-width="2" />
         <text x="${(sx(ev.clampedX) + 11).toFixed(1)}" y="${(sy(ev.clampedY) - 6).toFixed(1)}" fill="#86efac" font-size="10.5" font-family="monospace">Clamped Safe Tip</text>`
      : ''}

    <text x="18" y="26" fill="#9fb9ce" font-size="11" font-family="monospace">Base (0,0) &bull; Elbow (${ev.elbowX.toFixed(1)}, ${ev.elbowY.toFixed(1)}) &bull; Tip (${ev.tipX.toFixed(1)}, ${ev.tipY.toFixed(1)}) mm</text>
  `;

  const barHtml = [
    { label: 'Joint 1 (Shoulder)', val: ev.joint1TorqueNm },
    { label: 'Joint 2 (Elbow)', val: ev.joint2TorqueNm },
  ]
    .map((j) => {
      const w = Math.min(100, (j.val / (MAX_JOINT_TORQUE_NM * 1.25)) * 100).toFixed(1);
      const col = j.val > MAX_JOINT_TORQUE_NM ? '#ef4444' : j.val > MAX_JOINT_TORQUE_NM * 0.75 ? '#f59e0b' : '#14b8a6';
      return `<div style="margin-bottom:8px;font-size:12px;font-family:var(--mono);">
        <div style="display:flex;justify-content:space-between;"><span>${esc(j.label)}</span><strong>${esc(j.val.toFixed(2))} / ${esc(MAX_JOINT_TORQUE_NM.toFixed(1))} Nm</strong></div>
        <div class="meter"><div style="width:${w}%;background:${col};"></div></div>
      </div>`;
    })
    .join('');
  el('arm-torque-bars').innerHTML = barHtml;

  const box = el('arm-status-box');
  if (ev.hardGeofenceTrip || ev.torqueTrip) {
    box.className = 'status-box high';
    box.textContent = ev.hardGeofenceTrip
      ? `HARD TRIP: Tip penetrated keep-out circle (clearance ${ev.clearanceMm.toFixed(1)} mm <= 0). Click "Send Frame to Voter" to latch SAFE_HOLD & brake servo.`
      : `TORQUE TRIP: Joint torque exceeded ${MAX_JOINT_TORQUE_NM} Nm envelope.`;
  } else if (ev.boundaryClamped) {
    box.className = 'status-box warn';
    box.textContent = `VIRTUAL FIXTURE ACTIVE: Output clamped to safe perimeter (${ev.clampedX.toFixed(1)}, ${ev.clampedY.toFixed(1)}) mm with +${ev.repulsiveTorqueNm.toFixed(2)} Nm haptic pushback.`;
  } else {
    box.className = 'status-box ok';
    box.textContent = `CLEAR: ${ev.clearanceMm.toFixed(1)} mm clearance from critical vessel keep-out circle.`;
  }
}

function renderRtaTab() {
  const rta = computeRta(DEFAULT_QNX_TASKS, rtaState);
  el('storm-val').textContent =
    rtaState.stormExtraMs > 0 ? `+${rtaState.stormExtraMs} ms CPU burst` : '0 ms (Nominal)';
  const toggleBtn = el('btn-toggle-aps');
  toggleBtn.textContent = `QNX APS Partitioning: ${rtaState.apsEnabled ? 'ON' : 'OFF'}`;
  toggleBtn.className = `btn ${rtaState.apsEnabled ? 'primary' : 'danger'}`;

  const pill = el('rta-verdict-pill');
  if (rta.allSafetyCriticalPass) {
    pill.className = 'pill ok';
    pill.textContent = rtaState.stormExtraMs > 0 ? 'SAFETY ISOLATED (APS)' : 'ALL DEADLINES MET';
  } else {
    pill.className = 'pill high';
    pill.textContent = 'SAFETY DEADLINE MISS!';
  }

  el('rta-kpis').innerHTML = [
    { label: 'Total CPU Demand', value: `${rta.totalUtilPct}%`, sub: `Critical threads: ${rta.criticalUtilPct}%`, cls: rta.totalUtilPct > 100 ? 'danger' : 'good' },
    { label: 'Liu–Layland Bound (n=5)', value: `${rta.liuLaylandBoundPct}%`, sub: 'Exact RTA proves tighter margin', cls: '' },
    { label: 'SafetyVoter R_0', value: `${rta.rows[0].responseMs} ms`, sub: 'Deadline D_0 = 10.0 ms', cls: rta.rows[0].schedulable ? 'good' : 'danger' },
    { label: 'APS Isolation', value: rtaState.apsEnabled ? 'ENFORCED' : 'DISABLED', sub: rtaState.apsEnabled ? '45/25/20/10% guaranteed' : 'Blocking leaks into prio 63', cls: rtaState.apsEnabled ? 'good' : 'warn' },
  ]
    .map(
      (k) => `<div class="kpi ${esc(k.cls)}">
        <div class="label">${esc(k.label)}</div>
        <div class="value">${esc(k.value)}</div>
        <div class="sub">${esc(k.sub)}</div>
      </div>`
    )
    .join('');

  // Horizontal RTA bar chart (normalized vs each task's deadline D_i, capped at 160%)
  const barRows = rta.rows
    .map((t, idx) => {
      const y = 26 + idx * 36;
      const ratio = t.responseMs / t.deadlineMs;
      const maxX = 560;
      const dX = 210 + (1 / 1.6) * maxX;
      const rW = Math.min(maxX, (ratio / 1.6) * maxX);
      const col = t.schedulable ? (t.safetyCritical ? '#14b8a6' : '#38bdf8') : t.throttledByAps ? '#f59e0b' : '#ef4444';
      const statusTxt = t.schedulable ? 'PASS' : t.throttledByAps ? 'SHED (APS)' : 'MISS!';
      return `
        <text x="16" y="${y + 16}" fill="#dbeafe" font-size="12" font-family="monospace">${esc(t.name)} (p${esc(t.priority)})</text>
        <rect x="210" y="${y + 2}" width="${maxX}" height="20" rx="4" fill="#0d2133" stroke="#1e3a54" />
        <rect x="210" y="${y + 2}" width="${rW.toFixed(1)}" height="20" rx="4" fill="${col}" />
        <line x1="${dX.toFixed(1)}" y1="${y - 2}" x2="${dX.toFixed(1)}" y2="${y + 26}" stroke="#ef4444" stroke-width="1.5" stroke-dasharray="3,2" />
        <text x="782" y="${y + 16}" fill="${col}" font-size="11.5" font-family="monospace" font-weight="bold">${esc(t.responseMs)} / ${esc(t.deadlineMs)} ms ${esc(statusTxt)}</text>
      `;
    })
    .join('');
  el('rta-svg').innerHTML = `
    <text x="210" y="16" fill="#8ea9bf" font-size="10.5" font-family="monospace">0%</text>
    <text x="${(210 + (1 / 1.6) * 560).toFixed(1)}" y="16" text-anchor="middle" fill="#fca5a5" font-size="10.5" font-family="monospace">Deadline (100% D_i)</text>
    <text x="770" y="16" text-anchor="end" fill="#8ea9bf" font-size="10.5" font-family="monospace">160% D_i</text>
    ${barRows}
  `;

  el('rta-table').innerHTML = `
    <thead>
      <tr>
        <th>Thread</th><th>APS Partition</th><th>Prio</th><th>C_i (ms)</th><th>Blocking B_i</th><th>T_i / D_i</th><th>Exact R_i</th><th>Slack</th><th>Iters</th><th>Status</th>
      </tr>
    </thead>
    <tbody>
      ${rta.rows
        .map(
          (t) => `<tr class="${!t.schedulable ? (t.throttledByAps ? 'warn-row' : 'bad-row') : ''}">
            <td>${esc(t.name)}</td>
            <td>${esc(t.qnxPartition)}</td>
            <td>${esc(t.priority)}</td>
            <td>${esc(t.effectiveWcetMs)}</td>
            <td>${esc(t.blockingMs)}</td>
            <td>${esc(t.periodMs)}</td>
            <td><strong>${esc(t.responseMs)} ms</strong></td>
            <td>${esc(t.slackMs)} ms</td>
            <td>${esc(t.iterations)}</td>
            <td>${esc(t.schedulable ? 'PASS' : t.throttledByAps ? 'SHED (APS)' : 'DEADLINE MISS')}</td>
          </tr>`
        )
        .join('')}
    </tbody>
  `;

  // Microkernel IPC SVG
  el('ipc-svg').innerHTML = `
    <defs>
      <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
      </marker>
    </defs>
    <rect x="20" y="26" width="155" height="44" rx="8" fill="#10293e" stroke="#38bdf8" />
    <text x="97" y="46" text-anchor="middle" fill="#e0f2fe" font-size="11" font-family="monospace">pulselock_sensor_t</text>
    <text x="97" y="61" text-anchor="middle" fill="#7dd3fc" font-size="9.5" font-family="monospace">sensors_rt (25% APS)</text>

    <rect x="20" y="102" width="155" height="44" rx="8" fill="#10293e" stroke="#14b8a6" />
    <text x="97" y="122" text-anchor="middle" fill="#ccfbf1" font-size="11" font-family="monospace">CLOCK_MONOTONIC</text>
    <text x="97" y="137" text-anchor="middle" fill="#5eead4" font-size="9.5" font-family="monospace">SIGEV_PULSE 100 Hz</text>

    <rect x="20" y="178" width="155" height="44" rx="8" fill="#1c2432" stroke="#f59e0b" />
    <text x="97" y="198" text-anchor="middle" fill="#fef3c7" font-size="11" font-family="monospace">pulselock_telemetry_t</text>
    <text x="97" y="213" text-anchor="middle" fill="#fcd34d" font-size="9.5" font-family="monospace">READ-ONLY (10% APS)</text>

    <rect x="218" y="74" width="150" height="100" rx="12" fill="#0d3138" stroke="#14b8a6" stroke-width="2.2" />
    <text x="293" y="106" text-anchor="middle" fill="#99f6e4" font-size="12" font-family="monospace" font-weight="bold">/dev/pulselock</text>
    <text x="293" y="124" text-anchor="middle" fill="#e6f1f8" font-size="10" font-family="monospace">pulselock_resmgr</text>
    <text x="293" y="140" text-anchor="middle" fill="#5eead4" font-size="9.5" font-family="monospace">safety_crit (45% APS)</text>
    <text x="293" y="156" text-anchor="middle" fill="#8ea9bf" font-size="9" font-family="monospace">FIFO prio 63 | non-root</text>

    <rect x="405" y="48" width="135" height="52" rx="8" fill="#10293e" stroke="#22c55e" />
    <text x="472" y="71" text-anchor="middle" fill="#bbf7d0" font-size="11" font-family="monospace">/dev/slog2</text>
    <text x="472" y="87" text-anchor="middle" fill="#86efac" font-size="9.5" font-family="monospace">Audit trace ring</text>

    <rect x="405" y="144" width="135" height="52" rx="8" fill="#10293e" stroke="#ef4444" />
    <text x="472" y="167" text-anchor="middle" fill="#fecaca" font-size="11" font-family="monospace">/proc/ham</text>
    <text x="472" y="183" text-anchor="middle" fill="#fca5a5" font-size="9.5" font-family="monospace">HA watchdog restart</text>

    <line x1="175" y1="48" x2="216" y2="100" stroke="#38bdf8" stroke-width="1.8" marker-end="url(#arr)" />
    <line x1="175" y1="124" x2="216" y2="124" stroke="#14b8a6" stroke-width="1.8" marker-end="url(#arr)" />
    <line x1="175" y1="200" x2="216" y2="152" stroke="#f59e0b" stroke-width="1.6" stroke-dasharray="4,2" marker-end="url(#arr)" />
    <line x1="368" y1="108" x2="403" y2="78" stroke="#22c55e" stroke-width="1.8" marker-end="url(#arr)" />
    <line x1="368" y1="142" x2="403" y2="168" stroke="#ef4444" stroke-width="1.8" marker-end="url(#arr)" />
  `;

  el('ipc-table').innerHTML = `
    <thead><tr><th>Source</th><th>Target</th><th>IPC Method</th><th>secpol</th></tr></thead>
    <tbody>
      ${QNX_IPC_NODES.map(
        (n) => `<tr><td>${esc(n.from)}</td><td>${esc(n.to)}</td><td>${esc(n.method)}</td><td>${esc(n.perm)}</td></tr>`
      ).join('')}
    </tbody>
    <thead><tr><th colspan="2">APS Partition</th><th>Budget</th><th>Class</th></tr></thead>
    <tbody>
      ${QNX_APS_PARTITIONS.map(
        (p) => `<tr><td colspan="2">${esc(p.id)} &mdash; ${esc(p.desc)}</td><td>${esc(p.budgetPct)}%</td><td>${p.critical ? 'CRITICAL' : 'BEST-EFFORT'}</td></tr>`
      ).join('')}
    </tbody>
  `;
}

function loadScenario(id) {
  activeScenarioId = id;
  blackboxMode = 'scenario';
  const res = runScenarioById(id);
  lastScenarioResult = res;
  displayedRecords = res.controller.records.map((r) => ({ ...r }));
  displayedTitle = res.title;
  displayedSnapshot = res.snapshot;
}

function loadLiveBlackbox() {
  blackboxMode = 'live';
  displayedRecords = ctrl.records.map((r) => ({ ...r }));
  displayedTitle = 'Live Interactive Workbench Session';
  displayedSnapshot = ctrl.snapshot();
}

function renderBlackboxTab() {
  el('scenario-grid').innerHTML = SCENARIOS.map(
    (s) => `<div class="scenario-card ${blackboxMode === 'scenario' && activeScenarioId === s.id ? 'selected' : ''}" data-sc="${esc(s.id)}">
      <div style="font-size:10.5px;font-family:var(--mono);color:#67f3e3;">${esc(s.category)}</div>
      <h4>${esc(s.title)}</h4>
      <p>${esc(s.summary)}</p>
    </div>`
  ).join('');

  el('scenario-grid').querySelectorAll('.scenario-card').forEach((card) => {
    card.addEventListener('click', () => {
      loadScenario(card.getAttribute('data-sc'));
      renderBlackboxTab();
    });
  });

  const banner = el('scenario-banner');
  if (blackboxMode === 'scenario' && lastScenarioResult) {
    banner.className = `status-box ${lastScenarioResult.outcome === 'PASS' ? 'ok' : 'high'}`;
    banner.textContent = `[${lastScenarioResult.outcome}] ${lastScenarioResult.title}: ${lastScenarioResult.headline}`;
  } else {
    banner.className = 'status-box ok';
    banner.textContent = `Inspecting live interactive controller flight recorder (${displayedRecords.length} records).`;
  }

  const check = verifyBlackboxChain(displayedRecords);
  const pill = el('bb-status-pill');
  pill.className = `pill ${check.valid ? 'ok' : 'high'}`;
  pill.textContent = check.valid ? 'CHAIN VALID' : 'TAMPER DETECTED';

  const vbox = el('bb-verify-box');
  vbox.className = `status-box ${check.valid ? 'ok' : 'high'}`;
  vbox.textContent = check.valid
    ? `INTEGRITY PASS: ${check.reason}`
    : `INTEGRITY FAILED: ${check.reason}`;

  el('bb-table').innerHTML = `
    <thead>
      <tr>
        <th>Seq</th><th>Tick</th><th>State</th><th>Alarm</th><th>Rate</th><th>Pressure</th><th>Clearance</th><th>Prev CRC</th><th>CRC-32</th><th>Event Note</th>
      </tr>
    </thead>
    <tbody>
      ${displayedRecords
        .map((r) => {
          const isBad = !check.valid && r.seq === check.badSeq;
          return `<tr class="${isBad ? 'bad-row' : ''}">
            <td>#${esc(r.seq)}</td>
            <td>${esc(r.tickMs)} ms</td>
            <td>${esc(r.stateName)}</td>
            <td>${esc(r.alarmName)}</td>
            <td>${esc((r.rateCentiMlh / 100).toFixed(2))}</td>
            <td>${esc((r.pressureDeciMmhg / 10).toFixed(1))}</td>
            <td>${esc((r.clearanceDeciMm / 10).toFixed(1))}</td>
            <td>${esc(formatHex32(r.prevCrc))}</td>
            <td><strong>${esc(formatHex32(r.crc32))}</strong></td>
            <td>${esc(r.note)}</td>
          </tr>`;
        })
        .join('')}
    </tbody>
  `;
}

function renderTargetTab() {
  el('devctl-table').innerHTML = `
    <thead><tr><th>Command</th><th>Dir</th><th>Code</th><th>Payload</th><th>Behavior</th></tr></thead>
    <tbody>
      ${QNX_DEVCTL_TABLE.map(
        (d) => `<tr><td><strong>${esc(d.name)}</strong></td><td>${esc(d.dir)}</td><td>${esc(d.code)}</td><td>${esc(d.payload)}</td><td>${esc(d.desc)}</td></tr>`
      ).join('')}
    </tbody>
  `;
  el('preview-buildfile').textContent = QNX_BUILDFILE_PREVIEW;
  el('preview-secpol').textContent = QNX_SECPOL_PREVIEW;
}

function renderAll() {
  const snap = ctrl.snapshot();
  renderAlarmStrip(snap);
  renderPumpTab(snap);
  renderArmTab();
  renderRtaTab();
  renderBlackboxTab();
}

function stepNominal(overrides = {}, note = '') {
  const jitter = Math.sin((ctrl.tickCount + 1) * 0.5) * 2.2;
  const cmd = ctrl.targetRateMlh;
  const mon = overrides.rateMonMlh !== undefined ? overrides.rateMonMlh : cmd;
  lastVoterCmd = cmd;
  lastVoterMon = mon;
  const pressure = overrides.pressureMmhg !== undefined ? overrides.pressureMmhg : pendingPressure + jitter;
  ctrl.step(
    {
      rateCmdMlh: cmd,
      rateMonMlh: mon,
      pressureMmhg: pressure,
      bubbleUlTick: overrides.bubbleUlTick ?? 0,
      batteryPct: overrides.batteryPct ?? lastBattPct,
      theta1Deg: overrides.theta1Deg ?? armInput.theta1Deg,
      theta2Deg: overrides.theta2Deg ?? armInput.theta2Deg,
      extTorque1Nm: overrides.extTorque1Nm ?? armInput.extTorque1Nm,
      extTorque2Nm: overrides.extTorque2Nm ?? armInput.extTorque2Nm,
      estopPressed: overrides.estopPressed ?? false,
    },
    note
  );
  if (blackboxMode === 'live') loadLiveBlackbox();
  renderAll();
}

function bindEvents() {
  el('rate-slider').addEventListener('input', (e) => {
    el('rate-input').value = Number(e.target.value).toFixed(1);
    renderPumpTab(ctrl.snapshot());
  });
  el('rate-input').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) el('rate-slider').value = String(Math.min(140, Math.max(0, v)));
    renderPumpTab(ctrl.snapshot());
  });

  const applyRate = (overrideSoft) => {
    const val = Number(el('rate-input').value);
    const res = ctrl.setRate(val, { overrideSoft });
    if (res.status === DERS.HARD_HIGH || res.status === DERS.HARD_LOW) {
      setDersFeedback('high', `BLOCKED (${res.status}): ${val.toFixed(1)} mL/h violates hard drug-library ceiling! Active rate stays ${res.targetRateMlh.toFixed(1)} mL/h.`);
    } else if (!res.accepted) {
      setDersFeedback('warn', `SOFT WARNING (${res.status}): ${val.toFixed(1)} mL/h outside routine range. Click "Override Soft Limit" to confirm.`);
    } else if (overrideSoft && (res.status === DERS.SOFT_HIGH || res.status === DERS.SOFT_LOW)) {
      setDersFeedback('warn', `OVERRIDE ACCEPTED (${res.status}): Rate updated to ${res.targetRateMlh.toFixed(1)} mL/h with LOW advisory.`);
    } else {
      setDersFeedback('ok', `ACCEPTED (${res.status}): Rate set to ${res.targetRateMlh.toFixed(1)} mL/h.`);
    }
    lastVoterCmd = ctrl.targetRateMlh;
    lastVoterMon = ctrl.targetRateMlh;
    if (blackboxMode === 'live') loadLiveBlackbox();
    renderAll();
  };

  el('btn-apply-rate').addEventListener('click', () => applyRate(false));
  el('btn-override-soft').addEventListener('click', () => applyRate(true));
  el('btn-test-10x').addEventListener('click', () => {
    const prof = getDrugProfile(ctrl.drugId);
    const errRate = Number((prof.defaultRate * 10).toFixed(1));
    el('rate-input').value = errRate.toFixed(1);
    el('rate-slider').value = String(Math.min(140, errRate));
    applyRate(false);
  });

  el('btn-start').addEventListener('click', () => {
    const ok = ctrl.start();
    if (!ok) {
      setDersFeedback('high', 'START REJECTED: Clear active faults and press Clinician ACK before resuming.');
    }
    renderAll();
  });
  el('btn-pause').addEventListener('click', () => {
    ctrl.pause();
    renderAll();
  });
  el('btn-step').addEventListener('click', () => stepNominal());
  el('btn-autoplay').addEventListener('click', () => {
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
      el('btn-autoplay').textContent = 'Auto-Run: OFF';
    } else {
      autoTimer = setInterval(() => stepNominal(), 260);
      el('btn-autoplay').textContent = 'Auto-Run: ON';
    }
  });
  el('btn-purge').addEventListener('click', () => {
    pendingPressure = 122;
    lastBattPct = 96;
    armInput = { theta1Deg: 25, theta2Deg: -30, extTorque1Nm: 1.5, extTorque2Nm: 0.8 };
    syncArmSliders();
    for (let i = 0; i < 12; i++) {
      ctrl.step(
        {
          rateCmdMlh: ctrl.targetRateMlh,
          rateMonMlh: ctrl.targetRateMlh,
          pressureMmhg: 120,
          bubbleUlTick: 0,
          batteryPct: 96,
          theta1Deg: 25,
          theta2Deg: -30,
        },
        'Purge & sensor clear tick'
      );
    }
    lastVoterCmd = ctrl.targetRateMlh;
    lastVoterMon = ctrl.targetRateMlh;
    renderAll();
  });
  el('btn-ack').addEventListener('click', () => {
    const ok = ctrl.acknowledgeAlarms();
    if (!ok) {
      setDersFeedback('high', 'ACK REJECTED: Underlying HIGH fault is still active! Purge line / return arm to safe pose first.');
    } else {
      setDersFeedback('ok', 'Latched alarms cleared -> controller in IDLE. Press Start to resume.');
    }
    renderAll();
  });
  el('btn-estop').addEventListener('click', () => {
    ctrl.triggerEstop();
    renderAll();
  });
  el('btn-inj-air').addEventListener('click', () => stepNominal({ bubbleUlTick: 65 }, 'INJECT: 65 uL ultrasonic air bubble'));
  el('btn-inj-occ').addEventListener('click', () => {
    pendingPressure = 920;
    stepNominal({ pressureMmhg: 920 }, 'INJECT: 920 mmHg downstream occlusion');
  });
  el('btn-inj-voter').addEventListener('click', () => {
    const drifted = ctrl.targetRateMlh * 1.06;
    stepNominal({ rateMonMlh: drifted }, 'INJECT: +6% dual-channel monitor drift');
  });
  el('btn-inj-batt').addEventListener('click', () => {
    lastBattPct = 11;
    stepNominal({ batteryPct: 11 }, 'INJECT: Backup battery 11%');
  });
  el('btn-reset').addEventListener('click', () => {
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
      el('btn-autoplay').textContent = 'Auto-Run: OFF';
    }
    pendingPressure = 121;
    lastBattPct = 96;
    armInput = { theta1Deg: 25, theta2Deg: -30, extTorque1Nm: 1.5, extTorque2Nm: 0.8 };
    syncArmSliders();
    ctrl = createFreshController();
    el('drug-select').value = ctrl.drugId;
    el('rate-input').value = ctrl.targetRateMlh.toFixed(1);
    el('rate-slider').value = String(ctrl.targetRateMlh);
    lastVoterCmd = ctrl.targetRateMlh;
    lastVoterMon = ctrl.targetRateMlh;
    setDersFeedback('ok', 'POST passed (CRC-32 = 0xCBF43926). Controller reset to nominal Heparin 12.0 mL/h.');
    renderAll();
  });

  // Tab 2: Surgical arm controls
  const syncArm = () => {
    armInput.theta1Deg = Number(el('arm-t1').value);
    armInput.theta2Deg = Number(el('arm-t2').value);
    armInput.extTorque1Nm = Number(el('arm-e1').value);
    armInput.extTorque2Nm = Number(el('arm-e2').value);
    renderArmTab();
  };
  ['arm-t1', 'arm-t2', 'arm-e1', 'arm-e2'].forEach((id) => el(id).addEventListener('input', syncArm));

  el('btn-arm-safe').addEventListener('click', () => {
    armInput = { theta1Deg: 25, theta2Deg: -30, extTorque1Nm: 1.5, extTorque2Nm: 0.8 };
    syncArmSliders();
    renderArmTab();
  });
  el('btn-arm-guard').addEventListener('click', () => {
    armInput = { theta1Deg: 62, theta2Deg: -77, extTorque1Nm: 2.0, extTorque2Nm: 1.0 };
    syncArmSliders();
    renderArmTab();
  });
  el('btn-arm-breach').addEventListener('click', () => {
    armInput = { theta1Deg: 78, theta2Deg: -95, extTorque1Nm: 2.0, extTorque2Nm: 1.0 };
    syncArmSliders();
    renderArmTab();
  });
  el('btn-arm-sweep').addEventListener('click', () => {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
      return;
    }
    const pts = [
      [25, -30], [38, -46], [50, -62], [58, -72], [62, -77], [64, -79], [72, -88], [78, -95],
    ];
    let idx = 0;
    sweepTimer = setInterval(() => {
      const [t1, t2] = pts[idx++];
      armInput.theta1Deg = t1;
      armInput.theta2Deg = t2;
      syncArmSliders();
      renderArmTab();
      if (idx >= pts.length) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
    }, 280);
  });
  el('btn-arm-commit').addEventListener('click', () => {
    stepNominal({ ...armInput }, `Surgical pose (${armInput.theta1Deg}°, ${armInput.theta2Deg}°)`);
  });

  // Tab 3: RTA controls
  el('storm-slider').addEventListener('input', (e) => {
    rtaState.stormExtraMs = Number(e.target.value);
    renderRtaTab();
  });
  el('btn-toggle-aps').addEventListener('click', () => {
    rtaState.apsEnabled = !rtaState.apsEnabled;
    renderRtaTab();
  });
  el('btn-storm-18').addEventListener('click', () => {
    rtaState.stormExtraMs = 18;
    el('storm-slider').value = '18';
    renderRtaTab();
  });
  el('btn-storm-0').addEventListener('click', () => {
    rtaState.stormExtraMs = 0;
    el('storm-slider').value = '0';
    renderRtaTab();
  });

  // Tab 4: Black-box tamper & exports
  el('btn-bb-live').addEventListener('click', () => {
    loadLiveBlackbox();
    renderBlackboxTab();
  });
  el('btn-bb-tamper').addEventListener('click', () => {
    if (displayedRecords.length >= 2) {
      const idx = Math.min(2, displayedRecords.length - 1);
      displayedRecords[idx] = {
        ...displayedRecords[idx],
        pressureDeciMmhg: displayedRecords[idx].pressureDeciMmhg + 150,
        note: `${displayedRecords[idx].note} [TAMPERED +15.0 mmHg]`,
      };
      renderBlackboxTab();
    }
  });
  el('btn-bb-restore').addEventListener('click', () => {
    if (blackboxMode === 'scenario') loadScenario(activeScenarioId);
    else loadLiveBlackbox();
    renderBlackboxTab();
  });
  el('btn-export-csv').addEventListener('click', () => {
    const csv = buildBlackboxCsv(displayedRecords, { provenance: 'synthetic_benchmark' });
    downloadText('pulselock-blackbox.csv', csv, 'text/csv;charset=utf-8');
  });
  el('btn-export-md').addEventListener('click', () => {
    const rta = computeRta(DEFAULT_QNX_TASKS, rtaState);
    const md = buildVerificationMarkdown({
      title: displayedTitle,
      snapshot: displayedSnapshot || ctrl.snapshot(),
      integrity: verifyBlackboxChain(displayedRecords),
      rtaReport: rta,
      records: displayedRecords,
    });
    downloadText('pulselock-verification-report.md', md, 'text/markdown;charset=utf-8');
  });
  el('btn-export-json').addEventListener('click', () => {
    const payload = {
      provenance: 'synthetic_benchmark',
      title: displayedTitle,
      integrity: verifyBlackboxChain(displayedRecords),
      snapshot: displayedSnapshot || ctrl.snapshot(),
      records: displayedRecords,
    };
    downloadText('pulselock-trace.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  });
}

function syncArmSliders() {
  el('arm-t1').value = String(armInput.theta1Deg);
  el('arm-t2').value = String(armInput.theta2Deg);
  el('arm-e1').value = String(armInput.extTorque1Nm);
  el('arm-e2').value = String(armInput.extTorque2Nm);
}

initTabs();
initDrugDropdown();
loadScenario(SCENARIOS[0].id);
renderTargetTab();
bindEvents();
renderAll();
