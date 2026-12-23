import {observationScript, convergenceError} from "./observations.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { assertInside } from "./config.js";
import { newJobDir, runMatScript, writeScript } from "./materialsScript.js";

const catalog = JSON.parse(fs.readFileSync(new URL("./official.json", import.meta.url), "utf8"));
const moduleName = z.enum(Object.keys(catalog));
const settingsSchema = z.record(z.string(),z.union([z.string().regex(/^[^\x00]*$/),z.number().finite(),z.boolean()])).default({});
const componentMethods = {
  FixedLoading: { loading: "Loading" },
  Locate: { loading: "Loading" },
  FixedPressure: { fugacity: "Fugacity" },
  AdsorptionIsotherm: { startKPa: "FugacityStart", endKPa: "FugacityEnd" },
  HenryConstant: {},
};
const file = z.string().min(1).regex(/^[^\x00-\x1f]+$/);
const positive = z.number().finite().positive();
const component = z.object({
  inputDocument: file, loading: positive.int().optional(), fugacity: positive.optional(),
  startKPa: positive.optional(), endKPa: positive.optional(),
}).strict();

function nonempty(file) {
  const stat = fs.statSync(file,{throwIfNoEntry:false});
  return stat?.isFile() && stat.size > 0;
}

function documentPath(root, name, input) {
  const source = assertInside(root, path.resolve(root, name));
  const ext = path.extname(source).toLowerCase();
  if (ext !== ".xsd" && ext !== ".xtd") throw new Error("Expected .xsd or .xtd");
  if (input === "trajectory" && ext !== ".xtd") throw new Error("This task requires a trajectory (.xtd)");
  if (input === "structure" && ext !== ".xsd") throw new Error("This task requires a structure (.xsd)");
  if (!nonempty(source)) throw new Error("Missing or empty input file: " + source);
  if (ext === ".xtd") {
    const trj = assertInside(root, source.slice(0,-4) + ".trj");
    if (!nonempty(trj)) throw new Error("Missing paired trajectory: " + trj);
  }
  return source;
}

function priority(key) {
  if(key==="Quality")return 0;
  if(key==="ElectronicQuality"||key==="KPointOverallQuality")return 1;
  return key.endsWith("Quality") ? 2 : 3;
}

function buildScript(root, args, perlSettings, jobDir, copies) {
  function reference(source, stem) {
    // Import copies external documents into this invocation's project. Only
    // stage another copy for incompatible paths or the reserved snapshot name.
    let name = path.relative(jobDir,source);
    if (path.isAbsolute(name) || /[^ -~]/.test(name) || /^result\.xsd$/i.test(path.basename(name))) {
      const ext = path.extname(source).toLowerCase();
      name = stem + ext;
      copies.push([source,name]);
      if(ext===".xtd")copies.push([source.slice(0,-4)+".trj",stem+".trj"]);
    }
    return "'" + name.replaceAll("\\","/").replaceAll("'","\\'") + "'";
  }
  const { module, task, inputDocument, settings, components } = args;
  if (!Object.hasOwn(catalog[module], task)) throw new Error("Unknown " + module + " task: " + task);
  const spec = catalog[module][task];
  const runTask = spec.runTask || task;
  const entries = Object.entries({...spec.preset,...settings});
  for (const [key,value] of entries) {
    if (!Object.hasOwn(spec.settings, key)) throw new Error("Unsupported setting for " + task + ": " + key);
    if (key === "ParameterFile" && /[\\/:]/.test(value)) throw new Error("ParameterFile expects a filename");
    if (key === "CurrentForcefield" && (/[\\:]/.test(value) || String(value).split("/").includes("..")))
      throw new Error("Expected a forcefield name or project reference");
  }
  // Quality resets dependent settings. Quote all keys, including 2DPeriodic... and 3DPeriodic...
  entries.sort(([a],[b]) => priority(a)-priority(b));
  const options = perlSettings(Object.fromEntries(entries.map(([k,v]) => ['"' + k + '"',v])));
  const input = documentPath(root, inputDocument, spec.input);
  const lines = ["use utf8;", "use strict;", "use warnings;", "use MaterialsScript qw(:all);",
    "my $doc = Documents->Import(" + reference(input,"host") + ");"];
  if (module === "Sorption") {
    if (!components.length) throw new Error("Sorption requires one or more nonperiodic single-molecule XSD components");
    const methods = componentMethods[task];
    const seen = new Set([input.toLowerCase()]);
    lines.push("$doc->MakeP1;", "my $task = Modules->Sorption->" + task + ";");
    for (const [i,c] of components.entries()) {
      const source = documentPath(root, c.inputDocument, "structure");
      if (seen.has(source.toLowerCase())) throw new Error("Duplicate component or framework");
      seen.add(source.toLowerCase());
      const variable = "$component" + i;
      lines.push("my " + variable + " = Documents->Import(" + reference(source,"guest"+i) + ");", "$task->AddComponent(" + variable + ");");
      for (const key of Object.keys(c)) {
        if (key !== "inputDocument" && c[key] !== undefined && !Object.hasOwn(methods,key))
          throw new Error(task + " does not accept component " + key);
      }
      for (const [key,method] of Object.entries(methods)) {
        if (c[key] === undefined) throw new Error(task + " requires component " + key);
        lines.push("$task->" + method + "(" + variable + ") = " + c[key] + ";");
      }
    }
    lines.push("my $result = $task->Run($doc, " + options + ");");
    components.forEach((_,i) => lines.push("$task->RemoveComponent($component" + i + ");"));
  } else {
    if (components.length) throw new Error("Components only apply to Sorption");
    const method = module === "Analysis" ? "Forcite->Analysis->" + task : module + "->" + runTask + "->Run";
    lines.push("my $result = Modules->" + method + "($doc, " + options + ");");
  }
  lines.push('die "No result returned" unless defined $result;');
  const trajectoryInput = /\.xtd$/i.test(input);
  const trajectory = spec.trajectory || (spec.trajectoryForXtd && trajectoryInput);
  const ext = {Forcite:"txt",DMol3:"outmol",CASTEP:"castep"}[module];
  if (ext) {
    lines.push('eval { $result->Report->Export("report.' + ext + '"); };',
      'print "MN_REPORT_ERROR=$@\\n" if $@;');
    if (module==="Forcite" || task==="GeometryOptimization") {
      // DMol3 optimizes the current frame, while Forcite optimizes every frame.
      lines.push(observationScript(task,'$result',module==="Forcite" && trajectoryInput,module));
    }
  }
  if (trajectory) {
    // Use the actual result name, not the first XTD in the project (there may
    // also be an input or reduced trajectory). Save natively without re-export.
    lines.push('my $xtd = $result->Trajectory;',
      'my $frames = $xtd->Trajectory->NumFrames;',
      'die "No trajectory frames" unless $frames > 0;',
      '$xtd->Save;',
      'print "MN_TRAJECTORY=", $xtd->Name, ".xtd\\n";');
    if (module!=="Forcite" || task!=="Dynamics") lines.push('print "MN_FRAMES=$frames\\n";');
  }
  if (spec.structure) {
    const fromFrame = module==="Forcite" && (trajectoryInput || task==="ConfinedShear");
    if (fromFrame) lines.push('$xtd->Trajectory->CurrentFrame = $frames;');
    lines.push('my $snapshot = Documents->New("result.xsd");',
      '$snapshot->CopyFrom(' + (fromFrame ? '$xtd' : '$result->Structure') + ');',
      '$snapshot->Save;',
      'print "MN_STRUCTURE=result.xsd\\n";',
      'print "MOLNEST_SAVED=1\\n";');
  }
  lines.push('print "OFFICIAL_OK=1\\n";', "");
  return {script:lines.join("\n"),runTask,settings:Object.fromEntries(entries),trajectory,structure:spec.structure};
}

function nativeOutput(dir, requireProject) {
  const project = assertInside(dir, path.join(dir,"official.stp"));
  if (nonempty(project)) return project;
  if (requireProject) throw new Error("Missing or empty official.stp");
  const output = path.join(dir,"official.txt");
  const files = fs.readdirSync(dir,{ recursive:true, withFileTypes:true })
    .filter(f => f.isFile()).map(f => path.relative(dir,path.join(f.parentPath,f.name)));
  fs.writeFileSync(output, files.sort().join("\n")+"\n", { flag:"wx" });
  return output;
}

function resultDocuments(dir, log, plan) {
  const result={};
  if(!plan.structure && !plan.trajectory)return result;
  const docs = assertInside(dir, path.join(dir,"official_Files","Documents"));
  if(plan.structure){
    const snapshot = assertInside(dir,path.join(docs,"result.xsd"));
    if(!nonempty(snapshot))throw new Error("Missing or empty saved result.xsd");
    result.structureDocument=snapshot;
  }
  if(plan.trajectory){
    const name=log.match(/^MN_TRAJECTORY=([^\\/:*?"<>|\r\n]+\.xtd)$/im)?.[1];
    if(!name)throw new Error("Missing result trajectory name");
    const files=fs.readdirSync(docs,{recursive:true,withFileTypes:true})
      .filter(f=>f.isFile() && f.name.toLowerCase()===name.toLowerCase());
    if(files.length!==1)throw new Error("Missing or ambiguous result trajectory: "+name);
    result.trajectoryDocument=documentPath(dir,path.join(files[0].parentPath,files[0].name),"trajectory");
  }
  return result;
}

export function registerOfficial(server, config, text, perlSettings, {dmol3Alias=false}={}) {
  server.tool("ms_official_catalog","List MS 23.1 tasks or supply module and task for setting names, documented defaults, values and guest fields.",
    {module:moduleName.optional(),task:z.string().optional()},
    async ({module,task})=>{
      if(task){
        if(!module||!Object.hasOwn(catalog[module],task))return text({ok:false,error:"Select a listed module and task"});
        return text({ok:true,module,task,...catalog[module][task],componentFields:module==="Sorption"?Object.keys(componentMethods[task]):[]});
      }
      return text({ok:true,modules:Object.fromEntries((module?[module]:Object.keys(catalog)).map(m=>[m,Object.keys(catalog[m])]))});
    });
  async function run(args) {
      let jobDir;
      try {
        jobDir = newJobDir(config, "official");
        const copies=[];
        const plan = buildScript(config.workRoot, args, perlSettings, jobDir, copies);
        const {script,runTask,settings} = plan;
        const scriptFile = writeScript(jobDir, "official", script);
        if (!args.execute) return { ok:true, execute:false, jobDir, scriptFile, script, copies, runTask,settings,outputDocument:scriptFile };
        for(const [src,name] of copies)await fs.promises.copyFile(src,path.join(jobDir,name),fs.constants.COPYFILE_FICLONE|fs.constants.COPYFILE_EXCL);
        const run = await runMatScript(config, scriptFile, [], { project:true, cores:args.cores, timeoutMs:null });
        const logFile = assertInside(jobDir, scriptFile + ".out");
        const log = fs.existsSync(logFile) ? fs.readFileSync(logFile,"utf8") : "";
        if (!run.ok || !/^OFFICIAL_OK=1$/m.test(log))
          throw new Error(run.error || run.stderr || log.slice(-2000) || "Missing OFFICIAL_OK=1");
        const error = convergenceError(args.task,log);
        if(error)return {ok:false,execute:true,jobDir,error,scriptLog:log.slice(-2048)};
        const documents=resultDocuments(jobDir,log,plan);
        return { ok:true, execute:true, jobDir, runTask, settings, outputDocument:nativeOutput(jobDir,plan.structure), ...documents };
      } catch (error) {
        return { ok:false, execute:args.execute, jobDir, error:error.message };
      }
  }
  server.tool("ms_official_run",
    "Preview or run Forcite, Forcite Analysis, Sorption, DMol3 or CASTEP. Set execute=true to run. Supply a work-root XSD or an XTD with paired TRJ. CASTEP presets run Energy with the selected settings. Sorption requires single-molecule XSD components and fugacities in kPa or integer loadings per cell.",
    {
      module:moduleName, task:z.string().min(1), inputDocument:file, settings:settingsSchema,
      components:z.array(component).default([]), cores:positive.int().default(1), execute:z.boolean().default(false),
    },
    async args=>text(await run(args)));
  // The bundled server has its own established ms_dmol3 implementation.
  if (dmol3Alias) server.tool("ms_dmol3","Run a DMol3 geometry optimization in an isolated project.",
    {inputDocument:file.regex(/\.xsd$/i),task:z.literal("GeometryOptimization"),settings:settingsSchema,
      cores:positive.int().default(1),project:z.literal(true).default(true)},
    async args=>{
      const result=await run({...args,module:"DMol3",components:[],execute:true});
      return text(result.ok?{...result,projectDocument:result.outputDocument,outputDocument:result.structureDocument}:result);
    });
}

