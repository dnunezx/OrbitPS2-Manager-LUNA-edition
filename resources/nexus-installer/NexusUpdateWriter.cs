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
        public long? RuntimeOffset;
        public long? PsxCoreOffset;
        public string Ps1CatalogMarker;
        public bool Ps1CatalogMarkerUnavailable;
        internal HashSet<long> ExistingHeaders;
        public bool KernelUpdated;
        internal string KernelSha256;
        internal long? SonyLauncherData;
        internal PackageRequirements Requirements;
        public string[] RequiredComponents { get { return Requirements == null ? new string[0] : Requirements.Paths; } }
        public bool RootLauncherUpdated { get { return SonyLauncherData.HasValue; } }
        public long ChangedBytes { get { return Changes.Count * 4096L; } }
    }
    public static class Engine {
        public const long Dashboard = 4836032512L, DashboardBytes = 532676608L;
        public const long Runtime = 7113539584L, RuntimeBytes = 134217728L;
        public const long SystemBytes = 7516192768L;
        const long LinuxRoot = 4299161600L, LinuxRootBytes = 532676608L;
        const string SonyCurrentV01 = "868d812f831ab27f4e40ab503e9a3dadfe227a2aeac20f2372c91f7c4fd56673";
        const string SonyExfatMovieV01 = "27682a964ae139e8433c9f09dd24f26c0c3cfa89eda262f10ea33bae3a2f9dda";
        const string SonyMovieRefreshV01 = "5ac3cf8262735aa6128e2e14d2639f334a47dabc6e6dd2c202117aa54f5a64d4";
        const string LauncherPath = "/etc/rc.d/rc.bn";
        const string SonyCurrentLauncher = "04dff7c70edcf504aa6d41be60673f74acc7681594ab3598c42518a9248a9add";
        const string SonyOldLauncher = "c4d9a4ed7315c04fcceb3bb0fa8408538e85cf78413eb38c96827fb6153dd729";
        const string SonyShutdownLauncher = "e3b1d6c45ec7b0b7c9462cbdb8cad2f6c53763a56eacb68895d2719db7e70d83";
        const string SonyPoweroff = "/etc/rc.d/nexus-poweroff";
        const string SonyPoweroffSha = "e1d062a75890ff076577489101015419a501ec1e006272abb181de85f72fee4c";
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
        // The PS1 catalog binds its saved game IDs to this volume marker.
        public static string ReadPs1CatalogMarker(Stream installed) {
            var disk = new Overlay(installed);
            var dashboard = new Ext2(disk, Dashboard, DashboardBytes);
            var entry = dashboard.Find("/bn/nexus/library/ps1/catalog.nxp");
            if (entry == null) return null;
            const int headerBytes = 104;
            if (entry.Kind != 0x8000 || entry.Size < headerBytes || entry.Size > 524288)
                throw new IOException("Invalid saved PS1 catalog.");
            var catalog = dashboard.Content(entry);
            byte[] checksum = catalog.Skip(72).Take(32).ToArray();
            Array.Clear(catalog, 72, 32);
            var boot = disk.Read(NexusInstall.DiskGeometry.GameOffset, 512);
            using (var hash = SHA256.Create()) {
                if (!checksum.SequenceEqual(hash.ComputeHash(catalog)) || Encoding.ASCII.GetString(catalog, 0, 8) != "NXPS1C01" ||
                    U32(catalog, 8) != headerBytes || U32(catalog, 68) != catalog.Length - headerBytes ||
                    BitConverter.ToUInt64(catalog, 32) != NexusInstall.DiskGeometry.GameOffset ||
                    BitConverter.ToUInt64(catalog, 40) / 512 != BitConverter.ToUInt64(boot, 72) ||
                    U32(catalog, 48) != U32(boot, 100))
                    throw new IOException("Saved PS1 catalog does not match the existing games volume.");
            }
            var marker = catalog.Skip(52).Take(16).ToArray();
            return marker.Any(value => value != 0) ? BitConverter.ToString(marker).Replace("-", "").ToLowerInvariant() : null;
        }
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
                 path != "/bn/nexus/library/ps1/worker" && path != "/bn/nexus/library/ps1/frame.png" &&
                 path != "/bn/nexus/library/ps1/capabilities") ||
                (path.StartsWith("/bn/nexus/vmc/", StringComparison.Ordinal) &&
                 path != "/bn/nexus/vmc/nexus-vmc-worker" && path != "/bn/nexus/vmc/nexus-vmc-cache-worker" &&
                 path != "/bn/nexus/vmc/nexus-vmc-create" && path != "/bn/nexus/vmc/damaged-icon.cache" && path != "/bn/nexus/vmc/blank64.blocks");
        }
        static bool Managed(string path, PackageRequirements requirements) {
            if (path == PackageRequirements.DesktopConfig || path == PackageRequirements.DesktopStart)
                return requirements != null && requirements.HasDesktop;
            if (path == "/bn/modules/movie.so" || path == "/bn/modules/nexus-movie-stock.so")
                return requirements != null && requirements.MovieCollection;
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
        static long? StageSonyLauncher(Overlay input, Overlay output, string imageSha256, PackageRequirements requirements) {
            if (requirements != null && requirements.Declarative &&
                    (requirements.Rule(LauncherPath) == null || requirements.Rule(LauncherPath).Action != "guarded")) return null;
            if (requirements == null && imageSha256 != SonyCurrentV01) return null;
            string expected = requirements == null ? SonyCurrentLauncher : requirements.Expected(LauncherPath);
            var release = new Ext2(input, LinuxRoot, LinuxRootBytes);
            var installed = new Ext2(output, LinuxRoot, LinuxRootBytes);
            var from = release.Find(LauncherPath);
            var to = installed.Find(LauncherPath);
            if (from == null || to == null || from.Kind != 0x8000 || to.Mode != from.Mode ||
                release.ContentSha256(from) != expected)
                throw new IOException("The Linux launcher differs from the supported update layout.");
            string hash = installed.ContentSha256(to);
            bool known = requirements == null ? hash == SonyOldLauncher || hash == SonyShutdownLauncher : requirements.CanReplaceLauncher(hash);
            if (hash != expected && !known)
                throw new IOException("Package has no upgrade path for " + LauncherPath + " with installed SHA-256 " + hash + ". No writes started.");
            if (requirements == null) {
                var poweroff = installed.Find(SonyPoweroff);
                if (poweroff == null || poweroff.Kind != 0x8000 || (poweroff.Mode & 0x49) != 0x49 ||
                    installed.ContentSha256(poweroff) != SonyPoweroffSha)
                    throw new IOException("The installed Sony power-off helper differs from the supported update layout.");
            }
            if (hash == expected) return null;
            long dataAt = installed.ReplaceSingleBlock(to, release.Content(from));
            if (installed.ContentSha256(installed.Find(LauncherPath)) != expected)
                throw new IOException("The staged Linux launcher differs from the release.");
            return dataAt;
        }

        public static Plan Build(Stream source, Stream target, string imageSha256) {
            return Build(source, target, imageSha256, null);
        }

        static bool StageDesktopSession(Overlay input, Overlay output, PackageRequirements requirements) {
            if (requirements == null || !requirements.HasDesktop) return false;
            const string path = PackageRequirements.Session;
            if (requirements.Declarative && requirements.Rule(path).Action != "guarded") return false;
            var installed = new Ext2(output, PackageRequirements.DesktopVolume, PackageRequirements.ExtentBytes);
            var release = new Ext2(input, PackageRequirements.DesktopVolume, PackageRequirements.ExtentBytes);
            var from = release.Find(path);
            var to = installed.Find(path);
            if (to == null || to.Mode != from.Mode) throw new IOException("Unrecognized Desktop session layout.");
            string before = installed.ContentSha256(to);
            if (before == requirements.Expected(path)) return false;
            if (requirements.Declarative ? !requirements.Rule(path).Previous.Contains(before) :
                    before != "7dd7f8cc69226e07bd1c7076887d5f7b542a258b79b8541f5a712d2062732955")
                throw new IOException("Package has no upgrade path for " + path + " with installed SHA-256 " + before + ". No writes started.");
            installed.ReplaceSingleBlock(to, release.Content(from));
            return true;
        }

        static bool InDesktopVolume(long at) {
            return at >= PackageRequirements.DesktopVolume && at + 4096 <= PackageRequirements.DesktopVolume + PackageRequirements.ExtentBytes;
        }

        public static Plan Build(Stream source, Stream target, string imageSha256, PackageRequirements requirements) {
            if (source.Length != SystemBytes || target.Length < SystemBytes) throw new IOException("Update image bounds differ.");
            source.Position = 0;
            if (NexusInstall.Writer.HashProgress(source, source.Length,"image",0,source.Length) != imageSha256) throw new IOException("Release image checksum differs.");
            NexusInstall.Progress.Report("checking",0,0,"Checking the installed filesystem and saved data…");
            NexusArchiveCapture.Reader.SurveySystem(source); NexusArchiveCapture.Reader.SurveySystem(target);
            var input = new Overlay(source); var output = new Overlay(target);
            if (requirements != null) requirements.Verify(input);
            // Keep the working signed loader and SMAP-bypass startup, even if a
            // selected release is otherwise structurally compatible.
            foreach (long[] range in new long[][] { new long[] { 8192 * 512L, 761 * 512 }, new long[] { 284884992, 806908 } })
                if (HashRegion(input, range[0], (int)range[1]) != HashRegion(output, range[0], (int)range[1])) throw new IOException("Installed bootloader differs from this update profile.");
            bool declared = requirements != null && requirements.Declarative;
            string kernelSha = declared ? null : StageKernel(source, target, input, output);
            bool kernelUpdated = kernelSha != null;
            var src = new Ext2(input, Dashboard, DashboardBytes); var dst = new Ext2(output, Dashboard, DashboardBytes);
            if (declared) requirements.CheckInstalledProfile(dst);
            var release = src.Tree("/bn"); var installed = dst.Tree("/");
            var fingerprints = installed.Values.Where(e => e.Kind != 0x4000).ToDictionary(e => e.Path, e => Signature(dst, e), StringComparer.Ordinal);
            var modified = new HashSet<string>(StringComparer.Ordinal);
            Console.WriteLine("Merging dashboard programs and retaining saved settings/catalogs...");
            long prepared=0;
            foreach (Entry entry in release.Values.OrderBy(e => e.Path, StringComparer.Ordinal)) {
                NexusInstall.Progress.Report("planning",++prepared,release.Count,"Preparing dashboard program updates…");
                if (entry.Kind == 0x4000) {
                    if (!declared || requirements.NeedsDirectory(entry.Path)) dst.Directory(entry.Path, entry);
                    continue;
                }
                if (declared) {
                    var rule = requirements.Rule(entry.Path);
                    if (rule == null || rule.Action == "verify" || (rule.Action == "default" && dst.Find(entry.Path) != null)) continue;
                } else if (!Managed(entry.Path, requirements)) continue;
                if (entry.Kind != 0x8000 && entry.Kind != 0xa000) throw new IOException("Unsupported release file type.");
                if (!declared && UserState(entry.Path) && dst.Find(entry.Path) != null) continue;
                if (dst.Install(entry.Path, entry, src.Content(entry))) modified.Add(entry.Path);
            }
            var removed = new HashSet<string>(StringComparer.Ordinal);
            foreach (var obsolete in ObsoletePreviewFiles) {
                if (declared) break;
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
            var existingHeaders = new HashSet<long>(headers.Keys);
            const string shared = RequiredRuntime.Shared, psx = RequiredRuntime.Psx;
            if (!sourceHeaders.ContainsKey(Runtime) || Name(sourceHeaders[Runtime]) != shared)
                throw new IOException("Release shared runtime is missing.");
            // The Sony MP4 preview uses the dashboard player and the Linux HDD reader.
            // Neither native game runtime is part of its Update only operation.
            bool preserveGameRuntimes = declared || (requirements != null && requirements.MovieCollection &&
                (imageSha256 == SonyExfatMovieV01 || imageSha256 == SonyMovieRefreshV01));
            long? runtimeAt = null, psxAt = null;
            bool runtimeAdded = false;
            if (declared && requirements.Runtimes.Length != 0) {
                runtimeAt = StageRuntime(shared, input, output, sourceHeaders, headers, requirements.Runtimes[0]);
                psxAt = StageRuntime(psx, input, output, sourceHeaders, headers, requirements.Runtimes[1]);
                runtimeAdded = !existingHeaders.Contains(psxAt.Value);
            } else if (!preserveGameRuntimes) {
                runtimeAt = StageRuntime(shared, input, output, sourceHeaders, headers);
                if (sourceHeaders.Values.Any(h => Name(h) == psx))
                    psxAt = StageRuntime(psx, input, output, sourceHeaders, headers);
            }
            long? sonyLauncherData = StageSonyLauncher(input, output, imageSha256, requirements);
            if (sonyLauncherData.HasValue) modified.Add(LauncherPath);
            bool desktopSession = StageDesktopSession(input, output, requirements);
            if (desktopSession) modified.Add(PackageRequirements.Session);
            if (requirements != null) requirements.Verify(output, true);
            List<Change> changes = output.Changes();
            if (changes.Count > 32768) throw new IOException("Update exceeds the bounded 128 MiB change limit.");
            if (sonyLauncherData.HasValue && !SingleFileChanges(changes.Count(c => InLinuxRoot(c.Offset)), declared))
                throw new IOException("The launcher update must change only its contents and inode size.");
            if (desktopSession && !SingleFileChanges(changes.Count(c => InDesktopVolume(c.Offset)), declared))
                throw new IOException("Desktop session update exceeded its data and inode blocks.");
            foreach (Change c in changes) {
                long at = c.Offset;
                if (!(at >= Dashboard && at + 4096 <= Dashboard + DashboardBytes) &&
                    !InRuntime(at, runtimeAt) && !InRuntime(at, psxAt) &&
                    !(sonyLauncherData.HasValue && InLinuxRoot(at)) &&
                    !(desktopSession && InDesktopVolume(at)) &&
                    !(kernelUpdated && InBootPfs(at)) && !(existingHeaders.Contains(at) && (!preserveGameRuntimes || runtimeAdded)))
                    throw new IOException("Update escaped the managed write scope.");
            }
            return new Plan { Changes = changes, UpdatedFiles = modified.OrderBy(p => p, StringComparer.Ordinal).ToArray(),
                RemovedFiles = removed.OrderBy(p => p, StringComparer.Ordinal).ToArray(), RuntimeOffset = runtimeAt, SonyLauncherData = sonyLauncherData,
                PsxCoreOffset = psxAt, ExistingHeaders = existingHeaders, KernelUpdated = kernelUpdated, KernelSha256 = kernelSha,
                Requirements = requirements };
        }

        static void CheckRuntime(long at, byte[] header) {
            if (at < Runtime || at > SystemBytes - RuntimeBytes || at % RuntimeBytes != 0 ||
                U32(header, 68) * 512L != RuntimeBytes || U32(header, 76) != 0 ||
                BitConverter.ToUInt16(header, 74) != 0 || BitConverter.ToUInt16(header, 72) != 0x100)
                throw new IOException("Unsupported APA allocation for " + Name(header));
        }

        static long EmptyRuntimeSlot(Overlay disk, Dictionary<long, byte[]> headers, string name) {
            for (long at = Runtime; at <= SystemBytes - RuntimeBytes; at += RuntimeBytes) {
                if (headers.Any(h => at < h.Key + U32(h.Value, 68) * 512L && h.Key < at + RuntimeBytes)) continue;
                long end = at + RuntimeBytes, p = at;
                while (p < end && Array.TrueForAll(disk.Read(p, 1024 * 1024), b => b == 0)) p += 1024 * 1024;
                if (p == end) return at;
            }
            throw new IOException("No empty 128 MiB APA slot for " + name + ". No changes were applied.");
        }

        static void SetLink(Overlay output, Dictionary<long, byte[]> headers, long at, int field, uint lba) {
            byte[] h = headers[at];
            Set32(h, field, lba);
            Checksum(h);
            output.Write(at, h);
        }

        static string RuntimeDigest(Overlay disk, long at) {
            // APA chain links are local to the drive. Sign the complete payload
            // after the 1024-byte header, including unused PFS blocks.
            using (var hash = SHA256.Create()) {
                const int chunk = 1024 * 1024;
                for (long offset = 1024; offset < RuntimeBytes;) {
                    byte[] data = disk.Read(at + offset, (int)Math.Min(chunk, RuntimeBytes - offset));
                    hash.TransformBlock(data, 0, data.Length, null, 0);
                    offset += data.Length;
                }
                hash.TransformFinalBlock(new byte[0], 0, 0);
                return BitConverter.ToString(hash.Hash).Replace("-", "").ToLowerInvariant();
            }
        }

        public static void VerifyReleaseRuntimes(Stream source, Stream installed) {
            NexusArchiveCapture.Reader.SurveySystem(source);
            NexusArchiveCapture.Reader.SurveySystem(installed);
            var input = new Overlay(source);
            var output = new Overlay(installed);
            var expected = Headers(input);
            var actual = Headers(output);
            foreach (string name in new[] { RequiredRuntime.Shared, RequiredRuntime.Psx }) {
                var from = expected.Where(h => Name(h.Value) == name).ToArray();
                var to = actual.Where(h => Name(h.Value) == name).ToArray();
                if (from.Length != to.Length || from.Length > 1)
                    throw new IOException("Updated runtime layout differs from the release: " + name + ".");
                if (from.Length == 0) continue;
                CheckRuntime(from[0].Key, from[0].Value);
                CheckRuntime(to[0].Key, to[0].Value);
                if (RuntimeDigest(input, from[0].Key) != RuntimeDigest(output, to[0].Key))
                    throw new IOException("Updated runtime payload differs from the release: " + name + ".");
            }
        }

        static long StageRuntime(string name, Overlay input, Overlay output, Dictionary<long, byte[]> source,
                                 Dictionary<long, byte[]> headers, RequiredRuntime rule = null) {
            var from = source.Where(h => Name(h.Value) == name).ToArray();
            var installed = headers.Where(h => Name(h.Value) == name).ToArray();
            if (from.Length != 1 || installed.Length > 1) throw new IOException("Ambiguous APA runtime: " + name);
            long origin = from[0].Key;
            CheckRuntime(origin, from[0].Value);
            if (rule != null && RuntimeDigest(input, origin) != rule.Sha256)
                throw new IOException("Signed runtime payload differs in the release: " + name + ".");
            long at;
            byte[] header;
            if (installed.Length == 1) {
                at = installed[0].Key;
                header = installed[0].Value;
                CheckRuntime(at, header);
                if (rule != null) {
                    string digest = RuntimeDigest(output, at);
                    if (digest == rule.Sha256) return at;
                    if (!rule.Previous.Contains(digest))
                        throw new IOException("No approved upgrade path for " + name + " with installed SHA-256 " + digest + ". No writes started.");
                }
            } else {
                if (rule != null && !rule.AllowMissing)
                    throw new IOException("Required installed runtime is missing: " + name + ". No writes started.");
                at = EmptyRuntimeSlot(output, headers, name);
                uint previous = 0, next = U32(headers[0], 8), lba = (uint)(at / 512);
                while (next != 0 && next < lba) {
                    previous = next;
                    next = U32(headers[previous * 512L], 8);
                }
                header = (byte[])from[0].Value.Clone();
                Set32(header, 64, lba); Set32(header, 8, next); Set32(header, 12, previous); Checksum(header);
                SetLink(output, headers, previous * 512L, 8, lba);
                SetLink(output, headers, next * 512L, 12, lba);
                headers.Add(at, header);
            }
            string message = "Preparing " + name + "...";
            for (long offset = 0; offset < RuntimeBytes; offset += 4096) {
                byte[] data = input.Read(origin + offset, 4096);
                if (offset == 0) Array.Copy(header, data, 1024);
                if (!output.Read(at + offset, 4096).SequenceEqual(data)) {
                    // The PS1 volume holds only packaged program files. A pre-existing
                    // volume with different contents may contain user files.
                    if (rule == null && installed.Length == 1 && name == RequiredRuntime.Psx)
                        throw new IOException("Existing PsxCore partition differs from the package. No changes were applied.");
                    output.Write(at + offset, data);
                }
                NexusInstall.Progress.Report("runtime",offset+4096,RuntimeBytes,message);
            }
            if (rule != null && RuntimeDigest(output, at) != rule.Sha256)
                throw new IOException("Staged runtime readback differs: " + name + ".");
            return at;
        }

        static bool InBootPfs(long at) { return at >= BootPfsStart && at < BootPfsEnd; }
        static bool SingleFileChanges(int count, bool declared) { return count == 2 || (declared && count == 1); }
        static bool InLinuxRoot(long at) { return at >= LinuxRoot && at + 4096 <= LinuxRoot + LinuxRootBytes; }
        static bool InRuntime(long at, long? start) {
            return start.HasValue && at >= start.Value && at + 4096 <= start.Value + RuntimeBytes;
        }
        static int WritePhase(long at, Plan plan) {
            if (at == 0) return 6;
            if (plan.ExistingHeaders.Contains(at)) return 5;
            if (InRuntime(at, plan.RuntimeOffset) || InRuntime(at, plan.PsxCoreOffset)) return 0;
            if (plan.SonyLauncherData == at) return 2;
            if (InLinuxRoot(at)) return 3;
            return InBootPfs(at) ? 4 : 1;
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
            var order = plan.Changes.OrderBy(c => WritePhase(c.Offset, plan)).ThenBy(c => c.Offset).ToList();
            var touched = new List<Change>();
            try {
                File.WriteAllText(Path.Combine(folder, "update-started.flag"), DateTime.UtcNow.ToString("o"));
                int phase = -1;
                long written=0;
                foreach (Change c in order) {
                    int nextPhase = WritePhase(c.Offset, plan);
                    if (phase != nextPhase && phase >= 0) Flush(target); phase = nextPhase;
                    Match(target, c, false); touched.Add(c); target.Position = c.Offset; target.Write(c.After, 0, 4096);
                    NexusInstall.Progress.Report("writing",written+=4096,plan.ChangedBytes,"Writing the Nexus update…");
                }
                Flush(target);
                long verified=0;
                foreach (Change c in order) {Match(target, c, true);NexusInstall.Progress.Report("verifying",verified+=4096,plan.ChangedBytes,"Reading back the written update…");}
                NexusArchiveCapture.Reader.SurveySystem(target);
                if (plan.Requirements != null) plan.Requirements.Verify(new Overlay(target), true);
                if (plan.Requirements != null && plan.Requirements.Runtimes.Length != 0) {
                    var disk = new Overlay(target);
                    if (RuntimeDigest(disk, plan.RuntimeOffset.Value) != plan.Requirements.Runtimes[0].Sha256 ||
                        RuntimeDigest(disk, plan.PsxCoreOffset.Value) != plan.Requirements.Runtimes[1].Sha256)
                        throw new IOException("Installed runtime readback differs.");
                }
                else if (plan.RootLauncherUpdated) {
                    var root = new Ext2(new Overlay(target), LinuxRoot, LinuxRootBytes);
                    if (root.ContentSha256(root.Find(LauncherPath)) != SonyCurrentLauncher)
                        throw new IOException("The updated Sony launcher readback differs.");
                }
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
        public static NexusUpdate.Plan UpdateInstalled(int number, string serial, long diskBytes, string imagePath, string imageSha256, string folder, string rollbackJournal) {
            return UpdateInstalled(number, serial, diskBytes, imagePath, imageSha256, folder, rollbackJournal, null);
        }
        public static NexusUpdate.Plan UpdateInstalled(int number, string serial, long diskBytes, string imagePath, string imageSha256, string folder, string rollbackJournal, NexusUpdate.PackageRequirements requirements) {
            return ProcessInstalled(number,serial,diskBytes,imagePath,imageSha256,folder,rollbackJournal,requirements,false);
        }
        public static NexusUpdate.Plan CheckInstalled(int number, string serial, long diskBytes, string imagePath, string imageSha256, NexusUpdate.PackageRequirements requirements) {
            return ProcessInstalled(number,serial,diskBytes,imagePath,imageSha256,null,null,requirements,true);
        }
        static NexusUpdate.Plan ProcessInstalled(int number, string serial, long diskBytes, string imagePath, string imageSha256, string folder, string rollbackJournal, NexusUpdate.PackageRequirements requirements, bool inspect) {
            if (number < 0 || string.IsNullOrWhiteSpace(serial) || !DiskGeometry.Supports(diskBytes)) throw new ArgumentException("Invalid target identity or capacity.");
            using (var source = File.OpenRead(imagePath))
            using (var handle = CreateFile(@"\\.\PhysicalDrive" + number, inspect ? 0x80000000u : 0xc0000000u, 3, IntPtr.Zero, 3, 0x80000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error());
                byte[] id = Query(handle, 0x002d1080, 12), length = Query(handle, 0x0007405c, 8), geometry = Query(handle, 0x00070000, 24), attributes = Query(handle, 0x000700f0, 16);
                if (BitConverter.ToUInt32(id, 0) != 7 || BitConverter.ToUInt32(id, 4) != number || BitConverter.ToInt64(length, 0) != diskBytes ||
                    BitConverter.ToUInt32(geometry, 20) != 512 || (BitConverter.ToUInt64(attributes, 8) & 3) != 1 ||
                    !string.Equals(StorageSerial(handle), serial, StringComparison.OrdinalIgnoreCase)) throw new IOException("Opened update target identity, geometry or offline state changed.");
                using (var raw = new FileStream(handle, inspect ? FileAccess.Read : FileAccess.ReadWrite, 1, false)) {
                    var disk = new DeviceView(raw, diskBytes);
                    if (!string.IsNullOrEmpty(rollbackJournal)) { NexusUpdate.Engine.Rollback(disk, rollbackJournal); return null; }
                    NexusArchiveCapture.Reader.SurveyInstalled(disk, diskBytes);
                    var plan = NexusUpdate.Engine.Build(source, disk, imageSha256, requirements);
                    if (inspect) return plan;
                    if (plan.PsxCoreOffset.HasValue) {
                        try { plan.Ps1CatalogMarker = NexusUpdate.Engine.ReadPs1CatalogMarker(disk); }
                        catch (IOException) { plan.Ps1CatalogMarkerUnavailable = true; }
                    }
                    Progress.Report("planning",1,1,"Ready to update. Installed files and write scope verified.");
                    Console.WriteLine("Applying " + plan.UpdatedFiles.Length + " program files" + (plan.KernelUpdated ? " and the LBA48 kernel" : "") +
                        " in " + plan.ChangedBytes + " changed bytes. Games, saves and catalogs are retained.");
                    NexusUpdate.Engine.Apply(disk, plan, folder); return plan;
                }
            }
        }
    }
}
