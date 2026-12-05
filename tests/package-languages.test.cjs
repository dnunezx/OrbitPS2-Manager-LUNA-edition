const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');

async function main() {
  const [orbit, packageFolder, evidenceFolder] = process.argv.slice(2);
  const {verifyPackage} = require(path.join(process.env.ORBIT_ENGINE_COMPILED === '1' ? path.join(orbit,'dist') : orbit,'src/nexus/nexus-package.cjs'));
  const {NexusJobs} = require(path.join(process.env.ORBIT_ENGINE_COMPILED === '1' ? path.join(orbit,'dist') : orbit,'src/nexus/nexus-jobs.cjs'));
  const resources = path.join(orbit,'resources/nexus-installer');
  const manifest = JSON.parse(await fs.readFile(path.join(packageFolder,'nexus-package.json')));
  const pkg = await verifyPackage(path.join(packageFolder,manifest.system.name),resources);
  assert.equal(pkg.languages.length,8);
  assert.equal(pkg.languages.some(row=>row.code==='rus'),false);
  const profile = pkg.profile==='sony-hdd'?'sony':'third-party';
  const root = path.resolve(evidenceFolder,randomUUID());
  await fs.mkdir(root,{recursive:true});
  const baselineLane = process.env.ORBIT_ENGINE_BASELINE === 'rc7' ? 'rc7' : 'rc8';
  const inputSpec = JSON.parse(await fs.readFile(path.resolve(evidenceFolder,'../runtime-update-v01',profile,'inputs.json')));
  const baseline = baselineLane === 'rc7' ? inputSpec.rc7 : pkg.system.file;
  const expectedBaseline = baselineLane === 'rc7' ? inputSpec.rc7_sha : pkg.system.sha256;
  const baselineHash = createHash('sha256');
  const baselineHandle = await fs.open(baseline,'r');
  try { for await (const block of baselineHandle.createReadStream({autoClose:false})) baselineHash.update(block); }
  finally { await baselineHandle.close(); }
  assert.equal(baselineHash.digest('hex'),expectedBaseline,'Installed baseline differs from its receipt');
  const target = {Number:900,Model:'Ordinary-file language model',Serial:'FILE-LANGUAGE',UniqueId:'FILE-LANGUAGE',
    Path:'file-model',Size:160041885696,FreshEligible:true,UpdateEligible:true,kind:'file-model',
    baseline};
  const powershell = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const pinned = ['src/nexus/package-engine.cjs','src/nexus/nexus-package.cjs','src/nexus/nexus-jobs.cjs',
    'resources/nexus-installer/Invoke-Nexus-PackageJob.ps1','resources/nexus-installer/Nexus-EngineEnvelope.ps1'];
  const fingerprint = () => Promise.all(pinned.map(async name=>[name,createHash('sha256').update(await fs.readFile(path.join(orbit,name))).digest('hex')]));
  const frozen = await fingerprint();
  const jobs = new NexusJobs({resources,profile:root,powershell,execFile:(exe,args,options,callback)=>{
    if(args.includes(path.join(resources,'Get-Nexus-Targets.ps1'))) return callback(null,JSON.stringify([target]));
    execFile(powershell,['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(resources,'Invoke-Nexus-PackageJob.ps1'),
      '-RequestPath',args[args.indexOf('-RequestPath')+1],'-RequestSha256',args[args.indexOf('-RequestSha256')+1],'-FileBackedTest'],options,callback);
  }});
  const [disk] = await jobs.list();
  await assert.rejects(jobs.start(pkg,disk.token,'update','',()=>{},'rus'),/dashboard language/);
  const results=[];
  for(const mode of ['update','fresh']) {
    console.log(`Checking ${profile} Portuguese ${mode}`);
    const result=await jobs.start(pkg,disk.token,mode,mode==='fresh'?'FORMAT FILE-LANGUAGE':'',()=>{},'por');
    assert.equal(result.ok,true,JSON.stringify(result));
    const evidence=JSON.parse(await fs.readFile(result.receipt));
    assert.equal(evidence.physical_access,false);
    results.push({language:'por',baseline:baselineLane,baselineSha256:expectedBaseline,...evidence});
    console.log(`Passed ${profile} Portuguese ${mode}`);
  }
  assert.deepEqual(await fingerprint(),frozen);
  await fs.writeFile(path.resolve(evidenceFolder,`language-${profile}-${baselineLane}-acceptance.json`),JSON.stringify({frozen,results,physical_access:false},null,2)+'\n');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
