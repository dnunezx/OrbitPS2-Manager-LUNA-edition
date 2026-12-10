// SPDX-License-Identifier: MIT
using System;
using System.IO;

namespace NexusInstall {
    // Boot regions and the standard upcase table come from the verified release template.
    // See https://learn.microsoft.com/en-us/windows/win32/fileio/exfat-specification
    public static class ExfatFormat {
        const int Sector = DiskGeometry.SectorBytes;
        const int BootRegion = 12 * Sector;

        static void Put32(byte[] data, int at, uint value) { Array.Copy(BitConverter.GetBytes(value), 0, data, at, 4); }
        static void Put64(byte[] data, int at, ulong value) { Array.Copy(BitConverter.GetBytes(value), 0, data, at, 8); }
        static int RoundUp(long value, int unit) { return checked((int)((value + unit - 1) / unit)); }
        static byte[] Read(Stream input, long at, int count) {
            if (at < 0 || at > input.Length - count) throw new IOException("The exFAT template is incomplete.");
            byte[] data = new byte[count];
            input.Position = at;
            for (int read = 0; read < count;) {
                int n = input.Read(data, read, count - read);
                if (n == 0) throw new EndOfStreamException("Short exFAT template read.");
                read += n;
            }
            return data;
        }

        static uint Checksum(byte[] data, int bytes, bool boot) {
            uint sum = 0;
            for (int i = 0; i < bytes; ++i)
                if (!boot || (i != 106 && i != 107 && i != 112)) sum = unchecked(((sum >> 1) | (sum << 31)) + data[i]);
            return sum;
        }

        public static byte[] CreateMetadata(Stream template, long diskBytes, uint serial) {
            if (!DiskGeometry.Supports(diskBytes) || serial == 0) throw new ArgumentException("Unsupported fresh disk geometry or volume serial.");
            byte[] boot = Read(template, 0, BootRegion);
            int templateCluster = Sector << boot[109];
            long templateHeap = BitConverter.ToUInt32(boot, 88) * (long)Sector;
            uint templateRoot = BitConverter.ToUInt32(boot, 96);
            uint fatOffset = BitConverter.ToUInt32(boot, 80);
            if (boot[108] != 9 || boot[109] != 6 || boot[110] != 1 || fatOffset != 2048 || templateRoot < 2 ||
                BitConverter.ToUInt32(boot, BootRegion - Sector) != Checksum(boot, BootRegion - Sector, true))
                throw new IOException("The exFAT template boot region differs from the supported format.");
            byte[] entries = Read(template, templateHeap + (templateRoot - 2) * (long)templateCluster, templateCluster);
            int upcaseEntry = 0;
            while (upcaseEntry < entries.Length && entries[upcaseEntry] != 0x82 && entries[upcaseEntry] != 0) upcaseEntry += 32;
            if (upcaseEntry == entries.Length || entries[upcaseEntry] != 0x82 ||
                BitConverter.ToUInt64(entries, upcaseEntry + 24) != 5836 || BitConverter.ToUInt32(entries, upcaseEntry + 20) < 2)
                throw new IOException("The exFAT template lacks the standard upcase table.");
            byte[] upcase = Read(template, templateHeap + (BitConverter.ToUInt32(entries, upcaseEntry + 20) - 2) * (long)templateCluster, 5836);
            if (Checksum(upcase, upcase.Length, false) != 0xe619d30d) throw new IOException("The exFAT upcase checksum differs.");

            uint sectors = checked((uint)((diskBytes - DiskGeometry.GameOffset) / Sector));
            int clusterShift = diskBytes <= 256L * 1024 * 1024 * 1024 ? 6 : 8;
            int clusterSectors = 1 << clusterShift, clusterBytes = clusterSectors * Sector;
            // Size the FAT for an upper bound, then align the heap and use its actual cluster count.
            int fatSectors = RoundUp(((long)sectors / clusterSectors + 2) * 4, Sector);
            int heap = RoundUp(fatOffset + fatSectors, clusterSectors) * clusterSectors;
            int clusters = checked((int)((sectors - heap) / clusterSectors));
            int bitmapBytes = RoundUp(clusters, 8), bitmapClusters = RoundUp(bitmapBytes, clusterBytes);
            int upcaseCluster = 2 + bitmapClusters, rootCluster = upcaseCluster + 1;
            if (rootCluster - 1 > clusters) throw new IOException("The game volume cannot hold exFAT metadata.");
            int heapAt = heap * Sector, rootAt = heapAt + (rootCluster - 2) * clusterBytes;
            byte[] data = new byte[rootAt + clusterBytes];

            Put64(boot, 64, (ulong)(DiskGeometry.GameOffset / Sector));
            Put64(boot, 72, sectors);
            Put32(boot, 84, (uint)fatSectors);
            Put32(boot, 88, (uint)heap);
            Put32(boot, 92, (uint)clusters);
            Put32(boot, 96, (uint)rootCluster);
            Put32(boot, 100, serial);
            boot[106] = boot[107] = 0;
            boot[109] = (byte)clusterShift;
            boot[112] = (byte)((rootCluster - 1) * 100 / clusters);
            uint checksum = Checksum(boot, BootRegion - Sector, true);
            for (int at = BootRegion - Sector; at < BootRegion; at += 4) Put32(boot, at, checksum);
            Array.Copy(boot, 0, data, 0, BootRegion);
            Array.Copy(boot, 0, data, BootRegion, BootRegion);

            int fatAt = (int)fatOffset * Sector;
            Put32(data, fatAt, 0xfffffff8);
            Put32(data, fatAt + 4, 0xffffffff);
            for (int i = 2; i <= rootCluster; ++i) {
                Put32(data, fatAt + i * 4, i < upcaseCluster - 1 ? (uint)(i + 1) : 0xffffffff);
                data[heapAt + (i - 2) / 8] |= (byte)(1 << ((i - 2) % 8));
            }
            Array.Copy(upcase, 0, data, heapAt + bitmapClusters * clusterBytes, upcase.Length);
            data[rootAt] = 0x83;
            data[rootAt + 1] = 5;
            Array.Copy(System.Text.Encoding.Unicode.GetBytes("NEXUS"), 0, data, rootAt + 2, 10);
            data[rootAt + 32] = 0x81;
            Put32(data, rootAt + 52, 2);
            Put64(data, rootAt + 56, (ulong)bitmapBytes);
            data[rootAt + 64] = 0x82;
            Put32(data, rootAt + 68, 0xe619d30d);
            Put32(data, rootAt + 84, (uint)upcaseCluster);
            Put64(data, rootAt + 88, (ulong)upcase.Length);
            return data;
        }
    }
}
