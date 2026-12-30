# HTML introduction 模板生成设计

## 状态

第一版已接入桌面端会话导出对话框。现有 Introduction 目录可以上传和预览，生成新资源目录仍是后续目标。当前实现与目标设计的差异如下。

- 仅 HTML 模式提供生成入口。桌面端从固定的 HTTPS 静态资源入口加载模板市场 `templates/catalog.json`，加载失败时显示目录错误状态。显式传入空 `root` 时使用内置研究概览，测试和隔离开发可以通过 `createTemplateCatalog(root)` 覆盖为本地绝对目录，生产运行不读取环境变量。清单格式以当前实现为准，V1 每个 ID 仅列出一个版本。
- 主进程按导出操作定位会话并解析当前模型，通过受限推理运行独立请求。模型接收会话标题、描述、已有 HTML、调整要求以及最多 200 个资源的名称和目标链接。生成时不发送会话全文和附件正文。主进程不运行模板包中的脚本。
- 仅支持 `introduction-html`，以 ZIP 中的 `SKILL.md` 作为设计参考。采用完整 HTML 响应，分阶段显示进度，通过现有管理预览框架握手并准备资源后才加入候选列表。重试和追问使用独立推理调用。仅采用时替换现有单文件草稿，保留包内资源。
- 增量输出、写入新资源目录及其原子替换留待后续。桌面端内部命令为 `packageAttachments.template`，使用 `list`、`cover`、`preview`、`generate` 和 `cancel`，生命周期绑定到当前编辑窗口和导出操作，不开放 CLI/MCP。

## 意图

在 session package 的 `introduction.html` 编辑器中加入模板应用流程。用户选择模板后，由 Main 托管一个临时 ACP 生成任务，使用当前主会话的 Agent 配置和可访问资源生成 HTML。生成过程实时反馈到编辑器，预览只提交能够成功加载的候选结果。生成完成后，HTML 和静态资源作为一个原子结果进入 introduction 目录。

生成任务属于当前编辑操作，不创建正式 Session，不进入 Session 列表，也不写入主会话 transcript。

## 已确定的约束

- 模板元数据只有一个 S3 `catalog.json` 入口。
- 每个版本保存完整 ZIP 和可选缩略图。
- 不为每个模板强制增加 `template.json`。
- 当前 `course-3d-lab.zip` 作为本地开发覆盖源，生产环境使用 S3 对象。
- 现有 HTML managed preview 和 `PackageIntroductionFrame` 继续作为预览实现。
- introduction 目录化 PR 是前置依赖。模板结果通过其目录级原子替换接口接入，避免重复实现文件树编辑器。
- 资源链接检查复用共享 source editor 方案中的 `parseReferences`、`matchReferences` 和 `usePackageNoteCheck`。模板生成不新增第二套链接检查器。
- 生成输出采用 `introduction.html` 加相对静态资源的原子提交。

## 方案选择

### Main 托管的临时 ACP 任务

模板生成在 Main 中创建独立的 provider session 和临时工作目录。任务复用当前会话的 `agentTarget`、权限和资源解析，但不会注册为持久化 Session。Main 向 renderer 发布任务状态、候选内容、检查结果和最终结果。

### 不采用的方案

复用主会话会污染主会话上下文，且无法保持会话列表和取消语义隔离。Renderer 直接启动 ACP 会绕过 Main 的权限、资源和生命周期边界。

## S3 模板布局

第一版使用以下对象布局，清单顶层为 `{"schemaVersion":1,"templates":[...]}`。

```text
s3://<bucket>/templates/catalog.json
s3://<bucket>/templates/course-3d-lab/1.0.0/template.zip
s3://<bucket>/templates/course-3d-lab/1.0.0/cover.png
```

`catalog.json` 是唯一元数据入口，每一项至少包含以下字段。

```json
{
  "type": "introduction-html",
  "id": "course-3d-lab",
  "version": "1.0.0",
  "title": "Course 3D Lab",
  "description": "Introduce a course with a learning roadmap, practice stations and a resource library.",
  "archive": {
    "key": "templates/course-3d-lab/1.0.0/template.zip",
    "sha256": "4881cc43b332dbd1ad274ea52f6aee6e1ef9ba138a8a25e2ea767503e422bba3",
    "bytes": 3242274,
    "contentSha256": "54475dd29269645f8a5248fad23264c495fc547fd55d5f073302640b20589173",
    "fileCount": 109,
    "uncompressedBytes": 4833821
  },
  "archiveRoot": "course-3d-lab",
  "output": {
    "entry": "introduction.html",
    "assetMode": "package-relative"
  }
}
```

第一版按需读取与 ZIP 同级的 `cover.png`。主进程根据已列出的模板 ID 和版本定位文件，限制为 16 MiB 和 1600 万像素，转为最大 640 × 360 的 WebP 缩略图。列表和生成进度使用封面。

点击“预览”时主进程按已列出的 ID 和版本读取并验证 ZIP。优先读取包根目录下独立的 `preview.html`，其次读取 `introduction.html`。Course 3D Lab 的分文件版本使用包内 `assets/course/page.in`、样式、平板边框、版权声明和 `assets/player.js`，填入基于模板标题和描述的示例课程。预览页面上限为 8 MiB。页面交给 `PackageIntroductionFrame` 的沙箱渲染，不提供会话文件、链接处理或模型调用。无法读取时在弹窗中显示错误和重试入口。

Main 必须验证 catalog schema、对象 key 必须位于 `templates/` 前缀内、下载字节数和 SHA-256 必须匹配。ZIP 解压需要拒绝绝对路径、路径穿越、符号链接和超出压缩后大小上限的归档。

Catalog 和模板归档按版本和 checksum 缓存。缩略图校验失败时，模板仍可保留在列表中但显示通用占位图，应用操作必须重新校验归档并在归档不可用时阻止生成。版本选择使用 catalog 中标记的默认版本，不能按目录枚举推断最新版本。

## 解压后的临时工作区

当前 ZIP 有一个 `course-3d-lab/` 顶层包装目录。Main 解压后要求该包装目录与 catalog 的 `archiveRoot` 一致，并把它作为模板根目录，不重复增加同名层级。

```text
$tmp/open-science-template-generation/<generationId>/
  template/
    SKILL.md
    agents/
    assets/
    references/
    scripts/
    package.json
    package-lock.json
  context/
    session.json
    artifacts/
    uploads/
    resources.json
  output/
    introduction.html
    assets/
```

`template`、`context` 和 `resources` 只读，`output` 可写。生成结束、取消、失败和窗口关闭时都必须清理。清理失败只记录到任务诊断，不删除已经提交到 draft 的内容。

每个任务有最长运行时长，完成后的临时 ACP session 有 idle TTL。应用退出时由 Main 统一 cancel、drain 和清理所有模板任务，不能依赖 renderer 的卸载回调。

## UI 流程

### 模板入口

说明文件工具栏使用组合式上传按钮。主按钮支持当前格式的本地文件和介绍页 ZIP。ZIP 根目录或唯一的外层文件夹中须有一个非空 UTF-8 入口 introduction.html 或 introduction.md，资源置于子目录。压缩包与展开后的文件总量分别限制为 128 MiB，HTML 仍限 8 MiB。仅支持未加密的标准单卷 ZIP（存储或 Deflate）。归档校验和资源暂存成功后才替换介绍页及其资源，失败保留原草稿。右侧菜单保留上传介绍文件夹的入口，可编辑的 HTML 模式下增加“AI 生成”。

### 模板列表

选择“AI 生成”后切回源码视图，模板列表和生成对话仅替换源码组件。模板区沿用源码编辑器的背景和圆角。模板按两列排列，每张卡片展示封面、标题、版本和说明。鼠标悬浮或键盘聚焦时突出边框、放大封面。卡片底部并排显示“预览”和“采用”。“预览”打开可交互的 HTML 页面，关闭后返回列表。卡片或弹窗中的“采用”才会启动生成。切到预览时显示已选的有效候选，尚无候选时显示原始 HTML。切回源码后保留列表、输入和生成状态。

### 生成页面

采用模板后，标题栏显示“生成会话包介绍网页”，副标题显示模板名称。鼠标悬浮或键盘聚焦问号时解释生成使用当前会话中主智能体的模型和推理设置。每轮生成或自动修复从请求开始独立计时。收到当前智能体的非空正文或思考片段时，重新开始 10 分钟倒计时。心跳、空白、用量和系统通知不计入输出。连续 10 分钟没有有效输出才超时，整轮没有固定的总时长上限。模板目录、封面和预览仍各限 15 秒。

生成面板沿用列表背景、圆角和内边距，内容区不加边框。正在生成的版本显示模板封面和从左向右的扫光，缺图时使用模板图标。底部显示当前阶段和 8 px 高的不定进度条。请求期间标注预计等待 1–5 分钟，准备预览时隐藏估算。系统要求减少动态效果时关闭动画。生成中隐藏提示词输入框。编辑器只读，仍可切换源码和预览。通过版本下拉框查看、预览或采用已完成的版本，切换本身不会中断生成。

生成成功后显示“预览”“调整提示词”和“采用此版本”。点击“调整提示词”才展开输入区，带入该版本的提示词。修改后点“重新生成”，以所选版本为基础发起新一轮独立请求。采用后回到源码编辑，可基于编辑后的草稿继续调整。采用或关闭都会终止未完成的任务。

### 生成失败与恢复

生成失败、预览失败或自动修复耗尽时，保留静态封面，隐藏源码和进度条，在标题下方、封面上方显示常驻的错误 `Alert`。摘要说明原因和下一步，“错误详情”默认折叠。失败结果不能预览或采用，保留上次有效预览和草稿。没有成功版本时保留原始 Introduction。

- **请求超时**时提示“连续 10 分钟未收到智能体输出，请重试。”
- **资源缺失**且两轮修复均失败时说明未解决的链接问题，详情显示相对路径。用户可以指定替代资源或要求移除引用。
- **重新生成**沿用本轮请求。也可点击旁边的“调整提示词”，修改本轮原始提示词后使用同一份输入网页重新生成。两条路径均回到生成中，失败尝试不单独进入历史版本。生成期间不能重复重试。
- **切换版本**时保留错误和输入，切回失败版本后仍可重试。采用有效版本或关闭生成后退出失败状态。

在[交互原型](../../prototypes/html-template-generation.html)顶部的“原型演示”中选择两类失败场景。演示控件、时间和资源路径仅用于原型。

## ACP 任务接口

新增内部 desktop-only contract，不注册为公开 CLI 或外部 MCP capability。PR 中需要记录该边界和原因。

```text
templateGeneration.listCatalog
templateGeneration.start
templateGeneration.cancel
templateGeneration.followUp
templateGeneration.onUpdate
```

Renderer 只提交 package 的 `projectId`、`sessionId`、template ID、当前 draft 引用和用户追加提示词。Main 根据可信的 Session 状态解析 framework、provider、model、reasoning effort、权限 profile 以及可访问的 artifacts、uploads、skills、connectors 和专家资源。

写入 `context/session.json` 的只能是 Main 筛选后的授权快照。不得写入凭据、完整持久化 Session、未选择的资源内容或不属于当前项目的路径。

系统提示词由 Main 注入。除了用户给出的模板替换规则，还要明确输出目录、资源清单、相对路径约束、资源链接检查要求和完成前验证要求。

## 实时输出协议

Agent 通过 Main-owned 的内部输出工具提交带 revision 的文件更新。

```ts
{
  path: 'introduction.html',
  revision: 12,
  content: '<!doctype html>...',
  complete: false
}
```

资源使用相同协议提交到 `output/`。Main 校验路径必须位于 output 根目录内、内容必须是有效 UTF-8、revision 必须单调递增，并限制单文件大小、总输出大小、文件数量、单次 revision 跳跃和并发 pending revision 数量。

## 候选预览和双缓冲

每个候选按以下顺序处理。

1. 检查文件大小、UTF-8 和基础 HTML 结构。
2. 在临时 managed preview iframe 中加载候选。
3. 等待现有 frame 握手和资源注入完成。
4. 只有成功候选才能更新 `acceptedHtml` 和预览。
5. 失败候选直接丢弃，保留上一成功版本，不打断用户。

资源链接检查只对防抖后的稳定候选或 Agent 标记为 `complete` 的候选运行。它不阻塞每个字符的预览提交。

预览失败不应把编辑器切换到错误页面。连续失败只更新生成状态中的非阻塞提示。

## 资源链接检测和自动修复

资源链接检查以 `feat/session-introduction-source-editor` 中的共享检测器为唯一实现来源。当前纯解析器位于 renderer 组件路径，不能由 Main 直接导入。

- `parseReferences` 解析 HTML 的 `src`、`href`、CSS `url()`、`srcset` 和受支持的媒体引用。
- `matchReferences` 对比 package 文件、资源和本轮生成的 pending assets。
- `usePackageNoteCheck` 继续负责编辑器中的防抖状态、定位和提示。
- 模板生成候选在 renderer 调用纯 `parseReferences` 和 `matchReferences`，并把结构化 issues 通过 `templateGeneration.followUp` 或 repair IPC 发送给 Main。
- 如果后续需要 Main 自己执行检查，再把纯解析和匹配代码抽到 shared 模块，仍然保留 renderer hook 作为展示层，不复制 URL 规则。

若检查发现 `missing`、`case`、`unsupported`、`absolute` 或 `invalid` 问题，Main 把结构化问题发送给当前临时 Agent，最多自动修复两轮。修复提示包含路径、原因和位置，不包含未经授权的本地绝对路径内容。两轮后仍有问题时，保留最后一个可渲染版本，并在生成区域提示用户检查资源引用。

检查不应在每个字符更新时触发。只在候选稳定、生成阶段完成或 Agent 明确提交 `complete` 时运行自动修复。这样可以避免生成期间的重复任务和上下文污染。

## 目录级原子提交

实现依赖 introduction 目录化 PR 提供的目录模型。模板生成层不直接操作旧的 flat `files` 数组。

输出适配器返回以下结构。

```ts
type GeneratedIntroductionDirectory = {
  entryPath: 'introduction.html'
  files: Array<{
    path: string
    bytes: Uint8Array
    mimeType: string
    sha256: string
  }>
}
```

提交时一次性完成以下操作。

1. 校验 entryPath 和所有相对路径。
2. 运行资源链接检查。
3. 将生成文件映射到目录化 draft。
4. 重写 HTML 中的资源路径为规范相对路径。
5. 写入 introduction.html 和静态资源。
6. 失败时整体回滚。

若目录化 PR 合并后提供的类型名称不同，模板生成只增加一个适配层，不重新实现目录数据结构或编辑器行为。

## 验证计划

### 模板和 S3

- catalog schema、prefix、checksum 和大小校验
- ZIP 路径穿越、绝对路径、符号链接和解压上限
- archiveRoot 去包装和临时目录清理
- catalog 缺失 thumbnail、错误 checksum 和不可用版本

### ACP

- 临时任务不出现在 Session 列表
- 不写入主会话 transcript
- 使用当前主会话的 Agent 配置
- 取消、follow-up、provider 不支持继续和窗口关闭清理
- 过期 revision 不会覆盖新输出

### Renderer

- HTML 模式显示入口，Markdown 模式不显示
- 主按钮直接上传，菜单进入模板选择，模板和生成阶段都能来回切换源码和预览
- 双列封面卡片、缺图回退、悬浮与键盘焦点、reduced-motion
- 模板预览渲染包内页面，关闭弹窗恢复焦点，不替换现有 Introduction
- 生成时编辑器禁用但预览可切换
- 错误候选不会替换成功预览
- 成功候选实时更新
- 仅通过下拉框切换版本，失败时不显示预览和采用操作
- 超时和自动修复耗尽时可展开详情、保留输入、重试或追加要求，失败尝试不进入历史
- 采用时 HTML 和资源一起提交

### 资源检查

- 复用 `parseReferences` 和 `matchReferences`
- 缺失资源触发最多两轮自动修复
- 资源大小写错误、绝对路径、CSS URL 和 srcset 都有回归用例
- 自动修复失败时保留最后成功版本

### 真实 Electron E2E

至少覆盖模板选择、生成进度、编辑器锁定、预览切换、错误候选回退、链接自动修复、最终目录提交、追加提示词和取消清理。最终交付需要真实 E2E 截图，并区分 focused checks、基线失败和未运行的 CI。

## 分阶段落地

1. 等 introduction 目录化 PR 合并，确认其最终目录接口。
2. 根据完整 ZIP 生成 S3 `catalog.json`、checksum 和 thumbnail。
3. 实现 Main 模板 catalog、下载、校验、解压和清理。
4. 实现临时 ACP generation owner 和 desktop-only contract。
5. 实现 renderer 模板区域、预览弹窗、生成页和双缓冲预览。
6. 接入共享资源链接检查和最多两轮自动修复。
7. 接入目录级原子提交。
8. 完成八种语言、模块注册、focused tests、typecheck、lint 和 Electron E2E。

## 未决但不阻塞设计的事项

- S3 访问使用现有哪一个 storage client 和签名策略。
- introduction 目录化 PR 最终暴露的原子替换方法名。
