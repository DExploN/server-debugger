/*
 * This addon runs once, before the worker accepts plugin bytes. The allowlist is
 * for an initialized Linux x86-64 Node/V8/libuv worker with one inherited pipe.
 */
#include <dirent.h>
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <node_api.h>
#include <stddef.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__)
#error This worker policy is defined only for Linux x86-64.
#endif

#define ALLOW(name) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##name, 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)

/* An already-open io_uring would have been created before the filter. */
static int no_async_ring(void) {
    DIR *descriptors = opendir("/proc/self/fd");
    if (!descriptors) return 0;
    int valid = 1;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(descriptors);
        if (!entry) {
            if (errno) valid = 0;
            break;
        }
        if (entry->d_name[0] == '.') continue;
        char target[256];
        ssize_t size = readlinkat(dirfd(descriptors), entry->d_name, target, sizeof(target) - 1);
        if (size < 0) {
            if (errno == ENOENT) continue;
            valid = 0;
            break;
        }
        target[size] = '\0';
        if (!strcmp(target, "anon_inode:[io_uring]")) {
            valid = 0;
            break;
        }
    }
    closedir(descriptors);
    return valid;
}

static int restrict_worker(void) {
    const struct rlimit address_space = {4294967296ULL, 4294967296ULL};
    const struct rlimit cpu = {4, 4};
    const struct rlimit no_core_dump = {0, 0};
    if (getuid() == 0 || geteuid() != getuid() || getegid() != getgid() || !no_async_ring() ||
        setrlimit(RLIMIT_CORE, &no_core_dump) ||
        setrlimit(RLIMIT_AS, &address_space) ||
        setrlimit(RLIMIT_CPU, &cpu) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) {
        return -1;
    }

    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        ALLOW(read), ALLOW(write), ALLOW(readv), ALLOW(writev),
        ALLOW(close), ALLOW(fstat), ALLOW(fcntl),
        ALLOW(epoll_ctl), ALLOW(epoll_wait), ALLOW(epoll_pwait), ALLOW(poll),
        ALLOW(mmap), ALLOW(mprotect), ALLOW(munmap), ALLOW(mremap),
        ALLOW(brk), ALLOW(madvise), ALLOW(pkey_mprotect), ALLOW(membarrier),
        ALLOW(futex), ALLOW(sched_yield), ALLOW(sched_getaffinity),
        ALLOW(getrusage), ALLOW(clock_gettime), ALLOW(gettimeofday), ALLOW(getrandom),
        ALLOW(getpid), ALLOW(gettid), ALLOW(rt_sigaction), ALLOW(rt_sigprocmask),
        ALLOW(rt_sigreturn), ALLOW(restart_syscall),
        ALLOW(exit), ALLOW(exit_group),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    };
    struct sock_fprog filter = {
        .len = sizeof(instructions) / sizeof(instructions[0]),
        .filter = instructions,
    };
    /* TSYNC applies the same policy to the existing V8/libuv threads. */
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &filter);
}

static napi_value lockdown(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value result;
    if (napi_get_boolean(env, restrict_worker() == 0, &result) != napi_ok) {
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value function;
    if (napi_create_function(env, "lockdown", NAPI_AUTO_LENGTH, lockdown, NULL, &function) != napi_ok ||
        napi_set_named_property(env, exports, "lockdown", function) != napi_ok) {
        return NULL;
    }
    return exports;
}
