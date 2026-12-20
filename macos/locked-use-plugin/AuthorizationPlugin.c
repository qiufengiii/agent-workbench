/*
 * AgentWorkbenchLockedUse AuthorizationPlugin (pure C, zero Swift/ObjC runtime).
 *
 * Implements a fail-closed, anti-brick macOS screensaver unlock mechanism:
 * - Zero untrusted environment variables are ever read.
 * - Strict lstat()/fstat() validation of policy.plist and its parent directory
 *   (regular file, non-symlink, owned by root in production, no group/other write).
 * - Strict AF_UNIX peer verification: socket directory/type/owner checks,
 *   getpeereid() UID match, and LOCAL_PEERTOKEN +
 *   SecCodeCopyGuestWithAttributes(kSecGuestAttributeAudit) +
 *   SecCodeCheckValidityWithErrors(..., kSecCSStrictValidate, req, ...).
 * - Non-blocking O_NONBLOCK + poll() I/O bounded to 250ms monotonic budget.
 * - Independent 280ms watchdog thread using pthread_cond_timedwait_relative_np
 *   (immune to wall-clock jumps) + atomic single-shot SetResult guarantee.
 * - Any error, timeout, missing ticket, signature mismatch, or deactivation
 *   immediately falls back to kAuthorizationResultDeny (native lock screen UI).
 */

#define _DARWIN_C_SOURCE

#include <CoreFoundation/CoreFoundation.h>
#include <Security/AuthorizationPlugin.h>
#include <Security/CSCommon.h>
#include <Security/SecCode.h>
#include <Security/SecRandom.h>
#include <Security/SecRequirement.h>
#include <Security/SecStaticCode.h>

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <mach/mach.h>
#include <os/log.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#ifndef SOL_LOCAL
#define SOL_LOCAL 0
#endif
#ifndef LOCAL_PEERTOKEN
#define LOCAL_PEERTOKEN 0x006
#endif

#define AW_PLUGIN_DEFAULT_POLICY_PATH \
  "/Library/Application Support/AgentWorkbench/locked-use/policy.plist"
#define AW_CONSOLE_DEVICE_PATH "/dev/console"
#define AW_PROTOCOL_VERSION 1
#define AW_MAX_POLICY_BYTES 65536
#define AW_MAX_JSON_BYTES 1024
#define AW_MAX_JSON_KEYS 32
#define AW_MAX_JSON_KEY_LEN 64
#define AW_MAX_REQUIREMENT_BYTES 2048
#define AW_MAX_TOKEN_BYTES 128
#define AW_MAX_USERNAME_BYTES 256
#define AW_NONCE_RAW_BYTES 16
#define AW_NONCE_HEX_LEN 32
#define AW_TOTAL_BUDGET_MS 250
#define AW_WATCHDOG_TIMEOUT_MS 280
#define AW_PROTOCOL_ACTION "consume_unlock_ticket"
#define AW_PROTOCOL_MECHANISM "unlock"

#define AW_EXPORT __attribute__((visibility("default")))

/* ==================== Logging ==================== */

static os_log_t g_aw_logger = NULL;
static pthread_once_t g_aw_log_once = PTHREAD_ONCE_INIT;

static void aw_log_init(void) {
  g_aw_logger = os_log_create("local.agent.workbench.locked-use", "authplugin");
}

static os_log_t aw_log(void) {
  pthread_once(&g_aw_log_once, aw_log_init);
  return g_aw_logger;
}

/* ==================== Config & Hardened Test Hook ==================== */

typedef struct {
  bool test_override_active;
  uid_t policy_owner_uid;
  char policy_path[PATH_MAX];
} AwRuntimeConfig;

static pthread_mutex_t g_config_mu = PTHREAD_MUTEX_INITIALIZER;
static AwRuntimeConfig g_config = {
  .test_override_active = false,
  .policy_owner_uid = 0,
  .policy_path = AW_PLUGIN_DEFAULT_POLICY_PATH,
};

static void aw_get_config(AwRuntimeConfig *out) {
  pthread_mutex_lock(&g_config_mu);
  *out = g_config;
  pthread_mutex_unlock(&g_config_mu);
}

#ifndef LOCKED_USE_DISABLE_TEST_HOOK
static bool aw_is_system_auth_host(void) {
  const char *prog = getprogname();
  if (prog != NULL) {
    if (strcmp(prog, "SecurityAgent") == 0 ||
        strcmp(prog, "authorizationhost") == 0 ||
        strcmp(prog, "authd") == 0) {
      return true;
    }
  }
  CFBundleRef main_bundle = CFBundleGetMainBundle();
  if (main_bundle != NULL) {
    CFStringRef bid = CFBundleGetIdentifier(main_bundle);
    if (bid != NULL) {
      char buf[256];
      if (CFStringGetCString(bid, buf, sizeof(buf), kCFStringEncodingUTF8)) {
        if (strcmp(buf, "com.apple.SecurityAgent") == 0 ||
            strcmp(buf, "com.apple.authorizationhost") == 0 ||
            strcmp(buf, "com.apple.authd") == 0) {
          return true;
        }
      }
    }
  }
  return false;
}

/*
 * Dedicated offline test interface (zero environment variables are ever read).
 * Hard-refuses execution under root (uid/euid == 0) or inside SecurityAgent,
 * authorizationhost, or authd. Passing policy_path == NULL resets to defaults.
 * Build with -DLOCKED_USE_DISABLE_TEST_HOOK=1 to omit this symbol completely.
 */
AW_EXPORT int AgentWorkbenchLockedUse_ConfigureForTest(
    const char *policy_path, uid_t expected_policy_owner_uid) {
  if (getuid() == 0 || geteuid() == 0 || aw_is_system_auth_host()) {
    return EPERM;
  }
  pthread_mutex_lock(&g_config_mu);
  if (policy_path == NULL) {
    g_config.test_override_active = false;
    g_config.policy_owner_uid = 0;
    strlcpy(g_config.policy_path, AW_PLUGIN_DEFAULT_POLICY_PATH,
            sizeof(g_config.policy_path));
    pthread_mutex_unlock(&g_config_mu);
    return 0;
  }
  size_t len = strlen(policy_path);
  if (len == 0 || len >= sizeof(g_config.policy_path) || policy_path[0] != '/') {
    pthread_mutex_unlock(&g_config_mu);
    return EINVAL;
  }
  g_config.test_override_active = true;
  g_config.policy_owner_uid = expected_policy_owner_uid;
  strlcpy(g_config.policy_path, policy_path, sizeof(g_config.policy_path));
  pthread_mutex_unlock(&g_config_mu);
  return 0;
}
#endif /* LOCKED_USE_DISABLE_TEST_HOOK */

/* ==================== Time & Utility Helpers ==================== */

static int64_t aw_monotonic_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
    return 0;
  }
  return ((int64_t)ts.tv_sec * 1000LL) + ((int64_t)ts.tv_nsec / 1000000LL);
}

static int64_t aw_wall_ms(void) {
  struct timeval tv;
  if (gettimeofday(&tv, NULL) != 0) {
    return 0;
  }
  return ((int64_t)tv.tv_sec * 1000LL) + ((int64_t)tv.tv_usec / 1000LL);
}

static int aw_remaining_ms(int64_t deadline_ms) {
  int64_t now = aw_monotonic_ms();
  int64_t rem = deadline_ms - now;
  if (rem <= 0) {
    return 0;
  }
  if (rem > INT_MAX) {
    return INT_MAX;
  }
  return (int)rem;
}

static bool aw_path_has_dotdot(const char *path) {
  if (path == NULL) {
    return true;
  }
  const char *p = path;
  while (*p != '\0') {
    while (*p == '/') {
      p++;
    }
    const char *start = p;
    while (*p != '\0' && *p != '/') {
      p++;
    }
    size_t seg_len = (size_t)(p - start);
    if (seg_len == 2 && start[0] == '.' && start[1] == '.') {
      return true;
    }
  }
  return false;
}

static bool aw_extract_parent_dir(const char *path, char *out, size_t out_sz) {
  if (path == NULL || out == NULL || out_sz < 2 || path[0] != '/') {
    return false;
  }
  size_t len = strlen(path);
  if (len >= out_sz) {
    return false;
  }
  memcpy(out, path, len + 1);
  while (len > 1 && out[len - 1] == '/') {
    out[--len] = '\0';
  }
  char *slash = strrchr(out, '/');
  if (slash == NULL) {
    return false;
  }
  if (slash == out) {
    out[1] = '\0';
  } else {
    *slash = '\0';
  }
  return true;
}

static bool aw_set_fd_flag(int fd, int get_cmd, int set_cmd, int flag) {
  int cur = fcntl(fd, get_cmd, 0);
  if (cur < 0) {
    return false;
  }
  return fcntl(fd, set_cmd, cur | flag) == 0;
}

static bool aw_generate_nonce_hex(char out_hex[AW_NONCE_HEX_LEN + 1]) {
  static const char hex_digits[] = "0123456789abcdef";
  uint8_t raw[AW_NONCE_RAW_BYTES];
  if (SecRandomCopyBytes(kSecRandomDefault, sizeof(raw), raw) != errSecSuccess) {
    return false;
  }
  for (size_t i = 0; i < sizeof(raw); i++) {
    out_hex[i * 2] = hex_digits[(raw[i] >> 4) & 0x0f];
    out_hex[i * 2 + 1] = hex_digits[raw[i] & 0x0f];
  }
  out_hex[AW_NONCE_HEX_LEN] = '\0';
  memset(raw, 0, sizeof(raw));
  return true;
}

/* ==================== Policy Loading & Validation ==================== */

typedef struct {
  char socket_path[sizeof(((struct sockaddr_un *)0)->sun_path)];
  uid_t expected_uid;
  SecRequirementRef client_req;
} AwPolicy;

static void aw_policy_clear(AwPolicy *policy) {
  if (policy == NULL) {
    return;
  }
  if (policy->client_req != NULL) {
    CFRelease(policy->client_req);
    policy->client_req = NULL;
  }
  memset(policy->socket_path, 0, sizeof(policy->socket_path));
  policy->expected_uid = 0;
}

static bool aw_cfstring_copy_utf8_strict(CFStringRef str, char *out,
                                         size_t out_sz) {
  if (str == NULL || CFGetTypeID(str) != CFStringGetTypeID() || out_sz == 0) {
    return false;
  }
  CFIndex char_len = CFStringGetLength(str);
  if (char_len <= 0) {
    return false;
  }
  CFIndex used_len = 0;
  CFIndex converted = CFStringGetBytes(
      str, CFRangeMake(0, char_len), kCFStringEncodingUTF8, 0, false,
      (UInt8 *)out, (CFIndex)(out_sz - 1), &used_len);
  if (converted != char_len || used_len <= 0 || (size_t)used_len >= out_sz) {
    return false;
  }
  out[used_len] = '\0';
  if (strlen(out) != (size_t)used_len) {
    return false; /* Reject embedded NUL bytes. */
  }
  return true;
}

static const char *aw_load_policy(const AwRuntimeConfig *cfg, AwPolicy *out) {
  memset(out, 0, sizeof(*out));
  if (cfg->policy_path[0] != '/' || aw_path_has_dotdot(cfg->policy_path)) {
    return "policy_path_invalid";
  }

  char parent_dir[PATH_MAX];
  if (!aw_extract_parent_dir(cfg->policy_path, parent_dir, sizeof(parent_dir))) {
    return "policy_parent_invalid";
  }

  struct stat pst;
  if (lstat(parent_dir, &pst) != 0) {
    return "policy_parent_missing";
  }
  if (!S_ISDIR(pst.st_mode)) {
    return "policy_parent_not_dir";
  }
  if (pst.st_uid != cfg->policy_owner_uid) {
    return "policy_parent_bad_owner";
  }
  if ((pst.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
    return "policy_parent_writable";
  }

  struct stat st;
  if (lstat(cfg->policy_path, &st) != 0) {
    return "policy_missing";
  }
  if (!S_ISREG(st.st_mode)) {
    return "policy_not_regular";
  }
  if (st.st_uid != cfg->policy_owner_uid) {
    return "policy_bad_owner";
  }
  if ((st.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
    return "policy_writable";
  }
  if (st.st_size <= 0 || st.st_size > AW_MAX_POLICY_BYTES) {
    return "policy_size_invalid";
  }

  /* In production, also verify the parent AgentWorkbench directory itself is
   * root-owned, non-symlink, and not group/other writable. */
  if (!cfg->test_override_active) {
    char grandparent_dir[PATH_MAX];
    if (aw_extract_parent_dir(parent_dir, grandparent_dir,
                              sizeof(grandparent_dir))) {
      struct stat gpst;
      if (lstat(grandparent_dir, &gpst) != 0 || !S_ISDIR(gpst.st_mode) ||
          gpst.st_uid != 0 || (gpst.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
        return "policy_grandparent_invalid";
      }
    }
  }

  int fd = open(cfg->policy_path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) {
    return "policy_open_failed";
  }

  struct stat fst;
  if (fstat(fd, &fst) != 0 || fst.st_dev != st.st_dev ||
      fst.st_ino != st.st_ino || !S_ISREG(fst.st_mode) ||
      fst.st_uid != cfg->policy_owner_uid ||
      (fst.st_mode & (S_IWGRP | S_IWOTH)) != 0 ||
      fst.st_size <= 0 || fst.st_size > AW_MAX_POLICY_BYTES) {
    close(fd);
    return "policy_fstat_mismatch";
  }

  uint8_t *buf = (uint8_t *)malloc((size_t)AW_MAX_POLICY_BYTES + 1);
  if (buf == NULL) {
    close(fd);
    return "policy_oom";
  }
  size_t total = 0;
  for (;;) {
    ssize_t n = read(fd, buf + total, (size_t)AW_MAX_POLICY_BYTES + 1 - total);
    if (n < 0) {
      if (errno == EINTR) {
        continue;
      }
      free(buf);
      close(fd);
      return "policy_read_failed";
    }
    if (n == 0) {
      break;
    }
    total += (size_t)n;
    if (total > (size_t)AW_MAX_POLICY_BYTES) {
      free(buf);
      close(fd);
      return "policy_too_large";
    }
  }
  close(fd);

  CFDataRef data = CFDataCreate(kCFAllocatorDefault, buf, (CFIndex)total);
  free(buf);
  if (data == NULL) {
    return "policy_cfdata_failed";
  }

  CFPropertyListRef plist = CFPropertyListCreateWithData(
      kCFAllocatorDefault, data, kCFPropertyListImmutable, NULL, NULL);
  CFRelease(data);
  if (plist == NULL || CFGetTypeID(plist) != CFDictionaryGetTypeID()) {
    if (plist != NULL) {
      CFRelease(plist);
    }
    return "policy_invalid_plist";
  }

  CFDictionaryRef dict = (CFDictionaryRef)plist;

  /* socketPath */
  CFTypeRef sock_val = CFDictionaryGetValue(dict, CFSTR("socketPath"));
  if (!aw_cfstring_copy_utf8_strict((CFStringRef)sock_val, out->socket_path,
                                    sizeof(out->socket_path)) ||
      out->socket_path[0] != '/' || aw_path_has_dotdot(out->socket_path)) {
    CFRelease(plist);
    aw_policy_clear(out);
    return "policy_socket_invalid";
  }

  /* expectedUid (reject CFBoolean and out-of-range values) */
  CFTypeRef uid_val = CFDictionaryGetValue(dict, CFSTR("expectedUid"));
  int64_t uid_i64 = -1;
  if (uid_val == NULL || CFGetTypeID(uid_val) != CFNumberGetTypeID() ||
      CFGetTypeID(uid_val) == CFBooleanGetTypeID() ||
      !CFNumberGetValue((CFNumberRef)uid_val, kCFNumberSInt64Type, &uid_i64) ||
      uid_i64 <= 0 || uid_i64 > (int64_t)UINT32_MAX) {
    CFRelease(plist);
    aw_policy_clear(out);
    return "policy_uid_invalid";
  }
  out->expected_uid = (uid_t)uid_i64;

  /* clientRequirement */
  CFTypeRef req_val = CFDictionaryGetValue(dict, CFSTR("clientRequirement"));
  char req_buf[AW_MAX_REQUIREMENT_BYTES];
  if (!aw_cfstring_copy_utf8_strict((CFStringRef)req_val, req_buf,
                                    sizeof(req_buf))) {
    CFRelease(plist);
    aw_policy_clear(out);
    return "policy_req_invalid";
  }

  /* Reject blank/whitespace-only requirements. */
  bool has_non_ws = false;
  for (size_t i = 0; req_buf[i] != '\0'; i++) {
    char c = req_buf[i];
    if (c != ' ' && c != '\t' && c != '\r' && c != '\n') {
      has_non_ws = true;
      break;
    }
  }
  if (!has_non_ws) {
    CFRelease(plist);
    aw_policy_clear(out);
    return "policy_req_empty";
  }

  CFStringRef req_cf = CFStringCreateWithCString(kCFAllocatorDefault, req_buf,
                                                 kCFStringEncodingUTF8);
  CFRelease(plist);
  if (req_cf == NULL) {
    aw_policy_clear(out);
    return "policy_req_cf_failed";
  }

  OSStatus req_status = SecRequirementCreateWithString(
      req_cf, kSecCSDefaultFlags, &out->client_req);
  CFRelease(req_cf);
  if (req_status != errSecSuccess || out->client_req == NULL) {
    aw_policy_clear(out);
    return "policy_req_compile_failed";
  }

  return NULL;
}

/* ==================== Session UID Verification ==================== */

static bool aw_parse_uid_context_value(const AuthorizationValue *val,
                                       uid_t *out_uid) {
  if (val == NULL || val->data == NULL || val->length == 0 || val->length > 32) {
    return false;
  }
  const uint8_t *bytes = (const uint8_t *)val->data;
  size_t len = val->length;
  /* Strip optional single trailing NUL. */
  size_t text_len = len;
  if (bytes[text_len - 1] == '\0') {
    text_len--;
  }
  bool all_digits = text_len > 0 && text_len <= 10;
  for (size_t i = 0; i < text_len && all_digits; i++) {
    if (bytes[i] < '0' || bytes[i] > '9') {
      all_digits = false;
    }
  }
  if (all_digits) {
    uint64_t acc = 0;
    for (size_t i = 0; i < text_len; i++) {
      acc = acc * 10ULL + (uint64_t)(bytes[i] - '0');
      if (acc > (uint64_t)UINT32_MAX) {
        return false;
      }
    }
    *out_uid = (uid_t)acc;
    return true;
  }
  if (len == sizeof(uid_t)) {
    uid_t raw_uid = 0;
    memcpy(&raw_uid, bytes, sizeof(uid_t));
    *out_uid = raw_uid;
    return true;
  }
  return false;
}

static bool aw_resolve_username(const char *username, uid_t *out_uid) {
  long buf_sz = sysconf(_SC_GETPW_R_SIZE_MAX);
  if (buf_sz <= 0 || buf_sz > 65536) {
    buf_sz = 16384;
  }
  char *buf = (char *)malloc((size_t)buf_sz);
  if (buf == NULL) {
    return false;
  }
  struct passwd pwd;
  struct passwd *res = NULL;
  int rc = getpwnam_r(username, &pwd, buf, (size_t)buf_sz, &res);
  bool ok = (rc == 0 && res != NULL);
  if (ok) {
    *out_uid = res->pw_uid;
  }
  free(buf);
  return ok;
}

static const char *aw_verify_session_uid(
    AuthorizationEngineRef engine, const AuthorizationCallbacks *callbacks,
    const AwRuntimeConfig *cfg, uid_t expected_uid) {
  if (callbacks->GetContextValue != NULL) {
    AuthorizationContextFlags flags = 0;
    const AuthorizationValue *val = NULL;
    if (callbacks->GetContextValue(engine, "uid", &flags, &val) ==
            errAuthorizationSuccess &&
        val != NULL && val->data != NULL && val->length > 0) {
      uid_t ctx_uid = 0;
      if (!aw_parse_uid_context_value(val, &ctx_uid)) {
        return "context_uid_invalid";
      }
      if (ctx_uid != expected_uid) {
        return "context_uid_mismatch";
      }
    } else if (callbacks->GetContextValue(engine, "username", &flags, &val) ==
                   errAuthorizationSuccess &&
               val != NULL && val->data != NULL && val->length > 0) {
      if (val->length > AW_MAX_USERNAME_BYTES) {
        return "context_username_invalid";
      }
      char uname[AW_MAX_USERNAME_BYTES + 1];
      memcpy(uname, val->data, val->length);
      uname[val->length] = '\0';
      size_t ulen = strlen(uname);
      if (ulen == 0 || (ulen != val->length && ulen + 1 != val->length)) {
        return "context_username_invalid";
      }
      uid_t resolved = 0;
      if (!aw_resolve_username(uname, &resolved)) {
        return "context_username_unknown";
      }
      if (resolved != expected_uid) {
        return "context_username_mismatch";
      }
    }
  }

  /* In production mode, also guard against fast-user-switching mismatch. */
  if (!cfg->test_override_active) {
    struct stat cst;
    if (stat(AW_CONSOLE_DEVICE_PATH, &cst) == 0 && cst.st_uid != 0 &&
        cst.st_uid != expected_uid) {
      return "console_uid_mismatch";
    }
  }

  return NULL;
}

/* ==================== Strict Flat JSON Response Parser ==================== */

typedef struct {
  bool has_v;
  int64_t v;
  bool has_allow;
  bool allow;
  bool has_ticket_id;
  char ticket_id[AW_MAX_TOKEN_BYTES + 1];
  bool has_nonce;
  char nonce[AW_MAX_TOKEN_BYTES + 1];
  bool has_expires_at_ms;
  int64_t expires_at_ms;
  bool has_reason;
  char reason[AW_MAX_TOKEN_BYTES + 1];
} AwResponse;

typedef struct {
  const char *p;
  const char *end;
} AwJsonCursor;

static void aw_json_skip_ws(AwJsonCursor *c) {
  while (c->p < c->end) {
    char ch = *c->p;
    if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
      c->p++;
    } else {
      break;
    }
  }
}

static int aw_hex_val(char ch) {
  if (ch >= '0' && ch <= '9') return ch - '0';
  if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
  if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
  return -1;
}

static bool aw_json_parse_hex4(AwJsonCursor *c, uint32_t *out) {
  if ((size_t)(c->end - c->p) < 4) {
    return false;
  }
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) {
    int h = aw_hex_val(c->p[i]);
    if (h < 0) {
      return false;
    }
    v = (v << 4) | (uint32_t)h;
  }
  c->p += 4;
  *out = v;
  return true;
}

static bool aw_utf8_append(uint32_t cp, char *out, size_t out_sz, size_t *pos) {
  if (cp == 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return false;
  }
  if (cp <= 0x7f) {
    if (*pos + 1 >= out_sz) return false;
    out[(*pos)++] = (char)cp;
  } else if (cp <= 0x7ff) {
    if (*pos + 2 >= out_sz) return false;
    out[(*pos)++] = (char)(0xc0 | (cp >> 6));
    out[(*pos)++] = (char)(0x80 | (cp & 0x3f));
  } else if (cp <= 0xffff) {
    if (*pos + 3 >= out_sz) return false;
    out[(*pos)++] = (char)(0xe0 | (cp >> 12));
    out[(*pos)++] = (char)(0x80 | ((cp >> 6) & 0x3f));
    out[(*pos)++] = (char)(0x80 | (cp & 0x3f));
  } else {
    if (*pos + 4 >= out_sz) return false;
    out[(*pos)++] = (char)(0xf0 | (cp >> 18));
    out[(*pos)++] = (char)(0x80 | ((cp >> 12) & 0x3f));
    out[(*pos)++] = (char)(0x80 | ((cp >> 6) & 0x3f));
    out[(*pos)++] = (char)(0x80 | (cp & 0x3f));
  }
  return true;
}

static bool aw_json_parse_string(AwJsonCursor *c, char *out, size_t out_sz) {
  if (c->p >= c->end || *c->p != '"') {
    return false;
  }
  c->p++;
  size_t pos = 0;
  while (c->p < c->end) {
    unsigned char ch = (unsigned char)*c->p++;
    if (ch == '"') {
      if (out != NULL) {
        if (pos >= out_sz) return false;
        out[pos] = '\0';
      }
      return true;
    }
    if (ch < 0x20) {
      return false;
    }
    if (ch == '\\') {
      if (c->p >= c->end) return false;
      char esc = *c->p++;
      char decoded = 0;
      switch (esc) {
        case '"':  decoded = '"'; break;
        case '\\': decoded = '\\'; break;
        case '/':  decoded = '/'; break;
        case 'b':  decoded = '\b'; break;
        case 'f':  decoded = '\f'; break;
        case 'n':  decoded = '\n'; break;
        case 'r':  decoded = '\r'; break;
        case 't':  decoded = '\t'; break;
        case 'u': {
          uint32_t cp = 0;
          if (!aw_json_parse_hex4(c, &cp)) return false;
          if (cp >= 0xd800 && cp <= 0xdbff) {
            if ((size_t)(c->end - c->p) < 2 || c->p[0] != '\\' || c->p[1] != 'u') {
              return false;
            }
            c->p += 2;
            uint32_t low = 0;
            if (!aw_json_parse_hex4(c, &low) || low < 0xdc00 || low > 0xdfff) {
              return false;
            }
            cp = 0x10000 + (((cp - 0xd800) << 10) | (low - 0xdc00));
          } else if (cp >= 0xdc00 && cp <= 0xdfff) {
            return false;
          }
          if (out != NULL) {
            if (!aw_utf8_append(cp, out, out_sz, &pos)) return false;
          } else if (cp == 0) {
            return false;
          }
          continue;
        }
        default:
          return false;
      }
      if (out != NULL) {
        if (pos + 1 >= out_sz) return false;
        out[pos++] = decoded;
      }
    } else {
      if (out != NULL) {
        if (pos + 1 >= out_sz) return false;
        out[pos++] = (char)ch;
      }
    }
  }
  return false;
}

static bool aw_json_parse_int64(AwJsonCursor *c, int64_t *out) {
  if (c->p >= c->end) return false;
  bool neg = false;
  if (*c->p == '-') {
    neg = true;
    c->p++;
    if (c->p >= c->end) return false;
  }
  if (*c->p < '0' || *c->p > '9') return false;
  if (*c->p == '0' && c->p + 1 < c->end && c->p[1] >= '0' && c->p[1] <= '9') {
    return false; /* Disallow leading zeros. */
  }
  uint64_t limit = neg ? ((uint64_t)INT64_MAX + 1ULL) : (uint64_t)INT64_MAX;
  uint64_t acc = 0;
  while (c->p < c->end && *c->p >= '0' && *c->p <= '9') {
    uint64_t digit = (uint64_t)(*c->p - '0');
    if (acc > (limit - digit) / 10ULL) {
      return false;
    }
    acc = acc * 10ULL + digit;
    c->p++;
  }
  /* Reject fractional or exponent suffixes for integer fields. */
  if (c->p < c->end && (*c->p == '.' || *c->p == 'e' || *c->p == 'E')) {
    return false;
  }
  if (neg) {
    *out = (acc == (uint64_t)INT64_MAX + 1ULL) ? INT64_MIN : -(int64_t)acc;
  } else {
    *out = (int64_t)acc;
  }
  return true;
}

static bool aw_json_skip_scalar(AwJsonCursor *c) {
  if (c->p >= c->end) return false;
  char ch = *c->p;
  if (ch == '"') {
    return aw_json_parse_string(c, NULL, 0);
  }
  if ((size_t)(c->end - c->p) >= 4 && memcmp(c->p, "true", 4) == 0) {
    c->p += 4;
    return true;
  }
  if ((size_t)(c->end - c->p) >= 5 && memcmp(c->p, "false", 5) == 0) {
    c->p += 5;
    return true;
  }
  if ((size_t)(c->end - c->p) >= 4 && memcmp(c->p, "null", 4) == 0) {
    c->p += 4;
    return true;
  }
  if (ch == '-' || (ch >= '0' && ch <= '9')) {
    if (*c->p == '-') {
      c->p++;
      if (c->p >= c->end || *c->p < '0' || *c->p > '9') return false;
    }
    if (*c->p == '0') {
      c->p++;
      if (c->p < c->end && *c->p >= '0' && *c->p <= '9') return false;
    } else {
      while (c->p < c->end && *c->p >= '0' && *c->p <= '9') c->p++;
    }
    if (c->p < c->end && *c->p == '.') {
      c->p++;
      if (c->p >= c->end || *c->p < '0' || *c->p > '9') return false;
      while (c->p < c->end && *c->p >= '0' && *c->p <= '9') c->p++;
    }
    if (c->p < c->end && (*c->p == 'e' || *c->p == 'E')) {
      c->p++;
      if (c->p < c->end && (*c->p == '+' || *c->p == '-')) c->p++;
      if (c->p >= c->end || *c->p < '0' || *c->p > '9') return false;
      while (c->p < c->end && *c->p >= '0' && *c->p <= '9') c->p++;
    }
    return true;
  }
  /* Reject nested objects/arrays. */
  return false;
}

static bool aw_json_parse_bool(AwJsonCursor *c, bool *out) {
  if ((size_t)(c->end - c->p) >= 4 && memcmp(c->p, "true", 4) == 0) {
    c->p += 4;
    *out = true;
    return true;
  }
  if ((size_t)(c->end - c->p) >= 5 && memcmp(c->p, "false", 5) == 0) {
    c->p += 5;
    *out = false;
    return true;
  }
  return false;
}

static bool aw_parse_response_json(const char *line, size_t line_len,
                                   AwResponse *out) {
  memset(out, 0, sizeof(*out));
  if (line == NULL || line_len == 0 || line_len > AW_MAX_JSON_BYTES) {
    return false;
  }
  AwJsonCursor cur = { .p = line, .end = line + line_len };
  char seen_keys[AW_MAX_JSON_KEYS][AW_MAX_JSON_KEY_LEN];
  size_t seen_count = 0;

  aw_json_skip_ws(&cur);
  if (cur.p >= cur.end || *cur.p != '{') {
    return false;
  }
  cur.p++;
  aw_json_skip_ws(&cur);
  if (cur.p < cur.end && *cur.p == '}') {
    cur.p++;
    aw_json_skip_ws(&cur);
    return cur.p == cur.end;
  }

  for (;;) {
    char key[AW_MAX_JSON_KEY_LEN];
    if (!aw_json_parse_string(&cur, key, sizeof(key))) {
      return false;
    }
    for (size_t i = 0; i < seen_count; i++) {
      if (strcmp(seen_keys[i], key) == 0) {
        return false; /* Reject duplicate keys. */
      }
    }
    if (seen_count >= AW_MAX_JSON_KEYS) {
      return false;
    }
    strlcpy(seen_keys[seen_count++], key, sizeof(seen_keys[0]));

    aw_json_skip_ws(&cur);
    if (cur.p >= cur.end || *cur.p != ':') {
      return false;
    }
    cur.p++;
    aw_json_skip_ws(&cur);

    if (strcmp(key, "v") == 0) {
      if (!aw_json_parse_int64(&cur, &out->v)) return false;
      out->has_v = true;
    } else if (strcmp(key, "allow") == 0) {
      if (!aw_json_parse_bool(&cur, &out->allow)) return false;
      out->has_allow = true;
    } else if (strcmp(key, "ticketId") == 0) {
      if (!aw_json_parse_string(&cur, out->ticket_id, sizeof(out->ticket_id))) {
        return false;
      }
      out->has_ticket_id = true;
    } else if (strcmp(key, "nonce") == 0) {
      if (!aw_json_parse_string(&cur, out->nonce, sizeof(out->nonce))) {
        return false;
      }
      out->has_nonce = true;
    } else if (strcmp(key, "expiresAtMs") == 0) {
      if (!aw_json_parse_int64(&cur, &out->expires_at_ms)) return false;
      out->has_expires_at_ms = true;
    } else if (strcmp(key, "reason") == 0) {
      if (!aw_json_parse_string(&cur, out->reason, sizeof(out->reason))) {
        return false;
      }
      out->has_reason = true;
    } else {
      if (!aw_json_skip_scalar(&cur)) {
        return false;
      }
    }

    aw_json_skip_ws(&cur);
    if (cur.p >= cur.end) {
      return false;
    }
    if (*cur.p == ',') {
      cur.p++;
      aw_json_skip_ws(&cur);
      continue;
    }
    if (*cur.p == '}') {
      cur.p++;
      break;
    }
    return false;
  }

  aw_json_skip_ws(&cur);
  return cur.p == cur.end;
}

/* ==================== Plugin / Mechanism / Invocation ==================== */

typedef struct {
  AuthorizationCallbacks callbacks;
} AwPlugin;

typedef struct AwInvocation AwInvocation;

typedef struct {
  AwPlugin *plugin;
  AuthorizationEngineRef engine;
  pthread_mutex_t mu;
  AwInvocation *active_inv;
} AwMechanism;

struct AwInvocation {
  _Atomic int refcount;
  pthread_mutex_t mu;
  pthread_cond_t cv;
  pthread_cond_t callback_done_cv;
  bool engine_alive;
  bool result_sent;
  bool deactivate_sent;
  bool worker_done;
  _Atomic bool cancelled;
  int active_callback_count;
  int cancel_pipe[2];
  AuthorizationEngineRef engine;
  AuthorizationCallbacks callbacks;
};

static _Thread_local int tl_aw_callback_depth = 0;

static void aw_inv_retain(AwInvocation *inv) {
  atomic_fetch_add_explicit(&inv->refcount, 1, memory_order_relaxed);
}

static void aw_inv_release(AwInvocation *inv) {
  if (atomic_fetch_sub_explicit(&inv->refcount, 1, memory_order_acq_rel) == 1) {
    if (inv->cancel_pipe[0] >= 0) {
      close(inv->cancel_pipe[0]);
      inv->cancel_pipe[0] = -1;
    }
    if (inv->cancel_pipe[1] >= 0) {
      close(inv->cancel_pipe[1]);
      inv->cancel_pipe[1] = -1;
    }
    pthread_cond_destroy(&inv->callback_done_cv);
    pthread_cond_destroy(&inv->cv);
    pthread_mutex_destroy(&inv->mu);
    free(inv);
  }
}

static void aw_inv_signal_cancel_locked(AwInvocation *inv) {
  atomic_store_explicit(&inv->cancelled, true, memory_order_release);
  if (inv->cancel_pipe[1] >= 0) {
    uint8_t byte = 1;
    ssize_t wr = write(inv->cancel_pipe[1], &byte, 1);
    (void)wr;
  }
  pthread_cond_broadcast(&inv->cv);
}

static void aw_inv_deliver_result(AwInvocation *inv, AuthorizationResult result,
                                  const char *reason, int64_t elapsed_ms) {
  AuthorizationEngineRef engine = NULL;
  OSStatus (*set_result_fn)(AuthorizationEngineRef, AuthorizationResult) = NULL;

  pthread_mutex_lock(&inv->mu);
  if (!inv->engine_alive || inv->result_sent || inv->deactivate_sent) {
    pthread_mutex_unlock(&inv->mu);
    return;
  }
  inv->result_sent = true;
  inv->active_callback_count++;
  engine = inv->engine;
  set_result_fn = inv->callbacks.SetResult;
  pthread_mutex_unlock(&inv->mu);

  os_log(aw_log(), "decision=%{public}s reason=%{public}s elapsed_ms=%lld",
         result == kAuthorizationResultAllow ? "allow" : "deny",
         reason != NULL ? reason : "unknown", (long long)elapsed_ms);

  if (set_result_fn != NULL) {
    tl_aw_callback_depth++;
    (void)set_result_fn(engine, result);
    tl_aw_callback_depth--;
  }

  pthread_mutex_lock(&inv->mu);
  inv->active_callback_count--;
  pthread_cond_broadcast(&inv->callback_done_cv);
  pthread_mutex_unlock(&inv->mu);
}

static void aw_inv_deliver_deactivate(AwInvocation *inv) {
  AuthorizationEngineRef engine = NULL;
  OSStatus (*did_deactivate_fn)(AuthorizationEngineRef) = NULL;

  pthread_mutex_lock(&inv->mu);
  aw_inv_signal_cancel_locked(inv);
  if (!inv->engine_alive || inv->deactivate_sent) {
    pthread_mutex_unlock(&inv->mu);
    return;
  }
  inv->deactivate_sent = true;
  /* Never deliver a late SetResult after DidDeactivate. */
  inv->result_sent = true;
  inv->active_callback_count++;
  engine = inv->engine;
  did_deactivate_fn = inv->callbacks.DidDeactivate;
  pthread_mutex_unlock(&inv->mu);

  os_log(aw_log(), "decision=deactivate reason=mechanism_deactivate");

  if (did_deactivate_fn != NULL) {
    tl_aw_callback_depth++;
    (void)did_deactivate_fn(engine);
    tl_aw_callback_depth--;
  }

  pthread_mutex_lock(&inv->mu);
  inv->active_callback_count--;
  pthread_cond_broadcast(&inv->callback_done_cv);
  pthread_mutex_unlock(&inv->mu);
}

/* ==================== Socket I/O & Peer Code-Sign Verification ==================== */

static int aw_poll_wait(AwInvocation *inv, int fd, short events,
                        int64_t deadline_ms, const char **out_reason) {
  for (;;) {
    if (atomic_load_explicit(&inv->cancelled, memory_order_acquire)) {
      *out_reason = "deactivated";
      return -1;
    }
    int rem = aw_remaining_ms(deadline_ms);
    if (rem <= 0) {
      *out_reason = "timeout";
      return -1;
    }
    struct pollfd fds[2];
    fds[0].fd = fd;
    fds[0].events = events;
    fds[0].revents = 0;
    fds[1].fd = inv->cancel_pipe[0];
    fds[1].events = POLLIN;
    fds[1].revents = 0;

    int rc = poll(fds, 2, rem);
    if (rc < 0) {
      if (errno == EINTR) {
        continue;
      }
      *out_reason = "poll_error";
      return -1;
    }
    if (rc == 0) {
      *out_reason = "timeout";
      return -1;
    }
    if ((fds[1].revents & (POLLIN | POLLERR | POLLHUP | POLLNVAL)) != 0 ||
        atomic_load_explicit(&inv->cancelled, memory_order_acquire)) {
      *out_reason = "deactivated";
      return -1;
    }
    if ((fds[0].revents & POLLNVAL) != 0) {
      *out_reason = "poll_invalid_fd";
      return -1;
    }
    if ((fds[0].revents & (events | POLLERR | POLLHUP)) != 0) {
      return 1;
    }
  }
}

static const char *aw_verify_peer_identity(int fd, const AwPolicy *policy) {
  uid_t peer_uid = (uid_t)-1;
  gid_t peer_gid = (gid_t)-1;
  if (getpeereid(fd, &peer_uid, &peer_gid) != 0) {
    return "peer_uid_query_failed";
  }
  if (peer_uid != policy->expected_uid) {
    return "peer_uid_mismatch";
  }

  audit_token_t token;
  memset(&token, 0, sizeof(token));
  socklen_t token_len = sizeof(token);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &token_len) != 0 ||
      token_len != sizeof(token)) {
    return "peer_token_failed";
  }

  CFDataRef token_data = CFDataCreate(kCFAllocatorDefault,
                                      (const UInt8 *)&token, sizeof(token));
  if (token_data == NULL) {
    return "peer_token_cf_failed";
  }

  const void *keys[1] = { kSecGuestAttributeAudit };
  const void *vals[1] = { token_data };
  CFDictionaryRef attrs = CFDictionaryCreate(
      kCFAllocatorDefault, keys, vals, 1, &kCFTypeDictionaryKeyCallBacks,
      &kCFTypeDictionaryValueCallBacks);
  CFRelease(token_data);
  if (attrs == NULL) {
    return "peer_attrs_failed";
  }

  SecCodeRef guest = NULL;
  OSStatus st = SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags,
                                               &guest);
  CFRelease(attrs);
  if (st != errSecSuccess || guest == NULL) {
    return "peer_code_copy_failed";
  }

  CFErrorRef err = NULL;
  st = SecCodeCheckValidityWithErrors(guest, kSecCSStrictValidate,
                                      policy->client_req, &err);
  if (err != NULL) {
    CFRelease(err);
  }
  CFRelease(guest);
  if (st != errSecSuccess) {
    return "peer_signature_mismatch";
  }

  return NULL;
}

static const char *aw_query_broker(AwInvocation *inv,
                                   const AwRuntimeConfig *cfg,
                                   const AwPolicy *policy,
                                   int64_t deadline_ms,
                                   bool *out_allow) {
  *out_allow = false;

  if (atomic_load_explicit(&inv->cancelled, memory_order_acquire)) {
    return "deactivated";
  }
  if (aw_remaining_ms(deadline_ms) <= 0) {
    return "timeout";
  }

  /* Validate socket parent directory and socket file (no symlinks). */
  char sock_dir[PATH_MAX];
  if (!aw_extract_parent_dir(policy->socket_path, sock_dir, sizeof(sock_dir))) {
    return "socket_dir_invalid";
  }
  struct stat sdst;
  if (lstat(sock_dir, &sdst) != 0) {
    return "socket_dir_missing";
  }
  if (!S_ISDIR(sdst.st_mode)) {
    return "socket_dir_not_dir";
  }
  if ((sdst.st_mode & S_IWOTH) != 0) {
    return "socket_dir_world_writable";
  }
  if (sdst.st_uid != policy->expected_uid && sdst.st_uid != 0) {
    return "socket_dir_bad_owner";
  }
  if (sdst.st_uid == policy->expected_uid && (sdst.st_mode & S_IWGRP) != 0) {
    return "socket_dir_group_writable";
  }
  if (!cfg->test_override_active && sdst.st_uid == 0 &&
      (sdst.st_mode & S_IWGRP) != 0) {
    return "socket_dir_group_writable";
  }

  struct stat sst;
  if (lstat(policy->socket_path, &sst) != 0) {
    return "socket_missing";
  }
  if (!S_ISSOCK(sst.st_mode)) {
    return "socket_not_unix_sock";
  }
  if (sst.st_uid != policy->expected_uid) {
    return "socket_bad_owner";
  }

  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    return "socket_create_failed";
  }

  int one = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
  if (!aw_set_fd_flag(fd, F_GETFL, F_SETFL, O_NONBLOCK) ||
      !aw_set_fd_flag(fd, F_GETFD, F_SETFD, FD_CLOEXEC)) {
    close(fd);
    return "socket_fcntl_failed";
  }

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t path_len = strlen(policy->socket_path);
  if (path_len == 0 || path_len >= sizeof(addr.sun_path)) {
    close(fd);
    return "socket_path_too_long";
  }
  memcpy(addr.sun_path, policy->socket_path, path_len + 1);

  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    if (errno != EINPROGRESS && errno != EAGAIN) {
      close(fd);
      return "connect_failed";
    }
    const char *wait_err = NULL;
    if (aw_poll_wait(inv, fd, POLLOUT, deadline_ms, &wait_err) < 0) {
      close(fd);
      return wait_err;
    }
    int so_err = 0;
    socklen_t so_err_len = sizeof(so_err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &so_err_len) != 0 ||
        so_err != 0) {
      close(fd);
      return "connect_so_error";
    }
  }

  /* Verify peer UID and code signature before transmitting anything. */
  const char *peer_err = aw_verify_peer_identity(fd, policy);
  if (peer_err != NULL) {
    close(fd);
    return peer_err;
  }

  char nonce[AW_NONCE_HEX_LEN + 1];
  if (!aw_generate_nonce_hex(nonce)) {
    close(fd);
    return "nonce_failed";
  }

  char req_buf[AW_MAX_JSON_BYTES];
  int req_len = snprintf(
      req_buf, sizeof(req_buf),
      "{\"v\":%d,\"action\":\"%s\",\"nonce\":\"%s\",\"mechanism\":\"%s\",\"sessionUid\":%u}\n",
      AW_PROTOCOL_VERSION, AW_PROTOCOL_ACTION, nonce, AW_PROTOCOL_MECHANISM,
      (unsigned int)policy->expected_uid);
  if (req_len <= 0 || (size_t)req_len >= sizeof(req_buf)) {
    close(fd);
    return "request_format_failed";
  }

  size_t sent = 0;
  while (sent < (size_t)req_len) {
    const char *wait_err = NULL;
    if (aw_poll_wait(inv, fd, POLLOUT, deadline_ms, &wait_err) < 0) {
      close(fd);
      return wait_err;
    }
    ssize_t n = send(fd, req_buf + sent, (size_t)req_len - sent, 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      close(fd);
      return "send_failed";
    }
    if (n == 0) {
      close(fd);
      return "send_eof";
    }
    sent += (size_t)n;
  }

  /* Read newline-delimited response (strictly capped at 1024 bytes). */
  char resp_buf[AW_MAX_JSON_BYTES + 1];
  size_t total = 0;
  char *nl = NULL;
  while (nl == NULL) {
    if (total >= AW_MAX_JSON_BYTES) {
      close(fd);
      return "response_too_large";
    }
    const char *wait_err = NULL;
    if (aw_poll_wait(inv, fd, POLLIN, deadline_ms, &wait_err) < 0) {
      close(fd);
      return wait_err;
    }
    ssize_t n = recv(fd, resp_buf + total, AW_MAX_JSON_BYTES - total, 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      close(fd);
      return "recv_failed";
    }
    if (n == 0) {
      close(fd);
      return "recv_eof";
    }
    total += (size_t)n;
    nl = (char *)memchr(resp_buf, '\n', total);
  }
  close(fd);

  /* Reject any trailing bytes after the terminating newline. */
  size_t line_len = (size_t)(nl - resp_buf);
  if (line_len + 1 != total) {
    return "response_trailing_bytes";
  }
  if (line_len > 0 && resp_buf[line_len - 1] == '\r') {
    line_len--;
  }
  resp_buf[line_len] = '\0';

  AwResponse resp;
  if (!aw_parse_response_json(resp_buf, line_len, &resp)) {
    return "response_invalid_json";
  }
  if (!resp.has_v || resp.v != AW_PROTOCOL_VERSION) {
    return "response_version_mismatch";
  }
  if (!resp.has_nonce || strlen(resp.nonce) != AW_NONCE_HEX_LEN ||
      timingsafe_bcmp(resp.nonce, nonce, AW_NONCE_HEX_LEN) != 0) {
    return "response_nonce_mismatch";
  }
  if (!resp.has_allow || !resp.allow) {
    return "ticket_denied";
  }
  if (!resp.has_ticket_id || resp.ticket_id[0] == '\0') {
    return "response_ticket_missing";
  }
  int64_t now_ms = aw_wall_ms();
  if (!resp.has_expires_at_ms || now_ms <= 0 || resp.expires_at_ms <= now_ms) {
    return "ticket_expired";
  }

  *out_allow = true;
  return "ok";
}

/* ==================== Worker & Watchdog Threads ==================== */

static void *aw_watchdog_thread(void *arg) {
  AwInvocation *inv = (AwInvocation *)arg;
  int64_t deadline_ms = aw_monotonic_ms() + AW_WATCHDOG_TIMEOUT_MS;
  bool timed_out = false;

  pthread_mutex_lock(&inv->mu);
  while (!inv->worker_done &&
         !atomic_load_explicit(&inv->cancelled, memory_order_acquire) &&
         inv->engine_alive && !inv->result_sent) {
    int rem = aw_remaining_ms(deadline_ms);
    if (rem <= 0) {
      timed_out = true;
      aw_inv_signal_cancel_locked(inv);
      break;
    }
    struct timespec rel;
    rel.tv_sec = rem / 1000;
    rel.tv_nsec = (long)(rem % 1000) * 1000000L;
    int rc = pthread_cond_timedwait_relative_np(&inv->cv, &inv->mu, &rel);
    if (rc == ETIMEDOUT && !inv->worker_done &&
        !atomic_load_explicit(&inv->cancelled, memory_order_acquire) &&
        inv->engine_alive && !inv->result_sent) {
      timed_out = true;
      aw_inv_signal_cancel_locked(inv);
      break;
    }
  }
  pthread_mutex_unlock(&inv->mu);

  if (timed_out) {
    aw_inv_deliver_result(inv, kAuthorizationResultDeny, "watchdog_timeout",
                          AW_WATCHDOG_TIMEOUT_MS);
  }
  aw_inv_release(inv);
  return NULL;
}

static void *aw_worker_thread(void *arg) {
  AwInvocation *inv = (AwInvocation *)arg;
  int64_t start_ms = aw_monotonic_ms();
  int64_t deadline_ms = start_ms + AW_TOTAL_BUDGET_MS;
  bool allow = false;
  const char *reason = "internal_error";

  AwRuntimeConfig cfg;
  aw_get_config(&cfg);

  AwPolicy policy;
  memset(&policy, 0, sizeof(policy));

  const char *policy_err = aw_load_policy(&cfg, &policy);
  if (policy_err != NULL) {
    reason = policy_err;
    goto done;
  }

  const char *uid_err =
      aw_verify_session_uid(inv->engine, &inv->callbacks, &cfg,
                            policy.expected_uid);
  if (uid_err != NULL) {
    reason = uid_err;
    goto done;
  }

  reason = aw_query_broker(inv, &cfg, &policy, deadline_ms, &allow);

done:
  aw_policy_clear(&policy);

  int64_t elapsed_ms = aw_monotonic_ms() - start_ms;
  if (elapsed_ms < 0) elapsed_ms = 0;

  if (!atomic_load_explicit(&inv->cancelled, memory_order_acquire)) {
    aw_inv_deliver_result(
        inv, allow ? kAuthorizationResultAllow : kAuthorizationResultDeny,
        reason, elapsed_ms);
  }

  pthread_mutex_lock(&inv->mu);
  inv->worker_done = true;
  pthread_cond_broadcast(&inv->cv);
  pthread_mutex_unlock(&inv->mu);

  aw_inv_release(inv);
  return NULL;
}

/* ==================== AuthorizationPlugin Interface ==================== */

static OSStatus aw_plugin_destroy(AuthorizationPluginRef in_plugin) {
  AwPlugin *plugin = (AwPlugin *)in_plugin;
  free(plugin);
  return errAuthorizationSuccess;
}

static OSStatus aw_mechanism_create(AuthorizationPluginRef in_plugin,
                                    AuthorizationEngineRef in_engine,
                                    AuthorizationMechanismId mechanism_id,
                                    AuthorizationMechanismRef *out_mechanism) {
  if (in_plugin == NULL || in_engine == NULL || mechanism_id == NULL ||
      out_mechanism == NULL) {
    return errAuthorizationInternal;
  }
  *out_mechanism = NULL;

  /* Accept both unprivileged and privileged forms in authorizationdb. */
  if (strcmp(mechanism_id, "unlock") != 0 &&
      strcmp(mechanism_id, "unlock,privileged") != 0) {
    return errAuthorizationInternal;
  }

  AwMechanism *mech = (AwMechanism *)calloc(1, sizeof(*mech));
  if (mech == NULL) {
    return errAuthorizationInternal;
  }
  mech->plugin = (AwPlugin *)in_plugin;
  mech->engine = in_engine;
  if (pthread_mutex_init(&mech->mu, NULL) != 0) {
    free(mech);
    return errAuthorizationInternal;
  }
  mech->active_inv = NULL;
  *out_mechanism = mech;
  return errAuthorizationSuccess;
}

static void aw_detach_invocation(AwInvocation *inv) {
  if (inv == NULL) {
    return;
  }
  pthread_mutex_lock(&inv->mu);
  inv->engine_alive = false;
  aw_inv_signal_cancel_locked(inv);
  while (tl_aw_callback_depth == 0 && inv->active_callback_count > 0) {
    pthread_cond_wait(&inv->callback_done_cv, &inv->mu);
  }
  pthread_mutex_unlock(&inv->mu);
  aw_inv_release(inv);
}

static OSStatus aw_mechanism_invoke(AuthorizationMechanismRef in_mechanism) {
  AwMechanism *mech = (AwMechanism *)in_mechanism;
  if (mech == NULL || mech->plugin == NULL ||
      mech->plugin->callbacks.SetResult == NULL) {
    return errAuthorizationInternal;
  }

  AwInvocation *inv = (AwInvocation *)calloc(1, sizeof(*inv));
  if (inv == NULL) {
    (void)mech->plugin->callbacks.SetResult(mech->engine,
                                            kAuthorizationResultDeny);
    return errAuthorizationSuccess;
  }
  atomic_init(&inv->refcount, 1);
  atomic_init(&inv->cancelled, false);
  inv->cancel_pipe[0] = -1;
  inv->cancel_pipe[1] = -1;
  inv->engine_alive = true;
  inv->engine = mech->engine;
  inv->callbacks = mech->plugin->callbacks;

  if (pthread_mutex_init(&inv->mu, NULL) != 0) {
    free(inv);
    (void)mech->plugin->callbacks.SetResult(mech->engine,
                                            kAuthorizationResultDeny);
    return errAuthorizationSuccess;
  }
  if (pthread_cond_init(&inv->cv, NULL) != 0) {
    pthread_mutex_destroy(&inv->mu);
    free(inv);
    (void)mech->plugin->callbacks.SetResult(mech->engine,
                                            kAuthorizationResultDeny);
    return errAuthorizationSuccess;
  }
  if (pthread_cond_init(&inv->callback_done_cv, NULL) != 0) {
    pthread_cond_destroy(&inv->cv);
    pthread_mutex_destroy(&inv->mu);
    free(inv);
    (void)mech->plugin->callbacks.SetResult(mech->engine,
                                            kAuthorizationResultDeny);
    return errAuthorizationSuccess;
  }
  if (pipe(inv->cancel_pipe) != 0 ||
      !aw_set_fd_flag(inv->cancel_pipe[0], F_GETFL, F_SETFL, O_NONBLOCK) ||
      !aw_set_fd_flag(inv->cancel_pipe[1], F_GETFL, F_SETFL, O_NONBLOCK) ||
      !aw_set_fd_flag(inv->cancel_pipe[0], F_GETFD, F_SETFD, FD_CLOEXEC) ||
      !aw_set_fd_flag(inv->cancel_pipe[1], F_GETFD, F_SETFD, FD_CLOEXEC)) {
    aw_inv_release(inv);
    (void)mech->plugin->callbacks.SetResult(mech->engine,
                                            kAuthorizationResultDeny);
    return errAuthorizationSuccess;
  }

  pthread_mutex_lock(&mech->mu);
  AwInvocation *prev = mech->active_inv;
  mech->active_inv = inv;
  pthread_mutex_unlock(&mech->mu);
  if (prev != NULL) {
    aw_detach_invocation(prev);
  }

  pthread_attr_t attr;
  if (pthread_attr_init(&attr) != 0) {
    aw_inv_deliver_result(inv, kAuthorizationResultDeny, "attr_init_failed", 0);
    return errAuthorizationSuccess;
  }
  (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);

  /* Start independent watchdog BEFORE worker so worker never runs unbounded. */
  aw_inv_retain(inv);
  pthread_t wd_thread;
  if (pthread_create(&wd_thread, &attr, aw_watchdog_thread, inv) != 0) {
    aw_inv_release(inv);
    pthread_attr_destroy(&attr);
    aw_inv_deliver_result(inv, kAuthorizationResultDeny, "watchdog_spawn_failed",
                          0);
    return errAuthorizationSuccess;
  }

  aw_inv_retain(inv);
  pthread_t wk_thread;
  if (pthread_create(&wk_thread, &attr, aw_worker_thread, inv) != 0) {
    aw_inv_release(inv);
    pthread_attr_destroy(&attr);
    pthread_mutex_lock(&inv->mu);
    inv->worker_done = true;
    aw_inv_signal_cancel_locked(inv);
    pthread_mutex_unlock(&inv->mu);
    aw_inv_deliver_result(inv, kAuthorizationResultDeny, "worker_spawn_failed",
                          0);
    return errAuthorizationSuccess;
  }

  pthread_attr_destroy(&attr);
  return errAuthorizationSuccess;
}

static OSStatus aw_mechanism_deactivate(AuthorizationMechanismRef in_mechanism) {
  AwMechanism *mech = (AwMechanism *)in_mechanism;
  if (mech == NULL || mech->plugin == NULL) {
    return errAuthorizationInternal;
  }

  pthread_mutex_lock(&mech->mu);
  AwInvocation *inv = mech->active_inv;
  if (inv != NULL) {
    aw_inv_retain(inv);
  }
  pthread_mutex_unlock(&mech->mu);

  if (inv != NULL) {
    aw_inv_deliver_deactivate(inv);
    aw_inv_release(inv);
  } else if (mech->plugin->callbacks.DidDeactivate != NULL) {
    (void)mech->plugin->callbacks.DidDeactivate(mech->engine);
  }
  return errAuthorizationSuccess;
}

static OSStatus aw_mechanism_destroy(AuthorizationMechanismRef in_mechanism) {
  AwMechanism *mech = (AwMechanism *)in_mechanism;
  if (mech == NULL) {
    return errAuthorizationInternal;
  }

  pthread_mutex_lock(&mech->mu);
  AwInvocation *inv = mech->active_inv;
  mech->active_inv = NULL;
  pthread_mutex_unlock(&mech->mu);

  if (inv != NULL) {
    aw_detach_invocation(inv);
  }
  pthread_mutex_destroy(&mech->mu);
  free(mech);
  return errAuthorizationSuccess;
}

static const AuthorizationPluginInterface g_plugin_interface = {
  .version = kAuthorizationPluginInterfaceVersion,
  .PluginDestroy = aw_plugin_destroy,
  .MechanismCreate = aw_mechanism_create,
  .MechanismInvoke = aw_mechanism_invoke,
  .MechanismDeactivate = aw_mechanism_deactivate,
  .MechanismDestroy = aw_mechanism_destroy,
};

AW_EXPORT OSStatus AuthorizationPluginCreate(
    const AuthorizationCallbacks *callbacks,
    AuthorizationPluginRef *out_plugin,
    const AuthorizationPluginInterface **out_plugin_interface) {
  if (callbacks == NULL || out_plugin == NULL || out_plugin_interface == NULL) {
    return errAuthorizationInternal;
  }
  if (callbacks->SetResult == NULL || callbacks->DidDeactivate == NULL) {
    return errAuthorizationInternal;
  }

  AwPlugin *plugin = (AwPlugin *)calloc(1, sizeof(*plugin));
  if (plugin == NULL) {
    return errAuthorizationInternal;
  }
  /* Copy only the v0 callback fields we consume so minimal engines/harnesses
   * passing older AuthorizationCallbacks structs cannot be read out of bounds. */
  plugin->callbacks.version = callbacks->version;
  plugin->callbacks.SetResult = callbacks->SetResult;
  plugin->callbacks.DidDeactivate = callbacks->DidDeactivate;
  plugin->callbacks.GetContextValue = callbacks->GetContextValue;
  *out_plugin = plugin;
  *out_plugin_interface = &g_plugin_interface;
  return errAuthorizationSuccess;
}
