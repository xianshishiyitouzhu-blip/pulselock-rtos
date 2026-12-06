/*
 * PulseLock RTOS — Native QNX Neutrino 8.0 Resource Manager (/dev/pulselock)
 *
 * Demonstrates authentic QNX 8.0 microkernel capabilities:
 *   - Resource manager namespace registration (resmgr_attach / dispatch_create)
 *   - Synchronous POSIX devctl() / _IO_MSG command routing (DCMD_PL_*)
 *   - 100 Hz deterministic kernel pulse timer (timer_create + SIGEV_PULSE)
 *   - Least-privilege capability dropping (procmgr_ability)
 *   - Adaptive Partitioning Scheduler (sched_aps) budget binding
 *   - Structured system logging (slog2f) & High-Availability Manager (HAM) heartbeat
 *
 * Build on QNX SDP 8.0:
 *   source ~/qnx800/qnxsdp-env.sh
 *   make -C qnx ARCH=x86_64        # or ARCH=aarch64le (Raspberry Pi 4)
 *
 * On non-QNX POSIX hosts, compiles a portable dry-run CLI harness linked against
 * the identical ISO C11 safety kernel (pulselock_core.c).
 */

#include "../common/pulselock_core.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Portable devctl payload definitions shared by QNX clients and host CLI */
typedef struct {
    double   rate_mlh;
    uint32_t override_soft;
    int32_t  ders_status_out;
} pl_dcmd_rate_t;

typedef struct {
    uint32_t state;
    uint32_t alarm_prio;
    uint32_t active_faults;
    uint32_t latched_faults;
    double   target_rate_mlh;
    double   infused_ml;
    double   pressure_mmhg;
    double   clearance_mm;
    uint32_t valve_clamped;
    uint32_t servo_braked;
    uint32_t blackbox_count;
    uint32_t last_crc;
} pl_dcmd_status_t;

#ifdef __QNX__

#include <devctl.h>
#include <pthread.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/netmgr.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/resmgr.h>
#include <sys/sched_aps.h>
#include <sys/slog2.h>
#include <time.h>

#ifdef PULSELOCK_WITH_HAM
#include <ha/ham.h>
#endif

#define PL_DEV_PATH         "/dev/pulselock"
#define PL_PULSE_CODE_TICK  (_PULSE_CODE_MINAVAIL + 1)

#define DCMD_PL_GET_STATUS  __DIOF(_DCMD_MISC, 0x41, pl_dcmd_status_t)
#define DCMD_PL_SET_RATE    __DIOTF(_DCMD_MISC, 0x42, pl_dcmd_rate_t)
#define DCMD_PL_START       __DION(_DCMD_MISC, 0x43)
#define DCMD_PL_PAUSE       __DION(_DCMD_MISC, 0x44)
#define DCMD_PL_ACK_ALARM   __DION(_DCMD_MISC, 0x45)
#define DCMD_PL_ESTOP       __DION(_DCMD_MISC, 0x46)
#define DCMD_PL_STEP_FRAME  __DIOT(_DCMD_MISC, 0x47, pl_sensor_frame_t)

static pl_controller_t    g_ctrl;
static pl_sensor_frame_t  g_next_frame;
static pthread_mutex_t    g_lock = PTHREAD_MUTEX_INITIALIZER;
static slog2_buffer_t     g_slog_buf = NULL;
static iofunc_attr_t      g_attr;
static resmgr_connect_funcs_t g_connect_funcs;
static resmgr_io_funcs_t      g_io_funcs;

static void fill_status_locked(pl_dcmd_status_t *st) {
    memset(st, 0, sizeof(*st));
    st->state           = (uint32_t)g_ctrl.state;
    st->alarm_prio      = (uint32_t)g_ctrl.alarm_prio;
    st->active_faults   = g_ctrl.active_faults;
    st->latched_faults  = g_ctrl.latched_faults;
    st->target_rate_mlh = g_ctrl.target_rate_mlh;
    st->infused_ml      = g_ctrl.infused_ml;
    st->pressure_mmhg   = g_ctrl.prev_pressure_mmhg;
    st->clearance_mm    = g_ctrl.last_arm.clearance_mm;
    st->valve_clamped   = g_ctrl.valve_clamped ? 1u : 0u;
    st->servo_braked    = g_ctrl.servo_braked ? 1u : 0u;
    st->blackbox_count  = g_ctrl.ring_count;
    st->last_crc        = g_ctrl.last_crc;
}

static int io_read_status(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    char buf[512];
    pthread_mutex_lock(&g_lock);
    pl_dcmd_status_t st;
    fill_status_locked(&st);
    pthread_mutex_unlock(&g_lock);

    int total = snprintf(
        buf, sizeof(buf),
        "{\"state\":%u,\"alarm_prio\":%u,\"active_faults\":%u,\"latched_faults\":%u,"
        "\"target_rate_mlh\":%.2f,\"infused_ml\":%.4f,\"pressure_mmhg\":%.1f,"
        "\"clearance_mm\":%.1f,\"valve_clamped\":%u,\"servo_braked\":%u,"
        "\"blackbox_count\":%u,\"last_crc\":\"0x%08X\"}\n",
        st.state, st.alarm_prio, st.active_faults, st.latched_faults,
        st.target_rate_mlh, st.infused_ml, st.pressure_mmhg,
        st.clearance_mm, st.valve_clamped, st.servo_braked,
        st.blackbox_count, st.last_crc
    );
    if (total < 0) {
        return EIO;
    }
    if (ocb->offset >= (off_t)total) {
        _IO_SET_READ_NBYTES(ctp, 0);
        return EOK;
    }
    size_t remain = (size_t)total - (size_t)ocb->offset;
    size_t nbytes = (msg->i.nbytes < remain) ? (size_t)msg->i.nbytes : remain;
    MsgReply(ctp->rcvid, (ssize_t)nbytes, buf + ocb->offset, nbytes);
    ocb->offset += (off_t)nbytes;
    return _RESMGR_NOREPLY;
}

static int io_devctl_handler(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    void *data = _DEVCTL_DATA(msg->i);
    size_t nbytes = 0u;
    int rc = EOK;

    pthread_mutex_lock(&g_lock);
    switch ((unsigned)msg->i.dcmd) {
        case DCMD_PL_GET_STATUS:
            fill_status_locked((pl_dcmd_status_t *)data);
            nbytes = sizeof(pl_dcmd_status_t);
            break;
        case DCMD_PL_SET_RATE: {
            pl_dcmd_rate_t *req = (pl_dcmd_rate_t *)data;
            pl_ders_status_t dst = pl_set_rate(&g_ctrl, req->rate_mlh, req->override_soft != 0u);
            req->ders_status_out = (int32_t)dst;
            nbytes = sizeof(pl_dcmd_rate_t);
            if (g_slog_buf != NULL) {
                slog2f(g_slog_buf, 1001, SLOG2_INFO, "DCMD_PL_SET_RATE %.2f mL/h -> ders=%d",
                       req->rate_mlh, (int)dst);
            }
            break;
        }
        case DCMD_PL_START:
            rc = pl_start(&g_ctrl) ? EOK : EBUSY;
            break;
        case DCMD_PL_PAUSE:
            pl_pause(&g_ctrl);
            break;
        case DCMD_PL_ACK_ALARM:
            rc = pl_acknowledge_alarms(&g_ctrl) ? EOK : EAGAIN;
            break;
        case DCMD_PL_ESTOP:
            pl_trigger_estop(&g_ctrl);
            if (g_slog_buf != NULL) {
                slog2f(g_slog_buf, 1009, SLOG2_CRITICAL, "EMERGENCY STOP TRIGGERED — valve clamped, servo braked");
            }
            break;
        case DCMD_PL_STEP_FRAME:
            memcpy(&g_next_frame, data, sizeof(pl_sensor_frame_t));
            pl_step(&g_ctrl, &g_next_frame);
            break;
        default:
            rc = ENOSYS;
            break;
    }
    pthread_mutex_unlock(&g_lock);

    if (rc != EOK) {
        return rc;
    }
    memset(&msg->o, 0, sizeof(msg->o));
    msg->o.nbytes = (int32_t)nbytes;
    return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + nbytes);
}

static int pulse_tick_cb(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp;
    (void)code;
    (void)flags;
    (void)handle;

    pthread_mutex_lock(&g_lock);
    g_next_frame.rate_cmd_mlh = g_ctrl.target_rate_mlh;
    if (g_next_frame.rate_mon_mlh <= 0.0) {
        g_next_frame.rate_mon_mlh = g_ctrl.target_rate_mlh;
    }
    pl_step(&g_ctrl, &g_next_frame);
    g_next_frame.bubble_ul_tick = 0.0;
    pthread_mutex_unlock(&g_lock);
    return 0;
}

static void join_aps_partition_if_present(const char *part_name) {
    sched_aps_lookup_parms look;
    APS_INIT_DATA(&look);
    look.name = (char *)part_name;
    if (SchedCtl(SCHED_APS_LOOKUP, &look, sizeof(look)) == EOK) {
        sched_aps_join_parms join;
        APS_INIT_DATA(&join);
        join.id = look.id;
        join.pid = 0;
        join.tid = 0;
        (void)SchedCtl(SCHED_APS_JOIN_PARTITION, &join, sizeof(join));
    }
}

static void drop_privileges_after_attach(void) {
    /* Retain only non-root runtime timing & IPC after /dev/pulselock attach */
    (void)procmgr_ability(
        0,
        PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_PRIORITY,
        PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY  | PROCMGR_AID_PATHSPACE,
        PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY  | PROCMGR_AID_SPAWN,
        PROCMGR_AID_EOL
    );
}

int main(void) {
    slog2_buffer_set_config_t scfg;
    memset(&scfg, 0, sizeof(scfg));
    scfg.buffer_set_name = "pulselock_resmgr";
    scfg.num_buffers = 1;
    scfg.verbosity_level = SLOG2_INFO;
    scfg.buffer_config[0].buffer_name = "safety";
    scfg.buffer_config[0].num_pages = 4;
    (void)slog2_register(&scfg, &g_slog_buf, 0);

    pl_init(&g_ctrl, PL_DRUG_HEPARIN, 250.0);
    if (!pl_run_self_test(&g_ctrl)) {
        fprintf(stderr, "pulselock_resmgr: POST CRC-32 self-test failed!\n");
        return EXIT_FAILURE;
    }
    memset(&g_next_frame, 0, sizeof(g_next_frame));
    g_next_frame.pressure_mmhg = 120.0;
    g_next_frame.battery_pct   = 96.0;
    g_next_frame.theta1_deg    = 25.0;
    g_next_frame.theta2_deg    = -30.0;

    join_aps_partition_if_present("safety_crit");

    dispatch_t *dpp = dispatch_create_channel(-1, DISPATCH_FLAG_NOLOCK);
    if (dpp == NULL) {
        perror("dispatch_create_channel");
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect_funcs, _RESMGR_IO_NFUNCS, &g_io_funcs);
    g_io_funcs.read   = io_read_status;
    g_io_funcs.devctl = io_devctl_handler;
    iofunc_attr_init(&g_attr, S_IFCHR | 0660, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, PL_DEV_PATH, _FTYPE_ANY, 0,
                      &g_connect_funcs, &g_io_funcs, &g_attr) == -1) {
        perror("resmgr_attach");
        return EXIT_FAILURE;
    }

    int chid = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, pulse_tick_cb, NULL);
    int coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    if (chid >= 0 && coid >= 0) {
        struct sigevent ev;
        SIGEV_PULSE_INIT(&ev, coid, 63, chid, 0);
        timer_t tid;
        if (timer_create(CLOCK_MONOTONIC, &ev, &tid) == 0) {
            struct itimerspec its;
            its.it_value.tv_sec = 0;
            its.it_value.tv_nsec = (long)PL_TICK_MS * 1000000L;
            its.it_interval = its.it_value;
            (void)timer_settime(tid, 0, &its, NULL);
        }
    }

#ifdef PULSELOCK_WITH_HAM
    if (ham_connect(0) == 0) {
        (void)ham_attach_self("pulselock_resmgr", 1000000000ULL, 1000000000ULL, 3, 0);
    }
#endif

    drop_privileges_after_attach();

    if (g_slog_buf != NULL) {
        slog2f(g_slog_buf, 1000, SLOG2_INFO, "PulseLock QNX 8.0 resmgr active at %s (100 Hz)", PL_DEV_PATH);
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (ctp != NULL) {
        ctp = dispatch_block(ctp);
        if (ctp == NULL) {
            break;
        }
        dispatch_handler(ctp);
    }
    return EXIT_SUCCESS;
}

#else /* Portable ISO C11 host simulation runner (non-QNX) */

int main(void) {
    pl_controller_t ctrl;
    pl_init(&ctrl, PL_DRUG_HEPARIN, 250.0);
    if (!pl_run_self_test(&ctrl)) {
        fprintf(stderr, "POST failed\n");
        return EXIT_FAILURE;
    }
    pl_ders_status_t bad = pl_set_rate(&ctrl, 120.0, false);
    pl_ders_status_t ok  = pl_set_rate(&ctrl, 12.0, false);
    (void)pl_start(&ctrl);

    pl_sensor_frame_t frame;
    memset(&frame, 0, sizeof(frame));
    frame.rate_cmd_mlh  = 12.0;
    frame.rate_mon_mlh  = 12.0;
    frame.pressure_mmhg = 121.5;
    frame.battery_pct   = 95.0;
    frame.theta1_deg    = 25.0;
    frame.theta2_deg    = -30.0;
    pl_step(&ctrl, &frame);

    /* Inject 65 uL ultrasonic air-in-line bubble */
    frame.bubble_ul_tick = 65.0;
    pl_step(&ctrl, &frame);

    uint32_t bad_seq = 0u;
    bool bb_ok = pl_verify_blackbox(&ctrl, &bad_seq);

    printf("PulseLock RTOS Host Harness (non-QNX build)\n");
    printf("  Heparin 120 mL/h DERS : %d (expected %d HARD_HIGH)\n", (int)bad, (int)PL_DERS_HARD_HIGH);
    printf("  Heparin  12 mL/h DERS : %d (expected %d OK)\n", (int)ok, (int)PL_DERS_OK);
    printf("  State after 65uL air  : %d (valve_clamped=%d, alarm_prio=%d)\n",
           (int)ctrl.state, ctrl.valve_clamped ? 1 : 0, (int)ctrl.alarm_prio);
    printf("  Black-box CRC-32 chain: %s (%u records, last=0x%08X)\n",
           bb_ok ? "VALID" : "FAILED", ctrl.ring_count, ctrl.last_crc);
    return (bad == PL_DERS_HARD_HIGH && ok == PL_DERS_OK && ctrl.valve_clamped && bb_ok)
        ? EXIT_SUCCESS
        : EXIT_FAILURE;
}

#endif /* __QNX__ */
