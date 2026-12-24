#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

static int matches(int parent, const char *name, int pinned) {
    struct stat actual, expected;
    return fstatat(parent, name, &actual, AT_SYMLINK_NOFOLLOW) == 0 &&
           fstat(pinned, &expected) == 0 && S_ISDIR(actual.st_mode) &&
           actual.st_dev == expected.st_dev && actual.st_ino == expected.st_ino;
}

int main(int argc, char **argv) {
    if (argc != 3 || strchr(argv[1], '/') || !strcmp(argv[1], ".") ||
        !strcmp(argv[1], "..")) return 1;
    unsigned flags;
    if (!strcmp(argv[2], "new")) flags = RENAME_NOREPLACE;
    else if (!strcmp(argv[2], "replace")) flags = RENAME_EXCHANGE;
    else return 1;

    if (!matches(3, argv[1], 5) ||
        (flags == RENAME_EXCHANGE && !matches(4, argv[1], 6))) return 2;
    if (renameat2(3, argv[1], 4, argv[1], flags) != 0)
        return errno == EEXIST || errno == ENOENT ? 2 : 1;
    if (!matches(4, argv[1], 5) ||
        (flags == RENAME_EXCHANGE && !matches(3, argv[1], 6))) return 3;
    return 0;
}
