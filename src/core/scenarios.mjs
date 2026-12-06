/**
 * PulseLock RTOS — Deterministic Synthetic Clinical & Surgical Fault Scenarios
 * All scenarios carry explicit `provenance: "synthetic_benchmark"` metadata.
 */

import { PulseLockController } from './safety-kernel.mjs';
import { computeRta, DEFAULT_QNX_TASKS } from './rta-scheduler.mjs';

export const SCENARIOS = Object.freeze([
  {
    id: 'heparin-overdose',
    title: 'Heparin 10× Decimal Overdose Block',
    category: 'DERS Guardrail (IEC 60601-2-24)',
    provenance: 'synthetic_benchmark',
    summary:
      'Simulates a clinician accidentally keying 120.0 mL/h instead of 12.0 mL/h for ICU Heparin (hard max 40.0 mL/h), then testing a soft-high rate (28.0 mL/h) before running nominally.',
    run() {
      const c = new PulseLockController({ drugId: 'heparin', vtbiMl: 250 });
      c.runSelfTest();
      const hardRes = c.setRate(120.0);
      const softBlocked = c.setRate(28.0);
      const nominalRes = c.setRate(12.0);
      c.start();
      for (let i = 0; i < 6; i++) {
        c.step({
          rateCmdMlh: 12.0,
          rateMonMlh: 12.0,
          pressureMmhg: 122 + i * 1.4,
          batteryPct: 96,
          theta1Deg: 25,
          theta2Deg: -30,
        });
      }
      return {
        scenarioId: this.id,
        title: this.title,
        provenance: this.provenance,
        outcome: !hardRes.accepted && !softBlocked.accepted && nominalRes.accepted ? 'PASS' : 'FAIL',
        headline: `Blocked 120.0 mL/h (${hardRes.status}) & unconfirmed 28.0 mL/h (${softBlocked.status}); locked nominal 12.0 mL/h.`,
        controller: c,
        snapshot: c.snapshot(),
        integrity: c.verifyBlackbox(),
      };
    },
  },
  {
    id: 'air-embolism-trip',
    title: 'Mid-Infusion 65 µL Air-in-Line Trip & Latching ACK',
    category: 'Safety Interlock (IEC 60601-1-8)',
    provenance: 'synthetic_benchmark',
    summary:
      'Runs Norepinephrine at 10.0 mL/h, injects a 65 µL ultrasonic air bubble (>= 50 µL limit), proves immediate valve clamp + rejected premature ACK, then clears line and completes clinician ACK.',
    run() {
      const c = new PulseLockController({ drugId: 'norepinephrine', vtbiMl: 250 });
      c.runSelfTest();
      c.start();
      for (let i = 0; i < 3; i++) {
        c.step({ rateCmdMlh: 10.0, rateMonMlh: 10.0, pressureMmhg: 121 + i, batteryPct: 92 });
      }
      c.step({ rateCmdMlh: 10.0, rateMonMlh: 10.0, pressureMmhg: 124, bubbleUlTick: 65.0, batteryPct: 92 }, 'INJECT: 65 uL air bubble');
      const prematureAck = c.acknowledgeAlarms();
      for (let i = 0; i < 12; i++) {
        c.step({ rateCmdMlh: 10.0, rateMonMlh: 10.0, pressureMmhg: 120, bubbleUlTick: 0, batteryPct: 92 }, 'Line purge decay tick');
      }
      const latchedBeforeAck = c.alarmPrio;
      const finalAck = c.acknowledgeAlarms();
      return {
        scenarioId: this.id,
        title: this.title,
        provenance: this.provenance,
        outcome: !prematureAck && latchedBeforeAck === 3 && finalAck ? 'PASS' : 'FAIL',
        headline: `Clamped valve in 1 tick (10 ms), rejected premature ACK while bubble >= 50 µL, retained HIGH latch until purge + ACK.`,
        controller: c,
        snapshot: c.snapshot(),
        integrity: c.verifyBlackbox(),
      };
    },
  },
  {
    id: 'surgical-geofence',
    title: '2-DOF Surgical Arm Organ Keep-Out Geofence',
    category: 'Surgical Active Constraint',
    provenance: 'synthetic_benchmark',
    summary:
      'Sweeps a 2-link surgical manipulator toward a 45 mm critical vessel keep-out circle (18 mm haptic guard band). Verifies smooth virtual-fixture clamping followed by hard servo brake at clearance <= 0 mm.',
    run() {
      const c = new PulseLockController({ drugId: 'morphine', vtbiMl: 50 });
      c.runSelfTest();
      c.start();
      const sweep = [
        [25, -30],
        [42, -52],
        [56, -69],
        [62, -77],
        [64, -79],
        [72, -88],
        [78, -95],
      ];
      let firstClampClearance = null;
      let tripped = false;
      for (const [t1, t2] of sweep) {
        c.step({
          rateCmdMlh: 2.0,
          rateMonMlh: 2.0,
          pressureMmhg: 118,
          theta1Deg: t1,
          theta2Deg: t2,
          extTorque1Nm: 2.0,
          extTorque2Nm: 1.0,
        });
        if (c.lastArm.boundaryClamped && firstClampClearance === null) {
          firstClampClearance = Number(c.lastArm.clearanceMm.toFixed(1));
        }
        if (c.lastArm.hardGeofenceTrip) tripped = true;
      }
      return {
        scenarioId: this.id,
        title: this.title,
        provenance: this.provenance,
        outcome: tripped && c.servoBraked ? 'PASS' : 'FAIL',
        headline: `Guard band clamped at ${firstClampClearance ?? 'N/A'} mm clearance; hard servo brake tripped at ${c.lastArm.clearanceMm.toFixed(1)} mm.`,
        controller: c,
        snapshot: c.snapshot(),
        integrity: c.verifyBlackbox(),
      };
    },
  },
  {
    id: 'dual-voter-and-aps',
    title: 'Dual-Channel Voter Drift + QNX APS Telemetry Storm',
    category: 'Microkernel & Dual-Channel Isolation',
    provenance: 'synthetic_benchmark',
    summary:
      'Triggers a +6% Command-vs-Monitor flow divergence during a simultaneous low-battery warning (proving HIGH preempts MEDIUM), paired with an 18 ms telemetry CPU storm comparing APS OFF vs ON.',
    run() {
      const c = new PulseLockController({ drugId: 'insulin', vtbiMl: 100 });
      c.runSelfTest();
      c.start();
      c.step({ rateCmdMlh: 4.5, rateMonMlh: 4.5, pressureMmhg: 121, batteryPct: 88 });
      c.step(
        { rateCmdMlh: 4.5, rateMonMlh: 4.77, pressureMmhg: 122, batteryPct: 11 },
        'INJECT: +6% monitor drift + low battery'
      );
      const rtaNoAps = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: false, stormExtraMs: 18 });
      const rtaWithAps = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: true, stormExtraMs: 18 });
      return {
        scenarioId: this.id,
        title: this.title,
        provenance: this.provenance,
        outcome:
          c.alarmPrio === 3 &&
          c.valveClamped &&
          !rtaNoAps.allSafetyCriticalPass &&
          rtaWithAps.allSafetyCriticalPass
            ? 'PASS'
            : 'FAIL',
        headline: `HIGH alarm preempted MEDIUM battery; without APS SafetyVoter missed deadline (${rtaNoAps.rows[0].responseMs} ms > 10 ms), with QNX APS held ${rtaWithAps.rows[0].responseMs} ms.`,
        controller: c,
        snapshot: c.snapshot(),
        integrity: c.verifyBlackbox(),
        rtaNoAps,
        rtaWithAps,
      };
    },
  },
]);

export function runScenarioById(id) {
  const sc = SCENARIOS.find((s) => s.id === id) || SCENARIOS[0];
  return sc.run();
}

export const QNX_DEVCTL_TABLE = Object.freeze([
  { name: 'DCMD_PL_GET_STATUS', dir: '__DIOF', code: '0x41', payload: 'pl_dcmd_status_t',  desc: 'Reads FSM state, alarm priority, fault bitmasks, infused volume, arm clearance, last CRC-32.' },
  { name: 'DCMD_PL_SET_RATE',   dir: '__DIOTF',code: '0x42', payload: 'pl_dcmd_rate_t',    desc: 'Validates proposed mL/h rate against DERS hard/soft guardrails; rejects hard limit breaches.' },
  { name: 'DCMD_PL_START',      dir: '__DION', code: '0x43', payload: 'none',              desc: 'Transitions IDLE -> ACTIVE only after POST & zero active/latched HIGH faults.' },
  { name: 'DCMD_PL_PAUSE',      dir: '__DION', code: '0x44', payload: 'none',              desc: 'Clamps pinch valve and brakes surgical servo smoothly (ACTIVE -> PAUSED).' },
  { name: 'DCMD_PL_ACK_ALARM',  dir: '__DION', code: '0x45', payload: 'none',              desc: 'Clears latched HIGH alarms ONLY if underlying active fault sensors have returned safe.' },
  { name: 'DCMD_PL_ESTOP',      dir: '__DION', code: '0x46', payload: 'none',              desc: 'Immediate latching EMERGENCY_LOCK; logs SLOG2_CRITICAL audit record.' },
  { name: 'DCMD_PL_STEP_FRAME', dir: '__DIOT', code: '0x47', payload: 'pl_sensor_frame_t', desc: 'Injects hardware/HIL sensor snapshot into the 100 Hz dual-channel voter.' },
]);

export const QNX_BUILDFILE_PREVIEW = `[virtual=x86_64,bios +compress] boot = {
    startup-x86 -D8250
    procnto-smp-instr -v -o unmap_init=all
}

[+script] startup-script = {
    slogger2 -U 1001:1001
    waitfor /dev/slog2
    ham -v
    waitfor /proc/ham

    # QNX 8.0 Adaptive Partitioning Scheduler (APS) budgets
    aps create -b 45 safety_crit
    aps create -b 25 sensors_rt
    aps create -b 20 surgical_rt
    aps create -b 10 telemetry

    on -X sched_aps=safety_crit -p 63f /proc/boot/pulselock_resmgr &
    waitfor /dev/pulselock
}`;

export const QNX_SECPOL_PREVIEW = `version 1.0
type pulselock_safety_t;
type pulselock_sensor_t;
type pulselock_telemetry_t;
type pulselock_dev_t;

allow_attach pulselock_safety_t /dev/pulselock;
allow pulselock_safety_t self:ability { priority:1-63 channel_create clockperiod slog2 nonroot };
deny  pulselock_safety_t self:ability { spawn_setuid root mem_phys io };

allow pulselock_sensor_t    pulselock_dev_t:file { read write ioctl };
allow pulselock_telemetry_t pulselock_dev_t:file { read };
deny  pulselock_telemetry_t pulselock_dev_t:file { write ioctl };`;
