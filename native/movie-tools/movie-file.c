/* SPDX-License-Identifier: MIT */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <wchar.h>
#include "nexus_catalog.h"

int nx_movie_supported(const struct nx_reader *);
static int read_at(void *ctx, uint64_t at, void *dst, size_t len) {
    FILE *file = ctx;
    return _fseeki64(file, at, SEEK_SET) || fread(dst, 1, len, file) != len;
}
int wmain(int argc, wchar_t **argv) {
    if (argc == 3 && !wcscmp(argv[1], L"probe")) {
        FILE *file = _wfopen(argv[2], L"rb");
        if (!file || _fseeki64(file, 0, SEEK_END)) return 2;
        __int64 size = _ftelli64(file);
        struct nx_reader reader = {file, (uint64_t)size, read_at};
        int ok = size > 0 && nx_movie_supported(&reader);
        fclose(file);
        puts(ok ? "supported" : "unsupported");
        return 0;
    }
    if (argc == 3 && !wcscmp(argv[1], L"volume")) {
        wchar_t root[MAX_PATH], fs[MAX_PATH];
        DWORD serial;
        if (!GetVolumePathNameW(argv[2], root, MAX_PATH) || _wcsicmp(root, argv[2]) ||
            !GetVolumeInformationW(root, NULL, 0, &serial, NULL, NULL, fs, MAX_PATH) ||
            _wcsicmp(fs, L"exFAT")) {
            fputs("Select the root of the mounted Nexus exFAT game volume.", stderr);
            return 1;
        }
        printf("%08lx\n", serial);
        return 0;
    }
    if (argc == 4 && !wcscmp(argv[1], L"publish")) {
        /* A same-volume rename. No overwrite and no fallback to a partial copy. */
        if (MoveFileExW(argv[2], argv[3], MOVEFILE_WRITE_THROUGH)) return 0;
        fprintf(stderr, "Could not publish movie (Windows error %lu).", GetLastError());
        return 1;
    }
    return 2;
}
