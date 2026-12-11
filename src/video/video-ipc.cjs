// SPDX-License-Identifier: MIT
const {app, BrowserWindow, dialog, ipcMain} = require('electron');
const {pathToFileURL} = require('node:url');
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const {inspect,importVideo,generateMp4Covers,checkedVolume,toolsAt} = require('./video-import.cjs');
const fs=require('node:fs');
const bundled=app.isPackaged ? path.join(process.resourcesPath,'movie-tools') :
  path.resolve(__dirname,'../../../resources/movie-tools');
const renderer=pathToFileURL(path.resolve(__dirname,'../../angular/browser/index.html'));
const serve=!app.isPackaged && process.argv.includes('--serve');
const tools=toolsAt(bundled);

function locateTools() {
  if (!fs.existsSync(tools.helper)) throw new Error('Movie Tools are missing from this Windows build.');
  const dirs=(process.env.Path || '').split(path.delimiter)
    .map(dir=>dir.replace(/^"|"$/g,'')).filter(dir=>path.isAbsolute(dir));
  if (fs.existsSync(tools.ffmpeg) && fs.existsSync(tools.ffprobe)) return tools;
  for (const dir of dirs) {
    const ffmpeg=path.join(dir,'ffmpeg.exe'), ffprobe=path.join(dir,'ffprobe.exe');
    if (fs.existsSync(ffmpeg) && fs.existsSync(ffprobe)) return {...tools,ffmpeg,ffprobe};
  }
  throw new Error('Install FFmpeg with FFprobe, add its bin folder to PATH, then restart Orbit.');
}
const sessions=new WeakMap();
function session(event) {
  const frame=event.senderFrame;
  if (!BrowserWindow.fromWebContents(event.sender) || !frame || frame.parent!==null)
    throw new Error('Open Videos from the Orbit window.');
  const current=new URL(frame.url);
  current.hash='';
  if (current.href!==renderer.href && !(serve && current.origin==='http://localhost:4200'))
    throw new Error('Open Videos from the Orbit window.');
  let state=sessions.get(event.sender);
  if (!state) {
    state={rows:new Map()}; sessions.set(event.sender,state);
    const stop=()=>{state.job?.abort(); state.rows.clear();};
    event.sender.once('destroyed',stop);
    event.sender.on('did-start-navigation',(_e,_url,inPlace,main)=>{if(main && !inPlace) stop();});
  }
  return state;
}
function registerVideoIpc() {
  ipcMain.handle('orbit-video:pick',async(event,root,quality)=>{
    const state=session(event);
    if (state.job) throw new Error('A video import is running.');
    const controller=new AbortController(); state.job=controller;
    try {
      const activeTools=locateTools();
      const volumeId=await checkedVolume(activeTools,root,controller.signal);
      const picked=await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender),{
        title:'Import Videos',properties:['openFile','multiSelections'],
        filters:[{name:'Video files',extensions:['mp4','m4v','mov','mkv','webm','avi','mpg','mpeg','ts','mts','m2ts','wmv','flv','3gp','ogv','vob',...(quality==='psm'?['psm']:[])]},{name:'All files',extensions:['*']}]});
      if (picked.canceled) return null;
      state.rows.clear();
      const rows=[];
      for (const file of picked.filePaths) {
        controller.signal.throwIfAborted();
        const token=randomUUID(), name=path.basename(file);
        try {
          const info=await inspect(activeTools,file,controller.signal,quality);
          state.rows.set(token,{file,volumeId,root,quality}); rows.push({token,name,label:info.label});
        } catch(e) {controller.signal.throwIfAborted(); rows.push({name,error:e.message});}
      }
      return rows;
    } finally {state.job=null;}
  });
  ipcMain.handle('orbit-video:start',async(event,token,root)=>{
    const state=session(event), row=state.rows.get(token);
    if (state.job || !row || row.root!==root) throw new Error('Select videos again for the mounted game volume.');
    const controller=new AbortController(); state.job=controller;
    try {
      const result=await importVideo({...row,tools:locateTools(),signal:controller.signal,progress:(phase,percent)=>{
        if (!event.sender.isDestroyed()) event.sender.send('orbit-video:progress',{token,phase,percent});
      }});
      state.rows.delete(token); return {name:result.name,artworkWarning:result.artworkWarning};
    } finally {state.job=null;}
  });
  ipcMain.handle('orbit-video:covers',async(event,root)=>{
    const state=session(event);
    if (state.job) throw new Error('A video job is running.');
    const controller=new AbortController(); state.job=controller;
    try {
      const activeTools=locateTools();
      const volumeId=await checkedVolume(activeTools,root,controller.signal);
      return await generateMp4Covers({tools:activeTools,root,volumeId,signal:controller.signal});
    } finally {state.job=null;}
  });
  ipcMain.handle('orbit-video:cancel',event=>{session(event).job?.abort();});
}
module.exports={registerVideoIpc};
