# 共享 Alert 组件重构草案

建议将 renderer 的 `Notice` 实现改名为 `Alert`，把 `ErrorNotice`、`InlineNotice` 的调用逐步迁到同一入口。调用方用 `level` 描述发生了什么，用 `variant` 选择它在页面里的样子，用 `onDismiss` 接收关闭请求。

本稿已通过设计评审。组件用法见 [组件指南](components.md#alert)。

## 变体与视觉

| `variant` | 适用位置 | 外观与交互 |
| --- | --- | --- |
| `inline` | 表单、设置项、已有面板内部 | 无底色、无外框。16px 状态图标与首行对齐，正文换行后与文字起点对齐。关闭按钮占独立位置，窄容器中操作移到正文下方。 |
| `card`（默认） | 加载失败的预览、需要重试的区域、浮动恢复卡 | 嵌入和浮动卡均采用无边框、无阴影的填色卡面，内边距为 16px。带详情时，按钮栏位于摘要下方。 |
| `page` | 数据库或初始设置阻止应用启动 | 保留居中的品牌图形、受限列宽和一级标题。恢复操作及必要的恢复说明始终可见，技术详情通过操作后的文字按钮展开。由启动流程决定何时离开该页。 |

`level` 沿用已有的 `info | success | warning | error`。四级分别使用信息、勾选、三角警告、圆形错误图标，信息卡使用浅蓝色填充，成功卡使用浅绿色，警告卡使用琥珀色，错误卡使用浅玫红色。深色主题使用同色系的深色底和明亮图标。长正文使用中性文字色。可重试的失败也可以是 `error`，级别由调用方根据实际后果选择。

卡面按主题统一感知明度与色度。原型采用 OKLCH，浅色主题取 `L=94.5%、C=0.023`，深色主题取 `L=30%、C=0.036`；同一主题仅改变色相。各卡片使用实色填充，使背景叠加不会改变视觉分量。这组参数是本稿的校准值。项目规范要求语义前景与底色随主题配对，正文使用中性色；本稿将浅蓝信息色限定在 Alert 展示层。评审时用相同尺寸的并排色样比较四种底色，再切换到实际卡片检查正文与操作的可读性。

操作栏从左到右排列：第一个业务操作使用实心主色按钮，有次要操作时紧随其后，最后是「详情」文字按钮。宽度足够时同排，极窄空间按相同顺序自然换行。展开后按钮显示「收起详情」，按钮栏下方单独显示可选中、可换行的诊断文字。详情区域使用中性浅灰填充，深色主题使用相应的中性灰。键盘焦点留在详情按钮，通过 `aria-expanded` 和 `aria-controls` 关联详情区。

顶部 Toast 有详情时复用 `card`，仅有短消息时沿用单行胶囊，优先为操作和关闭键留空间。顶部、右下角、页面内属于宿主的位置策略。字段校验继续和输入框关联，破坏性确认继续使用 `AlertDialog`。

## 入参

| 新入参 | 约定 |
| --- | --- |
| `variant`、`level` | 单值替代 `inline/fullPage` 布尔组合及颜色 `tone`。新入口默认 `card/info`。 |
| `title?`、`description?` | 标题为已翻译字符串，描述支持文字和非交互富文本。提供至少一项可读摘要。独立操作、诊断和业务扩展内容放在摘要之外。 |
| `role?` | 仅作用于摘要。普通静态提示可省略或用 `note`，动态结果用 `status`，需要立即获知的失败用 `alert`。调用方决定播报时机。 |
| `actions?: { primary?, secondary? }` | 两项复用同一个 `AlertAction` 类型，包含 `label`、`onClick`、可选的 `loading`、`disabled`、`description`、按钮样式及测试标识。主操作居首并使用主色填充，带说明的恢复选项保留原有阅读顺序与 `aria-describedby`。 |
| `diagnostics?` | 示例中的技术详情用 `{ mode: 'disclosure', label, text }`，默认收起；业务明确要求常显时用 `{ mode: 'visible', text }`。编辑器需要复制或导出时复用 `AlertDiagnostics` 组合组件。 |
| `children?` | 摘要之外的自定义内容，例如冲突版本预览、诊断工具或其他条目。原 `content` 中的摘要迁到 `description`，交互内容迁到这里。启动页的 `help`、`issueLink` 在过渡期保留，由启动页组合等价内容后移除。 |
| `onDismiss?`、`dismissLabel?` | 提供回调时显示关闭按钮；使用已有翻译作为默认无障碍名称，调用方可传入更具体的已翻译名称。关闭图标使用共享按钮、Tooltip 和可见的键盘焦点。 |

保留现有调用使用的图标覆盖、容器样式、可访问属性和测试定位能力。例如，入门向导中的失败可写成：

```tsx
<Alert
  variant="inline"
  level="warning"
  role="alert"
  description={failure.summary}
  diagnostics={{ mode: 'disclosure', label: t('Error details'), text: failure.details }}
  actions={{ primary: retry }}
  onDismiss={onDismiss}
  dismissLabel={t('Dismiss')}
/>
```

## 关闭回调

建议统一签名为 `onDismiss(reason: 'user' | 'timeout'): void`。

- 点击关闭按钮、用 Enter 或 Space 激活该按钮，都只发出一次 `'user'`。基础 Alert 采用受控显示，由宿主卸载或更新当前条目。多个条目共存时，宿主用闭包绑定当前条目的 ID。
- 只有已经支持自动消失的宿主会发出 `'timeout'`。宿主继续管理倒计时、悬停与焦点暂停、Undo 截止时间，以及手动关闭与超时同刻发生时的去重。常驻卡片没有计时器。
- 重试、撤销、问题反馈分别调用自己的操作回调。业务恢复、导航或父组件卸载可直接移除 Alert，无须合成关闭事件。重试进行中锁定重试键，可关闭的浮层仍允许关闭。
- 浮动错误必须有关闭入口。对于原先内部记录关闭状态的恢复组件，状态继续留在该业务宿主。关闭相同故障后刷新仍保持隐藏，发生新的故障后按现有规则重新显示。会话写入限制、恢复入口和待确认操作均由原业务维护。

## 迁移顺序

1. 在 `components/ui/alert.tsx` 建立唯一渲染实现，让旧入口临时适配它。旧 `ErrorNotice` 按“显式 level → 显式 tone → warning”解析，`teal/amber/red` 分别映射到 `info/warning/error`。旧 `Notice` 默认 `info`；旧 `InlineNotice` 继承 `ErrorNotice` 的默认级别并默认 `role="note"`。旧组合同时传入 `fullPage` 和 `inline` 时按原有优先级选 `page`。
2. 先迁移入门向导、设置区域、预览失败和启动页；逐项核对 `dismissButton.onClick → onDismiss`、按钮说明、诊断初始状态及翻译。调用方省略过旧默认值时，把原级别显式写入新调用。
3. 再迁移浮动恢复卡、Toast 和 Composer。`SessionPersistenceAlert.inline` 控制外层摆放，迁移后嵌入与浮动都可以使用 `card`。Composer 的摘要、诊断和操作逐项迁移，避免重复播报。Toast 的层级、计时及模态窗口后的交互限制由原宿主管理。
4. 检查生产引用、测试夹具、类型导入以及依赖旧 data 属性的选择器，全部迁移后移除展示层旧入口。同步更新组件指南、设计规范与错误展示清单。业务事件、存储模型及 Composer 队列中的 `Notice` 名称按其领域含义保留。本次为 renderer 内部展示调整，无新增 CLI/MCP 能力。

## 验收

- 用组件测试覆盖三级布局、四个语义级别、旧入口默认值、无回调时隐藏关闭键、点击及键盘关闭一次、重试独立于关闭。用宿主测试验证手动关闭与超时竞争、相同故障刷新、不同故障重新出现及关闭后的写入限制。
- 复用 `e2e/browser/notice-styles.spec.ts`、`error-surfaces.spec.ts` 检查浅色和深色、窄容器、长翻译、按级别填色的无边框、无阴影卡面、主按钮与文字按钮的排列、展开区位于按钮栏下方及关闭键可达。用 `composer-notices.spec.ts` 检查诊断与摘要的播报边界，用 `storage-alert-layer.spec.ts` 检查模态窗口遮挡与恢复操作。
- 通过 renderer 类型检查和现有本地化校验；若需要新增可见文案，补齐八种语言。以上为实施阶段的验收条件。
