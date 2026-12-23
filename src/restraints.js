import fs from 'node:fs'
import path from 'node:path'
import {z} from 'zod'
import {assertInside} from './config.js'
import {newJobDir,runMatScript,writeScript} from './materialsScript.js'

const index=z.number().int().positive().safe()
const positive=z.number().finite().positive()
const requested=z.array(z.object({a:index,b:index,distance:positive,force:positive}).strict()).min(1)
const key=({a,b})=>a<b?a+'-'+b:b+'-'+a
const endpoints=pairs=>pairs.flatMap(p=>[p.a,p.b])
const requireOk=(ok,message)=>{if(!ok)throw Error(message)}

function unique(pairs) {
  const seen=new Map()
  for(const p of pairs){
    requireOk(p.a!==p.b,'距离约束不能连接同一原子 '+p.a)
    requireOk(!seen.has(key(p)),'重复的距离约束 '+key(p))
    seen.set(key(p),p)
  }
  return seen
}

function attrs(tag) {
  const result=Object.create(null)
  for(const [,k,,v] of tag.matchAll(/\s([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs)){
    requireOk(!Object.hasOwn(result,k),'XSD 属性重复 '+k)
    result[k]=v.replace(/&(amp|quot|apos|lt|gt|#x[\da-f]+|#\d+);/gi,(_,e)=>
      e[0]==='#'?String.fromCodePoint(e[1]==='x'?parseInt(e.slice(2),16):Number(e.slice(1))):
      ({amp:'&',quot:'"',apos:"'",lt:'<',gt:'>'})[e])
  }
  return result
}

function vector(s) {
  const xyz=s.split(',').map(Number)
  requireOk(xyz.length===3&&xyz.every(Number.isFinite),'XSD 坐标或晶胞向量无效')
  return xyz
}

// MS stores endpoint object IDs, not UnitCell indices. In periodic files the
// HarmonicRestraint is a sibling of the DistanceStretcher, not its child.
function readModel(file,indices,query='') {
  requireOk(/\.xsd$/i.test(file)&&fs.statSync(file).isFile(),'需要 XSD 结构文件')
  const bytes=fs.readFileSync(file)
  const latin=/^\s*<\?xml\b[^>]*encoding=["'](?:latin1|iso-8859-1)["']/i.test(bytes.toString('latin1',0,140))
  const xml=bytes.toString(latin?'latin1':'utf8').replace(/<!--[\s\S]*?-->/g,'')
  requireOk(!/<!DOCTYPE(?!\s+XSD\s*(?:\[\s*\]\s*)?>)|<!ENTITY|<!\[CDATA\[/i.test(xml),'不支持的 XSD 声明')
  const tags=[],ids=new Map(),measures=[],restraints=new Map(),stack=[]
  let root=false,active,restraint,cell
  for(const [tag,close,name] of xml.matchAll(/<(\/?)([\w:.-]+)(?=[\s/>])(?:[^"'<>]|"[^"<]*"|'[^'<]*')*>/g)){
    if(close){
      requireOk(stack.pop()===name,'XSD 标签不匹配 '+name)
      if(name==='DistanceStretcher')active=null
      if(name==='HarmonicRestraint')restraint=null
      continue
    }
    if(!stack.length){
      requireOk(!root&&name==='XSD','需要单个 XSD 根节点')
      root=true
    }
    const empty=tag.endsWith('/>')
    if(!empty)stack.push(name)
    if(name==='Atom3d'){
      const id=/\sID\s*=\s*["'](\d+)["']/.exec(tag)?.[1]
      requireOk(id&&!ids.has(id),'XSD 原子 ID 缺失或重复')
      ids.set(id,tags.push(tag))
    }else if(name==='SpaceGroup'){
      const c=attrs(tag)
      if(c.AVector)cell=[c.AVector,c.BVector,c.CVector].map(v=>vector(v||'0,0,0'))
    }else if(name==='DistanceStretcher'){
      const d=attrs(tag)
      requireOk(!active,'不支持嵌套的距离测量')
      if(d.RestrictedBy){
        requireOk(!empty&&d.ID&&d.RestrictedProperties==='Distance','无法识别距离约束')
        measures.push(active=d)
      }
    }else if(name==='RestrictableMonitorTriggerSet'&&active){
      const {Objects,Properties}=attrs(tag)
      requireOk(Objects&&!active.objects&&Properties==='XYZ,XYZ','无法确认距离约束的原子对')
      active.objects=Objects
    }else if(name==='HarmonicRestraint'){
      const r=attrs(tag)
      requireOk(!empty&&!restraint&&r.ID&&!restraints.has(r.ID)&&r.RestrictsProperties==='Distance','仅支持可核实的谐和距离约束')
      restraints.set(r.ID,restraint=r)
    }else if(name==='Properties'&&restraint){
      requireOk(!restraint.values,'约束参数重复')
      restraint.values=attrs(tag)
    }else if(name.endsWith('Restraint'))throw Error('暂不支持核验此约束类型 '+name)
  }
  requireOk(root&&!stack.length&&tags.length,'无有效的 XSD 原子结构')
  const pairs=measures.map(d=>{
    const r=restraints.get(d.RestrictedBy)
    requireOk(r?.values&&r.RestrictsObjects===d.ID,'距离约束引用不匹配')
    restraints.delete(d.RestrictedBy)
    const target=d.objects?.replace(/^ci\(2\):/,'')
    const run=/^2\+(\d+)$/.exec(target)
    const parts=run?[run[1],String(Number(run[1])+1)]:target?.split(',').map(s=>s.trim())
    requireOk(parts?.length===2&&parts.every(k=>ids.has(k)),'距离约束未指向两个已知原子')
    const [a,b]=parts.map(k=>ids.get(k))
    const distance=Number(r.values.HarmonicMinimum),force=Number(r.values.HarmonicForceConstant)
    requireOk(positive.safeParse(distance).success&&positive.safeParse(force).success,'无法读取距离约束参数 '+a+'-'+b)
    return {a,b,distance,force}
  })
  requireOk(!restraints.size,'存在未匹配的谐和约束')
  unique(pairs)
  const atoms=[...new Set([...indices,...endpoints(pairs)])].map(i=>{
    requireOk(Number.isSafeInteger(i)&&i>0&&i<=tags.length,'原子编号超出 1–'+tags.length+' 的范围：'+i)
    const a=attrs(tags[i-1])
    requireOk(/^[A-Z][a-z]?$/.test(a.Components||''),'无法确认原子 '+i+' 的元素')
    const v=vector(a.XYZ||'0,0,0')
    const xyz=cell?v.map((_,j)=>v.reduce((s,x,k)=>s+x*cell[k][j],0)):v
    requireOk(xyz.every(Number.isFinite),'坐标转换失败')
    return {index:i,element:a.Components,name:a.Name||'',type:a.ForcefieldType||'',uid:a.UserID,xyz}
  })
  const model={atomCount:tags.length,pairs,atoms}
  const q=query.trim().toLowerCase()
  if(q){
    let best=0
    model.matches=[]
    model.matchCount=0
    for(let i=0;i<tags.length;i++){
      const attr=attrs(tags[i])
      const element=attr.Components||'',name=attr.Name||'',type=attr.ForcefieldType||''
      const fields=[name.toLowerCase(),type.toLowerCase()]
      const rank=element.toLowerCase()===q?3:fields.includes(q)?2:fields.some(s=>s.includes(q))?1:0
      if(!rank||rank<best)continue
      if(rank>best){best=rank;model.matches=[];model.matchCount=0}
      model.matchCount++
      if(model.matches.length<100)model.matches.push({index:i+1,element,name,type})
    }
  }
  return model
}

function summary(model) {
  const atoms=model.atoms.map(({index,element,name,type})=>({index,element,name,type}))
  return {...model,atoms}
}

export function inspectRestraints(file,indices=[],query='') {
  return summary(readModel(file,indices,query))
}

function prepare(file,pairs) {
  requireOk(requested.safeParse(pairs).success,'请提供原子编号、正的目标距离和正的力常数')
  const before=readModel(file,endpoints(pairs))
  unique([...before.pairs,...pairs])
  return before
}

export function validateRestraints(file,pairs) {
  return summary(prepare(file,pairs))
}

// Compare by one-based atom position and identity, not transient XSD object IDs.
// Coordinates and force-field types may change during subsequent Forcite jobs.
function compare(before,afterFile,added) {
  const expected=unique([...before.pairs,...added])
  const after=readModel(afterFile,endpoints([...expected.values()]))
  requireOk(before.atomCount===after.atomCount,'应用约束前后的原子总数不同')
  requireOk(after.pairs.length===expected.size,'距离约束条数不符，应有 '+expected.size+' 条，实际 '+after.pairs.length+' 条')
  const near=(x,y)=>Math.abs(x-y)<=1e-10*Math.max(x,y)
  for(const p of after.pairs){
    const old=expected.get(key(p))
    requireOk(old&&near(old.distance,p.distance)&&near(old.force,p.force),'约束原子对或参数不一致 '+key(p))
  }
  const source=new Map(before.atoms.map(a=>[a.index,a]))
  for(const a of after.atoms){
    const b=source.get(a.index)
    requireOk(b&&a.element===b.element&&(!b.name||a.name===b.name)&&(!b.uid||a.uid===b.uid),'约束原子身份不一致 '+a.index)
    if(added.length)requireOk(a.xyz.every((x,j)=>Math.abs(x-b.xyz[j])<1e-5),'添加约束时原子位置发生变化 '+a.index)
  }
  return summary(after)
}

export function verifyRestraints(beforeFile,afterFile,added=[]) {
  const before=added.length?prepare(beforeFile,added):readModel(beforeFile,[])
  return compare(before,afterFile,added)
}

function scriptFor(before,pairs) {
  // Never interpolate names, paths, or arbitrary strings from the source document.
  const atoms=before.atoms.map(v=>"["+v.index+",'"+v.element+"',"+v.xyz.join(',')+"]")
  const add=pairs.map(p=>[p.a,p.b,p.distance,p.force]).map(row=>'['+row.join(',')+']')
  return String.raw`#!perl
use strict;
use warnings;
use MaterialsScript qw(:all);
my $doc=Documents->Import("input.xsd");
my $atoms=eval { $doc->UnitCell->Atoms };
$atoms=$doc->Atoms unless defined $atoms;
die "Atom count mismatch" unless $atoms->Count==${before.atomCount};
# Confirm that import preserved the selected 1-based indices before adding any restraints.
for my $check (${atoms.join(',\n')}) {
  my ($i,$symbol,$x,$y,$z)=@$check;
  my $atom=$atoms->[$i-1];
  die "Wrong atom at index $i" unless $atom->ElementSymbol eq $symbol
    && abs($atom->X-$x)<1e-5 && abs($atom->Y-$y)<1e-5 && abs($atom->Z-$z)<1e-5;
}
for my $pair (${add.join(',\n')}) {
  my ($i,$j,$minimum,$force)=@$pair;
  my $d=$doc->CreateDistance([$atoms->[$i-1],$atoms->[$j-1]]);
  die "Invalid initial distance $i-$j" unless $d->Distance>0;
  $d->CreateRestraint("Harmonic",[HarmonicMinimum=>$minimum,HarmonicForceConstant=>$force]);
}
$doc->Save;
print "RESTRAINTS_SAVED=1\n";
`
}

export function registerRestraints(server,config,text) {
  server.tool('ms_structure_restraints',
    'Apply harmonic distance restraints to a copy of a prepared XSD. One-based UnitCell atom indices, minimum in angstrom, force constant in kcal/(mol angstrom^2). Verify all original and added pairs on disk. No placement or optimization.',
    {inputDocument:z.string().min(1),analysis:z.literal('Restraints'),cores:index.max(256).default(1),pairs:requested},
    async ({inputDocument,pairs,cores})=>{
      let jobDir
      try{
        const src=assertInside(config.workRoot,path.resolve(config.workRoot,inputDocument))
        requireOk(/\.xsd$/i.test(src)&&fs.statSync(src).isFile(),'需要 XSD 结构文件')
        jobDir=newJobDir(config,'restraints')
        const input=path.join(jobDir,'input.xsd')
        fs.copyFileSync(src,input,fs.constants.COPYFILE_EXCL)
        const before=prepare(input,pairs)
        const script=writeScript(jobDir,'restraints',scriptFor(before,pairs))
        const run=await runMatScript(config,script,[],{project:true,cores,timeoutMs:null})
        const log=fs.existsSync(script+'.out')?fs.readFileSync(script+'.out','utf8'):''
        if(!run.ok||!/^RESTRAINTS_SAVED=1$/m.test(log))
          throw Error(run.error||run.stderr||log.slice(-600)||'未确认 MS 已保存约束')
        const outputDocument=assertInside(jobDir,path.join(jobDir,'restraints_Files','Documents','input.xsd'))
        const checked=compare(before,outputDocument,pairs)
        return text({ok:true,jobDir,outputDocument,addedCount:pairs.length,...checked})
      }catch(e){
        return text({ok:false,jobDir,error:e.message})
      }
    })
}
