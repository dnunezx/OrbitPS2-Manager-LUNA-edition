// SPDX-License-Identifier: MIT
const fs = require('node:fs/promises');
const {createReadStream, createWriteStream} = require('node:fs');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {pipeline} = require('node:stream/promises');
const {Transform} = require('node:stream');
const {createHash, randomUUID} = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const {writePsmWithAudio}=require('./psm-audio.cjs');
const {applyPaletteSync, buildPaletteSync, utils}=require('image-q');
const exec = promisify(execFile);
const inputs = ['-protocol_whitelist','file,pipe','-format_whitelist',
  'mov,matroska,webm,avi,mpeg,mpegts,mpegvideo,h264,hevc,asf,flv,ogg,mjpeg,dv,rm,3g2,3gp,mp4,m4a,mj2'];
const labels = {copy:'Ready to copy', remux:'Repackage as MP4', audio:'Convert audio', video:'Convert to SD'};
const presets = {
  standard: {width:320, height:240, videoKbps:650},
  high: {width:640, height:480, videoKbps:1500, maxKbps:2000},
  psm: {width:640, height:480, videoKbps:1000, maxKbps:1600}
};
const psmHeaderBytes = 66768;
const coverSuffix = '.nxcover';
const coverHeaderBytes = psmHeaderBytes;
const coverTrailerBytes = 20;
const coverPixelsAt = 208;
const crcTable = Uint32Array.from({length:256},(_,index)=>{
  let value=index;
  for(let bit=0;bit<8;bit++) value=(value>>>1) ^ (0xedb88320 & -(value&1));
  return value;
});
function crc32(buffer) {
  let crc=0xffffffff;
  for (const byte of buffer) crc=(crc>>>8)^crcTable[(crc^byte)&255];
  return (crc^0xffffffff)>>>0;
}
const rate = s => {const [n,d] = String(s).split('/').map(Number); return d ? n/d : 0;};

function toolsAt(dir) {
  return {ffmpeg:path.join(dir,'ffmpeg.exe'), ffprobe:path.join(dir,'ffprobe.exe'), helper:path.join(dir,'movie-file.exe')};
}
async function run(exe,args,signal) {
  try { return (await exec(exe,args,{windowsHide:true,signal,maxBuffer:4*1024*1024})).stdout.trim(); }
  catch (e) { if (signal?.aborted) signal.throwIfAborted(); throw new Error(e.stderr?.trim().slice(-600) || e.message); }
}
function outputName(file, extension) {
  const stem = path.basename(file,path.extname(file)).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[ .]+$/,'');
  if (!stem || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) throw new Error('Rename this video before importing.');
  const name = stem+extension;
  if (Buffer.byteLength('Movies/'+name) >= 192) throw new Error('Shorten the filename so Movie Channel can index it.');
  return name;
}
async function inspect(tools,file,signal,quality='standard') {
  if (!Object.hasOwn(presets,quality)) throw new Error('Choose a video quality preset.');
  const preset=presets[quality];
  if (!(await fs.stat(file)).isFile()) throw new Error('Select a local video file.');
  const psm = quality==='psm';
  const native = psm && path.extname(file).toLowerCase()==='.psm';
  if (native && !await isPsm(file)) throw new Error('Unsupported PSM header or size.');
  const sourceArgs = native ? psmInput : inputs;
  const doc=JSON.parse(await run(tools.ffprobe,['-v','error',...sourceArgs,'-show_streams','-show_format','-of','json',file],signal));
  const videos=doc.streams.filter(s=>s.codec_type==='video' && !s.disposition?.attached_pic);
  const audios=doc.streams.filter(s=>s.codec_type==='audio');
  const video=videos.find(s=>s.disposition?.default) || videos[0];
  const audio=audios.find(s=>s.disposition?.default) || audios[0];
  if (!video || !(video.width>0 && video.height>0)) throw new Error('No decodable video track found.');
  const duration=Number(doc.format.duration || video.duration);
  const fps=rate(video.avg_frame_rate);
  if (psm) {
    if (native && video.codec_name!=='mpeg2video') throw new Error('The PSM must contain MPEG-2 video.');
    return {mode:native?'copy':'psm', label:native?'Ready to copy PSM':audio?'Convert to PSM with stereo audio':'Convert silent clip to PSM',
      name:outputName(file,'.psm'),duration:Number.isFinite(duration)?duration:0,video,audio,fps,preset,psm};
  }
  const rotation=Number(video.tags?.rotate || 0) || (video.side_data_list || []).some(s=>Number(s.rotation));
  const suitable=video.codec_name==='mpeg4' && video.profile==='Simple Profile' && video.pix_fmt==='yuv420p' &&
    video.has_b_frames===0 && !rotation && video.width<=preset.width && video.height<=preset.height && !(video.width%2 || video.height%2) &&
    ['1:1','N/A',undefined].includes(video.sample_aspect_ratio) && ['progressive','unknown',undefined].includes(video.field_order) &&
    fps>0 && fps<=30 && Math.abs(fps-rate(video.r_frame_rate))<0.02;
  const sound=!audio || (audio.codec_name==='aac' && audio.profile==='LC' && Number(audio.sample_rate)===48000 && [1,2].includes(audio.channels));
  let mode = !suitable ? 'video' : !sound ? 'audio' : 'remux';
  if (mode==='remux' && path.extname(file).toLowerCase()==='.mp4' &&
      doc.streams.every(s=>s===video || s===audio) && await run(tools.helper,['probe',file],signal)==='supported') mode='copy';
  return {mode,label:mode==='video' && quality==='high' ? 'Convert to High Quality SD' : labels[mode],
    name:outputName(file,'.mp4'),duration:Number.isFinite(duration)?duration:0,video,audio,fps,preset};
}

const psmInput = ['-protocol_whitelist','file,pipe','-skip_initial_bytes',String(psmHeaderBytes),'-f','mpeg'];

async function isPsm(file) {
  const handle=await fs.open(file,'r');
  try {
    const {size}=await handle.stat();
    const header=Buffer.alloc(148), pack=Buffer.alloc(4);
    if (size<=psmHeaderBytes+pack.length || size>0x7fffffff) return false;
    await handle.read(header,0,header.length,0);
    await handle.read(pack,0,pack.length,psmHeaderBytes);
    return header.subarray(0,12).equals(Buffer.from('5053325300010000d0040100','hex')) &&
      header.subarray(0x40,0x48).equals(Buffer.from('4004010090000000','hex')) &&
      header.toString('ascii',144,148)==='TIM2' && pack.readUInt32BE()===0x1ba;
  } finally {await handle.close();}
}

function psmHeader(title, picture, colors) {
  const header=Buffer.alloc(psmHeaderBytes);
  header.write('PS2S'); header.writeUInt16LE(0x100,4);
  header.writeUInt32LE(header.length,8); header.writeUInt32LE(4,12);
  header.writeUInt32LE(64,16); header.writeUInt32LE(80,20);
  header.writeUInt32LE(header.length-144,0x40); header.writeUInt32LE(144,0x44);
  header.write(title,80,63,'utf8');
  header.write('TIM2',144); header[148]=4; header.writeUInt16LE(1,150);
  header.writeUInt32LE(header.length-160,160);
  header.writeUInt32LE(1024,164); header.writeUInt32LE(65536,168);
  header.writeUInt16LE(48,172); header.writeUInt16LE(256,174);
  header[177]=1; header[178]=3; header[179]=5;
  header.writeUInt16LE(256,180); header.writeUInt16LE(256,182);
  header.writeBigUInt64LE(0x0000000221300000n,184);
  header.writeUInt16LE(0x026c,192);
  picture.copy(header,208);
  // TIM2's indexed CLUT swaps bits 3 and 4 in the palette address.
  for (let i=0;i<256;i++) {
    const index=(i&~24)|((i&8)<<1)|((i&16)>>1);
    const {r,g,b}=colors[i] ?? {r:0,g:0,b:0};
    header.set([r,g,b,0x80],65744+index*4);
  }
  return header;
}

async function checkedVolume(tools,root,signal) {
  if (!path.isAbsolute(root) || !/^[A-Z]:\\$/i.test(path.resolve(root))) throw new Error('Mount the root of the Nexus exFAT game volume in Orbit.');
  return run(tools.helper,['volume',path.resolve(root)],signal);
}
async function space(dir,bytes) {
  const s=await fs.statfs(dir,{bigint:true});
  if(s.bavail*s.bsize<BigInt(Math.ceil(bytes))+8388608n) throw new Error('Insufficient free space in '+dir);
}
async function convert(tools,file,target,info,signal,progress) {
  const args=['-nostdin','-hide_banner','-v','error','-xerror','-n',...inputs,'-i',file,'-map','0:'+info.video.index];
  if (info.audio) args.push('-map','0:'+info.audio.index);
  if (info.mode==='psm') {
    const frameRate=info.fps>=25 && info.fps<26?'25':'30000/1001';
    const {width,height}=info.preset;
    const frameFit = `scale=w='trunc(min(${width},${height}*dar)/2)*2':h='trunc(min(${height},${width}/dar)/2)*2',setsar=1,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
    args.push('-vf',`${frameFit},fps=${frameRate}`,
      '-c:v','mpeg2video','-pix_fmt','yuv420p','-bf','0','-g','15','-b:v','1000k','-maxrate','1600k',
      '-bufsize','1835008','-f','vob');
    if (info.audio) args.push('-c:a','pcm_dvd','-sample_fmt','s16','-af','aresample=48000:async=1:first_pts=0','-ar','48000','-ac','2');
  } else if (info.mode==='video') {
    const {width,height,videoKbps,maxKbps}=info.preset;
    const h=`min(min(ih,${height}),${width}/dar)`;
    const filters=[];
    if (!['progressive','unknown',undefined].includes(info.video.field_order)) filters.push('yadif');
    filters.push("scale=w='max(2,trunc(dar*("+h+")/2)*2)':h='max(2,trunc(("+h+")/2)*2)'",'setsar=1');
    const frameRate=info.fps>0 && info.fps<=30 ? info.video.avg_frame_rate : '30';
    filters.push('fps='+frameRate);
    args.push('-vf',filters.join(','),'-c:v','mpeg4','-pix_fmt','yuv420p','-bf','0','-g','15','-b:v',videoKbps+'k');
    if (maxKbps) args.push('-maxrate',maxKbps+'k','-bufsize',maxKbps+'k');
  } else args.push('-c:v','copy');
  if (info.audio && !info.psm) {
    if (info.mode==='remux') args.push('-c:a','copy');
    else args.push('-c:a','aac','-profile:a','aac_low','-ar','48000','-ac','2','-b:a','96k');
  }
  if (!info.psm) args.push('-tag:v','mp4v','-movflags','+faststart');
  args.push('-map_metadata','-1','-map_chapters','-1','-progress','pipe:1',target);
  await new Promise((resolve,reject)=>{
    const child=spawn(tools.ffmpeg,args,{windowsHide:true,signal,stdio:['ignore','pipe','pipe']});
    let tail='',pending='';
    child.stderr.on('data',s=>{tail=(tail+s).slice(-800);});
    child.stdout.on('data',s=>{
      const lines=(pending+s).split(/\r?\n/); pending=lines.pop();
      for (const line of lines) if (line.startsWith('out_time_us=') && info.duration>0)
        progress('Converting',Math.max(0,Math.min(99,Math.round(Number(line.slice(12))/10000/info.duration))));
    });
    let failure;
    child.on('error',err=>{failure=err;});
    child.on('close',code=>code===0&&!failure ? resolve() : reject(failure || new Error(tail.trim() || 'Conversion failed.')));
  });
}

async function movieThumbnail(tools, file, title, stream, duration, signal) {
  const fit = "scale=w='max(1,round(min(256,256*dar)))':h='max(1,round(min(256,256/dar)))',setsar=1,pad=256:256:(ow-iw)/2:(oh-ih)/2";
  const extract = async seconds => (await exec(tools.ffmpeg,[
    '-nostdin','-v','error',...inputs,...(seconds>0?['-ss',String(seconds)]:[]),
    '-i',file,'-map',stream,'-frames:v','1','-vf',fit,'-pix_fmt','rgba','-f','rawvideo','pipe:1',
  ],{windowsHide:true,signal,encoding:'buffer',maxBuffer:512*1024})).stdout;
  const seconds = Math.min(5, Math.max(0, duration*0.1));
  let rgba = await extract(seconds);
  if (!rgba.length && seconds>0) rgba = await extract(0);
  if (rgba.length!==256*256*4) throw new Error('Could not extract a video frame for the thumbnail.');
  signal?.throwIfAborted();
  const frame = utils.PointContainer.fromUint8Array(rgba,256,256);
  const palette = buildPaletteSync([frame],{paletteQuantization:'wuquant',colors:256});
  const colors = palette.getPointContainer().getPointArray();
  const indices = new Map(colors.map((color,index)=>[color.uint32,index]));
  const reduced = applyPaletteSync(frame,palette,{imageQuantization:'nearest'}).getPointArray();
  return psmHeader(title,Buffer.from(reduced.map(pixel=>indices.get(pixel.uint32))),colors);
}

async function wrapPsm(tools, stream, source, header, info, signal) {
  if ((await fs.stat(stream)).size+header.length>0x7fffffff)
    throw new Error('PSM exceeds the stock player’s 2 GiB file limit.');
  if (info.audio) {
    await writePsmWithAudio(stream,source,header,signal);
    return;
  }
  async function* clip() {yield header; yield* createReadStream(stream);}
  await pipeline(clip(),createWriteStream(source,{flags:'wx'}),{signal});
}
async function movieFolder(root, create) {
  const movies = path.join(root,'Movies');
  if (create) await fs.mkdir(movies,{recursive:true});
  const info=await fs.lstat(movies);
  const realRoot=await fs.realpath(root);
  if (!info.isDirectory() || info.isSymbolicLink() ||
      path.dirname(await fs.realpath(movies)).toLowerCase()!==realRoot.toLowerCase())
    throw new Error('Movies must be an ordinary folder on the selected volume.');
  return movies;
}

async function movieBinding(file) {
  const source=await fs.open(file,'r');
  try {
    const {size,mtimeMs}=await source.stat();
    const prefix=Buffer.alloc(Math.min(size,4096));
    const {bytesRead}=await source.read(prefix,0,prefix.length,0);
    if (!size || bytesRead!==prefix.length) throw new Error('The video changed while reading its cover.');
    return {size,mtimeMs,crc:crc32(prefix)};
  } finally { await source.close(); }
}

function coverMatches(data, binding) {
  const trailer=coverHeaderBytes;
  return data?.length===coverHeaderBytes+coverTrailerBytes &&
    data.toString('ascii',trailer,trailer+4)==='NXC1' &&
    data.readBigUInt64LE(trailer+4)===BigInt(binding.size) &&
    data.readUInt32LE(trailer+12)===binding.crc &&
    data.readUInt32LE(trailer+16)===crc32(data.subarray(coverPixelsAt,trailer));
}

async function readCover(cover) {
  const info=await fs.lstat(cover).catch(error=>{if(error.code!=='ENOENT') throw error;});
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('The movie cover path is not a regular file.');
  if (info.size===coverHeaderBytes+coverTrailerBytes) return fs.readFile(cover);
}

async function mp4Cover(tools,file,title,duration,binding,signal) {
  const header=await movieThumbnail(tools,file,title,'0:V:0',duration,signal);
  const trailer=Buffer.alloc(coverTrailerBytes);
  trailer.write('NXC1');
  trailer.writeBigUInt64LE(BigInt(binding.size),4);
  trailer.writeUInt32LE(binding.crc,12);
  trailer.writeUInt32LE(crc32(header.subarray(coverPixelsAt)),16);
  return Buffer.concat([header,trailer]);
}

async function publishCover(cover,data,check) {
  const temp=path.join(path.dirname(cover),'.orbit-'+randomUUID()+'.partial');
  await check();
  const handle=await fs.open(temp,'wx');
  try {
    try { await handle.writeFile(data); await handle.sync(); }
    finally { await handle.close(); }
    await check();
    await fs.rename(temp,cover);
  } finally {
    if (await check(false).then(()=>true,()=>false)) await fs.unlink(temp).catch(()=>{});
  }
}

function volumeCheck(tools,root,volumeId,signal,volume) {
  return async (cancellable=true)=>{
    if (cancellable) signal?.throwIfAborted();
    if (await volume(tools,root,cancellable?signal:undefined)!==volumeId)
      throw new Error('The selected game volume changed.');
  };
}

async function generateMp4Covers({tools,root,volumeId,signal,volume=checkedVolume}) {
  const check=volumeCheck(tools,root,volumeId,signal,volume);
  await check();
  const movies=await movieFolder(root,false);
  const result={created:0,upToDate:0,failed:0,firstError:'',cancelled:false};
  async function visit(folder) {
    await check();
    for (const entry of await fs.readdir(folder,{withFileTypes:true})) {
      signal?.throwIfAborted();
      const file=path.join(folder,entry.name);
      if (entry.isDirectory()&&!entry.isSymbolicLink()) {
        if (path.dirname(await fs.realpath(file)).toLowerCase()===(await fs.realpath(folder)).toLowerCase())
          await visit(file);
      } else if (entry.isFile() && /\.mp4$/i.test(entry.name)) {
        try {
          const relative=path.relative(movies,file).split(path.sep).join('/');
          if (Buffer.byteLength('Movies/'+relative)>=192) throw new Error('Shorten this movie path.');
          const cover=file+coverSuffix;
          const binding=await movieBinding(file);
          if (coverMatches(await readCover(cover),binding)) { result.upToDate++; continue; }
          const duration=Number(await run(tools.ffprobe,[
            '-v','error',...inputs,'-show_entries','format=duration','-of','default=nw=1:nk=1',file,
          ],signal))||0;
          const data=await mp4Cover(tools,file,entry.name,duration,binding,signal);
          const current=await movieBinding(file);
          if (current.size!==binding.size || current.mtimeMs!==binding.mtimeMs || current.crc!==binding.crc)
            throw new Error('The video changed while creating its cover.');
          await publishCover(cover,data,check);
          result.created++;
        } catch (error) {
          await check();
          result.failed++;
          if (!result.firstError) result.firstError=entry.name+' · '+error.message;
        }
      }
    }
  }
  try { await visit(movies); }
  catch (error) {
    if (!signal?.aborted) throw error;
    result.cancelled=true;
  }
  return result;
}

async function importVideo({tools,file,root,volumeId,signal,quality,progress=()=>{},volume=checkedVolume}) {
  const check=volumeCheck(tools,root,volumeId,signal,volume);
  await check();
  const info=await inspect(tools,file,signal,quality);
  const movies=await movieFolder(root,true);
  const dest=path.join(movies,info.name);
  if ((await fs.readdir(movies)).some(n=>n.toLowerCase()===info.name.toLowerCase())) throw new Error(info.name+' already exists. Rename the source to keep both.');
  let temp, staged, stagedCreated=false;
  try {
    let source=file;
    if (info.mode!=='copy') {
      temp=await fs.mkdtemp(path.join(os.tmpdir(),'orbit-movie-'));
      source=path.join(temp,info.psm?'converted.psm':'converted.mp4');
      const videoKbps=info.preset.maxKbps ?? info.preset.videoKbps;
      const audioKbps=info.psm && info.audio ? 1536 : 150;
      await space(temp,(info.mode==='video'||info.mode==='psm') && info.duration ?
        info.duration*(videoKbps+audioKbps)*125*(info.psm?2:1) : (await fs.stat(file)).size);
      progress('Converting',0);
      if (info.psm) {
        const stream=path.join(temp,'video.mpg');
        await convert(tools,file,stream,info,signal,progress);
        const header = await movieThumbnail(tools,file,path.basename(info.name,'.psm'),
          '0:'+info.video.index,info.duration,signal);
        await wrapPsm(tools,stream,source,header,info,signal);
      } else await convert(tools,file,source,info,signal,progress);
    }
    await check();
    const size=(await fs.stat(source)).size;
    await space(movies,size);
    staged=path.join(movies,'.orbit-'+randomUUID()+'.partial');
    const handle=await fs.open(staged,'wx');
    stagedCreated=true;
    const hash=createHash('sha256');
    let bytes=0,last=-1;
    try {
      const meter=new Transform({transform(chunk,enc,done){
        hash.update(chunk); bytes+=chunk.length; const pct=Math.floor(100*bytes/Math.max(1,size));
        if (pct!==last) {progress('Copying',pct); last=pct;} done(null,chunk);
      }});
      await pipeline(createReadStream(source),meter,createWriteStream(staged,{fd:handle.fd,autoClose:false}),{signal});
      await handle.sync();
    } finally {await handle.close();}
    if (bytes!==size) throw new Error('Video changed while importing.');
    progress('Checking movie',null);
    if (info.psm ? !await isPsm(staged) : await run(tools.helper,['probe',staged],signal)!=='supported')
      throw new Error('The finished file did not pass the Movie Channel format check.');
    await run(tools.ffmpeg,['-nostdin','-v','error','-xerror',...(info.psm?psmInput:inputs),
      '-i',staged,'-map','0:v:0',...(info.psm?[]:['-map','0:a:0?']),'-f','null','-'],signal);
    let cover, artworkWarning;
    if (!info.psm) {
      progress('Generating cover',null);
      try {
        const binding=await movieBinding(staged);
        cover=await mp4Cover(tools,staged,info.name,info.duration,binding,signal);
      } catch (error) {
        signal?.throwIfAborted();
        artworkWarning=error.message;
      }
    }
    await check();
    // Once publication starts, finish it even if Cancel is pressed.
    await run(tools.helper,['publish',staged,dest]);
    stagedCreated=false;
    if (cover) {
      try {
        await readCover(dest+coverSuffix);
        await publishCover(dest+coverSuffix,cover,()=>check(false));
      } catch (error) { artworkWarning=error.message; }
    }
    return {name:info.name,mode:info.mode,bytes,sha256:hash.digest('hex'),artworkWarning};
  } finally {
    if (stagedCreated && await volume(tools,root).catch(()=>null)===volumeId) await fs.unlink(staged).catch(()=>{});
    if (temp) await fs.rm(temp,{recursive:true,force:true});
  }
}
module.exports={inspect,importVideo,generateMp4Covers,checkedVolume,toolsAt};
