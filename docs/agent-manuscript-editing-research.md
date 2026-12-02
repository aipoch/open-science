# Session 中 Agent 操作富文本 manuscript：成熟 Agent 产品研究

- 研究日期：2026-11-26
- 目标：为本仓库的“Session 中 Agent 操作富文本 manuscript”设计提供一手资料和可落地的抽象。
- 范围：OpenAI Agents API（sessions、session artifacts、`apply_patch`）、Anthropic Claude Artifacts/Managed Agents/MCP、Google Gemini CLI sessions/checkpointing、Replit Agent artifacts/checkpoints，以及 MCP Apps、Notion MCP、Linear MCP。
- 说明：下文把“artifact”区分为“可展示/可交付的产物”和“可恢复的文档状态”；两者在成熟产品中经常联动，但不是同一个对象。

## 一、先给结论

成熟产品普遍不是让 Agent 直接“改一段聊天文本”，而是把以下四层分开：

1. **Session**：保存对话、工具调用、上下文和恢复入口。
2. **工作状态**：Agent 可读写的文件/文档工作区，或一个带版本的文档对象。
3. **变更操作**：结构化 patch、文件操作或编辑事务，而不是只传回整篇文本。
4. **Artifact/预览**：给用户查看、编辑、导出、分享的当前结果；它应能追溯到 session、版本和操作。

对本仓库最重要的判断是：thread manuscript 应采用“**Session 绑定的文档工作区 + 结构化增量操作 + 可恢复版本链 + 编辑器预览**”模型。Agent 的“写作”与用户的直接编辑都应产生同一种可审计的文档变更事件；聊天只负责提出意图和显示结果，不应成为 manuscript 的唯一事实来源。

## 二、OpenAI Agents API：Session、Artifacts 与 apply_patch

### 2.1 事实

- Agents API 将 Session 作为持久化的会话容器，用于继续同一 Agent 工作；会话项（items）承载消息、工具调用和结果。官方文档将会话的创建、继续、列出和管理作为独立能力，而不是要求客户端每次重放完整历史。
  来源：[Agents API Sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions)、[Manage sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage)、[Sessions API reference](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/)

- Session 下有独立的 artifacts API。官方参考提供按 session 列出 artifacts、读取 artifact 内容等操作，说明 artifact 是和某个 Agent session 关联的可查询结果，而不是只能从最后一条 assistant 消息中重建的字符串。
  来源：[Session artifacts API](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/artifacts/)、[List artifacts](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/artifacts/methods/list/)、[Get artifact content](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/artifacts/methods/content/)

- `apply_patch` 是面向文件编辑的结构化工具：Agent 产生补丁操作，由运行时在目标工作区应用，而不是每次把完整文件内容作为普通文本输出。官方指南将其作为 Agent 进行精确文件修改的工具，并要求运行时处理应用成功/失败等结果。
  来源：[OpenAI apply_patch tool](https://developers.openai.com/api/docs/guides/tools-apply-patch/)、[OpenAI apply_patch guide（兼容旧地址）](https://platform.openai.com/docs/guides/tools-apply-patch)

- OpenAI 的官方 API 参考同时提供 session 文件/环境相关指南，表明 session artifact 需要依托 Agent 可访问的工作环境；artifact 读取和 session 历史是两条不同的读取路径。
  来源：[Agents API environments and files](https://developers.openai.com/api/docs/guides/agents-api/environments/files)、[Agents API overview](https://developers.openai.com/api/docs/guides/agents-api/overview)

### 2.2 限制

- `apply_patch` 的原生对象是文件补丁，不是富文本编辑器的语义操作。它能安全地表达文本文件的局部变更，但不会自动理解段落、列表、表格、链接、评论或 ProseMirror/Tiptap 一类编辑器的节点语义；富文本产品仍需自己的 schema-to-text 或 schema-to-operation 适配层。
  来源：[OpenAI apply_patch tool](https://developers.openai.com/api/docs/guides/tools-apply-patch/)

- Session artifact 的存在不等于版本控制：artifact 列表/内容读取解决“找到 session 产物”，不自动解决并发写入、冲突合并、用户撤销、审批、发布或数据库回滚。那些能力必须由应用工作区或服务端补齐。
  来源：[Session artifacts API](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/artifacts/)、[Manage sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage)

- Session history、artifact 内容和运行时文件可能有不同的生命周期；不能仅凭“session 可恢复”推断 artifact 永久保存、可跨 session 写入，或能替代项目级文档存储。应在应用层明确 retention、权限和删除策略。
  来源：[Agents API Sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions)、[Agents API configuration](https://developers.openai.com/api/docs/guides/agents-api/configuration)

### 2.3 与 Anthropic Claude Artifacts 的语义差异

- **事实。** OpenAI Agents API 的 artifacts 是挂在 Agent Session 下、可通过 API 列出和读取内容的 session 产物；其官方 API 参考把 artifact 作为 Session 子资源，并提供独立的 content 读取路径：[Session artifacts API](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/artifacts/)。Anthropic Claude Artifacts 的官方产品说明则把 artifact 定义为 Claude 对话旁的独立展示/编辑/导出产物，可从 Artifacts 区域再次访问，并支持产品级编辑分支：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)。
- **限制。** 这两个名称相同但不是同一协议对象：OpenAI API artifact 的来源/生命周期锚定 Agent Session；Claude Artifact 的来源/生命周期锚定 Claude 产品的对话和 artifact UI。两者都没有因“artifact”一词自动获得本仓库富文本 schema、revision CAS、并发合并、审批或回滚语义；这些仍须由 manuscript 服务定义。
- **建议。** 本仓库应单独定义 `ManuscriptDocument`/`ManuscriptVersion`，并把 OpenAI `session artifact` 或 Claude `Artifact` 作为导入、预览或交付引用，而非直接复用其外部 ID 作为 canonical document ID。

### 2.4 对本仓库的推论/建议

- 可以借鉴三元关系：`sessionId -> manuscriptArtifactId -> documentVersion/head`。每个 Agent 操作都记录 `sessionId`、目标文档身份、基线版本、patch、结果版本和失败原因；不要把“最后一条 Agent 回复”当成 manuscript 状态。
- 借鉴 `apply_patch` 的**增量、可验证、返回结果**模式，但将 patch 的目标提升为 block/node 语义：例如 `replace_block`、`insert_after`、`move_block`、`format_block`、`set_link`。同时保留可重放的 Markdown/HTML 结果，便于导入导出和兼容已有文件。
- Agent 变更在应用前应带 `baseVersion`；服务端或 renderer 检查 head 是否仍一致。冲突时返回结构化冲突，不要静默覆盖用户刚刚编辑的内容。
- artifact 预览应显示版本来源和“由 Agent 修改/由用户修改”的 provenance。用户确认后才把草稿提升为 session 的当前 head；失败的 patch 应保留在 session 事件中，便于重试和诊断。

## 三、Anthropic：Claude Artifacts、Managed Agents、MCP

### 3.1 Claude Artifacts 的事实

- Claude 将 artifact 定义为适合展示、编辑、迭代、复用的独立产物，例如文档、代码、网站、dashboard 或小型交互工具；artifact 在对话旁边打开，可直接编辑、继续迭代、分享和导出。
  来源：[What are artifacts and how do I use them?](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)、[Claude Artifacts product page](https://claude.com/features/artifacts)

- artifact 会从对话中被单独保存，用户可以从 Artifacts 区域再次找到；文档/Markdown 支持选中局部文本后要求 Claude 编辑，编辑早期消息还可以形成不同版本分支，而不丢失原来的 artifact。
  来源：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)

- 新式模板 artifact 支持直接编辑与 Claude 对话编辑，并可导出为相应格式；Claude Code 还可以把 session 输出发布成可更新的 artifact 页面。
  来源：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)、[Artifacts in Claude Code](https://code.claude.com/docs/en/artifacts.md)

- artifact 可以连接用户已连接的应用/自定义 connector，也可以保存跨 session 的个人或共享数据；连接应用时会展示将使用的 app/tool 并请求授权。
  来源：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)

### 3.2 Claude Artifacts 的限制

- artifact 的能力依赖产品计划和设置；创建/编辑文件、云端代码执行等能力需要开启，部分模板仍是 beta，legacy artifact 与新模板的编辑、存储、导出能力也不完全相同。
  来源：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)

- artifact 的个人/共享存储有不同的可见性和容量规则；共享 artifact 的使用者通常连接各自的 app 账号，不能默认把发布者的授权或私有数据带给所有人。
  来源：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)

- artifact 是产品级交互和交付层，不是一个自动具备强并发控制、任意历史分支合并或本地 Git 语义的富文本数据库。将其直接当作本仓库 manuscript 的持久化模型会丢失文件路径、Session 权限和版本冲突信息。
  来源：[Claude Artifacts Help Center](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)、[Artifacts in Claude Code](https://code.claude.com/docs/en/artifacts.md)

### 3.3 Managed Agents 的事实

- Managed Agents 把 Agent 配置、Session 和每个 session 的工作环境分开：Agent 是可持久化/版本化的配置，Session 引用 Agent 并获得一个可供工具运行的工作区；Agent loop、工具执行和 session 事件由服务托管。
  来源：[Managed Agents overview](https://platform.claude.com/docs/en/managed-agents/overview)、[Managed Agents setup](https://platform.claude.com/docs/en/managed-agents/agent-setup)

- Managed Agents 支持流式 session 事件、文件/代码执行、Skills、MCP 和自定义工具；因此“继续一个 session”应通过 session 状态和事件流实现，而不是单纯复制聊天 transcript。
  来源：[Managed Agents overview](https://platform.claude.com/docs/en/managed-agents/overview)、[Managed Agents tools](https://platform.claude.com/docs/en/managed-agents/tools.md)

### 3.4 Managed Agents 的限制

- Managed Agents 是平台托管能力，存在 beta/平台可用性、运行时和费用/生命周期约束；不应假设它适合本地 Electron renderer 直接持有文档真相，或在没有服务端同步的情况下承担桌面文件写入。
  来源：[Managed Agents overview](https://platform.claude.com/docs/en/managed-agents/overview)、[Managed Agents migration](https://platform.claude.com/docs/en/managed-agents/migration)

- Agent 配置与 Session 数据是不同生命周期；Agent 版本更新不应偷偷改变既有 session 的工作状态。应用仍需要明确 session 终止、文件挂载、重连、权限和数据保留策略。
  来源：[Managed Agents overview](https://platform.claude.com/docs/en/managed-agents/overview)、[Managed Agents client patterns](https://platform.claude.com/docs/en/managed-agents/client-patterns)

- **产品边界。** Managed Agents 是 Anthropic 托管 Agent loop、Session 事件和工具运行环境的 API surface，不是 Claude.ai Artifacts 的存储 API，也不是 Messages API 的 `tool_use` 循环别名。前者以 Agent/Environment/Session 资源和事件流为中心；后者由应用自行执行工具并回传 `tool_result`。
  来源：[Managed Agents overview](https://platform.claude.com/docs/en/managed-agents/overview)、[Managed Agents sessions](https://platform.claude.com/docs/en/managed-agents/sessions)、[Anthropic tool use overview](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview)

### 3.5 Anthropic MCP 的事实与限制

- MCP 用统一协议把 Agent 连接到外部数据源、工具和工作流；Claude/Claude Code 可配置 HTTP/SSE 等 MCP server，并通过权限设置控制工具。
  来源：[Anthropic MCP overview](https://docs.anthropic.com/en/docs/agents-and-tools/mcp)、[Claude Code MCP](https://docs.anthropic.com/en/docs/claude-code/mcp)

- Managed Agents 的 MCP connector 在 Agent 配置中声明 server，并可通过 vault/认证配置访问；工具集应限制在 Agent 实际需要的范围。
  来源：[Managed Agents MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector)、[Managed Agents tools](https://platform.claude.com/docs/en/managed-agents/tools.md)

- MCP connector 不等于 artifact 版本存储：它适合访问外部文档、项目管理和协作工具；写入外部系统必须考虑授权、用户确认、幂等和审计。
  来源：[Anthropic MCP overview](https://docs.anthropic.com/en/docs/agents-and-tools/mcp)、[Managed Agents MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector)

### 3.6 对本仓库的推论/建议

- 借鉴 Claude Artifacts 的“**对话旁独立文档面板**”体验：Conversation 中 Agent 提议修改，manuscript 面板显示实时结果，用户可以直接编辑并继续让 Agent 针对选区修改。
- 借鉴 Managed Agents 的“**配置/Session/工作区分离**”：本仓库应区分项目、thread session、manuscript document 和 preview/editor instance。当前代码已经按项目/session 条件限制 thread manuscript，并在 `ThreadManuscriptSurface` 中保留 source snapshot；后续应把 snapshot、dirty 状态和版本 head 显式化，而不是只依靠 React 本地 state。
- MCP 连接器适合“引用文献、读取 Notion/Linear 任务、写回研究进展”，不应直接获得无界的 manuscript 写权限。写入应先转换成受约束的文档操作，并展示目标、差异和确认入口。

## 四、Google Gemini CLI：Sessions 与 Checkpointing

### 4.1 事实

- Gemini CLI 自动保存完整 session history，包括用户/模型消息、工具执行、token 使用信息等；session 按项目根目录隔离，存放在 `~/.gemini/tmp/<project_hash>/chats/`。
  来源：[Gemini CLI session management](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md)

- Gemini CLI 支持按最新 session、索引或 UUID resume，也支持交互式 `/resume` 浏览、搜索和恢复；用户可列出、删除 session，并可保存命名的 chat checkpoint。
  来源：[Gemini CLI session management](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md)

- session retention 默认是 30 天，并可配置最大时长、数量和最短保留时间；还可以通过 `maxSessionTurns` 限制单 session 的 turn 数。
  来源：[Gemini CLI session management](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md)

- Checkpointing 在 AI 工具修改文件前创建快照，包含 shadow Git 仓库中的项目状态、此前 conversation history 和即将执行的 tool call；`/restore` 可恢复文件、会话历史，并重新提出原始 tool call。该功能默认关闭，通过 `settings.json` 开启。
  来源：[Gemini CLI checkpointing 文档（Google Gemini CLI 官方 GitHub，固定版本）](https://github.com/google-gemini/gemini-cli/blob/770f862832dfef477705bee69bd2a84397d105a8/docs/checkpointing.md)、[Gemini CLI checkpointing（发布文档）](https://google-gemini.github.io/gemini-cli/docs/cli/checkpointing.html)

### 4.2 限制

- Gemini 的 checkpoint 是工具调用前的项目级快照，不是富文本编辑器的语义 transaction，也不是任意两个版本的自动 merge。它保留恢复上下文，但不替代应用的 block identity、selection mapping 或协同编辑协议。
  来源：[Gemini CLI checkpointing](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/checkpointing.md)

- checkpointing 默认关闭，并依赖本地 shadow Git/本地 session 文件；不能直接假定它能覆盖本仓库 Electron 应用的远端 session、数据库或跨设备恢复需求。
  来源：[Gemini CLI checkpointing（固定版本源码文档）](https://github.com/google-gemini/gemini-cli/blob/770f862832dfef477705bee69bd2a84397d105a8/docs/checkpointing.md)、[Gemini CLI session management（官方源码文档）](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md)

- session retention 和 turn limit 会导致历史被清理或 session 停止继续；产品必须在 UI 中把“历史过期/达到上限/无法恢复”与“文档内容损坏”区分开。
  来源：[Gemini CLI session management](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md)

### 4.3 对本仓库的推论/建议

- 为每次 Agent manuscript 操作实现“**before mutation checkpoint**”：保存当前文档 head、用户 dirty 编辑、Agent 请求、工具输入和目标 selection/block ids。失败或用户拒绝时可恢复到操作前，而不是仅靠浏览器 undo。
- checkpoint 至少应包含：`sessionId`、`documentId`、`baseVersion`、序列化文档、操作事件和 UI 恢复信息。UI 恢复信息包括光标/选区、滚动位置和当前面板模式；这些是 Gemini 项目快照没有替本仓库解决的富文本细节。
- retention 应成为显式策略：session transcript 可以有限期保留，但已确认的 manuscript 版本和用户导出的文件要有独立生命周期；二者不能绑定成“session 删除即文档删除”。

## 五、Replit Agent：Artifacts、Checkpoints、Rollback

### 5.1 事实

- Replit artifact 是可发布、可分享的完整输出，例如 web app、mobile app、slide deck、animation、data visualization、3D game 或 design；普通文件、图片、CSV 和 Markdown 是支持 artifact 的项目资产，不能独立作为 artifact 发布。
  来源：[What's an Artifact?](https://docs.replit.com/features/projects-and-artifacts/artifacts)

- 一个 Replit project 可以包含多个 artifact；官方文档当前写明每个 project 最多 7 个 artifact、最多 1 个 mobile app，并且同项目 artifact 自动共享 backend/data；发布时整个 project 一起发布。
  来源：[What's an Artifact?](https://docs.replit.com/features/projects-and-artifacts/artifacts)

- Replit Agent checkpoint 是关键开发节点的完整项目状态快照，不仅包含代码/文件，也包含 AI conversation context、环境配置、Agent memory，且可选包含数据库内容；可以 rollback，也可以在历史上 roll forward。
  来源：[Checkpoints and Rollbacks](https://docs.replit.com/features/version-control/checkpoints-and-rollbacks)

- Agent 会在功能完成、重大里程碑、稳定状态或尝试关键修复前创建 checkpoint；checkpoint 带有描述、时间、变更范围和 billing 信息，并可在 Agent tab、Git pane、history view 中查看。
  来源：[Checkpoints and Rollbacks](https://docs.replit.com/features/version-control/checkpoints-and-rollbacks)

### 5.2 限制

- Replit artifact 首先是可发布产物，不是任意文档的版本实体；独立 Markdown 文件不能直接发布，必须放入 artifact 或转换成支持的输出。
  来源：[What's an Artifact?](https://docs.replit.com/features/projects-and-artifacts/artifacts)

- Replit rollback 会移除选定 checkpoint 之后的变更；数据库默认不会随开发状态自动回滚，只有显式选择才恢复开发数据库，生产数据库不由该功能自动恢复。
  来源：[Checkpoints and Rollbacks](https://docs.replit.com/features/version-control/checkpoints-and-rollbacks)

- 同时保存项目、数据库、Agent context 的完整快照很强，但粒度大、成本高，且回滚适合里程碑/灾备，不适合每个键击或每个富文本 selection 的细粒度协同。
  来源：[Checkpoints and Rollbacks](https://docs.replit.com/features/version-control/checkpoints-and-rollbacks)

### 5.3 对本仓库的推论/建议

- 对 manuscript 采用“两级历史”：每个 Agent/user 操作保留轻量 patch event；达到里程碑或用户点击“保存版本”时生成完整 document snapshot。这样既能细粒度撤销，也能快速恢复。
- 借鉴 Replit 的 checkpoint 描述和变更范围：每个版本显示“Agent 修改了哪些 block、用户是否确认、是否通过渲染/Markdown round-trip 校验”，而不是只显示时间戳。
- 不要把“回滚 manuscript”实现成“回滚整个 project/session”；文档版本回滚应只影响目标 manuscript，且明确是否同时恢复附件引用、研究笔记和 Agent 对话上下文。

## 六、MCP Apps：把工具结果变成可交互 UI

### 6.1 事实

- MCP Apps 扩展允许 MCP tool 返回交互式 UI；UI 通过 `ui://` resource 提供，并在沙箱 iframe 中渲染。目标包括 dashboard、form、visualization 等，而不只是纯文本 tool result。
  来源：[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)、[MCP Apps API documentation](https://apps.extensions.modelcontextprotocol.io/api/)

- MCP Apps 将工具调用与 UI resource 绑定；客户端负责在受限环境中渲染 UI，并通过 MCP 的交互机制与 server/tool 通信。扩展标识和 SDK 文档由 MCP 官方维护。
  来源：[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)、[MCP Apps quickstart](https://apps.extensions.modelcontextprotocol.io/api/documents/quickstart.html)

### 6.2 限制

- MCP Apps 的客户端支持矩阵、sandbox、CSP/CORS 和权限模型会影响实际显示能力；不能假定所有 MCP host 都渲染同一 UI，也不能让 iframe 绕过宿主的权限和数据边界。
  来源：[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)、[MCP Apps client matrix](https://modelcontextprotocol.io/extensions/client-matrix)、[MCP Apps CSP/CORS](https://apps.extensions.modelcontextprotocol.io/api/documents/csp-and-cors.html)

- MCP Apps 是“工具结果的交互展示协议”，不是 manuscript 的 canonical storage、版本控制或富文本 schema。其 UI 状态不应单独作为文档真相。
  来源：[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)

### 6.3 对本仓库的推论/建议

- 可以把“Agent 修改预览/差异审阅器”设计成一个本地 MCP Apps 风格的 tool result：工具返回 `documentId`、`baseVersion`、operations、render preview 和可操作按钮；renderer 负责在自己的安全边界中展示并确认。
- 但本仓库不应为了展示 manuscript 而把编辑器嵌入不受控 iframe。现有 `ThreadManuscriptSurface`/`ManuscriptEditor` 应继续作为一等 renderer 组件；MCP Apps 的价值主要是抽象“工具结果可交互”，不是替换本地编辑器。

## 七、Notion MCP 与 Linear MCP：外部协作系统的联动

### 7.1 Notion MCP 事实

- Notion 官方 MCP 让兼容的 AI assistant 连接 Notion workspace，可搜索 workspace、创建和编辑 pages、管理 databases，并把会议笔记转为文档、管理项目和任务。
  来源：[Notion MCP overview](https://developers.notion.com/guides/mcp/overview)、[Notion MCP supported tools](https://developers.notion.com/guides/mcp/tools-skills-agents-reference)

- Notion MCP 可以通过 Claude、ChatGPT、Gemini 等 MCP client 使用；Notion 还支持通过 MCP 使用共享的 Notion Skills。连接 MCP 不会自动导入另一个 client 的完整聊天历史，个人 memories 则可作为跨 session 的显式持久化内容。
  来源：[Notion MCP overview](https://developers.notion.com/guides/mcp/overview)、[Notion MCP connection](https://developers.notion.com/guides/mcp/get-started-with-mcp)

- Notion 的官方资料另行提供 MCP 安全最佳实践、工具 FAQ 和 enterprise-managed authorization，说明 workspace 权限、授权范围和管理员控制是连接的一部分。
  来源：[Notion MCP security best practices](https://developers.notion.com/guides/mcp/mcp-security-best-practices)、[Notion MCP tools FAQ](https://developers.notion.com/guides/mcp/tools-faqs)

### 7.2 Linear MCP 事实

- Linear 提供官方 remote MCP server，主端点是 `https://mcp.linear.app/mcp`，只读端点是 `https://mcp.linear.app/mcp/readonly`；主端点可查找、创建和更新 issues、projects、documents、comments。
  来源：[Linear MCP](https://linear.app/docs/mcp.md)

- Linear MCP 以 Streamable HTTP 为主传输，并通过 OAuth 2.1 动态客户端注册；也支持 bearer token/API key 等方式。只读 access 可以用只读端点或只申请 `read` scope。
  来源：[Linear MCP](https://linear.app/docs/mcp.md)

- Linear 官方给出的 MCP 使用方式包含 Claude/Claude Code 等客户端，并明确旧 SSE endpoint 已被新 `/mcp` 方式取代；调用外部系统的写操作应受 Linear 原有权限控制。
  来源：[Linear MCP](https://linear.app/docs/mcp.md)、[Linear MCP connectors](https://linear.app/docs/connect-mcp-servers)

### 7.3 限制

- Notion/Linear MCP 的对象和权限属于外部系统；同步失败、权限变化、速率限制、远端版本更新都可能发生。外部页面/issue ID 不能取代本地 manuscript 的稳定 document/block identity。
- “Agent 可以写入 Notion/Linear”不代表应自动写入。成熟官方示例强调先从源文档识别对象、处理不确定匹配，并在创建/更新前展示计划或遵守 scope；本仓库也应把外部写操作设置为显式确认或受限策略。
  来源：[Notion MCP security best practices](https://developers.notion.com/guides/mcp/mcp-security-best-practices)、[Linear MCP example workflows](https://linear.app/docs/mcp.md)
- 如果 manuscript 引用了外部资料，必须记录引用的外部 URL/ID、读取时间和权限上下文；不能把远端实时内容直接内嵌为不可追踪的静态文本。

### 7.4 对本仓库的推论/建议

- Notion 更适合作为研究笔记、背景资料、会议记录和可选的“发布副本”；Linear 更适合作为任务、里程碑、审阅状态和交付追踪。两者都不应直接成为 thread manuscript 的编辑存储。
- 建议提供三类受限 capability：`search_research_context`（只读）、`create_review_task`（需确认）、`publish_manuscript_snapshot`（需确认并写入 snapshot/version metadata）。每个 capability 都要带稳定外部 ID、幂等键和失败可重试结果。

## 八、结合本仓库当前实现的具体建议

### 8.1 当前代码已经具备的基础

- Thread manuscript 已在工作区 Conversation 中以独立预览/编辑面板出现：`ConversationPanel.tsx` 通过 `allowThreadManuscripts` 控制能力，`PreviewFileSurface.tsx` 决定何时显示 manuscript editor。
- `ThreadManuscriptSurface.tsx` 已经把加载、大小限制、UTF-8/DOCX 转换、错误边界、dirty 回调和 Ask AI 入口分开；`ManuscriptEditor.tsx` 及其 block controls 已支持块级编辑、格式转换、颜色、表格、链接和“Send to chat”。
- 当前集成对项目、session、归档/只读状态和 package origin 做了保护，并对同一 thread manuscript 的 dirty 编辑保留 source snapshot。这是正确的产品方向，但它仍主要是 renderer 本地状态，尚不是可供 Agent 重连/回滚的持久化版本模型。

### 8.2 建议的数据模型

```text
ThreadSession
  id
  projectId
  status

ManuscriptDocument
  id
  projectId
  sessionId
  sourceRef/path
  format
  headVersionId
  dirtyOwner            # user | agent | none

ManuscriptVersion
  id
  documentId
  parentVersionId
  baseVersionId
  source               # imported | user_edit | agent_patch | restore | publish
  content              # canonical Markdown/HTML/JSON representation
  operations[]
  createdBy
  createdAt
  validation

ManuscriptOperation
  id
  documentId
  sessionId
  baseVersionId
  targetBlockIds[]
  op                    # insert/replace/move/delete/format/link/table
  payload
  status                # proposed | previewed | applied | rejected | conflict | failed
  idempotencyKey
```

### 8.3 Agent 操作流程

1. Session 中 Agent 读取 `documentId + headVersionId + selected block/quote`，而不是读取可能过期的完整聊天文本。
2. Agent 返回结构化 operations；必要时可附带 Markdown patch 作为兼容/导出形式。
3. 服务端/renderer 校验 schema、目标 block 是否仍存在、`baseVersionId` 是否等于当前 head，并运行 Markdown round-trip/HTML 安全/链接等校验。
4. UI 先展示 diff、影响的 block、引用和风险；默认不静默覆盖用户在编辑器中的 dirty 状态。
5. 用户确认后原子提交新版本；记录 session event、operation、parent/head 关系和 provenance。
6. editor 重新加载新 head，同时尽可能保留用户光标/选区；若冲突则保留 Agent proposal，允许用户重试、局部应用或丢弃。
7. 每个里程碑生成完整 snapshot；普通操作只写 patch event。恢复时可从最近 snapshot 重放 patch events。

### 8.4 必须测试的边界

- Agent 提议修改后用户先编辑同一 block：必须出现 conflict/合并界面，不能覆盖。
- 同一个 Agent operation 因重连重复提交：必须由 idempotency key 保证只应用一次。
- session 恢复到旧版本后再继续 Agent 操作：必须明确 branch/parent，不可把旧 head 伪装成当前 head。
- Markdown、DOCX、富文本之间往返：列表、表格、链接、颜色、代码块、空段落和未知扩展必须有 round-trip 测试。
- Agent 失败、网络断开、renderer 崩溃、文件超限、非法 patch、外部 MCP 权限撤销：都要保留可诊断事件，并让用户回到最近可用版本。
- 用户直接编辑与 Agent 修改都要更新同一 dirty/provenance/版本状态；“Send to chat”只能传选区/引用，不应复制整份不稳定的 DOM。

## 九、推荐的最小产品切片

1. **只读 Agent proposal**：Agent 读取当前 manuscript，返回 block-level diff；用户可接受/拒绝。
2. **版本化 apply**：引入 `documentId/headVersionId/baseVersionId` 和幂等 operation，先覆盖 replace/insert/delete/format 四种操作。
3. **Session 恢复**：session history 中保存 proposal、确认结果和 version IDs；重新进入 thread 后能看到未决 proposal 和最新 head。
4. **Checkpoint/restore**：每次接受 Agent proposal 前创建轻量 checkpoint；提供“恢复到操作前”和“查看版本差异”。
5. **外部 MCP 只读**：先接 Notion/Linear 的搜索/引用，写入能力延后到明确确认和审计完成后。
6. **交付 artifact**：把已确认 manuscript snapshot 作为可下载/可分享的 artifact，但保持其与 canonical document version 的双向 provenance。

## 十、参考资料索引

- OpenAI：[Agents API Sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions)、[Session artifacts API](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/artifacts/)、[apply_patch](https://developers.openai.com/api/docs/guides/tools-apply-patch/)
- Anthropic：[Claude Artifacts](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)、[Managed Agents overview](https://platform.claude.com/docs/en/managed-agents/overview)、[Managed Agents sessions](https://platform.claude.com/docs/en/managed-agents/sessions)、[Managed Agents MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector)、[MCP overview](https://docs.anthropic.com/en/docs/agents-and-tools/mcp)、[Tool use overview](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview)
- Google：[Gemini CLI session management](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/session-management.md)、[Gemini CLI checkpointing（固定版本官方源码文档）](https://github.com/google-gemini/gemini-cli/blob/770f862832dfef477705bee69bd2a84397d105a8/docs/checkpointing.md)、[Gemini CLI checkpointing 发布文档](https://google-gemini.github.io/gemini-cli/docs/cli/checkpointing.html)
- Replit：[Artifacts](https://docs.replit.com/features/projects-and-artifacts/artifacts)、[Checkpoints and Rollbacks](https://docs.replit.com/features/version-control/checkpoints-and-rollbacks)
- MCP：[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)、[MCP Apps API](https://apps.extensions.modelcontextprotocol.io/api/)
- Notion：[Notion MCP overview](https://developers.notion.com/guides/mcp/overview)、[security best practices](https://developers.notion.com/guides/mcp/mcp-security-best-practices)
- Linear：[Linear MCP](https://linear.app/docs/mcp.md)、[MCP connectors](https://linear.app/docs/connect-mcp-servers)
