import { Component, OnDestroy } from '@angular/core';
import { LucideAngularModule } from 'lucide-angular';
import { LibraryService } from '../../shared/services/library.service';
import { JobsService, ImportJobType } from '../../shared/services/jobs.service';
import { AsyncPipe } from '@angular/common';
import { artTypeLabel, KNOWN_ART_TYPES } from '@shared/constants/artwork-presets';
import {
  ARTWORK_DIMENSIONS,
  DEFAULT_ARTWORK_TYPES,
  DEFAULT_PS1_IMPORT_ARTWORK_TYPES,
  PSBBN_ART_SIZES,
  type ImportArtwork,
  type PsbbnArtSize,
} from '../../../../../src/shared/artwork-options';

const IMPORT_ARTWORK_LABELS: Record<string, string> = {
  COV: 'Front cover',
  ICO: 'Disc icon',
  PSBBN: 'PSBBN square art',
};

interface StagedFile {
  key: string;
  selected: boolean;
  archiveEntry?: string;
  path: string;
  fileName: string;
  gameId: string;
  gameName: string;
  detected: boolean;
  invalid: boolean;
  identificationStatus?: 'identified' | 'ambiguous' | 'unidentified';
  message?: string;
  /** True when `path` is a temp .iso ripped from a drive, not a user-picked file. */
  isTempRip?: boolean;
}

@Component({
  selector: 'app-import',
  imports: [LucideAngularModule, AsyncPipe],
  templateUrl: './import.component.html',
  styleUrl: './import.component.scss',
})
export class ImportComponent implements OnDestroy {
  constructor(
    public _libraryService: LibraryService,
    private _jobs: JobsService,
  ) {}

  importMode: ImportJobType = 'ps2-dvd';
  downloadArtwork = true;
  readonly artworkTypes = KNOWN_ART_TYPES;
  readonly psbbnSizes = PSBBN_ART_SIZES;
  psbbnSize: PsbbnArtSize = PSBBN_ART_SIZES.standard;
  private readonly artworkSelections = {
    ps2: new Set(DEFAULT_ARTWORK_TYPES.PS2),
    psxcore: new Set(DEFAULT_PS1_IMPORT_ARTWORK_TYPES.psxcore),
  };
  psxcoreStatus?: PsxcoreStatus;
  checkingPsxcore = false;

  async refreshPsxcoreStatus() {
    const root = this._libraryService.currentDirectoryValue;
    if (!root) return;
    this.checkingPsxcore = true;
    try { this.psxcoreStatus = await window.libraryAPI.getPsxcoreStatus(root); }
    catch (error: any) { this.psxcoreStatus = { success: false, message: error.message }; }
    finally { this.checkingPsxcore = false; }
  }

  async selectPsxcoreFile(kind: 'pops' | 'iop') {
    const result = await window.libraryAPI.selectPsxcoreFile(kind);
    if (!result.canceled) await this.refreshPsxcoreStatus();
  }

  ngOnDestroy() {
    // Any ripped-but-not-yet-imported temp .iso would otherwise sit orphaned
    // on disk (several GB) once this page is left.
    for (const f of this.staged) {
      if (f.isTempRip) void window.libraryAPI.deleteTempDiscRip(f.path);
    }
  }

  staged: StagedFile[] = [];

  // ── Import from drive (PS2 DVD/CD) ───────────────────
  showDriveSelect = false;
  drives: { device: string; label: string }[] = [];
  selectedDevice = '';
  customDevicePath = '';
  ripping = false;
  /** DVD rip progress (percent-based). */
  ripProgress: { percent: number; stage: string } | null = null;
  /** CD rip progress — redumper has no clean percentage, so raw output lines are shown live. */
  ripLines: string[] = [];
  ripError = '';
  scanning = false;

  get isGameCd(): boolean {
    return this.importMode === 'ps2-cd';
  }
  get isGameDvd(): boolean {
    return this.importMode === 'ps2-dvd';
  }
  get isGamePsx(): boolean {
    return this.importMode === 'ps1';
  }
  get isApp(): boolean {
    return this.importMode === 'apps';
  }

  get selectedArtwork(): Set<string> {
    return this.artworkSelections[this.isGamePsx ? 'psxcore' : 'ps2'];
  }

  artworkLabel(type: string): string {
    return IMPORT_ARTWORK_LABELS[type] ?? artTypeLabel(type);
  }

  artworkResolution(type: string): string {
    if (type === 'PSBBN') return `${this.psbbnSize} × ${this.psbbnSize}`;
    const dimensions = ARTWORK_DIMENSIONS[this.isGamePsx ? 'PS1' : 'PS2'][type];
    return dimensions ? `${dimensions.width} × ${dimensions.height}` : 'Varies by game';
  }

  setArtworkType(type: string, enabled: boolean): void {
    if (enabled) this.selectedArtwork.add(type);
    else this.selectedArtwork.delete(type);
  }

  setAllArtworkTypes(enabled: boolean): void {
    for (const type of this.artworkTypes) this.setArtworkType(type, enabled);
  }

  /**
   * A staged entry is importable once it has a name; disc games additionally
   * need a game id (apps don't have one, and PS1 homebrew without a
   * registered id gets one auto-assigned at import time).
   */
  get readyCount(): number {
    return this.staged.filter(
      (f) => f.selected && (!this.isGamePsx || !f.invalid) && f.gameName && (this.isApp || this.isGamePsx || f.gameId)
    ).length;
  }

  setMode(mode: ImportJobType) {
    this.importMode = mode;
    this.clearStaged();
    if (mode === 'ps1') void this.refreshPsxcoreStatus();
  }

  async openDriveSelect() {
    this.ripError = '';
    this.selectedDevice = '';
    this.customDevicePath = '';
    this.drives = this.isGameCd
      ? await window.libraryAPI.listOpticalDrivesForCd()
      : await window.libraryAPI.listOpticalDrives();
    if (this.drives.length) {
      this.selectedDevice = this.drives[0].device;
    }
    this.showDriveSelect = true;
  }

  cancelDriveSelect() {
    this.showDriveSelect = false;
  }

  async startRip() {
    const device = (this.selectedDevice || this.customDevicePath).trim();
    const dirPath = this._libraryService.currentDirectoryValue;
    if (!device || !dirPath) {
      return;
    }

    this.ripError = '';
    this.ripping = true;
    this.ripProgress = { percent: 0, stage: 'Starting…' };
    this.ripLines = [];

    try {
      const destDir = `${dirPath.replace(/[\\/]$/, '')}/${this.isGameCd ? 'CD' : 'DVD'}`;
      const outputPath = this.isGameCd
        ? await this.runCdRip(device, destDir)
        : await this.runDvdRip(device, destDir);
      if (!outputPath) {
        return;
      }

      this.showDriveSelect = false;
      this.scanning = true;
      try {
        const staged = await this.detectFile(outputPath);
        staged.isTempRip = true;
        staged.fileName = 'Ripped from drive';
        this.staged = [...this.staged, staged];
      } finally {
        this.scanning = false;
      }
    } finally {
      this.ripping = false;
      this.ripProgress = null;
    }
  }

  /** Returns the ripped .iso path on success, or sets ripError and returns undefined. */
  private async runDvdRip(device: string, destDir: string): Promise<string | undefined> {
    window.libraryAPI.onDvdRipProgress((p) => (this.ripProgress = p));
    try {
      const result = await window.libraryAPI.ripPs2DvdFromDrive(device, destDir);
      if (!result?.success || !result.isoPath) {
        this.ripError = result?.message || 'Failed to read the disc.';
        return undefined;
      }
      return result.isoPath;
    } finally {
      window.libraryAPI.removeAllDvdRipProgressListeners();
    }
  }

  /** Returns the ripped .cue path on success, or sets ripError and returns undefined. */
  private async runCdRip(device: string, destDir: string): Promise<string | undefined> {
    window.libraryAPI.onCdRipLine((line) => (this.ripLines = [...this.ripLines, line]));
    try {
      const result = await window.libraryAPI.ripPs2CdFromDrive(device, destDir);
      if (!result?.success || !result.cuePath) {
        this.ripError = result?.message || 'Failed to read the disc.';
        return undefined;
      }
      return result.cuePath;
    } finally {
      window.libraryAPI.removeAllCdRipLineListeners();
    }
  }

  async addFiles() {
    const result = this.isApp
      ? await window.libraryAPI.openAskElfFiles()
      : await window.libraryAPI.openAskGameFiles(
          this.isGameCd || this.isGamePsx,
          this.isGameDvd,
          this.isGamePsx
        );
    if (result?.canceled || !result?.filePaths?.length) {
      return;
    }

    this.scanning = true;
    try {
      for (const path of result.filePaths as string[]) {
        if (this.staged.some((f) => f.path === path)) {
          continue;
        }
        if (this.isGamePsx) {
          const info = await window.libraryAPI.inspectPs1Source(path);
          if (!info.success) {
            this.staged = [...this.staged, { ...this.stageApp(path), invalid: true, message: info.message }];
          } else if (info.discs?.length) {
            // Multi-disc archives are listed unselected for an explicit choice.
            this.staged = [...this.staged, ...info.discs.map(entry => ({
              key: path + '::' + entry, path, archiveEntry: entry, selected: info.discs!.length === 1,
              fileName: entry, gameName: entry.split(/[\\/]/).pop()!.replace(/\.(cue|vcd)$/i, ''),
              gameId: '', detected: false, invalid: false,
              message: info.discs!.length > 1 ? 'Select this disc to include it in the import queue.' : undefined,
            }))];
          } else {
            const staged = await this.detectFile(info.path!);
            if (!this.staged.some(f => f.path === staged.path)) this.staged = [...this.staged, staged];
          }
        } else this.staged = [...this.staged, this.isApp ? this.stageApp(path) : await this.detectFile(path)];
      }
    } finally {
      this.scanning = false;
    }
  }

  private stageApp(path: string): StagedFile {
    const fileName = path.split(/[\\/]/).pop() || path;
    const title = fileName.replace(/\.elf$/i, '');
    return { key: path, selected: true, path, fileName, gameId: '', gameName: title, detected: false, invalid: false };
  }

  private async detectFile(path: string): Promise<StagedFile> {
    const fileName = path.split(/[\\/]/).pop() || path;
    // ISO/ZSO go through the cached resolver: it decompresses ZSO (a raw hex
    // scan never matches compressed data, so it read the whole file and then
    // failed) and remembers the result per file, so re-staging is instant.
    const detect = this.isGamePsx
      ? this._libraryService.tryDeterminePs1GameIdFromHex(path)
      : /\.(iso|zso)$/i.test(path)
        ? this._libraryService.resolveIsoGameId(path)
        : this._libraryService.tryDetermineGameIdFromHex(path);

    let message: string | undefined;
    try {
      const res: any = await detect;
      if (res?.success) {
        if (this.isGamePsx && res.identificationStatus === 'ambiguous') {
          return {
            path,
            fileName,
            // Do not pass the shared internal serial back as a manual override.
            // The backend re-identifies it during import, preserves the serial,
            // and suppresses automatic canonical naming/artwork.
            gameId: '',
            gameName: fileName.replace(/\.(cue|iso|bin|zip)$/i, ''),
            detected: false,
            invalid: false,
            key: path, selected: true, identificationStatus: 'ambiguous',
            message:
              `Shared PS1 serial${res.gameId ? ` ${res.gameId}` : ''}: ` +
              (res.message || 'disc/edition could not be resolved safely.'),
          };
        }
        return {
          key: path, selected: true,
          path,
          fileName,
          gameId: res.gameId || '',
          gameName: res.gameName || fileName.replace(/\.(cue|vcd|iso|zso)$/i, '').replace(/^[A-Z]{4}_\d{3}\.\d{2}\./i, ''),
          detected: true,
          invalid: false,
          identificationStatus: res.identificationStatus,
        };
      }
      message = res?.message;
    } catch (err: any) {
      message = err?.message;
    }

    // PS1 discs with no registered game id (typically homebrew) can still be
    // converted to VCD — the backend auto-assigns a non-conflicting id, so
    // stage them as importable under their filename instead of blocking them.
    if (this.isGamePsx) {
      return {
        key: path, selected: true,
        path,
        fileName,
        gameId: '',
        gameName: fileName.replace(/\.(cue|iso|bin|zip|vcd)$/i, ''),
        detected: false,
        invalid: false,
        message: 'No commercial serial detected. This disc can be installed using its title.',
      };
    }

    return {
      key: path, selected: true,
      path,
      fileName,
      gameId: '',
      gameName: '',
      detected: false,
      invalid: true,
      message,
    };
  }

  removeStaged(key: string) {
    const entry = this.staged.find(f => f.key === key);
    if (entry?.isTempRip) void window.libraryAPI.deleteTempDiscRip(entry.path);
    this.staged = this.staged.filter((f) => f.key !== key);
  }

  clearStaged() {
    for (const f of this.staged) {
      if (f.isTempRip) {
        void window.libraryAPI.deleteTempDiscRip(f.path);
      }
    }
    this.staged = [];
  }

  importAll() {
    const ready = this.staged.filter(
      (f) => f.selected && (!this.isGamePsx || !f.invalid) && f.gameName && (this.isApp || this.isGamePsx || f.gameId)
    );
    if (!ready.length) {
      return;
    }
    const downloadArtwork: ImportArtwork =
      !this.isApp && this.downloadArtwork && this.selectedArtwork.size > 0
        ? { types: this.artworkTypes.filter((type) => this.selectedArtwork.has(type)), psbbnSize: this.psbbnSize }
        : false;
    this._jobs.enqueue(
      ready.map((f) => ({
        type: this.importMode,
        label: f.gameName || f.gameId || f.fileName,
        filePath: f.path,
        gameId: f.gameId,
        gameName: f.gameName,
        downloadArtwork,
        archiveEntry: f.archiveEntry,
        isTempRip: f.isTempRip,
      }))
    );
    this.staged = [];
  }
}
