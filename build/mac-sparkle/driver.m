#include <node_api.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/param.h>

// Both directories stay addressable throughout replacement. Called synchronously
// inside the desktop installation coordinator, after signature and occupancy checks.
static napi_value exchange(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t count = 2;
    char source[MAXPATHLEN], target[MAXPATHLEN];
    char *paths[] = {source, target};
    if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 2) {
        napi_throw_type_error(env, NULL, "Expected two bundle paths");
        return NULL;
    }
    for (size_t i = 0; i < count; ++i) {
        size_t bytes = 0;
        if (napi_get_value_string_utf8(env, args[i], NULL, 0, &bytes) != napi_ok ||
            bytes == 0 || bytes >= MAXPATHLEN ||
            napi_get_value_string_utf8(env, args[i], paths[i], MAXPATHLEN, NULL) != napi_ok ||
            strlen(paths[i]) != bytes || paths[i][0] != '/') {
            napi_throw_type_error(env, NULL, "Invalid bundle path");
            return NULL;
        }
    }
    if (renamex_np(source, target, RENAME_SWAP) != 0) {
        napi_throw_error(env, NULL, strerror(errno));
        return NULL;
    }
    napi_get_undefined(env, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor method = {"exchange", NULL, exchange, NULL, NULL, NULL, napi_default, NULL};
    napi_define_properties(env, exports, 1, &method);
    return exports;
}
NAPI_MODULE(mac_sparkle, init)
