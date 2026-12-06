/**
 * PulseLock RTOS — Verification Report Exporters
 * Supports Markdown (.md), JSON (.json), and RFC-4180 formula-safe CSV (.csv).
 */

import { formatHex32 } from './blackbox.mjs';

const FORMULA_LEAD_RE = /^(?:[=+\-@\t\r\n]| +[=+\-@])/;

export function escapeCsvCell(raw) {
  let str = String(raw ?? '');
  if (FORMULA_LEAD_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildBlackboxCsv(records, { provenance = 'synthetic_benchmark' } = {}) {
  const header = [
    'seq',
    'tick_ms',
    'provenance',
    'state',
    'alarm_prio',
    'fault_mask_hex',
    'rate_mlh',
    'pressure_mmhg',
    'clearance_mm',
    'prev_crc32',
    'crc32',
    'note',
  ];
  const rows = [header.join(',')];
  for (const r of records || []) {
    rows.push(
      [
        r.seq,
        r.tickMs,
        provenance,
        r.stateName,
        r.alarmName,
        formatHex32(r.faultMask),
        (r.rateCentiMlh / 100).toFixed(2),
        (r.pressureDeciMmhg / 10).toFixed(1),
        (r.clearanceDeciMm / 10).toFixed(1),
        formatHex32(r.prevCrc),
        formatHex32(r.crc32),
        r.note || '',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return rows.join('\r\n') + '\r\n';
}

export function buildVerificationMarkdown({ title, snapshot, integrity, rtaReport, records }) {
  const lines = [
    `# PulseLock RTOS — Safety Verification Report`,
    '',
    `> **Disclaimer:** Engineering simulation (\`${snapshot.provenance}\` fixture) inspired by IEC 62304 / IEC 60601-1-8 / IEC 60601-2-24. Not certified for clinical patient use.`,
    '',
    `- **Scenario / Session:** ${title}`,
    `- **Drug Profile:** ${snapshot.drug.name} (${snapshot.drug.concentration})`,
    `- **FSM State:** \`${snapshot.state}\` | **Alarm:** \`${snapshot.alarm}\` (${snapshot.alarmCadence})`,
    `- **Safety Actuators:** Valve Clamped = \`${snapshot.valveClamped}\` | Servo Braked = \`${snapshot.servoBraked}\``,
    `- **Target Rate:** ${snapshot.targetRateMlh.toFixed(1)} mL/h | **Infused:** ${snapshot.infusedMl.toFixed(4)} / ${snapshot.vtbiMl.toFixed(1)} mL`,
    `- **Line Pressure:** ${snapshot.pressureMmhg.toFixed(1)} mmHg | **Air Bubble Window:** ${snapshot.bubbleWindowUl.toFixed(1)} µL`,
    `- **Surgical Arm Tip:** (${snapshot.arm.tipX.toFixed(1)}, ${snapshot.arm.tipY.toFixed(1)}) mm | **Organ Clearance:** ${snapshot.arm.clearanceMm.toFixed(1)} mm`,
    `- **Black-Box Integrity:** \`${integrity.valid ? 'VALID' : 'FAILED'}\` — ${integrity.reason}`,
    '',
  ];

  if (rtaReport) {
    lines.push(
      `## Exact Joseph–Pandya Response-Time Analysis (APS=${rtaReport.apsEnabled ? 'ON' : 'OFF'}, Storm=+${rtaReport.stormExtraMs} ms)`,
      `- **Total CPU Demand:** ${rtaReport.totalUtilPct}% (Critical: ${rtaReport.criticalUtilPct}%, Liu–Layland bound: ${rtaReport.liuLaylandBoundPct}%)`,
      '',
      '| Task | Partition | Prio | C_i (ms) | B_i (ms) | T_i / D_i (ms) | R_i (ms) | Slack (ms) | Status |',
      '|---|---|---:|---:|---:|---:|---:|---:|---|',
      ...rtaReport.rows.map(
        (t) =>
          `| ${t.name} | \`${t.qnxPartition}\` | ${t.priority} | ${t.effectiveWcetMs} | ${t.blockingMs} | ${t.periodMs} | ${t.responseMs} | ${t.slackMs} | ${t.schedulable ? 'PASS' : t.throttledByAps ? 'SHED (APS)' : 'MISS'} |`
      ),
      ''
    );
  }

  lines.push(
    `## Chained IEEE CRC-32 Black-Box Records (Last ${Math.min(12, records.length)} of ${records.length})`,
    '',
    '| Seq | Tick (ms) | State | Alarm | Rate (mL/h) | Pressure (mmHg) | Clearance (mm) | CRC-32 | Note |',
    '|---:|---:|---|---|---:|---:|---:|---|---|',
    ...records.slice(-12).map(
      (r) =>
        `| ${r.seq} | ${r.tickMs} | ${r.stateName} | ${r.alarmName} | ${(r.rateCentiMlh / 100).toFixed(2)} | ${(r.pressureDeciMmhg / 10).toFixed(1)} | ${(r.clearanceDeciMm / 10).toFixed(1)} | \`${formatHex32(r.crc32)}\` | ${String(r.note || '').replace(/\|/g, '/')} |`
    ),
    '',
    '---',
    '*Generated deterministically by PulseLock RTOS.*'
  );

  return lines.join('\n') + '\n';
}
