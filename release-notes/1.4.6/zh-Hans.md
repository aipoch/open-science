## ✨ 亮点

- **团队动态尽在消息中心。** 登录团队后，消息铃铛会新增 **团队** 标签页，集中展示组织公告、新上传的团队技能和共享的团队案例，以及已安装团队技能的可用更新或下架通知。新动态到达时会弹出实时提示，并通过实时流式同步保持轻量。(#5134)
- **可离线打开的交互式 3D 场景。** 内置的 3D 素材技能现在使用 JavaScript 工具，根据会话中确切的产物版本、附件和 Notebook 结果生成独立的交互式场景。你可以发布经审阅的图表、表格和 3D 模型，并将其关联到论文段落或视频节点，再分享为单个可离线运行的 HTML 阅读器。(#5152)
- **为研究影片旁白接入 MiniMax 音色。** 在 **设置 → 模型 → 场景模型 → 语音合成 → 语音服务** 下选择 **MiniMax**，即可为中国或全局区域配置 Speech 2.8 HD 或 Turbo 音色，无需手动填写 API 端点。你可以从精选预设中选择，或输入自定义音色 ID，保存前先试听示例，默认仍保留本地英语旁白。(#5140)
- **直接在文献列表中预览参考文献附件。** **文献** 列表的每一行现在都提供 **PDF** 按钮和回形针按钮，回形针会将非 PDF 文件归类为 **表格**、**图片** 和 **其他文件**；当一篇题录包含多个文件时，还会显示文件数量和选择器。(#5127)
- **更顺畅的 `.science` 包制作与导入。** 将包含 `introduction.md` 或 `introduction.html` 的文件夹拖入导出编辑器即可设置包介绍；将 `.science` 文件拖到工作区任意位置即可导入；对于不含附件索引的包，还可以在输入框中直接使用 **讨论**、回放、研究影片或 **创建副本以继续**。(#5120, #5121, #5128)
- **更多模型与图像选择。** **GPT-6.3 Astra** 现已加入 Vectrust、OpenCode Zen、OpenRouter 和 Requesty 网关预设；**Hy-Image-3.5** 也可通过 Tencent TokenHub 在中国和国际区域用于图像生成与编辑。(#5136, #5135)

## ⚠️ 范围与安全

- **团队公告和资源通知来自你的团队服务器。** **团队** 标签页以经过清理的 Markdown 显示团队管理员发布的公告——不渲染原始 HTML，外部图片仅通过 HTTPS 加载且不携带来源引用（referrer），链接则以 `noopener noreferrer` 方式打开。通知状态仅在当前团队会话期间保存在内存中；连接到旧版团队服务器的客户端会平稳回退。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#team-announcements-and-resource-notices-come-from-your-team-server)和[数据接收方](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#data-recipients)。(#5134)
- **外部语音和图像服务会收到其处理的内容。** 选择 MiniMax 音色会将旁白文本（或一小段试听示例）发送到所选的中国或全局端点，并可能产生服务商费用；更换区域时绝不会跨区自动重试。**Hy-Image-3.5** 会将生成提示词和源图像发送到 Tencent TokenHub。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#local-first-storage-does-not-prevent-external-disclosure)和[数据接收方](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#data-recipients)。(#5140, #5135)
- **撤销或收窄文件夹授权不会停止正在运行的内核。** 移除共享文件夹访问权限或将其切换为只读，会立即对后续新任务生效，但正在运行的 Notebook 在退出前仍可能保留原有的文件访问权限。请在 Notebook 工具栏的警告提示中，逐个重启处于空闲状态的受影响 Notebook 以应用新权限；重启会清空其实时变量，但保留已保存的文件和结果。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#revoking-a-folder-grant-does-not-stop-running-kernels)和[代码与 Notebook 执行](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#code-and-notebook-execution)。(#5086)
- **生成的 3D 场景在离线环境中运行脚本。** 独立的 3D 场景是一个 HTML 文档，仅运行内联 JavaScript，并且只读取打包进该文档的证据。电子表格和 CSV 输入的大小上限为 8 MiB（XLSX 解压后上限为 32 MiB），预览和最终交付的场景都会强制执行离线策略。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#extensions-and-remote-work-retain-their-granted-authority)和[智能体操作与权限](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#agent-actions-and-permissions)。(#5152)
- **运行时能力检查会在本地执行一次模拟轮次。** 在共享 OpenCode 工作进程、启动外部 CodeBuddy CLI 或委派给 Codex 之前，Open-Science 会通过本地环回模型探测实际的可执行程序，以验证其工具和权限行为；遇到未知的工具形态时会默认拒绝。操作系统路径检查可降低替换竞态风险，但无法使可执行程序的启动成为原子操作。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#a-shared-agent-process-serves-one-project)和[智能体操作与权限](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#agent-actions-and-permissions)。(#5131, #5145, #5148)

## 🚀 新功能

- 消息铃铛新增 **团队** 标签页，为 **公告** 和 **已安装技能** 显示未读角标，并提供直达资源中心新团队技能和共享团队案例的深层链接；对于已安装的团队技能，还会显示更新或 **团队版已下架** 标识，同时完整保留你的本地文件。(#5134)
- 团队连接在服务器短暂中断期间会保持你的会话，不再因瞬时网络错误、超时、限流或 5xx 刷新错误将你登出，并在连接恢复后自动重新同步。(#5134)
- 3D 素材技能会准备固定版本的 JavaScript 工作区，内置 3D 导出、可逆姿态、空间辅助工具和 CC0/MIT 材质预设，可将展品关联到论文段落、视频节点、图表和已保存的 Notebook 输出，并导出为独立的离线 HTML 场景。(#5152)
- **设置 → 模型 → 场景模型 → 语音合成 → 语音服务** 新增适用于 **中国** 和 **全局** 的 **MiniMax** 预设（`speech-2.8-hd` 和 `speech-2.8-turbo`），支持八种语言的精选音色和 **自定义音色 ID**；切换区域时会保留兼容的音色，并清除特定于该区域的凭据和私有音色 ID。(#5140)
- 在 **文献** 参考文献列表中，附件列可直接打开单个 PDF，在有多个 PDF 时显示 **PDF (n)** 选择器，并通过回形针按钮将非 PDF 文件归类为 **表格**、**图片** 和 **其他文件**，同时保留补充材料标记。(#5127)
- 包介绍编辑器可识别拖入或所选文件夹顶层的 `introduction.md` 和 `introduction.html`：若只存在一种格式则自动切换至该格式，若两者同时存在则沿用当前草稿格式，并跳过子文件夹中的介绍文件且给出提示。(#5120)
- **GPT-6.3 Astra** 加入 Vectrust（Chat Completions 和 Responses）、OpenCode Zen（Responses）、OpenRouter 和 Requesty 网关预设，支持图像输入和可配置的推理等级。(#5136)
- 图像服务可通过 Tencent TokenHub（**中国** 或 **国际**）接入 **Hy-Image-3.5**，用于单张图像的生成与编辑，并在下载前将签名的 HTTP 图像链接升级为 HTTPS。(#5135)
- 低内存提示现在提供 **打开算力** 按钮及精简的 CPU 和内存采样信息；在工作区中会打开算力预览，在主页则会打开侧边栏进程监视器。(#5129)

## 🔧 改进

- 撤销共享文件夹或将其切换为 **只读** 会立即保存，不再因正在运行的 Notebook 进程而阻塞；Notebook 工具栏会标记受影响的会话，并可在其空闲时让你 **重启当前 Notebook**。(#5086)
- **立即发送** 保持队列行紧凑，并在必须先完成当前运行时才发送时，短暂显示 **本轮结束后发送**。对于尚未确认送达的消息，保留 **复制消息** 和 **移除** 操作，同时隐藏当前不可用的发送和编辑控件。(#5163)
- 不含附件索引的导入包会在只读输入框中直接显示 **讨论**、**查看回放**、研究影片和 **创建副本以继续**，不再打开空白的导览面板。(#5128)
- 从 `.science` 包预览导入资源时，改用可展开的告警横幅，将刷新、信任、冲突和重试反馈集中在一处。(#5106)
- 流式对话和工具提示减少了主线程 DOM 扫描：用浅层或限定范围的观察器替代了常驻的全文档变更观察器，用于浮层、代码块和图表。(#5061)
- 设置页与移动端连接面板现在共享同一个已确认的远程访问状态；方向键可在共享模式之间切换而不立即激活；剪贴板写入失败时会显示可手动选择的链接。(#5142)
- 研究影片编写仅在所配置的官方提供方明确支持关闭思考模式时，才会重试内容为空的 Claude Messages 响应，从而避免在无法改变请求参数的网关上产生第二次计费请求。(#5147)

## 🐛 问题修复

- 通过 MCP HTTP 建立的 Codex app-server 连接现在按会话 ID 维持独立的会话传输，初始化后的握手和后续工具调用不再因传输通道已关闭而失败。(#5168)
- 如果实时提问请求消失，但持久化问题仍处于待处理状态，输入框会为正在进行的运行恢复问题面板，不再让对话卡在“等待你的回答”状态。(#5169)
- 首次发送期间发生的目录刷新或延迟读取，不再丢失可见回复、在停止或重试时留下重复的空白消息，也不再在会话之间串混草稿和上传文件。(#5151)
- 使用 **立即发送** 发出的排队后续消息，会在接收下一条消息之前先提交到对话分支，避免停止正在运行的任务后出现分支已变更错误。(#5119)
- 在 Windows 上，Notebook 命令行（Shell）命令超时、退出或在清理过程中被停止时，其运行状态、退出码、捕获的输出和文件证据在历史记录与智能体交付中均得以保留。(#5156)
- 在 PDF 中点击链接后返回时，不再恢复过期的滚动位置；已批准的 OpenCode 移交不再继承已取消的发送尝试；打包后的 Mac 应用启动探测改为在文件夹授权追踪就绪后再运行。(#5144)
- 非 ASCII 文件名——例如中文 CSV 或 `.science` 文件名——在上传、预览和包传输过程中均能保留，不再被替换为下划线，并为受影响的旧上传记录提供安全恢复。(#5126)
- 在全选匹配的文献选择状态下，取消勾选半选状态的表头复选框只会移除当前可见的行，其他页面的选中项和排除项保持不变。(#5143)
- PDF 阅读器的当前页码指示器在快速滚动以及页面加载高度改变视口中心位置时，会立即更新。(#5132)
- OpenCode 对话现在可以再次通过常规的桌面端读取审批流程，读取受管技能包内的参考文件，而不相关的受保护路径仍保持拦截。(#5133)
- 抛出异常的 Python 单元在报错后不再触发 Matplotlib 图表的自动渲染；已打开的图表会被关闭，并保留原始错误信息。(#5125)

## 🙏 致谢

- 感谢所有在 [Discord](https://discord.gg/zxQAYjReRv)、[X](https://x.com/aipoch_ai) 和 [Discussions](https://github.com/aipoch/open-science/discussions) 中反馈团队、包、研究影片、文献、智能体和 Windows Notebook 问题的用户。
- 感谢 [@ShuangChenyue](https://github.com/ShuangChenyue) 贡献团队公告、资源事件通知和团队实时同步（[#5134](https://github.com/aipoch/open-science/pull/5134)）。
- 感谢 [@Windy9796](https://github.com/Windy9796) 贡献 MiniMax 研究影片旁白预设，以及 Python 单元执行失败后跳过自动图表截取（[#5140](https://github.com/aipoch/open-science/pull/5140)、[#5125](https://github.com/aipoch/open-science/pull/5125)）。
- 感谢 [@nasus2002](https://github.com/nasus2002) 贡献参考文献列表附件预览，以及保持 PDF 页码指示器同步（[#5127](https://github.com/aipoch/open-science/pull/5127)、[#5132](https://github.com/aipoch/open-science/pull/5132)）。
- 感谢 [@roxi3906](https://github.com/roxi3906) 贡献文件夹介绍导入、无附件包的内联输入框操作、全工作区拖放导入包、Unicode 文件名保留，以及可展开的导入横幅（[#5120](https://github.com/aipoch/open-science/pull/5120)、[#5128](https://github.com/aipoch/open-science/pull/5128)、[#5126](https://github.com/aipoch/open-science/pull/5126)、[#5121](https://github.com/aipoch/open-science/pull/5121)、[#5106](https://github.com/aipoch/open-science/pull/5106)）。
- 感谢 [@guch96](https://github.com/guch96) 贡献持久化排队后续消息，以及不中断运行的文件夹权限变更（[#5119](https://github.com/aipoch/open-science/pull/5119)、[#5086](https://github.com/aipoch/open-science/pull/5086)）。
- 感谢 [@liguohhh](https://github.com/liguohhh) 贡献在目录刷新和重试时保留首条提示词的改进（[#5151](https://github.com/aipoch/open-science/pull/5151)）。
- 感谢 [@BobbyLin7](https://github.com/BobbyLin7) 减少流式输出期间渲染进程的 DOM 观察开销（[#5061](https://github.com/aipoch/open-science/pull/5061)）。
- 感谢 [@cyj1116](https://github.com/cyj1116) 贡献内存压力提示上的“打开算力”操作（[#5129](https://github.com/aipoch/open-science/pull/5129)）。
