import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { assertInside, loadConfig } from "./config.js";
import { runMatScript } from "./materialsScript.js";

const worker = fileURLToPath(import.meta.url);
function publish(dir, result) {
  const tmp = path.join(dir, "packing.tmp");
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2));
  fs.renameSync(tmp, path.join(dir, "packing.json"));
}

export async function submitPacking(config, dir, args) {
  const jobId = path.relative(config.workRoot, dir).split(path.sep).join("/");
  const request = { jobId, jobDir: dir, submittedAt: new Date().toISOString(), ...args };
  fs.writeFileSync(path.join(dir, "request.json"), JSON.stringify(request, null, 2));
  const child = spawn(process.execPath, [worker, jobId], {
    detached: true, windowsHide: true, stdio: "ignore",
    env: { ...process.env, MS_MCP_WORK_ROOT: config.workRoot, MS_INSTALL_ROOT: config.installRoot },
  });
  await once(child, "spawn");
  child.unref();
  fs.writeFileSync(path.join(dir, "packing-worker.json"), JSON.stringify({ pid: child.pid }));
  return { ok: true, jobId, jobDir: dir, cores: args.cores ?? 1, status: "submitted" };
}

export function packingStatus(config, id) {
  const dir = assertInside(config.workRoot, path.resolve(config.workRoot, id));
  if (!/_amorphous_cell_[0-9a-f]{6}$/.test(dir)) throw new Error("Invalid packing job ID");
  const file = name => assertInside(dir, path.join(dir, name));
  const request = JSON.parse(fs.readFileSync(file("request.json"), "utf8"));
  if (request.jobId !== id) throw new Error("Job ID mismatch");
  const result = file("packing.json");
  if (fs.existsSync(result)) return JSON.parse(fs.readFileSync(result, "utf8"));
  const { pid } = JSON.parse(fs.readFileSync(file("packing-worker.json"), "utf8"));
  let status = "running";
  try { process.kill(pid, 0); } catch { status = "unknown"; }
  const progress = file("pack_Files/Documents/Status.txt");
  const stage = fs.existsSync(progress) ? fs.readFileSync(progress, "utf8").trim().slice(-1000) : null;
  return { ...request, status, stage, pid };
}

export async function runPacking(config, dir, args) {
  const script = path.join(dir, "pack.pl");
  const run = await runMatScript(config, script, [], { cores: args.cores ?? 1, project: true, timeoutMs: args.background ? null : undefined });
  const log = fs.existsSync(script+".out") ? fs.readFileSync(script+".out", "utf8") : "";
  const atomCount = Number(log.match(/^PACKED_ATOMS=(\d+)$/m)?.[1]);
  const outputDocument = path.join(dir, "pack_Files", "Documents", "packed.xsd");
  if (!run.ok || !atomCount || !fs.existsSync(outputDocument)) {
    return { ...args, ...run, ok: false, jobDir: dir, error: run.error || log.trim().slice(-2000) || run.stderr?.trim().slice(-2000) || run.stdout?.trim().slice(-2000) || (fs.existsSync(path.join(dir,"pack_Files","MatStudioLog.htm")) ? "请检查 pack_Files/MatStudioLog.htm" : "MS 未返回完整装填结果，未找到脚本诊断信息。退出码 "+run.code) };
  }
  let tail = "";
  const lengths = [];
  for await (const chunk of fs.createReadStream(outputDocument, { encoding:"utf8" })) {
    const part = tail + chunk;
    const vectors = part.match(/AVector="([^"]+)"\s+BVector="([^"]+)"\s+CVector="([^"]+)"/);
    if (vectors) {
      for (const v of vectors.slice(1)) lengths.push(Math.hypot(...v.split(",").map(Number)));
      break;
    }
    tail = part.slice(-1024);
  }
  if (lengths.length !== 3) return { ...args, ok:false, jobDir:dir, error:"No cell vectors in packed.xsd" };
  if (args.boxLengths && lengths.some((v,i) => !Number.isFinite(v) || Math.abs(v-args.boxLengths[i]) > 0.001)) {
    return { ...args, ok:false, jobDir:dir, error:"Box mismatch (angstrom): " + lengths };
  }
  return { ...args, ok:true, jobDir:dir, outputDocument, atomCount, lengths };
}

if (process.argv[1] && path.resolve(process.argv[1]) === worker) {
  const config = loadConfig();
  const dir = assertInside(config.workRoot, path.resolve(config.workRoot, process.argv[2]));
  const args = JSON.parse(fs.readFileSync(path.join(dir, "request.json"), "utf8"));
  let result;
  try { result = await runPacking(config, dir, args); }
  catch (e) { result = { ...args, ok:false, error:e.message }; }
  publish(dir, { ...result, status: result.ok ? "completed" : "failed", finishedAt: new Date().toISOString() });
}
