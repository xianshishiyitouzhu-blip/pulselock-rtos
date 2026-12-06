/**
 * PulseLock RTOS — Exact Joseph–Pandya Fixed-Priority Response-Time Analysis (RTA)
 * & QNX Neutrino 8.0 Adaptive Partitioning Scheduler (APS) Isolation Model.
 *
 * Matches qnx/common/pulselock_core.c (`pl_compute_rta`) identically.
 */

export const DEFAULT_QNX_TASKS = Object.freeze([
  {
    name: 'SafetyVoter',
    qnxPartition: 'safety_crit',
    policy: 'SCHED_FIFO',
    priority: 63,
    wcetMs: 0.8,
    periodMs: 10.0,
    deadlineMs: 10.0,
    apsBudgetPct: 45,
    safetyCritical: true,
    role: 'Dual-channel command/monitor voter, valve clamp & IEC 60601-1-8 alarm latch',
  },
  {
    name: 'AirBubbleISR',
    qnxPartition: 'sensors_rt',
    policy: 'SCHED_FIFO',
    priority: 58,
    wcetMs: 0.6,
    periodMs: 10.0,
    deadlineMs: 10.0,
    apsBudgetPct: 25,
    safetyCritical: true,
    role: 'Ultrasonic air-in-line bubble pulse handler & pressure derivative guard',
  },
  {
    name: 'SurgicalArmLoop',
    qnxPartition: 'surgical_rt',
    policy: 'SCHED_FIFO',
    priority: 50,
    wcetMs: 1.4,
    periodMs: 10.0,
    deadlineMs: 10.0,
    apsBudgetPct: 20,
    safetyCritical: true,
    role: '2-DOF forward kinematics & critical-organ virtual fixture repulsive torque',
  },
  {
    name: 'PumpMotorCtrl',
    qnxPartition: 'safety_crit',
    policy: 'SCHED_FIFO',
    priority: 42,
    wcetMs: 1.2,
    periodMs: 20.0,
    deadlineMs: 20.0,
    apsBudgetPct: 0,
    safetyCritical: true,
    role: 'Closed-loop peristaltic/syringe stepper drive & VTBI accumulator',
  },
  {
    name: 'TelemetryWeb',
    qnxPartition: 'telemetry',
    policy: 'SCHED_RR',
    priority: 15,
    wcetMs: 2.0,
    periodMs: 50.0,
    deadlineMs: 50.0,
    apsBudgetPct: 10,
    safetyCritical: false,
    role: 'Read-only JSON status exporter & hospital EHR stream (untrusted partition)',
  },
]);

export const QNX_APS_PARTITIONS = Object.freeze([
  { id: 'safety_crit', budgetPct: 45, critical: true,  desc: 'Dual-channel voter, valve interlock, motor drive, HAM heartbeat' },
  { id: 'sensors_rt',  budgetPct: 25, critical: true,  desc: 'Ultrasonic air-in-line & occlusion pressure ADC ingestion' },
  { id: 'surgical_rt', budgetPct: 20, critical: true,  desc: '2-DOF kinematics & active-constraint organ keep-out servo loop' },
  { id: 'telemetry',   budgetPct: 10, critical: false, desc: 'Read-only EHR/JSON export (clamped under overload/DoS)' },
]);

export const QNX_IPC_NODES = Object.freeze([
  { from: 'pulselock_sensor_t',    to: '/dev/pulselock', method: 'devctl(DCMD_PL_STEP_FRAME)', prio: '58 FIFO', perm: 'R/W/IOCTL' },
  { from: 'CLOCK_MONOTONIC Timer', to: '/dev/pulselock', method: 'SIGEV_PULSE (10 ms / 100 Hz)', prio: '63 FIFO', perm: 'KERNEL' },
  { from: 'Clinician HMI Client',  to: '/dev/pulselock', method: 'devctl(DCMD_PL_SET_RATE)',    prio: '40 FIFO', perm: 'DERS-GATED' },
  { from: '/dev/pulselock',        to: '/dev/slog2',     method: 'slog2f() structured audit',   prio: '63 FIFO', perm: 'APPEND' },
  { from: '/dev/pulselock',        to: '/proc/ham',      method: 'ham_attach_self() heartbeat', prio: '63 FIFO', perm: 'SUPERVISED' },
  { from: 'pulselock_telemetry_t', to: '/dev/pulselock', method: 'read() JSON snapshot',        prio: '15 RR',   perm: 'READ-ONLY' },
]);

export function liuLaylandBound(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n * (Math.pow(2, 1 / n) - 1);
}

/**
 * Exact fixed-priority Joseph–Pandya Response-Time Analysis (RTA).
 * Recurrence: R_i^(k+1) = C_i + B_i + sum_{j in hp(i)} ceil(R_i^(k) / T_j) * C_j
 */
export function computeRta(tasks = DEFAULT_QNX_TASKS, { apsEnabled = true, stormExtraMs = 0 } = {}) {
  const storm = Number.isFinite(Number(stormExtraMs)) && Number(stormExtraMs) > 0 ? Number(stormExtraMs) : 0;
  let totalUtil = 0;
  let criticalUtil = 0;

  for (const t of tasks) {
    const effC = !t.safetyCritical && storm > 0 ? t.wcetMs + storm : t.wcetMs;
    if (t.periodMs > 0) {
      totalUtil += effC / t.periodMs;
      if (t.safetyCritical) criticalUtil += t.wcetMs / t.periodMs;
    }
  }

  let allSafe = true;
  const rows = tasks.map((ti, i) => {
    const ci = !ti.safetyCritical && storm > 0 ? ti.wcetMs + storm : ti.wcetMs;
    const di = ti.deadlineMs;
    const blocking = !apsEnabled && ti.safetyCritical && storm > 0
      ? Math.min(storm * 0.72, 22.0)
      : 0.0;

    let r = ci + blocking;
    let iter = 0;
    let converged = false;

    for (iter = 1; iter <= 128; iter++) {
      let interference = 0;
      for (let j = 0; j < tasks.length; j++) {
        if (j === i || tasks[j].periodMs <= 0) continue;
        const tj = tasks[j];
        if (tj.priority > ti.priority || (tj.priority === ti.priority && j < i)) {
          const cj = !tj.safetyCritical && storm > 0 ? tj.wcetMs + storm : tj.wcetMs;
          interference += Math.ceil(r / tj.periodMs) * cj;
        }
      }
      const nextR = ci + blocking + interference;
      if (Math.abs(nextR - r) < 1e-9) {
        r = nextR;
        converged = true;
        break;
      }
      r = nextR;
      if (r > di * 4.0) break;
    }

    const schedulable = converged && r <= di;
    if (ti.safetyCritical && !schedulable) allSafe = false;
    if (!ti.safetyCritical && !apsEnabled && !schedulable) allSafe = false;

    return {
      ...ti,
      effectiveWcetMs: Number(ci.toFixed(2)),
      blockingMs: Number(blocking.toFixed(2)),
      responseMs: Number(r.toFixed(3)),
      slackMs: Number((di - r).toFixed(3)),
      utilPct: ti.periodMs > 0 ? Number(((ci / ti.periodMs) * 100).toFixed(1)) : 0,
      iterations: iter,
      schedulable,
      throttledByAps: apsEnabled && !ti.safetyCritical && storm > 0 && !schedulable,
    };
  });

  const llBound = liuLaylandBound(tasks.length);
  return {
    apsEnabled: Boolean(apsEnabled),
    stormExtraMs: storm,
    totalUtil: Number(totalUtil.toFixed(4)),
    totalUtilPct: Number((totalUtil * 100).toFixed(1)),
    criticalUtilPct: Number((criticalUtil * 100).toFixed(1)),
    liuLaylandBoundPct: Number((llBound * 100).toFixed(1)),
    allSafetyCriticalPass: rows.filter((x) => x.safetyCritical).every((x) => x.schedulable),
    allSchedulable: allSafe,
    rows,
  };
}
