/**
 * PulseLock RTOS — Dual-Channel Infusion Pump & 2-DOF Surgical Robot Safety Kernel (ESM)
 * Mirrors qnx/common/pulselock_core.c for browser GitHub Pages execution & CI parity tests.
 *
 * NOTE: Engineering simulation inspired by IEC 62304 / IEC 60601-1-8 / IEC 60601-2-24.
 * All built-in clinical/surgical telemetry fixtures are explicitly labeled `synthetic_benchmark`.
 * NOT certified or intended for live patient care.
 */

import {
  BLACKBOX_CAPACITY,
  crc32Ascii,
  createBlackboxRecord,
  verifyBlackboxChain,
} from './blackbox.mjs';

export const TICK_MS = 10;
export const AIR_BUBBLE_LIMIT_UL = 50.0;
export const OCCLUSION_LIMIT_MMHG = 750.0;
export const OCCLUSION_SLOPE_MMHG_S = 420.0;
export const VOTER_TOLERANCE_PCT = 2.0;
export const LINK1_MM = 180.0;
export const LINK2_MM = 140.0;
export const MAX_JOINT_TORQUE_NM = 18.0;

export const STATE = Object.freeze({
  BOOT_SELF_TEST: 0,
  IDLE: 1,
  ACTIVE: 2,
  PAUSED: 3,
  SAFE_HOLD: 4,
  EMERGENCY_LOCK: 5,
});

export const STATE_NAMES = Object.freeze([
  'BOOT_SELF_TEST',
  'IDLE',
  'ACTIVE',
  'PAUSED',
  'SAFE_HOLD',
  'EMERGENCY_LOCK',
]);

export const ALARM = Object.freeze({
  NONE: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
});

export const ALARM_META = Object.freeze({
  [ALARM.NONE]:   { name: 'NONE',   cadence: 'Silent',                         color: 'ok' },
  [ALARM.LOW]:    { name: 'LOW',    cadence: 'IEC 60601-1-8: 1–2 pulses / 15s', color: 'low' },
  [ALARM.MEDIUM]: { name: 'MEDIUM', cadence: 'IEC 60601-1-8: 3 pulses / 8s',    color: 'med' },
  [ALARM.HIGH]:   { name: 'HIGH',   cadence: 'IEC 60601-1-8: 10 pulses (3+2×2)', color: 'high' },
});

export const FAULT = Object.freeze({
  NONE: 0,
  AIR_IN_LINE: 1 << 0,
  OCCLUSION: 1 << 1,
  CHANNEL_DISAGREE: 1 << 2,
  DERS_HARD_LIMIT: 1 << 3,
  ORGAN_GEOFENCE: 1 << 4,
  TORQUE_OVERLIMIT: 1 << 5,
  WATCHDOG_OVERRUN: 1 << 6,
  ESTOP: 1 << 7,
  BATTERY_LOW: 1 << 8,
  SOFT_LIMIT_WARN: 1 << 9,
});

export const FAULT_LABELS = Object.freeze([
  { bit: FAULT.ESTOP,            code: 'ESTOP',            prio: 'HIGH',   text: 'Emergency Stop Pressed' },
  { bit: FAULT.WATCHDOG_OVERRUN, code: 'WATCHDOG_OVERRUN', prio: 'HIGH',   text: 'HAM Watchdog Deadline Overrun' },
  { bit: FAULT.AIR_IN_LINE,      code: 'AIR_IN_LINE',      prio: 'HIGH',   text: 'Ultrasonic Air-in-Line >= 50 µL' },
  { bit: FAULT.OCCLUSION,        code: 'OCCLUSION',        prio: 'HIGH',   text: 'Downstream Occlusion Pressure / Slope' },
  { bit: FAULT.CHANNEL_DISAGREE, code: 'CHANNEL_DISAGREE', prio: 'HIGH',   text: 'Dual-Channel Voter Disagree (>2%)' },
  { bit: FAULT.ORGAN_GEOFENCE,   code: 'ORGAN_GEOFENCE',   prio: 'HIGH',   text: 'Surgical Arm Organ Keep-Out Breach' },
  { bit: FAULT.TORQUE_OVERLIMIT, code: 'TORQUE_OVERLIMIT', prio: 'HIGH',   text: 'Robot Joint Torque > 18.0 Nm' },
  { bit: FAULT.DERS_HARD_LIMIT,  code: 'DERS_HARD_LIMIT',  prio: 'MEDIUM', text: 'DERS Hard Drug-Library Limit Blocked' },
  { bit: FAULT.BATTERY_LOW,      code: 'BATTERY_LOW',      prio: 'MEDIUM', text: 'Backup Battery < 15%' },
  { bit: FAULT.SOFT_LIMIT_WARN,  code: 'SOFT_LIMIT_WARN',  prio: 'LOW',    text: 'DERS Soft Limit Advisory' },
]);

export const HIGH_FAULTS =
  FAULT.AIR_IN_LINE |
  FAULT.OCCLUSION |
  FAULT.CHANNEL_DISAGREE |
  FAULT.ORGAN_GEOFENCE |
  FAULT.TORQUE_OVERLIMIT |
  FAULT.WATCHDOG_OVERRUN |
  FAULT.ESTOP;

const MED_FAULTS = FAULT.DERS_HARD_LIMIT | FAULT.BATTERY_LOW;
const LOW_FAULTS = FAULT.SOFT_LIMIT_WARN;

export const DERS = Object.freeze({
  OK: 'OK',
  SOFT_LOW: 'SOFT_LOW',
  SOFT_HIGH: 'SOFT_HIGH',
  HARD_LOW: 'HARD_LOW',
  HARD_HIGH: 'HARD_HIGH',
});

export const DRUG_LIBRARY = Object.freeze([
  {
    id: 'heparin',
    code: 0,
    name: 'Heparin Sodium',
    concentration: '25,000 units / 250 mL',
    clinicalUnit: '100 units/mL',
    hardMin: 2.0,
    softMin: 5.0,
    softMax: 22.0,
    hardMax: 40.0,
    defaultRate: 12.0,
    careArea: 'ICU Anticoagulation',
    highAlert: true,
  },
  {
    id: 'insulin',
    code: 1,
    name: 'Regular Insulin',
    concentration: '100 units / 100 mL',
    clinicalUnit: '1 unit/mL',
    hardMin: 0.5,
    softMin: 1.0,
    softMax: 15.0,
    hardMax: 30.0,
    defaultRate: 4.5,
    careArea: 'Endocrine / Critical Care',
    highAlert: true,
  },
  {
    id: 'norepinephrine',
    code: 2,
    name: 'Norepinephrine',
    concentration: '4 mg / 250 mL',
    clinicalUnit: '16 µg/mL',
    hardMin: 1.0,
    softMin: 2.0,
    softMax: 35.0,
    hardMax: 60.0,
    defaultRate: 10.0,
    careArea: 'Surgical Vasopressor',
    highAlert: true,
  },
  {
    id: 'morphine',
    code: 3,
    name: 'Morphine Sulfate',
    concentration: '50 mg / 50 mL',
    clinicalUnit: '1 mg/mL',
    hardMin: 0.2,
    softMin: 0.5,
    softMax: 8.0,
    hardMax: 15.0,
    defaultRate: 2.0,
    careArea: 'Post-Op Analgesia',
    highAlert: true,
  },
]);

export const DEFAULT_ORGAN_ZONE = Object.freeze({
  label: 'Carotid / Critical Vessel Keep-Out',
  centerX: 165.0,
  centerY: 115.0,
  radius: 45.0,
  margin: 18.0,
});

export function getDrugProfile(drugId) {
  return DRUG_LIBRARY.find((d) => d.id === drugId || d.code === drugId) || DRUG_LIBRARY[0];
}

export function checkDers(drugId, rateMlh) {
  const p = getDrugProfile(drugId);
  const r = Number(rateMlh);
  if (!Number.isFinite(r) || r < p.hardMin) return DERS.HARD_LOW;
  if (r > p.hardMax) return DERS.HARD_HIGH;
  if (r < p.softMin) return DERS.SOFT_LOW;
  if (r > p.softMax) return DERS.SOFT_HIGH;
  return DERS.OK;
}

export function arbitrateAlarm(faultMask) {
  const m = faultMask >>> 0;
  if ((m & HIGH_FAULTS) !== 0) return ALARM.HIGH;
  if ((m & MED_FAULTS) !== 0) return ALARM.MEDIUM;
  if ((m & LOW_FAULTS) !== 0) return ALARM.LOW;
  return ALARM.NONE;
}

export function decodeFaultMask(faultMask) {
  const m = faultMask >>> 0;
  return FAULT_LABELS.filter((f) => (m & f.bit) !== 0);
}

/**
 * 2-DOF planar surgical arm forward kinematics + active-constraint repulsive virtual fixture.
 * Matches C11 `pl_eval_surgical_arm` identically.
 */
export function evaluateSurgicalArm({
  theta1Deg = 25.0,
  theta2Deg = -30.0,
  extTorque1Nm = 1.5,
  extTorque2Nm = 0.8,
  zone = DEFAULT_ORGAN_ZONE,
} = {}) {
  const t1 = Number.isFinite(Number(theta1Deg)) ? Number(theta1Deg) : 0;
  const t2 = Number.isFinite(Number(theta2Deg)) ? Number(theta2Deg) : 0;
  const e1 = Number.isFinite(Number(extTorque1Nm)) ? Number(extTorque1Nm) : 0;
  const e2 = Number.isFinite(Number(extTorque2Nm)) ? Number(extTorque2Nm) : 0;

  const deg2rad = Math.PI / 180;
  const r1 = t1 * deg2rad;
  const r12 = (t1 + t2) * deg2rad;

  const elbowX = LINK1_MM * Math.cos(r1);
  const elbowY = LINK1_MM * Math.sin(r1);
  const tipX = elbowX + LINK2_MM * Math.cos(r12);
  const tipY = elbowY + LINK2_MM * Math.sin(r12);

  let clampedX = tipX;
  let clampedY = tipY;
  let clearanceMm = 999.0;
  let repulsiveTorqueNm = 0.0;
  let boundaryClamped = false;
  let hardGeofenceTrip = false;

  if (zone && zone.radius > 0) {
    const dx = tipX - zone.centerX;
    const dy = tipY - zone.centerY;
    const dist = Math.hypot(dx, dy);
    clearanceMm = dist - zone.radius;
    const safeRadius = zone.radius + (zone.margin > 0 ? zone.margin : 0);

    if (dist < safeRadius) {
      boundaryClamped = true;
      const ux = dist > 1e-6 ? dx / dist : 1.0;
      const uy = dist > 1e-6 ? dy / dist : 0.0;
      clampedX = zone.centerX + ux * safeRadius;
      clampedY = zone.centerY + uy * safeRadius;
      repulsiveTorqueNm = (safeRadius - dist) * 0.35;
    }
    if (clearanceMm <= 0) {
      hardGeofenceTrip = true;
    }
  }

  const joint1TorqueNm = Math.abs(e1) + repulsiveTorqueNm * 0.65;
  const joint2TorqueNm = Math.abs(e2) + repulsiveTorqueNm * 0.35;
  const torqueTrip = joint1TorqueNm > MAX_JOINT_TORQUE_NM || joint2TorqueNm > MAX_JOINT_TORQUE_NM;

  return {
    theta1Deg: t1,
    theta2Deg: t2,
    elbowX,
    elbowY,
    tipX,
    tipY,
    clampedX,
    clampedY,
    clearanceMm,
    repulsiveTorqueNm,
    joint1TorqueNm,
    joint2TorqueNm,
    boundaryClamped,
    hardGeofenceTrip,
    torqueTrip,
  };
}

export class PulseLockController {
  constructor({ drugId = 'heparin', vtbiMl = 250.0, organZone = DEFAULT_ORGAN_ZONE } = {}) {
    const prof = getDrugProfile(drugId);
    this.provenance = 'synthetic_benchmark';
    this.state = STATE.BOOT_SELF_TEST;
    this.alarmPrio = ALARM.NONE;
    this.activeFaults = 0;
    this.latchedFaults = 0;
    this.drugId = prof.id;
    this.targetRateMlh = prof.defaultRate;
    this.vtbiMl = Number.isFinite(Number(vtbiMl)) && Number(vtbiMl) > 0 ? Number(vtbiMl) : 250.0;
    this.infusedMl = 0.0;
    this.prevPressureMmhg = 120.0;
    this.bubbleWindowUl = 0.0;
    this.valveClamped = true;
    this.servoBraked = true;
    this.tickCount = 0;
    this.clockMs = 0;
    this.organZone = { ...organZone };
    this.lastArm = evaluateSurgicalArm({
      theta1Deg: 25.0,
      theta2Deg: -30.0,
      extTorque1Nm: 1.5,
      extTorque2Nm: 0.8,
      zone: this.organZone,
    });
    this.records = [];
    this.nextSeq = 1;
    this.lastCrc = 0;
    this.waveform = [];
    this._appendRecord(0.0, this.prevPressureMmhg, 'Controller initialized (BOOT_SELF_TEST)');
  }

  _appendRecord(rateMlh, pressureMmhg, note = '') {
    const rec = createBlackboxRecord({
      seq: this.nextSeq++,
      tickMs: this.clockMs,
      stateCode: this.state,
      stateName: STATE_NAMES[this.state],
      alarmCode: this.alarmPrio,
      alarmName: ALARM_META[this.alarmPrio].name,
      faultMask: (this.activeFaults | this.latchedFaults) >>> 0,
      rateMlh,
      pressureMmhg,
      clearanceMm: this.lastArm.clearanceMm,
      prevCrc: this.lastCrc,
      note,
    });
    this.records.push(rec);
    if (this.records.length > BLACKBOX_CAPACITY) {
      this.records.shift();
    }
    this.lastCrc = rec.crc32;
    return rec;
  }

  runSelfTest() {
    if (crc32Ascii('123456789') !== 0xcbf43926) {
      this.state = STATE.EMERGENCY_LOCK;
      this.latchedFaults = (this.latchedFaults | FAULT.WATCHDOG_OVERRUN) >>> 0;
      this.alarmPrio = ALARM.HIGH;
      return false;
    }
    this.state = STATE.IDLE;
    this.valveClamped = true;
    this.servoBraked = true;
    this._appendRecord(0.0, this.prevPressureMmhg, 'POST OK (IEEE CRC-32 = 0xCBF43926)');
    return true;
  }

  selectDrug(drugId) {
    const prof = getDrugProfile(drugId);
    this.drugId = prof.id;
    this.targetRateMlh = prof.defaultRate;
    this.activeFaults = (this.activeFaults & ~(FAULT.DERS_HARD_LIMIT | FAULT.SOFT_LIMIT_WARN)) >>> 0;
    this.alarmPrio = arbitrateAlarm(this.activeFaults | this.latchedFaults);
    this._appendRecord(this.state === STATE.ACTIVE ? this.targetRateMlh : 0, this.prevPressureMmhg, `Selected ${prof.name}`);
  }

  setRate(rateMlh, { overrideSoft = false } = {}) {
    const r = Number(rateMlh);
    const status = checkDers(this.drugId, r);
    if (status === DERS.HARD_LOW || status === DERS.HARD_HIGH) {
      this.activeFaults = (this.activeFaults | FAULT.DERS_HARD_LIMIT) >>> 0;
      this.alarmPrio = arbitrateAlarm(this.activeFaults | this.latchedFaults);
      this._appendRecord(r, this.prevPressureMmhg, `DERS BLOCKED ${r.toFixed(1)} mL/h (${status})`);
      return { accepted: false, status, targetRateMlh: this.targetRateMlh };
    }
    this.activeFaults = (this.activeFaults & ~FAULT.DERS_HARD_LIMIT) >>> 0;
    if (status === DERS.SOFT_LOW || status === DERS.SOFT_HIGH) {
      this.activeFaults = (this.activeFaults | FAULT.SOFT_LIMIT_WARN) >>> 0;
      if (!overrideSoft) {
        this.alarmPrio = arbitrateAlarm(this.activeFaults | this.latchedFaults);
        this._appendRecord(r, this.prevPressureMmhg, `DERS SOFT WARN ${r.toFixed(1)} mL/h (awaiting override)`);
        return { accepted: false, status, targetRateMlh: this.targetRateMlh };
      }
    } else {
      this.activeFaults = (this.activeFaults & ~FAULT.SOFT_LIMIT_WARN) >>> 0;
    }
    this.targetRateMlh = r;
    this.alarmPrio = arbitrateAlarm(this.activeFaults | this.latchedFaults);
    this._appendRecord(this.targetRateMlh, this.prevPressureMmhg, `Rate set -> ${r.toFixed(1)} mL/h (${status})`);
    return { accepted: true, status, targetRateMlh: this.targetRateMlh };
  }

  start() {
    if (
      this.state === STATE.BOOT_SELF_TEST ||
      this.state === STATE.EMERGENCY_LOCK ||
      ((this.latchedFaults | this.activeFaults) & HIGH_FAULTS) !== 0
    ) {
      return false;
    }
    this.state = STATE.ACTIVE;
    this.valveClamped = false;
    this.servoBraked = false;
    this._appendRecord(this.targetRateMlh, this.prevPressureMmhg, 'Infusion & surgical interlock ACTIVE');
    return true;
  }

  pause() {
    if (this.state === STATE.ACTIVE) {
      this.state = STATE.PAUSED;
      this.valveClamped = true;
      this.servoBraked = true;
      this._appendRecord(0.0, this.prevPressureMmhg, 'Clinician PAUSED');
    }
  }

  triggerEstop() {
    this.activeFaults = (this.activeFaults | FAULT.ESTOP) >>> 0;
    this.latchedFaults = (this.latchedFaults | FAULT.ESTOP) >>> 0;
    this.state = STATE.EMERGENCY_LOCK;
    this.valveClamped = true;
    this.servoBraked = true;
    this.alarmPrio = ALARM.HIGH;
    this._appendRecord(0.0, this.prevPressureMmhg, 'HARDWARE EMERGENCY STOP');
  }

  acknowledgeAlarms() {
    if ((this.activeFaults & HIGH_FAULTS) !== 0) {
      return false;
    }
    this.latchedFaults = 0;
    this.activeFaults = (this.activeFaults & ~FAULT.DERS_HARD_LIMIT) >>> 0;
    this.bubbleWindowUl = 0.0;
    this.alarmPrio = arbitrateAlarm(this.activeFaults);
    if (this.state === STATE.SAFE_HOLD || this.state === STATE.EMERGENCY_LOCK) {
      this.state = STATE.IDLE;
    }
    this._appendRecord(0.0, this.prevPressureMmhg, 'Clinician ACK cleared latched alarms');
    return true;
  }

  step(frame = {}, note = '') {
    this.tickCount += 1;
    this.clockMs += TICK_MS;

    let faults = (this.activeFaults & (FAULT.DERS_HARD_LIMIT | FAULT.SOFT_LIMIT_WARN)) >>> 0;

    const pressure = Number.isFinite(Number(frame.pressureMmhg))
      ? Number(frame.pressureMmhg)
      : this.prevPressureMmhg;
    const slopeMmhgS = (pressure - this.prevPressureMmhg) / (TICK_MS / 1000.0);
    this.prevPressureMmhg = pressure;

    const bubbleRaw = Number(frame.bubbleUlTick ?? 0);
    const bubble = Number.isFinite(bubbleRaw) && bubbleRaw > 0 ? bubbleRaw : 0.0;
    this.bubbleWindowUl = this.bubbleWindowUl * 0.96 + bubble;

    if (this.bubbleWindowUl >= AIR_BUBBLE_LIMIT_UL) {
      faults = (faults | FAULT.AIR_IN_LINE) >>> 0;
    }
    if (pressure >= OCCLUSION_LIMIT_MMHG || slopeMmhgS >= OCCLUSION_SLOPE_MMHG_S) {
      faults = (faults | FAULT.OCCLUSION) >>> 0;
    }

    const cmd = Number.isFinite(Number(frame.rateCmdMlh)) ? Number(frame.rateCmdMlh) : this.targetRateMlh;
    const mon = Number.isFinite(Number(frame.rateMonMlh)) ? Number(frame.rateMonMlh) : cmd;
    if (this.state === STATE.ACTIVE && cmd > 0.05) {
      const diffPct = (Math.abs(cmd - mon) / cmd) * 100.0;
      if (diffPct > VOTER_TOLERANCE_PCT) {
        faults = (faults | FAULT.CHANNEL_DISAGREE) >>> 0;
      }
    }

    this.lastArm = evaluateSurgicalArm({
      theta1Deg: frame.theta1Deg ?? this.lastArm.theta1Deg,
      theta2Deg: frame.theta2Deg ?? this.lastArm.theta2Deg,
      extTorque1Nm: frame.extTorque1Nm ?? 1.5,
      extTorque2Nm: frame.extTorque2Nm ?? 0.8,
      zone: this.organZone,
    });
    if (this.lastArm.hardGeofenceTrip) faults = (faults | FAULT.ORGAN_GEOFENCE) >>> 0;
    if (this.lastArm.torqueTrip) faults = (faults | FAULT.TORQUE_OVERLIMIT) >>> 0;
    if (frame.watchdogOverrun) faults = (faults | FAULT.WATCHDOG_OVERRUN) >>> 0;
    if (frame.estopPressed) faults = (faults | FAULT.ESTOP) >>> 0;

    const batt = Number(frame.batteryPct ?? 95);
    if (Number.isFinite(batt) && batt < 15.0) {
      faults = (faults | FAULT.BATTERY_LOW) >>> 0;
    }

    this.activeFaults = faults;
    this.latchedFaults = (this.latchedFaults | (faults & HIGH_FAULTS)) >>> 0;
    this.alarmPrio = arbitrateAlarm(this.activeFaults | this.latchedFaults);

    if ((faults & (FAULT.ESTOP | FAULT.WATCHDOG_OVERRUN)) !== 0) {
      this.state = STATE.EMERGENCY_LOCK;
      this.valveClamped = true;
      this.servoBraked = true;
    } else if ((faults & HIGH_FAULTS) !== 0) {
      this.state = STATE.SAFE_HOLD;
      this.valveClamped = true;
      this.servoBraked = true;
    } else if (this.state === STATE.ACTIVE) {
      const delivered = (this.targetRateMlh / 3600.0) * (TICK_MS / 1000.0);
      this.infusedMl += delivered;
      if (this.infusedMl >= this.vtbiMl) {
        this.infusedMl = this.vtbiMl;
        this.state = STATE.IDLE;
        this.valveClamped = true;
      }
    }

    const loggedRate = this.state === STATE.ACTIVE ? this.targetRateMlh : 0.0;
    const autoNote =
      note ||
      (faults & HIGH_FAULTS
        ? `TRIP: ${decodeFaultMask(faults & HIGH_FAULTS).map((x) => x.code).join(', ')}`
        : this.state === STATE.ACTIVE
          ? '100 Hz nominal tick'
          : STATE_NAMES[this.state]);

    this.waveform.push({
      tick: this.tickCount,
      clockMs: this.clockMs,
      pressureMmhg: Number(pressure.toFixed(1)),
      flowMlh: Number(loggedRate.toFixed(2)),
      bubbleUl: Number(this.bubbleWindowUl.toFixed(1)),
      alarmPrio: this.alarmPrio,
    });
    if (this.waveform.length > 48) {
      this.waveform.shift();
    }

    return this._appendRecord(loggedRate, pressure, autoNote);
  }

  verifyBlackbox() {
    return verifyBlackboxChain(this.records);
  }

  snapshot() {
    return {
      provenance: this.provenance,
      stateCode: this.state,
      state: STATE_NAMES[this.state],
      alarmCode: this.alarmPrio,
      alarm: ALARM_META[this.alarmPrio].name,
      alarmCadence: ALARM_META[this.alarmPrio].cadence,
      activeFaults: this.activeFaults,
      latchedFaults: this.latchedFaults,
      decodedFaults: decodeFaultMask(this.activeFaults | this.latchedFaults),
      drug: getDrugProfile(this.drugId),
      targetRateMlh: this.targetRateMlh,
      vtbiMl: this.vtbiMl,
      infusedMl: Number(this.infusedMl.toFixed(6)),
      pressureMmhg: Number(this.prevPressureMmhg.toFixed(1)),
      bubbleWindowUl: Number(this.bubbleWindowUl.toFixed(1)),
      valveClamped: this.valveClamped,
      servoBraked: this.servoBraked,
      tickCount: this.tickCount,
      clockMs: this.clockMs,
      arm: this.lastArm,
      organZone: this.organZone,
      blackboxCount: this.records.length,
      lastCrc: this.lastCrc,
    };
  }
}
