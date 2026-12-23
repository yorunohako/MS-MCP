// Read only results from this invocation. Never rerun an analysis to draw a curve.
// MS 23.1 FrameTime and FrameTimeStep are ps, FrameEnergy is total kcal/mol.
export function observationScript(task, result='$results', trajectoryInput=false, module='Forcite') {
  const details = task === 'GeometryOptimization' ? (trajectoryInput ? `
  my $n = $doc->Trajectory->NumFrames;
  my ($unknown,$failed) = (0,0);
  for(my $i=1; $i<=$n; $i++){
    my $key = 'Converged'.$i;
    my $ok = eval { $mn_result->$key };
    if(!defined $ok){ $unknown++; } elsif(!$ok){ $failed++; }
  }
  print "MN_GEOMETRY_FRAMES=$n,$failed,$unknown\\n";
  print "MOLNEST_CONVERGED=", ($failed ? 0 : $unknown || !$n ? "unknown" : 1), "\\n";
` : `
  my $ok = eval { $mn_result->Converged };
  print "MOLNEST_CONVERGED=", (!defined $ok ? "unknown" : $ok ? 1 : 0), "\\n";
`) : ''
  const dynamic = module === 'Forcite' && task === 'Dynamics' ? `
  my $xtd = $mn_result->Trajectory;
  my $t = $xtd->Trajectory;
  my $n = $t->NumFrames;
  print "MN_FRAMES=$n\\n";
  my $prior = $t->CurrentFrame;
  # Keep random reads bounded even for multi-gigabyte trajectories.
  my $last = $n > 65 ? 64 : $n - 1;
  eval {
    for(my $k=0; $k<=$last; ++$k){
      my $i = $last ? 1+int($k*($n-1)/$last) : 1;
      $t->CurrentFrame = $i;
      my @v;
      for my $get (sub { $t->FrameTime }, sub { $t->FrameTimeStep }, sub { $xtd->Temperature },
                   sub { $xtd->PotentialEnergy }, sub { $t->FrameEnergy },
                   sub { $xtd->SymmetrySystem->Pressure }, sub { $xtd->SymmetrySystem->Density }){
        my $x = eval { $get->() };
        push @v, defined($x) ? $x : '';
      }
      print 'MN_FRAME=', join(',', $i,@v), "\\n";
    }
  };
  my $err = $@;
  $t->CurrentFrame = $prior if defined $prior;
  die $err if $err;
` : ''
  const simple = module === 'Forcite' && ['Energy','GeometryOptimization','Dynamics'].includes(task) && !trajectoryInput ?
    '  eval { my $v = $mn_result->Structure->PotentialEnergy; print "MN_POTENTIAL=$v\\n" if defined $v; };' : ''
  return `{
  my $mn_result = ${result};
  eval {
${details}${simple}
${dynamic}
  };
  print "MN_OBSERVATION_ERROR=$@\\n" if $@;
}`
}

export function convergenceStatus(log) {
  const markers = [...log.matchAll(/^MOLNEST_CONVERGED=(.*)$/gm)]
  if (markers.length !== 1) return undefined
  if (markers[0][1] === '0') return 0
  if (markers[0][1] !== '1') return undefined
  const frames = [...log.matchAll(/^MN_GEOMETRY_FRAMES=(.*)$/gm)]
  if (frames.length && (frames.length !== 1 || !/^[1-9]\d*,0,0$/.test(frames[0][1]))) return undefined
  return 1
}

export function convergenceError(task, log) {
  if (task !== 'GeometryOptimization') return ''
  const status = convergenceStatus(log)
  if (status === 1) return ''
  return status === 0
    ? '几何优化未收敛，已停止后续步骤。'
    : '未能确认几何优化收敛，已停止后续步骤。'
}
