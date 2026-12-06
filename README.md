# PulseLock RTOS

**Deterministic Multi-Channel IV Infusion Pump & 2-DOF Surgical Robot Safety Controller for QNX Neutrino 8.0.**

Built with a portable zero-allocation **ISO C11 safety kernel** (`qnx/common/pulselock_core.{h,c}`), a native **QNX Neutrino 8.0 Resource Manager** (`/dev/pulselock`), `mkifs` OS image buildfile, least-privilege `secpol` security policy, and a bit-exact **zero-dependency Node/browser ESM workbench + 5-step interactive QNX 8.0 Codelab**.

- **Live Workbench (GitHub Pages):** `https://xianshishiyitouzhu-blip.github.io/pulselock-rtos/`
- **Interactive QNX 8.0 Codelab:** `https://xianshishiyitouzhu-blip.github.io/pulselock-rtos/codelab.html`

> **Safety & Provenance Notice:** PulseLock RTOS is an open-source engineering reference architecture inspired by IEC 62304, IEC 60601-1-8, and IEC 60601-2-24 for real-time systems prototyping and education. All built-in telemetry traces and scenarios carry explicit `synthetic_benchmark` provenance. **Not cleared, certified, or approved for clinical or diagnostic use on patients.**

---

## Core Architecture & QNX 8.0 Capabilities

| Subsystem | Implementation | Key Safety Invariant |
|---|---|---|
| **DERS Drug Library Guardrails** | `pulselock_core.c` & `safety-kernel.mjs` | 4 high-alert IV drugs (*Heparin, Regular Insulin, Norepinephrine, Morphine*). Hard min/max ceilings deterministically reject 10× decimal-point dosing errors; soft limits require explicit clinician override. |
| **Dual-Channel Interlock FSM** | `BOOT_SELF_TEST -> IDLE -> ACTIVE -> PAUSED -> SAFE_HOLD -> EMERGENCY_LOCK` | Refuses `start()` until IEEE CRC-32 POST (`"123456789" -> 0xCBF43926`) passes. Trips `SAFE_HOLD` (valve clamped, servo braked) on `>= 50 µL` ultrasonic air-in-line bubble, `>= 750 mmHg` or `>= 420 mmHg/s` occlusion, or `> 2.0%` Command-vs-Monitor rate divergence. |
| **IEC 60601-1-8 Alarm Arbitrator** | `pl_arbitrate_alarm()` / `arbitrateAlarm()` | Strict priority preemption (`HIGH > MEDIUM > LOW > NONE`) so a low-battery advisory never masks an air-in-line or organ-boundary trip. Latching `HIGH` alarms refuse clinician ACK until active fault clears. |
| **2-DOF Surgical Robot Geofence** | `pl_eval_surgical_arm()` / `evaluateSurgicalArm()` | Planar kinematics (`L1 = 180 mm`, `L2 = 140 mm`) with a 45 mm critical-organ keep-out circle + 18 mm virtual-fixture guard band (`0.35 Nm/mm` repulsive clamping) and `18.0 Nm` joint torque limit. |
| **Exact Real-Time Schedulability** | `pl_compute_rta()` / `computeRta()` | Fixed-priority **Joseph–Pandya Response-Time Analysis (`R_i` vs `D_i`)** + Liu–Layland utilization bound demonstrating **QNX Adaptive Partitioning (APS)** isolating `safety_crit` (`45%`), `sensors_rt` (`25%`), and `surgical_rt` (`20%`) from a runaway `telemetry` (`10%`) CPU storm. |
| **Tamper-Evident Black-Box** | `pl_compute_record_crc()` & `blackbox.mjs` | Chained IEEE 802.3 **CRC-32** ring buffer (`64` records) over an identical canonical **30-byte little-endian** layout matching C11 and JS bit-for-bit. Instant tamper detection on modified payloads or broken `prev_crc` links. |
| **Native QNX 8.0 Resource Manager** | `qnx/resmgr/pulselock_resmgr.c` | Registers `/dev/pulselock` via `resmgr_attach()`, routes typed `devctl()` commands (`DCMD_PL_*`), runs a `100 Hz` `CLOCK_MONOTONIC` `SIGEV_PULSE` timer at FIFO prio `63`, drops root abilities via `procmgr_ability()`, binds to APS partition `safety_crit`, logs via `slog2f()`, and supports optional `ham_attach_self()` heartbeat (`-DPULSELOCK_WITH_HAM`). |

---

## Quickstart & Automated Verification

### 1. Run Zero-Dependency Web Workbench & Node Tests (Node.js &ge; 20)

```bash
# Syntax check all JS/MJS modules
npm run check

# Run all 14 unit, parity, and HTTP security tests
npm test

# Run deterministic CLI fault-injection simulation demo
npm run demo:sim

# Serve the 5-tab workbench + codelab locally at http://127.0.0.1:4180
npm start
```

### 2. Compile & Verify Portable ISO C11 Safety Kernel (Linux / macOS / CI)

```bash
# Strict ISO C11 (-Wall -Wextra -Werror -pedantic) with AddressSanitizer + UBSan (7/7 tests)
make -C qnx host-test

# Compile and run portable host resource-manager dry-run harness
make -C qnx host-harness
```

### 3. Cross-Compile Native QNX Neutrino 8.0 Target Binaries & IFS Image

> **Truthful Target Status:** GitHub Actions CI automatically verifies the ISO C11 safety kernel + host harness under `gcc` with ASan/UBSan and the Node.js 20/22 suite on every push. Cross-compiling `pulselock_resmgr` and running `mkifs` / `secpolcompile` require a local licensed installation of **QNX Software Development Platform (SDP) 8.0** (free for non-commercial use via BlackBerry QNX Everywhere).

```bash
source ~/qnx800/qnxsdp-env.sh

# Build QNX 8.0 x86_64 (QEMU) or aarch64le (Raspberry Pi 4)
make -C qnx qnx-build ARCH=x86_64
make -C qnx qnx-ifs   ARCH=x86_64

# Compile least-privilege QNX security policy
secpolcompile -i qnx/secpol/pulselock.secpol -o qnx/build/secpol.bin
```

Inside the booted QNX 8.0 image:

```sh
cat /dev/pulselock
slog2info -b pulselock_resmgr
aps show
```

---

## Project Structure

```text
├── index.html                           # 5-tab zero-CDN clinical & surgical workbench
├── codelab.html                         # Standalone 5-step interactive QNX 8.0 tutorial
├── styles.css                           # Clinical dark teal / IEC 60601-1-8 alarm theme
├── server.mjs                           # Hardened local static server (allowlist, 403/400/405, nosniff)
├── qnx/
│   ├── Makefile                         # Dual host (gcc ASan/UBSan) & QNX SDP 8.0 (qcc) build
│   ├── common/
│   │   ├── pulselock_core.h             # Portable ISO C11 safety kernel API
│   │   └── pulselock_core.c             # DERS, dual voter, kinematics, CRC-32, Joseph-Pandya RTA
│   ├── resmgr/pulselock_resmgr.c        # Native QNX 8.0 /dev/pulselock resource manager + host harness
│   ├── tests/test_pulselock_c.c         # 7 ISO C11 unit tests
│   ├── ifs/pulselock_qnx8.build         # QNX 8.0 mkifs bootfile with APS partitions & HAM
│   └── secpol/pulselock.secpol          # Least-privilege QNX security policy
├── src/
│   ├── core/
│   │   ├── blackbox.mjs                 # IEEE CRC-32 & 30-byte LE chained black-box (C11 parity)
│   │   ├── safety-kernel.mjs            # Infusion pump, DERS, voter, 2-DOF surgical arm
│   │   ├── rta-scheduler.mjs            # Joseph-Pandya exact RTA & QNX APS partition model
│   │   ├── scenarios.mjs                # 4 deterministic synthetic_benchmark fault scenarios
│   │   └── exporter.mjs                 # Markdown & RFC-4180 formula-safe CSV exporters
│   └── ui/app.mjs                       # Pure ESM interactive SVG console (esc() XSS-safe)
├── scripts/demo-sim.mjs                 # Deterministic CLI scenario & RTA runner
├── test/{core,server}.test.mjs          # 14 automated Node tests
└── .github/workflows/ci-and-pages.yml   # C11 ASan/UBSan + Node 20/22 CI + GitHub Pages deploy
```

---

## License

MIT — see [LICENSE](./LICENSE).
