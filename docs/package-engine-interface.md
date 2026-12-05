# Nexus package engine interface 1

The optional signed `nexus-engine.json` beside the selected `.img` describes
the package independently of its engine-owned `nexus-package.json`. Orbit
checks this envelope before the legacy package parser. Existing packages
without the sidecar retain their v1-v3 path.

The envelope uses `format` = `nexus-engine-package`, `version` = 1 and an
RSA-3072 SHA-256 signature in `nexus-engine.sig`. The current embedded Nexus
release key authorizes executable engines as well as release payloads.
Key delegation, rotation and revocation require subsequent implementation.

Required fields include `release`, `profile`, `modes` with both `fresh` and
`update` true, `system.name`, `fresh.name`, `fresh.diskBytes`,
`reservationBytes`, `packageManifest` = `nexus-package.json`, and `engine`
with `interface` = 1, a `version`, `platform`, `arch` and `entry` under
`engine/`. `files` binds every payload and engine dependency by relative
`name`, exact `bytes` and lowercase SHA-256. Paths use ASCII components
and forward slashes. Links and duplicate case-insensitive names are refused.

Interface 1 invokes the signed PowerShell entry with `-RequestPath` and
`-RequestSha256`. It uses the existing version 1 job request, progress and
result protocol. Inspection, planning, cancellation and standalone recovery
commands are future interface work. Unknown engine operations remain opaque
to Orbit. The engine owns detailed disk-layout and migration policy.

Orbit verifies the envelope at selection and rebinds it at job start. The
elevated bootstrap independently verifies signatures and all file hashes,
holds read locks on inputs, and copies engine code to an administrator-owned
directory. Staged code is hashed and locked before execution. The original
package and staging directory are retained for recovery development. Existing
writer target checks, journals and rollback remain in use. Automatic recovery
discovery and resume using retained engines are subsequent work.

`-FileBackedTest` on the bootstrap is for explicitly signed development
engines and `file-model` targets. The normal drive inventory supplies physical
targets. File-backed previews run without a Windows elevation prompt.

This first interface targets Windows x64. It establishes engine dispatch
and permits testing two engine versions with the same Orbit source/build.
Physical installation and a public distribution require the profile-specific
dual-mode and hardware acceptance gates.
