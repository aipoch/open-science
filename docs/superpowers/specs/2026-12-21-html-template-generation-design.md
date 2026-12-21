# HTML introduction 模板生成设计

## 状态

候选设计，基于 `feat/html-template-generation` 当前代码和 `feat/session-introduction-source-editor` 的已实现方向整理。实现应等待 introduction 目录化 PR 合并后开始。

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

建议使用以下对象布局。

```text
s3://<bucket>/templates/catalog.json
s3://<bucket>/templates/course-3d-lab/2.0.3/template.zip
s3://<bucket>/templates/course-3d-lab/2.0.3/thumbnail.png
```

`catalog.json` 是唯一元数据入口，每一项至少包含以下字段。

```json
{
  "id": "course-3d-lab",
  "version": "2.0.3",
  "title": "Course 3D Lab",
  "description": "Build a walkable 3D course with an interactive study tablet.",
  "archive": {
    "key": "templates/course-3d-lab/2.0.3/template.zip",
    "sha256": "<64 lowercase hex characters>",
    "bytes": 4833821
  },
  "thumbnail": {
    "key": "templates/course-3d-lab/2.0.3/thumbnail.png",
    "sha256": "<64 lowercase hex characters>",
    "bytes": "<real byte count>"
  },
  "archiveRoot": "course-3d-lab",
  "preview": {
    "kind": "thumbnail"
  },
  "output": {
    "entry": "introduction.html",
    "assetMode": "package-relative"
  }
}
```

`thumbnail` 可以先保留，`bytes` 和 checksum 必须使用真实值。若以后提供可交互的模板预览，可把 `preview.kind` 扩展为 `archive-entry` 并在 catalog 中声明安全的 HTML 入口。当前 ZIP 没有可直接展示的最终 HTML，第一版使用缩略图预览。点击应用后才下载和解压完整 ZIP。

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

HTML 模式的工具栏显示“应用模板”按钮。Tooltip 说明会读取当前会话和附件资源生成 HTML，Popover 说明生成时编辑器锁定、预览仍可切换、失败候选不会覆盖已成功内容。

### 模板列表

按钮展开工具栏和编辑区之间的动画区域。列表卡片显示 catalog 中的标题、描述、版本、大小和缩略图。预览使用大尺寸 `Dialog`。第一版预览缩略图，后续允许 catalog 声明受控的 archive entry。

### 生成页面

选择模板后立即进入生成状态。页面显示模板名称、阶段、进度和取消操作。编辑器进入只读，源码和预览切换继续可用。预览显示最近一次成功的候选 HTML。

生成完成后恢复编辑器，并显示附加提示词输入框。附加提示词优先复用同一个临时 ACP session。provider 不支持继续时，创建新的临时 session，并发送模板版本、已接受 HTML、输出资源清单和压缩后的历史摘要。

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
- Tooltip、Popover、动画和 reduced-motion
- 大尺寸预览弹窗
- 生成时编辑器禁用但预览可切换
- 错误候选不会替换成功预览
- 成功候选实时更新
- 进度结束后 HTML 和资源一起提交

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
- course-3d-lab 是否提供可交互 `preview.html`。在它提供前，第一版预览使用 thumbnail。
