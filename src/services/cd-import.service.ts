import { constants } from "fs";
import * as fs from "fs/promises";
import path from "path";
import { mergeMultiBin } from "../utils/binmerge";
import { parseCueSheet, getCueDirectory } from "../utils/cue-parser";
import { resolveIsoGameId, tryDetermineGameIdFromHex } from "./game-id-resolver.service";
import { assertAbsent } from "../utils/safe-install";
import { downloadArtByGameId } from "./artwork.service";
import { fillGameMetadata } from "./game-metadata.service";
import { sanitizeGameFilename } from "../utils/sanitize";
import { createLogger, formatBytes } from "../logger";
import { DEFAULT_IMPORT_ARTWORK_TYPES, type ImportArtwork } from "../shared/artwork-options";

const log = createLogger("cd-import");

export interface ImportPs2CdResult {
  success: boolean;
  message?: string;
  isoPath?: string;
  gameId?: string;
  gameName?: string;
}

const RAW_SECTOR_SIZE = 2352;
const ISO_SECTOR_SIZE = 2048;
const COPY_BUFFER_BYTES = 64 * RAW_SECTOR_SIZE; // ~150 KB chunks of whole sectors

/**
 * Determine the byte offset within a 2352-byte raw sector where the 2048-byte
 * user data begins. Different track modes lay sectors out differently.
 */
function userDataOffsetForTrackType(trackType: string): number | null {
  const t = trackType.toUpperCase();
  if (t.startsWith("MODE1/2048")) return 0; // already cooked, just copy
  if (t.startsWith("MODE1/2352")) return 16; // sync(12) + header(4)
  if (t.startsWith("MODE2/2352")) return 24; // sync(12) + header(4) + subheader(8) — assumes Form1
  if (t.startsWith("MODE2/2336")) return 8; // subheader(8)
  return null;
}

/**
 * Convert a raw BIN (CD image) of the first data track into a 2048 byte/sector ISO.
 * Reads in whole-sector chunks, extracts the 2048 user-data bytes, writes them to disk.
 */
async function binToIso(
  binPath: string,
  isoPath: string,
  trackType: string,
  onProgress?: (percent: number) => void
): Promise<void> {
  const offset = userDataOffsetForTrackType(trackType);
  if (offset === null) {
    throw new Error(`Unsupported track type for ISO conversion: ${trackType}`);
  }
  log.verbose(`BIN→ISO: track type ${trackType}, user-data offset ${offset}B/sector`);

  // MODE1/2048 is already a cooked ISO — fast path
  if (offset === 0 && trackType.toUpperCase().startsWith("MODE1/2048")) {
    log.verbose("BIN→ISO: MODE1/2048 already cooked — copying as-is");
    await fs.copyFile(binPath, isoPath, constants.COPYFILE_EXCL);
    if (onProgress) onProgress(100);
    return;
  }

  const stat = await fs.stat(binPath);
  const totalSectors = Math.floor(stat.size / RAW_SECTOR_SIZE);
  log.verbose(
    `BIN→ISO: extracting 2048B/sector from ${formatBytes(stat.size)} (${totalSectors} sectors)`
  );
  if (totalSectors === 0) {
    throw new Error("BIN file is empty or smaller than one sector.");
  }

  const inHandle = await fs.open(binPath, "r");
  const outHandle = await fs.open(isoPath, "wx").catch(async (error) => {
    await inHandle.close();
    throw error;
  });
  try {
    const readBuffer = Buffer.alloc(COPY_BUFFER_BYTES);
    const sectorsPerChunk = Math.floor(COPY_BUFFER_BYTES / RAW_SECTOR_SIZE);
    const writeBuffer = Buffer.alloc(sectorsPerChunk * ISO_SECTOR_SIZE);

    let position = 0;
    let processedSectors = 0;
    let lastReportedPercent = -1;

    while (position < stat.size) {
      const bytesToRead = Math.min(COPY_BUFFER_BYTES, stat.size - position);
      const wholeSectors = Math.floor(bytesToRead / RAW_SECTOR_SIZE);
      if (wholeSectors === 0) break;

      const { bytesRead } = await inHandle.read(
        readBuffer,
        0,
        wholeSectors * RAW_SECTOR_SIZE,
        position
      );
      if (bytesRead === 0) break;

      const sectorsRead = Math.floor(bytesRead / RAW_SECTOR_SIZE);
      for (let i = 0; i < sectorsRead; i++) {
        readBuffer.copy(
          writeBuffer,
          i * ISO_SECTOR_SIZE,
          i * RAW_SECTOR_SIZE + offset,
          i * RAW_SECTOR_SIZE + offset + ISO_SECTOR_SIZE
        );
      }

      await outHandle.write(writeBuffer, 0, sectorsRead * ISO_SECTOR_SIZE);

      position += sectorsRead * RAW_SECTOR_SIZE;
      processedSectors += sectorsRead;

      if (onProgress) {
        const percent = Math.floor((processedSectors / totalSectors) * 100);
        if (percent !== lastReportedPercent) {
          onProgress(percent);
          lastReportedPercent = percent;
        }
      }
    }
  } finally {
    await Promise.all([inHandle.close(), outHandle.close()]);
  }
}

export async function importPs2CdGame(
  filePath: string,
  oplRoot: string,
  overrideGameId: string | undefined,
  overrideGameName: string | undefined,
  downloadArtwork: ImportArtwork,
  onProgress?: (percent: number, stage: string) => void
): Promise<ImportPs2CdResult> {
  let tempDir: string | null = null;

  try {
    const isIso = path.extname(filePath).toLowerCase() === ".iso";
    log.info(`PS2 CD import started: ${filePath}`);
    const cdDir = path.join(oplRoot, "CD");
    const artDir = path.join(oplRoot, "ART");
    await fs.mkdir(cdDir, { recursive: true });
    await fs.mkdir(artDir, { recursive: true });

    let dataPath = filePath;
    let trackType: string | undefined;
    if (!isIso) {
      if (onProgress) onProgress(0, "Parsing CUE sheet");

      // Parse the original cue to find the data track type for sector extraction
      const originalCue = await parseCueSheet(filePath);
      const firstDataTrack = originalCue.files
        .flatMap((f) => f.tracks)
        .find((t) => t.type.toUpperCase().startsWith("MODE"));
      if (!firstDataTrack) {
        log.error(`No data track in CUE ${filePath} — cannot build ISO`);
        return {
          success: false,
          message: "No data track found in CUE sheet — cannot build ISO.",
        };
      }
      trackType = firstDataTrack.type;
      log.verbose(
        `CUE references ${originalCue.files.length} BIN file(s); data track type ${firstDataTrack.type}`
      );

      // Step 1: Merge multi-bin into a single bin (no-op if already single-file)
      if (originalCue.files.length > 1) {
        if (onProgress) onProgress(5, "Merging multi-BIN files");
        log.verbose(`Merging ${originalCue.files.length} BIN files into one`);
        tempDir = await fs.mkdtemp(path.join(cdDir, ".tmp_merge_"));
        const mergeResult = await mergeMultiBin(filePath, tempDir, (p, s) => {
          if (onProgress) onProgress(5 + Math.round(p * 0.2), s);
        });
        dataPath = mergeResult.mergedBinPath;
      } else {
        dataPath = path.join(
          getCueDirectory(filePath),
          originalCue.files[0].filename
        );
      }
    }

    // Step 2: Resolve game ID + name (use overrides if provided, else detect)
    let gameId = overrideGameId?.trim();
    let gameName = overrideGameName?.trim();
    if (!gameId || !gameName) {
      if (onProgress) onProgress(28, "Detecting PS2 game ID");
      log.verbose(`Detecting PS2 game ID from ${path.basename(dataPath)}`);
      const idResult = isIso
        ? await resolveIsoGameId(dataPath)
        : await tryDetermineGameIdFromHex(dataPath);
      if (!idResult.success || !("gameId" in idResult) || !idResult.gameId) {
        log.error(`PS2 CD import: ${idResult.message || "could not determine game ID"}`);
        return {
          success: false,
          message:
            idResult.message || "Could not determine PS2 game ID from the disc image.",
        };
      }
      if (!gameId) gameId = idResult.gameId;
      if (!gameName) {
        const isoTitle = isIso
          ? path.basename(filePath, path.extname(filePath)).replace(/^[A-Z]{4}_\d{3}\.\d{2}\./i, "")
          : "";
        gameName = idResult.gameName || isoTitle || "Unknown";
      }
    } else {
      log.verbose(`Using supplied game ID/name: ${gameId} / ${gameName}`);
    }

    if (sanitizeGameFilename(gameId) !== gameId) {
      return { success: false, message: "The game ID contains characters that cannot be used in a filename." };
    }
    const safeName = sanitizeGameFilename(gameName);
    const isoFilename = `${safeName}.iso`;
    const isoPath = path.join(cdDir, isoFilename);
    await assertAbsent(isoPath);
    await assertAbsent(path.join(cdDir, `${gameId}.${safeName}.iso`));

    if (trackType) {
      onProgress?.(30, "Converting BIN to ISO");
      log.verbose(`Building ISO → ${isoFilename}`);
      await binToIso(dataPath, isoPath, trackType, (percent) => {
        onProgress?.(30 + Math.round(percent * 0.6), "Converting BIN to ISO");
      });
    } else {
      onProgress?.(30, "Copying ISO to CD");
      await fs.copyFile(dataPath, isoPath, constants.COPYFILE_EXCL);
      onProgress?.(90, "ISO copied");
    }

    // Step 4: Cleanup temp merge dir
    if (tempDir) {
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
        log.verbose("Removed temporary merge directory");
      } catch {
        // non-critical
      }
      tempDir = null;
    }

    // Step 5: Artwork
    const artworkOptions = typeof downloadArtwork === "object" ? downloadArtwork : undefined;
    if (artworkOptions ? artworkOptions.types.length > 0 : downloadArtwork) {
      if (onProgress) onProgress(95, "Downloading artwork");
      try {
        await downloadArtByGameId(
          artDir, gameId, "PS2", undefined, artworkOptions?.types ?? DEFAULT_IMPORT_ARTWORK_TYPES.PS2,
          undefined, undefined, undefined, artworkOptions?.psbbnSize,
        );
      } catch {
        // non-critical
      }
    } else {
      const metadata = await fillGameMetadata(oplRoot, [gameId], "PS2");
      for (const result of metadata) if (!result.success) log.warn(`Game metadata: ${result.message}`);
    }
    if (onProgress) onProgress(100, "Import complete");

    log.info(`PS2 CD import complete: ${gameId} (${gameName}) → ${isoFilename}`);
    return {
      success: true,
      isoPath,
      gameId,
      gameName,
    };
  } catch (err: any) {
    log.error(`PS2 CD import failed for ${filePath}:`, err?.message || err);
    // Best-effort cleanup of temp directory on failure
    if (tempDir) {
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    return {
      success: false,
      message: err?.message || String(err),
    };
  }
}
