/**
 * PulseLock RTOS — IEEE 802.3 CRC-32 & Tamper-Evident Chained Black-Box Recorder
 * Matches qnx/common/pulselock_core.c (pl_crc32 & pl_compute_record_crc) bit-for-bit
 * using the identical canonical 30-byte little-endian binary record layout.
 */

export const BLACKBOX_CAPACITY = 64;

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

/**
 * Standard IEEE 802.3 CRC-32 (polynomial 0xEDB88320).
 * Test vector: "123456789" -> 0xCBF43926.
 */
export function crc32Bytes(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Ascii(str) {
  const arr = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    arr[i] = str.charCodeAt(i) & 0xff;
  }
  return crc32Bytes(arr);
}

export function formatHex32(val) {
  return '0x' + (Number(val) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function clampI32Round(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  if (n > 2147483000) return 2147483000;
  if (n < -2147483000) return -2147483000;
  return Math.round(n) | 0;
}

/**
 * Computes canonical 30-byte little-endian CRC-32 digest identical to C11 `pl_compute_record_crc`.
 */
export function computeRecordCrc(rec) {
  const buf = new ArrayBuffer(30);
  const view = new DataView(buf);
  view.setUint32(0, rec.seq >>> 0, true);
  view.setUint32(4, rec.tickMs >>> 0, true);
  view.setUint8(8, rec.stateCode & 0xff);
  view.setUint8(9, rec.alarmCode & 0xff);
  view.setUint32(10, rec.faultMask >>> 0, true);
  view.setInt32(14, rec.rateCentiMlh | 0, true);
  view.setInt32(18, rec.pressureDeciMmhg | 0, true);
  view.setInt32(22, rec.clearanceDeciMm | 0, true);
  view.setUint32(26, rec.prevCrc >>> 0, true);
  return crc32Bytes(new Uint8Array(buf));
}

export function createBlackboxRecord({
  seq,
  tickMs,
  stateCode,
  stateName,
  alarmCode,
  alarmName,
  faultMask,
  rateMlh,
  pressureMmhg,
  clearanceMm,
  prevCrc,
  note = '',
}) {
  const rec = {
    seq: seq >>> 0,
    tickMs: tickMs >>> 0,
    stateCode: stateCode & 0xff,
    stateName,
    alarmCode: alarmCode & 0xff,
    alarmName,
    faultMask: faultMask >>> 0,
    rateCentiMlh: clampI32Round(rateMlh * 100),
    pressureDeciMmhg: clampI32Round(pressureMmhg * 10),
    clearanceDeciMm: clampI32Round(clearanceMm * 10),
    prevCrc: prevCrc >>> 0,
    crc32: 0,
    note: String(note || ''),
  };
  rec.crc32 = computeRecordCrc(rec);
  return rec;
}

/**
 * Verifies every record digest and chained `prevCrc` link in chronological order.
 */
export function verifyBlackboxChain(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return { valid: true, checked: 0, badSeq: null, reason: 'Empty flight recorder' };
  }
  let expectedPrev = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const recomputed = computeRecordCrc(rec);
    if (recomputed !== (rec.crc32 >>> 0)) {
      return {
        valid: false,
        checked: i + 1,
        badSeq: rec.seq,
        reason: `CRC-32 digest mismatch at seq #${rec.seq} (stored ${formatHex32(rec.crc32)} != computed ${formatHex32(recomputed)})`,
      };
    }
    if (i > 0 && (rec.prevCrc >>> 0) !== (expectedPrev >>> 0)) {
      return {
        valid: false,
        checked: i + 1,
        badSeq: rec.seq,
        reason: `Broken chain link at seq #${rec.seq} (prevCrc ${formatHex32(rec.prevCrc)} != expected ${formatHex32(expectedPrev)})`,
      };
    }
    expectedPrev = rec.crc32 >>> 0;
  }
  return {
    valid: true,
    checked: records.length,
    badSeq: null,
    reason: `All ${records.length} chained IEEE CRC-32 records verified intact`,
  };
}
