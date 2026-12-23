import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {z} from 'zod'
import {assertInside,loadConfig} from './config.js'
import {newJobDir,writeScript,runMatScript} from './materialsScript.js'

const worker=fileURLToPath(import.meta.url)
const shared={
  substrate:z.string().min(1).describe('Host XSD under work root. Isotherms require a 3D periodic framework.'),
  forcefield:z.enum(['Universal','COMPASSIII','Dreiding','cvff','pcff']),
  quality:z.enum(['Coarse','Medium','Fine']).default('Medium'),
  cores:z.number().int().min(1).max(256).default(1),
  execute:z.boolean().default(false).describe('False prepares only. True starts a new background MS job.')
}
const guest=z.string().min(1).describe('Nonperiodic single-molecule XSD under work root')
function input(config,name){
  const root=fs.realpathSync(config.workRoot)
  const file=assertInside(root,fs.realpathSync(assertInside(config.workRoot,path.resolve(config.workRoot,name))))
  if(!/\.xsd$/i.test(file)||!fs.statSync(file).isFile())throw Error('Expected XSD file')
  const xml=fs.readFileSync(file,'utf8')
  if(!/<XSD\b/i.test(xml)||!/<Atom3d\b/i.test(xml))throw Error('Expected atomistic XSD')
  return {file,periodic:/<(SymmetrySystem|SpaceGroup)\b/i.test(xml),cell:/<SpaceGroup\b[^>]*\bCVector=/i.test(xml)}
}
function loadJob(config,id){
  if(!/_adsorption_[a-f0-9]{6}$/.test(id))throw Error('Invalid adsorption ID')
  const dir=assertInside(fs.realpathSync(config.workRoot),fs.realpathSync(assertInside(config.workRoot,path.resolve(config.workRoot,id))))
  const job=JSON.parse(fs.readFileSync(path.join(dir,'adsorption.json'),'utf8'))
  if(job.jobId!==id)throw Error('Job ID mismatch')
  return {dir,job}
}
async function prepare(config,opts,iso,perlSettings){
  const host=input(config,opts.substrate)
  if(iso&&(!host.cell||opts.endKPa<=opts.startKPa))throw Error('Require 3D framework and endKPa > startKPa')
  const guests=(iso?[{inputDocument:opts.adsorbate}]:opts.components).map(c=>({...c,...input(config,c.inputDocument)}))
  if(guests.some(g=>g.periodic))throw Error('Adsorbates must be nonperiodic')
  if(new Set([host,...guests].map(g=>g.file.toLowerCase())).size!==guests.length+1)throw Error('Duplicate XSD input')
  const dir=newJobDir(config,'adsorption')
  const jobId=path.relative(config.workRoot,dir).split(path.sep).join('/')
  fs.copyFileSync(host.file,path.join(dir,'host.xsd'))
  const task=iso?'Sorption->AdsorptionIsotherm':'AdsorptionLocator->SimulatedAnnealing'
  const lines=['#!perl','use strict;', 'use MaterialsScript qw(:all);','my $host = Documents->Import("host.xsd");']
  if(host.cell)lines.push('$host->MakeP1;')
  lines.push('my $task = Modules->'+task+';')
  guests.forEach((g,i)=>{
    const name='guest'+i+'.xsd',v='$g'+i
    fs.copyFileSync(g.file,path.join(dir,name))
    lines.push('my '+v+' = Documents->Import("'+name+'");','$task->AddComponent('+v+');')
    if(iso)lines.push('$task->FugacityStart('+v+') = '+opts.startKPa+';','$task->FugacityEnd('+v+') = '+opts.endKPa+';')
    else lines.push('$task->Loading('+v+') = '+g.count+';')
  })
  const settings={Quality:opts.quality,CurrentForcefield:opts.forcefield,...(iso?
    {Temperature:opts.temperatureK,NumFugacitySteps:opts.intervals,UseFugacityLogScale:opts.logScale,
     NumEquilibrationSteps:opts.equilibrationSteps,NumProductionSteps:opts.productionSteps}:{NumberCycles:opts.cycles})}
  lines.push('my $r = $task->Run($host, '+perlSettings(settings)+');')
  if(iso)lines.push('$r->StudyTable->SaveAs("loading.std");')
  else lines.push('my $out = Documents->New("lowest.xsd");','$out->CopyFrom($r->LowestEnergyStructure);','$out->Save;')
  lines.push('print "ADSORPTION_SAVED=1\\n";','')
  const script=writeScript(dir,'adsorb',lines.join('\n'))
  const job={jobId,jobDir:dir,script,task,opts,createdAt:new Date().toISOString()}
  fs.writeFileSync(path.join(dir,'adsorption.json'),JSON.stringify(job,null,2))
  if(!opts.execute)return {...job,status:'prepared'}
  const child=spawn(process.execPath,[worker,jobId],{detached:true,windowsHide:true,stdio:'ignore',
    env:{...process.env,MS_MCP_WORK_ROOT:config.workRoot,MS_INSTALL_ROOT:config.installRoot}})
  await once(child,'spawn')
  child.unref()
  fs.writeFileSync(path.join(dir,'worker.pid'),String(child.pid))
  return {...job,status:'submitted'}
}

export function registerAdsorption(server,config,text,perlSettings){
  server.tool('ms_adsorption_locator','Search for low-energy adsorption sites using simulated annealing. Preview by default. Poll ms_adsorption_status after execute=true.',{
    ...shared,components:z.array(z.object({inputDocument:guest,count:z.number().int().positive().max(2147483647)}).strict()).min(1),
    cycles:z.number().int().min(1).max(1000).default(3)
  },async opts=>text(await prepare(config,opts,false,perlSettings)))
  server.tool('ms_sorption_isotherm','Single component loading vs fugacity (kPa), not pressure. Intervals + 1 points. Preview by default. Poll ms_adsorption_status after execute=true.',{
    ...shared,adsorbate:guest,temperatureK:z.number().finite().min(0.01),
    startKPa:z.number().finite().positive(),endKPa:z.number().finite().positive(),
    intervals:z.number().int().min(1).max(10000),logScale:z.boolean().default(true),
    equilibrationSteps:z.number().int().min(0).max(1e9).default(10000),
    productionSteps:z.number().int().min(1).max(1e9).default(100000)
  },async opts=>text(await prepare(config,opts,true,perlSettings)))
  server.tool('ms_adsorption_status','Read adsorption job state and native result path by jobId. Unknown means inspect jobDir before resubmitting.',{jobId:z.string().min(1)},async ({jobId})=>{
    const {dir,job}=loadJob(config,jobId)
    const result=path.join(dir,'finished.json')
    if(fs.existsSync(result))return text({...job,...JSON.parse(fs.readFileSync(result,'utf8'))})
    if(!job.opts.execute)return text({...job,status:'prepared'})
    let status='unknown'
    try{
      const pid=Number(fs.readFileSync(path.join(dir,'worker.pid'),'utf8'))
      if(Number.isSafeInteger(pid)&&pid>0){process.kill(pid,0);status='running'}
    }catch{}
    return text({...job,status})
  })
}
if(process.argv[1]&&path.resolve(process.argv[1])===worker){
  const config=loadConfig()
  const {dir,job}=loadJob(config,process.argv[2])
  let result
  try{
    const script=path.join(dir,'adsorb.pl')
    const run=await runMatScript(config,script,[],{project:true,cores:job.opts.cores,timeoutMs:null})
    const outputDocument=path.join(dir,'adsorb_Files','Documents',job.opts.adsorbate?'loading.std':'lowest.xsd')
    if(!run.ok)throw Error(run.error||run.stderr||'MS exit code '+run.code)
    if(!/^ADSORPTION_SAVED=1$/m.test(fs.readFileSync(script+'.out','utf8'))||!fs.statSync(outputDocument).size)
      throw Error('Missing MS completion marker or empty result')
    result={status:'completed',outputDocument}
  }catch(e){result={status:'failed',error:e.message}}
  fs.writeFileSync(path.join(dir,'finished.tmp'),JSON.stringify({...result,finishedAt:new Date().toISOString()}))
  fs.renameSync(path.join(dir,'finished.tmp'),path.join(dir,'finished.json'))
}
