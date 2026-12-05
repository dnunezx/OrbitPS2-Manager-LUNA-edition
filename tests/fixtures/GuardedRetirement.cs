// SPDX-License-Identifier: MIT
// Engine v2 fixture exercises a capability absent from the v1 engine bundle.
using System;
using System.IO;
using System.Linq;
namespace NexusUpdate {
    public static class GuardedRetirement {
        public static Plan Build(Stream source, Stream target, string imageHash, PackageRequirements requirements,
                                 string path, string expected) {
            if (!path.StartsWith("/bn/nexus/programs/", StringComparison.Ordinal) ||
                path == PackageRequirements.ProfileMarker || requirements.Paths.Contains(path) ||
                !System.Text.RegularExpressions.Regex.IsMatch(path, @"\A(?:/[A-Za-z0-9_.-]+)+\z") ||
                path.Split('/').Any(p => p == "." || p == "..") ||
                !System.Text.RegularExpressions.Regex.IsMatch(expected, @"\A[0-9a-f]{64}\z"))
                throw new IOException("Invalid guarded retirement policy.");
            Plan plan = Engine.Build(source, target, imageHash, requirements);
            var overlay = new Overlay(target);
            foreach (var change in plan.Changes) overlay.Write(change.Offset, change.After);
            var volume = new Ext2(overlay, Engine.Dashboard, Engine.DashboardBytes);
            var entry = volume.Find(path);
            if (entry == null) return plan;
            if (entry.Kind != 0x8000 || volume.ContentSha256(entry) != expected || !volume.RemoveRegularFile(entry))
                throw new IOException("Retired program differs from the approved predecessor.");
            volume.Finish();
            plan.Changes = overlay.Changes();
            if (plan.Changes.Any(c => c.Offset < Engine.Dashboard || c.Offset + 4096 > Engine.Dashboard + Engine.DashboardBytes))
                throw new IOException("Retirement escaped the dashboard partition.");
            plan.RemovedFiles = plan.RemovedFiles.Concat(new[] {path}).ToArray();
            return plan;
        }
    }
}
