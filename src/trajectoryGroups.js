// Shared between the project validator, form and the bundled MCP server.
// No selector strings are executed as Perl. Only validated integer ranges,
// formulae, symbols and safely quoted existing set names enter the script.
export const groupModes={
 All:['全体系'],
 Set:['已有 MS 原子集合','集合名','与轨迹中的名称完全一致'],
 Water:['整分子水 · H₂O'],
 WaterO:['水氧 · 每个水一个 O'],
 NonWater:['非水原子'],
 Oxygen:['氧分子 · O₂'],
 CarboxylO:['羧酸根氧 · 拓扑筛选'],
 Element:['按元素','元素符号','如 C、H 或 O'],
 Range:['按原子编号','编号或区间','如 1-3,5,8-10'],
 Fragment:['按相连的组分','组分内任一原子编号','如 1,4 选中这两个原子所在的完整组分'],
 Formula:['按组分分子式','完整分子式','如 C2H6O，不含电荷和括号']
}

function parseFormula(text){
 const counts=new Map()
 if(text.length>256||! /^(?:[A-Z][a-z]?(?:[1-9]\d{0,7})?)+$/.test(text))throw Error('分子式示例 C2H6O，请包含氢且不带电荷')
 for(const [,symbol,count] of text.matchAll(/([A-Z][a-z]?)(\d*)/g)){
   counts.set(symbol,(counts.get(symbol)||0)+Number(count||1))
 }
 return [...counts.keys()].sort().map(s=>s+(counts.get(s)===1?'':counts.get(s))).join('')
}

function parseRanges(text){
 const parts=text.split(/[,，]/)
 if(parts.length>4096)throw Error('原子编号区间过多，请改用已有 MS 集合')
 const ranges=parts.map(part=>{
   const pair=/^\s*([1-9]\d{0,9})(?:\s*-\s*([1-9]\d{0,9}))?\s*$/.exec(part)
   if(!pair)throw Error('原子编号从 1 开始，如 1-3,5')
   const lo=Number(pair[1]),hi=Number(pair[2]||pair[1])
   if(hi<lo||hi>2147483647)throw Error('原子编号区间无效')
   return [lo,hi]
 }).sort((a,b)=>a[0]-b[0])
 const merged=[]
 for(const pair of ranges){
   const last=merged.at(-1)
   if(last&&pair[0]<=last[1]+1)last[1]=Math.max(last[1],pair[1])
   else merged.push(pair)
 }
 return merged
}

function parseGroup(opts,side){
 const value=opts['selection'+side]??''
 const kind=opts['group'+side]??(value?'Set':'All')
 if(typeof kind!=='string'||!Object.hasOwn(groupModes,kind))throw Error('不支持的原子分组 '+side)
 const [label,field]=groupModes[kind]
 if(typeof value!=='string'||/[\0-\x1f]/.test(value))throw Error('请检查原子分组 '+side)
 const arg=value.trim()
 if(field&&!arg)throw Error('分组 '+side+' 需要填写'+field)
 if(!field&&arg)throw Error('分组 '+side+' 的'+label+'不需要额外参数，请重新选择')
 if(kind==='All')return null
 if(kind==='Range'||kind==='Fragment')return {kind,ranges:parseRanges(arg)}
 if(kind==='Formula')return {kind,arg:parseFormula(arg)}
 if(kind==='Element'&&!/^[A-Z][a-z]?$/.test(arg))throw Error('元素符号区分大小写，如 Si')
 return {kind,arg}
}

export function parseGroups(opts){
 const A=parseGroup(opts,'A'),B=parseGroup(opts,'B')
 if(['MSD','Diffusion'].includes(opts.analysis)){
   if(B)throw Error('MSD 和扩散只接受分组 A')
 }else if(Boolean(A)!==Boolean(B)){
   throw Error('分组 A 和 B 须同时指定，或均选择全体系')
 }
 return {A,B}
}

const quote=s=>"'"+s.replace(/['\\]/g,'\\$&')+"'"

// Fixed-topology trajectories only. On the imported copy, give each atom a
// short temporary key so bonds crossing cell boundaries resolve to the same
// atom without coordinate matching. Original names are restored afterwards.
const tagAtoms=String.raw`
die "Automatic grouping requires P1 when atom labels are needed" if $doc->AsymmetricUnit->Atoms->Count != scalar @mn_atoms;
my @mn_original;
for my $ix (0..$#mn_atoms) {
  my $a = $mn_atoms[$ix];
  push @mn_original, $a->Name;
  $a->Name = "MN".($ix+1);
}
my $mn_id = sub {
  my $key = $_[0]->Name;
  die "Lost atom label in trajectory, check fixed topology" unless defined($key) && $key =~ /^MN([1-9]\d*)$/ && $1 <= scalar @mn_atoms;
  return 0+$1;
};
for my $ix (0..$#mn_atoms) {
  die "Ambiguous atom identity" unless $mn_id->($mn_atoms[$ix]) == $ix+1;
}
`

const restoreTags=String.raw`
for my $ix (0..$#mn_atoms) {
  $mn_atoms[$ix]->Name = $mn_original[$ix] // "";
}
`

const fragments=String.raw`my (@mn_part, @mn_formula, @mn_water);
my $mn_water_count = 0;
for my $ix (1..scalar @mn_atoms) {
  next if defined $mn_part[$ix];
  my $atoms = $mn_atoms[$ix-1]->FragmentUnitCell->Atoms;
  my (%counts, @members, $oxygen);
  for my $a (@$atoms) {
    my $j=$mn_id->($a);
    die "Overlapping atom fragments" if defined $mn_part[$j];
    $mn_part[$j]=$ix;
    push @members,$j;
    my $e=$a->ElementSymbol;
    $counts{$e}++;
    $oxygen=$a if $e eq "O";
  }
  die "Incomplete atom fragment" unless defined $mn_part[$ix];
  my $formula=join("", map { $_ . ($counts{$_}==1 ? "" : $counts{$_}) } sort keys %counts);
  my $iswater=$formula eq "H2O" && $oxygen->AttachedAtoms->Count==2;
  $mn_water_count++ if $iswater;
  for my $j (@members) {
    $mn_formula[$j]=$formula;
    $mn_water[$j]=$iswater;
  }
}
`

const carboxyl=String.raw`my $mn_carboxyl = sub {
  my ($o) = @_;
  return 0 unless $o->ElementSymbol eq "O";
  my $adj = $o->AttachedAtoms;
  return 0 unless @$adj == 1 && $adj->[0]->ElementSymbol eq "C";
  my $near = $adj->[0]->AttachedAtoms;
  return @$near == 3 && (grep { $_->ElementSymbol eq "O" && $_->AttachedAtoms->Count==1 } @$near)==2;
};
`

function groupFilter(side,g){
 const predicates={
  Water:'$mn_water[$_]', WaterO:'$mn_water[$_] && $mn_atoms[$_-1]->ElementSymbol eq "O"',
  NonWater:'!$mn_water[$_]', Oxygen:'$mn_formula[$_] eq "O2"',
  CarboxylO:'$mn_carboxyl->($mn_atoms[$_-1])',
  Range:'$mn_ranges_'+side+'{$_}',Fragment:'$mn_ranges_'+side+'{$mn_part[$_]}'
 }
 if(g.kind==='Formula')return '$mn_formula[$_] eq '+quote(g.arg)
 if(g.kind==='Element')return '$mn_atoms[$_-1]->ElementSymbol eq '+quote(g.arg)
 return predicates[g.kind]
}

function sideCode(side,g,hb){
 const lines=[]
 if(g.kind==='Set'){
   lines.push(`my @mn_existing_${side} = grep { $_->Name eq ${quote(g.arg)} } @mn_existing;
die "Group ${side} must match exactly one existing set" unless @mn_existing_${side}==1;
my $mn_set_${side} = $mn_existing_${side}[0]->Name;
my @mn_${side} = @{$mn_existing_${side}[0]->Items->Atoms};`)
 }else{
   if(g.ranges){
     const ranges=g.ranges.map(pair=>'['+pair.join(',')+']').join(',')
     lines.push(`my %mn_ranges_${side};
for my $span (${ranges}) {
  die "Group ${side} index exceeds atom count" if $span->[1] > scalar @mn_atoms;
  for my $i ($span->[0]..$span->[1]) { $mn_ranges_${side}{${g.kind==='Range'?'$i':'$mn_part[$i]'}} = 1; }
}`)
   }
   if(g.kind==='NonWater')lines.push('die "No bonded water for the non-water selection" unless $mn_water_count;')
   lines.push(`my @mn_${side} = map { $mn_atoms[$_-1] } grep { ${groupFilter(side,g)} } (1..scalar @mn_atoms);`)
   if(!hb)lines.push(`my $mn_set_${side} = "MolNest_${side}";
$mn_set_${side}.="_" while grep { lc($_->Name) eq lc($mn_set_${side}) } @mn_existing;`)
 }
 lines.push(`die "Group ${side} matched no atoms. Check trajectory, bonds, or set name" unless @mn_${side};`)
 if(hb){
   lines.push(`my %mn_in_${side} = map { $mn_id->($_)=>1 } @mn_${side};
die "Group ${side} has no heavy atoms" unless grep { $_->ElementSymbol ne "H" } @mn_${side};`)
 }else if(g.kind!=='Set'){
   lines.push(`my $mn_created_${side} = $doc->CreateSet($mn_set_${side}, \\@mn_${side});
die "Failed to verify generated set ${side}" unless $mn_created_${side}->Name eq $mn_set_${side} && $mn_created_${side}->Items->Atoms->Count == scalar @mn_${side};`)
 }
 lines.push(`print "MOLNEST_GROUP_${side}=", scalar(@mn_${side}), "\\n";`)
 return lines.join('\n')
}

export function groupCode(opts){
 const {A,B}=parseGroups(opts)
 if(!A)return {prepare:'',restore:'',A,B}
 const hb=opts.analysis==='HydrogenBonds'
 const kinds=[A.kind,B?.kind]
 const graph=kinds.some(k=>['Fragment','Formula','Water','WaterO','NonWater','Oxygen'].includes(k))
 const tag=hb||graph
 const code=['$traj->CurrentFrame = 1;']
 // A periodic document is infinite. Only query sets on its finite population,
 // and only when resolving names or creating collision-free Forcite sets.
 if(!hb||kinds.includes('Set'))code.push('my @mn_existing = @{$doc->UnitCell->Sets};')
 if(tag||[A,B].some(g=>g&&g.kind!=='Set'))code.push('my @mn_atoms = @{$doc->UnitCell->Atoms};')
 if(tag)code.push(tagAtoms)
 if(graph)code.push(fragments)
 if(kinds.includes('CarboxylO'))code.push(carboxyl)
 code.push(sideCode('A',A,hb))
 if(B)code.push(sideCode('B',B,hb))
 if(tag&&!hb)code.push(restoreTags)
 return {prepare:code.join('\n')+'\n',restore:hb?restoreTags:'',A,B}
}

// A volume-averaged RDF cannot recover the per-frame neighbor population.
// Work in fractional coordinates, then use the actual metric of that frame.
export function variableCoordinationCode(radius,width,grouped){
 const ids=grouped?`${tagAtoms}
my @ca=map { $mn_id->($_)-1 } @mn_A;
my @cb=map { $mn_id->($_)-1 } @mn_B;
${restoreTags}`:`my @ca=(0..$#mn_atoms);
my @cb=@ca;`
 return String.raw`
$traj->CurrentFrame=1;
my @mn_atoms=@{$doc->UnitCell->Atoms};
die "Variable-volume coordination requires a nonempty P1 cell" unless @mn_atoms && $doc->AsymmetricUnit->Atoms->Count==scalar @mn_atoms;
${ids}
my %used=map { $_=>1 } (@ca,@cb);
my @indices=keys %used;
my ($limit,$width)=(${radius},${width});
my $bins=int($limit/$width);
$bins++ if $limit-$bins*$width > 1e-10*$width;
my @hist=(0)x$bins;
my $height=sub {
  my ($u,$v,$vol)=@_;
  my $area=sqrt(($u->[1]*$v->[2]-$u->[2]*$v->[1])**2+
                ($u->[2]*$v->[0]-$u->[0]*$v->[2])**2+
                ($u->[0]*$v->[1]-$u->[1]*$v->[0])**2);
  die "Invalid periodic cell" unless $area>0 && $vol>0;
  return $vol/$area;
};
for my $frame (1..$n) {
  $traj->CurrentFrame=$frame;
  my $l=$doc->Lattice3D;
  my @vec=map { [$_->X,$_->Y,$_->Z] } ($l->VectorA,$l->VectorB,$l->VectorC);
  my $vol=$doc->SymmetrySystem->Volume;
  # Below half every face spacing, at most one translated image lies in
  # the search sphere, including in a skew cell. Never silently truncate.
  for my $k (0..2) {
    my $half=$height->($vec[$k],$vec[($k+1)%3],$vol)/2;
    die "Coordination cutoff exceeds half cell height at frame $frame (limit $half A)" if $limit>$half;
  }
  my ($ax,$ay,$az,$bx,$by,$bz,$cx,$cy,$cz)=map { @$_ } @vec;
  my @xyz;
  for my $id (@indices) {
    my $p=$mn_atoms[$id]->FractionalXYZ;
    $xyz[$id]=[$p->X,$p->Y,$p->Z];
  }
  for my $i (@ca) {
    my ($x,$y,$z)=@{$xyz[$i]};
    for my $j (@cb) {
      next if $i==$j;
      my $q=$xyz[$j];
      my ($dx,$dy,$dz)=($q->[0]-$x,$q->[1]-$y,$q->[2]-$z);
      $dx-=int($dx+($dx<0?-0.5:0.5));
      $dy-=int($dy+($dy<0?-0.5:0.5));
      $dz-=int($dz+($dz<0?-0.5:0.5));
      my $d2=($ax*$dx+$bx*$dy+$cx*$dz)**2+
             ($ay*$dx+$by*$dy+$cy*$dz)**2+
             ($az*$dx+$bz*$dy+$cz*$dz)**2;
      next if $d2>$limit*$limit;
      my $bin=int(sqrt($d2)/$width);
      --$bin if $bin>0 && ($bin>=$bins || $d2<=($bin*$width)**2);
      ++$hist[$bin];
    }
  }
}
my $out=Documents->New("result.std");
$out->ColumnHeading(0)="Outer radius (A)";
$out->ColumnHeading(1)="Mean B neighbors per A (framewise count)";
my $total=0;
for my $bin (0..$bins-1) {
  $total+=$hist[$bin];
  $out->Cell($bin,0)=($bin==$bins-1 ? $limit : ($bin+1)*$width);
  $out->Cell($bin,1)=$total/($n*scalar @ca);
}
$out->Save;
print "COORDINATION_FRAMEWISE=$n\n";`
}

export function hydrogenCode(cutoff,angle,grouped){
 const columns=['Frame','Hydrogen bonds']
 if(grouped)columns.splice(1,1,'A-B unique','A donor only','B donor only','Both orientations match','All unique')
 const counts=grouped?`my (%seen, $forward, $reverse, $shared);
  ($forward,$reverse,$shared) = (0,0,0);
  for my $bond (@$bonds) {
    my $d=$mn_id->($bond->Donor);
    my $a=$mn_id->($bond->Acceptor);
    my $h=$mn_id->($bond->Hydrogen);
    next if $seen{"$d:$h:$a"}++;
    my $ab=$mn_in_A{$d} && $mn_in_B{$a};
    my $ba=$mn_in_B{$d} && $mn_in_A{$a};
    if ($ab && $ba) { $shared++; }
    elsif ($ab) { $forward++; }
    elsif ($ba) { $reverse++; }
  }
  $table->Cell($i-1,1) = $forward+$reverse+$shared;
  $table->Cell($i-1,2) = $forward;
  $table->Cell($i-1,3) = $reverse;
  $table->Cell($i-1,4) = $shared;
  $table->Cell($i-1,5) = scalar(keys %seen);`:'$table->Cell($i-1,1) = $bonds->Count;'
 return `my $table = Documents->New("result.std");
${columns.map((name,i)=>`$table->ColumnHeading(${i}) = "${name}";`).join('\n')}
for my $i (1..$n) {
  $traj->CurrentFrame = $i;
  my $bonds = $doc->CalculateHBonds(Settings(MaxHydrogenAcceptorDistance => ${cutoff}${angle===undefined?'':', MinDonorHydrogenAcceptorAngle => '+angle}));
  $table->Cell($i-1,0) = $i;
  ${counts}
}
$table->Save;`
}
