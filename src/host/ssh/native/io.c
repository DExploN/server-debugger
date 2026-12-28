#define _GNU_SOURCE
#include <fcntl.h>
#include <node_api.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <errno.h>

static napi_value unavailable(napi_env env) {
    napi_throw_error(env, NULL, "Anonymous SSH resources are unavailable");
    return NULL;
}

static napi_value snapshot(napi_env env, napi_callback_info info) {
    size_t argc = 1, size;
    napi_value argument, result;
    void *bytes;
    if (napi_get_cb_info(env, info, &argc, &argument, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_buffer_info(env, argument, &bytes, &size) != napi_ok)
        return unavailable(env);
    int fd = memfd_create("server-debugger-ssh", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd == -1) return unavailable(env);
    size_t offset = 0;
    while (offset < size) {
        ssize_t written = write(fd, (char *)bytes + offset, size - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) break;
        offset += (size_t)written;
    }
    if (offset == size && fchmod(fd, 0400) == 0 &&
        fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) == 0 &&
        napi_create_int32(env, fd, &result) == napi_ok)
        return result;
    close(fd);
    return unavailable(env);
}

static napi_value channel(napi_env env, napi_callback_info info) {
    (void)info;
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) == -1) return unavailable(env);
    napi_value result, reader, writer;
    if (fcntl(fds[0], F_SETFL, O_NONBLOCK) == 0 &&
        napi_create_array_with_length(env, 2, &result) == napi_ok &&
        napi_create_int32(env, fds[0], &reader) == napi_ok &&
        napi_create_int32(env, fds[1], &writer) == napi_ok &&
        napi_set_element(env, result, 0, reader) == napi_ok &&
        napi_set_element(env, result, 1, writer) == napi_ok)
        return result;
    close(fds[0]);
    close(fds[1]);
    return unavailable(env);
}

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        { .utf8name = "snapshot", .method = snapshot },
        { .utf8name = "channel", .method = channel },
    };
    if (napi_define_properties(env, exports, 2, methods) != napi_ok) return NULL;
    return exports;
}
