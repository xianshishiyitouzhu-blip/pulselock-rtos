import { crc32Ascii, formatHex32 } from '../src/core/blackbox.mjs';
import { computeRta, DEFAULT_QNX_TASKS } from '../src/core/rta-scheduler.mjs';
import { SCENARIOS } from '../src/core/scenarios.mjs';
import { buildBlackboxCsv, buildVerificationMarkdown } from '../src/core/exporter.mjs';

console.log('\nPulseLock RTOS — Deterministic QNX 8.0 Safety Simulation Demo');
console.log('──────────────────────────────────────────────────────────────────');
console.log(`Provenance       : synthetic_benchmark (engineering reference only)`);
console.log(`POST IEEE CRC-32 : "123456789" -> ${formatHex32(crc32Ascii('123456789'))}`);

let allPass = true;
for (const sc of SCENARIOS) {
  const res = sc.run();
  if (res.outcome !== 'PASS' || !res.integrity.valid) allPass = false;
  console.log(
    `[${res.outcome}] ${res.title}\n` +
      `       ${res.headline}\n` +
      `       Black-Box: ${res.controller.records.length} recs | last=${formatHex32(res.snapshot.lastCrc)} | chain=${res.integrity.valid ? 'VALID' : 'FAILED'}`
  );
}

const rtaNom = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: true, stormExtraMs: 0 });
const rtaNoAps = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: false, stormExtraMs: 18 });
const rtaAps = computeRta(DEFAULT_QNX_TASKS, { apsEnabled: true, stormExtraMs: 18 });

console.log('──────────────────────────────────────────────────────────────────');
console.log(`RTA Nominal      : SafetyVoter R=${rtaNom.rows[0].responseMs} ms | Util=${rtaNom.totalUtilPct}% (LL=${rtaNom.liuLaylandBoundPct}%)`);
console.log(`RTA +18ms NO APS : SafetyVoter R=${rtaNoAps.rows[0].responseMs} ms (PASS=${rtaNoAps.allSafetyCriticalPass})`);
console.log(`RTA +18ms W/ APS : SafetyVoter R=${rtaAps.rows[0].responseMs} ms (PASS=${rtaAps.allSafetyCriticalPass})`);

const sample = SCENARIOS[1].run();
const csv = buildBlackboxCsv(sample.controller.records);
const md = buildVerificationMarkdown({
  title: sample.title,
  snapshot: sample.snapshot,
  integrity: sample.integrity,
  rtaReport: rtaAps,
  records: sample.controller.records,
});
console.log(`Export Sizes     : Markdown ${md.length} chars | CSV ${csv.trim().split('\n').length - 1} data rows`);
console.log('');

if (!allPass) {
  process.exit(1);
}
