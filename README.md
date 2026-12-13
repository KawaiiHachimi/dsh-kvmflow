# KVMFlow

KVMFlow 是 DeepSeek Harness（DSH）原生插件。通过 IP-KVM 控制真实计算机，支持人工示范和 AI 智能录制。DSH 里的 AI 可以将录制整理成**带条件分支的图工作流**，在画布上编辑或组合后，由图解释器逐节点执行并做画面验证。目前适配 **Radxa Linkr**。

开发前请读 [AGENTS.md](AGENTS.md)。关于固定路线、关键步骤和模型调用成本，见[智能录制与跨设备复现](docs/design/recording-replay.md)。

## 核心能力

- **原生双入口面板**：左侧栏 **KVMFlow** 打开全宽主面板；右侧栏 **+** 新建标签页选择 **KVMFlow** 可停靠在对话旁，边对话边操作目标机。自动适配 macOS / Windows 标题栏安全区。
- **多设备管理与状态指示**：全宽设备列表 + 弹窗添加/编辑，支持配置多台 IP-KVM 并随时切换；顶部状态点依据实时探测、截图与 WebRTC 状态显示连通（绿）或断开/不可达（红）。
- **实时画面与 HID 控制**：
  - 支持 **WebRTC 实时 H.264 视频**（需配置 Linkr Web 账号，Host 代理 WHEP 信令、浏览器点对点收流）与 **JPEG 截图轮询**（0.5 / 1 / 1.5 / 2 fps 可调，切到视频后自动停轮询）；
  - 自动检测非 16:9 画面的黑边并换算目标坐标，面板点击、Agent 工具与工作流回放共用同一映射；
  - 滚轮事件原生接管（不带动页面滚动）、拖拽同步、失焦/移出自动释放按键、聚焦后状态条提示「键盘已接管 · 按 Tab 退出」；
  - 宽屏/标准布局一键切换；ASCII 文本通道自动保存历史命令到 `~/.dsh/kvmflow/text-history.txt`（类似 `.bash_history`），支持输入框 `↑` / `↓` 翻历史与可展开的历史小面板（点击填入、直接发送、单条删除、清空全部）。
- **人工录制**：自动记录所有键鼠/文本 HID 事件与操作前后截图，可随时命名并划分人工步骤，一键打开新会话让 AI 生成图工作流。
- **AI 智能录制**支持填写目标和预期结果，由 DSH 会话操作目标机。遇阻可补充提示、人工接管再交还。接管前可选择人工示范、临时处理或隐私输入。生成后先检查步骤、分支和验证条件，再用于其他设备。
- **图工作流（schema v2）与画布编辑器**：
  - 基于 React Flow 的画布：节点面板拖放或点击续接、端口连线、自动排版、撤销/重做、自动保存、问题标注、YAML 双向同步，以及在目标机上**单独试运行某个节点**；
  - 节点覆盖条件分支（`if` / `switch`）、一次视觉调用 N 路分叉（`vision_classify`）、等待条件（`wait_until`）、循环与回边（`loop` / `maxVisits`）、画面读值与定位（`vision_extract` / `locate`）、子流程（`subflow`）、人工确认选择（`human`）、变量与 `{{模板}}`、运行输入（含不落盘的密码）；
  - **多工作流组合**：支持在「组合」弹窗或用 Agent 工具把多个工作流按任意顺序合并成一个大工作流，提供 **引用编排（`subflow`）** 与 **展平合并（`inline`）** 两种模式；
  - **按工作流自定义执行视觉模型**：可在「工作流设置」中选择 DSH 里已配置的任意视觉模型（默认跟随 DSH 当前默认模型），仅用于本工作流的执行与单节点试运行，不改动 DSH 聊天默认模型；
  - 兼容旧版：v1 的 `steps:` 工作流首次加载时自动升级为线性 v2 图，原文件备份至 `workflows/.backup/<id>.v1.yaml`。详细设计见 [docs/design/flow-graph.md](docs/design/flow-graph.md)。
- **执行监督与历史清理**：
  - 实时流程图高亮当前节点与走过的边；点击执行轨迹可平滑定位到对应节点并查看判断理由、输出与前后截图；
  - 节点失败按 `retry` 重试 → 走 `error` 出口 → 无出口则暂停等待人工（重试 / 跳过 / 改走指定出口 / 中止）；
  - 四层安全上限（单节点访问、总访问次数、视觉调用次数、不含人工等待的执行时长），中止时自动释放目标机所有按住的键和鼠标键；
  - 执行表单支持选择起始节点、校验必填输入；从历史记录重跑时回填该次执行的非密码参数。执行页可筛选轨迹、查看目标设备实时预览，在图节点暂停时选择跳转目标。
  - 「设置」页可配置默认视觉模型、思考强度和暂停等待时间。AI 自动决策默认关闭，AI 自动修复默认开启；修复通过校验后会保存工作流，并在运行记录中留下修改摘要。
  - 支持 BIOS 前奏：开机前定时注入热键（默认 `F2`），检测到视频信号后自动开始；
  - 历史执行支持单条清理与一键清空（同步删除磁盘记录与截图目录）。

## 安装与开发

```text
git clone https://github.com/KawaiiHachimi/dsh-kvmflow.git
plugin_manager install_bundle target=/absolute/path/to/dsh-kvmflow
```

仓库已包含构建好的 `dist/`，克隆后可直接安装，或在 DSH 的 **插件** 页面点击 **添加插件** 选择该目录。

本地修改源码后：

```bash
npm install
npm run check   # Host + Client TypeScript 类型检查
npm run build   # tsc 编译 Host，esbuild 打包 Client（React 取自 DSH 页面）
npm test        # 运行引擎与 jsdom UI 测试
```

重新启用/安装插件即可让 Host 加载新代码，客户端刷新页面生效。

## 首次连接 Radxa Linkr

1. 在 Linkr Web 控制台的「系统设置 → 访问令牌」生成 API 访问令牌（`radxa_linkr_...`）。
2. 打开 KVMFlow 的 **设备** 页，点击 **+ 添加设备**，填写地址（例如 `http://192.168.1.100`）与访问令牌；如需 WebRTC 实时视频，一并填写 Linkr 的 Web 用户名与密码。
3. 保存后点击 **测试**：目标机未开机时提示「设备与令牌有效，但当前没有画面信号」属于正常状态；设备不可达时顶部状态点显示红色，连通后显示绿色。
4. 切到 **实时画面** 页查看画面；点击画面聚焦即可转发键盘输入，按 `Tab` 退出聚焦。

## 技术细节

### 预览模式与限流

- **公开 API（截图轮询）**：`GET /api/public/snapshot` 固定返回 JPEG（1080p 约 200 KB，单次往返约 50–125 ms）；`POST /api/public/control` 发送 USB HID 事件。设备限流 **5 次/秒** 且与键鼠共享配额，Host 串行调度并留出输入间隔，429 时自动指数退避（1s → 2s → 4s → 8s），页面不可见或滚出视野时停抓。
- **实时视频（WebRTC）**：配置 Web 账号后，Host 用 `SHA256("RADXA_FIXED_SALT_v1" + password)` 登录获取 Bearer 令牌并代理 `/api/rtc/whep` 信令（绕过设备无 CORS 头限制），浏览器点对点接收 H.264/90000 视频流。连通后自动停止 JPEG 轮询，5 次/秒配额全部留给键鼠；跨网段或 UDP 不通时自动以截图兜底并显示原因与「重试」。

### 画面映射与坐标语义

目标机分辨率与采集模式不一致（如 16:10 在 1920×1080 中左右各有 96px 黑边）时，浏览器端自动裁出有效目标区并按设备持久化，画虚线框提示并在状态条显示换算后的目标坐标。

| 入口 | 坐标空间 | 是否自动换算 |
| --- | --- | --- |
| 面板点击 / `kvmflow_mouse` / 工作流 `click`、`move`、`scroll` | 与截图一致的画面坐标 | 是 |
| `kvmflow_control` 的 `mouse_abs`、录制事件、工作流 `sequence` | 目标机原始绝对坐标 | 否（已是目标空间） |

### 数据目录

默认位于 `$DSH_HOME/kvmflow`（通常为 `~/.dsh/kvmflow`，可用插件配置 `dataDir` 修改）：

```text
~/.dsh/kvmflow/
├── devices.json        # 设备列表、访问令牌与 Web 密码（权限 0600）
├── text-history.txt    # ASCII 文本通道命令历史（每行一条，权限 0600，最多 100 条）
├── recordings/         # 录制事件流与操作前后截图
├── workflows/          # v2 工作流 YAML、.layout.json 画布坐标、.assets/ 参考图、.backup/ v1 备份
└── runs/               # 执行记录 JSON 与各节点截图（可在执行页清理）
```

## AI 智能录制

在「实时画面」选择设备和「AI 智能录制」，填写任务和可从屏幕判断的预期结果。在「操作路线」里可以指定唯一入口，例如“仅通过 Windows 设置的已安装应用卸载，无法继续就询问”。首次探索依靠 AI 执行这个约束，仍要审阅生成图。录制期间，该设备不能同时运行工作流或试跑单个节点。可发送补充提示，也可选择接管方式后点击「人工接管」。

| 方式 | 录制与历史 | 适用情况 |
| --- | --- | --- |
| 人工示范 | 保存键鼠、文本和步骤截图，文本通道仍写入历史 | 展示值得复用的操作 |
| 临时处理 | 暂停输入、截图和文本历史记录，保留交还说明 | 关闭偶发弹窗等一次性处理 |
| 隐私输入 | 同样暂停记录，遮盖文本框并关闭交还说明 | 处理密码等敏感信息，后续工作流使用人工节点或 secret |

**隐私输入仍会把操作发往目标机，实时预览仍可见。** 等面板确认接管后再输入，交还 AI 前先隐藏敏感内容。此功能不会清理目标机自身的历史，也不会抹除接管前已经保存的画面。请勿把密码写入任务、提示或说明。

接管会废弃尚未发出的旧指令，已发往硬件的批次不能撤销。交还后 AI 需重新取得画面。工具调用沿用启动提示中的 `recordingId`，Host 将其绑定到选定设备，并在 DSH 提供调用方标识时校验身份。报告完成前用 `kvmflow_verify` 设置 `final: true`，Host 按原始预期或任务目标验证。最近 60 秒内成功且未被新输入或控制变更作废的证据才可用于完成。生成工作流后，Host 核对图的有效性和来源录制。

## 从录制到固定版本

1. 在「实时画面」完成人工示范或智能录制。新智能录制完成后会停在「审阅关键步骤」，等待你确认。
2. 打开「录制」，检查候选步骤的来源、事件范围和截图，取消勾选试错与临时操作，点击「按选择生成草稿」。Host 保留原始事件和序号。生成工具收到勾选范围内的操作，不能通过跨越缺口的事件区间补回已排除的操作。
3. 在「工作流」检查草稿，特别注意目标定位、输入参数、不可重复操作和异常分支。在「执行」表单勾选「严格试跑」，填写可从画面验证的最终条件。例如“已安装应用列表已加载，搜索条件为 {{inputs.appName}}，没有完全匹配项”。只允许引用已提供的非敏感输入。
4. **严格试跑会控制所选的真实设备。** 它从默认入口执行，保留已编排的分支与循环，禁用节点重试、自动跳步、自动改图及手动改道。意外失败没有已编排的错误分支时会暂停，可中止后修改草稿。人工节点仍能由操作者选择。成功出口会额外消耗一次视觉调用，对新截图进行独立验证。
5. 到「执行」查看结果截图、理由和轨迹。确认允许的分支后点击「固定此版本」。原稿、子流程或引用图片若在试跑后发生变化，需要重新试跑。一次试跑只覆盖实际走过的路径。
6. 工作流列表里的固定版本为只读，换机运行时自动使用严格模式。需要修复或组合时点击「复制为草稿」，独立编辑并重新验证，原版本保持不变。

普通模式继续使用原有策略。固定版本以 `workflows/fixed-<sha256>.json` 保存图、静态子流程、引用图片和最终条件，布局单独保存。只支持静态子流程和图片引用，不支持递归子流程。固定的是执行图和验收条件，设备的实际画面、输入和视觉模型判断仍会变化。

## 智能等待与用量统计

工作流属性面板的「安全上限 → 智能等待」对应 `limits.smartWait: true`。从录制新生成的草稿默认开启，旧工作流和已固定版本保持原有配置。开启后，单一视觉条件的 `wait_until` 和动作前后视觉验证先在 Host 本地采样。连续两帧画面稳定或达到本轮上限后，才将候选帧送去判断。中间帧不写入执行图库。复合条件和独立的定位、读值、分类节点仍按原有规则执行。严格模式的最终核验始终独立抓图。

**压缩噪声处理**先比较 JPEG 的 SHA-256。字节不同才在独立工作线程解码，比较 4×4 像素块的 RGB 均值，同时检查局部强变化、16×16 邻域内的集中变化和全图差异。同一轮视觉等待刚判断为未满足时，近似画面可暂缓再次请求模型。以实际判断过的帧为基准，4 秒后或接近超时时不再按近似结果暂缓。近似画面不能复用成功结论，`change`、`screen_change`、`image_match` 和最终核验保留各自原有规则。

智能录制中的 `kvmflow_snapshot` 支持以下 `waitFor` 选项。首张默认立即返回，已有会话截图时默认等稳定。采样间隔为 300 毫秒，默认窗口为 3600 毫秒，可通过 `timeoutMs` 指定 300 至 15000 毫秒。

| 选项 | 何时返回 |
| --- | --- |
| `now` | 立即获取一帧 |
| `stable` | 两次采样一致或差异在噪声范围内 |
| `change` | 与会话上一次附图不同，没有附图时以首次采样为基准 |
| `change_then_stable` | 与基准不同，且连续两次采样稳定 |

达到采样上限会返回最后可用帧和 `timedOut`，未取得有效帧时会报错。画面变化和稳定都不能证明任务成功。相同图片默认不重复附加。与上次附图仅有微小差异时，4 秒内可省略重复附图。发送键鼠输入后第一张字节不同的图仍会附上。`forceImage: true` 可强制重发，`exact: true` 关闭本次像素容差。只需要状态时使用 `includeImage: false`。接管和交还会清除上次附图记录，AI 继续操作前仍需获得新图。已审阅的录制默认只返回事件和步骤信息，必要时用 `kvmflow_record_get` 的 `includeImages: true` 和 `stepIds` 读取指定证据。

在智能录制面板、录制详情和执行页展开「截图」统计可查看任务的截图、会话附图、重复图省略、缓存命中、近似匹配、暂缓复核、视觉请求和耗时。截图不含面板预览，等待耗时包含 Host 主动延时。视觉请求按模型流调用计数，包含截断重试和暂停监督，与解释器的逻辑判断次数可能不同。Token 只统计视觉服务明确上报的用量，不包含 DSH 对话和事后生成草稿的费用。缺少用量会显示「未上报」或「部分」。

## Agent 工具

| 工具 | 作用 |
| --- | --- |
| `kvmflow_device_list` / `kvmflow_device_add` | 查看 / 添加设备（永不返回令牌） |
| `kvmflow_snapshot` | 立即截图或本地等待变化、稳定，支持只返回状态和相同图片去重 |
| `kvmflow_keyboard` / `kvmflow_mouse` / `kvmflow_text` / `kvmflow_control` | 发送 USB HID 键鼠与文本事件 |
| `kvmflow_verify` | 用视觉模型判断当前画面是否满足条件 |
| `kvmflow_record_start` / `_mark_step` / `_stop` / `_status` / `_get` | 录制控制、步骤标记与证据读取 |
| `kvmflow_smart_checkin` / `kvmflow_smart_status` | 智能录制进度、阻塞与指导、完成上报及状态查询 |
| `kvmflow_flow_catalog` | 获取全部节点类型、端口与配置字段说明 |
| `kvmflow_workflow_list` / `_get` / `_save` / `_generate` | 工作流列表、读取、整篇保存、从录制生成线性主干 |
| `kvmflow_flow_patch` / `kvmflow_flow_validate` | 批量增删改节点与连线（校验通过才保存）；不保存的校验 |
| `kvmflow_flow_compose` | 按顺序组合多个工作流（支持 `subflow` 与 `inline` 模式） |
| `kvmflow_node_test` | 在目标机上单独试运行一个节点，返回出口、理由、输出与截图 |
| `kvmflow_run_start` / `_status` / `_control` | 启动执行（支持 `inputs`）、读取轨迹、控制执行（`route` / `choose` / `retry` / `skip` / `abort` 等） |

## 工作流示例（schema v2）

以「识别当前画面 → 分支处理」为中心的 Windows OOBE 片段：

```yaml
version: 2
name: Windows OOBE 初始化
visionModel:
  provider: openai
  model: gpt-4o
inputs:
  username: { type: string }
  password: { type: secret }
start: detect
nodes:
  detect:
    type: vision_classify
    config:
      prompt: 当前是 OOBE 的哪一页？
      labels:
        region: 地区选择页 Is this the right country or region
        network: 网络连接页 Let's connect you to a network
        updating: 正在检查更新或进度圈
        desktop: 已进入 Windows 桌面
    maxVisits: 30
    next: { region: pickRegion, network: findSkip, updating: waitUpdate, desktop: done, unknown: ask }
  pickRegion:
    type: click
    config: { x: 0.78, y: 0.88 }
    verify: { mode: change }
    next: { next: detect }
  findSkip:
    type: locate
    config: { target: "I don't have internet 链接" }
    next: { found: clickSkip, not_found: ask }
  clickSkip:
    type: click
    config: { x: "{{nodes.findSkip.output.x}}", y: "{{nodes.findSkip.output.y}}" }
    next: { next: detect }
  waitUpdate:
    type: wait_until
    config: { condition: { vision: 进度圈已经消失 }, timeoutSec: 900, pollMs: 5000 }
    next: { ok: detect, timeout: ask }
  ask:
    type: human
    config: { message: 画面无法识别，请手动处理后选择, options: [retry, giveUp] }
    next: { retry: detect, giveUp: fail }
  done: { type: end, config: { result: success } }
  fail: { type: end, config: { result: failure, reason: 操作者放弃 } }
```

- **节点类型**：流程 `if` `switch` `wait_until` `loop` `subflow` `human` `set` `end`；动作 `key` `shortcut` `text` `click` `move` `scroll` `delay` `sequence`；感知 `vision_check` `vision_classify` `vision_extract` `locate` `image_match` `screen_change`。
- **条件与表达式**：支持 `{vision: …}`、`{expr: "vars.n < 3"}`、`{change: true}`、`{image: assets/x.jpg}` 及 `all` / `any` / `not` 组合；表达式只能读取 `vars`、`inputs`、`nodes.<id>.output`、`last`、`run`，不含 `eval`。
- **布局分离**：画布坐标存在 `<id>.layout.json`，拖动节点不会改动工作流 YAML。

## 当前边界

- 驱动目前实现 Radxa Linkr；其他 IP-KVM（如 GL.iNet GL-RM4PE / PiKVM）保留 `driver` 扩展点。
- 同一时刻只允许一个执行；图内不做并行分支（单台 KVM 同时只能发送一串 HID 事件）。
- `image_match` 按 JPEG 字节哈希/字节差比较，适合静态画面；动态界面请用 `vision_check` / `vision_classify` 或 `screen_change`。
- 视觉节点使用工作流指定的 `visionModel` 或 DSH 默认模型。解释器可缓存同一帧、同一条件的视觉判断和分类。定位、提取和智能录制中的独立验证不共享该缓存。
- Linkr `text` 通道仅支持可打印 ASCII、Tab 与 Enter；中文请用目标机输入法或键盘事件。
- 访问令牌与 Web 密码保存在 `devices.json`（权限 `0600`，已被 `.gitignore` 忽略），尚未接入 DSH 凭据存储；请勿提交到版本库。仓库内的 `192.168.1.100` 与 `radxa_linkr_...` 均为占位符。

## 许可证

MIT，见 [LICENSE](LICENSE)。

构建时将 @jsquash/jpeg 1.6.0 的解码器和 MozJPEG WASM 一起放入 `dist/host`，运行时无需安装原生依赖或在线下载。随附 [Apache 2.0 许可证](dist/host/jpeg.LICENSE) 和 [编解码器许可证](dist/host/jpeg.codec.LICENSE.md)。

This software is based in part on the work of the Independent JPEG Group.

## 致谢

KVMFlow 完全建立在 DeepSeek Harness 的插件体系之上（Host 服务 / Client Slots / 原生 Tool Registry）。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
