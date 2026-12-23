// Offline stdio contract check. Script preview only. No computation or CIF lookup.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = await mkdtemp(join(tmpdir(), "ms-mcp-offline-"));
const work = join(root, "work");
const client = new Client({ name: "offline-contract", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
  cwd: root,
  env: {
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TMPDIR: root, TMP: root, TEMP: root,
    MS_INSTALL_ROOT: join(root, "absent"),
    MS_MCP_WORK_ROOT: work,
    MS_MCP_PROJECT_FOLDER: "sample",
    MS_MCP_DASHBOARD_AUTOSTART: "0",
    MS_MCP_DASHBOARD_AUTO_OPEN: "0",
    MS_MCP_ALLOW_GUI_QUEUE: "0",
    MS_MCP_ALLOW_ARBITRARY_SCRIPT: "0",
    MS_MCP_ALLOW_EXTERNAL_INPUTS: "0",
  },
});
let closed = false;
client.onclose = () => { closed = true; };

async function call(name, args = {}, refusal) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.content[0]?.type, "text", name);
  const text = result.content[0].text;
  if (refusal) {
    assert.equal(result.isError, true, name);
    assert.match(text, refusal, name);
  } else {
    assert.ok(!result.isError, name);
    return text;
  }
}

let count;
try {
  await mkdir(work);
  await writeFile(join(work, "sample.txt"), "abc123");
  await writeFile(join(root, "outside.txt"), "outside");
  await client.connect(transport);
  const { tools } = await client.listTools();
  const schemas = new Map(tools.map(t => [t.name, t.inputSchema]));
  count = tools.length;
  assert.equal(schemas.size, count, "Duplicate tool names");
  function fields(name, ...keys) {
    const props = schemas.get(name)?.properties;
    assert.ok(props, "Missing schema for " + name);
    for (const key of keys) assert.ok(Object.hasOwn(props, key), name + "." + key);
    return props;
  }

  const packing = fields("ms_amorphous_cell", "components", "boxLengths", "targetDensity", "packOptions", "background", "cores");
  assert.equal(packing.background.default, false);
  assert.equal(packing.cores.default, 1);
  fields("ms_amorphous_cell_status", "jobId");
  const trajectory = fields("ms_trajectory_analysis", "analysis", "groupA", "groupB", "selectionA", "selectionB", "minAngle", "cutoff");
  for (const type of ["RDF", "Coordination", "HydrogenBonds", "MSD", "Diffusion"]) {
    assert.ok(trajectory.analysis.enum.includes(type), type);
  }
  for (const group of ["All", "Set", "Water", "WaterO", "Formula", "Range"]) {
    assert.ok(trajectory.groupA.enum.includes(group), group);
  }
  fields("ms_structure_restraints", "pairs", "inputDocument");
  fields("ms_force_check", "analysis", "forcefields", "atomA", "atomB");
  fields("ms_wetting", "analysis", "surfaceZ", "waterDocument");
  fields("ms_adsorption_status", "jobId");
  assert.equal(fields("ms_adsorption_locator", "components", "execute").execute.default, false);
  assert.equal(fields("ms_sorption_isotherm", "startKPa", "endKPa", "execute").execute.default, false);
  assert.equal(fields("ms_official_run", "module", "task", "settings", "execute").execute.default, false);
  fields("ms_dmol3", "inputDocument", "task");
  fields("ms_run_materialscript", "script");

  const status = JSON.parse(await call("ms_status"));
  assert.equal(status.workRoot, work);
  assert.equal(status.projectRoot, join(work, "sample"));
  assert.equal(status.runMatScriptExists, false);
  assert.equal(status.structureSourcePolicy, "manual");
  assert.equal(status.allowArbitraryScript, false);
  assert.equal(status.allowGuiQueue, false);
  assert.equal(status.allowExternalInputs, false);

  const modules = JSON.parse(await call("ms_official_catalog")).modules;
  assert.ok(modules.Forcite.includes("GeometryOptimization"));
  const details = JSON.parse(await call("ms_official_catalog", { module: "Forcite", task: "GeometryOptimization" }));
  assert.equal(details.ok, true);
  assert.ok(Object.hasOwn(details.settings, "MaxIterations"));
  await mkdir(join(work, "input"));
  await writeFile(join(work, "input", "water.xsd"), "<XSD/>");
  const preview = JSON.parse(await call("ms_official_run", {
    module: "Forcite", task: "Energy", inputDocument: "input/water.xsd",
    settings: { Quality: "Medium" }, cores: 1, execute: false,
  }));
  assert.equal(preview.ok, true);
  assert.equal(preview.execute, false);
  assert.deepEqual(await readdir(preview.jobDir), ["official.pl"]);
  assert.equal(preview.settings.Quality, "Medium");
  assert.match(preview.script, /Forcite/);
  const unknown = JSON.parse(await call("ms_official_catalog", { module: "Forcite", task: "UnknownTask" }));
  assert.equal(unknown.ok, false);

  assert.equal(await call("ms_read_text", { file: "sample.txt", maxBytes: 3 }), "abc");
  await call("ms_read_text", { file: "../outside.txt" }, /outside work root/i);
  await call("ms_amorphous_cell_status", { jobId: "../outside" }, /outside work root/i);
  await call("ms_gui_import_current", { file: "missing.xsd" }, /MS_MCP_ALLOW_GUI_QUEUE/);
  assert.deepEqual(await readdir(join(work, ".mcp-queue")), []);
  assert.deepEqual((await readdir(work)).sort(), [".mcp-queue", ".ms-mcp-session.json", "input", "sample", "sample.txt"]);
} finally {
  try {
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 2 });
  }
}
assert.ok(closed, "Server stdio did not close");
console.log("Offline MCP contract passed (" + count + " tools).");
