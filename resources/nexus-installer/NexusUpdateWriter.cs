// SPDX-License-Identifier: MIT
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace NexusUpdate {
    public sealed class Plan {
        public List<Change> Changes;
        public string[] UpdatedFiles;
        public string[] RemovedFiles;
        public long RuntimeOffset;
        public bool KernelUpdated;
        internal string KernelSha256;
        public long ChangedBytes { get { return Changes.Count * 4096L; } }
    }
    public static class Engine {
        public const long Dashboard = 4836032512L, DashboardBytes = 532676608L;
        public const long Runtime = 7113539584L, RuntimeBytes = 134217728L;
        public const long SystemBytes = 7516192768L;
        const long BootPartition = 268435456L;
        const long BootPfsStart = BootPartition + 4096;
        const long BootPfsEnd = 536870912L;
        const string LegacyBootPfs = "b1a6a16f87af43b6c739008e9c44adc4b3f3107572a4132ccb595e726fed0b8d";
        const string Lba48BootPfs = "dbab6dc8f4bd68995b7f5d1df5a19ca4db2d3e345a666007ab92773f70c5ff4b";
        const string Lba48PadBootPfs = "c2c0be9701b03c481fbf34f58390e5430ccbf83814694668b9f29f0acca8764e";
        const string Lba48QuietBootPfs = "959fa333cf28e6e47e69cd8e43446788713497f9ba6ea93c778777d62faca13b";
        const string Lba48Kernel = "760c853e308cb3c2c8510b9e1ac3c6112223475ae077c2f2fa307fa9da108fb2";
        const string Lba48PadKernel = "692dbd6b41e1cab40cf18a4ced4620af04ebf11400c3e5d41eda474f01a9e5a1";
        const string Lba48QuietKernel = "0d1aac649adb6fcf609e4b5bdfafff1103176cce8861d42a8998a36d7211b3bd";
        const int PadInstructionOffset = 1222936;
        const int ConsoleInstructionOffset = 1117768;
        // Preview-only fixtures already excluded by prepare_hdd_package.py.
        // Pin the shipped bytes to evidence/nexus-combined-v01.json so a modified
        // backing image (which might contain saves) is never retired.
        static readonly Dictionary<string, string> ObsoletePreviewFiles = new Dictionary<string, string>(StringComparer.Ordinal) {
            { "/bn/nexus/vmc/create-preview.cap", "032c301ff02b8104cb1ae166dba13620b65f8d6db1c92253e44ad29c45c43045" },
            { "/bn/nexus/vmc/vmc-test.exfat", "3c3e6e82769a761a2916be19aa4e85e99b28d4a1f54aef1ba288e5027d936ff7" }
        };
        static uint U32(byte[] data, int at) { return BitConverter.ToUInt32(data, at); }
        static string Name(byte[] h) { return Encoding.ASCII.GetString(h, 16, 32).TrimEnd('\0'); }
        static string Hash(byte[] data) { using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(data)).Replace("-", "").ToLowerInvariant(); }
        static string HashRegion(Overlay store, long start, int count) { return Hash(store.Read(start, count)); }
        static void Set32(byte[] data, int at, uint value) { Array.Copy(BitConverter.GetBytes(value), 0, data, at, 4); }
        static void Checksum(byte[] data) { uint sum = 0; for (int i = 4; i < 1024; i += 4) sum = unchecked(sum + U32(data, i)); Set32(data, 0, sum); }
        static Dictionary<long, byte[]> Headers(Overlay disk) {
            var rows = new Dictionary<long, byte[]>(); long at = 0;
            do { byte[] h = disk.Read(at, 1024); rows.Add(at, h); at = U32(h, 8) * 512L; } while (at != 0);
            return rows;
        }
        // Existing user state is never replaced by a release default. New defaults
        // are installed only when the path does not yet exist.
        public static bool UserState(string path) {
            return path.StartsWith("/bn/nexus/appearance/state/", StringComparison.Ordinal) ||
                path.StartsWith("/bn/nexus/game-settings/", StringComparison.Ordinal) ||
                path.StartsWith("/bn/nexus/jackets/", StringComparison.Ordinal) ||
                path.StartsWith("/bn/nexus-v05/", StringComparison.Ordinal) ||
                path == "/bn/nexus/logo/static-selected" ||
                (path.StartsWith("/bn/nexus/library/", StringComparison.Ordinal) &&
                 path != "/bn/nexus/library/worker" && path != "/bn/nexus/library/capabilities" &&
                 path != "/bn/nexus/library/ps1/worker" && path != "/bn/nexus/library/ps1/frame.png") ||
                (path.StartsWith("/bn/nexus/vmc/", StringComparison.Ordinal) &&
                 path != "/bn/nexus/vmc/nexus-vmc-worker" && path != "/bn/nexus/vmc/nexus-vmc-cache-worker" &&
                 path != "/bn/nexus/vmc/nexus-vmc-create" && path != "/bn/nexus/vmc/damaged-icon.cache" && path != "/bn/nexus/vmc/blank64.blocks");
        }
        static bool Managed(string path) {
            return path == "/bn/bn" || path == "/bn/modules/player.so" || path == "/bn/data/tex/psbblogo.tm2" ||
                path.StartsWith("/bn/script/", StringComparison.Ordinal) || path.StartsWith("/bn/nexus/", StringComparison.Ordinal);
        }
        static string Signature(Ext2 fs, Entry node) { return node.Mode + ":" + fs.ContentSha256(node); }
        static string BootPfsHash(Stream disk) {
            const long bytes = BootPfsEnd - BootPfsStart;
            disk.Position = BootPfsStart;
            return NexusInstall.Writer.HashProgress(disk, bytes, null, 0, bytes);
        }
        // PFS v3 disk structures from PS2SDK libpfs.h at 0f8c56505148.
        // The Nexus boot volume uses a single APA extent and direct inodes for these three paths.
        sealed class BootPfs {
            const int SuperOffset = 8192 * 512;
            const int DirectoryMode = 0x1000, FileMode = 0x2000;
            const int KernelBytes = 2526372;
            readonly Overlay disk;
            readonly uint zoneSize, rootZone;

            public BootPfs(Overlay disk) {
                this.disk = disk;
                byte[] apa = disk.Read(BootPartition, 1024);
                byte[] super = disk.Read(BootPartition + SuperOffset, 40);
                if (Name(apa) != "__system" || U32(apa, 64) * 512L != BootPartition ||
                    U32(apa, 68) * 512L != BootPfsEnd - BootPartition || U32(apa, 76) != 0 ||
                    U32(super, 0) != 0x50465300 || U32(super, 4) != 3 || U32(super, 20) != 0 ||
                    BitConverter.ToUInt16(super, 36) != 0 || BitConverter.ToUInt16(super, 38) != 1)
                    throw new InvalidDataException("Unsupported boot PFS layout.");
                zoneSize = U32(super, 16);
                rootZone = U32(super, 32);
                if (zoneSize < 2048 || zoneSize > 131072 || (zoneSize & (zoneSize - 1)) != 0)
                    throw new InvalidDataException("Invalid boot PFS zone size.");
            }

            long Extent(uint number, uint count) {
                long offset = (long)number * zoneSize;
                if (offset <= SuperOffset || count == 0 || offset + (long)count * zoneSize > BootPfsEnd - BootPartition)
                    throw new InvalidDataException("Boot PFS extent is outside the partition.");
                return BootPartition + offset;
            }

            byte[] ReadNode(uint zone, int mode, int maxBytes, int locateAt, out long diskAt) {
                byte[] inode = disk.Read(Extent(zone, 1), 1024);
                uint checksum = 0;
                for (int i = 4; i < inode.Length; i += 4) checksum = unchecked(checksum + U32(inode, i));
                ulong size = BitConverter.ToUInt64(inode, 984);
                uint count = U32(inode, 996);
                if (U32(inode, 0) != checksum || U32(inode, 4) != 0x53454744 ||
                    U32(inode, 8) != zone || U32(inode, 12) != 0x00010000 ||
                    U32(inode, 40) != zone || U32(inode, 44) != 0x00010000 ||
                    (BitConverter.ToUInt16(inode, 952) & 0xf000) != mode ||
                    U32(inode, 1000) != 1 || count < 2 || count > 114 || size > (ulong)maxBytes)
                    throw new InvalidDataException("Unsupported boot PFS inode.");

                byte[] data = new byte[(int)size];
                int copied = 0;
                diskAt = -1;
                for (int i = 1; i < count && copied < data.Length; i++) {
                    int item = 40 + i * 8;
                    if (BitConverter.ToUInt16(inode, item + 4) != 0)
                        throw new InvalidDataException("Unexpected boot PFS subpartition.");
                    uint zones = BitConverter.ToUInt16(inode, item + 6);
                    long offset = Extent(U32(inode, item), zones);
                    int bytes = (int)Math.Min(data.Length - copied, (long)zones * zoneSize);
                    if (locateAt >= copied && locateAt - copied < bytes) diskAt = offset + locateAt - copied;
                    Array.Copy(disk.Read(offset, bytes), 0, data, copied, bytes);
                    copied += bytes;
                }
                if (copied != data.Length) throw new InvalidDataException("Incomplete boot PFS file.");
                return data;
            }

            uint Find(uint directory, string name) {
                long unused;
                byte[] data = ReadNode(directory, DirectoryMode, 128 * 1024, -1, out unused);
                if (data.Length % 512 != 0) throw new InvalidDataException("Unaligned boot PFS directory.");
                uint found = 0;
                for (int at = 0; at < data.Length;) {
                    if (512 - at % 512 < 8) throw new InvalidDataException("Truncated boot PFS directory entry.");
                    int bytes = BitConverter.ToUInt16(data, at + 6) & 0x0fff;
                    int nameBytes = data[at + 5];
                    if (bytes < 8 || bytes % 4 != 0 || bytes > 512 - at % 512 || nameBytes > bytes - 8)
                        throw new InvalidDataException("Invalid boot PFS directory entry.");
                    uint inode = U32(data, at);
                    if (inode != 0 && nameBytes == name.Length && Encoding.ASCII.GetString(data, at + 8, nameBytes) == name) {
                        if (found != 0 || data[at + 4] != 0)
                            throw new InvalidDataException("Ambiguous boot PFS directory entry.");
                        found = inode;
                    }
                    at += bytes;
                }
                if (found == 0) throw new InvalidDataException("Boot PFS entry is missing: " + name);
                return found;
            }

            public string KernelHash(int locateAt, out long diskAt) {
                byte[] kernel = ReadNode(Find(Find(rootZone, "p2lboot"), "vmlinux"), FileMode, KernelBytes,
                                         locateAt, out diskAt);
                return Hash(kernel);
            }
        }

        static void StageKernelInstruction(Overlay output, long at, uint expected, byte replacement) {
            if (at < BootPfsStart || at + 4 > BootPfsEnd || U32(output.Read(at, 4), 0) != expected)
                throw new IOException("The installed kernel instruction differs. No data was written.");
            output.Write(at, new byte[] { replacement });
        }

        static string StageKernel(Stream source, Stream target, Overlay input, Overlay output) {
            string release = BootPfsHash(source);
            bool quiet = release == Lba48QuietBootPfs;
            bool padFix = quiet || release == Lba48PadBootPfs;
            if (!padFix && release != Lba48BootPfs) return null;
            string expectedKernel = quiet ? Lba48QuietKernel : padFix ? Lba48PadKernel : Lba48Kernel;
            // Journal, free-space and timestamp bytes can change after boot. Resolve
            // the named kernel before deciding which upgrade plan applies.
            string installed = null;
            long padAt = -1, consoleAt = -1;
            try {
                var boot = new BootPfs(output);
                installed = boot.KernelHash(PadInstructionOffset, out padAt);
                if (quiet && (installed == Lba48PadKernel || installed == Lba48Kernel))
                    boot.KernelHash(ConsoleInstructionOffset, out consoleAt);
            } catch (InvalidDataException) { /* Fall back to the exact upgrade profiles. */ }
            if (installed == Lba48QuietKernel || (!quiet && installed == Lba48PadKernel) ||
                (!padFix && installed == Lba48Kernel)) return null;
            if (installed == Lba48PadKernel || installed == Lba48Kernel) {
                if (quiet) StageKernelInstruction(output, consoleAt, 0x24020000, 1);
                if (installed == Lba48Kernel) StageKernelInstruction(output, padAt, 0x28430006, 4);
                return expectedKernel;
            }
            string bootHash = BootPfsHash(target);
            if (bootHash == Lba48QuietBootPfs || (!quiet && bootHash == Lba48PadBootPfs) ||
                (!padFix && bootHash == Lba48BootPfs)) return null;
            if (bootHash != LegacyBootPfs)
                throw new IOException("The installed kernel filesystem differs from the known upgrade layouts. No data was written.");
            // Journal kernel data and the associated PFS allocation changes together.
            NexusInstall.Progress.Report("checking", 0, 0, "Preparing the LBA48 kernel update…");
            const int chunk = 1024 * 1024;
            for (long at = BootPfsStart; at < BootPfsEnd; at += chunk) {
                int count = (int)Math.Min(chunk, BootPfsEnd - at);
                byte[] expected = input.Read(at, count), actual = output.Read(at, count);
                for (int offset = 0; offset < count; offset += 4096) {
                    int i = offset, end = offset + 4096;
                    while (i < end && expected[i] == actual[i]) i++;
                    if (i == end) continue;
                    byte[] block = new byte[4096];
                    Array.Copy(expected, offset, block, 0, block.Length);
                    output.Write(at + offset, block);
                }
            }
            return expectedKernel;
        }
        public static Plan Build(Stream source, Stream target, string imageSha256) {
            if (source.Length != SystemBytes || target.Length < SystemBytes) throw new IOException("Update image bounds differ.");
            source.Position = 0;
            if (NexusInstall.Writer.HashProgress(source, source.Length,"image",0,source.Length) != imageSha256) throw new IOException("Release image checksum differs.");
            NexusInstall.Progress.Report("checking",0,0,"Checking the installed filesystem and saved data…");
            NexusArchiveCapture.Reader.SurveySystem(source); NexusArchiveCapture.Reader.SurveySystem(target);
            var input = new Overlay(source); var output = new Overlay(target);
            // Keep the working signed loader and SMAP-bypass startup, even if a
            // selected release is otherwise structurally compatible.
            foreach (long[] range in new long[][] { new long[] { 8192 * 512L, 761 * 512 }, new long[] { 284884992, 806908 } })
                if (HashRegion(input, range[0], (int)range[1]) != HashRegion(output, range[0], (int)range[1])) throw new IOException("Installed bootloader differs from this update profile.");
            string kernelSha = StageKernel(source, target, input, output);
            bool kernelUpdated = kernelSha != null;
            var src = new Ext2(input, Dashboard, DashboardBytes); var dst = new Ext2(output, Dashboard, DashboardBytes);
            var release = src.Tree("/bn"); var installed = dst.Tree("/");
            var fingerprints = installed.Values.Where(e => e.Kind != 0x4000).ToDictionary(e => e.Path, e => Signature(dst, e), StringComparer.Ordinal);
            var modified = new HashSet<string>(StringComparer.Ordinal);
            Console.WriteLine("Merging dashboard programs and retaining saved settings/catalogs...");
            long prepared=0;
            foreach (Entry entry in release.Values.OrderBy(e => e.Path, StringComparer.Ordinal)) {
                NexusInstall.Progress.Report("planning",++prepared,release.Count,"Preparing dashboard program updates…");
                if (entry.Kind == 0x4000) { dst.Directory(entry.Path, entry); continue; }
                if (!Managed(entry.Path)) continue;
                if (entry.Kind != 0x8000 && entry.Kind != 0xa000) throw new IOException("Unsupported release file type.");
                if (UserState(entry.Path) && dst.Find(entry.Path) != null) continue;
                if (dst.Install(entry.Path, entry, src.Content(entry))) modified.Add(entry.Path);
            }
            var removed = new HashSet<string>(StringComparer.Ordinal);
            foreach (var obsolete in ObsoletePreviewFiles) {
                Entry entry;
                if (release.ContainsKey(obsolete.Key) || !installed.TryGetValue(obsolete.Key, out entry) || entry.Kind != 0x8000) continue;
                if (dst.ContentSha256(entry) == obsolete.Value && dst.RemoveRegularFile(entry)) removed.Add(entry.Path);
            }
            if (modified.Count != 0 || removed.Count != 0) dst.Finish();
            NexusInstall.Progress.Report("checking",0,0,"Checking the staged files and retained settings…");
            var merged = dst.Tree("/");
            foreach (var old in fingerprints) {
                if (removed.Contains(old.Key)) {
                    if (merged.ContainsKey(old.Key)) throw new IOException("Obsolete preview file still present: " + old.Key);
                    continue;
                }
                Entry now;
                if (!merged.TryGetValue(old.Key, out now) || (!modified.Contains(old.Key) && Signature(dst, now) != old.Value)) throw new IOException("Saved file changed during update planning: " + old.Key);
            }
            foreach (string path in modified) if (Signature(src, release[path]) != Signature(dst, merged[path])) throw new IOException("Staged release file differs: " + path);
            var headers = Headers(output); var sourceHeaders = Headers(input);
            foreach (var header in sourceHeaders.Where(h => !Name(h.Value).StartsWith("PP.", StringComparison.Ordinal))) {
                byte[] actual;
                if (!headers.TryGetValue(header.Key, out actual) || Name(actual) != Name(header.Value) ||
                    !actual.Skip(64).Take(24).SequenceEqual(header.Value.Skip(64).Take(24)) ||
                    !actual.Skip(88).Take(8).SequenceEqual(header.Value.Skip(88).Take(8)) ||
                    !actual.Skip(512).Take(512).SequenceEqual(header.Value.Skip(512).Take(512)))
                    throw new IOException("Installed system APA geometry differs from the release.");
            }
            byte[] runtimeSource;
            if (!sourceHeaders.TryGetValue(Runtime, out runtimeSource) || Name(runtimeSource) != "PP.NEXUS.RUNTIME" || U32(runtimeSource, 68) * 512L != RuntimeBytes || U32(runtimeSource, 76) != 0)
                throw new IOException("Release shared runtime differs from the supported profile.");
            var runtimeRows = headers.Where(r => Name(r.Value) == "PP.NEXUS.RUNTIME").ToArray();
            if (runtimeRows.Length > 1) throw new IOException("Ambiguous installed shared runtime.");
            long runtimeAt;
            byte[] runtimeHeader;
            if (runtimeRows.Length == 1) {
                runtimeAt = runtimeRows[0].Key; runtimeHeader = (byte[])runtimeRows[0].Value.Clone();
                if (U32(runtimeHeader, 68) * 512L != RuntimeBytes || U32(runtimeHeader, 76) != 0 || BitConverter.ToUInt16(runtimeHeader, 74) != 0 || BitConverter.ToUInt16(runtimeHeader, 72) != 0x100)
                    throw new IOException("Installed runtime allocation differs.");
            } else {
                runtimeAt = -1;
                for (long at = Runtime; at <= SystemBytes - RuntimeBytes; at += RuntimeBytes) {
                    if (headers.Any(h => at < h.Key + U32(h.Value, 68) * 512L && h.Key < at + RuntimeBytes)) continue;
                    bool empty = true;
                    for (long p = at; p < at + RuntimeBytes; p += 1024 * 1024) if (output.Read(p, 1024 * 1024).Any(b => b != 0)) { empty = false; break; }
                    if (empty) { runtimeAt = at; break; }
                }
                if (runtimeAt < 0) throw new IOException("No empty APA slot for the shared runtime. Existing game titles were preserved.");
                uint tailLba = U32(headers[0], 12); long tailAt = tailLba * 512L;
                byte[] tail = (byte[])headers[tailAt].Clone(), root = (byte[])headers[0].Clone();
                if (U32(tail, 8) != 0) throw new IOException("APA tail changed.");
                runtimeHeader = (byte[])runtimeSource.Clone(); Set32(runtimeHeader, 64, (uint)(runtimeAt / 512)); Set32(runtimeHeader, 8, 0); Set32(runtimeHeader, 12, tailLba);
                Set32(tail, 8, (uint)(runtimeAt / 512)); Checksum(tail); output.Write(tailAt, tail);
                Set32(root, 12, (uint)(runtimeAt / 512)); Checksum(root); output.Write(0, root);
            }
            Checksum(runtimeHeader);
            Console.WriteLine("Staging the shared launcher runtime; existing game partitions stay in place...");
            for (long at = 0; at < RuntimeBytes; at += 4096) {
                byte[] data = input.Read(Runtime + at, 4096); if (at == 0) Array.Copy(runtimeHeader, data, 1024);
                if (!output.Read(runtimeAt + at, 4096).SequenceEqual(data)) output.Write(runtimeAt + at, data);
                NexusInstall.Progress.Report("runtime",at+4096,RuntimeBytes,"Preparing the shared launcher runtime…");
            }
            List<Change> changes = output.Changes();
            if (changes.Count > 32768) throw new IOException("Update exceeds the bounded 128 MiB change limit.");
            foreach (Change c in changes) if (!Allowed(c.Offset, runtimeAt, headers.Keys, kernelUpdated)) throw new IOException("Update escaped the managed write scope.");
            return new Plan { Changes = changes, UpdatedFiles = modified.OrderBy(p => p, StringComparer.Ordinal).ToArray(),
                RemovedFiles = removed.OrderBy(p => p, StringComparer.Ordinal).ToArray(), RuntimeOffset = runtimeAt, KernelUpdated = kernelUpdated, KernelSha256 = kernelSha };
        }
        static bool InBootPfs(long at) { return at >= BootPfsStart && at < BootPfsEnd; }
        static bool Allowed(long at, long runtime, IEnumerable<long> headers, bool kernelUpdated) {
            return (at >= Dashboard && at + 4096 <= Dashboard + DashboardBytes) || (at >= runtime && at + 4096 <= runtime + RuntimeBytes) ||
                (kernelUpdated && InBootPfs(at)) || headers.Contains(at);
        }
        static int WritePhase(long at, long runtime) {
            if (at >= runtime && at < runtime + RuntimeBytes) return 0;
            if (at >= Dashboard && at < Dashboard + DashboardBytes) return 1;
            if (InBootPfs(at)) return 2;
            return at == 0 ? 4 : 3;
        }
        static void Match(Stream target, Change row, bool after) {
            target.Position = row.Offset; byte[] data = new byte[4096]; int done = 0;
            while (done < data.Length) { int n = target.Read(data, done, data.Length - done); if (n <= 0) throw new EndOfStreamException(); done += n; }
            if (!data.SequenceEqual(after ? row.After : row.Before)) throw new IOException("Target changed at byte " + row.Offset + ".");
        }
        static void Flush(Stream target) { var file = target as FileStream; if (file != null) file.Flush(true); else target.Flush(); }
        public static string SaveJournal(Plan plan, string folder) {
            Directory.CreateDirectory(folder); string path = Path.Combine(folder, "changed-blocks.nxj");
            using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                using (var writer = new BinaryWriter(file, Encoding.UTF8, true)) {
                    writer.Write(Encoding.ASCII.GetBytes("NXUPD001")); writer.Write(plan.Changes.Count);
                    long saved=0;
                    foreach (Change c in plan.Changes) { writer.Write(c.Offset); writer.Write(c.Before); writer.Write(c.After);NexusInstall.Progress.Report("journal",++saved*4096,plan.ChangedBytes,"Saving changed-block recovery data…"); }
                    writer.Flush(); file.Flush(true);
                }
            }
            string sha; using (var file = File.OpenRead(path)) { using (var hash = SHA256.Create()) sha = BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant(); }
            using (var digest = new FileStream(path + ".sha256", FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                byte[] text = Encoding.ASCII.GetBytes(sha); digest.Write(text, 0, text.Length); digest.Flush(true);
            }
            return path;
        }
        public static void Apply(Stream target, Plan plan, string folder) {
            foreach (Change c in plan.Changes) Match(target, c, false);
            string journal = SaveJournal(plan, folder);
            // Verify the persisted rollback bytes before the first target write.
            List<Change> saved = ReadJournal(journal);
            if (saved.Count != plan.Changes.Count || saved.Where((c, i) => c.Offset != plan.Changes[i].Offset || !c.Before.SequenceEqual(plan.Changes[i].Before) || !c.After.SequenceEqual(plan.Changes[i].After)).Any())
                throw new IOException("Saved journal readback differs.");
            // Publish runtime, dashboard and kernel data before APA chain links.
            var order = plan.Changes.OrderBy(c => WritePhase(c.Offset, plan.RuntimeOffset)).ThenBy(c => c.Offset).ToList();
            var touched = new List<Change>();
            try {
                File.WriteAllText(Path.Combine(folder, "update-started.flag"), DateTime.UtcNow.ToString("o"));
                int phase = -1;
                long written=0;
                foreach (Change c in order) {
                    int nextPhase = WritePhase(c.Offset, plan.RuntimeOffset);
                    if (phase != nextPhase && phase >= 0) Flush(target); phase = nextPhase;
                    Match(target, c, false); touched.Add(c); target.Position = c.Offset; target.Write(c.After, 0, 4096);
                    NexusInstall.Progress.Report("writing",written+=4096,plan.ChangedBytes,"Writing the Nexus update…");
                }
                Flush(target);
                long verified=0;
                foreach (Change c in order) {Match(target, c, true);NexusInstall.Progress.Report("verifying",verified+=4096,plan.ChangedBytes,"Reading back the written update…");}
                NexusArchiveCapture.Reader.SurveySystem(target);
                if (plan.KernelUpdated) {
                    long unused;
                    if (new BootPfs(new Overlay(target)).KernelHash(-1, out unused) != plan.KernelSha256)
                        throw new IOException("The updated kernel file readback differs.");
                }
                File.WriteAllText(Path.Combine(folder, "update-verified.flag"), DateTime.UtcNow.ToString("o"));
            } catch {
                try {
                    for (int i = touched.Count - 1; i >= 0; i--) { target.Position = touched[i].Offset; target.Write(touched[i].Before, 0, 4096);NexusInstall.Progress.Report("rollback",(touched.Count-i)*4096L,touched.Count*4096L,"Restoring the previous changed blocks…"); }
                    Flush(target); foreach (Change c in touched) Match(target, c, false);
                    File.WriteAllText(Path.Combine(folder, "rollback-verified.flag"), DateTime.UtcNow.ToString("o"));
                } catch (Exception recovery) { throw new IOException("Update interrupted and rollback needs recovery from " + journal, recovery); }
                throw;
            }
        }
        public static List<Change> ReadJournal(string path) {
            string expected = File.ReadAllText(path + ".sha256").Trim();
            using (var stream = File.OpenRead(path)) {
                string actual; using (var hash = SHA256.Create()) actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                if (actual != expected) throw new IOException("Rollback journal checksum differs.");
                stream.Position = 0;
                using (var reader = new BinaryReader(stream)) {
                    if (Encoding.ASCII.GetString(reader.ReadBytes(8)) != "NXUPD001") throw new IOException("Invalid update journal.");
                    int count = reader.ReadInt32(); if (count < 0 || count > 32768 || stream.Length != 12L + count * 8200L) throw new IOException("Invalid update journal bounds.");
                    var result = new List<Change>(); long previous = -1;
                    for (int i = 0; i < count; i++) {
                        long at = reader.ReadInt64(); if (at <= previous || at % 4096 != 0 || at > SystemBytes - 4096 || at < 0) throw new IOException("Invalid rollback write range.");
                        result.Add(new Change { Offset = at, Before = reader.ReadBytes(4096), After = reader.ReadBytes(4096) }); previous = at;
                    }
                    return result;
                }
            }
        }
        public static void Rollback(Stream target, string journal) {
            var rows = ReadJournal(journal); var store = new Overlay(target);
            foreach (Change c in rows) {
                byte[] current = store.Read(c.Offset, 4096);
                // A torn write can contain a mixture of this journal's old/new
                // bytes. Any unrelated byte refuses rollback before any write.
                for (int i = 0; i < 4096; i++) if (current[i] != c.Before[i] && current[i] != c.After[i]) throw new IOException("Target has unrelated changes; rollback refused.");
            }
            for (int i = rows.Count - 1; i >= 0; i--) { target.Position = rows[i].Offset; target.Write(rows[i].Before, 0, 4096); }
            Flush(target); foreach (Change c in rows) Match(target, c, false);
            NexusArchiveCapture.Reader.SurveySystem(target);
        }
    }
}

namespace NexusInstall {
    public static partial class Writer {
        // Device length comes from IOCTL_DISK_GET_LENGTH_INFO, rather than
        // FileStream.Length/GetFileSize on a Windows raw device handle.
        sealed class UpdateDeviceView : Stream {
            readonly FileStream disk;
            readonly long length;
            public UpdateDeviceView(FileStream disk, long length) { this.disk = disk; this.length = length; }
            public override bool CanRead { get { return true; } }
            public override bool CanWrite { get { return true; } }
            public override bool CanSeek { get { return true; } }
            public override long Length { get { return length; } }
            public override long Position { get { return disk.Position; } set { disk.Position = value; } }
            public override long Seek(long at, SeekOrigin origin) { return disk.Seek(at, origin); }
            public override int Read(byte[] buffer, int offset, int count) { return disk.Read(buffer, offset, count); }
            public override void Write(byte[] buffer, int offset, int count) { disk.Write(buffer, offset, count); }
            public override void Flush() { disk.Flush(true); }
            public override void SetLength(long n) { throw new NotSupportedException(); }
        }
        public static NexusUpdate.Plan UpdateInstalled(int number, string serial, long diskBytes, string imagePath, string imageSha256, string folder, string rollbackJournal) {
            if (number < 0 || string.IsNullOrWhiteSpace(serial) || !DiskGeometry.Supports(diskBytes)) throw new ArgumentException("Invalid target identity or capacity.");
            using (var source = File.OpenRead(imagePath))
            using (var handle = CreateFile(@"\\.\PhysicalDrive" + number, 0xc0000000, 3, IntPtr.Zero, 3, 0x80000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
                byte[] id = Query(handle, 0x002d1080, 12), length = Query(handle, 0x0007405c, 8), geometry = Query(handle, 0x00070000, 24), attributes = Query(handle, 0x000700f0, 16);
                if (BitConverter.ToUInt32(id, 0) != 7 || BitConverter.ToUInt32(id, 4) != number || BitConverter.ToInt64(length, 0) != diskBytes ||
                    BitConverter.ToUInt32(geometry, 20) != 512 || (BitConverter.ToUInt64(attributes, 8) & 3) != 1 ||
                    !string.Equals(StorageSerial(handle), serial, StringComparison.OrdinalIgnoreCase)) throw new IOException("Opened update target identity, geometry or offline state changed.");
                using (var raw = new FileStream(handle, FileAccess.ReadWrite, 1, false)) {
                    var disk = new UpdateDeviceView(raw, diskBytes);
                    if (!string.IsNullOrEmpty(rollbackJournal)) { NexusUpdate.Engine.Rollback(disk, rollbackJournal); return null; }
                    NexusArchiveCapture.Reader.SurveyInstalled(disk, diskBytes);
                    var plan = NexusUpdate.Engine.Build(source, disk, imageSha256);
                    Console.WriteLine("Applying " + plan.UpdatedFiles.Length + " program files" + (plan.KernelUpdated ? " and the LBA48 kernel" : "") +
                        " in " + plan.ChangedBytes + " changed bytes. Games, saves and catalogs are retained.");
                    NexusUpdate.Engine.Apply(disk, plan, folder); return plan;
                }
            }
        }
    }
}
