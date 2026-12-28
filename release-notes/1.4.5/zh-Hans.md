## ✨ 亮点

- **团队共享文献库。** 登录团队即可打开 **团队文献** 文献库：创建并整理共享文献与合集，搜索和筛选内容，并可通过团队回收站恢复已删除的条目。你可以将个人文献库中的题录连同其 PDF 和可选的共享 AI 概览一起共享，也可以把团队题录保存回个人文献库，或将其关联到项目。(#5000)
- **共享期刊数据集与引用样式。** 团队管理员可以向所有成员发布、替换或移除期刊数据集和 CSL 引用样式；成员可以将团队样式或数据集导入到本地文献库。对于 Open-Science 无法使用的已同步样式，系统会在界面中直接标出原因，而不再显示为同步失败。(#5000)
- **为 `.science` 包添加交互式 HTML 介绍。** 你可以选择 Markdown 或 HTML 作为包介绍，在沙箱中编辑或上传包含交互式图表、SVG、CSS 和 JavaScript 的 UTF-8 HTML 文档；也可以打开格式选择器旁的帮助面板，复制提示词，让智能体整理附件并按确切路径建立链接。(#5006, #5093)
- **更清晰地查看导入的包。** 导入的包现在会在对话记录旁打开 **会话包导览**，集中展示介绍、分组附件和资源，并将 **打开对话**、**讨论**、回放、研究影片和 **创建副本以继续** 汇总在一处。在导出编辑器中，你可以拖动附件分类来调整顺序、嵌套分类，或在分类之间移动文件。(#5059, #5092)
- **研究影片支持多语言旁白。** 除了默认的 **本地 Kokoro · 英语** 音色，你还可以在 **设置 → 模型 → 场景模型 → 语音合成** 下接入兼容 Audio Speech 的服务，为英语、中文（普通话）、日语、法语、西班牙语、德语、韩语或俄语选择音色。保存前可先试听，影片还可在双语字幕中同时呈现对话语言与旁白语言的文本。(#5096)
- **在智能体的内置浏览器中打开 Open-Science。** 通过 MCP 连接的智能体现在可以使用短期有效的一次性本地链接，在宿主应用的内置浏览器中打开主页、会话或模型与 Notebook 设置，无需把登录令牌复制到聊天中。(#5079)
- **文献选择更快捷，批量查询更清晰。** Shift+点击可选中当前页面上的一段文献，Ctrl 或 Command+点击可切换单行选中状态，右键点击则可对整组选中项或单篇文献执行操作。批量查询对话框将总体统计与单篇文献的失败情况分开显示，并支持仅重试失败的条目。(#5090, #5112)

## ⚠️ 范围与安全

- **与团队共享会将内容上传到团队服务器。** 共享文献会上传其题录元数据、经过清理的来源链接以及未经修改的原始 PDF 文件——包括嵌入在 PDF 文件本身的批注——以及你选择的共享 AI 概览。你的个人阅读状态、评分、私密笔记和 Open-Science PDF 批注不会上传。团队期刊数据集和引用样式对团队内所有成员可见，且团队文献是桌面端功能。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#sharing-with-a-team-uploads-to-the-team-server)和[数据接收方](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#data-recipients)。(#5000)
- **外部语音服务会收到旁白文本。** 为研究影片选择外部音色时，所配置的服务会接收待朗读的文本，试听音色时也会发送一小段示例文本，并可能产生费用。远程语音服务必须使用 HTTPS（仅本机允许使用 HTTP），且会拒绝重定向，以免旁白文本和 API 密钥被转发到其他主机。之后更换音色不会为已有影片重新生成旁白。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#research-films-present-a-recorded-session)和[数据接收方](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#data-recipients)。(#5096)
- **内置浏览器链接为一次性且短期有效。** 当智能体请求在内置浏览器中打开 Open-Science 时，Core MCP 适配器会检查目标，并在本地环回接口上签发一个 60 秒内有效的一次性链接。兑换该链接后获得的 Web 访问权限仅限于签发它的服务实例，浏览器导航由宿主应用控制。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#the-local-browser-interface-reaches-local-only-workflows)和[桌面端、预览与浏览器访问](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#desktop-previews-and-browser-access)。(#5079)
- **权限变更生效期间采用更严格的配置。** 现在，即使权限配置不同，兼容的 OpenCode 对话也可以共用一个工作进程。在权限变更处于待处理状态时，系统会采用当前配置与请求配置中更严格的一个；若变更被拒绝，则恢复为原配置。受管 OpenCode 文件读取会在放行前核对会话、轮次和调用信息；该检查之后的最终文件打开操作并非原子操作，且并非所有提供方内部的工具调用都会经过桌面端代理。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#a-shared-agent-process-serves-one-project)和[智能体操作与权限](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#agent-actions-and-permissions)。(#5083)
- **HTML 介绍在沙箱中运行，需要更新版本的应用读取。** HTML 介绍的大小上限为 8 MiB，并在隔离预览中运行；导出时只包含你选择的格式。选择 HTML 介绍的包会声明这一要求，因此旧版本的 Open-Science 会提示你更新，而不是直接打开导致内容无法阅读。参见[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#an-imported-session-package-is-material-not-authority)和[版本兼容性](https://github.com/aipoch/open-science/blob/v1.4.5/docs/compatibility.md#public-interfaces)。(#5006, #5087)

## 🚀 新功能

- **团队文献** 文献库支持创建和编辑题录、嵌套的团队合集、批量选择、将条目移入 **团队回收站** 并恢复，以及永久删除。**共享到团队文献库** 会按标识符匹配，你可以补全现有团队条目的缺失字段、保留独立条目，或在核对冲突后用你的修改覆盖。(#5000)
- 共享个人题录时可一并包含其 PDF 和补充附件，系统会按文件内容去除重复文件。你还可以将团队题录保存到个人文献库、关联到本地项目，并将本地补全的题录字段同步回对应的团队条目，且不会更改你的私人阅读信息。(#5000)
- 团队管理员可以发布、替换和删除团队期刊数据集及 CSL 引用样式；成员可选择 **导入到本地** 进行复制。依赖其他样式或缺少引文、参考文献部分的样式会在内联提示中列出，让你了解其不可用的原因。(#5000)
- 包介绍编辑器提供 Markdown/HTML 格式选择器。导出时只包含所选的介绍；支持编辑或从本地文件替换最大 8 MiB 的 UTF-8 HTML 文档，输入 `@` 可从包附件中插入链接或图片。超过该大小的已保存 HTML 介绍仍可下载，也可以继续转发或分叉。(#5006)
- 介绍格式选择器旁的问号帮助面板可复制包含当前附件路径的提示词，让智能体能够直接对文件进行分组并撰写 Markdown 或 HTML 介绍，无需猜测链接目标。(#5093)
- 在包导出编辑器中，可以拖动附件分类在同一分类分支内调整顺序，最多嵌套四层，将一个分支的全部文件移入另一分类，或 **展开全部文件**。(#5059)
- 打开导入的 `.science` 包时，中央面板会显示包介绍，右侧显示 **会话包导览**，列出包内文件和资源及其安装状态。新的附件链接在中央面板打开；如果某个文件已在面板中打开，则会直接切换到该位置。(#5092)
- **设置 → 模型 → 场景模型 → 语音合成 → 语音服务** 支持填写兼容 Audio Speech 的基础 URL（不含语音接口路径）、可选的 API 密钥，以及多组模型、音色 ID 和语音语言配置。**试听** 可在保存前播放示例，所选音色会应用于全部三个研究影片播放器中的新影片。(#5096)
- 研究影片在编写剧本时会检测对话的主要语言，并在双语字幕中将其与旁白语言配对——对话语言显示在旁白文本上方；若两者一致，则只显示旁白。如果翻译在一次修正后仍未完成，影片会保留旁白及其对应的字幕。(#5096)
- Core MCP 提供 `open_in_builtin_browser` 工具，可打开主页、项目会话、**模型** 设置和 **Notebook 运行时**。对于 Codex Desktop、Doubao Work 等带有内置浏览器的宿主应用，可直接在当前位置打开本地界面；其他宿主应用则沿用系统浏览器流程。(#5079)
- 在文献表格中，Shift+点击复选框或行可按显示顺序选中一段文献，Ctrl 或 Command+点击可切换单行选中状态，右键点击行可打开右键菜单，查看选中数量、复制标题、DOI 或格式化题录，或执行导出操作。按 Escape 会先关闭菜单，再次按下则清空选中项。(#5090)

## 🔧 改进

- 批量查询对话框会显示简洁的结果摘要，列出总数、待审阅、已完成、已跳过、待处理和失败的文献数量。即使其他来源失败，可用的 PDF 候选文献仍可继续审阅；不可用来源的详情会折叠收起；**重试** 仅重新查询符合条件的失败文献，**重新检索** 则调整为次要操作。(#5112)
- 设置、预览、对话和文献中的上下文指引、可恢复错误和启动阻碍提示，现在统一采用一致的告警布局，将主要恢复操作放在首位，技术细节则保持折叠。(#5027)
- 提示词中的内联图片现在按像素面积估算词元，而不再按 Base64 文本长度计算，因此包含多张图片的消息不再在请求发送前被误判为超出词元预算。请求的字节大小则单独按协议上限统计。(#5107)
- 从特定文件上传发起的任务或消息现在会记录其使用的确切上传版本。即使之后上传了该文件的新版本，**重试**、编辑后重新发送以及消息预览仍会继续使用该版本。(#5094)
- 继承模型和固定模型的 CodeBuddy 审阅者现在在独立进程中运行，不再与当前对话争抢资源，并会在会话工具就绪后再启动。登录后会从已登录账号刷新 CodeBuddy 模型列表，而不再复用登录前的缓存。(#5103, #5111)
- CodeBuddy 智能体现在可以通过资源中心中的 **自定义** 调用共享 Notebook 服务来创建、编辑和发布技能。(#5113)
- 分叉导入的 `.science` 包后，每一轮都会告知智能体包内附件的名称，因此它不再把空的项目上传列表误认为空包。(#5089)

## 🐛 问题修复

- 更改对话的权限配置现在会同步到提供方、待处理的 Notebook 请求以及正在启动的委派任务；变更待处理期间会执行更严格的配置，并针对父对话重新核对委派的批准请求。(#5083)
- 较早的团队请求延迟返回的身份验证失败，不再导致已刷新的连接被登出。关闭委派的提问卡片不再覆盖另一窗口中保存的答案，在两个窗口中编辑同一条书签备注也不会再静默覆盖较新的文本。(#5080)
- 分叉导入的会话会保留其继承的网络调研内容——搜索记录、关联来源、提供方摘录和抓取的文本——因此再次分叉时仍会携带这些证据。(#5067)
- Windows PowerShell 单元超时后，清理其命令行进程不再阻塞任何项目中新的 Python 或 R 内核；重启报告成功之前，系统会留出时间让监督进程确认其内部进程组已退出。(#5104, #5110)
- 选择智能体无法提供的模型或未安装的智能体时，现在会引导你前往对话的模型选择器或 **智能体** 设置，并提供恢复指引，而不再只显示 **报告错误**。(#5108)
- 即使服务器返回 HTTP 错误状态，来源预览现在也会显示网页内容，因此出版商的人机验证表单仍可正常使用；PDF 文档也会在内置 PDF 查看器中打开，而不再显示空白面板。(#5109)
- 对于 Codex 订阅的网页抓取调用，现在会接受为未使用字段传入空占位值的请求，而不再在抓取网页之前因校验失败而中止。(#5100)
- 格式错误的 Pinggy Pro 令牌会在存储或使用前被拒绝；登录参数现在单独传递，因此无法干扰 SSH 对隧道目标地址的解析。(#5101)
- 返回项目时会恢复已保存的预览标签页，并收回已折叠面板留下的宽度；**Cmd/Ctrl+W** 现在会关闭当前聚焦的对话标签页，不再将其跳过。(#5085)

## 🙏 致谢

- 感谢所有在 [Discord](https://discord.gg/zxQAYjReRv)、[X](https://x.com/aipoch_ai) 和 [Discussions](https://github.com/aipoch/open-science/discussions) 中反馈文献、包、研究影片、智能体和 Windows Notebook 问题的用户。
- 感谢 [@ShuangChenyue](https://github.com/ShuangChenyue) 贡献团队文献库、个人到团队的共享与同步，以及共享期刊数据集和引用样式（[#5000](https://github.com/aipoch/open-science/pull/5000)）。
- 感谢 [@bobo-xxx](https://github.com/bobo-xxx) 贡献在宿主应用的内置浏览器中打开 Open-Science 的功能（[#5079](https://github.com/aipoch/open-science/pull/5079)）。
- 感谢 [@Windy9796](https://github.com/Windy9796) 贡献可配置的语音服务和多语言研究影片旁白（[#5096](https://github.com/aipoch/open-science/pull/5096)）。
- 感谢 [@roxi3906](https://github.com/roxi3906) 贡献 HTML 包介绍、可拖动的附件分类、导入包的工作区导览和附件提示词助手，以及在分叉间保留网络证据、恢复已保存面板和统一恢复告警样式（[#5006](https://github.com/aipoch/open-science/pull/5006)、[#5059](https://github.com/aipoch/open-science/pull/5059)、[#5092](https://github.com/aipoch/open-science/pull/5092)、[#5093](https://github.com/aipoch/open-science/pull/5093)、[#5067](https://github.com/aipoch/open-science/pull/5067)、[#5085](https://github.com/aipoch/open-science/pull/5085)、[#5087](https://github.com/aipoch/open-science/pull/5087)、[#5027](https://github.com/aipoch/open-science/pull/5027)）。
- 感谢 [@nasus2002](https://github.com/nasus2002) 贡献文献中的范围选择与感知选中状态的行操作，以及更清晰的批量查询结果和重试功能（[#5090](https://github.com/aipoch/open-science/pull/5090)、[#5112](https://github.com/aipoch/open-science/pull/5112)）。
- 感谢 [@wen2zhou](https://github.com/wen2zhou) 贡献保留确切上传版本、按像素面积估算图片词元、网页抓取中的空占位值支持，以及在清理命令行进程时保持 Windows 内核响应（[#5094](https://github.com/aipoch/open-science/pull/5094)、[#5107](https://github.com/aipoch/open-science/pull/5107)、[#5100](https://github.com/aipoch/open-science/pull/5100)、[#5104](https://github.com/aipoch/open-science/pull/5104)、[#5110](https://github.com/aipoch/open-science/pull/5110)）。
- 感谢 [@liguohhh](https://github.com/liguohhh) 贡献向智能体告知分叉包内附件名称的改进（[#5089](https://github.com/aipoch/open-science/pull/5089)）。
