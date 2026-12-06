# PulseLock RTOS — Dual QNX SDP 8.0 (qcc) & Portable ISO C11 Host Makefile
#
# Usage (Host Linux/macOS CI verification):
#   make -C qnx host-test
#
# Usage (QNX SDP 8.0 cross-compilation after sourcing qnxsdp-env.sh):
#   make -C qnx qnx-build ARCH=x86_64
#   make -C qnx qnx-build ARCH=aarch64le

ARCH      ?= x86_64
BUILD_DIR ?= build

CC        ?= gcc
QCC       ?= qcc
QNX_VAR   := gcc_nto$(ARCH)

CORE_SRC   := common/pulselock_core.c
RESMGR_SRC := resmgr/pulselock_resmgr.c
TEST_SRC   := tests/test_pulselock_c.c

HOST_CFLAGS := -std=c11 -Wall -Wextra -Werror -pedantic -O1 -Icommon
ASAN_FLAGS  ?= -fsanitize=address,undefined -fno-omit-frame-pointer
QNX_CFLAGS  := -V$(QNX_VAR) -std=c11 -Wall -Wextra -Werror -O2 -Icommon
QNX_LIBS    := -lm -lslog2

.PHONY: all host-test host-harness qnx-build qnx-ifs clean

all: host-test

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

host-test: $(BUILD_DIR)
	$(CC) $(HOST_CFLAGS) $(ASAN_FLAGS) $(CORE_SRC) $(TEST_SRC) -lm -o $(BUILD_DIR)/test_pulselock_c
	./$(BUILD_DIR)/test_pulselock_c

host-harness: $(BUILD_DIR)
	$(CC) $(HOST_CFLAGS) $(CORE_SRC) $(RESMGR_SRC) -lm -o $(BUILD_DIR)/pulselock_host_harness
	./$(BUILD_DIR)/pulselock_host_harness

qnx-build: $(BUILD_DIR)
	@test -n "$(QNX_TARGET)" || (echo "ERROR: source qnxsdp-env.sh before running qnx-build" && exit 1)
	$(QCC) $(QNX_CFLAGS) $(CORE_SRC) $(RESMGR_SRC) $(QNX_LIBS) -o $(BUILD_DIR)/pulselock_resmgr
	$(QCC) $(QNX_CFLAGS) $(CORE_SRC) $(TEST_SRC) -lm -o $(BUILD_DIR)/test_pulselock_qnx
	@echo "Built QNX 8.0 ($(ARCH)) binaries in qnx/$(BUILD_DIR)/"

qnx-ifs: qnx-build
	mkifs -v ifs/pulselock_qnx8.build $(BUILD_DIR)/pulselock_$(ARCH).ifs

clean:
	rm -rf $(BUILD_DIR)
