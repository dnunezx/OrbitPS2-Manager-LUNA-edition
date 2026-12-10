// SPDX-License-Identifier: MIT
using System;
using System.IO;

namespace NexusInstall {
    public static class DiskGeometry {
        public const int SectorBytes = 512;
        public const long GameOffset = 8L * 1024 * 1024 * 1024 + 32L * 1024 * 1024;
        public const long MinDiskBytes = GameOffset + 64L * 1024 * 1024;
        public const long MaxDiskBytes = 0xfffffffeL * SectorBytes;

        public static bool Supports(long bytes) {
            return bytes >= MinDiskBytes && bytes <= MaxDiskBytes && bytes % SectorBytes == 0;
        }

        public static long GameBytes(byte[] root) {
            long bytes = BitConverter.ToUInt32(root, 490) * (long)SectorBytes;
            if (!Supports(GameOffset + bytes)) throw new IOException("The Nexus game partition size is outside the supported range.");
            return bytes;
        }
    }
}
