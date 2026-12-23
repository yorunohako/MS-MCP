# MS-MCP

在 Windows 上通过 MCP 客户端调用本机 Materials Studio。当前版本提供 45 个 MCP 工具，内置参数目录覆盖 65 种计算与分析任务。可以先查参数、预览 MaterialsScript，再运行计算，或对已有轨迹做分组分析。

本项目是社区独立维护的非官方衍生版，无需安装 MolNest，与 BIOVIA 或 Dassault Systèmes 无隶属关系。仓库提供服务源码、可选的 GUI 循环脚本、测试和相关元数据，不含 MS 软件及其许可证、安装器、仪表盘、远程机器部署脚本或用户数据。

## 接入客户端

准备 Windows、Node.js 24 和支持 stdio 的 MCP 客户端。下面假定仓库位于 `C:/Tools/MS-MCP`。在仓库根目录运行以下命令。

```powershell
npm ci --ignore-scripts
npm test
```

首次安装依赖通常需要联网。`npm test` 运行离线接口契约测试，不启动 MS。实际计算还需要本机已安装 Materials Studio、可用的 MaterialsScript 入口和相应模块许可。

在支持 `mcpServers` 的客户端中加入以下配置。将 `MS_INSTALL_ROOT` 改成本机包含 `etc/Scripting/bin/RunMatScript.bat` 的安装根目录，`MS_MCP_WORK_ROOT` 指向独立、可写的工作目录。建议用英文路径。

```json
{
  "mcpServers": {
    "MS-MCP": {
      "command": "node",
      "args": ["C:/Tools/MS-MCP/src/index.js"],
      "env": {
        "MS_INSTALL_ROOT": "C:/Program Files/BIOVIA/Materials Studio",
        "MS_MCP_WORK_ROOT": "C:/MS-Work"
      }
    }
  }
}
```

客户端会启动服务。手动运行 `node src/index.js` 时，进程会等待标准输入中的 MCP 消息。手动启动不会读取客户端配置里的环境变量。

## 先验证，再计算

1. 在客户端调用 `ms_status`，参数为 `{}`。核对 `workRoot`，确认 `installRootExists` 和 `runMatScriptExists` 均为 `true`。这一步只检查路径，无法验证许可证。
2. 调用 `ms_official_catalog`，传入 `{"module":"Forcite","task":"Energy"}`，查看参数名、取值和文档默认值。目录按 MS 23.1 整理，其他版本请核对本机 MaterialsScript 帮助。实际设置以本次报告为准。
3. 把自备的非周期单水分子结构副本放到 `C:/MS-Work/input/water.xsd`。调用 `ms_official_run`，传入以下参数。

```json
{
  "module": "Forcite",
  "task": "Energy",
  "inputDocument": "input/water.xsd",
  "settings": { "Quality": "Medium" },
  "cores": 1,
  "execute": false
}
```

预览会在 `jobDir` 写入脚本，不启动 MS。检查 `script` 和 `settings` 后，如需真实单点能计算，再将 `execute` 改为 `true` 重新调用。完成后检查 `ok` 和 `outputDocument`。后续计算需要结构或轨迹时，优先使用返回的 `structureDocument` 或 `trajectoryDocument`，仅部分任务提供这些字段。

## 计算与分析工具

| 用途 | 工具与用法 |
| --- | --- |
| 查询与执行 | `ms_official_catalog`、`ms_official_run` 覆盖 Forcite、Analysis、Sorption、DMol3 和 CASTEP。`ms_dmol3` 可直接执行几何优化。 |
| 周期装填 | `ms_amorphous_cell` 接受组分与数量，任选目标密度 `targetDensity`（g/cm³）或三边长度 `boxLengths`（Å）。`ms_amorphous_cell_status` 可查后台进度。 |
| 轨迹分析 | `ms_trajectory_analysis` 读取同目录、同名的 XTD 与 TRJ，支持 RDF、配位数、氢键、MSD 和扩散。可按已有集合、元素、编号或分子式分组。 |
| 结构与受力 | `ms_structure_restraints` 对结构副本施加谐和距离约束。`ms_force_check` 检查受力或扫描两原子距离。 |
| 吸附 | `ms_adsorption_locator` 搜索吸附位点，`ms_sorption_isotherm` 计算单组分等温线，横轴为逸度（kPa）。两者默认预览，执行后用 `ms_adsorption_status` 查进度。 |
| 润湿 | `ms_wetting` 构建液滴或从单张平衡构型估算表观接触角，不执行动力学。 |

**后台装填示例会立即启动 MS。** 确认已有上述文件、可用资源和 Amorphous Cell 许可后，再将以下参数传给 `ms_amorphous_cell`。

```json
{
  "components": [{ "inputDocument": "input/water.xsd", "count": 32 }],
  "targetDensity": 1.0,
  "cores": 1,
  "background": true
}
```

保存返回的 `jobId`，用 `ms_amorphous_cell_status` 查询，参数为 `{"jobId":"替换为原值"}`。重连时沿用同一工作目录。完成后核对 `atomCount`、`lengths` 和 `outputDocument`。若输入为三原子水，预期共 96 个原子。`packed.xsd` 是装填初态，尚未平衡。

## 默认权限与任务边界

- 默认限制输入在工作目录内，关闭任意脚本和 GUI 入队。仅将 `MS_MCP_ALLOW_EXTERNAL_INPUTS`、`MS_MCP_ALLOW_ARBITRARY_SCRIPT` 或 `MS_MCP_ALLOW_GUI_QUEUE` 设为 `1` 时才会放开对应权限。只把服务交给可信客户端，工作目录内不要放无关文件。
- `MS_MCP_STRUCTURE_SOURCE_POLICY` 默认为 `manual`，不自动联网查找结构。显式配置 `auto` 或 `require_cif_first` 才允许在线 CIF 查询或下载。
- 可选 GUI 操作需要在 MS 客户端运行 `materialscript/mcp_loop_gui.pl`，并让 MS 进程的 `MS_MCP_QUEUE_DIR` 对应 `ms_status` 返回的 `queueDir`。常规本地作业无需 GUI 循环。部分 GUI 操作会替换同名文档或报告，请先保存并在独立项目副本中操作。
- 只有明确提供预览的工具才适用 `execute`。同步调用超时或客户端断开时，先检查作业目录及 MS 运行状态。后台任务返回 `unknown` 时也请先核对，避免重复提交。

## 来源与许可

本项目基于 [DrYe1109/MS-MCP v0.2.0](https://github.com/DrYe1109/MS-MCP)，初始代码来自 [shenghhe-svg/shengh_he](https://github.com/shenghhe-svg/shengh_he)。保留 [MIT 许可](LICENSE)。Materials Studio 及其模块须按各自的许可使用。
