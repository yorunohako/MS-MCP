import fs from 'node:fs'
import path from 'node:path'
import {z} from 'zod'
import {assertInside} from './config.js'
import {newJobDir, writeScript, runMatScript} from './materialsScript.js'

function xsd(config, name) {
  const file = assertInside(config.workRoot, path.resolve(config.workRoot, name))
  const real = assertInside(fs.realpathSync(config.workRoot), fs.realpathSync(file))
  if (!/\.xsd$/i.test(real) || !fs.statSync(real).isFile()) throw Error('Expected an XSD file')
  const xml = fs.readFileSync(real, 'utf8')
  if (!/<XSD\b/i.test(xml) || !/<Atom3d\b/i.test(xml)) throw Error('Expected atomistic XSD')
  return real
}

function scriptFor({analysis, radius, gap, surfaceZ}) {
  const shared = String.raw`#!perl
use strict;
use warnings;
use POSIX qw(floor);
use MaterialsScript qw(:all);

sub xyz {
    my ($p) = @_;
    return ($p->X, $p->Y, $p->Z);
}
sub cell {
    my ($doc) = @_;
    my $l = $doc->SymmetrySystem->SymmetryDefinition;
    my @d = ($l->VectorA->X, $l->VectorB->Y, $l->VectorC->Z);
    die "Require axis-aligned orthorhombic 3D cell" if
        grep { $_ <= 0 } @d;
    die "Require axis-aligned orthorhombic 3D cell" if
        abs($l->LengthA-$d[0])+abs($l->LengthB-$d[1])+abs($l->LengthC-$d[2]) > 1e-7;
    return (@d, xyz($l->LatticeOrigin));
}
sub hydrogens {
    my ($o) = @_;
    return unless $o->ElementSymbol eq "O";
    my $h = $o->AttachedAtoms;
    return unless $h->Count == 2;
    for my $a (@$h) {
        return unless $a->ElementSymbol eq "H" && $a->AttachedAtoms->Count == 1;
    }
    return @$h;
}
sub wrap {
    my ($x, $length) = @_;
    return $x - $length * floor($x / $length);
}
my $surface = ${surfaceZ};
my $doc = Documents->Import("input.xsd");
my ($a,$b,$c,$x0,$y0,$z0) = cell($doc);
die "Surface outside input cell" unless $surface >= $z0 && $surface < $z0+$c;
`
  const action = analysis === 'ContactAngle' ? String.raw`
print "CELL_XY=$a,$b\n";
for my $o (@{$doc->UnitCell->Atoms}) {
    my @h = hydrogens($o);
    next unless @h;
    my ($x,$y,$z) = xyz($o);
    $z = $z0 + wrap($z-$z0,$c);
    print "WATER_XYZ=$x,$y,$z\n" if $z > $surface;
}
` : String.raw`
my ($r,$gap) = (${radius},${gap});
my $water = Documents->Import("water.xsd");
my @box = cell($water);
for my $width ($a,$b,@box[0..2]) {
    die "Diameter exceeds available cell" if 2*$r > $width;
}
die "Insufficient headspace above substrate" if $surface+$gap+2*$r > $z0+$c;
my $out = Documents->New("droplet.xsd");
$out->CopyFrom($doc);
$out->MakeP1;
my @center = ($x0+$a/2, $y0+$b/2, $surface+$gap+$r);
my $count = 0;
for my $o (@{$water->UnitCell->Atoms}) {
    my @h = hydrogens($o);
    next unless @h;
    my @p = xyz($o);
    my @d = map { wrap($p[$_]-$box[$_+3],$box[$_])-$box[$_]/2 } 0..2;
    next if $d[0]**2+$d[1]**2+$d[2]**2 > $r**2;
    my @q = map { $center[$_]+$d[$_] } 0..2;
    my $oxygen = $out->CreateAtom("O",Point(X=>$q[0],Y=>$q[1],Z=>$q[2]));
    for my $hydrogen (@h) {
        my @v = xyz($hydrogen);
        my @u = map { $q[$_]+wrap($v[$_]-$p[$_]+$box[$_]/2,$box[$_])-$box[$_]/2 } 0..2;
        my $atom = $out->CreateAtom("H",Point(X=>$u[0],Y=>$u[1],Z=>$u[2]));
        $out->CreateBond($oxygen,$atom,"Single");
    }
    ++$count;
}
die "No bonded waters within radius" unless $count;
$out->Save;
print "WATER_COUNT=$count\n";
`
  return shared + action + 'print "WETTING_SAVED=1\\n";\n'
}

function numbers(line, n) {
  const fields = line.split(',')
  if (fields.length !== n || fields.some(x => !x.trim() || !Number.isFinite(Number(x))))
    throw Error('Invalid water coordinates or cell')
  return fields.map(Number)
}

function mean(values) {
  return values.reduce((total, x) => total + x, 0) / values.length
}

// Unwrap each periodic lateral coordinate around the circular mean before recentering.
function centered(values, length) {
  if (length !== undefined) {
    if (!(length > 0)) throw Error('Invalid cell length')
    const phase = values.map(v => 2*Math.PI*v/length)
    const origin = Math.atan2(mean(phase.map(Math.sin)), mean(phase.map(Math.cos))) / (2*Math.PI)
    values = values.map(v => v - length * Math.round(v/length - origin))
  }
  const center = mean(values)
  return values.map(v => v-center)
}

function fit(log, surfaceZ, binWidth) {
  const cell = /^CELL_XY=(.*)$/m.exec(log)
  const [a,b] = cell ? numbers(cell[1],2) : []
  const points = Array.from(log.matchAll(/^WATER_XYZ=(.*)$/gm), m => numbers(m[1],3))
    .filter(p => p[2] > surfaceZ)
  const x = centered(points.map(p => p[0]), a)
  const y = centered(points.map(p => p[1]), b)
  const bins = new Map()
  points.forEach((p,i) => {
    const h = p[2]-surfaceZ
    const key = Math.floor(h/binWidth)
    if (!bins.has(key)) bins.set(key, [])
    bins.get(key).push([h,Math.hypot(x[i],y[i])])
  })
  const profile = []
  for (const layer of bins.values()) {
    if (layer.length < 5) continue
    layer.sort((a,b) => a[1]-b[1])
    const h = mean(layer.map(p => p[0]))
    const r = layer[Math.floor(0.95*(layer.length-1))][1]
    profile.push({h, r, s:h*h+r*r})
  }
  if (profile.length < 4) throw Error('Need at least four layers of five water oxygens each')
  if (!profile.some(p => p.h <= 2*binWidth+2)) throw Error('No water profile near surface')
  // r² + h² = 2*centerHeight*h + baseRadius²
  const h0 = mean(profile.map(p => p.h))
  const s0 = mean(profile.map(p => p.s))
  const center = mean(profile.map(p => (p.h-h0)*(p.s-s0))) / (2*mean(profile.map(p => (p.h-h0)**2)))
  const base2 = s0-2*center*h0
  const radius = Math.sqrt(base2+center**2)
  if (!(base2 > 0 && Number.isFinite(radius))) throw Error('Sphere does not intersect surface')
  if (cell && 2*(center >= 0 ? radius : Math.sqrt(base2)) >= Math.min(a,b))
    throw Error('Droplet may overlap periodic images')
  const rmse = Math.sqrt(mean(profile.map(p => (Math.hypot(p.h-center,p.r)-radius)**2)))
  if (rmse > 0.15*radius) throw Error('Poor spherical-cap fit')
  const angleDegrees = Math.acos(-center/radius)*180/Math.PI
  const classification = Math.abs(angleDegrees-90)<1e-6 ? 'neutral' :
    angleDegrees<90 ? 'hydrophilic' : 'hydrophobic'
  return {angleDegrees,classification,waterCount:points.length,layerCount:profile.length,
    radiusAngstrom:radius,rmseAngstrom:rmse,surfaceZ,binWidth,method:'single_snapshot_oxygen_r95_spherical_cap'}
}

export function registerWetting(server, config, text, perlSettings) {
  server.tool('ms_wetting',
    'Axis-aligned orthorhombic 3D cells. Crop bonded H2O by oxygen position above a flat slab or estimate apparent contact angle from a single equilibrated isolated droplet snapshot. No MD is run.',
    {
      inputDocument:z.string().min(1).describe('Substrate with vacuum or MD snapshot XSD under work root'),
      analysis:z.enum(['Droplet','ContactAngle']),
      waterDocument:z.string().min(1).optional().describe('Periodic water XSD required for Droplet'),
      surfaceZ:z.number().finite().describe('Cartesian surface height in angstrom'),
      radius:z.number().finite().positive().default(15),
      gap:z.number().finite().nonnegative().default(2),
      binWidth:z.number().finite().positive().default(2),
      cores:z.number().int().min(1).max(256).default(1)
    }, async opts => {
      let jobDir
      try {
        const build = opts.analysis === 'Droplet'
        if (build && !opts.waterDocument) throw Error('Droplet requires waterDocument')
        const input = xsd(config,opts.inputDocument)
        const water = build && xsd(config,opts.waterDocument)
        jobDir = newJobDir(config,'wetting')
        fs.copyFileSync(input,path.join(jobDir,'input.xsd'))
        if (build) fs.copyFileSync(water,path.join(jobDir,'water.xsd'))
        const script = writeScript(jobDir,'wetting',scriptFor(opts))
        const run = await runMatScript(config,script,[],{project:true,cores:opts.cores,timeoutMs:null})
        const log = fs.existsSync(script+'.out') ? fs.readFileSync(script+'.out','utf8') : ''
        if (!run.ok || !/^WETTING_SAVED=1$/m.test(log))
          throw Error(run.timedOut ? 'MS timeout' : run.error || run.stderr || log.slice(-500) || 'Missing MS completion marker')
        if (build) {
          const waterCount = Number(/^WATER_COUNT=(\d+)$/m.exec(log)?.[1])
          if (!Number.isSafeInteger(waterCount) || waterCount < 1) throw Error('Invalid water count')
          const outputDocument = xsd(config,path.join(jobDir,'wetting_Files','Documents','droplet.xsd'))
          return text({ok:true,jobDir,outputDocument,waterCount})
        }
        const result = fit(log,opts.surfaceZ,opts.binWidth)
        const outputDocument = path.join(jobDir,'angle.csv')
        fs.writeFileSync(outputDocument,Object.keys(result).join(',')+'\n'+Object.values(result).join(',')+'\n')
        return text({ok:true,jobDir,outputDocument,...result})
      } catch (e) {
        return text({ok:false,jobDir,error:e.message})
      }
    })
}

