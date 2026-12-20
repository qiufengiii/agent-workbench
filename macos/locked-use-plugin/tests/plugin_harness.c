/*
 * Offline dlopen test harness and mock AF_UNIX ticket broker for
 * AgentWorkbenchLockedUse.bundle.
 *
 * Build modes:
 *   Default (harness): loads the built Universal bundle via dlopen() and runs
 *     isolated scenarios against temporary policy.plist + AF_UNIX sockets.
 *   -DMOCK_SERVER_ONLY: builds a standalone mock broker executable so the test
 *     runner can sign good vs bad binaries with distinct code-signing
 *     identities and exercise cross-process LOCAL_PEERTOKEN verification.
 */

#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifdef MOCK_SERVER_ONLY

static int64_t now_wall_ms(void) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  return ((int64_t)tv.tv_sec * 1000LL) + ((int64_t)tv.tv_usec / 1000LL);
}

static bool extract_json_str(const char *json, const char *key, char *out,
                             size_t out_sz) {
  char pat[64];
  snprintf(pat, sizeof(pat), "\"%s\":\"", key);
  const char *p = strstr(json, pat);
  if (!p) return false;
  p += strlen(pat);
  const char *end = strchr(p, '"');
  if (!end) return false;
  size_t len = (size_t)(end - p);
  if (len >= out_sz) return false;
  memcpy(out, p, len);
  out[len] = '\0';
  return true;
}

static void send_all(int fd, const char *buf, size_t len) {
  size_t sent = 0;
  while (sent < len) {
    ssize_t n = send(fd, buf + sent, len - sent, 0);
    if (n <= 0) break;
    sent += (size_t)n;
  }
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  if (argc < 3) {
    fprintf(stderr, "usage: %s <socket_path> <mode> [max_conns]\n", argv[0]);
    return 2;
  }
  const char *sock_path = argv[1];
  const char *mode = argv[2];
  int max_conns = (argc >= 4) ? atoi(argv[3]) : 1;
  if (max_conns <= 0) max_conns = 1;

  int sfd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sfd < 0) {
    perror("socket");
    return 2;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  if (strlen(sock_path) >= sizeof(addr.sun_path)) {
    fprintf(stderr, "socket path too long: %s\n", sock_path);
    close(sfd);
    return 2;
  }
  strlcpy(addr.sun_path, sock_path, sizeof(addr.sun_path));
  unlink(sock_path);
  if (bind(sfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    perror("bind");
    close(sfd);
    return 2;
  }
  chmod(sock_path, 0600);
  if (listen(sfd, 4) != 0) {
    perror("listen");
    close(sfd);
    unlink(sock_path);
    return 2;
  }

  /* Signal readiness to parent via stdout line. */
  printf("READY\n");
  fflush(stdout);

  int ticket_remaining = 1;
  for (int i = 0; i < max_conns; i++) {
    int cfd = accept(sfd, NULL, NULL);
    if (cfd < 0) {
      if (errno == EINTR) {
        i--;
        continue;
      }
      break;
    }
    int one = 1;
    (void)setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));

    if (strcmp(mode, "hang") == 0) {
      /* Sleep 2s while ignoring the request to exercise timeout/watchdog/deactivate. */
      struct timespec ts = { .tv_sec = 2, .tv_nsec = 0 };
      nanosleep(&ts, NULL);
      close(cfd);
      continue;
    }

    char req[1024];
    ssize_t n = recv(cfd, req, sizeof(req) - 1, 0);
    if (n <= 0) {
      close(cfd);
      continue;
    }
    req[n] = '\0';

    char nonce[64] = {0};
    (void)extract_json_str(req, "nonce", nonce, sizeof(nonce));

    char resp[2048];
    int64_t exp_ms = now_wall_ms() + 30000LL;
    if (strcmp(mode, "allow_once") == 0) {
      if (ticket_remaining > 0) {
        ticket_remaining--;
        snprintf(resp, sizeof(resp),
                 "{\"v\":1,\"allow\":true,\"ticketId\":\"tkt-once-001\",\"nonce\":\"%s\",\"expiresAtMs\":%" PRId64 ",\"reason\":\"ok\"}\n",
                 nonce, exp_ms);
      } else {
        snprintf(resp, sizeof(resp),
                 "{\"v\":1,\"allow\":false,\"ticketId\":\"\",\"nonce\":\"%s\",\"expiresAtMs\":0,\"reason\":\"ticket_consumed\"}\n",
                 nonce);
      }
    } else if (strcmp(mode, "always_allow") == 0) {
      snprintf(resp, sizeof(resp),
               "{\"v\":1,\"allow\":true,\"ticketId\":\"tkt-bad-sig\",\"nonce\":\"%s\",\"expiresAtMs\":%" PRId64 ",\"reason\":\"ok\"}\n",
               nonce, exp_ms);
    } else if (strcmp(mode, "bad_nonce") == 0) {
      snprintf(resp, sizeof(resp),
               "{\"v\":1,\"allow\":true,\"ticketId\":\"tkt-nonce\",\"nonce\":\"00000000000000000000000000000000\",\"expiresAtMs\":%" PRId64 ",\"reason\":\"ok\"}\n",
               exp_ms);
    } else if (strcmp(mode, "expired") == 0) {
      snprintf(resp, sizeof(resp),
               "{\"v\":1,\"allow\":true,\"ticketId\":\"tkt-exp\",\"nonce\":\"%s\",\"expiresAtMs\":%" PRId64 ",\"reason\":\"ok\"}\n",
               nonce, now_wall_ms() - 5000LL);
    } else if (strcmp(mode, "oversized") == 0) {
      memset(resp, 'A', sizeof(resp) - 2);
      resp[sizeof(resp) - 2] = '\n';
      resp[sizeof(resp) - 1] = '\0';
    } else {
      snprintf(resp, sizeof(resp),
               "{\"v\":1,\"allow\":false,\"ticketId\":\"\",\"nonce\":\"%s\",\"expiresAtMs\":0,\"reason\":\"denied\"}\n",
               nonce);
    }

    send_all(cfd, resp, strlen(resp));
    close(cfd);
  }

  close(sfd);
  unlink(sock_path);
  return 0;
}

#else /* Harness mode */

#include <Security/AuthorizationPlugin.h>
#include <dlfcn.h>
#include <pthread.h>

static int64_t now_mono_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ((int64_t)ts.tv_sec * 1000LL) + ((int64_t)ts.tv_nsec / 1000000LL);
}

typedef OSStatus (*CreatePluginFn)(
    const AuthorizationCallbacks *,
    AuthorizationPluginRef *,
    const AuthorizationPluginInterface **);
typedef int (*ConfigureTestFn)(const char *, uid_t);

typedef struct {
  pthread_mutex_t mu;
  pthread_cond_t cv;
  int set_result_calls;
  AuthorizationResult last_result;
  int64_t result_at_ms;
  int did_deactivate_calls;
  int64_t deactivate_at_ms;
  bool set_result_after_deactivate;
  bool has_context_uid;
  char context_uid[32];
} MockEngine;

static MockEngine g_engine;

static void engine_reset(void) {
  pthread_mutex_lock(&g_engine.mu);
  g_engine.set_result_calls = 0;
  g_engine.last_result = kAuthorizationResultUndefined;
  g_engine.result_at_ms = 0;
  g_engine.did_deactivate_calls = 0;
  g_engine.deactivate_at_ms = 0;
  g_engine.set_result_after_deactivate = false;
  g_engine.has_context_uid = false;
  g_engine.context_uid[0] = '\0';
  pthread_mutex_unlock(&g_engine.mu);
}

static OSStatus mock_set_result(AuthorizationEngineRef in_engine,
                                AuthorizationResult result) {
  (void)in_engine;
  pthread_mutex_lock(&g_engine.mu);
  if (g_engine.did_deactivate_calls > 0) {
    g_engine.set_result_after_deactivate = true;
  }
  g_engine.set_result_calls++;
  g_engine.last_result = result;
  g_engine.result_at_ms = now_mono_ms();
  pthread_cond_broadcast(&g_engine.cv);
  pthread_mutex_unlock(&g_engine.mu);
  return errAuthorizationSuccess;
}

static OSStatus mock_did_deactivate(AuthorizationEngineRef in_engine) {
  (void)in_engine;
  pthread_mutex_lock(&g_engine.mu);
  g_engine.did_deactivate_calls++;
  g_engine.deactivate_at_ms = now_mono_ms();
  pthread_cond_broadcast(&g_engine.cv);
  pthread_mutex_unlock(&g_engine.mu);
  return errAuthorizationSuccess;
}

static OSStatus mock_get_context_value(AuthorizationEngineRef in_engine,
                                       AuthorizationString in_key,
                                       AuthorizationContextFlags *out_flags,
                                       const AuthorizationValue **out_value) {
  (void)in_engine;
  if (!in_key || !out_value) return errAuthorizationInternal;
  pthread_mutex_lock(&g_engine.mu);
  if (strcmp(in_key, "uid") == 0 && g_engine.has_context_uid) {
    static AuthorizationValue s_val;
    s_val.length = strlen(g_engine.context_uid);
    s_val.data = g_engine.context_uid;
    if (out_flags) *out_flags = 0;
    *out_value = &s_val;
    pthread_mutex_unlock(&g_engine.mu);
    return errAuthorizationSuccess;
  }
  pthread_mutex_unlock(&g_engine.mu);
  return errAuthorizationInternal;
}

static pid_t spawn_mock_server(const char *server_bin, const char *sock_path,
                               const char *mode, int max_conns) {
  int ready_pipe[2];
  if (pipe(ready_pipe) != 0) return -1;

  pid_t pid = fork();
  if (pid < 0) {
    close(ready_pipe[0]);
    close(ready_pipe[1]);
    return -1;
  }
  if (pid == 0) {
    close(ready_pipe[0]);
    dup2(ready_pipe[1], STDOUT_FILENO);
    close(ready_pipe[1]);
    char max_buf[16];
    snprintf(max_buf, sizeof(max_buf), "%d", max_conns);
    execl(server_bin, server_bin, sock_path, mode, max_buf, (char *)NULL);
    _exit(127);
  }
  close(ready_pipe[1]);
  char line[64] = {0};
  ssize_t r = read(ready_pipe[0], line, sizeof(line) - 1);
  close(ready_pipe[0]);
  if (r <= 0 || strncmp(line, "READY", 5) != 0) {
    int status = 0;
    waitpid(pid, &status, 0);
    return -1;
  }
  return pid;
}

static void stop_mock_server(pid_t pid) {
  if (pid <= 0) return;
  int status = 0;
  if (waitpid(pid, &status, WNOHANG) == 0) {
    kill(pid, SIGTERM);
    for (int i = 0; i < 20; i++) {
      if (waitpid(pid, &status, WNOHANG) != 0) return;
      struct timespec ts = { .tv_sec = 0, .tv_nsec = 10000000L };
      nanosleep(&ts, NULL);
    }
    kill(pid, SIGKILL);
    waitpid(pid, &status, 0);
  }
}

static bool write_policy(const char *path, const char *sock_path, uid_t uid,
                         const char *req, mode_t mode) {
  unlink(path);
  FILE *f = fopen(path, "w");
  if (!f) return false;
  fprintf(f,
          "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
          "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" "
          "\"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n"
          "<plist version=\"1.0\">\n<dict>\n"
          "  <key>socketPath</key>\n  <string>%s</string>\n"
          "  <key>expectedUid</key>\n  <integer>%u</integer>\n"
          "  <key>clientRequirement</key>\n  <string>%s</string>\n"
          "</dict>\n</plist>\n",
          sock_path, (unsigned int)uid, req);
  fclose(f);
  chmod(path, mode);
  return true;
}

static bool wait_for_result(int timeout_ms, AuthorizationResult *out_res,
                            int64_t *out_at_ms, int *out_calls) {
  int64_t deadline = now_mono_ms() + timeout_ms;
  pthread_mutex_lock(&g_engine.mu);
  while (g_engine.set_result_calls == 0) {
    int64_t rem = deadline - now_mono_ms();
    if (rem <= 0) {
      pthread_mutex_unlock(&g_engine.mu);
      return false;
    }
    struct timespec rel = { .tv_sec = rem / 1000,
                            .tv_nsec = (long)(rem % 1000) * 1000000L };
    pthread_cond_timedwait_relative_np(&g_engine.cv, &g_engine.mu, &rel);
  }
  *out_res = g_engine.last_result;
  *out_at_ms = g_engine.result_at_ms;
  *out_calls = g_engine.set_result_calls;
  pthread_mutex_unlock(&g_engine.mu);
  return true;
}

static bool wait_for_deactivate(int timeout_ms, int64_t *out_at_ms,
                                int *out_calls) {
  int64_t deadline = now_mono_ms() + timeout_ms;
  pthread_mutex_lock(&g_engine.mu);
  while (g_engine.did_deactivate_calls == 0) {
    int64_t rem = deadline - now_mono_ms();
    if (rem <= 0) {
      pthread_mutex_unlock(&g_engine.mu);
      return false;
    }
    struct timespec rel = { .tv_sec = rem / 1000,
                            .tv_nsec = (long)(rem % 1000) * 1000000L };
    pthread_cond_timedwait_relative_np(&g_engine.cv, &g_engine.mu, &rel);
  }
  *out_at_ms = g_engine.deactivate_at_ms;
  *out_calls = g_engine.did_deactivate_calls;
  pthread_mutex_unlock(&g_engine.mu);
  return true;
}

static void sleep_ms(int ms) {
  struct timespec ts = { .tv_sec = ms / 1000,
                         .tv_nsec = (long)(ms % 1000) * 1000000L };
  nanosleep(&ts, NULL);
}

static int run_single_invoke(const AuthorizationPluginInterface *iface,
                             AuthorizationPluginRef plugin,
                             const char *mech_id,
                             const char *ctx_uid,
                             int wait_ms,
                             AuthorizationResult *out_res,
                             int64_t *out_elapsed_ms,
                             int *out_calls) {
  engine_reset();
  if (ctx_uid != NULL) {
    pthread_mutex_lock(&g_engine.mu);
    g_engine.has_context_uid = true;
    strlcpy(g_engine.context_uid, ctx_uid, sizeof(g_engine.context_uid));
    pthread_mutex_unlock(&g_engine.mu);
  }

  AuthorizationMechanismRef mech = NULL;
  OSStatus st = iface->MechanismCreate(plugin, (AuthorizationEngineRef)&g_engine,
                                       mech_id, &mech);
  if (st != errAuthorizationSuccess || !mech) return -1;

  int64_t start = now_mono_ms();
  st = iface->MechanismInvoke(mech);
  if (st != errAuthorizationSuccess) {
    iface->MechanismDestroy(mech);
    return -2;
  }

  int64_t done_at = 0;
  bool got = wait_for_result(wait_ms, out_res, &done_at, out_calls);
  /* Brief settle window to catch any erroneous duplicate SetResult call. */
  sleep_ms(40);
  pthread_mutex_lock(&g_engine.mu);
  *out_calls = g_engine.set_result_calls;
  pthread_mutex_unlock(&g_engine.mu);

  iface->MechanismDestroy(mech);
  if (!got) return -3;
  *out_elapsed_ms = done_at - start;
  return 0;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  if (argc != 6) {
    fprintf(stderr,
            "usage: %s <plugin_binary> <work_dir> <good_server> <bad_server> <good_req_xml_escaped>\n",
            argv[0]);
    return 2;
  }
  const char *plugin_bin = argv[1];
  const char *work_dir = argv[2];
  const char *good_server = argv[3];
  const char *bad_server = argv[4];
  const char *good_req_xml = argv[5];

  pthread_mutex_init(&g_engine.mu, NULL);
  pthread_cond_init(&g_engine.cv, NULL);

  void *handle = dlopen(plugin_bin, RTLD_NOW | RTLD_LOCAL);
  if (!handle) {
    fprintf(stderr, "FAIL: dlopen(%s) failed: %s\n", plugin_bin, dlerror());
    return 1;
  }
  CreatePluginFn create_fn =
      (CreatePluginFn)dlsym(handle, "AuthorizationPluginCreate");
  ConfigureTestFn cfg_fn =
      (ConfigureTestFn)dlsym(handle, "AgentWorkbenchLockedUse_ConfigureForTest");
  if (!create_fn || !cfg_fn) {
    fprintf(stderr, "FAIL: missing expected exported symbols\n");
    return 1;
  }

  AuthorizationCallbacks cbs;
  memset(&cbs, 0, sizeof(cbs));
  cbs.version = kAuthorizationCallbacksVersion;
  cbs.SetResult = mock_set_result;
  cbs.DidDeactivate = mock_did_deactivate;
  cbs.GetContextValue = mock_get_context_value;

  AuthorizationPluginRef plugin = NULL;
  const AuthorizationPluginInterface *iface = NULL;
  if (create_fn(&cbs, &plugin, &iface) != errAuthorizationSuccess || !plugin ||
      !iface) {
    fprintf(stderr, "FAIL: AuthorizationPluginCreate failed\n");
    return 1;
  }

  char policy_path[256];
  char sock_path[104];
  snprintf(policy_path, sizeof(policy_path), "%s/policy.plist", work_dir);
  snprintf(sock_path, sizeof(sock_path), "%s/broker.sock", work_dir);
  uid_t me = getuid();

  if (cfg_fn(policy_path, me) != 0) {
    fprintf(stderr, "FAIL: ConfigureForTest returned non-zero (must run non-root)\n");
    return 1;
  }

  int failures = 0;
  AuthorizationResult res;
  int64_t elapsed;
  int calls;
  char my_uid_str[32];
  snprintf(my_uid_str, sizeof(my_uid_str), "%u", (unsigned int)me);

  /* Scenario 1: No socket -> Deny in < 50ms */
  unlink(sock_path);
  write_policy(policy_path, sock_path, me, good_req_xml, 0644);
  if (run_single_invoke(iface, plugin, "unlock", my_uid_str, 500, &res,
                        &elapsed, &calls) != 0 ||
      res != kAuthorizationResultDeny || calls != 1 || elapsed >= 50) {
    fprintf(stderr, "FAIL [1 no_socket]: res=%u calls=%d elapsed=%lldms\n",
            res, calls, (long long)elapsed);
    failures++;
  } else {
    printf("PASS [1 no_socket]: Deny in %lldms (calls=%d)\n",
           (long long)elapsed, calls);
  }

  /* Scenario 2: Hanging 2s server -> circuit-breaker Deny in <= 300ms */
  pid_t srv = spawn_mock_server(good_server, sock_path, "hang", 1);
  if (srv < 0) {
    fprintf(stderr, "FAIL [2 hang_timeout]: could not spawn mock server\n");
    failures++;
  } else {
    if (run_single_invoke(iface, plugin, "unlock", my_uid_str, 1000, &res,
                          &elapsed, &calls) != 0 ||
        res != kAuthorizationResultDeny || calls != 1 || elapsed > 300) {
      fprintf(stderr, "FAIL [2 hang_timeout]: res=%u calls=%d elapsed=%lldms\n",
              res, calls, (long long)elapsed);
      failures++;
    } else {
      printf("PASS [2 hang_timeout]: Deny in %lldms (calls=%d)\n",
             (long long)elapsed, calls);
    }
    stop_mock_server(srv);
  }

  /* Scenario 3: Peer signature mismatch -> Deny even if server sends allow:true */
  srv = spawn_mock_server(bad_server, sock_path, "always_allow", 1);
  if (srv < 0) {
    fprintf(stderr, "FAIL [3 signature_mismatch]: could not spawn bad server\n");
    failures++;
  } else {
    if (run_single_invoke(iface, plugin, "unlock", my_uid_str, 500, &res,
                          &elapsed, &calls) != 0 ||
        res != kAuthorizationResultDeny || calls != 1) {
      fprintf(stderr,
              "FAIL [3 signature_mismatch]: res=%u calls=%d elapsed=%lldms\n",
              res, calls, (long long)elapsed);
      failures++;
    } else {
      printf("PASS [3 signature_mismatch]: Deny in %lldms (calls=%d)\n",
             (long long)elapsed, calls);
    }
    stop_mock_server(srv);
  }

  /* Scenario 4: Valid signature + single-use ticket -> Allow once, replay Deny */
  srv = spawn_mock_server(good_server, sock_path, "allow_once", 2);
  if (srv < 0) {
    fprintf(stderr, "FAIL [4 allow_once_replay]: could not spawn good server\n");
    failures++;
  } else {
    AuthorizationResult res2;
    int64_t elapsed2;
    int calls2;
    int rc1 = run_single_invoke(iface, plugin, "unlock", my_uid_str, 500, &res,
                                &elapsed, &calls);
    int rc2 = run_single_invoke(iface, plugin, "unlock,privileged", my_uid_str,
                                500, &res2, &elapsed2, &calls2);
    if (rc1 != 0 || res != kAuthorizationResultAllow || calls != 1 ||
        rc2 != 0 || res2 != kAuthorizationResultDeny || calls2 != 1) {
      fprintf(stderr,
              "FAIL [4 allow_once_replay]: #1(rc=%d res=%u calls=%d %lldms) #2(rc=%d res=%u calls=%d %lldms)\n",
              rc1, res, calls, (long long)elapsed, rc2, res2, calls2,
              (long long)elapsed2);
      failures++;
    } else {
      printf(
          "PASS [4 allow_once_replay]: #1 Allow(%lldms, calls=%d), #2 Replay Deny(%lldms, calls=%d)\n",
          (long long)elapsed, calls, (long long)elapsed2, calls2);
    }
    stop_mock_server(srv);
  }

  /* Scenario 5: MechanismDeactivate mid-flight -> safe exit, DidDeactivate once, no late SetResult */
  srv = spawn_mock_server(good_server, sock_path, "hang", 1);
  if (srv < 0) {
    fprintf(stderr, "FAIL [5 deactivate]: could not spawn hanging server\n");
    failures++;
  } else {
    engine_reset();
    AuthorizationMechanismRef mech = NULL;
    OSStatus st = iface->MechanismCreate(plugin, (AuthorizationEngineRef)&g_engine,
                                         "unlock", &mech);
    if (st != errAuthorizationSuccess || !mech) {
      fprintf(stderr, "FAIL [5 deactivate]: MechanismCreate failed\n");
      failures++;
    } else {
      int64_t start = now_mono_ms();
      st = iface->MechanismInvoke(mech);
      sleep_ms(40);
      int64_t deact_start = now_mono_ms();
      OSStatus dst = iface->MechanismDeactivate(mech);
      int64_t deact_at = 0;
      int deact_calls = 0;
      bool got_deact = wait_for_deactivate(300, &deact_at, &deact_calls);
      /* Wait past watchdog timeout to verify zero late SetResult callback. */
      sleep_ms(320);
      iface->MechanismDestroy(mech);

      pthread_mutex_lock(&g_engine.mu);
      int sr_calls = g_engine.set_result_calls;
      bool sr_after = g_engine.set_result_after_deactivate;
      pthread_mutex_unlock(&g_engine.mu);

      if (st != errAuthorizationSuccess || dst != errAuthorizationSuccess ||
          !got_deact || deact_calls != 1 || sr_after || sr_calls != 0) {
        fprintf(stderr,
                "FAIL [5 deactivate]: got=%d deact_calls=%d sr_calls=%d sr_after=%d\n",
                got_deact, deact_calls, sr_calls, sr_after);
        failures++;
      } else {
        printf(
            "PASS [5 deactivate]: DidDeactivate in %lldms (total %lldms), no late SetResult, no crash\n",
            (long long)(deact_at - deact_start),
            (long long)(deact_at - start));
      }
    }
    stop_mock_server(srv);
  }

  /* Bonus 6: Symlink policy rejected */
  char real_policy[256];
  char link_policy[256];
  snprintf(real_policy, sizeof(real_policy), "%s/real-policy.plist", work_dir);
  snprintf(link_policy, sizeof(link_policy), "%s/link-policy.plist", work_dir);
  write_policy(real_policy, sock_path, me, good_req_xml, 0644);
  unlink(link_policy);
  symlink(real_policy, link_policy);
  cfg_fn(link_policy, me);
  if (run_single_invoke(iface, plugin, "unlock", my_uid_str, 500, &res,
                        &elapsed, &calls) != 0 ||
      res != kAuthorizationResultDeny || calls != 1) {
    fprintf(stderr, "FAIL [6 symlink_policy]: res=%u calls=%d\n", res, calls);
    failures++;
  } else {
    printf("PASS [6 symlink_policy]: Deny in %lldms\n", (long long)elapsed);
  }

  /* Bonus 7: Group/other writable policy rejected */
  cfg_fn(policy_path, me);
  write_policy(policy_path, sock_path, me, good_req_xml, 0666);
  if (run_single_invoke(iface, plugin, "unlock", my_uid_str, 500, &res,
                        &elapsed, &calls) != 0 ||
      res != kAuthorizationResultDeny || calls != 1) {
    fprintf(stderr, "FAIL [7 writable_policy]: res=%u calls=%d\n", res, calls);
    failures++;
  } else {
    printf("PASS [7 writable_policy]: Deny in %lldms\n", (long long)elapsed);
  }
  chmod(policy_path, 0644);

  /* Bonus 8: Bad nonce / expired / oversized responses rejected */
  const char *bad_modes[3] = { "bad_nonce", "expired", "oversized" };
  for (int i = 0; i < 3; i++) {
    srv = spawn_mock_server(good_server, sock_path, bad_modes[i], 1);
    if (srv < 0) {
      fprintf(stderr, "FAIL [8 %s]: spawn failed\n", bad_modes[i]);
      failures++;
      continue;
    }
    if (run_single_invoke(iface, plugin, "unlock", my_uid_str, 500, &res,
                          &elapsed, &calls) != 0 ||
        res != kAuthorizationResultDeny || calls != 1) {
      fprintf(stderr, "FAIL [8 %s]: res=%u calls=%d\n", bad_modes[i], res, calls);
      failures++;
    } else {
      printf("PASS [8 %s]: Deny in %lldms\n", bad_modes[i], (long long)elapsed);
    }
    stop_mock_server(srv);
  }

  /* Bonus 9: Context UID mismatch rejected */
  srv = spawn_mock_server(good_server, sock_path, "always_allow", 1);
  if (srv >= 0) {
    if (run_single_invoke(iface, plugin, "unlock", "999999", 500, &res,
                          &elapsed, &calls) != 0 ||
        res != kAuthorizationResultDeny || calls != 1) {
      fprintf(stderr, "FAIL [9 uid_mismatch]: res=%u calls=%d\n", res, calls);
      failures++;
    } else {
      printf("PASS [9 uid_mismatch]: Deny in %lldms\n", (long long)elapsed);
    }
    stop_mock_server(srv);
  }

  cfg_fn(NULL, 0);
  iface->PluginDestroy(plugin);
  dlclose(handle);
  pthread_cond_destroy(&g_engine.cv);
  pthread_mutex_destroy(&g_engine.mu);

  if (failures > 0) {
    fprintf(stderr, "FAILED: %d scenario(s) failed\n", failures);
    return 1;
  }
  printf("ALL ISOLATED PLUGIN TESTS PASSED\n");
  return 0;
}

#endif /* MOCK_SERVER_ONLY */
