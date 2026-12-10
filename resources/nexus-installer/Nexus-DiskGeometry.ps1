# SPDX-License-Identifier: MIT
function GetNexusCapacityReason([long]$Bytes) {
    if ($Bytes -lt (8623489024L + 64MB)) { return 'Drive is too small for the Nexus reservation and game volume' }
    if ($Bytes -gt (4294967294L * 512L)) { return 'Capacity exceeds the Nexus MBR limit (about 2 TiB)' }
    if ($Bytes % 512) { return 'Capacity is not a whole number of 512-byte sectors' }
}
