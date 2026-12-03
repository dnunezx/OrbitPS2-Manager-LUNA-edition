// SPDX-License-Identifier: MIT
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace NexusInstall {
    public static partial class Writer {
        public const long HybridSystemBytes = 7L * 1024 * 1024 * 1024;
        public const long HybridGameOffset = DiskGeometry.GameOffset;
        const int TemplateMetadataBytes = 20578304;

        static void RequireZero(Stream disk, long offset, byte[] sample) {
            disk.Position = offset;
            ReadExactly(disk, sample);
            foreach (byte value in sample)
                if (value != 0) throw new IOException("The beginning or end of the target has existing data.");
        }

        static string StorageSerial(SafeFileHandle handle) {
            const uint propertyQuery = 0x002d1400;
            byte[] descriptor = new byte[4096];
            IntPtr input = Marshal.AllocHGlobal(12);
            try {
                Marshal.Copy(new byte[12], 0, input, 12);
                uint returned;
                if (!DeviceIoControl(handle, propertyQuery, input, 12, descriptor, (uint)descriptor.Length, out returned, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if (returned < 36) throw new IOException("Storage descriptor is incomplete.");
                uint offset = BitConverter.ToUInt32(descriptor, 24);
                if (offset < 36 || offset >= returned) throw new IOException("The opened device has no readable serial.");
                int end = Array.IndexOf(descriptor, (byte)0, (int)offset, (int)(returned - offset));
                if (end < 0) throw new IOException("The opened device serial is incomplete.");
                return Encoding.ASCII.GetString(descriptor, (int)offset, end - (int)offset).Trim();
            } finally { Marshal.FreeHGlobal(input); }
        }

        static void ValidateHybridInputs(Stream system, Stream metadata, string imagePin, string metadataPin, string folder) {
            if (system.Length != HybridSystemBytes || metadata.Length != TemplateMetadataBytes)
                throw new IOException("Unexpected Nexus package size.");
            Stage(folder, "Verifying the Nexus image and exFAT metadata");
            system.Position = 0;
            metadata.Position = 0;
            long total=HybridSystemBytes+TemplateMetadataBytes;
            if (HashProgress(system, HybridSystemBytes,"image",0,total) != imagePin || HashProgress(metadata, TemplateMetadataBytes,"image",HybridSystemBytes,total) != metadataPin)
                throw new IOException("The Nexus package checksum differs.");
        }

        public static void VerifyBlankPackage(string imagePath, string imagePin, string metadataPath, string metadataPin, string folder) {
            using (var system = File.OpenRead(imagePath))
            using (var metadata = File.OpenRead(metadataPath))
                ValidateHybridInputs(system, metadata, imagePin, metadataPin, folder);
        }

        // Uses the same region order for a disposable test stream and the raw disk.
        public static Result WriteBlankHybrid(Stream system, Stream metadata, Stream disk, Action flush, long diskBytes,
                                              string imagePin, string metadataPin, string folder) {
            return WriteHybrid(system, metadata, disk, flush, diskBytes, imagePin, metadataPin, folder, false, null);
        }

        public static Result WriteFreshHybrid(Stream system, Stream metadata, Stream disk, Action flush, long diskBytes,
                                              string imagePin, string metadataPin, string folder) {
            return WriteFreshHybrid(system, metadata, disk, flush, diskBytes, imagePin, metadataPin, folder, null);
        }

        public static Result WriteFreshHybrid(Stream system, Stream metadata, Stream disk, Action flush, long diskBytes,
                                              string imagePin, string metadataPin, string folder, Action<Stream> verifyRequired) {
            return WriteHybrid(system, metadata, disk, flush, diskBytes, imagePin, metadataPin, folder, true, verifyRequired);
        }

        static void ClearRegion(Stream disk, long offset, long bytes, byte[] zero,long before,long total) {
            long length=bytes;
            disk.Position = offset;
            while (bytes > 0) {
                int count = (int)Math.Min(bytes, zero.Length);
                disk.Write(zero, 0, count);
                bytes -= count;
                Progress.Report("formatting",before+length-bytes,total,"Preparing the Nexus reservation…");
            }
        }

        static Result WriteHybrid(Stream system, Stream metadata, Stream disk, Action flush, long diskBytes,
                                  string imagePin, string metadataPin, string folder, bool fresh, Action<Stream> verifyRequired) {
            if (!DiskGeometry.Supports(diskBytes)) throw new IOException("The target capacity is outside the supported Nexus range.");
            ValidateHybridInputs(system, metadata, imagePin, metadataPin, folder);
            if (verifyRequired != null) verifyRequired(system);
            byte[] root = new byte[1024];
            system.Position = 0;
            ReadExactly(system, root);
            if (Encoding.ASCII.GetString(root, 4, 4) != "APA\0" || Encoding.ASCII.GetString(root, 224, 8) != "APAJ-A2\0" ||
                root[482] != 7 || BitConverter.ToUInt32(root, 486) * 512L != HybridGameOffset)
                throw new IOException("The source MBR does not match this disk layout.");
            DiskGeometry.GameBytes(root);
            Array.Copy(BitConverter.GetBytes((uint)((diskBytes - HybridGameOffset) / DiskGeometry.SectorBytes)), 0, root, 490, 4);
            // Assign a per-disk Windows signature, conserving the pinned APA boot fields.
            byte[] signature = Guid.NewGuid().ToByteArray();
            Array.Copy(signature, 0, root, 440, 4);
            if (BitConverter.ToUInt32(root, 440) == 0) root[440] = 1;
            uint volumeSerial = BitConverter.ToUInt32(signature, 4);
            byte[] gameMetadata = ExfatFormat.CreateMetadata(metadata, diskBytes, volumeSerial == 0 ? 1u : volumeSerial);
            string formattedHash;
            using (var sha256 = System.Security.Cryptography.SHA256.Create())
                formattedHash = BitConverter.ToString(sha256.ComputeHash(gameMetadata)).Replace("-", "").ToLowerInvariant();
            uint checksum = 0;
            for (int at = 4; at < root.Length; at += 4) checksum = unchecked(checksum + BitConverter.ToUInt32(root, at));
            Array.Copy(BitConverter.GetBytes(checksum), root, 4);

            byte[] sample = new byte[1024 * 1024];
            if (!fresh) {
                RequireZero(disk, 0, sample);
                RequireZero(disk, diskBytes - sample.Length, sample);
            }
            Stage(folder, "Creating the fresh exFAT game volume");
            File.WriteAllText(Path.Combine(folder, "image-write-started.flag"), DateTime.UtcNow.ToString("o"));
            disk.Position = HybridGameOffset;
            long formatTotal=gameMetadata.Length+(fresh?HybridGameOffset-HybridSystemBytes+sample.Length:0);
            using (var formatted = new MemoryStream(gameMetadata, false))
                CopyProgress(formatted,disk,gameMetadata.Length,"formatting",0,formatTotal);
            if (fresh) {
                // Reinitialize the system reservation and discard any old backup GPT.
                ClearRegion(disk, HybridSystemBytes, HybridGameOffset - HybridSystemBytes, sample,gameMetadata.Length,formatTotal);
                ClearRegion(disk, diskBytes - sample.Length, sample.Length, sample,formatTotal-sample.Length,formatTotal);
            }
            flush();
            if (fresh) {
                for (long at = HybridSystemBytes; at < HybridGameOffset; at += sample.Length) { RequireZero(disk, at, sample);Progress.Report("verify-format",at-HybridSystemBytes+sample.Length,formatTotal,"Checking the new filesystem layout…"); }
                RequireZero(disk, diskBytes - sample.Length, sample);
            }
            disk.Position = HybridGameOffset;
            if (HashProgress(disk, gameMetadata.Length,"verify-format",formatTotal-gameMetadata.Length,formatTotal) != formattedHash) throw new IOException("exFAT readback differs.");

            Stage(folder, "Writing the Nexus system area");
            system.Position = root.Length;
            disk.Position = root.Length;
            CopyProgress(system,disk,HybridSystemBytes-root.Length,"writing",0,HybridSystemBytes-root.Length);
            flush();
            Stage(folder, "Verifying the system body before publishing the MBR");
            disk.Position = root.Length;
            system.Position = root.Length;
            long body=HybridSystemBytes-root.Length;
            if (HashProgress(disk,body,"verifying",0,body*2) != HashProgress(system,body,"verifying",body,body*2))
                throw new IOException("The system area readback differs.");

            Stage(folder, "Publishing and verifying the hybrid MBR");
            Progress.Report("publishing",0,0,"Publishing the boot layout and flushing the drive…");
            disk.Position = 0;
            disk.Write(root, 0, root.Length);
            flush();
            disk.Position = 0;
            byte[] actual = new byte[root.Length];
            ReadExactly(disk, actual);
            for (int i = 0; i < root.Length; i++)
                if (root[i] != actual[i]) throw new IOException("The hybrid MBR readback differs.");
            disk.Position = 0;
            string sha = HashProgress(disk, HybridSystemBytes,"final-readback",0,HybridSystemBytes);
            if (verifyRequired != null) {
                Stage(folder, "Verifying the required files on the installed disk");
                Progress.Report("verifying-components",0,0,"Checking required Nexus files…");
                verifyRequired(new DeviceView(disk, diskBytes));
            }
            Stage(folder, "System, MBR and game volume verified. The drive remains offline.");
            return new Result { ReadbackSha256 = sha, ImageBytes = HybridSystemBytes, DiskBytes = diskBytes,
                                FlushCompleted = true, OldGptTailCleared = fresh, RequiredComponentsVerified = verifyRequired != null };
        }

        public static Result InstallFreshHybrid(int number, string serial, long expectedBytes, string imagePath, string imagePin,
                                                string metadataPath, string metadataPin, string folder) {
            return InstallFreshHybrid(number, serial, expectedBytes, imagePath, imagePin, metadataPath, metadataPin, folder, null);
        }

        public static Result InstallFreshHybrid(int number, string serial, long expectedBytes, string imagePath, string imagePin,
                                                string metadataPath, string metadataPin, string folder, Action<Stream> verifyRequired) {
            if (number < 0 || string.IsNullOrWhiteSpace(serial) || !DiskGeometry.Supports(expectedBytes)) throw new ArgumentException("Invalid physical identity or capacity.");
            string physical = @"\\.\PhysicalDrive" + number;
            using (var system = File.OpenRead(imagePath))
            using (var metadata = File.OpenRead(metadataPath))
            using (var handle = CreateFile(physical, 0xc0000000, 3, IntPtr.Zero, 3, 0x80000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                byte[] id = Query(handle, 0x002d1080, 12), length = Query(handle, 0x0007405c, 8);
                byte[] geometry = Query(handle, 0x00070000, 24), attributes = Query(handle, 0x000700f0, 16);
                if (BitConverter.ToUInt32(id, 0) != 7 || BitConverter.ToUInt32(id, 4) != number ||
                    BitConverter.ToInt64(length, 0) != expectedBytes || BitConverter.ToUInt32(geometry, 20) != DiskGeometry.SectorBytes ||
                    (BitConverter.ToUInt64(attributes, 8) & 3) != 1 ||
                    !string.Equals(StorageSerial(handle), serial, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("Opened disk identity, geometry or offline state differs.");
                using (var disk = new FileStream(handle, FileAccess.ReadWrite, DeviceStreamBufferBytes, false))
                    return WriteFreshHybrid(system, metadata, disk, () => disk.Flush(true), expectedBytes, imagePin, metadataPin, folder, verifyRequired);
            }
        }
    }
}
