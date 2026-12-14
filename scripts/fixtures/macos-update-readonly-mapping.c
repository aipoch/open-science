#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

// Keep only a read-only mapping after opening the file. A line on stdin asks
// the holder to read every byte again, even after the bundle path is replaced.
static void report(const volatile unsigned char *mapping, size_t size) {
  uint64_t hash = UINT64_C(14695981039346656037);
  for (size_t offset = 0; offset < size; offset++) {
    hash ^= mapping[offset];
    hash *= UINT64_C(1099511628211);
  }
  printf("{\"pid\":%d,\"size\":%zu,\"fnv1a64\":\"%016" PRIx64 "\"}\n",
         getpid(), size, hash);
  fflush(stdout);
}

int main(int argc, char **argv) {
  if (argc != 2) {
    fprintf(stderr, "Usage: %s <bundle resource>\n", argv[0]);
    return 2;
  }
  int fd = open(argv[1], O_RDONLY | O_NOFOLLOW);
  if (fd < 0) {
    perror("open");
    return 1;
  }
  struct stat file;
  if (fstat(fd, &file) != 0 || !S_ISREG(file.st_mode) || file.st_size <= 0 ||
      (uintmax_t)file.st_size > SIZE_MAX) {
    fprintf(stderr, "Expected a nonempty regular resource\n");
    close(fd);
    return 1;
  }
  size_t size = (size_t)file.st_size;
  void *mapping = mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0);
  if (mapping == MAP_FAILED) {
    perror("mmap");
    close(fd);
    return 1;
  }
  close(fd);
  report(mapping, size);
  int input;
  while ((input = getchar()) != EOF) {
    if (input == '\n') report(mapping, size);
  }
  return munmap(mapping, size) != 0;
}
