// SPDX-License-Identifier: MIT
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {importVideo,generateMp4Covers,toolsAt} = require('../src/video/video-import.cjs');

const [toolsDir, movie, stereo, output] = process.argv.slice(2).map(value=>path.resolve(value));
const headerBytes = 66768;
function assertColor(data) {
  assert.equal(data.toString('ascii',144,148),'TIM2');
  assert.equal(data.readUInt32LE(8),headerBytes);
  const pixelColors=new Set(data.subarray(208,65744));
  assert.ok([...pixelColors].some(i=>{
    const at=65744+((i&~24)|((i&8)<<1)|((i&16)>>1))*4;
    return data[at]!==data[at+1] || data[at+1]!==data[at+2];
  }),'The displayed thumbnail includes color');
}

async function main() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'orbit-video-artwork-'));
  const params={tools:toolsAt(toolsDir),root,volumeId:'fixture',volume:async()=> 'fixture'};
  try {
    const psm=await importVideo({...params,file:stereo,quality:'psm'});
    assert.equal(psm.mode,'psm');
    const movies=path.join(root,'Movies');
    const psmBytes=await fs.readFile(path.join(movies,psm.name));
    assertColor(psmBytes);
    await fs.writeFile(path.join(output,'Color Stereo.psm'),psmBytes);

    const mp4=await importVideo({...params,file:movie,quality:'standard'});
    assert.equal(mp4.mode,'copy');
    assert.equal(mp4.artworkWarning,undefined);
    const imported=path.join(movies,mp4.name);
    const importedCover=await fs.readFile(imported+'.nxcover');
    assertColor(importedCover);
    assert.equal(importedCover.length,headerBytes+20);
    assert.equal(importedCover.toString('ascii',headerBytes,headerBytes+4),'NXC1');
    const source=await fs.readFile(movie);
    assert.equal(importedCover.readBigUInt64LE(headerBytes+4),BigInt(source.length));
    assert.deepEqual(await fs.readFile(imported),source);
    await fs.writeFile(path.join(output,'Color Test.mp4.nxcover'),importedCover);

    const nested=path.join(movies,'Nested');
    await fs.mkdir(nested);
    const existing=path.join(nested,'Old clip.MP4');
    await fs.copyFile(movie,existing);
    const broken=path.join(nested,'Broken.mp4');
    await fs.writeFile(broken,'Not a video');
    const result=await generateMp4Covers(params);
    assert.deepEqual([result.created,result.upToDate,result.failed],[1,1,1]);
    assert.match(result.firstError,/Broken\.mp4/);
    assert.deepEqual(await fs.readFile(existing),source);
    const firstCover=await fs.readFile(existing+'.nxcover');
    assertColor(firstCover);
    assert.deepEqual(firstCover.subarray(208),importedCover.subarray(208));
    assert.deepEqual(await generateMp4Covers(params).then(r=>[r.created,r.upToDate,r.failed]),[0,2,1]);

    const damaged=Buffer.from(firstCover);
    damaged[208]^=1;
    await fs.writeFile(existing+'.nxcover',damaged);
    assert.equal((await generateMp4Covers(params)).created,1);
    assert.deepEqual(await fs.readFile(existing+'.nxcover'),firstCover);
    assert.deepEqual(await fs.readFile(existing),source);
    assert.ok(!(await fs.readdir(nested)).some(name=>name.endsWith('.partial')));
    console.log('Color PSM, MP4 import, existing nested MP4 backfill, retry and damaged-cover repair passed.');
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
