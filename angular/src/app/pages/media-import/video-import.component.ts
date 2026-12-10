import {Component, Input, OnDestroy, signal} from '@angular/core';

@Component({selector:'app-video-import',template: `
<section class="glass rounded-box p-5">
  <h2 class="font-display text-lg font-semibold">Import Videos</h2>
  <p class="mt-2 text-sm">Videos go in the Movies folder on {{root}}.</p>
  <div class="mt-4 flex flex-wrap items-end gap-3">
    <label class="grid gap-1 text-sm">
      Conversion quality
      <select class="select select-bordered" [value]="quality" [disabled]="busy()"
        (change)="setQuality($any($event.target).value)">
        <option value="standard">Standard · up to 320×240</option>
        <option value="high">High Quality · up to 640×480</option>
        <option value="psm">Stock Player PSM · stereo audio</option>
      </select>
    </label>
    <button class="btn btn-outline" [disabled]="busy()" (click)="pick()">Choose videos…</button>
    <button class="btn btn-outline" [disabled]="busy()" (click)="generateCovers()">Generate MP4 covers</button>
  </div>
  @if (quality === 'high') {
    <p class="mt-2 text-sm">Targets 640×360 for widescreen and 640×480 for 4:3.</p>
  }
  @if (quality === 'psm') {
    <p class="mt-2 text-sm">Requires Movie Channel with exFAT PSM support. Soundtracks convert to 48 kHz stereo PCM.</p>
  }
  @for (row of rows(); track $index) {
    <div class="mt-3 text-sm"><strong>{{row.name}}</strong>
      <div [class.text-error]="row.error">{{row.error || row.label}}</div>
    </div>
  }
  @if (message()) { <p role="status" class="mt-3 text-sm">{{message()}}</p> }
  @if (rows().length) {
    <div class="mt-4 flex gap-3">
      <button class="btn btn-primary" [disabled]="busy() || !ready" (click)="start()">Import to Movies</button>
    </div>
  }
  @if (busy()) { <button class="btn btn-outline mt-4" (click)="cancel()">Cancel</button> }
</section>`})
export class VideoImportComponent implements OnDestroy {
  @Input({required:true}) root!:string;
  quality:VideoQuality='standard';
  rows=signal<VideoImportRow[]>([]); busy=signal(false); message=signal('');
  private readonly api = window.orbitVideos!;
  private stopped=false;
  private off=this.api.onProgress(p=>this.rows.update(rows=>rows.map(row=>row.token===p.token ?
    {...row,label:p.phase+(p.percent===null?'':' '+p.percent+'%')} : row)));
  get ready() {return this.rows().some(r=>r.token && !r.error && !r.complete);}
  setQuality(quality:VideoQuality) {
    if (this.quality === quality) return;
    this.quality=quality;
    if (this.rows().some(row=>!row.complete)) {
      this.rows.set([]);
      this.message.set('Choose videos to use this quality setting.');
    }
  }
  async pick() {
    this.busy.set(true); this.message.set('');
    try {const list=await this.api.pick(this.root,this.quality); if(list) this.rows.set(list);}
    catch(e) {this.message.set(String(e));}
    finally {this.busy.set(false);}
  }
  async start() {
    this.busy.set(true); this.stopped=false;
    let count=0;
    try {
      for (const row of this.rows()) {
        if(this.stopped) break;
        if(!row.token || row.error || row.complete) continue;
        try {
          const result=await this.api.start(row.token,this.root);
          const label='Imported as '+result.name;
          const error=result.artworkWarning ? 'Cover unavailable · '+result.artworkWarning : undefined;
          this.rows.update(rows=>rows.map(r=>r.token===row.token ? {...r,complete:true,label,error} : r)); count++;
        } catch(e) {
          this.rows.update(rows=>rows.map(r=>r.token===row.token ? {...r,error:this.stopped?'Cancelled':String(e)} : r));
        }
      }
      this.message.set((this.stopped?'Cancelled. ':'')+count+' imported.'+(count?' On your PS2, open Movie Channel → Refresh Movies → HDD Movies.':''));
    } finally {this.busy.set(false);}
  }
  async generateCovers() {
    this.busy.set(true); this.message.set('Generating covers for MP4s on the drive…');
    try {
      const result=await this.api.generateCovers(this.root);
      const status=[result.created+' generated',result.upToDate+' up to date'];
      if(result.failed) status.push(result.failed+' failed. '+result.firstError);
      this.message.set((result.cancelled?'Cancelled. ':'')+status.join(' · ')+
        (result.created?' Run Refresh Movies on your PS2.':''));
    } catch(e) {this.message.set(String(e));}
    finally {this.busy.set(false);}
  }
  cancel(){this.stopped=true; void this.api.cancel().catch(()=>{});}
  ngOnDestroy(){if(this.busy()) this.cancel(); this.off();}
}
