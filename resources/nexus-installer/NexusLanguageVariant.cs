// SPDX-License-Identifier: MIT
using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Security.Cryptography;
namespace NexusUpdate {
    public sealed class LanguageFile {
        public string Path, SourceSha256, Sha256, File;
    }
    public static class LanguageVariant {
        static string Hash(byte[] data) {
            using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(data)).Replace("-", "").ToLowerInvariant();
        }
        public static bool AllowedPath(string path) {
            return path == "/bn/bn" || path == "/bn/modules/player.so" ||
                path.StartsWith("/bn/script/", StringComparison.Ordinal) ||
                path.StartsWith("/bn/data/skb/", StringComparison.Ordinal) ||
                path == "/bn/data/tex/btn_d.tm2" || path == "/bn/data/tex/btn_r.tm2" || path == "/bn/fonts/SGR_SCE.PST" ||
                path.StartsWith("/bn/im/atok/usr/im/locale/ja/atokserver/help/", StringComparison.Ordinal);
        }
        public static Plan Build(Stream source, LanguageFile[] files) {
            var overlay = new Overlay(source);
            var volume = new Ext2(overlay, Engine.Dashboard, Engine.DashboardBytes);
            foreach (var file in files) {
                if (!AllowedPath(file.Path) || file.Path.Split('/').Any(p => p == "." || p == ".."))
                    throw new IOException("Unsupported language destination.");
                var current = volume.Find(file.Path);
                if (current == null || current.Kind != 0x8000 || volume.ContentSha256(current) != file.SourceSha256)
                    throw new IOException("Language input differs from the pinned Nexus file: " + file.Path);
                byte[] contents = File.ReadAllBytes(file.File);
                if (Hash(contents) != file.Sha256) throw new IOException("Language payload checksum differs.");
                volume.Install(file.Path, current, contents);
            }
            volume.Finish();
            var plan = new Plan { Changes = overlay.Changes(), ExistingHeaders = new HashSet<long>(),
                UpdatedFiles = files.Select(f => f.Path).ToArray(), RemovedFiles = new string[0] };
            if (plan.Changes.Any(c => c.Offset < Engine.Dashboard || c.Offset + 4096 > Engine.Dashboard + Engine.DashboardBytes))
                throw new IOException("Language overlay escaped the dashboard.");
            return plan;
        }
        public static string[] ImageHashes(Stream source, Plan plan) {
            var replacements = plan.Changes.ToDictionary(c => c.Offset, c => c.After);
            using (var full = SHA256.Create()) using (var body = SHA256.Create()) {
                byte[] data = new byte[4 * 1024 * 1024];
                source.Position = 0;
                long position = 0;
                while (position < source.Length) {
                    int wanted = (int)Math.Min(data.Length, source.Length - position), got = 0;
                    while (got < wanted) { int count = source.Read(data, got, wanted - got); if (count == 0) throw new EndOfStreamException(); got += count; }
                    for (int offset = 0; offset < wanted; offset += 4096) {
                        byte[] replacement;
                        if (replacements.TryGetValue(position + offset, out replacement)) Array.Copy(replacement, 0, data, offset, 4096);
                    }
                    full.TransformBlock(data, 0, wanted, null, 0);
                    int skip = position == 0 ? 1024 : 0;
                    body.TransformBlock(data, skip, wanted - skip, null, 0);
                    position += wanted;
                }
                full.TransformFinalBlock(new byte[0],0,0); body.TransformFinalBlock(new byte[0],0,0);
                return new[] {BitConverter.ToString(full.Hash).Replace("-", "").ToLowerInvariant(),
                    BitConverter.ToString(body.Hash).Replace("-", "").ToLowerInvariant()};
            }
        }
        public static Plan ReadPlan(string journal, PackageRequirements requirements) {
            var changes = Engine.ReadJournal(journal);
            if (changes.Any(c => c.Offset < Engine.Dashboard || c.Offset + 4096 > Engine.Dashboard + Engine.DashboardBytes))
                throw new IOException("Language overlay escaped the dashboard.");
            // This preparation transaction writes dashboard blocks in an ordinary
            // image. The caller verifies the full signed derived image afterward.
            return new Plan {Changes=changes,ExistingHeaders=new HashSet<long>(),UpdatedFiles=requirements.Paths,
                RemovedFiles=new string[0]};
        }
    }
}
