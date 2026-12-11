// SPDX-License-Identifier: MIT
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using NexusInstall;

namespace NexusArchiveCapture {
    public static partial class Reader {
        const long GameOffset = DiskGeometry.GameOffset;

        static byte[] ReadAt(Stream input, long offset, int count) {
            byte[] data = new byte[count];
            input.Position = offset;
            int done = 0;
            while (done < count) {
                int n = input.Read(data, done, count - done);
                if (n <= 0) throw new IOException("Short update survey read.");
                done += n;
            }
            return data;
        }

        static uint Word(byte[] data, int offset) { return BitConverter.ToUInt32(data, offset); }

        static byte[] ApaHeader(Stream disk, uint lba) {
            if ((long)lba * 512 > SystemBytes - 1024) throw new IOException("APA header exceeds the captured system area.");
            byte[] header = ReadAt(disk, (long)lba * 512, 1024);
            uint sum = 0;
            for (int i = 4; i < 1024; i += 4) sum = unchecked(sum + Word(header, i));
            if (Encoding.ASCII.GetString(header, 4, 4) != "APA\0" || Word(header, 0) != sum || Word(header, 64) != lba)
                throw new IOException("An APA header or checksum is invalid.");
            return header;
        }

        public static string SurveySystem(Stream disk) {
            if (!disk.CanRead || !disk.CanSeek) throw new ArgumentException("A seekable read source is required.");
            byte[] root = ApaHeader(disk, 0);
            if (Encoding.ASCII.GetString(root, 16, 6) != "__mbr\0" || Encoding.ASCII.GetString(root, 224, 8) != "APAJ-A2\0" ||
                root[510] != 0x55 || root[511] != 0xaa || root[450] != 0x17 || root[466] != 0x17 || root[482] != 7 ||
                Word(root, 454) != 2048 || Word(root, 458) != 16775168 || Word(root, 470) != 16777216 || Word(root, 474) != 65536 ||
                Word(root, 486) * 512L != GameOffset || Word(root, 498) != 0 ||
                Word(root, 502) != 0 || Word(root, 506) != 0 || root[494] != 0 || root[495] != 0 || root[496] != 0 || root[497] != 0)
                throw new IOException("The drive does not have the supported Nexus hybrid layout.");
            DiskGeometry.GameBytes(root);
            var rows = new Dictionary<uint, byte[]>();
            uint current = 0, previous = 0;
            do {
                if (rows.Count >= 96 || rows.ContainsKey(current)) throw new IOException("Cyclic or excessive APA chain.");
                byte[] header = ApaHeader(disk, current);
                uint sectors = Word(header, 68);
                if (sectors < 262144 || (sectors & (sectors - 1)) != 0 || current % sectors != 0 ||
                    ((long)current + sectors) * 512 > SystemBytes || (current != 0 && Word(header, 12) != previous))
                    throw new IOException("APA allocation or links exceed the supported system layout.");
                foreach (var row in rows) {
                    if ((long)current < (long)row.Key + Word(row.Value, 68) && (long)row.Key < (long)current + sectors)
                        throw new IOException("Overlapping APA allocations.");
                }
                rows.Add(current, header);
                previous = current;
                current = Word(header, 8);
            } while (current != 0);
            if (Word(root, 12) != previous) throw new IOException("Invalid APA tail link.");
            foreach (var row in rows) {
                byte[] header = row.Value;
                uint subs = Word(header, 76);
                if (subs > 64 || ((header[74] & 1) != 0 && subs != 0)) throw new IOException("Invalid APA subpartition table.");
                for (int i = 0; i < subs; i++) {
                    uint start = Word(header, 512 + 8 * i), length = Word(header, 516 + 8 * i);
                    byte[] sub;
                    if (!rows.TryGetValue(start, out sub) || (sub[74] & 1) == 0 || Word(sub, 88) != row.Key || Word(sub, 68) != length)
                        throw new IOException("APA subpartition mapping differs.");
                    for (int j = 0; j < i; j++) if (Word(header, 512 + 8 * j) == start) throw new IOException("Duplicate APA subpartition.");
                }
                if ((header[74] & 1) != 0) {
                    byte[] main;
                    if (!rows.TryGetValue(Word(header, 88), out main) || (main[74] & 1) != 0) throw new IOException("Missing APA main partition.");
                    int found = 0;
                    for (int i = 0; i < Word(main, 76); i++) if (Word(main, 512 + 8 * i) == row.Key) found++;
                    if (found != 1) throw new IOException("Unreferenced APA subpartition.");
                }
            }
            return "Validated " + rows.Count + " APA headers and main/sub mappings within the 7 GiB system area.";
        }

        static string OpenedSerial(Microsoft.Win32.SafeHandles.SafeFileHandle handle) {
            IntPtr query = Marshal.AllocHGlobal(12);
            try {
                Marshal.Copy(new byte[12], 0, query, 12);
                byte[] data = new byte[4096];
                uint returned;
                if (!DeviceIoControl(handle, 0x002d1400, query, 12, data, (uint)data.Length, out returned, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if (returned < 36) throw new IOException("Incomplete device identity.");
                uint start = Word(data, 24);
                if (start < 36 || start >= returned) throw new IOException("Opened disk serial is missing.");
                int end = Array.IndexOf(data, (byte)0, (int)start, (int)(returned - start));
                if (end < 0) throw new IOException("Opened disk serial is incomplete.");
                return Encoding.ASCII.GetString(data, (int)start, end - (int)start).Trim();
            } finally { Marshal.FreeHGlobal(query); }
        }

        public static string SurveyInstalled(Stream disk, long diskBytes) {
            if (!DiskGeometry.Supports(diskBytes)) throw new IOException("Unsupported Nexus disk capacity.");
            string survey = SurveySystem(disk);
            long gameBytes = DiskGeometry.GameBytes(ReadAt(disk, 0, 1024));
            if (gameBytes > diskBytes - GameOffset) throw new IOException("The game partition extends beyond the selected disk.");
            byte[] boot = ReadAt(disk, GameOffset, 512);
            ulong sectors = BitConverter.ToUInt64(boot, 72);
            if (Encoding.ASCII.GetString(boot, 3, 8) != "EXFAT   " || boot[108] != 9 ||
                BitConverter.ToUInt16(boot, 510) != 0xaa55 || BitConverter.ToUInt64(boot, 64) != (ulong)(GameOffset / 512) ||
                sectors < 24 || sectors > (ulong)(gameBytes / 512))
                throw new IOException("The existing exFAT volume lies outside the declared game partition or has an invalid boot sector.");
            return survey + " Existing game partition: " + gameBytes + " bytes.";
        }

        public static string CaptureUpdate(int number, string serial, long diskBytes, string destination) {
            return ReadUpdate(number, serial, diskBytes, destination, true);
        }

        public static string InspectUpdate(int number, string serial, long diskBytes, string reportPath) {
            return ReadUpdate(number, serial, diskBytes, reportPath, false);
        }

        static string ReadUpdate(int number, string serial, long diskBytes, string destination, bool backup) {
            if (number < 0 || string.IsNullOrWhiteSpace(serial) || !DiskGeometry.Supports(diskBytes)) throw new ArgumentException("Select an identified drive with a supported capacity.");
            using (var handle = CreateFile(@"\\.\PhysicalDrive" + number, 0x80000000, 3, IntPtr.Zero, 3, 0x80000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                byte[] id = Query(handle, 0x002d1080, 12), length = Query(handle, 0x0007405c, 8);
                byte[] geometry = Query(handle, 0x00070000, 24), attributes = Query(handle, 0x000700f0, 16);
                if (Word(id, 0) != 7 || Word(id, 4) != number || BitConverter.ToInt64(length, 0) != diskBytes || Word(geometry, 20) != 512 ||
                    (BitConverter.ToUInt64(attributes, 8) & 1) == 0 || !string.Equals(OpenedSerial(handle), serial, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("Opened disk identity, geometry or offline state changed.");
                using (var disk = new FileStream(handle, FileAccess.Read, 1, false)) {
                    string survey = SurveyInstalled(disk, diskBytes);
                    File.WriteAllText(Path.Combine(Path.GetDirectoryName(destination), "survey.txt"), survey);
                    return backup ? CaptureCompressedStream(disk, SystemBytes, destination) : survey;
                }
            }
        }
    }
}
