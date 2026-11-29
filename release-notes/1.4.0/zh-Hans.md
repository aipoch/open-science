## ✨ 亮点

- **焕然一新的首次运行引导。** 新安装的应用会以一段聚焦的欢迎动画开场，随后引导你连接提供商、按需完成高级设置，并以一次“即可开始探索”的确认收尾。(#4354)
- **在长项目中更快找到会话。** 会话侧边栏新增全部折叠/展开、按最近更新或数字标题排序，以及可独立匹配导入来源与后续会话的标题搜索。(#4787)
- **更快、更强大的 PDF 阅读器。** 用 Cmd/Ctrl+F 搜索你选中的文本——包括跨行换行的短语——密集页面渲染更快，图表与模型管理现在也可通过远程网页访问使用。(#4738, #4751, #4740, #4769)
- **保存的模型目的地可与 Notebook 共享。** 保存一个带远程 HTTP base URL 的已验证自定义提供商后，Agent 与 Notebook 代码均可访问该目的地，并附有明文警告与显式撤销机制。(#4473)

## ⚠️ 范围与安全

- **带远程 HTTP base URL 的自定义提供商现在可延伸至 Notebook 代码。** 保存一个 base URL 为远程 HTTP 的已验证自定义提供商后，Agent 的模型传输与 Notebook 代码将获得对该协议、主机与端口的访问权限——连接表单会警告凭据与模型流量将以明文传输。测试候选连接仅授予该次探测的访问权限；删除提供商或更改其 URL 后，旧目的地会作为普通条目保留，你可在 **Agent 与 Notebook 网络** 下显式移除。请优先使用 HTTPS 端点，并在通过已保存的目的地传输敏感任务前加以检查。参见[数据接收方](https://github.com/aipoch/open-science/blob/v1.4.0/docs/security.md#data-recipients)。(#4473)

## 🚀 新功能

- 首次运行引导围绕欢迎动画重建：连接提供商（提供可行的认证路径）、可选的高级设置（数据位置、Agent 与 Notebook），以及一次“准备就绪”确认——带有受防护的跳过行为，并为所有支持的语言环境提供本地化文案。(#4354)
- 会话侧边栏新增**全部折叠/展开**、**视图选项**（按最近更新从新到旧排序，或按本地化数字标题顺序排序），以及**标题搜索**；导入的来源排在其后续会话之前，可见分组决定前九个会话快捷键。(#4787)
- PDF 阅读器的查找功能可以从**当前选中内容**开始：选中一个词或单行短语并按 Cmd/Ctrl+F，即可在原始 PDF、译文 PDF 或翻译侧边栏中搜索它，并复用现有的匹配高亮与回车跳转行为。(#4738)
- PDF 搜索现在**可以找到跨行换行的短语**，因此原文中被换行符打断的术语依然能够匹配。(#4751)
- 远程网页会话获得 PDF 阅读器的**图表与表格提取以及模型管理**能力——提取、取消、OCR 语言选择与缓存清理——通过相同的桌面控件提供，取消操作限定在发起请求的会话内。(#4769)
- 保存带远程 HTTP base URL 的自定义提供商时，可在严格与宽松网络模式下**将该目的地与 Notebook 代码共享**，与 Agent 的模型传输并行。(#4473)

## 🔧 改进

- 密集 PDF 页面渲染更快，改善了图表密集型论文的滚动与缩放体验。(#4740)
- 会话包传输的 I/O 更少，桌面端导入也更简单。(#4773)
- 会话日志写入改为增量追加实体 ID，降低长会话中的写入开销。(#4630)
- 大型静态图片在发送前会调整尺寸，使附件保持在模型限制之内，无需手动处理。(#4747)

## 🐛 问题修复

- 已发现的 Anthropic 模型重新正确报告其上下文窗口。(#4763)
- Notebook 可靠性：内核在先前的清理仍在等待时也能恢复，评审 Run 保留其执行上下文并记录跟踪拒绝。(#4734, #4746)
- 会话计划优先采用显式决策而非旧的审批状态，因此恢复的会话计划反映你的真实选择。(#4782)
- Codex 在 ACP writer 交接前释放空闲线程，避免 writer 切换卡死。(#4730)
- 远程浏览器上传使用更小的分块，使受限连接下的传输更可靠。(#4776)
- Linux：Secret Service 探测失败现在会给出可操作的详细诊断，Notebook 内存策略保留字面的 cgroup 成员路径。(#4728, #4788)
- Windows：更新提示不再被标题栏遮挡。(#4723)
- CLI 制品请求遵循配置的超时覆盖。(#4722)
- 设置恢复了带动画的更新按钮，研究影片的旁白不再闪现工作进程控制台。(#4732, #4742)

## 🙏 致谢

- 感谢所有在 [Discord](https://discord.gg/zxQAYjReRv)、[X](https://x.com/aipoch_ai) 和 [Discussions](https://github.com/aipoch/open-science/discussions) 中反馈首次引导、PDF 阅读器与 Notebook 问题的用户。
- 感谢 [@roxi3906](https://github.com/roxi3906) 贡献焕然一新的首次运行引导与 Notebook 模型目的地共享（[#4354](https://github.com/aipoch/open-science/pull/4354)、[#4473](https://github.com/aipoch/open-science/pull/4473)）。
- 感谢 [@nasus2002](https://github.com/nasus2002) 贡献基于选中文本的 PDF 搜索与跨行短语匹配（[#4738](https://github.com/aipoch/open-science/pull/4738)、[#4751](https://github.com/aipoch/open-science/pull/4751)）。
- 感谢 [@Windy9796](https://github.com/Windy9796) 贡献更快的密集 PDF 渲染（[#4740](https://github.com/aipoch/open-science/pull/4740)）。
- 感谢 [@fengdwx](https://github.com/fengdwx) 贡献增量式会话日志写入（[#4630](https://github.com/aipoch/open-science/pull/4630)）。
- 感谢 [@cyj1116](https://github.com/cyj1116) 贡献 Windows 更新提示修复与 CLI 超时覆盖（[#4723](https://github.com/aipoch/open-science/pull/4723)、[#4722](https://github.com/aipoch/open-science/pull/4722)）。
- 感谢 [@wen2zhou](https://github.com/wen2zhou) 贡献清理等待期间的 Notebook 内核恢复（[#4734](https://github.com/aipoch/open-science/pull/4734)）。
- 感谢 [@daanveer-tech](https://github.com/daanveer-tech) 贡献 README 基准文档（[#4753](https://github.com/aipoch/open-science/pull/4753)）。
