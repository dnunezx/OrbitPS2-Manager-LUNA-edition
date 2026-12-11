import { AsyncPipe } from '@angular/common';
import { Component } from '@angular/core';
import { LucideAngularModule } from 'lucide-angular';
import { LibraryService } from '../../shared/services/library.service';
import { VideoImportComponent } from './video-import.component';

@Component({
  selector: 'app-media-import',
  imports: [AsyncPipe, LucideAngularModule, VideoImportComponent],
  template: `
    <div class="page flex h-full flex-col fade-in">
      <header class="page-header glass flex items-center gap-3 px-6">
        <i-lucide name="film" size="26" class="text-accent"></i-lucide>
        <h1 class="section-title text-2xl">Import Media</h1>
      </header>
      <div class="flex-1 overflow-y-auto px-6 py-6">
        @if (library.currentDirectory$ | async; as root) {
          <div class="mx-auto max-w-3xl"><app-video-import [root]="root" /></div>
        } @else {
          <div class="empty-state">
            <div class="empty-orb"><i-lucide name="folder-open" size="44"></i-lucide></div>
            <h2 class="font-display mt-5 text-xl tracking-wide">No directory mounted</h2>
            <p class="mt-1 text-sm text-base-content/50">Mount your Nexus exFAT drive to import videos.</p>
            <button class="btn btn-primary mt-5" [disabled]="library.loading$ | async"
              (click)="library.openAskDirectory()">
              <i-lucide name="folder-open" size="18"></i-lucide>Mount Directory
            </button>
          </div>
        }
      </div>
    </div>
  `,
})
export class MediaImportComponent {
  constructor(public readonly library: LibraryService) {}
}
