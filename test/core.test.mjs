import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeRecordCrc,
  crc32Ascii,
  createBlackboxRecord,
  formatHex32,
  verifyBlackboxChain,
} from '../src/core/blackbox.mjs';
import {
  ALARM,
  DERS,
  DRUG_LIBRARY,
  FAULT,
  PulseLockController,
  STATE,
  arbitrateAlarm,
  checkDers,
  evaluateSurgicalArm,
} from '../src/core/safety-kernel.mjs';
import {
  DEFAULT_QNX_TASKS,
  computeRta,
  liuLaylandBound,
} from '../src/core/rta-scheduler.mjs';
import { SCENARIOS } from '../src/core/scenarios.mjs';
import {
  buildBlackboxCsv,
  buildVerificationMarkdown,
  escapeCsvCell,
} from '../src/core/exporter.mjs';

describe('IEEE 802.3 CRC-32 & Chained Black-Box Recorder', () => {
  it('matches standard IEEE 802.3 CRC-32 check vector "123456789" -> 0xCBF43926', () => {
    const digest = crc32Ascii('123456789');
    assert.equal(digest, 0xcbf43926);
    assert.equal(formatHex32(digest), '0xCBF43926');
  });

  it('builds deterministic 30-byte LE chained records and detects payload or link tampering', () => {
    const r1 = createBlackboxRecord({
      seq: 1,
      tickMs: 0,
      stateCode: STATE.BOOT_SELF_TEST,
      stateName: 'BOOT_SELF_TEST',
      alarmCode: ALARM.NONE,
      alarmName: 'NONE',
      faultMask: 0,
      rateMlh: 0,
      pressureMmhg: 120.0,
      clearanceMm: 88.2,
      prevCrc: 0,
      note: 'init',
    });
    const r2 = createBlackboxRecord({
      seq: 2,
      tickMs: 10,
      stateCode: STATE.ACTIVE,
      stateName: 'ACTIVE',
      alarmCode: ALARM.NONE,
      alarmName: 'NONE',
      faultMask: 0,
      rateMlh: 12.0,
      pressureMmhg: 125.5,
      clearanceMm: 88.2,
      prevCrc: r1.crc32,
      note: 'tick',
    });

    assert.equal(computeRecordCrc(r1), r1.crc32);
    assert.equal(verifyBlackboxChain([r1, r2]).valid, true);

    // Golden cross-language C11 <-> ESM parity check (matches qnx/tests/test_pulselock_c.c)
    const parityCtrl = new PulseLockController({ drugId: 'heparin', vtbiMl: 250 });
    parityCtrl.runSelfTest();
    parityCtrl.start();
    assert.equal(parityCtrl.records[0].crc32, 0xa710e5c4);
    assert.equal(parityCtrl.records[1].crc32, 0xa0efeb1c);
    assert.equal(parityCtrl.records[2].crc32, 0x6650bc8d);

    // Payload tamper on r2
    const tampered = { ...r2, pressureDeciMmhg: r2.pressureDeciMmhg + 50 };
    const v1 = verifyBlackboxChain([r1, tampered]);
    assert.equal(v1.valid, false);
    assert.equal(v1.badSeq, 2);

    // Broken prevCrc link (even with recomputed digest)
    const unlinked = { ...r2, prevCrc: 0xdeadbeef };
    unlinked.crc32 = computeRecordCrc(unlinked);
    const v2 = verifyBlackboxChain([r1, unlinked]);
    assert.equal(v2.valid, false);
    assert.equal(v2.badSeq, 2);
  });
});

describe('DERS Drug Library Guardrails & Controller Lifecycle', () => {
  it('enforces hard and soft drug-library bounds and blocks 10x decimal overdoses', () => {
    assert.equal(DRUG_LIBRARY.length, 4);
    assert.equal(checkDers('heparin', 12.0), DERS.OK);
    assert.equal(checkDers('heparin', 3.0), DERS.SOFT_LOW);
    assert.equal(checkDers('heparin', 28.0), DERS.SOFT_HIGH);
    assert.equal(checkDers('heparin', 120.0), DERS.HARD_HIGH);
    assert.equal(checkDers('heparin', 0.5), DERS.HARD_LOW);
    assert.equal(checkDers('heparin', Number.NaN), DERS.HARD_LOW);

    const c = new PulseLockController({ drugId: 'heparin', vtbiMl: 250 });
    assert.equal(c.provenance, 'synthetic_benchmark');
    assert.equal(c.start(), false, 'Cannot start before POST self-test');
    assert.equal(c.runSelfTest(), true);

    const blocked = c.setRate(120.0);
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.status, DERS.HARD_HIGH);
    assert.equal(c.targetRateMlh, 12.0);
    assert.notEqual(c.activeFaults & FAULT.DERS_HARD_LIMIT, 0);

    const softWait = c.setRate(28.0, { overrideSoft: false });
    assert.equal(softWait.accepted, false);
    assert.equal(c.targetRateMlh, 12.0);

    const softOk = c.setRate(28.0, { overrideSoft: true });
    assert.equal(softOk.accepted, true);
    assert.equal(c.targetRateMlh, 28.0);
  });

  it('clamps valve on 65 uL air bubble, rejects premature ACK, and retains HIGH latch until purge', () => {
    const c = new PulseLockController({ drugId: 'heparin', vtbiMl: 250 });
    c.runSelfTest();
    assert.equal(c.start(), true);

    c.step({ rateCmdMlh: 12, rateMonMlh: 12, pressureMmhg: 120, bubbleUlTick: 65 });
    assert.equal(c.state, STATE.SAFE_HOLD);
    assert.equal(c.valveClamped, true);
    assert.equal(c.servoBraked, true);
    assert.equal(c.alarmPrio, ALARM.HIGH);
    assert.equal(c.acknowledgeAlarms(), false);

    for (let i = 0; i < 12; i++) {
      c.step({ rateCmdMlh: 12, rateMonMlh: 12, pressureMmhg: 120, bubbleUlTick: 0 });
    }
    assert.equal(c.activeFaults & FAULT.AIR_IN_LINE, 0);
    assert.notEqual(c.latchedFaults & FAULT.AIR_IN_LINE, 0);
    assert.equal(c.alarmPrio, ALARM.HIGH);

    assert.equal(c.acknowledgeAlarms(), true);
    assert.equal(c.state, STATE.IDLE);
    assert.equal(c.alarmPrio, ALARM.NONE);
  });

  it('trips downstream occlusion on static limit (>= 750 mmHg) and rapid slope spikes', () => {
    const c = new PulseLockController({ drugId: 'insulin', vtbiMl: 100 });
    c.runSelfTest();
    c.start();
    // +5 mmHg in 10 ms = +500 mmHg/s > 420 mmHg/s derivative threshold
    c.step({ rateCmdMlh: 4.5, rateMonMlh: 4.5, pressureMmhg: 125.0 });
    assert.notEqual(c.activeFaults & FAULT.OCCLUSION, 0);
    assert.equal(c.state, STATE.SAFE_HOLD);
  });

  it('enforces dual-channel voter >2% divergence and IEC 60601-1-8 alarm preemption', () => {
    assert.equal(arbitrateAlarm(FAULT.SOFT_LIMIT_WARN), ALARM.LOW);
    assert.equal(arbitrateAlarm(FAULT.SOFT_LIMIT_WARN | FAULT.BATTERY_LOW), ALARM.MEDIUM);
    assert.equal(arbitrateAlarm(FAULT.BATTERY_LOW | FAULT.CHANNEL_DISAGREE), ALARM.HIGH);

    const c = new PulseLockController({ drugId: 'norepinephrine', vtbiMl: 250 });
    c.runSelfTest();
    c.start();
    c.step({ rateCmdMlh: 10.0, rateMonMlh: 10.6, pressureMmhg: 120, batteryPct: 10 });
    assert.notEqual(c.activeFaults & FAULT.CHANNEL_DISAGREE, 0);
    assert.notEqual(c.activeFaults & FAULT.BATTERY_LOW, 0);
    assert.equal(c.alarmPrio, ALARM.HIGH);
    assert.equal(c.state, STATE.SAFE_HOLD);
  });
});

describe('2-DOF Surgical Robot Kinematics & Virtual Fixture Geofence', () => {
  it('computes exact forward kinematics, guard-band clamping, hard keep-out trip, and torque envelope', () => {
    const zone = { centerX: 165, centerY: 115, radius: 45, margin: 18 };

    const stretched = evaluateSurgicalArm({ theta1Deg: 0, theta2Deg: 0, extTorque1Nm: 1, extTorque2Nm: 0.5, zone });
    assert.ok(Math.abs(stretched.elbowX - 180) < 1e-6);
    assert.ok(Math.abs(stretched.tipX - 320) < 1e-6);
    assert.ok(Math.abs(stretched.tipY - 0) < 1e-6);
    assert.equal(stretched.boundaryClamped, false);
    assert.equal(stretched.hardGeofenceTrip, false);

    // Guard-band only (0 < clearance < 18 mm): t1=62, t2=-77 -> clearance ~ +10.27 mm
    const guard = evaluateSurgicalArm({ theta1Deg: 62, theta2Deg: -77, extTorque1Nm: 2, extTorque2Nm: 1, zone });
    assert.equal(guard.boundaryClamped, true);
    assert.equal(guard.hardGeofenceTrip, false);
    assert.ok(guard.clearanceMm > 0 && guard.clearanceMm < zone.margin);
    const dGuard = Math.hypot(guard.clampedX - zone.centerX, guard.clampedY - zone.centerY);
    assert.ok(Math.abs(dGuard - (zone.radius + zone.margin)) < 1e-4);

    // Hard keep-out breach
    const breach = evaluateSurgicalArm({ theta1Deg: 78, theta2Deg: -95, extTorque1Nm: 2, extTorque2Nm: 1, zone });
    assert.equal(breach.boundaryClamped, true);
    assert.equal(breach.hardGeofenceTrip, true);
    assert.ok(breach.repulsiveTorqueNm > 0);

    // Torque overlimit (> 18 Nm)
    const overTq = evaluateSurgicalArm({ theta1Deg: 0, theta2Deg: 0, extTorque1Nm: 19.2, extTorque2Nm: 0.5, zone });
    assert.equal(overTq.torqueTrip, true);
  });
});

describe('Joseph–Pandya Exact RTA & QNX APS Partitioning', () => {
  it('matches exact nominal C11 RTA response times and isolates safety threads under +18 ms storm', () => {
    assert.ok(Math.abs(liuLaylandBound(5) - 0.74349177) < 1e-5);

    const nom = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: true, stormExtraMs: 0 });
    assert.equal(nom.allSchedulable, true);
    assert.equal(nom.rows[0].responseMs, 0.8);
    assert.equal(nom.rows[1].responseMs, 1.4);
    assert.equal(nom.rows[2].responseMs, 2.8);
    assert.equal(nom.rows[3].responseMs, 4.0);
    assert.equal(nom.rows[4].responseMs, 6.0);

    const noAps = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: false, stormExtraMs: 18 });
    assert.equal(noAps.allSafetyCriticalPass, false);
    assert.equal(noAps.rows[0].schedulable, false);

    const withAps = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: true, stormExtraMs: 18 });
    assert.equal(withAps.allSafetyCriticalPass, true);
    assert.equal(withAps.rows[2].responseMs, 2.8);
  });
});

describe('Deterministic Scenarios & Formula-Safe Exporters', () => {
  it('passes all 4 synthetic_benchmark fault scenarios with intact CRC-32 chains', () => {
    assert.equal(SCENARIOS.length, 4);
    for (const sc of SCENARIOS) {
      const res = sc.run();
      assert.equal(res.provenance, 'synthetic_benchmark');
      assert.equal(res.outcome, 'PASS', `Scenario failed: ${sc.id}`);
      assert.equal(res.integrity.valid, true, `Black-box invalid: ${sc.id}`);
    }
  });

  it('neutralizes CSV spreadsheet formula injection and formats Markdown verification reports', () => {
    assert.equal(escapeCsvCell('=CMD()'), "'=CMD()");
    assert.equal(escapeCsvCell('+1+1'), "'+1+1");
    assert.equal(escapeCsvCell('-2+3'), "'-2+3");
    assert.equal(escapeCsvCell('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(escapeCsvCell(' =HYPERLINK("x")'), `"' =HYPERLINK(""x"")"`);

    const res = SCENARIOS[0].run();
    res.controller.records[0].note = '=IMPORTXML("http://evil")';
    const csv = buildBlackboxCsv(res.controller.records);
    assert.ok(csv.includes(`"'=IMPORTXML(""http://evil"")"`));

    const rta = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: true, stormExtraMs: 18 });
    const md = buildVerificationMarkdown({
      title: res.title,
      snapshot: res.snapshot,
      integrity: res.integrity,
      rtaReport: rta,
      records: res.controller.records,
    });
    assert.ok(md.includes('PulseLock RTOS — Safety Verification Report'));
    assert.ok(md.includes('synthetic_benchmark'));
    assert.ok(md.includes('SafetyVoter'));
  });
});
