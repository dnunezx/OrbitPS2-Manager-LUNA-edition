import * as fs from "fs/promises";
import path from "path";
import { mergeMultiBin } from "../utils/binmerge";
import { convertToVcd } from "../utils/cue2pops";
import { resolveCueBin } from "../utils/cue-parser";
import { extractSelectedDiscZip } from "../utils/zip-extract";
import { tryDeterminePs1GameIdFromHex, tryDeterminePs1GameIdFromVcd } from "./game-id-resolver.service";
import { constants } from "fs";
import { inspectCue, resolvePs1Source } from "./ps1-source.service";
import { validateVcd } from "../utils/psxcore-vcd";
import { requireSpace, publishFile, uniqueVcdPath, ensureChildDirectory } from "../utils/safe-install";
import { downloadArtByGameId } from "./artwork.service";
import { sanitizeGameFilename } from "../utils/sanitize";
import { describeFileAccessError } from "../utils/file-access-error";
import { createLogger } from "../logger";
import { DEFAULT_PS1_IMPORT_ARTWORK_TYPES, type ImportArtwork } from "../shared/artwork-options";

const log = createLogger("ps1-import");

export interface ImportPs1Result {
  success: boolean;
  message?: string;
  vcdPath?: string;
  gameId?: string;
  gameName?: string;
  readyToLaunch?: boolean;
  identificationStatus?: "identified" | "ambiguous" | "unidentified";
}

export async function importPs1Game(
  source: string, oplRoot: string, downloadArtwork: ImportArtwork,
  overrideGameId?: string, overrideGameName?: string,
  onProgress?: (percent: number, stage: string) => void, archiveEntry?: string
): Promise<ImportPs1Result> {
  let zipTempDir: string | undefined, workDir: string | undefined;
  try {
    const popsDir = path.join(oplRoot, "POPS"), artDir = path.join(oplRoot, "ART");
    await ensureChildDirectory(oplRoot, "POPS");
    let resolved = await resolvePs1Source(source);
    if (/\.zip$/i.test(resolved)) {
      onProgress?.(2, "Extracting selected disc");
      const extracted = await extractSelectedDiscZip(resolved, archiveEntry);
      zipTempDir = extracted.tempDir; resolved = extracted.discPath;
    }
    const isVcd = /\.vcd$/i.test(resolved);
    const preflight = isVcd ? { bytes: (await validateVcd(resolved)).bytes, sourceBytes: 0, sheet: undefined } : await inspectCue(resolved);
    await requireSpace(popsDir, preflight.bytes * 2 + (preflight.sheet && preflight.sheet.files.length > 1 ? preflight.sourceBytes : 0));
    let gameId = overrideGameId?.trim().toUpperCase() || "";
    if (gameId && !/^[A-Z]{4}_\d{3}\.\d{2}$/.test(gameId)) throw new Error("Game ID must use SLUS_123.45 format, or be left blank.");
    onProgress?.(10, "Detecting PS1 game ID");
    const id = isVcd ? await tryDeterminePs1GameIdFromVcd(resolved) : await tryDeterminePs1GameIdFromHex(resolved);
    if (!gameId && id.success && "gameId" in id) gameId = id.gameId || "";
    const identificationStatus = 'identificationStatus' in id ? id.identificationStatus : undefined;
    const isAmbiguous = identificationStatus === 'ambiguous';
    const sourceStem = path.basename(resolved, path.extname(resolved));
    const sourceTitle = sourceStem.replace(/^[A-Z]{4}_\d{3}\.\d{2}\./i, "");
    let gameName = overrideGameName?.trim() || (!isAmbiguous && id.success && "gameName" in id ? id.gameName : "") || sourceTitle;
    const identity = archiveEntry || sourceStem;
    const disc = identity.match(/(?:disc|disk|cd)[ _.-]*(\d+)/i);
    if (disc && !new RegExp('(?:disc|disk|cd)[ _.-]*' + disc[1] + '(?:\\D|$)', 'i').test(gameName)) gameName += ' (Disc ' + disc[1] + ')';
    if (archiveEntry && !disc && path.dirname(archiveEntry) !== "." && gameName === sourceStem)
      gameName += ' (' + path.basename(path.dirname(archiveEntry)) + ')';
    const sanitizedName = sanitizeGameFilename(gameName).replace(/\x7f/g, "");
    const stem = gameId ? gameId + '.' + sanitizedName : sanitizedName;
    const vcdPath = await uniqueVcdPath(popsDir, stem);
    workDir = await fs.mkdtemp(path.join(popsDir, ".luna-import-"));
    const tempVcd = path.join(workDir, "disc.VCD");
    if (isVcd) {
      onProgress?.(35, "Copying existing VCD");
      const before = await fs.stat(resolved);
      await fs.copyFile(resolved, tempVcd, constants.COPYFILE_EXCL);
      const after = await fs.stat(resolved);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("Source VCD changed during import.");
      const staged = await fs.open(tempVcd, "r+");
      try { await staged.sync(); } finally { await staged.close(); }
    } else {
      let bin: string, cue = resolved;
      if (preflight.sheet!.files.length > 1) {
        const merged = await mergeMultiBin(resolved, workDir, (p, stage) => onProgress?.(15 + Math.round(p * 0.2), stage));
        bin = merged.mergedBinPath; cue = merged.mergedCuePath;
      } else bin = await resolveCueBin(cue, preflight.sheet!.files[0].filename);
      await convertToVcd(bin, cue, tempVcd, (p, stage) => onProgress?.(35 + Math.round(p * 0.5), stage));
    }
    await validateVcd(tempVcd);
    onProgress?.(86, "Installing validated VCD");
    await publishFile(tempVcd, vcdPath, validateVcd);
    if (downloadArtwork && gameId && !isAmbiguous) {
      const artworkOptions = typeof downloadArtwork === "object" ? downloadArtwork : undefined;
      const types = artworkOptions?.types ?? DEFAULT_PS1_IMPORT_ARTWORK_TYPES.psxcore;
      try {
        if (types.length) {
          await ensureChildDirectory(oplRoot, "ART");
          await downloadArtByGameId(
            artDir, gameId, "PS1", gameId, types, true,
            undefined, undefined, artworkOptions?.psbbnSize,
          );
        }
      } catch { /* Artwork availability does not invalidate the installed disc. */ }
    }
    const action = isVcd ? "Validated" : "Converted";
    const message = action + " and installed for PSXCore. Console launch requires LUNA discovery and PSXCore handoff integration.";
    onProgress?.(100, message);
    return { success: true, vcdPath, gameId, gameName, message, identificationStatus, readyToLaunch: false };
  } catch (err: any) {
    log.error('PS1 import failed:', err?.message || err);
    return { success: false, message: describeFileAccessError(err) };
  } finally {
    for (const dir of [workDir, zipTempDir]) if (dir) await fs.rm(dir, { recursive: true, force: true })
      .catch(error => log.warn(`Could not clean owned import staging ${dir}: ${error.message}`));
  }
}
