#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <unistd.h>

// Only interrupt the occupancy scanner spawned by the test-owned Desktop. Other system
// scanners and update verification subprocesses must continue running normally.
int main(int argc, char **argv) {
  char *end;
  long parent = argc == 2 ? strtol(argv[1], &end, 10) : 0;
  if (parent <= 1 || parent > INT_MAX || *end != '\0') return 2;
  printf("{\"ready\":true}\n");
  fflush(stdout);
  while (kill((pid_t)parent, 0) == 0) {
    pid_t children[256];
    int capacity = (int)(sizeof children / sizeof children[0]);
    int count = proc_listchildpids((pid_t)parent, children, sizeof children);
    if (count < 0 || count == capacity) return 1;
    for (int i = 0; i < count; i++) {
      pid_t pid = children[i];
      char path[PROC_PIDPATHINFO_MAXSIZE];
      struct proc_bsdinfo info;
      if (pid <= 1 || proc_pidpath(pid, path, sizeof path) <= 0 ||
          strcmp(path, "/usr/sbin/lsof") != 0 ||
          proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != sizeof info ||
          info.pbi_ppid != (unsigned int)parent)
        continue;
      if (kill(pid, SIGKILL) == 0) {
        printf("{\"scannerPid\":%d,\"parentPid\":%ld,\"executable\":\"%s\"}\n", pid, parent, path);
        fflush(stdout);
        return 0;
      }
      if (errno != ESRCH) return 1;
    }
    usleep(1000);
  }
  return 1;
}
