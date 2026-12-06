/*
 * PulseLock RTOS — Portable ISO C11 Dual-Channel Medical & Surgical Safety Kernel
 * Compiles cleanly with:
 *   gcc -std=c11 -Wall -Wextra -Werror -pedantic -O2
 *   qcc -Vgcc_ntox86_64 -std=c11 -Wall -Wextra -Werror -O2
 *   qcc -Vgcc_ntoaarch64le -std=c11 -Wall -Wextra -Werror -O2
 */

#include "pulselock_core.h"

#include <math.h>
#include <string.h>

#define PL_PI 3.14159265358979323846
#define PL_DEG_TO_RAD (PL_PI / 180.0)

static const pl_drug_profile_t k_drug_library[PL_DRUG_COUNT] = {
    { PL_DRUG_HEPARIN,        "Heparin Sodium",  "25,000 units / 250 mL", 2.0,  5.0,  22.0,  40.0,  12.0 },
    { PL_DRUG_INSULIN,        "Regular Insulin", "100 units / 100 mL",    0.5,  1.0,  15.0,  30.0,   4.5 },
    { PL_DRUG_NOREPINEPHRINE, "Norepinephrine",  "4 mg / 250 mL",         1.0,  2.0,  35.0,  60.0,  10.0 },
    { PL_DRUG_MORPHINE,       "Morphine Sulfate","50 mg / 50 mL",         0.2,  0.5,   8.0,  15.0,   2.0 }
};

static const uint32_t k_high_faults =
    PL_FAULT_AIR_IN_LINE |
    PL_FAULT_OCCLUSION |
    PL_FAULT_CHANNEL_DISAGREE |
    PL_FAULT_ORGAN_GEOFENCE |
    PL_FAULT_TORQUE_OVERLIMIT |
    PL_FAULT_WATCHDOG_OVERRUN |
    PL_FAULT_ESTOP;

static const uint32_t k_med_faults =
    PL_FAULT_DERS_HARD_LIMIT |
    PL_FAULT_BATTERY_LOW;

static const uint32_t k_low_faults =
    PL_FAULT_SOFT_LIMIT_WARN;

static void write_le32(uint8_t *buf, uint32_t v) {
    buf[0] = (uint8_t)(v & 0xFFu);
    buf[1] = (uint8_t)((v >> 8u) & 0xFFu);
    buf[2] = (uint8_t)((v >> 16u) & 0xFFu);
    buf[3] = (uint8_t)((v >> 24u) & 0xFFu);
}

static int32_t clamp_i32_round(double val) {
    if (!isfinite(val)) {
        return 0;
    }
    if (val > 2147483000.0) {
        return 2147483000;
    }
    if (val < -2147483000.0) {
        return -2147483000;
    }
    return (int32_t)llround(val);
}

uint32_t pl_crc32(const uint8_t *data, size_t len) {
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; ++i) {
        crc ^= (uint32_t)data[i];
        for (int b = 0; b < 8; ++b) {
            uint32_t mask = (crc & 1u) ? 0xEDB88320u : 0u;
            crc = (crc >> 1u) ^ mask;
        }
    }
    return crc ^ 0xFFFFFFFFu;
}

uint32_t pl_compute_record_crc(const pl_blackbox_rec_t *rec) {
    /* Canonical 30-byte little-endian payload matching JS src/core/blackbox.mjs bit-for-bit */
    uint8_t payload[30];
    write_le32(&payload[0],  rec->seq);
    write_le32(&payload[4],  rec->tick_ms);
    payload[8] = rec->state;
    payload[9] = rec->alarm_prio;
    write_le32(&payload[10], rec->fault_mask);
    write_le32(&payload[14], (uint32_t)rec->rate_centi_mlh);
    write_le32(&payload[18], (uint32_t)rec->pressure_deci_mmhg);
    write_le32(&payload[22], (uint32_t)rec->clearance_deci_mm);
    write_le32(&payload[26], rec->prev_crc);
    return pl_crc32(payload, sizeof(payload));
}

static void pl_append_blackbox(pl_controller_t *ctrl, double rate_mlh, double pressure_mmhg) {
    pl_blackbox_rec_t rec;
    memset(&rec, 0, sizeof(rec));
    rec.seq                = ctrl->next_seq++;
    rec.tick_ms            = ctrl->clock_ms;
    rec.state              = (uint8_t)ctrl->state;
    rec.alarm_prio         = (uint8_t)ctrl->alarm_prio;
    rec.fault_mask         = ctrl->active_faults | ctrl->latched_faults;
    rec.rate_centi_mlh     = clamp_i32_round(rate_mlh * 100.0);
    rec.pressure_deci_mmhg = clamp_i32_round(pressure_mmhg * 10.0);
    rec.clearance_deci_mm  = clamp_i32_round(ctrl->last_arm.clearance_mm * 10.0);
    rec.prev_crc           = ctrl->last_crc;
    rec.crc32              = pl_compute_record_crc(&rec);

    ctrl->ring[ctrl->ring_head] = rec;
    ctrl->ring_head = (ctrl->ring_head + 1u) % PL_BLACKBOX_CAPACITY;
    if (ctrl->ring_count < PL_BLACKBOX_CAPACITY) {
        ctrl->ring_count += 1u;
    }
    ctrl->last_crc = rec.crc32;
}

const pl_drug_profile_t *pl_get_drug_profile(pl_drug_id_t id) {
    if ((int)id < 0 || id >= PL_DRUG_COUNT) {
        return &k_drug_library[PL_DRUG_HEPARIN];
    }
    return &k_drug_library[id];
}

pl_ders_status_t pl_check_ders(pl_drug_id_t id, double rate_mlh) {
    const pl_drug_profile_t *p = pl_get_drug_profile(id);
    if (!isfinite(rate_mlh) || rate_mlh < p->hard_min_mlh) {
        return PL_DERS_HARD_LOW;
    }
    if (rate_mlh > p->hard_max_mlh) {
        return PL_DERS_HARD_HIGH;
    }
    if (rate_mlh < p->soft_min_mlh) {
        return PL_DERS_SOFT_LOW;
    }
    if (rate_mlh > p->soft_max_mlh) {
        return PL_DERS_SOFT_HIGH;
    }
    return PL_DERS_OK;
}

pl_alarm_prio_t pl_arbitrate_alarm(uint32_t fault_mask) {
    if ((fault_mask & k_high_faults) != 0u) {
        return PL_ALARM_HIGH;
    }
    if ((fault_mask & k_med_faults) != 0u) {
        return PL_ALARM_MEDIUM;
    }
    if ((fault_mask & k_low_faults) != 0u) {
        return PL_ALARM_LOW;
    }
    return PL_ALARM_NONE;
}

pl_arm_eval_t pl_eval_surgical_arm(double theta1_deg,
                                   double theta2_deg,
                                   double ext_torque1_nm,
                                   double ext_torque2_nm,
                                   const pl_keepout_zone_t *zone) {
    pl_arm_eval_t out;
    memset(&out, 0, sizeof(out));

    double t1 = isfinite(theta1_deg) ? theta1_deg : 0.0;
    double t2 = isfinite(theta2_deg) ? theta2_deg : 0.0;
    double e1 = isfinite(ext_torque1_nm) ? ext_torque1_nm : 0.0;
    double e2 = isfinite(ext_torque2_nm) ? ext_torque2_nm : 0.0;

    out.theta1_deg = t1;
    out.theta2_deg = t2;

    double r1 = t1 * PL_DEG_TO_RAD;
    double r12 = (t1 + t2) * PL_DEG_TO_RAD;

    out.elbow_x_mm = PL_LINK1_MM * cos(r1);
    out.elbow_y_mm = PL_LINK1_MM * sin(r1);
    out.tip_x_mm   = out.elbow_x_mm + PL_LINK2_MM * cos(r12);
    out.tip_y_mm   = out.elbow_y_mm + PL_LINK2_MM * sin(r12);
    out.clamped_x_mm = out.tip_x_mm;
    out.clamped_y_mm = out.tip_y_mm;

    if (zone != NULL && zone->radius_mm > 0.0) {
        double dx = out.tip_x_mm - zone->center_x_mm;
        double dy = out.tip_y_mm - zone->center_y_mm;
        double dist = hypot(dx, dy);
        double clearance = dist - zone->radius_mm;
        double safe_radius = zone->radius_mm + (zone->margin_mm > 0.0 ? zone->margin_mm : 0.0);

        out.clearance_mm = clearance;

        if (dist < safe_radius) {
            out.boundary_clamped = true;
            double ux = (dist > 1e-6) ? (dx / dist) : 1.0;
            double uy = (dist > 1e-6) ? (dy / dist) : 0.0;
            out.clamped_x_mm = zone->center_x_mm + ux * safe_radius;
            out.clamped_y_mm = zone->center_y_mm + uy * safe_radius;

            double penetration = safe_radius - dist;
            /* Linear virtual-fixture spring stiffness: 0.35 Nm per mm inside guard band */
            out.repulsive_torque_nm = penetration * 0.35;
        }
        if (clearance <= 0.0) {
            out.hard_geofence_trip = true;
        }
    } else {
        out.clearance_mm = 999.0;
    }

    out.joint1_torque_nm = fabs(e1) + out.repulsive_torque_nm * 0.65;
    out.joint2_torque_nm = fabs(e2) + out.repulsive_torque_nm * 0.35;
    if (out.joint1_torque_nm > PL_MAX_JOINT_TORQUE_NM ||
        out.joint2_torque_nm > PL_MAX_JOINT_TORQUE_NM) {
        out.torque_trip = true;
    }
    return out;
}

void pl_init(pl_controller_t *ctrl, pl_drug_id_t drug_id, double vtbi_ml) {
    memset(ctrl, 0, sizeof(*ctrl));
    const pl_drug_profile_t *prof = pl_get_drug_profile(drug_id);
    ctrl->state              = PL_STATE_BOOT_SELF_TEST;
    ctrl->alarm_prio         = PL_ALARM_NONE;
    ctrl->drug_id            = prof->id;
    ctrl->target_rate_mlh    = prof->default_rate_mlh;
    ctrl->vtbi_ml            = (isfinite(vtbi_ml) && vtbi_ml > 0.0) ? vtbi_ml : 250.0;
    ctrl->prev_pressure_mmhg = 120.0;
    ctrl->valve_clamped      = true;
    ctrl->servo_braked       = true;
    ctrl->next_seq           = 1u;
    ctrl->last_crc           = 0u;
    /* Default critical vessel / organ keep-out circle in surgical workspace */
    ctrl->organ_zone.center_x_mm = 165.0;
    ctrl->organ_zone.center_y_mm = 115.0;
    ctrl->organ_zone.radius_mm   = 45.0;
    ctrl->organ_zone.margin_mm   = 18.0;
    ctrl->last_arm = pl_eval_surgical_arm(25.0, -30.0, 1.5, 0.8, &ctrl->organ_zone);
    pl_append_blackbox(ctrl, 0.0, ctrl->prev_pressure_mmhg);
}

bool pl_run_self_test(pl_controller_t *ctrl) {
    /* Deterministic POST verifying IEEE CRC-32 standard check vector "123456789" */
    static const uint8_t k_vec[9] = { '1','2','3','4','5','6','7','8','9' };
    if (pl_crc32(k_vec, sizeof(k_vec)) != 0xCBF43926u) {
        ctrl->state = PL_STATE_EMERGENCY_LOCK;
        ctrl->latched_faults |= PL_FAULT_WATCHDOG_OVERRUN;
        ctrl->alarm_prio = PL_ALARM_HIGH;
        return false;
    }
    ctrl->state = PL_STATE_IDLE;
    ctrl->valve_clamped = true;
    ctrl->servo_braked = true;
    pl_append_blackbox(ctrl, 0.0, ctrl->prev_pressure_mmhg);
    return true;
}

pl_ders_status_t pl_set_rate(pl_controller_t *ctrl, double rate_mlh, bool override_soft) {
    pl_ders_status_t st = pl_check_ders(ctrl->drug_id, rate_mlh);
    if (st == PL_DERS_HARD_LOW || st == PL_DERS_HARD_HIGH) {
        ctrl->active_faults |= PL_FAULT_DERS_HARD_LIMIT;
        ctrl->alarm_prio = pl_arbitrate_alarm(ctrl->active_faults | ctrl->latched_faults);
        pl_append_blackbox(ctrl, rate_mlh, ctrl->prev_pressure_mmhg);
        return st;
    }
    ctrl->active_faults &= ~(uint32_t)PL_FAULT_DERS_HARD_LIMIT;
    if (st == PL_DERS_SOFT_LOW || st == PL_DERS_SOFT_HIGH) {
        ctrl->active_faults |= PL_FAULT_SOFT_LIMIT_WARN;
        if (!override_soft) {
            ctrl->alarm_prio = pl_arbitrate_alarm(ctrl->active_faults | ctrl->latched_faults);
            pl_append_blackbox(ctrl, rate_mlh, ctrl->prev_pressure_mmhg);
            return st;
        }
    } else {
        ctrl->active_faults &= ~(uint32_t)PL_FAULT_SOFT_LIMIT_WARN;
    }
    ctrl->target_rate_mlh = rate_mlh;
    ctrl->alarm_prio = pl_arbitrate_alarm(ctrl->active_faults | ctrl->latched_faults);
    pl_append_blackbox(ctrl, ctrl->target_rate_mlh, ctrl->prev_pressure_mmhg);
    return st;
}

bool pl_start(pl_controller_t *ctrl) {
    if (ctrl->state == PL_STATE_BOOT_SELF_TEST ||
        ctrl->state == PL_STATE_EMERGENCY_LOCK ||
        (ctrl->latched_faults & k_high_faults) != 0u ||
        (ctrl->active_faults & k_high_faults) != 0u) {
        return false;
    }
    ctrl->state = PL_STATE_ACTIVE;
    ctrl->valve_clamped = false;
    ctrl->servo_braked = false;
    pl_append_blackbox(ctrl, ctrl->target_rate_mlh, ctrl->prev_pressure_mmhg);
    return true;
}

void pl_pause(pl_controller_t *ctrl) {
    if (ctrl->state == PL_STATE_ACTIVE) {
        ctrl->state = PL_STATE_PAUSED;
        ctrl->valve_clamped = true;
        ctrl->servo_braked = true;
        pl_append_blackbox(ctrl, 0.0, ctrl->prev_pressure_mmhg);
    }
}

void pl_trigger_estop(pl_controller_t *ctrl) {
    ctrl->active_faults |= PL_FAULT_ESTOP;
    ctrl->latched_faults |= PL_FAULT_ESTOP;
    ctrl->state = PL_STATE_EMERGENCY_LOCK;
    ctrl->valve_clamped = true;
    ctrl->servo_braked = true;
    ctrl->alarm_prio = PL_ALARM_HIGH;
    pl_append_blackbox(ctrl, 0.0, ctrl->prev_pressure_mmhg);
}

bool pl_acknowledge_alarms(pl_controller_t *ctrl) {
    /* Cannot clear latching HIGH alarms while the underlying active fault remains present */
    if ((ctrl->active_faults & k_high_faults) != 0u) {
        return false;
    }
    ctrl->latched_faults = 0u;
    ctrl->active_faults &= ~(uint32_t)PL_FAULT_DERS_HARD_LIMIT;
    ctrl->bubble_window_ul = 0.0;
    ctrl->alarm_prio = pl_arbitrate_alarm(ctrl->active_faults);
    if (ctrl->state == PL_STATE_SAFE_HOLD || ctrl->state == PL_STATE_EMERGENCY_LOCK) {
        ctrl->state = PL_STATE_IDLE;
    }
    pl_append_blackbox(ctrl, 0.0, ctrl->prev_pressure_mmhg);
    return true;
}

void pl_step(pl_controller_t *ctrl, const pl_sensor_frame_t *frame) {
    ctrl->tick_count += 1u;
    ctrl->clock_ms   += PL_TICK_MS;

    uint32_t faults = ctrl->active_faults & (uint32_t)(PL_FAULT_DERS_HARD_LIMIT | PL_FAULT_SOFT_LIMIT_WARN);

    double pressure = isfinite(frame->pressure_mmhg) ? frame->pressure_mmhg : ctrl->prev_pressure_mmhg;
    double slope_mmhg_s = (pressure - ctrl->prev_pressure_mmhg) / ((double)PL_TICK_MS / 1000.0);
    ctrl->prev_pressure_mmhg = pressure;

    double bubble = (isfinite(frame->bubble_ul_tick) && frame->bubble_ul_tick > 0.0)
        ? frame->bubble_ul_tick
        : 0.0;
    /* Exponential decay sliding window approximates ultrasonic cumulative bubble integration */
    ctrl->bubble_window_ul = ctrl->bubble_window_ul * 0.96 + bubble;

    if (ctrl->bubble_window_ul >= PL_AIR_BUBBLE_LIMIT_UL) {
        faults |= PL_FAULT_AIR_IN_LINE;
    }
    if (pressure >= PL_OCCLUSION_LIMIT_MMHG || slope_mmhg_s >= PL_OCCLUSION_SLOPE_MMHG_S) {
        faults |= PL_FAULT_OCCLUSION;
    }

    double cmd = isfinite(frame->rate_cmd_mlh) ? frame->rate_cmd_mlh : 0.0;
    double mon = isfinite(frame->rate_mon_mlh) ? frame->rate_mon_mlh : 0.0;
    if (ctrl->state == PL_STATE_ACTIVE && cmd > 0.05) {
        double diff_pct = (fabs(cmd - mon) / cmd) * 100.0;
        if (diff_pct > PL_VOTER_TOLERANCE_PCT) {
            faults |= PL_FAULT_CHANNEL_DISAGREE;
        }
    }

    ctrl->last_arm = pl_eval_surgical_arm(
        frame->theta1_deg,
        frame->theta2_deg,
        frame->ext_torque1_nm,
        frame->ext_torque2_nm,
        &ctrl->organ_zone
    );
    if (ctrl->last_arm.hard_geofence_trip) {
        faults |= PL_FAULT_ORGAN_GEOFENCE;
    }
    if (ctrl->last_arm.torque_trip) {
        faults |= PL_FAULT_TORQUE_OVERLIMIT;
    }
    if (frame->watchdog_overrun) {
        faults |= PL_FAULT_WATCHDOG_OVERRUN;
    }
    if (frame->estop_pressed) {
        faults |= PL_FAULT_ESTOP;
    }
    if (isfinite(frame->battery_pct) && frame->battery_pct < 15.0) {
        faults |= PL_FAULT_BATTERY_LOW;
    }

    ctrl->active_faults = faults;
    ctrl->latched_faults |= (faults & k_high_faults);
    ctrl->alarm_prio = pl_arbitrate_alarm(ctrl->active_faults | ctrl->latched_faults);

    if ((faults & (PL_FAULT_ESTOP | PL_FAULT_WATCHDOG_OVERRUN)) != 0u) {
        ctrl->state = PL_STATE_EMERGENCY_LOCK;
        ctrl->valve_clamped = true;
        ctrl->servo_braked = true;
    } else if ((faults & k_high_faults) != 0u) {
        ctrl->state = PL_STATE_SAFE_HOLD;
        ctrl->valve_clamped = true;
        ctrl->servo_braked = true;
    } else if (ctrl->state == PL_STATE_ACTIVE) {
        double delivered_ml = (ctrl->target_rate_mlh / 3600.0) * ((double)PL_TICK_MS / 1000.0);
        ctrl->infused_ml += delivered_ml;
        if (ctrl->infused_ml >= ctrl->vtbi_ml) {
            ctrl->infused_ml = ctrl->vtbi_ml;
            ctrl->state = PL_STATE_IDLE;
            ctrl->valve_clamped = true;
        }
    }

    double logged_rate = (ctrl->state == PL_STATE_ACTIVE) ? ctrl->target_rate_mlh : 0.0;
    pl_append_blackbox(ctrl, logged_rate, pressure);
}

bool pl_verify_blackbox(const pl_controller_t *ctrl, uint32_t *bad_seq_out) {
    if (ctrl->ring_count == 0u) {
        return true;
    }
    uint32_t start = (ctrl->ring_count == PL_BLACKBOX_CAPACITY) ? ctrl->ring_head : 0u;
    uint32_t expected_prev = 0u;

    for (uint32_t i = 0u; i < ctrl->ring_count; ++i) {
        uint32_t idx = (start + i) % PL_BLACKBOX_CAPACITY;
        const pl_blackbox_rec_t *rec = &ctrl->ring[idx];
        uint32_t recomputed = pl_compute_record_crc(rec);
        if (recomputed != rec->crc32) {
            if (bad_seq_out != NULL) {
                *bad_seq_out = rec->seq;
            }
            return false;
        }
        if (i > 0u && rec->prev_crc != expected_prev) {
            if (bad_seq_out != NULL) {
                *bad_seq_out = rec->seq;
            }
            return false;
        }
        expected_prev = rec->crc32;
    }
    return true;
}

bool pl_compute_rta(const pl_rt_task_t *tasks,
                    size_t count,
                    bool aps_enabled,
                    double storm_extra_ms,
                    pl_rta_result_t *results_out,
                    double *total_util_out) {
    if (count == 0u || count > PL_MAX_TASKS) {
        if (total_util_out != NULL) {
            *total_util_out = 0.0;
        }
        return false;
    }

    double storm = (isfinite(storm_extra_ms) && storm_extra_ms > 0.0) ? storm_extra_ms : 0.0;
    double total_util = 0.0;
    bool all_ok = true;

    for (size_t i = 0; i < count; ++i) {
        double eff_wcet = tasks[i].wcet_ms;
        if (!tasks[i].safety_critical && storm > 0.0) {
            eff_wcet += storm;
        }
        if (tasks[i].period_ms > 0.0) {
            total_util += eff_wcet / tasks[i].period_ms;
        }
    }
    if (total_util_out != NULL) {
        *total_util_out = total_util;
    }

    for (size_t i = 0; i < count; ++i) {
        double ci = tasks[i].wcet_ms;
        if (!tasks[i].safety_critical && storm > 0.0) {
            ci += storm;
        }
        double di = tasks[i].deadline_ms;
        uint32_t iter = 0u;
        bool converged = false;

        /* Without QNX APS partitioning, a runaway low-priority telemetry storm models
         * bounded shared-bus / driver contention blocking safety-critical threads.
         * With APS enabled, safety partitions hold guaranteed CPU budgets (B_i = 0). */
        double blocking = (!aps_enabled && tasks[i].safety_critical && storm > 0.0)
            ? fmin(storm * 0.72, 22.0)
            : 0.0;

        double r = ci + blocking;

        for (iter = 1u; iter <= 128u; ++iter) {
            double interference = 0.0;
            for (size_t j = 0; j < count; ++j) {
                if (j == i || tasks[j].period_ms <= 0.0) {
                    continue;
                }
                if (tasks[j].priority > tasks[i].priority ||
                    (tasks[j].priority == tasks[i].priority && j < i)) {
                    double cj = tasks[j].wcet_ms;
                    if (!tasks[j].safety_critical && storm > 0.0) {
                        cj += storm;
                    }
                    interference += ceil(r / tasks[j].period_ms) * cj;
                }
            }
            double next_r = ci + blocking + interference;
            if (fabs(next_r - r) < 1e-9) {
                r = next_r;
                converged = true;
                break;
            }
            r = next_r;
            if (r > di * 4.0) {
                break;
            }
        }

        results_out[i].response_ms = r;
        results_out[i].slack_ms    = di - r;
        results_out[i].iterations  = iter;
        results_out[i].schedulable = converged && (r <= di);
        if (tasks[i].safety_critical && !results_out[i].schedulable) {
            all_ok = false;
        }
        if (!tasks[i].safety_critical && !aps_enabled && !results_out[i].schedulable) {
            all_ok = false;
        }
    }

    return all_ok;
}
