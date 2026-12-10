// Copyright (c) 2026 dnunezx — original LUNA Edition changes.
/** Electron preload (contextBridge) API exposed on `window.libraryAPI`. */
declare interface PsxcoreStatus {
  success: boolean;
  pops?: { valid: boolean; message: string; path?: string };
  iop?: { valid: boolean; message: string; path?: string };
  readyToLaunch?: false;
  message: string;
}

interface NexusDriveLayout {
  systemBytes: number;
  reservationBytes: number;
  gamesBytes: number;
}

interface NexusSelectedImage {
  image: string;
  release: string;
  diskBytes: number;
  layout: NexusDriveLayout;
  languages?: { code: string; label: string }[];
  languagePack?: boolean;
}

interface NexusDrive {
  token: string;
  number: number;
  model: string;
  serial: string;
  bytes: number;
  layout: string;
  partitions: number;
  offline: boolean;
  logicalSectorBytes: number;
  physicalSectorBytes: number;
  updateEligible: boolean;
  freshEligible: boolean;
  updateReasons: string[];
  freshReasons: string[];
  storage: { reservationBytes: number; gamesBytes: number; usedBytes: number | null; freeBytes: number | null } | null;
}

interface NexusJobProgress {
  jobId: string;
  phase: string;
  message: string;
  percent: number | null;
  done?: number;
  total?: number;
  unit?: string;
  ok?: boolean;
  error?: string;
  warning?: string;
  rollbackVerified?: boolean;
  diskOffline?: boolean | null;
  receipt?: string;
}

type VideoQuality = 'standard' | 'high' | 'psm';

interface VideoImportRow {
  token?: string;
  name: string;
  label?: string;
  error?: string;
  complete?: boolean;
}

declare interface Window {
  nexusManagerAPI?: {
    chooseImage(): Promise<NexusSelectedImage | null>;
    chooseLanguagePack(): Promise<{ name: string } | null>;
    removeLanguagePack(): Promise<void>;
    listDrives(): Promise<NexusDrive[]>;
    startJob(token: string, mode: 'update' | 'fresh', confirmation: string, language?: string): Promise<NexusJobProgress>;
    onJobProgress(callback: (progress: NexusJobProgress) => void): () => void;
    openLog(id: string): Promise<void>;
  };
  orbitVideos?: {
    pick(root: string, quality: VideoQuality): Promise<VideoImportRow[] | null>;
    start(token: string, root: string): Promise<{ name: string; artworkWarning?: string }>;
    generateCovers(root: string): Promise<{ created: number; upToDate: number; failed: number; firstError: string; cancelled: boolean }>;
    cancel(): Promise<void>;
    onProgress(callback: (progress: { token: string; phase: string; percent: number | null }) => void): () => void;
  };
  libraryAPI: {
    /** Open native directory picker. */
    openAskDirectory: () => Promise<any>;

    /** List game files in a directory. */
    getGamesFiles: (dirPath: string) => Promise<any>;

    /** Check whether an OPL directory structure exists. */
    checkOplStructure: (dirPath: string) => Promise<{
      success: boolean;
      existing?: string[];
      missing?: string[];
      message?: string;
    }>;

    /** Create OPL folder structure under a root directory. */
    createOplFolders: (
      dirPath: string,
      folders: string[],
    ) => Promise<{ success: boolean; created?: string[]; message?: string }>;

    /** List USB Advance (UL) games. */
    getULGames: (dirPath: string) => Promise<any>;

    /** List artwork files in the ART folder. */
    getArtFolder: (dirPath: string) => Promise<any>;

    /** Rename a game file and optionally update its CFG. */
    renameGamefile: (
      dirPath: string,
      gameId: string,
      gameName: string,
      nameOnly?: boolean,
    ) => Promise<any>;

    /** Step 1 of PS1 launcher rename — prepare paths and content. */
    renamePs1LauncherStep1: (
      vcdPath: string,
      gameId: string,
      newTitle: string,
    ) => Promise<{
      success: boolean;
      newVcdPath?: string;
      oldElfFile?: string;
      newElfFile?: string;
      newCfgContent?: string;
      newAppsFolder?: string;
      safeNewTitle?: string;
      message?: string;
    }>;

    /** Step 2 of PS1 launcher rename — apply the changes. */
    renamePs1LauncherStep2: (params: {
      newAppsFolder: string;
      oldElfFile?: string;
      newElfFile?: string;
      newCfgContent?: string;
      newTitle: string;
    }) => Promise<{ success: boolean; message?: string }>;

    /** Listen for PS1 rename progress events. */
    onRenamePs1Progress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all PS1 rename progress listeners. */
    removeAllRenamePs1ProgressListeners: () => void;


    /** Listen for PS1 delete progress events. */
    onDeletePs1Progress: (
      callback: (entry: {
        label: string;
        path?: string;
        success: boolean;
        error?: string;
      }) => void,
    ) => void;

    /** Remove all PS1 delete progress listeners. */
    removeAllDeletePs1ProgressListeners: () => void;

    /**
     * Download cover/background art for a game by its ID.
     *
     * `saveAsByType` overrides only the local file name (the wizard fetches
     * `SCR_05` but stores it as `SCR`). `wideSlotFallback` also accepts the
     * remaining indexed variants of a family, so a bulk run fills `SCR`/`SCR2`/
     * `BG` even when the database holds only e.g. `SCR_05`.
     */
    downloadArtByGameId: (
      dirPath: string,
      gameId: string,
      system?: 'PS1' | 'PS2',
      saveAsName?: string,
      artTypes?: string[],
      saveAsByType?: Record<string, string>,
      wideSlotFallback?: boolean,
      psbbnSize?: import('../../../src/shared/artwork-options').PsbbnArtSize,
    ) => Promise<any>;

    /** Check which of the given filenames exist in the art directory. */
    checkArtFilesExist: (
      artDir: string,
      filenames: string[],
    ) => Promise<string[]>;

    /** List the artwork actually available for a game in the art database. */
    listAvailableArt: (
      gameId: string,
      system?: 'PS1' | 'PS2',
    ) => Promise<{
      success: boolean;
      data: { type: string; fileName: string; downloadUrl: string }[];
      message?: string;
    }>;

    /** Import, center-crop, and save a custom 256x256 LUNA PSBBN jacket. */
    importCustomPsbbnArt: (
      oplRoot: string,
      gameId: string,
    ) => Promise<{
      success: boolean;
      cancelled?: boolean;
      savedPath?: string;
      dataUrl?: string;
      message?: string;
    }>;

    /** Try to determine a game ID from a binary file via hex patterns. */
    tryDetermineGameIdFromHex: (filepath: string) => Promise<any>;

    /** Resolve PS2 game ID from an ISO file. */
    resolveIsoGameId: (filepath: string) => Promise<{
      success: boolean;
      gameId?: string;
      gameName?: string;
      message?: string;
      identificationStatus?: 'identified' | 'ambiguous' | 'unidentified';
      identificationMethod?: 'boot' | 'pvd' | 'md5';
      internalGameId?: string;
      discId?: string;
    }>;

    /** Open native file picker for game files (CD/DVD). isGamePsx also allows picking a .zip containing the .cue/.bin. */
    openAskGameFiles: (isGameCd: boolean, isGameDvd: boolean, isGamePsx?: boolean) => Promise<any>;

    /** Identify a PS1 disc from structured disc metadata and verified conflict rules. */
    tryDeterminePs1GameIdFromHex: (filepath: string) => Promise<{
      success: boolean;
      gameId?: string;
      formattedGameId?: string;
      gameName?: string;
      message?: string;
      identificationStatus?: 'identified' | 'ambiguous' | 'unidentified';
      identificationMethod?: 'boot' | 'pvd' | 'md5';
      internalGameId?: string;
      discId?: string;
    }>;

    /** Identify a PS1 disc from a POPS VCD payload. */
    tryDeterminePs1GameIdFromVcd: (filepath: string) => Promise<{
      success: boolean;
      gameId?: string;
      formattedGameId?: string;
      gameName?: string;
      message?: string;
      identificationStatus?: 'identified' | 'ambiguous' | 'unidentified';
      identificationMethod?: 'boot' | 'pvd' | 'md5';
      internalGameId?: string;
      discId?: string;
    }>;

    /**
     * Prepare a CUE/BIN, selected archive disc, or validated existing VCD.
     */
    importPs1Game: (
      cueFilePath: string,
      oplRoot: string,
      downloadArtwork: import('../../../src/shared/artwork-options').ImportArtwork,
      gameId?: string,
      gameName?: string,
      archiveEntry?: string,
    ) => Promise<any>;
    inspectPs1Source: (file: string) => Promise<{ success: boolean; path?: string; discs?: string[]; message?: string }>;
    getPsxcoreStatus: (root: string) => Promise<PsxcoreStatus>;
    selectPsxcoreFile: (kind: 'pops' | 'iop') => Promise<{ canceled: boolean; filePaths: string[] }>;
    validatePs1Vcd: (file: string) => Promise<{ success: boolean; sectors?: number; tracks?: number; bytes?: number; message?: string }>;

    /** Listen for PS1 import progress events. */
    onPs1ImportProgress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all PS1 import progress listeners. */
    removeAllPs1ImportProgressListeners: () => void;

    /** Import a PS2 CD game from ISO or CUE. */
    importPs2CdGame: (
      cueFilePath: string,
      oplRoot: string,
      gameId: string | undefined,
      gameName: string | undefined,
      downloadArtwork: import('../../../src/shared/artwork-options').ImportArtwork,
    ) => Promise<any>;

    /** Listen for PS2 CD import progress events. */
    onPs2CdImportProgress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all PS2 CD import progress listeners. */
    removeAllPs2CdImportProgressListeners: () => void;

    /** Compress an ISO to ZSO format. */
    compressIsoToZso: (
      isoPath: string,
      zsoPath: string,
      deleteOriginal: boolean,
    ) => Promise<any>;

    /** Listen for ZSO compression progress events. */
    onZsoCompressProgress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all ZSO compression progress listeners. */
    removeAllZsoCompressProgressListeners: () => void;

    /** Decompress a ZSO back to a plain ISO. */
    decompressZsoToIso: (
      zsoPath: string,
      isoPath: string,
      deleteOriginal: boolean,
    ) => Promise<any>;

    /** Listen for ZSO decompression progress events. */
    onZsoDecompressProgress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all ZSO decompression progress listeners. */
    removeAllZsoDecompressProgressListeners: () => void;

    /** Convert a VCD (POPS/PS1) image back to BIN/CUE. */
    convertVcdToBin: (
      vcdPath: string,
      binPath: string,
      cuePath: string,
      deleteOriginal: boolean,
    ) => Promise<any>;

    /** Listen for VCD -> BIN/CUE conversion progress events. */
    onVcdToBinProgress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all VCD -> BIN/CUE conversion progress listeners. */
    removeAllVcdToBinProgressListeners: () => void;

    /** List all APPS folders (ELF homebrew). */
    getApps: (oplRoot: string) => Promise<{
      success: boolean;
      apps: {
        folder: string;
        title: string;
        boot: string;
        path: string;
        sizeBytes: number;
      }[];
      message?: string;
    }>;

    /** List all PS1 POPStarter launchers in APPS. */
    getPs1Launchers: (oplRoot: string) => Promise<{
      success: boolean;
      launchers: {
        folder: string;
        title: string;
        boot: string;
        path: string;
        sizeBytes: number;
        gameId?: string;
      }[];
      message?: string;
    }>;

    /** Update the title.cfg of a PS1 launcher. */
    updatePs1TitleCfg: (
      launcherPath: string,
      newTitle: string,
      gameId?: string,
    ) => Promise<{ success: boolean; message?: string }>;

    /** Open native file picker for ELF files. */
    openAskElfFiles: () => Promise<any>;

    /** Import an ELF file as a homebrew app. */
    importApp: (
      oplRoot: string,
      elfPath: string,
      title: string,
    ) => Promise<{ success: boolean; folder?: string; message?: string }>;

    /** List optical (CD/DVD) drives detected on this machine, best-effort. */
    listOpticalDrives: () => Promise<{ device: string; label: string }[]>;

    /** Rip a PS2 DVD from an optical drive into a temp .iso under destDir. */
    ripPs2DvdFromDrive: (
      devicePath: string,
      destDir: string,
    ) => Promise<{ success: boolean; isoPath?: string; message?: string }>;

    /** Listen for DVD rip progress events. */
    onDvdRipProgress: (
      callback: (progress: { percent: number; stage: string }) => void,
    ) => void;

    /** Remove all DVD rip progress listeners. */
    removeAllDvdRipProgressListeners: () => void;

    /** List optical drives addressed the way the bundled redumper CLI expects. */
    listOpticalDrivesForCd: () => Promise<{ device: string; label: string }[]>;

    /** Rip a PS2 CD from an optical drive via the bundled redumper CLI into a temp .cue/.bin under destDir. */
    ripPs2CdFromDrive: (
      devicePath: string,
      destDir: string,
    ) => Promise<{ success: boolean; cuePath?: string; message?: string }>;

    /** Listen for raw redumper output lines during a CD rip. */
    onCdRipLine: (callback: (line: string) => void) => void;

    /** Remove all CD rip line listeners. */
    removeAllCdRipLineListeners: () => void;

    /** Delete a temp disc rip file/cue (only succeeds for our own temp naming; also removes a cue's referenced bin(s)). */
    deleteTempDiscRip: (
      filePath: string,
    ) => Promise<{ success: boolean; message?: string }>;

    /** Delete an APPS folder. */
    deleteApp: (
      oplRoot: string,
      folder: string,
    ) => Promise<{ success: boolean; message?: string }>;

    /** Delete an APPS folder with per-file progress reporting. */
    deleteAppWithProgress: (
      oplRoot: string,
      folder: string,
      bootName?: string,
    ) => Promise<{ success: boolean; entries: Array<{ label: string; path?: string; success: boolean; error?: string }> }>;

    /** Listen for app delete progress events. */
    onDeleteAppProgress: (
      callback: (entry: { label: string; path?: string; success: boolean; error?: string }) => void,
    ) => void;

    /** Remove all app delete progress listeners. */
    removeAllDeleteAppProgressListeners: () => void;

    /** List all virtual memory cards (VMC). */
    listVmc: (oplRoot: string) => Promise<{
      success: boolean;
      cards: { name: string; sizeBytes: number; sizeMb: number }[];
      message?: string;
    }>;

    /** Check which VMC slots exist for a PS1 game. */
    checkPopsVmc: (
      oplRoot: string,
      gameTitle: string,
    ) => Promise<{
      success: boolean;
      slot0: string | null;
      slot1: string | null;
    }>;

    /** Create a new virtual memory card. */
    createVmc: (
      oplRoot: string,
      name: string,
      sizeMb: number,
    ) => Promise<{ success: boolean; name?: string; message?: string }>;

    /** Delete a virtual memory card. */
    deleteVmc: (
      oplRoot: string,
      name: string,
    ) => Promise<{ success: boolean; message?: string }>;

    /** Read and parse an APPS `title.cfg` file. */
    readAppTitleCfg: (
      oplRoot: string,
      folder: string,
    ) => Promise<{
      success: boolean;
      title?: string;
      boot?: string;
      gameId?: string;
      developer?: string;
      release?: string;
      ratingText?: string;
      rating?: string;
      description?: string;
      parentalText?: string;
      parental?: string;
      playersText?: string;
      message?: string;
    }>;
    /** Read a game CFG file (`CFG/<gameId>.cfg`). */
    readGameCfg: (
      oplRoot: string,
      gameId: string,
    ) => Promise<{ success: boolean; entries: Record<string, string>; message?: string }>;

    lookupGameMetadata: (gameId: string) => Promise<{ success: boolean; entries: Record<string, string>; message?: string }>;
    fillGameMetadata: (oplRoot: string, gameIds: string[], system?: 'PS1' | 'PS2') => Promise<{ gameId: string; success: boolean; entries: Record<string, string>; changed?: boolean; message?: string }[]>;
    patchGameCfg: (oplRoot: string, gameId: string, changes: Record<string, string | null>) => Promise<{ success: boolean; message?: string }>;

    /** Write entries to a game CFG file. */
    writeGameCfg: (
      oplRoot: string,
      gameId: string,
      entries: Record<string, string>,
    ) => Promise<{ success: boolean; message?: string }>;

    /** Delete a game and all related files (CFG, ART, launcher, etc.). */
    deleteGameAndRelatedFiles: (
      gamePath: string,
      artDir: string,
      gameId: string,
      launcherFolder?: string,
      bootName?: string,
    ) => Promise<{
      success: boolean;
      entries: Array<{ label: string; path?: string; success: boolean; error?: string }>;
      message?: string;
    }>;

    /** Move a file from source to destination. */
    moveFile: (sourcePath: string, destPath: string, gameName?: string) => Promise<any>;

    /** Listen for file move progress events. */
    onMoveFileProgress: (
      callback: (progress: {
        percent: number;
        copiedMB: number;
        totalMB: number;
        elapsed: number;
      }) => void,
    ) => void;

    /** Remove all file move progress listeners. */
    removeAllMoveFileProgressListeners: () => void;

    /** Listen for main-process log entries. */
    onMainLog: (
      callback: (entry: {
        level: string;
        location?: string;
        message: string;
        timestamp: string;
      }) => void,
    ) => void;

    /** Remove all main-log listeners. */
    removeAllMainLogListeners: () => void;

    /** Toggle the global loading overlay. */
    setLoadingState: (isLoading: boolean) => void;

    /** Read all application settings. */
    getSettings: () => Promise<AppSettings>;

    /** Update a single application setting. */
    setSetting: <K extends keyof AppSettings>(
      key: K,
      value: AppSettings[K],
    ) => Promise<AppSettings>;

    /** Check whether a directory exists on disk. */
    directoryExists: (dirPath: string) => Promise<boolean>;

    /** Check for application updates. */
    checkForUpdates: () => Promise<UpdateCheckResult>;

    /** Open a URL in the default system browser. */
    openExternal: (url: string) => Promise<boolean>;
  };

  windowAPI: {
    /** Node's `process.platform` for the main process (e.g. 'win32', 'linux', 'darwin'). */
    platform: () => Promise<NodeJS.Platform>;

    /** Whether the platform WM supports minimize and maximize (false on tiling WMs). */
    canWindowControls: () => Promise<{ canMinimize: boolean; canMaximize: boolean }>;

    /** Detected desktop environment or window manager on Linux (empty on other platforms). */
    wmInfo: () => Promise<{ name: string; env: Record<string, string> }>;

    /** Minimize the current window. */
    minimize: () => void;

    /** Toggle the current window between maximized and restored. */
    maximizeToggle: () => void;

    /** Close the current window. */
    close: () => void;

    /** Whether the current window is currently maximized. */
    isMaximized: () => Promise<boolean>;

    /** Listen for maximize/unmaximize state changes. */
    onMaximizedChange: (callback: (isMaximized: boolean) => void) => void;

    /** Remove all maximized-change listeners. */
    removeAllMaximizedChangeListeners: () => void;
  };
}

/** Result of an update check against the release server. */
declare interface UpdateCheckResult {
  /** Whether a newer version is available. */
  updateAvailable: boolean;
  /** Currently installed version. */
  currentVersion: string;
  /** Latest available version (if update is available). */
  latestVersion?: string;
  /** URL to the release page. */
  releaseUrl?: string;
  /** Name/title of the latest release. */
  releaseName?: string;
  /** Error message if the check failed. */
  error?: string;
}

/** Application-wide settings persisted to disk. */
declare interface AppSettings {
  /** Most recently opened OPL root directory. */
  lastDirectory?: string;
  /** Whether to auto-reconnect to the last directory on startup. */
  autoReconnect: boolean;
  /** Last-picked PS1 launcher style on the Import screen. */
  psxcoreFiles?: { pops?: string; iop?: string };
  /** UI color theme. "system" follows the OS light/dark preference (OrbitPS2 only). */
  theme: 'orbitps2' | 'orbitps2-light' | 'legacy' | 'system';
}
