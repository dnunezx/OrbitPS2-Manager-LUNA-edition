import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { Game } from '@shared/types/game.type';

import { LibraryService } from '@shared/services/library.service';
import { JobsService } from '@shared/services/jobs.service';
import { ConfirmDialogService } from '@shared/services/confirm-dialog.service';
import { LucideAngularModule } from 'lucide-angular';

export type GamecardViewMode = 'grid' | 'list';

export type GameDialogRequest = { game: Game } & (
  | { kind: 'settings' | 'rename' | 'artwork' }
  | { kind: 'delete-ps1' | 'delete-app'; deleteArtwork: boolean }
);

/**
 * Displays a single game in either grid or list view.
 *
 * Handles artwork rendering, system badges, format labels, and all
 * game-specific actions: configuration editing, renaming, artwork
 * fetching, ZSO compression, and deletion (PS2 / PS1 / App variants).
 */
@Component({
  selector: 'app-gamecard',
  imports: [
    LucideAngularModule,
  ],
  templateUrl: './gamecard.component.html',
  styleUrl: './gamecard.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GamecardComponent {
  /** The game data to render — undefined while the library is loading. */
  readonly game = input<Game | undefined>(undefined);

  /** Whether the library is currently in grid or list view. */
  readonly viewMode = input<GamecardViewMode>('grid');

  /** Emitted when the user clicks the card body to view details. */
  readonly viewDetails = output<Game>();
  readonly dialogRequested = output<GameDialogRequest>();

  // ── Artwork ──────────────────────────────────────────────────────────

  /** The best art asset for the current view mode (ICO in list, COV in grid). */
  readonly displayArt = computed(() => {
    const g = this.game();
    const vm = this.viewMode();
    if (g && Array.isArray(g.art)) {
      const artType = vm === 'list' ? 'ICO' : 'COV';
      return g.art.find((a) => a.type?.toUpperCase() === artType);
    }
    return undefined;
  });

  /** Base64 data-URL of the selected artwork, or null if none found. */
  readonly artSrc = computed(() => {
    const a = this.displayArt();
    return a ? `data:image/png;base64,${a.base64}` : null;
  });

  // ── Labels & badges ──────────────────────────────────────────────────

  /** Human-readable system label for the badge chip. */
  readonly displaySystemLabel = computed(() => {
    const g = this.game();
    if (g?.isPs1Launcher) return 'PS1 App';
    if (g?.system === 'PS1') return 'PS1';
    if (g?.system === 'APPS') return 'APP';
    return 'PS2';
  });

  /** Whether this game is a regular (non-PS1-launcher) ELF app. */
  readonly isApp = computed(() => {
    const g = this.game();
    return g?.system === 'APPS' && !g?.isPs1Launcher;
  });

  /** Whether this game is a PS1 launcher app. */
  readonly isPs1LauncherApp = computed(() => {
    const g = this.game();
    return g?.system === 'APPS' && !!g?.isPs1Launcher;
  });

  /** Format label shown in the chip — "ELF" for regular apps, otherwise format/extension. */
  readonly formatLabel = computed(() => {
    const g = this.game();
    if (g?.system === 'APPS' && !g?.isPs1Launcher) return 'ELF';
    return g?.format || g?.extension || '';
  });

  // ── Action availability ──────────────────────────────────────────────

  /** Whether a PS2 ISO can be compressed to ZSO. */
  readonly canCompressZso = computed(() => {
    const g = this.game();
    if (!g) return false;
    const system = g.system ?? 'PS2';
    const isIso = g.format === 'ISO' || g.extension?.toLowerCase() === 'iso';
    return system === 'PS2' && isIso;
  });

  /** Whether a PS2 ZSO can be decompressed back to an ISO. */
  readonly canDecompressZso = computed(() => {
    const g = this.game();
    if (!g) return false;
    const system = g.system ?? 'PS2';
    const isZso = g.format === 'ZSO' || g.extension?.toLowerCase() === '.zso';
    return system === 'PS2' && isZso;
  });

  /** Whether a PS1 VCD can be converted back to BIN/CUE. */
  readonly canConvertVcdToBin = computed(() => {
    const g = this.game();
    if (!g) return false;
    // Games in POPS/ get format 'POPS' rather than 'VCD' (see
    // LibraryService.parseSingleFile); games in a top-level VCD/ folder
    // (RiptOPL/POPSLoader layout) get 'VCD'. Both are .VCD disc images.
    const isVcd =
      g.format === 'VCD' ||
      g.format === 'POPS' ||
      g.extension?.toLowerCase() === '.vcd';
    return g.system === 'PS1' && isVcd;
  });

  /** Whether the file can be renamed to the OPL naming convention. */
  readonly canRenameConvention = computed(() => {
    const g = this.game();
    if (!g) return false;
    const system = g.system ?? 'PS2';
    if (g.isPs1Launcher || system === 'PS1') {
      return !!g.path && !!g.gameId && !!g.title;
    }
    return (
      system === 'PS2' &&
      (g.format === 'ISO' || g.format === 'ZSO') &&
      !!g.gameId &&
      !!g.title
    );
  });

  /** Label for the rename/convert menu entry, tailored to the game's system. */
  readonly renameMenuLabel = computed(() => {
    const g = this.game();
    if (!g) return 'Rename to convention…';
    if (g.isPs1Launcher) return 'Rename game…';
    if ((g.system ?? 'PS2') === 'PS1') return 'Convert launcher…';
    return 'Rename to convention…';
  });

  constructor(
    private readonly _libraryService: LibraryService,
    private readonly _jobs: JobsService,
    private readonly _confirm: ConfirmDialogService,
  ) { }

  // ── Actions ──────────────────────────────────────────────────────────

  /** Open the game configuration editor dialog. */
  openCfg() {
    const game = this.game();
    if (game) this.dialogRequested.emit({ kind: 'settings', game });
  }

  /** Open the rename dialog to rename the game file. */
  openRename() {
    const game = this.game();
    if (game) this.dialogRequested.emit({ kind: 'rename', game });
  }

  /**
   * Open the artwork wizard for this game.
   * Regular ELF apps are skipped — they have no artwork source.
   */
  fetchArtwork() {
    const game = this.game();
    if (game && !this.isApp()) this.dialogRequested.emit({ kind: 'artwork', game });
  }

  /** Enqueue a ZSO compression job for a PS2 ISO. */
  async convertToZso() {
    const g = this.game();
    if (!g || !this.canCompressZso()) return;
    const confirmed = await this._confirm.confirm({
      title: 'Convert to ZSO',
      message: `Compress "${g.title || g.gameId}" to ZSO?`,
      detail:
        'This creates a smaller .zso and removes the original .iso once it succeeds.',
      confirmLabel: 'Convert',
    });
    if (!confirmed) return;
    this._jobs.enqueue([
      {
        type: 'zso',
        label: g.title || g.gameId || g.filename,
        filePath: g.path,
        gameId: g.gameId,
        gameName: g.title || '',
        downloadArtwork: false,
        deleteOriginal: true,
      },
    ]);
  }

  /** Enqueue a ZSO -> ISO decompression job. */
  async convertToIso() {
    const g = this.game();
    if (!g || !this.canDecompressZso()) return;
    const confirmed = await this._confirm.confirm({
      title: 'Convert to ISO',
      message: `Decompress "${g.title || g.gameId}" back to ISO?`,
      detail:
        'This creates a full-size .iso and removes the original .zso once it succeeds.',
      confirmLabel: 'Convert',
    });
    if (!confirmed) return;
    this._jobs.enqueue([
      {
        type: 'zso-to-iso',
        label: g.title || g.gameId || g.filename,
        filePath: g.path,
        gameId: g.gameId,
        gameName: g.title || '',
        downloadArtwork: false,
        deleteOriginal: true,
      },
    ]);
  }

  /** Enqueue a VCD -> BIN/CUE conversion job. */
  async convertToBinCue() {
    const g = this.game();
    if (!g || !this.canConvertVcdToBin()) return;
    const confirmed = await this._confirm.confirm({
      title: 'Convert to BIN/CUE',
      message: `Extract "${g.title || g.gameId}" back to BIN/CUE?`,
      detail:
        'This writes a .bin and .cue alongside the .vcd. The .vcd itself is left in place.',
      confirmLabel: 'Convert',
    });
    if (!confirmed) return;
    this._jobs.enqueue([
      {
        type: 'vcd-to-bin',
        label: g.title || g.gameId || g.filename,
        filePath: g.path,
        gameId: g.gameId,
        gameName: g.title || '',
        downloadArtwork: false,
        deleteOriginal: false,
      },
    ]);
  }

  /**
   * Show the appropriate delete confirmation dialog based on game type:
   *   - PS1 launcher → confirm-with-checkbox then PS1 delete dialog
   *   - Regular app   → confirm-with-checkbox then App delete dialog
   *   - PS2 game       → simple confirm then immediate delete
   */
  async confirmDelete() {
    const g = this.game();
    if (!g) return;
    if (g.isPs1Launcher) {
      const result = await this._confirm.confirmWithCheckbox({
        title: 'Delete PS1 Game',
        message: `Delete PS1 game "${g.title}"?`,
        detail:
          'This removes the VCD file, launcher app and POPS subfolder elements (VMCs, CHEATS.TXT, etc.)',
        confirmLabel: 'Delete',
        toggleLabel: 'Also delete game artwork',
      });
      if (result.confirmed) {
        this.dialogRequested.emit({ kind: 'delete-ps1', game: g, deleteArtwork: result.checked });
      }
      return;
    }
    if (this.isApp()) {
      const result = await this._confirm.confirmWithCheckbox({
        title: 'Delete App',
        message: `Delete the app "${g.title}"?`,
        detail: 'This removes its APPS folder and all files inside.',
        confirmLabel: 'Delete',
        toggleLabel: 'Also delete game artwork',
      });
      if (result.confirmed) {
        this.dialogRequested.emit({ kind: 'delete-app', game: g, deleteArtwork: result.checked });
      }
      return;
    }
    const confirmed = await this._confirm.confirm({
      title: 'Delete Game',
      message: `Are you sure you want to delete "${g.title || g.gameId}"?`,
      detail: 'This will also remove associated artwork.',
      confirmLabel: 'Delete',
    });
    if (confirmed) {
      this._libraryService.deleteGame(g);
    }
  }
}
