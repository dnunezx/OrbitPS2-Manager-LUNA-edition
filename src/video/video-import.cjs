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
const exec = promisify(execFile);
const inputs = ['-protocol_whitelist','file,pipe','-format_whitelist',
  'mov,matroska,webm,avi,mpeg,mpegts,mpegvideo,h264,hevc,asf,flv,ogg,mjpeg,dv,rm,3g2,3gp,mp4,m4a,mj2'];
const labels = {copy:'Ready to copy', remux:'Repackage as MP4', audio:'Convert audio', video:'Convert to SD'};
const presets = {
  standard: {width:320, height:240, videoKbps:650},
  high: {width:640, height:480, videoKbps:1500, maxKbps:2000},
  psm: {width:320, height:240, videoKbps:1000, maxKbps:1600}
};
const psmHeaderBytes = 66768;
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

function psmHeader(title, picture) {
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
  for (let i=0;i<256;i++) {
    const index=(i&~24)|((i&8)<<1)|((i&16)>>1);
    header.writeUInt32LE((0x80000000 + i*0x010101)>>>0,65744+index*4);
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
    args.push('-vf',"scale=w='trunc(min(320,240*dar)/2)*2':h='trunc(min(240,320/dar)/2)*2',setsar=1,pad=320:240:(ow-iw)/2:(oh-ih)/2,fps="+frameRate,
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

async function wrapPsm(tools, stream, source, info, signal) {
  const {stdout:picture}=await exec(tools.ffmpeg,['-nostdin','-v','error',...inputs,'-i',stream,'-frames:v','1',
    '-vf','scale=256:256,format=gray','-f','rawvideo','pipe:1'],{windowsHide:true,signal,encoding:'buffer',maxBuffer:128*1024});
  if (picture.length!==65536) throw new Error('Could not create the PSM thumbnail.');
  const header=psmHeader(path.basename(info.name,'.psm'),picture);
  if ((await fs.stat(stream)).size+header.length>0x7fffffff)
    throw new Error('PSM exceeds the stock player’s 2 GiB file limit.');
  if (info.audio) {
    await writePsmWithAudio(stream,source,header,signal);
    return;
  }
  async function* clip() {yield header; yield* createReadStream(stream);}
  await pipeline(clip(),createWriteStream(source,{flags:'wx'}),{signal});
}
async function importVideo({tools,file,root,volumeId,signal,quality,progress=()=>{},volume=checkedVolume}) {
  const check=async()=>{signal?.throwIfAborted(); if(await volume(tools,root,signal)!==volumeId) throw new Error('The selected game volume changed.');};
  await check();
  const info=await inspect(tools,file,signal,quality);
  const movies=path.join(root,'Movies');
  await fs.mkdir(movies,{recursive:true});
  const realRoot=await fs.realpath(root);
  if ((await fs.lstat(movies)).isSymbolicLink() || path.dirname(await fs.realpath(movies)).toLowerCase()!==realRoot.toLowerCase())
    throw new Error('Movies must be an ordinary folder on the selected volume.');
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
        await wrapPsm(tools,stream,source,info,signal);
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
    await check();
    // Once publication starts, finish it even if Cancel is pressed.
    await run(tools.helper,['publish',staged,dest]);
    stagedCreated=false;
    return {name:info.name,mode:info.mode,bytes,sha256:hash.digest('hex')};
  } finally {
    if (stagedCreated && await volume(tools,root).catch(()=>null)===volumeId) await fs.unlink(staged).catch(()=>{});
    if (temp) await fs.rm(temp,{recursive:true,force:true});
  }
}
module.exports={inspect,importVideo,checkedVolume,toolsAt};
