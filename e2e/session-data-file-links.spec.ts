import { expect } from '@playwright/test'
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { test } from './fixtures/electron-app'
import { createProject, openProjectSession } from './certification/helpers'
import { NotebookRunRepository, getNotebookDataRoot } from '../src/main/notebook/repository'
import { createRootNotebookLane } from '../src/main/notebook/lane-identity'
import type { PersistedChatSession } from '../src/shared/session-persistence'
import { createProjectDbClient } from '../src/main/projects/prisma-client'

test.use({ windowMode: 'normal' })

test('edits Notebook manuscripts in the sidebar without modifying the original files', async ({
  app
}, testInfo) => {
  test.skip(
    Boolean(process.env.OPEN_SCIENCE_E2E_EXECUTABLE),
    'The native shell probe is installed by the source Electron fixture preload.'
  )
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  const projectName = 'Notebook reports'
  const projectId = await createProject(page, projectName)
  const sessionId = 'local-report-links'
  // Use the active data root: the isolated profile can relocate it independently of config storage.
  const { dataRoot } = await page.evaluate(() => window.api.storage.getStatus())
  const notebook = new NotebookRunRepository(dataRoot)
  await notebook.loadOrCreate({
    projectId,
    sessionId,
    workspaceCwd: '',
    lane: createRootNotebookLane(projectId, sessionId, `root-frame-${sessionId}`)
  })
  const directory = getNotebookDataRoot(dataRoot, projectId, sessionId)
  await mkdir(directory, { recursive: true })
  const wordName = '研究报告.docx'
  const markdownName = '分析摘要.md'
  const externalPath = testInfo.outputPath('采样记录.csv')
  await mkdir(dirname(externalPath), { recursive: true })
  await writeFile(externalPath, 'External document')
  const wordPath = join(directory, wordName)
  const markdownPath = join(directory, markdownName)
  await copyFile(resolve('test/fixtures/docx-report.docx'), wordPath)
  // A genuinely overflowing manuscript lets the same selection leave and re-enter the sidebar.
  const source =
    [
      '预览测试成功',
      'Geometry',
      '- [ ] Parent task\n- [x] Child task',
      '| Item | Value |\n| --- | --- |\n| Sample | 42 |',
      ...Array.from({ length: 48 }, (_, i) => `观察 ${i + 1}`)
    ].join('\n\n') + '\n'
  await writeFile(markdownPath, source, 'utf8')
  const session: PersistedChatSession = {
    id: sessionId,
    projectId,
    title: '查看分析结果',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'report-answer',
        role: 'agent',
        // Exercise native drive/backslash paths on Windows and POSIX paths elsewhere. Angle
        // brackets preserve spaces in OS temp directories; the second link exercises file URIs.
        content: `本次分析的文件如下。\n\n- [${wordName}](<${wordPath}>)\n- [${markdownName}](${pathToFileURL(markdownPath).href})\n\n原始数据见[采样记录.csv](${pathToFileURL(externalPath).href})。`,
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 2
      }
    ]
  }
  const priorNativeProbe = process.env.OPEN_SCIENCE_E2E_NATIVE_FILE_REVEAL_PROBE
  process.env.OPEN_SCIENCE_E2E_NATIVE_FILE_REVEAL_PROBE = '1'
  try {
    page = await app.restartWithSessionFixture(session)
  } finally {
    if (priorNativeProbe === undefined) delete process.env.OPEN_SCIENCE_E2E_NATIVE_FILE_REVEAL_PROBE
    else process.env.OPEN_SCIENCE_E2E_NATIVE_FILE_REVEAL_PROBE = priorNativeProbe
  }
  await openProjectSession(page, projectName, session.title)
  const links = page.locator('[data-session-data-file-link]')
  await expect(links).toHaveCount(3)
  const client = createProjectDbClient(dirname(dataRoot))
  const native = await app.observeNativeFileReveal()
  const uploadCount = (): Promise<number> => client.uploadFile.count({ where: { projectId } })
  try {
    await links.filter({ hasText: '采样记录.csv' }).click()
    await expect.poll(() => native.evaluate((probe) => probe.opened)).toEqual([externalPath])
    await links
      .filter({ hasText: '采样记录.csv' })
      .locator('..')
      .getByRole('button', { name: 'Show in folder' })
      .click()
    await expect.poll(() => native.evaluate((probe) => probe.revealed)).toEqual([externalPath])
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await page.screenshot({ path: testInfo.outputPath('01-links.png') })
    await links.filter({ hasText: wordName }).click()
    const wordEditor = page.getByRole('textbox', { name: wordName, exact: true })
    await expect(wordEditor).toContainText('神经信号研究报告')
    await page.getByRole('button', { name: '查看原文件预览', exact: true }).click()
    const office = page.frameLocator('iframe[data-office-preview-frame]')
    // Assert real rendered document text, rather than only a ready host or successful import.
    await expect(office.locator('section.docx').first()).toBeVisible({ timeout: 90_000 })
    await expect(office.getByText('神经信号研究报告', { exact: true })).toBeVisible()
    await expect(
      office.getByText('本样例覆盖中文、长文本、表格、标题和列表的组合排版。', { exact: true })
    ).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('02-preview.png') })

    await unlink(externalPath)
    const missing = links.filter({ hasText: '采样记录.csv' })
    const paragraph = missing.locator('xpath=ancestor::p[1]')
    const feedback = paragraph.getByRole('status')
    await missing.click()
    await expect(feedback).toHaveText('无法打开此文件。')
    await page.screenshot({ path: testInfo.outputPath('03-missing.png') })
    await expect(feedback).toBeEmpty({ timeout: 7000 })
    await paragraph.getByRole('button', { name: '在文件夹中显示' }).click()
    await expect(feedback).toHaveText('无法打开该文件夹。')
    await page.screenshot({ path: testInfo.outputPath('04-folder.png') })
    await writeFile(externalPath, 'Restored document')
    await missing.click()
    await expect(feedback).toBeEmpty({ timeout: 2000 })
    await links.filter({ hasText: markdownName }).click()
    await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)
    const editor = page.getByRole('textbox', { name: markdownName, exact: true })
    await expect(editor).toContainText('预览测试成功')
    const fileHeader = page
      .getByTestId('preview-card-header')
      .filter({ has: page.getByRole('button', { name: '查看原文件预览' }) })
    await expect(fileHeader).toBeVisible()
    await expect(page.getByRole('button', { name: '另存为 Markdown 副本' })).toHaveCount(0)
    await expect(editor.getByRole('cell', { name: '42', exact: true })).toBeVisible()
    const toolbar = page.getByRole('toolbar', { name: '文字格式', exact: true })
    const placeholder = page.locator('.ms-editor-placeholder')
    const scroll = page.locator('.ms-editor-scroll:visible')
    const firstLine = editor.getByText('预览测试成功', { exact: true })
    const selection = (): Promise<string> =>
      page.evaluate(() => window.getSelection()?.toString() ?? '')
    const expectAnchoredToolbar = async (): Promise<void> => {
      await expect(toolbar).toBeVisible()
      await expect(async () => {
        const port = (await scroll.boundingBox())!
        const bar = (await toolbar.boundingBox())!
        const text = await page.evaluate(() =>
          getSelection()!.getRangeAt(0).getBoundingClientRect().toJSON()
        )
        // Allow subpixel rounding, not clipping, overlap, or a toolbar parked at the header.
        expect(bar.x).toBeGreaterThanOrEqual(port.x - 1)
        expect(bar.y).toBeGreaterThanOrEqual(port.y - 1)
        expect(bar.x + bar.width).toBeLessThanOrEqual(port.x + port.width + 1)
        expect(bar.y + bar.height).toBeLessThanOrEqual(port.y + port.height + 1)
        expect(bar.x).toBeLessThan(text.right)
        expect(bar.x + bar.width).toBeGreaterThan(text.left)
        const gap = Math.max(bar.y - text.bottom, text.top - (bar.y + bar.height))
        expect(gap).toBeGreaterThanOrEqual(-1)
        expect(gap).toBeLessThan(24)
      }).toPass({ timeout: 5000 })
    }

    await app.setMainWindowSizeAndViewport(1280, 800)
    await expect(toolbar).toBeHidden()
    await expect(placeholder).toBeHidden()
    // A double click near the start of this paragraph selects the word, not the paragraph box.
    const word = editor.getByText('Geometry', { exact: true })
    await word.dblclick({ position: { x: 8, y: 10 } })
    await expect.poll(selection).toBe('Geometry')
    await expectAnchoredToolbar()
    const wide = (await scroll.boundingBox())!.width
    await app.setMainWindowSizeAndViewport(1100, 800)
    await expect.poll(async () => (await scroll.boundingBox())!.width).toBeLessThan(wide - 10)
    await expectAnchoredToolbar()
    await page.screenshot({ path: testInfo.outputPath('05-selection-in-sidebar.png') })
    await scroll.evaluate((port) => port.scrollTo(0, port.scrollHeight))
    await expect(word).not.toBeInViewport()
    await expect(toolbar).toBeHidden()
    await scroll.evaluate((port) => port.scrollTo(0, 0))
    await expectAnchoredToolbar()
    await editor.dispatchEvent('compositionstart')
    await expect(toolbar).toBeHidden()
    await editor.dispatchEvent('compositionend')
    await expectAnchoredToolbar()
    await toolbar.getByRole('button', { name: '斜体', exact: true }).click()
    await expect.poll(selection).toBe('Geometry')
    const format = toolbar.getByRole('button', { name: '块样式' })
    await format.click()
    await page.screenshot({ path: testInfo.outputPath('07-format-menu.png') })
    await toolbar.getByRole('menuitemradio', { name: '任务列表' }).click()
    const task = editor.getByRole('listitem').filter({ hasText: 'Geometry' })
    await expect(task.getByRole('checkbox')).toBeVisible()
    await task.getByRole('checkbox').check()
    await expect(task.getByRole('checkbox')).toBeChecked()
    await task.getByText('Geometry', { exact: true }).dblclick()
    await format.click()
    await expect(toolbar.getByRole('menuitemradio', { name: '任务列表' })).toBeChecked()
    await toolbar.getByRole('menuitemradio', { name: '有序列表' }).click()
    await format.click()
    await expect(toolbar.getByRole('menuitemradio', { name: '有序列表' })).toBeChecked()
    await toolbar.getByRole('menuitemradio', { name: '正文' }).click()
    await toolbar.getByRole('button', { name: '下划线', exact: true }).click()
    await expect(toolbar.getByRole('button', { name: '下划线' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await toolbar.getByRole('button', { name: '链接', exact: true }).click()
    const linkDialog = page.getByRole('dialog', { name: '链接', exact: true })
    await expect(toolbar).toBeHidden()
    await linkDialog.getByRole('textbox', { name: 'URL' }).fill('not a link')
    await expect(linkDialog.getByRole('button', { name: '确定' })).toBeDisabled()
    await page.screenshot({ path: testInfo.outputPath('08-link-dialog.png') })
    await linkDialog.getByRole('textbox', { name: 'URL' }).fill('https://example.test/reference')
    await linkDialog.getByRole('button', { name: '确定' }).click()
    const linked = editor.locator('[data-markdown-link]').filter({ hasText: 'Geometry' })
    await expect(linked).toHaveAttribute('data-markdown-link', 'https://example.test/reference')
    await editor.press('ArrowRight')
    await linked.hover()
    const hoverCard = page.getByRole('group', { name: '链接', exact: true })
    await expect(hoverCard).toContainText('https://example.test/reference')
    await page.screenshot({ path: testInfo.outputPath('11-link-hover.png') })
    await hoverCard.getByRole('button', { name: '编辑链接' }).click()
    await expect(linkDialog.getByRole('textbox')).toHaveValue('https://example.test/reference')
    await linkDialog.getByRole('textbox').fill('https://example.test/updated')
    await linkDialog.getByRole('button', { name: '确定' }).click()
    await expect(linked).toHaveAttribute('data-markdown-link', 'https://example.test/updated')
    await editor.press('ArrowRight')
    await linked.hover()
    await hoverCard.getByRole('button', { name: '移除链接' }).click()
    await expect(linked).toHaveCount(0)
    await editor.press('ControlOrMeta+z')
    await expect(linked).toHaveAttribute('data-markdown-link', 'https://example.test/updated')
    await linked.dblclick()

    await toolbar.getByRole('button', { name: '文字和背景颜色' }).click()
    await page.screenshot({ path: testInfo.outputPath('10-color-panel.png') })
    await toolbar
      .getByRole('group', { name: '文字颜色', exact: true })
      .getByRole('button', { name: '蓝色' })
      .click()
    await expect
      .poll(() => page.evaluate(() => document.queryCommandValue('foreColor')))
      .toBe('rgb(55, 118, 201)')
    await toolbar.getByRole('button', { name: '对齐和缩进' }).click()
    await page.screenshot({ path: testInfo.outputPath('09-alignment-menu.png') })
    await toolbar.getByRole('menuitemradio', { name: '居中对齐' }).click()
    await expect
      .poll(() => page.evaluate(() => document.queryCommandState('justifyCenter')))
      .toBe(true)
    await toolbar.getByRole('button', { name: '文字和背景颜色' }).click()
    await toolbar
      .getByRole('group', { name: '背景颜色', exact: true })
      .getByRole('button', { name: '绿色', exact: true })
      .click()
    await expect(
      editor.locator('[style*="background-color"]').filter({ hasText: 'Geometry' }).last()
    ).toHaveCSS('background-color', 'rgb(173, 227, 201)')
    await toolbar.getByRole('button', { name: '对齐和缩进' }).click()
    await toolbar.getByRole('menuitem', { name: '增加缩进' }).click()
    await expect(
      editor.locator('[data-manuscript-indent]').filter({ hasText: 'Geometry' })
    ).toHaveCount(1)
    await toolbar.getByRole('button', { name: '对齐和缩进' }).click()
    await toolbar.getByRole('menuitem', { name: '减少缩进' }).click()
    await expect(
      editor.locator('[data-manuscript-indent]').filter({ hasText: 'Geometry' })
    ).toHaveCount(0)
    const childTask = editor.getByText('Child task', { exact: true })
    await childTask.click({ position: { x: 6, y: 8 } })
    await expect(editor).toBeFocused()
    await expect
      .poll(() =>
        page.evaluate(() => getSelection()?.anchorNode?.parentElement?.closest('li')?.textContent)
      )
      .toBe('Child task')
    await page.keyboard.press('Tab')
    await expect(
      editor.locator('li li').filter({ hasText: 'Child task' }).getByRole('checkbox')
    ).toBeChecked()
    await editor.press('Shift+Tab')
    await expect(editor.locator('li li').filter({ hasText: 'Child task' })).toHaveCount(0)
    await linked.dblclick()
    await toolbar.getByRole('button', { name: '发送到对话' }).click()
    const composer = page.getByRole('textbox', { name: '输入任何内容' })
    await expect(composer).toBeFocused()
    await expect(composer).not.toContainText('Geometry')
    const quotes = page.getByTestId('annotation-draft-list')
    await expect(quotes.locator('[data-annotation-quote]')).toHaveText('Geometry')
    await page.screenshot({ path: testInfo.outputPath('12-attached-quote.png') })
    await quotes.getByRole('button', { name: '移除标注' }).click()
    await expect(quotes).toBeHidden()
    const title = fileHeader.getByTestId('local-file-path')
    await title.dblclick({ position: { x: 8, y: 8 } })
    await expect(toolbar).toBeHidden()

    // Select the first line with the keyboard. Tabbing into the toolbar must preserve the range
    // so that Enter on Bold formats the manuscript rather than acting on a lost caret.
    await firstLine.click() // the paragraph's center is in the whitespace after the text
    await expect(editor).toBeFocused()
    await expect(toolbar).toBeHidden()
    await expect(placeholder).toBeHidden()
    for (let i = 0; i < '预览测试成功'.length; i++) await page.keyboard.press('Shift+ArrowLeft')
    await expect.poll(selection).toBe('预览测试成功')
    await expectAnchoredToolbar()
    await expect(editor).toHaveCSS('outline-width', '0px')
    await expect(editor).toHaveCSS('border-top-width', '0px')
    const bold = toolbar.getByRole('button', { name: '粗体', exact: true })
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab')
      await expect(toolbar.locator(':focus')).toHaveCount(1)
      if (await bold.evaluate((button) => button === document.activeElement)) break
    }
    await expect(bold).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(editor).toBeFocused()
    await editor.press('ArrowRight')
    await expect(toolbar).toBeHidden()
    await editor.press('Enter')
    const hint = '输入 / 插入块'
    await expect(placeholder).toBeVisible()
    await expect(placeholder).toHaveText(hint)
    const blank = editor.locator('p, div').filter({ hasText: /^$/ }).first()
    const line = (await blank.boundingBox())!
    const hintBox = (await placeholder.boundingBox())!
    expect(hintBox.y + hintBox.height / 2).toBeGreaterThanOrEqual(line.y)
    expect(hintBox.y + hintBox.height / 2).toBeLessThanOrEqual(line.y + line.height)
    await title.click()
    await expect(placeholder).toBeHidden()
    await blank.click()
    await expect(placeholder).toBeVisible()
    await expect(editor.locator('strong, b').filter({ hasText: '预览测试成功' })).toHaveCount(1)
    await expect(editor.locator('em, i').filter({ hasText: 'Geometry' })).toHaveCount(1)
    await expect(editor).not.toContainText(hint)
    // The slash palette must keep the editing caret while its keyboard selection changes.
    await editor.press('/')
    await expect(placeholder).toBeHidden()
    await expect(page.getByRole('listbox', { name: '块命令' })).toBeVisible()
    await editor.press('ArrowDown')
    await editor.press('Enter')
    await page.keyboard.insertText('研究方法')
    await expect(editor.getByRole('heading', { name: '研究方法', level: 1 })).toBeVisible()
    await editor.press('Enter')
    await page.keyboard.type('## Methods')
    await expect(editor.getByRole('heading', { name: 'Methods', level: 2 })).toBeVisible()
    await editor.press('Enter')
    await page.keyboard.type('**Result**')
    await expect(editor.locator('strong, b').filter({ hasText: 'Result' })).toBeVisible()
    await editor.press('End')
    await editor.press('Enter')
    await page.keyboard.type('| A | B |')
    await editor.press('Enter')
    await page.keyboard.type('| :--- | ---: |')
    await editor.press('Enter')
    await expect(editor.getByRole('columnheader', { name: 'A', exact: true })).toBeVisible()
    await page.keyboard.type('Data')
    await expect(editor.getByRole('cell', { name: 'Data', exact: true })).toBeVisible()
    // Move an imported table as one block without changing its cells, then undo the move.
    const imported = editor
      .getByRole('table')
      .filter({ has: page.getByRole('cell', { name: '42', exact: true }) })
    const previousText = (): Promise<string | null | undefined> =>
      imported.evaluate((el) => el.previousElementSibling?.textContent)
    const previous = await previousText()
    await imported.getByRole('cell', { name: '42', exact: true }).hover()
    const handle = page.getByRole('button', { name: '块操作', exact: true })
    await expect(handle).toBeVisible()
    const handleBox = (await handle.boundingBox())!
    const previousBox = await imported.evaluate((el) => {
      const sibling = el.previousElementSibling as HTMLElement | null
      return sibling?.getBoundingClientRect().toJSON()
    })
    if (!previousBox) throw new Error('The imported table has no previous block to drag onto.')
    await page.screenshot({ path: testInfo.outputPath('06-block-menu.png') })
    // Drag the table by its gutter handle above the previous block. The handle also opens
    // its menu on hover; a deliberate drag closes that menu after the pointer moves.
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(handleBox.x + handleBox.width / 2, previousBox.y + 2, { steps: 8 })
    await page.mouse.up()
    await expect.poll(previousText).not.toEqual(previous)
    await editor.press('ControlOrMeta+z')
    await expect.poll(previousText).toEqual(previous)
    expect(await readFile(markdownPath, 'utf8')).toBe(source)
    expect(await uploadCount()).toBe(0)
  } finally {
    await native.dispose()
    await client.$disconnect()
  }
})
