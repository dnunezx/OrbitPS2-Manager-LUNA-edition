// SPDX-License-Identifier: MIT
// Offline ext2 edits are staged in memory. This class never opens a device.
// Layout reference: https://www.kernel.org/doc/html/v6.12/filesystems/ext2.html
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace NexusUpdate {
    // Version 2 packages can verify managed files and update the launcher in the Linux root.
    public sealed class RequiredComponent {
        public readonly string Path, Sha256;
        internal readonly string Action;
        internal readonly int Permissions;
        internal readonly string[] Previous;
        public RequiredComponent(string path, string sha256, string[] previous) {
            Path = path; Sha256 = sha256; Previous = previous == null ? new string[0] : (string[])previous.Clone();
        }
        public RequiredComponent(string path, string sha256, string[] previous, string action, int permissions)
            : this(path, sha256, previous) { Action = action; Permissions = permissions; }
    }
    public sealed class RequiredRuntime {
        internal const string Shared = "PP.NEXUS.RUNTIME", Psx = "PP.NEXUS.PSX";
        internal readonly string Name, Sha256;
        internal readonly string[] Previous;
        internal readonly bool AllowMissing;
        public RequiredRuntime(string name, string sha256, string[] previous, bool allowMissing) {
            Name = name;
            Sha256 = sha256;
            Previous = previous == null ? new string[0] : (string[])previous.Clone();
            AllowMissing = allowMissing;
        }
    }
    public sealed class PackageRequirements {
        internal const long LinuxRoot = 4299161600L, Dashboard = 4836032512L, ExtentBytes = 532676608L;
        internal const string Launcher = "/etc/rc.d/rc.bn", Poweroff = "/etc/rc.d/nexus-poweroff";
        static readonly string[] RequiredFiles = { Launcher, Poweroff, "/bn/bn", "/bn/nexus/music-refresh",
            "/bn/modules/player.so", "/bn/nexus/library/ps1/worker" };
        static readonly string[] MovieFiles = { "/bn/modules/movie.so", "/bn/modules/nexus-movie-stock.so",
            "/bn/nexus/movies/register", "/bn/nexus/movies/Motion.psm" };
        internal const long DesktopVolume = 5372903424L;
        internal const string Session = "/home/bn/.xsession", DesktopConfig = "/bn/xwindow/nexus-desktop.qvwmrc",
            DesktopStart = "/bn/xwindow/tools/nexus-startx";
        static readonly string[] DesktopFiles = { Session, DesktopConfig, DesktopStart, "/bn/nexus/emelfm" };
        internal bool HasDesktop { get { return files.ContainsKey(Session); } }
        readonly string[] paths;
        internal bool MovieCollection { get { return paths.Length > RequiredFiles.Length; } }
        readonly Dictionary<string, RequiredComponent> files;
        internal readonly bool Declarative;
        internal readonly RequiredRuntime[] Runtimes = new RequiredRuntime[0];
        internal const string ProfileMarker = "/bn/nexus/programs/hardware-profile";
        readonly string[] legacyDashboards;
        readonly string hardwareProfile;
        internal RequiredComponent Rule(string path) { RequiredComponent item; return files.TryGetValue(path, out item) ? item : null; }
        internal bool NeedsDirectory(string path) {
            string prefix = path + "/";
            return paths.Any(p => p.StartsWith(prefix, StringComparison.Ordinal) && files[p].Action != "verify");
        }

        // New program files belong under these code directories. Other legacy payloads
        // use specific file identities because their siblings can contain user data.
        static bool ProgramPath(string p) {
            return p.StartsWith("/bn/script/", StringComparison.Ordinal) || p.StartsWith("/bn/modules/", StringComparison.Ordinal) ||
                p.StartsWith("/bn/nexus/programs/", StringComparison.Ordinal) || RequiredFiles.Contains(p) ||
                MovieFiles.Contains(p) || DesktopFiles.Contains(p) || p == "/bn/nexus/emelfm.copyright" ||
                p == "/bn/nexus/library/worker" || p == "/bn/data/tex/psbblogo.tm2" ||
                p == "/bn/nexus/library/ps1/capabilities" || p == "/bn/nexus/vmc/nexus-vmc-worker" ||
                p == "/bn/nexus/vmc/fixed-cards.cap" ||
                p.StartsWith("/bn/data/skb/", StringComparison.Ordinal) ||
                p.StartsWith("/bn/im/atok/usr/im/locale/ja/atokserver/help/", StringComparison.Ordinal) ||
                p == "/bn/data/tex/btn_d.tm2" || p == "/bn/data/tex/btn_r.tm2" || p == "/bn/fonts/SGR_SCE.PST";
        }
        internal static bool StatePath(string p) {
            return p.StartsWith("/bn/nexus/appearance/state/", StringComparison.Ordinal) ||
                p.StartsWith("/bn/nexus/game-settings/", StringComparison.Ordinal);
        }
        public PackageRequirements(string profile, RequiredComponent[] components, int version, string[] legacy)
            : this(profile, components, version, legacy, null) { }

        public PackageRequirements(string profile, RequiredComponent[] components, int version, string[] legacy, RequiredRuntime[] runtimes) {
            if (version != 3 || (profile != "third-party-hdd" && profile != "sony-hdd") ||
                components == null || components.Length == 0 || components.Length > 512)
                throw new IOException("Unsupported Nexus profile or component list.");
            Declarative = true;
            hardwareProfile = profile;
            if (runtimes != null && runtimes.Length != 0) {
                // Require the shared runtime even if only PsxCore changes. Before profile
                // markers existed, both adapters could ship the same dashboard binary.
                if (runtimes.Length != 2 || runtimes.Any(r => r == null || !Digest(r.Sha256) ||
                        r.Previous.Length > 32 || r.Previous.Any(h => !Digest(h) || h == r.Sha256) ||
                        r.Previous.Distinct().Count() != r.Previous.Length) ||
                        !runtimes.Any(r => r.Name == RequiredRuntime.Shared && !r.AllowMissing) ||
                        !runtimes.Any(r => r.Name == RequiredRuntime.Psx))
                    throw new IOException("Invalid signed Nexus runtime declarations.");
                Runtimes = runtimes.OrderBy(r => r.Name == RequiredRuntime.Shared ? 0 : 1).ToArray();
            }
            legacyDashboards = legacy ?? new string[0];
            if (legacyDashboards.Any(h => !Digest(h))) throw new IOException("Invalid legacy dashboard fingerprint.");
            files = new Dictionary<string, RequiredComponent>(StringComparer.Ordinal);
            foreach (var c in components) {
                if (c == null || c.Path == null || c.Path.Length > 256 ||
                    !System.Text.RegularExpressions.Regex.IsMatch(c.Path, @"\A(?:/[A-Za-z0-9_.-]+)+\z") ||
                    c.Path.Split('/').Any(s => s == "." || s == "..") || !Digest(c.Sha256) ||
                    c.Permissions < 0 || c.Permissions > 511 || files.ContainsKey(c.Path))
                    throw new IOException("Invalid or duplicate Nexus component.");
                bool protectedFile = c.Path == Launcher || c.Path == Session;
                bool allowed = c.Action == "verify" ? ProgramPath(c.Path) :
                    c.Action == "guarded" ? protectedFile :
                    c.Action == "default" ? StatePath(c.Path) :
                    c.Action == "install" && ProgramPath(c.Path) && !protectedFile && c.Path != Poweroff;
                if (!allowed || (c.Action != "guarded" && c.Previous.Length != 0) ||
                    c.Previous.Any(h => !Digest(h) || h == c.Sha256) || c.Previous.Distinct().Count() != c.Previous.Length)
                    throw new IOException("Unsupported Nexus action or predecessor for " + c.Path);
                files.Add(c.Path, c);
            }
            paths = files.Keys.OrderBy(p => p, StringComparer.Ordinal).ToArray();
            string marker;
            using (var sha = SHA256.Create()) marker = BitConverter.ToString(sha.ComputeHash(Encoding.ASCII.GetBytes(profile + "\n"))).Replace("-", "").ToLowerInvariant();
            if (!files.ContainsKey(ProfileMarker) || files[ProfileMarker].Sha256 != marker || files[ProfileMarker].Action != "install")
                throw new IOException("Signed release needs its hardware profile marker.");
        }
        internal void CheckInstalledProfile(Ext2 volume) {
            var marker = volume.Find(ProfileMarker);
            if (marker != null) {
                if (marker.Kind == 0x8000 && volume.ContentSha256(marker) == Expected(ProfileMarker)) return;
                throw new IOException("Installed Nexus hardware profile differs from " + hardwareProfile + ".");
            }
            var bn = volume.Find("/bn/bn");
            string hash = bn == null || bn.Kind != 0x8000 ? "missing" : volume.ContentSha256(bn);
            if (!legacyDashboards.Contains(hash)) throw new IOException("Package has no " + hardwareProfile + " upgrade path for legacy dashboard /bn/bn SHA-256 " + hash + ". No writes started.");
        }

        static bool Digest(string value) {
            return value != null && value.Length == 64 && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
        }
        public PackageRequirements(string profile, RequiredComponent[] components) {
            paths = components != null && profile == "sony-hdd" && components.Length == RequiredFiles.Length + MovieFiles.Length
                ? RequiredFiles.Concat(MovieFiles).ToArray() : RequiredFiles;
            if (components != null && profile == "third-party-hdd" &&
                    components.Length == RequiredFiles.Length + MovieFiles.Length + DesktopFiles.Length)
                paths = RequiredFiles.Concat(MovieFiles).Concat(DesktopFiles).ToArray();
            if ((profile != "sony-hdd" && profile != "third-party-hdd") ||
                    components == null || components.Length != paths.Length)
                throw new IOException("Unsupported or incomplete Nexus required-fix manifest.");
            files = new Dictionary<string, RequiredComponent>(StringComparer.Ordinal);
            foreach (var component in components) {
                if (component == null || !paths.Contains(component.Path) || !Digest(component.Sha256) || files.ContainsKey(component.Path))
                    throw new IOException("Unsupported or duplicate required component.");
                var previous = component.Previous;
                if (component.Path == Launcher ? previous.Length == 0 || previous.Length > 8 || previous.Any(h => !Digest(h)) ||
                        previous.Contains(component.Sha256) || previous.Distinct().Count() != previous.Length : previous.Length != 0)
                    throw new IOException("Invalid permitted predecessor hashes for " + component.Path + ".");
                files.Add(component.Path, component);
            }
        }

        public string[] Paths { get { return (string[])paths.Clone(); } }
        internal string Expected(string path) { return files[path].Sha256; }
        internal bool CanReplaceLauncher(string digest) { return files[Launcher].Previous.Contains(digest); }
        public Action<Stream> Verifier { get { return Verify; } }

        public void Verify(Stream disk) { Verify(new Overlay(disk)); }

        internal void Verify(Overlay disk) { Verify(disk, false); }
        internal void Verify(Overlay disk, bool installed) {
            var root = new Ext2(disk, LinuxRoot, ExtentBytes);
            var dashboard = new Ext2(disk, Dashboard, ExtentBytes);
            var desktop = HasDesktop ? new Ext2(disk, DesktopVolume, ExtentBytes) : null;
            foreach (string path in paths) {
                var volume = path == Session ? desktop : path.StartsWith("/etc/", StringComparison.Ordinal) ? root : dashboard;
                if (Declarative && installed && files[path].Action == "default") {
                    var entry = volume.Find(path);
                    if (entry == null || entry.Kind != 0x8000) throw new IOException("Missing regular default file: " + path);
                } else VerifyFile(volume, path);
            }
        }

        internal void VerifyFile(Ext2 volume, string path) {
            var entry = volume.Find(path);
            int access = MovieFiles.Contains(path) && path != "/bn/nexus/movies/register" ? 0x100 : 0x40;
            if (path == DesktopConfig || path == Session) access = 0x100;
            if (entry == null || entry.Kind != 0x8000 || (Declarative ? (entry.Mode & 4095) != files[path].Permissions : (entry.Mode & access) == 0) || volume.ContentSha256(entry) != Expected(path))
                throw new IOException("Required Nexus component is missing, has the wrong mode, or differs: " + path + ".");
        }
    }
    public sealed class Change {
        public long Offset;
        public byte[] Before, After;
    }
    public sealed class Overlay {
        readonly Stream input;
        readonly SortedDictionary<long, Change> blocks = new SortedDictionary<long, Change>();
        readonly Dictionary<long, byte[]> reads = new Dictionary<long, byte[]>();
        public Overlay(Stream input) { this.input = input; }
        public byte[] Read(long at, int size) {
            if (at < 0 || size < 0 || at > input.Length - size) throw new IOException("Update read exceeds source.");
            byte[] result = new byte[size];
            int done = 0;
            while (done < size) {
                long start = (at + done) / 4096 * 4096;
                int offset = (int)(at + done - start), n = Math.Min(size - done, 4096 - offset);
                Change block;
                if (blocks.TryGetValue(start, out block)) Array.Copy(block.After, offset, result, done, n);
                else {
                    byte[] sector;
                    if (!reads.TryGetValue(start, out sector)) {
                        // Raw Windows disks require sector-aligned requests,
                        // including small inode and directory-field reads.
                        sector = new byte[4096]; input.Position = start; int got = 0;
                        while (got < sector.Length) { int count = input.Read(sector, got, sector.Length - got); if (count <= 0) throw new EndOfStreamException(); got += count; }
                        if (reads.Count >= 4096) reads.Clear();
                        reads.Add(start, sector);
                    }
                    Array.Copy(sector, offset, result, done, n);
                }
                done += n;
            }
            return result;
        }
        public void Write(long at, byte[] bytes) {
            int done = 0;
            while (done < bytes.Length) {
                long start = (at + done) / 4096 * 4096;
                int offset = (int)(at + done - start), n = Math.Min(bytes.Length - done, 4096 - offset);
                Change block;
                if (!blocks.TryGetValue(start, out block)) {
                    byte[] before = Read(start, 4096);
                    block = new Change { Offset = start, Before = before, After = (byte[])before.Clone() };
                    blocks.Add(start, block);
                }
                Array.Copy(bytes, done, block.After, offset, n); done += n;
            }
        }
        public List<Change> Changes() { return blocks.Values.Where(c => !c.Before.SequenceEqual(c.After)).ToList(); }
    }
    public sealed class Entry {
        public string Path;
        public uint Number;
        public byte[] Inode;
        public ushort Mode { get { return BitConverter.ToUInt16(Inode, 0); } }
        public int Kind { get { return Mode & 0xf000; } }
        public uint Size { get { return BitConverter.ToUInt32(Inode, 4); } }
    }
    public sealed class Ext2 {
        readonly Overlay store;
        readonly long origin, bytes, descriptors;
        readonly uint totalBlocks, totalInodes, firstBlock, blocksPerGroup, inodesPerGroup;
        readonly int inodeSize, groups;
        public readonly int BlockSize;
        static uint U32(byte[] b, int at) { return BitConverter.ToUInt32(b, at); }
        static ushort U16(byte[] b, int at) { return BitConverter.ToUInt16(b, at); }
        byte[] Read(long at, int n) { if (at < 0 || n < 0 || at > bytes - n) throw new IOException("ext2 bounds."); return store.Read(origin + at, n); }
        void Write(long at, byte[] b) { if (at < 0 || at > bytes - b.Length) throw new IOException("ext2 write bounds."); store.Write(origin + at, b); }
        void Put32(long at, uint n) { Write(at, BitConverter.GetBytes(n)); }
        void Put16(long at, ushort n) { Write(at, BitConverter.GetBytes(n)); }
        long Group(int g) { return descriptors + g * 32; }
        public Ext2(Overlay store, long origin, long bytes) {
            this.store = store; this.origin = origin; this.bytes = bytes;
            byte[] s = Read(1024, 1024);
            if (U16(s, 56) != 0xef53 || U32(s, 24) != 2 || U32(s, 76) != 1 || U16(s, 88) != 128 ||
                U32(s, 92) != 0 || U32(s, 96) != 2 || (U32(s, 100) & ~1U) != 0 || U16(s, 58) > 1)
                throw new IOException("Only the checked 4 KiB ext2 layout is supported.");
            BlockSize = 4096; totalInodes = U32(s, 0); totalBlocks = U32(s, 4); firstBlock = U32(s, 20);
            blocksPerGroup = U32(s, 32); inodesPerGroup = U32(s, 40); inodeSize = U16(s, 88);
            if (firstBlock != 0 || totalBlocks * 4096L != bytes || blocksPerGroup == 0 || blocksPerGroup > 32768 ||
                inodesPerGroup == 0 || inodesPerGroup > 32768 || totalInodes == 0) throw new IOException("Unsupported ext2 geometry.");
            groups = (int)((totalBlocks + blocksPerGroup - 1) / blocksPerGroup); descriptors = 4096;
            if (groups > 32 || totalInodes > groups * (long)inodesPerGroup) throw new IOException("Unsupported ext2 groups.");
            for (int g = 0; g < groups; g++) {
                byte[] gd = Read(Group(g), 32);
                uint start = (uint)g * blocksPerGroup, end = Math.Min(start + blocksPerGroup, totalBlocks);
                foreach (int off in new int[] { 0, 4, 8 }) if (U32(gd, off) < start || U32(gd, off) >= end) throw new IOException("Invalid ext2 group metadata.");
                if (U32(gd, 8) + (inodesPerGroup * inodeSize + 4095) / 4096 > end) throw new IOException("Invalid inode table.");
            }
        }
        long InodeOffset(uint number) {
            if (number == 0 || number > totalInodes) throw new IOException("Invalid inode number.");
            int g = (int)((number - 1) / inodesPerGroup);
            uint bit = (number - 1) % inodesPerGroup;
            uint bitmap = U32(Read(Group(g) + 4, 4), 0);
            if ((Read(bitmap * 4096L + bit / 8, 1)[0] & (1 << (int)(bit % 8))) == 0) throw new IOException("Unallocated inode reference.");
            return U32(Read(Group(g) + 8, 4), 0) * 4096L + bit * inodeSize;
        }
        Entry Node(uint number, string path) { return new Entry { Number = number, Path = path, Inode = Read(InodeOffset(number), inodeSize) }; }
        void Save(Entry node) { Write(InodeOffset(node.Number), node.Inode); }
        void CheckBlock(uint block) {
            if (block == 0 || block >= totalBlocks) throw new IOException("Invalid ext2 block pointer.");
            int g = (int)(block / blocksPerGroup); uint bit = block % blocksPerGroup;
            uint bitmap = U32(Read(Group(g), 4), 0);
            byte[] gd = Read(Group(g), 32);
            uint table = U32(gd, 8), tableEnd = table + (inodesPerGroup * (uint)inodeSize + 4095) / 4096;
            uint groupStart = (uint)g * blocksPerGroup;
            bool hasSuper = g == 0 || g == 1 || Power(g, 3) || Power(g, 5) || Power(g, 7);
            if (block == bitmap || block == U32(gd, 4) || (block >= table && block < tableEnd) ||
                (hasSuper && block < groupStart + 2) || (Read(bitmap * 4096L + bit / 8, 1)[0] & (1 << (int)(bit % 8))) == 0)
                throw new IOException("Unallocated or metadata ext2 block reference.");
        }
        uint Pointer(uint block, uint index) { CheckBlock(block); if (index >= 1024) throw new IOException("Pointer bounds."); return U32(Read(block * 4096L + index * 4, 4), 0); }
        uint DataBlock(Entry node, uint index) {
            uint block;
            if (index < 12) block = U32(node.Inode, 40 + (int)index * 4);
            else if ((index -= 12) < 1024) { uint p = U32(node.Inode, 88); block = p == 0 ? 0 : Pointer(p, index); }
            else {
                index -= 1024;
                if (index >= 1024 * 1024) throw new IOException("Triple-indirect files are unsupported.");
                uint p = U32(node.Inode, 92); uint q = p == 0 ? 0 : Pointer(p, index / 1024);
                block = q == 0 ? 0 : Pointer(q, index % 1024);
            }
            if (block != 0) CheckBlock(block);
            return block;
        }
        IEnumerable<byte[]> ContentBlocks(Entry node) {
            if (node.Kind == 0xa000 && U32(node.Inode, 28) == 0) {
                if (node.Size > 60) throw new IOException("Invalid inline symlink.");
                byte[] link = new byte[node.Size];
                Array.Copy(node.Inode, 40, link, 0, link.Length);
                yield return link;
                yield break;
            }
            if ((U32(node.Inode, 32) & 0x00081000) != 0 || U32(node.Inode, 104) != 0 || (node.Kind == 0x8000 && U32(node.Inode, 108) != 0))
                throw new IOException("Unsupported ext2 inode features.");
            byte[] zero = null;
            for (uint i = 0; i * 4096L < node.Size; i++) {
                uint block = DataBlock(node, i);
                int size = (int)Math.Min(4096L, node.Size - i * 4096L);
                if (block != 0) yield return Read(block * 4096L, size);
                else if (size != 4096) yield return new byte[size];
                else {
                    if (zero == null) zero = new byte[4096];
                    yield return zero;
                }
            }
        }
        public byte[] Content(Entry node) {
            if (node.Size > 32 * 1024 * 1024) throw new IOException("Managed ext2 file exceeds 32 MiB: " + node.Path);
            byte[] data = new byte[node.Size];
            int at = 0;
            foreach (byte[] block in ContentBlocks(node)) {
                Array.Copy(block, 0, data, at, block.Length);
                at += block.Length;
            }
            return data;
        }
        public string ContentSha256(Entry node) {
            using (var hash = SHA256.Create()) {
                foreach (byte[] block in ContentBlocks(node)) hash.TransformBlock(block, 0, block.Length, null, 0);
                hash.TransformFinalBlock(new byte[0], 0, 0);
                return BitConverter.ToString(hash.Hash).Replace("-", "").ToLowerInvariant();
            }
        }
        public Dictionary<string, Entry> Children(Entry dir) {
            if (dir.Kind != 0x4000) throw new IOException("A managed parent is not a directory.");
            byte[] data = Content(dir); var result = new Dictionary<string, Entry>(StringComparer.Ordinal);
            for (int at = 0; at < data.Length;) {
                uint number = U32(data, at); int len = U16(data, at + 4), count = data[at + 6];
                if (len < 8 || len % 4 != 0 || len > 4096 - at % 4096 || at + len > data.Length || count > len - 8) throw new IOException("Invalid ext2 directory.");
                if (number != 0) {
                    string name = new UTF8Encoding(false, true).GetString(data, at + 8, count);
                    if (name != "." && name != "..") {
                        if (name.Length == 0 || name.Contains("/") || name.Contains("\0") || result.ContainsKey(name)) throw new IOException("Duplicate or invalid ext2 name.");
                        result.Add(name, Node(number, dir.Path + "/" + name));
                    }
                }
                at += len;
            }
            return result;
        }
        public Dictionary<string, Entry> Tree(string path) {
            var result = new Dictionary<string, Entry>(StringComparer.Ordinal); var visited = new HashSet<uint>();
            Walk(Find(path), result, visited); return result;
        }
        void Walk(Entry node, Dictionary<string, Entry> result, HashSet<uint> visited) {
            if (node == null) return;
            if (result.Count >= 20000) throw new IOException("Excessive ext2 tree.");
            result.Add(node.Path, node);
            if (node.Kind == 0x4000) {
                if (!visited.Add(node.Number)) throw new IOException("Cyclic ext2 directories.");
                foreach (Entry child in Children(node).Values) Walk(child, result, visited);
            }
        }
        public Entry Find(string path) {
            Entry current = Node(2, "");
            foreach (string part in path.Split(new char[] { '/' }, StringSplitOptions.RemoveEmptyEntries)) {
                if (part == "." || part == "..") throw new IOException("Invalid managed path.");
                Entry next; if (!Children(current).TryGetValue(part, out next)) return null; current = next;
            }
            return current;
        }
        void Count(long at, int delta, bool narrow) {
            long value = (narrow ? U16(Read(at, 2), 0) : U32(Read(at, 4), 0)) + (long)delta;
            if (value < 0 || value > (narrow ? 65535L : uint.MaxValue)) throw new IOException("ext2 count overflow.");
            if (narrow) Put16(at, (ushort)value); else Put32(at, (uint)value);
        }
        uint Allocate(bool inode) {
            for (int g = 0; g < groups; g++) {
                if (U16(Read(Group(g) + (inode ? 14 : 12), 2), 0) == 0) continue;
                uint bitmap = U32(Read(Group(g) + (inode ? 4 : 0), 4), 0);
                byte[] bits = Read(bitmap * 4096L, 4096);
                uint count = inode ? Math.Min(inodesPerGroup, totalInodes - (uint)g * inodesPerGroup) : Math.Min(blocksPerGroup, totalBlocks - (uint)g * blocksPerGroup);
                for (uint bit = 0; bit < count; bit++) if ((bits[bit / 8] & (1 << (int)(bit % 8))) == 0) {
                    uint number = (uint)g * (inode ? inodesPerGroup : blocksPerGroup) + bit + (inode ? 1U : 0U);
                    if ((inode && number < 11) || (!inode && number == 0)) throw new IOException("Reserved ext2 allocation is free.");
                    bits[bit / 8] |= (byte)(1 << (int)(bit % 8)); Write(bitmap * 4096L, bits);
                    Count(Group(g) + (inode ? 14 : 12), -1, true); Count(1024 + (inode ? 16 : 12), -1, false);
                    if (!inode) { CheckBlock(number); Write(number * 4096L, new byte[4096]); }
                    return number;
                }
                throw new IOException("ext2 bitmap/free count disagreement.");
            }
            throw new IOException("No free ext2 space for the update.");
        }
        void Release(uint block, HashSet<uint> seen) {
            if (!seen.Add(block)) throw new IOException("Repeated ext2 block allocation.");
            CheckBlock(block); int g = (int)(block / blocksPerGroup); uint bit = block % blocksPerGroup;
            uint bitmap = U32(Read(Group(g), 4), 0); byte[] value = Read(bitmap * 4096L + bit / 8, 1);
            value[0] &= (byte)~(1 << (int)(bit % 8)); Write(bitmap * 4096L + bit / 8, value);
            Count(Group(g) + 12, 1, true); Count(1036, 1, false);
        }
        void FreePointer(uint block, int depth, HashSet<uint> seen) {
            if (block == 0) return;
            if (depth > 0) {
                CheckBlock(block); byte[] pointers = Read(block * 4096L, 4096);
                for (int i = 0; i < 1024; i++) FreePointer(U32(pointers, i * 4), depth - 1, seen);
            }
            Release(block, seen);
        }
        void FreeContent(Entry node) {
            if (U32(node.Inode, 104) != 0 || U32(node.Inode, 100) != 0 || (U32(node.Inode, 32) & 0x00081000) != 0)
                throw new IOException("Unsupported ext2 allocation flags or attributes.");
            var seen = new HashSet<uint>();
            if (!(node.Kind == 0xa000 && U32(node.Inode, 28) == 0)) {
                if (U32(node.Inode, 96) != 0) throw new IOException("Triple-indirect inode cannot be updated.");
                for (int i = 0; i < 12; i++) FreePointer(U32(node.Inode, 40 + i * 4), 0, seen);
                FreePointer(U32(node.Inode, 88), 1, seen); FreePointer(U32(node.Inode, 92), 2, seen);
                if (seen.Count * 8L != U32(node.Inode, 28)) throw new IOException("ext2 allocated-sector count differs.");
            }
        }
        void SetContent(Entry node, byte[] data, ushort mode) {
            FreeContent(node);
            Array.Clear(node.Inode, 40, 60); Array.Copy(BitConverter.GetBytes(mode), 0, node.Inode, 0, 2);
            Array.Copy(BitConverter.GetBytes((uint)data.Length), 0, node.Inode, 4, 4);
            int allocated = 0;
            if ((mode & 0xf000) == 0xa000 && data.Length <= 60) Array.Copy(data, 0, node.Inode, 40, data.Length);
            else {
                uint single = 0, twice = 0; var inner = new Dictionary<uint, uint>();
                for (int at = 0, index = 0; at < data.Length; at += 4096, index++) {
                    uint block = Allocate(false); allocated++;
                    byte[] part = new byte[Math.Min(4096, data.Length - at)]; Array.Copy(data, at, part, 0, part.Length); Write(block * 4096L, part);
                    if (index < 12) Array.Copy(BitConverter.GetBytes(block), 0, node.Inode, 40 + index * 4, 4);
                    else if (index < 1036) {
                        if (single == 0) { single = Allocate(false); allocated++; Array.Copy(BitConverter.GetBytes(single), 0, node.Inode, 88, 4); }
                        Put32(single * 4096L + (index - 12) * 4, block);
                    } else {
                        uint slot = (uint)(index - 1036) / 1024, pointer;
                        if (slot >= 1024) throw new IOException("Managed file too large.");
                        if (twice == 0) { twice = Allocate(false); allocated++; Array.Copy(BitConverter.GetBytes(twice), 0, node.Inode, 92, 4); }
                        if (!inner.TryGetValue(slot, out pointer)) { pointer = Allocate(false); allocated++; inner.Add(slot, pointer); Put32(twice * 4096L + slot * 4, pointer); }
                        Put32(pointer * 4096L + ((index - 1036) % 1024) * 4, block);
                    }
                }
            }
            Array.Copy(BitConverter.GetBytes((uint)allocated * 8), 0, node.Inode, 28, 4);
            Array.Clear(node.Inode, 20, 4); Array.Clear(node.Inode, 108, 4); Save(node);
        }
        static int RecordSize(int len) { return (8 + len + 3) & ~3; }
        static void Record(byte[] data, int at, int size, string name, Entry node) {
            byte[] text = Encoding.UTF8.GetBytes(name); Array.Clear(data, at, size);
            Array.Copy(BitConverter.GetBytes(node.Number), 0, data, at, 4); Array.Copy(BitConverter.GetBytes((ushort)size), 0, data, at + 4, 2);
            data[at + 6] = (byte)text.Length; data[at + 7] = (byte)(node.Kind == 0x4000 ? 2 : node.Kind == 0xa000 ? 7 : 1); Array.Copy(text, 0, data, at + 8, text.Length);
        }
        void AddChild(Entry parent, string name, Entry child) {
            byte[] data = Content(parent); int need = RecordSize(Encoding.UTF8.GetByteCount(name));
            if (need > 264) throw new IOException("Managed name is too long.");
            for (int at = 0; at < data.Length;) {
                int size = U16(data, at + 4), used = U32(data, at) == 0 ? 0 : RecordSize(data[at + 6]);
                if (size - used >= need) {
                    if (used != 0) Array.Copy(BitConverter.GetBytes((ushort)used), 0, data, at + 4, 2);
                    Record(data, at + used, size - used, name, child); SetContent(parent, data, parent.Mode); return;
                }
                at += size;
            }
            int old = data.Length; Array.Resize(ref data, old + 4096); Record(data, old, 4096, name, child); SetContent(parent, data, parent.Mode);
        }
        public bool Install(string path, Entry source, byte[] data) {
            Entry current = Find(path);
            if (current != null) {
                if (current.Kind != source.Kind) throw new IOException("Managed file type changed: " + path);
                if (current.Mode == source.Mode && Content(current).SequenceEqual(data)) return false;
                if (U16(current.Inode, 26) != 1) throw new IOException("Managed file has multiple hard links: " + path);
            } else {
                int slash = path.LastIndexOf('/'); Entry parent = Find(path.Substring(0, slash));
                if (parent == null) throw new IOException("Missing managed parent: " + path);
                current = new Entry { Number = Allocate(true), Path = path, Inode = new byte[inodeSize] };
                Array.Copy(source.Inode, 0, current.Inode, 0, 4); Array.Copy(source.Inode, 8, current.Inode, 8, 12);
                Array.Copy(source.Inode, 24, current.Inode, 24, 2); Array.Copy(BitConverter.GetBytes((ushort)1), 0, current.Inode, 26, 2);
                Save(current); AddChild(parent, path.Substring(slash + 1), current);
            }
            SetContent(current, data, source.Mode); return true;
        }
        internal long ReplaceSingleBlock(Entry node, byte[] data) {
            uint size = U32(node.Inode, 4);
            if (node.Kind != 0x8000 || U16(node.Inode, 26) != 1 || size == 0 || size > BlockSize ||
                data.Length == 0 || data.Length > BlockSize || U32(node.Inode, 28) != BlockSize / 512 ||
                U32(node.Inode, 104) != 0 || (U32(node.Inode, 32) & 0x00081000) != 0)
                throw new IOException("Launcher must occupy a single allocated ext2 block.");
            uint block = DataBlock(node, 0);
            CheckBlock(block);
            long at = block * (long)BlockSize;
            var contents = new byte[BlockSize];
            Array.Copy(data, contents, data.Length);
            Write(at, contents);
            Array.Copy(BitConverter.GetBytes((uint)data.Length), 0, node.Inode, 4, 4);
            Save(node);
            return origin + at;
        }
        public bool RemoveRegularFile(Entry node) {
            if (node.Kind != 0x8000 || U16(node.Inode, 26) != 1) return false;
            int slash = node.Path.LastIndexOf('/');
            Entry parent = Find(node.Path.Substring(0, slash));
            string name = node.Path.Substring(slash + 1);
            byte[] data = Content(parent);
            for (int at = 0; at < data.Length; at += U16(data, at + 4)) {
                if (U32(data, at) != node.Number || Encoding.UTF8.GetString(data, at + 8, data[at + 6]) != name) continue;
                FreeContent(node);
                // A zero inode marks this directory record as unused. Keep its record length.
                Put32(DataBlock(parent, (uint)(at / BlockSize)) * (long)BlockSize + at % BlockSize, 0);
                Write(InodeOffset(node.Number), new byte[inodeSize]);
                uint bit = (node.Number - 1) % inodesPerGroup;
                int group = (int)((node.Number - 1) / inodesPerGroup);
                long bitmapByte = U32(Read(Group(group) + 4, 4), 0) * 4096L + bit / 8;
                byte[] value = Read(bitmapByte, 1);
                value[0] &= (byte)~(1 << (int)(bit % 8));
                Write(bitmapByte, value);
                Count(Group(group) + 14, 1, true);
                Count(1040, 1, false);
                return true;
            }
            throw new IOException("Missing ext2 directory record: " + node.Path);
        }
        public void Directory(string path, Entry source) {
            Entry existing = Find(path); if (existing != null) { if (existing.Kind != 0x4000) throw new IOException("Managed directory replaced by a link."); return; }
            int slash = path.LastIndexOf('/'); Entry parent = Find(path.Substring(0, slash)); if (parent == null) throw new IOException("Missing directory parent.");
            Entry node = new Entry { Number = Allocate(true), Path = path, Inode = new byte[inodeSize] };
            Array.Copy(source.Inode, 0, node.Inode, 0, 4); Array.Copy(source.Inode, 8, node.Inode, 8, 12); Array.Copy(source.Inode, 24, node.Inode, 24, 2);
            Array.Copy(BitConverter.GetBytes((ushort)2), 0, node.Inode, 26, 2); Save(node);
            byte[] data = new byte[4096]; Record(data, 0, 12, ".", node); Record(data, 12, 4084, "..", parent); SetContent(node, data, source.Mode);
            Count(Group((int)((node.Number - 1) / inodesPerGroup)) + 16, 1, true);
            ushort links = U16(parent.Inode, 26); if (links == ushort.MaxValue) throw new IOException("Directory link count overflow.");
            Array.Copy(BitConverter.GetBytes((ushort)(links + 1)), 0, parent.Inode, 26, 2); Save(parent); AddChild(parent, path.Substring(slash + 1), node);
        }
        static bool Power(int n, int p) { while (n > 1 && n % p == 0) n /= p; return n == 1; }
        public void Finish() {
            byte[] super = Read(1024, 1024), table = Read(descriptors, groups * 32);
            for (int g = 1; g < groups; g++) if (g == 1 || Power(g, 3) || Power(g, 5) || Power(g, 7)) {
                byte[] backup = (byte[])super.Clone(); Array.Copy(BitConverter.GetBytes((ushort)g), 0, backup, 90, 2);
                Write(g * blocksPerGroup * 4096L, backup); Write(g * blocksPerGroup * 4096L + 4096, table);
            }
        }
    }
}
