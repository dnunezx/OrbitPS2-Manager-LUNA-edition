// SPDX-License-Identifier: GPL-3.0-only
import { Component, computed, inject, Injectable, signal } from '@angular/core';
import { LucideAngularModule } from 'lucide-angular';
interface Layout { systemBytes: number; reservationBytes: number; gamesBytes: number; }
interface SelectedImage { image: string; release: string; diskBytes: number; layout: Layout; languages?: {code: string; label: string}[]; languagePack?: boolean; }
interface Drive {
  token: string; number: number; model: string; serial: string; bytes: number; layout: string; partitions: number; offline: boolean;
  logicalSectorBytes: number; physicalSectorBytes: number; updateEligible: boolean; freshEligible: boolean;
  updateReasons: string[]; freshReasons: string[];
  storage: { reservationBytes: number; gamesBytes: number; usedBytes: number | null; freeBytes: number | null } | null;
}
interface JobProgress {
  jobId: string; phase: string; message: string; percent: number | null; done?: number; total?: number; unit?: string;
  ok?: boolean; error?: string; warning?: string; rollbackVerified?: boolean; diskOffline?: boolean | null; receipt?: string;
}
declare global {
  interface Window {
    nexusManagerAPI?: {
      chooseImage(): Promise<SelectedImage | null>;
      chooseLanguagePack(): Promise<{name: string} | null>;
      removeLanguagePack(): Promise<void>;
      listDrives(): Promise<Drive[]>;
      startJob(token: string, mode: 'update' | 'fresh', confirmation: string, language?: string): Promise<JobProgress>;
      onJobProgress(callback: (progress: JobProgress) => void): () => void;
      openLog(id: string): Promise<void>;
    };
  }
}
@Injectable({ providedIn: 'root' })
export class NexusManagerState {
  private readonly api = window.nexusManagerAPI!;
  readonly mode = signal<'update' | 'fresh'>('update');
  readonly selected = signal<SelectedImage | null>(null);
  readonly drives = signal<Drive[]>([]);
  readonly token = signal('');
  readonly confirmation = signal('');
  readonly language = signal('');
  readonly languagePack = signal<{name: string} | null>(null);
  readonly choosing = signal(false);
  readonly listing = signal(false);
  readonly running = signal(false);
  readonly error = signal('');
  readonly progress = signal<JobProgress | null>(null);
  readonly drive = computed(() => this.drives().find(d => d.token === this.token()) ?? null);
  readonly locked = computed(() => this.choosing() || this.listing() || this.running());
  readonly canStart = computed(() => {
    const d = this.drive();
    const languages = this.selected()?.languages;
    return !!d && (!languages?.length || languages.some(item => item.code === this.language())) && !this.locked() && this.eligible(d) && (this.mode() === 'update' || this.confirmation().trim().toUpperCase() === ('FORMAT ' + d.serial).toUpperCase());
  });
  readonly storage = computed(() => {
    const image = this.selected(); if (!image) return null;
    const drive = this.drive(); if (!drive || !this.eligible(drive)) return null;
    const fresh = this.mode() === 'fresh';
    const actual = fresh ? null : drive.storage;
    if (!fresh && !actual) return null;
    const bytes = drive.bytes;
    const reserved = actual?.reservationBytes ?? image.layout.reservationBytes;
    const games = actual?.gamesBytes ?? bytes - reserved;
    const used = actual?.usedBytes ?? null, free = actual?.freeBytes ?? null;
    const gamesPercent = Math.max(0, Math.min(100, games / bytes * 100));
    const usedPercent = used !== null && free !== null && used + free > 0 ? gamesPercent * used / (used + free) : 0;
    return { bytes, reserved, games, used, free, reservedPercent: reserved / bytes * 100, gamesPercent, usedPercent,
      fresh, systemBytes: image.layout.systemBytes };
  });
  eligible(drive: Drive) { return this.mode() === 'update' ? drive.updateEligible : drive.freshEligible; }
  reasons(drive: Drive) { return (this.mode() === 'update' ? drive.updateReasons : drive.freshReasons).join('. '); }
  async chooseImage() {
    if (this.locked()) return;
    this.selected.set(null); this.languagePack.set(null); this.drives.set([]); this.token.set(''); this.progress.set(null); this.error.set(''); this.choosing.set(true);
    try {
      this.selected.set(await this.api.chooseImage());
      this.language.set('');
      this.choosing.set(false);
      if (this.selected()) await this.refreshDrives();
    } catch (error) { this.error.set(this.message(error)); }
    finally { this.choosing.set(false); }
  }
  async chooseLanguagePack() {
    if (this.locked()) return;
    this.choosing.set(true);
    this.error.set('');
    try {
      const pack = await this.api.chooseLanguagePack();
      if (pack) this.languagePack.set(pack);
    } catch (error) { this.error.set(this.message(error)); }
    finally { this.choosing.set(false); }
  }
  async removeLanguagePack() {
    if (this.locked()) return;
    this.choosing.set(true);
    this.error.set('');
    try {
      await this.api.removeLanguagePack();
      this.languagePack.set(null);
    } catch (error) { this.error.set(this.message(error)); }
    finally { this.choosing.set(false); }
  }
  async refreshDrives() {
    if (this.locked() || !this.selected()) return;
    this.listing.set(true); this.error.set('');
    const serial = this.drive()?.serial;
    this.token.set(''); this.confirmation.set('');
    try {
      const drives = await this.api.listDrives(); this.drives.set(drives);
      const previous = drives.find(d => d.serial === serial && this.eligible(d));
      if (previous) this.token.set(previous.token);
    } catch (error) { this.drives.set([]); this.error.set(this.message(error)); }
    finally { this.listing.set(false); }
  }
  pick(token: string) { this.token.set(token); this.confirmation.set(''); this.progress.set(null); this.error.set(''); }
  changeMode(mode: 'update' | 'fresh') {
    if (this.locked()) return;
    this.mode.set(mode); this.confirmation.set(''); this.progress.set(null); this.error.set('');
    if (this.drive() && !this.eligible(this.drive()!)) this.token.set('');
  }
  async start() {
    if (!this.canStart()) return;
    this.running.set(true); this.error.set(''); this.progress.set(null);
    const unsubscribe = this.api.onJobProgress(update => this.progress.set(update));
    try {
      window.libraryAPI?.setLoadingState(true);
      this.progress.set(await this.api.startJob(this.token(), this.mode(), this.confirmation(), this.language() || undefined));
    } catch (error) { this.error.set(this.message(error)); }
    finally { unsubscribe(); window.libraryAPI?.setLoadingState(false); this.running.set(false); }
    if (this.progress()?.ok) await this.refreshDrives();
  }
  async openLog() {
    const id = this.progress()?.jobId; if (!id) return;
    try { await this.api.openLog(id); } catch (error) { this.error.set(this.message(error)); }
  }
  gib(bytes: number) { return (bytes / 1024 ** 3).toFixed(2); }
  count(progress: JobProgress) {
    if (!progress.total || progress.done === undefined) return '';
    return progress.unit === 'files' ? progress.done + ' / ' + progress.total + ' files' : this.gib(progress.done) + ' / ' + this.gib(progress.total) + ' GiB';
  }
  percent(value: number) { return Math.floor(value); }
  private message(error: unknown) { return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, ''); }
}

@Component({ selector: 'app-nexus-manager', imports: [LucideAngularModule], templateUrl: './nexus-manager.component.html' })
export class NexusManagerComponent {
  readonly state = inject(NexusManagerState);
}
