import fs from 'node:fs'
import path from 'node:path'
import {z} from 'zod'
import {assertInside} from './config.js'
import {newJobDir,writeScript,runMatScript} from './materialsScript.js'

import {groupModes,groupCode,hydrogenCode,variableCoordinationCode} from './trajectoryGroups.js'

const mode=z.enum(Object.keys(groupModes)).optional()
const selection=z.string().trim().min(1).regex(/^[^\x00-\x1f]+$/).optional()
const parameters={
  inputDocument:z.string().regex(/\.xtd$/i),
  analysis:z.enum(['RDF','MSD','HydrogenBonds','Coordination','Diffusion']),
  selectionA:selection,selectionB:selection,
  groupA:mode,groupB:mode,minAngle:z.number().min(0).max(180).optional(),
  cutoff:z.number().positive().max(1000).optional(),
  binWidth:z.number().min(0.0001).max(1000).optional(),
  temperatureK:z.number().finite().positive().optional().describe('Metadata only'),
  cores:z.number().int().min(1).max(256).default(1)
}

// MS 23.1 selects the A-A sheet by default, even for a two-set analysis.
// Keep all sheets in the native file, but display and integrate the cross pair.
const selectRdfPair=String.raw`
if ($mn_set_A ne $mn_set_B) {
  my $ab="Total ($mn_set_A - $mn_set_B)";
  my $ba="Total ($mn_set_B - $mn_set_A)";
  my @cross=grep {
    my $title=$table->Sheets($_)->Title;
    $title eq $ab || $title eq $ba
  } 0..$table->Sheets->Count-1;
  die "Expected a unique A-B RDF sheet for $mn_set_A and $mn_set_B" unless @cross==1;
  $table->ActiveSheetIndex=$cross[0];
}
`

function analysisCode(opts,groups,perlSettings){
  const {analysis,cutoff,binWidth,minAngle}=opts
  const grouped=Boolean(groups.A)
  if(analysis==='HydrogenBonds'){
    if(binWidth||cutoff>10)throw Error('HydrogenBonds requires a cutoff up to 10 A and no bin width')
    return hydrogenCode(cutoff??2.5,minAngle??(grouped?90:undefined),grouped)
  }
  if(minAngle!==undefined)throw Error('minAngle applies only to HydrogenBonds')
  const withSets=(settings,names)=>grouped?settings.slice(0,-1)+', '+names+')':settings
  if(analysis==='MSD'||analysis==='Diffusion'){
    if(cutoff||binWidth)throw Error('MSD and Diffusion accept only group A')
    const diffusion=analysis==='Diffusion'
    let settings=withSets(perlSettings({ActiveDocumentFrameRange:'All'}),'MSDSetA => $mn_set_A')
    // MS 23.1 needs seven MSD points for a fit. The default 50% span
    // yields only 4-6 points for 7-12 frames. Keep it for longer runs.
    if(diffusion)settings=settings.slice(0,-1)+', ($n<13 ? (MSDMaxFrameLength => 100) : ()))'
    return `${diffusion?'die "Diffusion needs at least seven timed frames" if $n < 7;':''}
my $r = Modules->Forcite->Analysis->MeanSquareDisplacement($doc, ${settings});
${diffusion?String.raw`my $d = eval { $r->MSDDiffusionCoefficient };
die "MS did not return a diffusion coefficient. Check frame times and fit length. $@" unless defined $d;
print "MSD_MAX_FRAME_LENGTH=100\n" if $n < 13;
print "DIFFUSION=", $d, "\n";`:''}
$r->MSDChartAsStudyTable->SaveAs("result.std");`
  }
  const radius=cutoff??20,width=binWidth??0.02
  if(radius<0.02||width>radius)
    throw Error('RDF requires cutoff >= 0.02 A and binWidth <= cutoff')
  const settings=withSets(perlSettings({ActiveDocumentFrameRange:'All',RDFCutoff:radius,RDFBinWidth:width}),
    'RDFSetA => $mn_set_A, RDFSetB => $mn_set_B')
  const rdf=`my $r = Modules->Forcite->Analysis->RadialDistributionFunction($doc, ${settings});
my $table = $r->RDFChartAsStudyTable;${grouped?selectRdfPair:""}`
  if(analysis==='RDF')return rdf+'\n$table->SaveAs("result.std");'
  const count=grouped?'scalar @mn_B':'$doc->UnitCell->Atoms->Count'
  return `$traj->CurrentFrame = 1;
my $v = $doc->SymmetrySystem->Volume;
my $nb = ${count};
die "Expected a periodic cell and nonempty B atom selection" unless $v > 0 && $nb > 0;
my $variable_volume=0;
for my $i (2..$n) {
  $traj->CurrentFrame = $i;
  if (abs($doc->SymmetrySystem->Volume/$v-1) > 1e-6) {
    $variable_volume=1;
    last;
  }
}
if ($variable_volume) {
${variableCoordinationCode(radius,width,grouped)}
} else {
${rdf}
my $out = Documents->New("result.std");
$out->ColumnHeading(0) = "Outer radius (A)";
$out->ColumnHeading(1) = "Estimated B neighbors per A (RDF integral)";
my $factor = 4*atan2(0,-1)*$nb/(3*$v);
my $sum = 0;
my $inner = 0;
my $rows = $table->RowCount;
die "No RDF bins" unless $rows;
for my $i (0..$rows-1) {
  my $g = $table->Cell($i,1);
  die "Missing radial distribution" unless defined $g && length($g);
  my $outer = ($i+1)*${width};
  $outer = ${radius} if $outer > ${radius};
  last if $outer <= $inner;
  $sum += $factor*$g*($outer**3-$inner**3);
  $out->Cell($i,0) = $outer;
  $out->Cell($i,1) = $sum;
  $inner = $outer;
}
$out->Save;
}`
}

function checkFile(root,file){
  const stat=fs.statSync(assertInside(root,file))
  if(!stat.isFile()||!stat.size)throw Error('Missing or empty file '+file)
  return file
}

export function registerTrajectory(server,config,text,perlSettings){
  server.tool('ms_trajectory_analysis',
    'Analyze a paired XTD/TRJ under work root. RDF, coordination and H-bonds use both groups or neither. MSD and diffusion use A only. Diffusion needs >6 timed frames. For 7-12 frames only, the maximum MSD lag is set to 100% and reported as msdMaxFrameLength; treat such short fits as diagnostic. Set groupA/B to an automatic mode, or pass selectionA/B as a Set name (default), Element, Range (1-based), Fragment (seed indices), or Formula value. Bonded fragments require P1 fixed topology. Coordination uses RDF integration at constant volume. For variable-volume P1 trajectories it averages periodic neighbor counts per A and frame, excludes self, and requires cutoff <= half each cell height. Hydrogen bonds count unique donor-H-acceptor triples between groups. Distances in angstrom, angles in degrees.',
    parameters,async opts=>{
      let jobDir
      try{
        const groups=groupCode(opts)
        const code=groups.prepare+analysisCode(opts,groups,perlSettings)+groups.restore
        const xtd=checkFile(config.workRoot,path.resolve(config.workRoot,opts.inputDocument))
        const trj=checkFile(config.workRoot,xtd.replace(/\.xtd$/i,'.trj'))
        jobDir=newJobDir(config,'trajectory')
        for(const [src,name] of [[xtd,'input.xtd'],[trj,'input.trj']]){
          await fs.promises.copyFile(src,path.join(jobDir,name),fs.constants.COPYFILE_FICLONE|fs.constants.COPYFILE_EXCL)
        }
        fs.writeFileSync(path.join(jobDir,'trajectory.json'),JSON.stringify(opts,null,2))
        const script=writeScript(jobDir,'trajectory',`#!perl
use strict;
use warnings;
use utf8;
use MaterialsScript qw(:all);
my $doc = Documents->Import("input.xtd");
my $traj = $doc->Trajectory;
my $n = $traj->NumFrames;
die "No trajectory frames" unless $n;
${code}
print "TRAJECTORY_SAVED=1\\n";
`)
        const run=await runMatScript(config,script,[],{project:true,cores:opts.cores,timeoutMs:null})
        if(!run.ok)throw Error(run.error||run.stderr||'MS exit code '+run.code)
        const log=fs.readFileSync(checkFile(jobDir,script+'.out'),'utf8')
        if(!/^TRAJECTORY_SAVED=1$/m.test(log)){
          const limit=log.match(/Coordination cutoff exceeds half cell height at frame (\d+) \(limit ([^ ]+) A\)/)
          if(limit)throw Error(`配位数截断距离超过第 ${limit[1]} 帧最小晶胞高度的一半（约 ${Number(limit[2]).toFixed(3)} Å）。请减小截断距离后重试。`)
          throw Error(log.trim().slice(-1000)||'MS 未返回轨迹分析完成标记，请检查 trajectory.pl.out。')
        }
        const outputDocument=checkFile(jobDir,path.join(jobDir,'trajectory_Files','Documents','result.std'))
        const diffusion=log.match(/^DIFFUSION=(.+)$/m)?.[1]
        if(opts.analysis==='Diffusion'&&(!diffusion?.trim()||!Number.isFinite(Number(diffusion))))throw Error('Missing diffusion coefficient')
        const span=/^MSD_MAX_FRAME_LENGTH=100$/m.test(log)?{msdMaxFrameLength:100}:{}
        const frameCount=Number(log.match(/^COORDINATION_FRAMEWISE=(\d+)$/m)?.[1])
        const coordination=opts.analysis==='Coordination'?(frameCount?{coordinationMethod:'framewise',frameCount}:{coordinationMethod:'rdf'}):{}
        const groupCounts={}
        for(const side of ['A','B'])if(groups[side]){
          const count=Number(log.match(new RegExp('^MOLNEST_GROUP_'+side+'=(\\d+)$','m'))?.[1])
          if(!Number.isSafeInteger(count)||count<1)throw Error('未能核实分组 '+side+' 匹配的原子数')
          groupCounts[side]=count
        }
        return text({ok:true,jobDir,outputDocument,diffusion,...span,...coordination,...(groups.A?{groupCounts}:{})})
      }catch(e){
        return text({ok:false,jobDir,error:e.message})
      }
    })
}

