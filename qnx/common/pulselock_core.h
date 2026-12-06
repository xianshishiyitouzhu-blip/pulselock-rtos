/*
 * PulseLock RTOS — Portable ISO C11 Dual-Channel Medical & Surgical Safety Kernel
 * Target: QNX Neutrino 8.0 (qcc aarch64le / x86_64) & POSIX/ISO C11 host verification
 *
 * NOTE: Educational & engineering reference simulation inspired by IEC 62304,
 * IEC 60601-1-8, IEC 60601-2-24, and surgical active-constraint robotics.
 * NOT certified or approved for clinical or diagnostic use on patients.
 */

#ifndef PULSELOCK_CORE_H
#define PULSELOCK_CORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define PL_TICK_MS                 10u
#define PL_AIR_BUBBLE_LIMIT_UL     50.0
#define PL_OCCLUSION_LIMIT_MMHG    750.0
#define PL_OCCLUSION_SLOPE_MMHG_S  420.0
#define PL_VOTER_TOLERANCE_PCT     2.0
#define PL_LINK1_MM                180.0
#define PL_LINK2_MM                140.0
#define PL_MAX_JOINT_TORQUE_NM     18.0
#define PL_BLACKBOX_CAPACITY       64u
#define PL_MAX_TASKS               8u

typedef enum {
    PL_STATE_BOOT_SELF_TEST = 0,
    PL_STATE_IDLE           = 1,
    PL_STATE_ACTIVE         = 2,
    PL_STATE_PAUSED         = 3,
    PL_STATE_SAFE_HOLD      = 4,
    PL_STATE_EMERGENCY_LOCK = 5
} pl_state_t;

typedef enum {
    PL_ALARM_NONE   = 0,
    PL_ALARM_LOW    = 1,
    PL_ALARM_MEDIUM = 2,
    PL_ALARM_HIGH   = 3
} pl_alarm_prio_t;

typedef enum {
    PL_FAULT_NONE              = 0,
    PL_FAULT_AIR_IN_LINE       = 1 << 0,
    PL_FAULT_OCCLUSION         = 1 << 1,
    PL_FAULT_CHANNEL_DISAGREE  = 1 << 2,
    PL_FAULT_DERS_HARD_LIMIT   = 1 << 3,
    PL_FAULT_ORGAN_GEOFENCE    = 1 << 4,
    PL_FAULT_TORQUE_OVERLIMIT  = 1 << 5,
    PL_FAULT_WATCHDOG_OVERRUN  = 1 << 6,
    PL_FAULT_ESTOP             = 1 << 7,
    PL_FAULT_BATTERY_LOW       = 1 << 8,
    PL_FAULT_SOFT_LIMIT_WARN   = 1 << 9
} pl_fault_mask_t;

typedef enum {
    PL_DERS_OK        = 0,
    PL_DERS_SOFT_LOW  = 1,
    PL_DERS_SOFT_HIGH = 2,
    PL_DERS_HARD_LOW  = 3,
    PL_DERS_HARD_HIGH = 4
} pl_ders_status_t;

typedef enum {
    PL_DRUG_HEPARIN        = 0,
    PL_DRUG_INSULIN        = 1,
    PL_DRUG_NOREPINEPHRINE = 2,
    PL_DRUG_MORPHINE       = 3,
    PL_DRUG_COUNT          = 4
} pl_drug_id_t;

typedef struct {
    pl_drug_id_t id;
    const char  *name;
    const char  *concentration;
    double       hard_min_mlh;
    double       soft_min_mlh;
    double       soft_max_mlh;
    double       hard_max_mlh;
    double       default_rate_mlh;
} pl_drug_profile_t;

typedef struct {
    double center_x_mm;
    double center_y_mm;
    double radius_mm;
    double margin_mm;
} pl_keepout_zone_t;

typedef struct {
    double theta1_deg;
    double theta2_deg;
    double elbow_x_mm;
    double elbow_y_mm;
    double tip_x_mm;
    double tip_y_mm;
    double clamped_x_mm;
    double clamped_y_mm;
    double clearance_mm;
    double repulsive_torque_nm;
    double joint1_torque_nm;
    double joint2_torque_nm;
    bool   boundary_clamped;
    bool   hard_geofence_trip;
    bool   torque_trip;
} pl_arm_eval_t;

typedef struct {
    double rate_cmd_mlh;
    double rate_mon_mlh;
    double pressure_mmhg;
    double bubble_ul_tick;
    double battery_pct;
    double theta1_deg;
    double theta2_deg;
    double ext_torque1_nm;
    double ext_torque2_nm;
    bool   estop_pressed;
    bool   watchdog_overrun;
} pl_sensor_frame_t;

typedef struct {
    uint32_t seq;
    uint32_t tick_ms;
    uint8_t  state;
    uint8_t  alarm_prio;
    uint32_t fault_mask;
    int32_t  rate_centi_mlh;
    int32_t  pressure_deci_mmhg;
    int32_t  clearance_deci_mm;
    uint32_t prev_crc;
    uint32_t crc32;
} pl_blackbox_rec_t;

typedef struct {
    const char *name;
    uint8_t     priority;
    double      wcet_ms;
    double      period_ms;
    double      deadline_ms;
    double      aps_budget_pct;
    bool        safety_critical;
} pl_rt_task_t;

typedef struct {
    double   response_ms;
    double   slack_ms;
    uint32_t iterations;
    bool     schedulable;
} pl_rta_result_t;

typedef struct {
    pl_state_t         state;
    pl_alarm_prio_t    alarm_prio;
    uint32_t           active_faults;
    uint32_t           latched_faults;
    pl_drug_id_t       drug_id;
    double             target_rate_mlh;
    double             vtbi_ml;
    double             infused_ml;
    double             prev_pressure_mmhg;
    double             bubble_window_ul;
    bool               valve_clamped;
    bool               servo_braked;
    uint32_t           tick_count;
    uint32_t           clock_ms;
    pl_keepout_zone_t  organ_zone;
    pl_arm_eval_t      last_arm;
    pl_blackbox_rec_t  ring[PL_BLACKBOX_CAPACITY];
    uint32_t           ring_count;
    uint32_t           ring_head;
    uint32_t           next_seq;
    uint32_t           last_crc;
} pl_controller_t;

/* Drug Error Reduction System (DERS) */
const pl_drug_profile_t *pl_get_drug_profile(pl_drug_id_t id);
pl_ders_status_t pl_check_ders(pl_drug_id_t id, double rate_mlh);

/* Dual-channel controller lifecycle & safety loop */
void pl_init(pl_controller_t *ctrl, pl_drug_id_t drug_id, double vtbi_ml);
bool pl_run_self_test(pl_controller_t *ctrl);
pl_ders_status_t pl_set_rate(pl_controller_t *ctrl, double rate_mlh, bool override_soft);
bool pl_start(pl_controller_t *ctrl);
void pl_pause(pl_controller_t *ctrl);
bool pl_acknowledge_alarms(pl_controller_t *ctrl);
void pl_trigger_estop(pl_controller_t *ctrl);
void pl_step(pl_controller_t *ctrl, const pl_sensor_frame_t *frame);

/* 2-DOF surgical robot forward kinematics & virtual fixture geofence */
pl_arm_eval_t pl_eval_surgical_arm(double theta1_deg,
                                   double theta2_deg,
                                   double ext_torque1_nm,
                                   double ext_torque2_nm,
                                   const pl_keepout_zone_t *zone);

/* IEC 60601-1-8 alarm priority arbitration */
pl_alarm_prio_t pl_arbitrate_alarm(uint32_t fault_mask);

/* IEEE 802.3 CRC-32 & chained tamper-evident black-box verification */
uint32_t pl_crc32(const uint8_t *data, size_t len);
uint32_t pl_compute_record_crc(const pl_blackbox_rec_t *rec);
bool     pl_verify_blackbox(const pl_controller_t *ctrl, uint32_t *bad_seq_out);

/* Fixed-priority Joseph-Pandya exact Response-Time Analysis (RTA) */
bool pl_compute_rta(const pl_rt_task_t *tasks,
                    size_t count,
                    bool aps_enabled,
                    double storm_extra_ms,
                    pl_rta_result_t *results_out,
                    double *total_util_out);

#ifdef __cplusplus
}
#endif

#endif /* PULSELOCK_CORE_H */
