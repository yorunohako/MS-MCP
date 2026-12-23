import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { assertInside } from "./config.js";
import { newJobDir, runMatScript, writeScript } from "./materialsScript.js";

const index = z.number().int().positive();
const distance = z.number().finite().positive();

function perlPath(file) {
  return "'" + file.replaceAll("\\", "/").replaceAll("'", "\\'") + "'";
}

function buildScript(args, input, output, perlSettings) {
  const { analysis, forcefields, atomA, atomB, start, end, intervals, threshold } = args;
  const fields = forcefields.map(field => perlSettings({
    CurrentForcefield: field, AssignForcefieldTypes: true, ChargeAssignment: "Forcefield assigned",
  }));
  return String.raw`use strict;
use warnings;
use MaterialsScript qw(:all);
use Scalar::Util qw(looks_like_number);
sub checked {
  my ($v) = @_;
  die "Missing or invalid numeric result" unless defined($v) && looks_like_number($v) && $v !~ /inf|nan/i;
  return $v;
}
my $source = Documents->Import(${perlPath(input)});
open my $csv, '>', ${perlPath(output)} or die "Opening report: $!";
sub row { print {$csv} join(',', @_), "\n" or die "Writing report: $!" }
my $mode = "${analysis}";
my $limit = ${threshold ?? 0};
my ($ia,$ib,$start,$end,$steps) = (${atomA ?? 1},${atomB ?? 2},${start ?? 0},${end ?? 0},${analysis === "Scan" ? intervals : 0});
my @fields = qw(${forcefields.join(" ")});
my @settings = (${fields.join(",\n")});
if ($mode eq 'Scan') {
  row(qw(forcefield atom_A atom_B distance_A potential_kcal_mol delta_from_start_kcal_mol));
} elsif ($mode eq 'Forces') {
  row(qw(forcefield atom_index element Fx Fy Fz magnitude_kcal_mol_A threshold_kcal_mol_A exceeds_threshold));
} else {
  row(qw(forcefield atoms potential_kcal_mol RMS_force_kcal_mol_A max_force_kcal_mol_A max_atom_index));
}
for my $k (0 .. $#fields) {
  my $field = $fields[$k];
  print "Checking $field\n";
  my $doc = Documents->New("check$k.xsd");
  $doc->CopyFrom($source);
  my @atoms = @{$doc->UnitCell->Atoms};
  die "Empty structure" unless @atoms;
  if ($mode eq 'Scan') {
    die "Atom index out of bounds" if $ia > @atoms || $ib > @atoms;
    my ($a,$b) = @atoms[$ia-1,$ib-1];
    my ($x,$y,$z) = ($a->X,$a->Y,$a->Z);
    my ($dx,$dy,$dz) = ($b->X-$x,$b->Y-$y,$b->Z-$z);
    my $length = sqrt($dx**2+$dy**2+$dz**2);
    die "Coincident atoms" unless $length > 0;
    my $initial;
    for my $step (0 .. $steps) {
      my $r = $start + ($end-$start)*$step/$steps;
      my $scale = $r/$length;
      $b->XYZ = Point(X=>$x+$scale*$dx,Y=>$y+$scale*$dy,Z=>$z+$scale*$dz);
      Modules->Forcite->Energy->Run($doc,$settings[$k]);
      my $actual = sqrt(($b->X-$a->X)**2+($b->Y-$a->Y)**2+($b->Z-$a->Z)**2);
      die "Scan distance mismatch" if abs(checked($actual)-$r)>1e-5;
      my $energy = checked($doc->PotentialEnergy);
      $initial = $energy unless $step;
      row($field,$ia,$ib,$actual,$energy,$energy-$initial);
    }
  } else {
    Modules->Forcite->Energy->Run($doc,$settings[$k]);
    my ($sum,$max,$peak) = (0,-1,0);
    for my $i (0 .. $#atoms) {
      my $atom = $atoms[$i];
      my $f = $atom->Force;
      die "Missing force on atom ".($i+1) unless defined $f;
      my ($fx,$fy,$fz) = map { checked($_) } ($f->X,$f->Y,$f->Z);
      my $norm = checked(sqrt($fx**2+$fy**2+$fz**2));
      $sum += $norm**2;
      ($max,$peak) = ($norm,$i+1) if $norm > $max;
      row($field,$i+1,$atom->ElementSymbol,$fx,$fy,$fz,$norm,$limit,($norm>$limit ? 1 : 0)) if $mode eq 'Forces';
    }
    row($field,scalar @atoms,checked($doc->PotentialEnergy),sqrt($sum/scalar @atoms),$max,$peak) if $mode eq 'Compare';
  }
}
close $csv or die "Closing report: $!";
print "FORCECHECK_OK\n";
`;
}

export function registerForcecheck(server, config, text, perlSettings) {
  server.tool("ms_force_check",
    "Forcite single points on copies. Compare force metrics without ranking absolute energies. Forces flags magnitudes above threshold (kcal/mol/angstrom). Scan moves B along Cartesian A-B, no minimum image or relaxation, indices are one-based UnitCell atoms, distances in angstrom.",
    {
      inputDocument: z.string().min(1), analysis: z.enum(["Compare","Forces","Scan"]),
      forcefields: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)).min(1).max(16),
      atomA: index.optional(), atomB: index.optional(), start: distance.optional(), end: distance.optional(),
      intervals: z.number().int().min(1).max(10000).optional(),
      threshold: z.number().finite().nonnegative().optional(), cores: index.default(1),
    },
    async args => {
      let jobDir;
      try {
        const { analysis, atomA, atomB, start, end, intervals, threshold } = args;
        if (analysis === "Scan" && (!atomA || !atomB || atomA === atomB || !start || !end || start === end || !intervals))
          throw new Error("Scan requires distinct atomA and atomB, distinct start and end, and intervals");
        if (analysis === "Forces" && threshold === undefined) throw new Error("Forces requires threshold");
        const input = assertInside(config.workRoot, path.resolve(config.workRoot, args.inputDocument));
        if (path.extname(input).toLowerCase() !== ".xsd" || !fs.statSync(input).isFile())
          throw new Error("Expected an XSD file inside the work root");
        jobDir = newJobDir(config, "forcecheck");
        const outputDocument = path.join(jobDir, "forcecheck.csv");
        fs.copyFileSync(input,path.join(jobDir,"input.xsd"));
        const script = writeScript(jobDir, "forcecheck", buildScript(args, "input.xsd", "forcecheck.csv", perlSettings));
        const run = await runMatScript(config, script, [], { cores: args.cores, project: true, timeoutMs: null });
        const log = fs.existsSync(script+".out") ? fs.readFileSync(script+".out","utf8") : "";
        if (!run.ok || !/^FORCECHECK_OK$/m.test(log))
          throw new Error(run.error || run.stderr || log.slice(-2000) || "Forcite did not report completion");
        const fd = fs.openSync(assertInside(jobDir, outputDocument), "r");
        try {
          const header = Buffer.alloc(4096);
          const count = fs.readSync(fd, header);
          if (!/^[^\r\n]+\r?\n\S/.test(header.toString("utf8",0,count))) throw new Error("Empty force check report");
        } finally { fs.closeSync(fd); }
        return text({ ok:true, jobDir, outputDocument });
      } catch (error) {
        return text({ ok:false, jobDir, error:error.message });
      }
    });
}

