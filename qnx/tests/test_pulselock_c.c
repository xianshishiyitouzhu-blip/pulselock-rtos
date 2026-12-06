/*
 * PulseLock RTOS — Automated ISO C11 Unit & Parity Test Suite
 * Compiled in CI with:
 *   gcc -std=c11 -Wall -Wextra -Werror -pedantic -O1 -fsanitize=address,undefined \
 *       qnx/common/pulselock_core.c qnx/tests/test_pulselock_c.c -lm -o qnx/build/test_pulselock_c
 */

#include "../common/pulselock_core.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_pass = 0;

#define ASSERT_TRUE(expr) do { \
    if (!(expr)) { \
        fprintf(stderr, "FAIL [%s:%d]: %s\n", __FILE__, __LINE__, #expr); \
        exit(EXIT_FAILURE); \
    } \
} while (0)

#define ASSERT_NEAR(a, b, tol) do { \
    double _da = (a), _db = (b); \
    if (fabs(_da - _db) > (tol)) { \
        fprintf(stderr, "FAIL [%s:%d]: %.6f != %.6f (tol %.6f)\n", __FILE__, __LINE__, _da, _db, (tol)); \
        exit(EXIT_FAILURE); \
    } \
} while (0)

static void test_crc32_ieee_vector(void) {
    const uint8_t vec[9] = { '1','2','3','4','5','6','7','8','9' };
    ASSERT_TRUE(pl_crc32(vec, sizeof(vec)) == 0xCBF43926u);
    g_pass++;
}

static void test_ders_guardrails(void) {
    /* Heparin: hard [2, 40], soft [5, 22] */
    ASSERT_TRUE(pl_check_ders(PL_DRUG_HEPARIN, 12.0)  == PL_DERS_OK);
    ASSERT_TRUE(pl_check_ders(PL_DRUG_HEPARIN, 30.0)  == PL_DERS_SOFT_HIGH);
    ASSERT_TRUE(pl_check_ders(PL_DRUG_HEPARIN, 3.0)   == PL_DERS_SOFT_LOW);
    ASSERT_TRUE(pl_check_ders(PL_DRUG_HEPARIN, 120.0) == PL_DERS_HARD_HIGH); /* 10x overdose */
    ASSERT_TRUE(pl_check_ders(PL_DRUG_HEPARIN, 0.5)   == PL_DERS_HARD_LOW);
    ASSERT_TRUE(pl_check_ders(PL_DRUG_INSULIN, 45.0)  == PL_DERS_HARD_HIGH);

    pl_controller_t c;
    pl_init(&c, PL_DRUG_HEPARIN, 250.0);
    ASSERT_TRUE(pl_run_self_test(&c));
    ASSERT_TRUE(pl_set_rate(&c, 120.0, false) == PL_DERS_HARD_HIGH);
    ASSERT_NEAR(c.target_rate_mlh, 12.0, 1e-9);
    ASSERT_TRUE((c.active_faults & PL_FAULT_DERS_HARD_LIMIT) != 0u);

    /* Soft-high blocked unless override_soft=true */
    ASSERT_TRUE(pl_set_rate(&c, 28.0, false) == PL_DERS_SOFT_HIGH);
    ASSERT_NEAR(c.target_rate_mlh, 12.0, 1e-9);
    ASSERT_TRUE(pl_set_rate(&c, 28.0, true) == PL_DERS_SOFT_HIGH);
    ASSERT_NEAR(c.target_rate_mlh, 28.0, 1e-9);
    g_pass++;
}

static void test_air_bubble_and_latching_ack(void) {
    pl_controller_t c;
    pl_init(&c, PL_DRUG_HEPARIN, 250.0);
    ASSERT_TRUE(!pl_start(&c)); /* Cannot start before POST */
    ASSERT_TRUE(pl_run_self_test(&c));
    ASSERT_TRUE(pl_start(&c));

    pl_sensor_frame_t f;
    memset(&f, 0, sizeof(f));
    f.rate_cmd_mlh  = 12.0;
    f.rate_mon_mlh  = 12.0;
    f.pressure_mmhg = 120.0;
    f.battery_pct   = 90.0;
    f.theta1_deg    = 25.0;
    f.theta2_deg    = -30.0;
    f.bubble_ul_tick = 65.0;
    pl_step(&c, &f);

    ASSERT_TRUE(c.state == PL_STATE_SAFE_HOLD);
    ASSERT_TRUE(c.valve_clamped && c.servo_braked);
    ASSERT_TRUE(c.alarm_prio == PL_ALARM_HIGH);
    ASSERT_TRUE(!pl_acknowledge_alarms(&c)); /* Active bubble still >= 50 uL */

    /* Decay ultrasonic window below 50 uL with clean fluid ticks */
    f.bubble_ul_tick = 0.0;
    for (int i = 0; i < 12; ++i) {
        pl_step(&c, &f);
    }
    ASSERT_TRUE((c.active_faults & PL_FAULT_AIR_IN_LINE) == 0u);
    ASSERT_TRUE((c.latched_faults & PL_FAULT_AIR_IN_LINE) != 0u);
    ASSERT_TRUE(c.alarm_prio == PL_ALARM_HIGH); /* Still latched until clinician ACK */
    ASSERT_TRUE(pl_acknowledge_alarms(&c));
    ASSERT_TRUE(c.state == PL_STATE_IDLE);
    ASSERT_TRUE(c.alarm_prio == PL_ALARM_NONE);
    g_pass++;
}

static void test_dual_channel_voter_and_alarm_preemption(void) {
    pl_controller_t c;
    pl_init(&c, PL_DRUG_NOREPINEPHRINE, 250.0);
    ASSERT_TRUE(pl_run_self_test(&c));
    ASSERT_TRUE(pl_start(&c));

    pl_sensor_frame_t f;
    memset(&f, 0, sizeof(f));
    f.rate_cmd_mlh  = 10.0;
    f.rate_mon_mlh  = 10.6; /* +6% > 2% tolerance */
    f.pressure_mmhg = 120.0;
    f.battery_pct   = 10.0; /* Also LOW battery (MEDIUM alarm) */
    f.theta1_deg    = 25.0;
    f.theta2_deg    = -30.0;
    pl_step(&c, &f);

    ASSERT_TRUE((c.active_faults & PL_FAULT_CHANNEL_DISAGREE) != 0u);
    ASSERT_TRUE((c.active_faults & PL_FAULT_BATTERY_LOW) != 0u);
    /* IEC 60601-1-8: HIGH must strictly preempt MEDIUM */
    ASSERT_TRUE(c.alarm_prio == PL_ALARM_HIGH);
    ASSERT_TRUE(c.state == PL_STATE_SAFE_HOLD);
    g_pass++;
}

static void test_surgical_arm_kinematics_and_geofence(void) {
    pl_keepout_zone_t z = { 165.0, 115.0, 45.0, 18.0 };

    /* Safe pose: theta1=0, theta2=0 -> tip at (320, 0) */
    pl_arm_eval_t safe = pl_eval_surgical_arm(0.0, 0.0, 1.0, 0.5, &z);
    ASSERT_NEAR(safe.elbow_x_mm, 180.0, 1e-6);
    ASSERT_NEAR(safe.tip_x_mm, 320.0, 1e-6);
    ASSERT_NEAR(safe.tip_y_mm, 0.0, 1e-6);
    ASSERT_TRUE(!safe.boundary_clamped && !safe.hard_geofence_trip);

    /* Guard-band only: t1=62, t2=-77 -> clearance ~ +10.27 mm */
    pl_arm_eval_t guard = pl_eval_surgical_arm(62.0, -77.0, 2.0, 1.0, &z);
    ASSERT_TRUE(guard.boundary_clamped && !guard.hard_geofence_trip);
    ASSERT_TRUE(guard.clearance_mm > 0.0 && guard.clearance_mm < z.margin_mm);

    /* Intruding pose near (165, 115): theta1=78 deg, theta2=-95 deg */
    pl_arm_eval_t hit = pl_eval_surgical_arm(78.0, -95.0, 2.0, 1.0, &z);
    double dist_clamped = hypot(hit.clamped_x_mm - z.center_x_mm, hit.clamped_y_mm - z.center_y_mm);
    ASSERT_TRUE(hit.boundary_clamped);
    ASSERT_TRUE(hit.hard_geofence_trip);
    ASSERT_NEAR(dist_clamped, z.radius_mm + z.margin_mm, 1e-4);
    ASSERT_TRUE(hit.repulsive_torque_nm > 0.0);
    g_pass++;
}

static void test_blackbox_tamper_detection(void) {
    pl_controller_t c;
    pl_init(&c, PL_DRUG_HEPARIN, 250.0);
    ASSERT_TRUE(pl_run_self_test(&c));
    ASSERT_TRUE(pl_start(&c));

    pl_sensor_frame_t f;
    memset(&f, 0, sizeof(f));
    f.rate_cmd_mlh = 12.0;
    f.rate_mon_mlh = 12.0;
    f.pressure_mmhg = 121.5;
    f.battery_pct = 90.0;
    pl_step(&c, &f);
    pl_step(&c, &f);

    uint32_t bad_seq = 0u;
    ASSERT_TRUE(pl_verify_blackbox(&c, &bad_seq));

    /* Cross-language bit-exact CRC-32 parity with src/core/blackbox.mjs */
    ASSERT_TRUE(c.ring[0].crc32 == 0xA710E5C4u);
    ASSERT_TRUE(c.ring[1].crc32 == 0xA0EFEB1Cu);
    ASSERT_TRUE(c.ring[2].crc32 == 0x6650BC8Du);

    /* Tamper with pressure in record index 2 */
    c.ring[2].pressure_deci_mmhg += 100;
    ASSERT_TRUE(!pl_verify_blackbox(&c, &bad_seq));
    ASSERT_TRUE(bad_seq == c.ring[2].seq);
    g_pass++;
}

static void test_joseph_pandya_rta_and_aps(void) {
    const pl_rt_task_t tasks[5] = {
        { "SafetyVoter",     63, 0.8,  10.0,  10.0, 45.0, true  },
        { "AirBubbleISR",    58, 0.6,  10.0,  10.0, 25.0, true  },
        { "SurgicalArmLoop", 50, 1.4,  10.0,  10.0, 20.0, true  },
        { "PumpMotorCtrl",   42, 1.2,  20.0,  20.0,  0.0, true  },
        { "TelemetryWeb",    15, 2.0,  50.0,  50.0, 10.0, false }
    };
    pl_rta_result_t res[5];
    double util = 0.0;

    /* Nominal load: all 5 schedulable */
    ASSERT_TRUE(pl_compute_rta(tasks, 5u, true, 0.0, res, &util));
    ASSERT_NEAR(res[0].response_ms, 0.8, 1e-6);
    ASSERT_NEAR(res[1].response_ms, 1.4, 1e-6);
    ASSERT_NEAR(res[2].response_ms, 2.8, 1e-6);
    ASSERT_NEAR(res[3].response_ms, 4.0, 1e-6);
    ASSERT_NEAR(res[4].response_ms, 6.0, 1e-6);

    /* Telemetry storm (+18 ms) WITHOUT APS -> safety tasks fail deadlines due to blocking */
    ASSERT_TRUE(!pl_compute_rta(tasks, 5u, false, 18.0, res, &util));
    ASSERT_TRUE(!res[0].schedulable);

    /* Telemetry storm (+18 ms) WITH QNX APS -> ALL 4 safety-critical tasks keep exact nominal R_i */
    ASSERT_TRUE(pl_compute_rta(tasks, 5u, true, 18.0, res, &util));
    ASSERT_TRUE(res[0].schedulable && res[1].schedulable && res[2].schedulable && res[3].schedulable);
    ASSERT_NEAR(res[2].response_ms, 2.8, 1e-6);
    g_pass++;
}

int main(void) {
    test_crc32_ieee_vector();
    test_ders_guardrails();
    test_air_bubble_and_latching_ack();
    test_dual_channel_voter_and_alarm_preemption();
    test_surgical_arm_kinematics_and_geofence();
    test_blackbox_tamper_detection();
    test_joseph_pandya_rta_and_aps();
    printf("PULSELOCK_C11_TESTS_PASS: %d/7\n", g_pass);
    return EXIT_SUCCESS;
}
