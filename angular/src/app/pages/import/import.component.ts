import { Component, OnDestroy, OnInit } from '@angular/core';
import { LucideAngularModule } from 'lucide-angular';
import { LibraryService } from '../../shared/services/library.service';
import { JobsService, ImportJobType } from '../../shared/services/jobs.service';
import { SettingsService } from '../../shared/services/settings.service';
import { AsyncPipe } from '@angular/common';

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
export class ImportComponent implements OnInit, OnDestroy {
  constructor(
    public _libraryService: LibraryService,
    private _jobs: JobsService,
    private _settings: SettingsService
  ) {}

  importMode: ImportJobType = 'ps2-dvd';
  downloadArtwork = true;
  /** PS2 DVD only: keep the original filename (new OPL convention). */
  keepOriginalName = false;
  elfPrefix = 'XX.';
  /** PS1 preparation target, persisted independently of the disc-type choice. */
  launcherMode: 'popstarter' | 'popsloader' | 'psxcore' = 'popstarter';
  /** PS1 only: VCD art naming convention. */
  vcdArtNaming: 'gameId' | 'filename' = 'gameId';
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

  async ngOnInit() {
    const settings = await this._settings.load();
    if (settings.ps1LauncherMode) {
      this.launcherMode = settings.ps1LauncherMode;
    }
    if (this.launcherMode === 'psxcore') await this.refreshPsxcoreStatus();
  }

  ngOnDestroy() {
    // Any ripped-but-not-yet-imported temp .iso would otherwise sit orphaned
    // on disk (several GB) once this page is left.
    for (const f of this.staged) {
      if (f.isTempRip) void window.libraryAPI.deleteTempDiscRip(f.path);
    }
  }

  setLauncherMode(mode: 'popstarter' | 'popsloader' | 'psxcore') {
    this.launcherMode = mode;
    void this._settings.set('ps1LauncherMode', mode);
    if (mode === 'psxcore') void this.refreshPsxcoreStatus();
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
        return {
          key: path, selected: true,
          path,
          fileName,
          gameId: res.gameId || '',
          gameName: res.gameName || fileName.replace(/\.(cue|vcd|iso|zso)$/i, '').replace(/^[A-Z]{4}_\d{3}\.\d{2}\./i, ''),
          detected: true,
          invalid: false,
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
    const entry = this.staged.find((f) => f.key === key);
    if (entry?.isTempRip) {
      void window.libraryAPI.deleteTempDiscRip(entry.path);
    }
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
    this._jobs.enqueue(
      ready.map((f) => ({
        type: this.importMode,
        label: f.gameName || f.gameId || f.fileName,
        filePath: f.path,
        gameId: f.gameId,
        gameName: f.gameName,
        downloadArtwork: this.downloadArtwork,
        elfPrefix: this.isGamePsx ? this.elfPrefix : undefined,
        launcherMode: this.isGamePsx ? this.launcherMode : undefined,
        archiveEntry: f.archiveEntry,
        keepOriginalName: this.isGameDvd ? this.keepOriginalName : undefined,
      }))
    );
    this.staged = [];
  }
}
