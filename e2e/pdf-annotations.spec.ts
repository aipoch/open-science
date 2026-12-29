import { literatureItemInputSchema } from '@aipoch/literature-library/contracts'
import { expect } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { PdfAnnotationGeometryResult } from '../src/main/pdf-annotations/agent-geometry-core'
import { PDFDict, PDFDocument, PDFHexString, PDFName } from 'pdf-lib'
import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { submitPromptViaUi } from './fixtures/conversation'
import { openAllReferences } from './fixtures/library'
import { openSettingsPage } from './fixtures/settings-preferences'

test('imports external notes, preserves provenance through undo, and persists an empty annotated export', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  let page = await app.completeOnboarding()
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  const directory = await app.createTestDirectory('native-pdf-annotations')
  const file = join(directory, 'native-notes.pdf')
  const pdf = await PDFDocument.create()
  const sheet = pdf.addPage([300, 1400])
  pdf.addPage([300, 1400])
  sheet.drawText('Selection placement', { x: 20, y: 1340, size: 14 })
  sheet.drawText('External evidence', { x: 20, y: 300, size: 14 })
  sheet.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Highlight',
          Rect: [20, 296, 180, 316],
          QuadPoints: [20, 316, 180, 316, 20, 296, 180, 296],
          C: [1, 1, 0],
          Contents: PDFHexString.fromText('External highlight')
        })
      ),
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Text',
          Rect: [20, 200, 40, 220],
          Contents: PDFHexString.fromText('External sticky note')
        })
      ),
      pdf.context.register(
        pdf.context.obj({ Type: 'Annot', Subtype: 'Sound', Rect: [200, 100, 220, 120] })
      )
    ])
  )
  await writeFile(file, await pdf.save())
  const reference = await page.evaluate(
    (item) => window.api.literature.transact({ kind: 'create-item', item }),
    literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Native annotation regression'
    })
  )
  await openAllReferences(page)
  await page.getByText('Native annotation regression', { exact: true }).click()
  await page.locator('input[aria-label="Add files"]').setInputFiles(file)
  await expect(
    page.getByRole('button', { name: 'Preview native-notes.pdf', exact: true })
  ).toBeEnabled()
  const versionId = await page.evaluate(
    async (id) => (await window.api.literature.get(id))!.attachments[0].versions[0].id,
    reference.id
  )
  const snapshot = (): ReturnType<typeof page.evaluate> =>
    page.evaluate(
      (versionId) => window.api.pdfAnnotations.list({ literatureVersionId: versionId }),
      versionId
    )
  await expect.poll(snapshot).toMatchObject({
    total: 2,
    nativeImport: { unsupportedCount: 1, nativeRefs: [{ pageNumber: 1 }, { pageNumber: 1 }] }
  })
  await page.getByRole('button', { name: 'Preview native-notes.pdf', exact: true }).click()
  await page.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  const cards = page.locator('li[data-annotation-id]')
  await expect(cards).toHaveCount(2)
  await app.setMainWindowSize(1440, 960)
  await page.getByRole('tab', { name: 'Original PDF', exact: true }).click()
  const selectableText = page.locator('.textLayer span').filter({ hasText: 'Selection placement' })
  await expect(selectableText).toBeVisible()
  const textBox = (await selectableText.boundingBox())!
  await page.mouse.move(textBox.x + 1, textBox.y + textBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(textBox.x + textBox.width - 1, textBox.y + textBox.height / 2, { steps: 8 })
  await page.mouse.up()
  const selectionToolbar = page.locator('[data-selection-action-menu]')
  await expect(selectionToolbar).toBeVisible()
  // Read the fixed anchor rather than its short entrance animation transform.
  const toolbarTop = await selectionToolbar.evaluate((element) => parseFloat(element.style.top))
  await selectionToolbar.getByRole('button', { name: 'Annotate', exact: true }).click()
  const annotationEditor = page.locator('.annotation-popover').filter({
    has: page.getByRole('button', { name: 'Save annotation', exact: true })
  })
  await expect(annotationEditor).toBeVisible()
  await expect
    .poll(async () => Math.abs((await annotationEditor.boundingBox())!.y - toolbarTop))
    .toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('annotation-editor-replaces-selection.png') })
  await annotationEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(annotationEditor).toBeHidden()
  await page.getByRole('button', { name: 'Show notes sidebar', exact: true }).click()
  const notesSidebar = page.locator('[data-pdf-notes-sidebar="true"]')
  await expect(notesSidebar).toBeVisible()
  await expect(notesSidebar.locator('[data-annotation-id]')).toHaveCount(2)
  await expect(notesSidebar.locator('[data-annotation-page-group="1"]')).toBeVisible()
  const originalView = page.locator('[data-pdf-original-view]')
  expect((await originalView.boundingBox())!.width).toBeGreaterThanOrEqual(752)
  // The compact header must center the tag trigger and source/edit/delete actions on one row.
  const firstCard = notesSidebar.locator('[data-annotation-id]').first()
  const headerCenters = await Promise.all(
    ['Add tag', 'Show annotation source', 'Edit annotation note', 'Delete annotation'].map(
      async (name) => {
        const box = (await firstCard.getByRole('button', { name, exact: true }).boundingBox())!
        return box.y + box.height / 2
      }
    )
  )
  expect(Math.max(...headerCenters) - Math.min(...headerCenters)).toBeLessThanOrEqual(1)
  await notesSidebar
    .getByRole('button', { name: 'Show annotation source', exact: true })
    .first()
    .click()
  await expect(originalView.locator('[data-pdf-bookmark-revealed="true"]')).toBeVisible()
  const selectedMark = originalView
    .locator('[data-pdf-bookmark-highlight][aria-pressed="true"]')
    .first()
  await expect(selectedMark).toBeVisible()
  const selectedCard = notesSidebar
    .locator('[data-annotation-id]')
    .filter({ hasText: 'External highlight' })
  const cardBounds = (await selectedCard.boundingBox())!
  const quoteBounds = (await selectedCard.locator('blockquote').boundingBox())!
  expect(quoteBounds.x - cardBounds.x).toBeGreaterThanOrEqual(8)
  expect(
    cardBounds.x + cardBounds.width - quoteBounds.x - quoteBounds.width
  ).toBeGreaterThanOrEqual(8)
  await page.screenshot({ path: testInfo.outputPath('notes-sidebar-wide.png') })
  await page.keyboard.press('Escape')
  await expect(
    originalView.locator('[data-pdf-bookmark-highlight][aria-pressed="true"]')
  ).toHaveCount(0)
  await expect(page.locator('[data-slot="file-preview-dialog"]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-slot="file-preview-dialog"]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Preview native-notes.pdf', exact: true }).click()
  await page.getByRole('button', { name: 'Show notes sidebar', exact: true }).click()
  await page.getByRole('button', { name: 'Show navigation', exact: true }).click()
  await expect(notesSidebar).toBeVisible()
  const toolbar = page.getByRole('tablist', { name: 'PDF reading mode' })
  // Exercise the production split controls in Electron, including the PDF-specific hover pin.
  const markTrigger = page.getByRole('button', { name: 'Mark style', exact: true })
  // Hidden Electron windows default to reduced motion, which disables the presence animation.
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await markTrigger.hover()
  const splitPanel = page.locator('[data-split-panel][data-state="open"]')
  await expect(splitPanel).toBeVisible()
  await expect(splitPanel).toHaveAttribute('data-connected', 'true')
  await expect(splitPanel).toHaveCSS('animation-name', 'split-button-present')
  await expect(splitPanel).toHaveCSS('transform', 'none')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await markTrigger.click()
  await page.mouse.move(10, 700)
  await expect(splitPanel).toBeVisible()
  await splitPanel.getByRole('button', { name: 'Underline', exact: true }).click()
  await expect(splitPanel.getByRole('button', { name: 'Underline', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await splitPanel.getByRole('button', { name: 'Blue', exact: true }).click()
  await expect(splitPanel.getByRole('button', { name: 'Blue', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await splitPanel.getByRole('button', { name: 'Highlight', exact: true }).click()
  await splitPanel.getByRole('button', { name: 'Yellow', exact: true }).click()
  await page.screenshot({ path: testInfo.outputPath('connected-pdf-mark-panel.png') })
  await page.keyboard.press('Escape')
  await expect(splitPanel).toHaveCount(0)
  const areaTrigger = page.getByRole('button', { name: 'Area selection actions' })
  await areaTrigger.focus()
  await areaTrigger.press('ArrowDown')
  await expect(
    page.getByRole('menuitem', { name: 'Select area to annotate', exact: true })
  ).toBeVisible()
  await expect(page.locator('[data-split-panel][data-state="open"]')).toHaveAttribute(
    'data-connected',
    'true'
  )
  // The first disabled item exposes its reason in a tooltip; move to the available action.
  await page.keyboard.press('ArrowDown')
  await expect(
    page.getByRole('menuitem', { name: 'Select area to annotate', exact: true })
  ).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(areaTrigger).toBeFocused()
  await page.getByRole('button', { name: 'Annotate selected text' }).click()
  await expect(
    toolbar.getByRole('button', { name: 'Hide notes sidebar', exact: true })
  ).toBeEnabled()
  await toolbar.getByRole('button', { name: 'Hide notes sidebar', exact: true }).click()
  await toolbar.getByRole('button', { name: 'Show notes sidebar', exact: true }).click()
  await expect(notesSidebar).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('notes-and-navigation-sidebars.png') })
  await toolbar.getByRole('button', { name: 'Hide navigation', exact: true }).click()
  const resizeNotes = notesSidebar.getByRole('separator', { name: 'Resize notes sidebar' })
  await resizeNotes.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(resizeNotes).toHaveAttribute('aria-valuenow', '336')
  const handle = (await resizeNotes.boundingBox())!
  const handleX = handle.x + handle.width / 2
  const handleY = handle.y + handle.height / 2
  await page.mouse.move(handleX, handleY)
  await page.mouse.down()
  await page.mouse.move(handleX - 32, handleY, { steps: 4 })
  await page.mouse.up()
  await expect(resizeNotes).toHaveAttribute('aria-valuenow', '368')
  await notesSidebar.getByRole('button', { name: 'Current page', exact: true }).click()
  await notesSidebar.getByRole('button', { name: 'Add note', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Add page note', exact: true }).click()
  await notesSidebar
    .getByPlaceholder('Add a private note')
    .fill('Sidebar draft survives layout changes')
  await app.setMainWindowSize(1280, 960)
  await expect(resizeNotes).toBeVisible()
  await expect(originalView).toHaveCSS('right', '368px')
  await app.setMainWindowSize(1100, 960)
  await expect(
    toolbar.getByRole('button', { name: 'Hide notes sidebar', exact: true })
  ).toBeEnabled()
  await expect(notesSidebar).toBeVisible()
  await expect(resizeNotes).toHaveCount(0)
  await expect(originalView).toHaveCSS('right', '0px')
  await expect(notesSidebar.getByPlaceholder('Add a private note')).toHaveValue(
    'Sidebar draft survives layout changes'
  )
  await page.screenshot({ path: testInfo.outputPath('notes-sidebar-floating.png') })
  await page.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await expect(page.getByPlaceholder('Add a private note')).toHaveValue(
    'Sidebar draft survives layout changes'
  )
  await page.getByRole('tab', { name: 'Original PDF', exact: true }).click()
  await app.setMainWindowSize(1440, 960)
  await expect(resizeNotes).toHaveAttribute('aria-valuenow', '368')
  await expect(originalView).toHaveCSS('right', '368px')
  await expect(notesSidebar.getByPlaceholder('Add a private note')).toHaveValue(
    'Sidebar draft survives layout changes'
  )
  await notesSidebar.getByRole('button', { name: 'Open full notes view', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Notes & Annotations', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(page.getByPlaceholder('Add a private note')).toHaveValue(
    'Sidebar draft survives layout changes'
  )
  await page.getByRole('tab', { name: 'Original PDF', exact: true }).click()
  await notesSidebar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await notesSidebar.getByRole('button', { name: 'Hide notes sidebar', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Show notes sidebar', exact: true })).toBeFocused()
  await app.setMainWindowSize(1280, 960)
  await page.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await page.evaluate(async (versionId) => {
    const marks = await window.api.pdfAnnotations.list({ literatureVersionId: versionId })
    const tags = await window.api.tags.snapshot()
    await window.api.tags.setAssignment({
      tagId: tags.tags.find((tag) => 'systemKey' in tag && tag.systemKey === 'favorite')!.id,
      resourceType: 'pdf.annotation',
      resourceId: marks.items.find((mark) => mark.externalSubtype === 'Text')!.id,
      assigned: true
    })
  }, versionId)
  await page.getByRole('button', { name: 'Close preview of native-notes.pdf', exact: true }).click()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: 'Back to Home', exact: true }).click()
  const settings = await openSettingsPage(page, 'Tags')
  const taggedPdf = settings
    .locator('[data-slot="tag-resource-row"]')
    .filter({ hasText: 'native-notes.pdf' })
  await taggedPdf.click()
  const preview = page.locator('[data-slot="file-preview-dialog"]')
  await expect(preview).toBeVisible()
  await expect(page.getByRole('button', { name: 'Back to Home', exact: true })).toHaveCount(0)
  await expect(preview.locator('[data-pdf-bookmark-revealed="true"]')).toBeVisible()
  const pdfScroller = preview.getByRole('region', {
    name: 'native-notes.pdf scrollable preview',
    exact: true
  })
  await expect
    .poll(() => pdfScroller.evaluate((node) => node.scrollHeight - node.clientHeight))
    .toBeGreaterThan(100)
  const scrollBefore = await pdfScroller.evaluate((node) => node.scrollTop)
  await pdfScroller.hover({ position: { x: 100, y: 100 } })
  await page.mouse.wheel(0, scrollBefore > 100 ? -250 : 250)
  await expect.poll(() => pdfScroller.evaluate((node) => node.scrollTop)).not.toBe(scrollBefore)
  await preview.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await app.setMainWindowSize(660, 900)
  await app.setMainWindowZoomFactor(2)
  await page.screenshot({ path: testInfo.outputPath('notes-tabs-narrow.png') })
  const extraTags = Array.from({ length: 6 }, (_, index) => `Research topic ${index + 1}`)
  await page.evaluate(async (names) => {
    for (const name of names)
      await window.api.tags.create({ name, iconKey: 'tag', colorKey: 'blue' })
  }, extraTags)
  await preview.getByRole('button', { name: 'Add note', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Add page note', exact: true }).click()
  const saveNote = preview.getByRole('button', { name: 'Save', exact: true })
  const saveBeforeTags = await saveNote.boundingBox()
  await preview.getByRole('button', { name: 'Add or remove Tags', exact: true }).click()
  await page.getByRole('option', { name: 'Favorites', exact: true }).click()
  for (const name of extraTags) await page.getByRole('option', { name, exact: true }).click()
  expect(await saveNote.boundingBox()).toEqual(saveBeforeTags)
  await page.keyboard.press('Escape')
  const removeTag = preview
    .getByRole('group', { name: 'Tags', exact: true })
    .getByRole('button', { name: 'Remove Favorites from this resource', exact: true })
  await removeTag.locator('..').hover()
  await expect(removeTag).toHaveCSS('opacity', '1')
  const inset = await removeTag.evaluate((button) => {
    const badge = button.parentElement!.querySelector('span')!.getBoundingClientRect()
    const control = button.getBoundingClientRect()
    return (
      control.left >= badge.left &&
      control.right <= badge.right &&
      control.top >= badge.top &&
      control.bottom <= badge.bottom
    )
  })
  expect(inset).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('tag-inset-remove.png') })
  const selectedTags = removeTag.locator('../..')
  expect(await selectedTags.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
  const saveAfterTags = await saveNote.boundingBox()
  expect(saveAfterTags).toEqual(saveBeforeTags)
  await app.setMainWindowZoomFactor(1)
  await app.setMainWindowSize(1280, 960)
  await page.screenshot({ path: testInfo.outputPath('tag-editor-wide.png') })
  await removeTag.locator('..').hover()
  await removeTag.click()
  await expect(removeTag).toHaveCount(0)
  await preview.getByRole('button', { name: 'Cancel', exact: true }).click()
  await preview
    .getByRole('button', { name: 'Close preview of native-notes.pdf', exact: true })
    .click()
  await expect(taggedPdf).toBeVisible()
  await expect(taggedPdf).toBeFocused()
  await settings.getByRole('button', { name: 'Close settings', exact: true }).click()
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const globalSearch = page.getByRole('dialog', { name: 'Global search', exact: true })
  await page.evaluate(async (versionId) => {
    const { items } = await window.api.pdfAnnotations.list({ literatureVersionId: versionId })
    await window.api.pdfAnnotations.create({
      id: 'search-document-note',
      literatureVersionId: versionId,
      kind: 'document-note',
      note: 'Document-wide search regression',
      tagIds: [],
      target: {
        source: items[0].target.source,
        selector: { kind: 'document-note', coordinateVersion: 1 }
      }
    })
  }, versionId)
  await globalSearch
    .getByRole('combobox', { name: 'Global search' })
    .fill('Document-wide search regression')
  const documentNoteResult = globalSearch.getByRole('listbox').getByRole('option')
  await expect(documentNoteResult).toHaveCount(1)
  await documentNoteResult.click()
  await globalSearch.getByRole('button', { name: 'Show annotation source', exact: true }).click()
  await expect(
    preview.getByRole('tab', { name: 'Notes & Annotations', exact: true })
  ).toHaveAttribute('aria-selected', 'true')
  const documentNoteCard = preview.locator('[data-annotation-id="search-document-note"]')
  // Focus is applied by the reveal listener immediately before it acknowledges success.
  await expect(documentNoteCard).toBeFocused()
  await expect(
    page.getByText('The exact annotation location could not be found.', { exact: true })
  ).toHaveCount(0)
  await documentNoteCard.getByRole('button', { name: 'Delete annotation', exact: true }).click()
  await preview
    .getByRole('button', { name: 'Close preview of native-notes.pdf', exact: true })
    .click()
  await globalSearch.getByRole('combobox', { name: 'Global search' }).fill('External sticky note')
  await globalSearch.locator('[data-category="library"]').click()
  const noteResult = globalSearch.getByRole('listbox').getByRole('option')
  await expect(noteResult).toHaveCount(1)
  await expect(noteResult).toContainText('Notes & Annotations')
  await expect(noteResult).toContainText('native-notes.pdf')
  await noteResult.click()
  await expect(preview).toBeHidden()
  const noteDetails = globalSearch.getByTestId('global-search-detail')
  await expect(noteDetails).toHaveAttribute('data-open', 'true')
  await expect(noteDetails.getByRole('region', { name: 'Notes', exact: true })).toContainText(
    'External sticky note'
  )
  await expect(noteDetails.getByRole('heading', { name: 'native-notes.pdf' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('search-note-detail.png') })
  const showNoteSource = noteDetails.getByRole('button', { name: 'Show annotation source' })
  await showNoteSource.click()
  await expect(preview).toBeVisible()
  await expect(preview.locator('[data-pdf-bookmark-revealed="true"]')).toBeVisible()
  await preview
    .getByRole('button', { name: 'Close preview of native-notes.pdf', exact: true })
    .click()
  await expect(noteResult).toBeVisible()
  await expect(showNoteSource).toBeFocused()
  await expect(noteDetails).toHaveAttribute('data-open', 'true')
  await noteResult.dblclick()
  await expect(preview.locator('[data-pdf-bookmark-revealed="true"]')).toBeVisible()
  await preview.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await cards
    .filter({ hasText: 'External sticky note' })
    .getByRole('button', { name: 'Delete annotation', exact: true })
    .click()
  await expect(cards).toHaveCount(1)
  await page
    .getByRole('button', { name: 'Undo annotation change', exact: true })
    .filter({ visible: true })
    .click()
  await expect(cards).toHaveCount(2)
  await expect.poll(snapshot).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({
        origin: 'imported',
        externalSubtype: 'Text',
        note: 'External sticky note'
      })
    ])
  })
  await page
    .getByRole('button', { name: 'Redo annotation change', exact: true })
    .filter({ visible: true })
    .click()
  await expect(cards).toHaveCount(1)
  await cards.getByRole('button', { name: 'Delete annotation', exact: true }).click()
  await expect(cards).toHaveCount(0)
  const output = await app.configureSessionPackageDialogs() // Reuse the fixture's native save-dialog override.
  await page.locator('[data-testid="download-tooltip-trigger"]:visible').last().click()
  await page.getByRole('menuitem', { name: 'Download PDF with annotations', exact: true }).click()
  await expect
    .poll(async () =>
      readFile(output)
        .then((bytes) => bytes.subarray(0, 5).toString())
        .catch(() => '')
    )
    .toBe('%PDF-')
  const exported = await PDFDocument.load(await readFile(output))
  const types = exported
    .getPage(0)
    .node.Annots()!
    .asArray()
    .map((ref) => exported.context.lookup(ref, PDFDict).get(PDFName.of('Subtype'))?.toString())
  expect(types).toEqual(['/Sound'])
  await page.screenshot({ path: testInfo.outputPath('empty-notebook-export.png') })
  page = await app.restart()
  await expect.poll(snapshot).toMatchObject({
    total: 0,
    nativeImport: { nativeRefs: [{ pageNumber: 1 }, { pageNumber: 1 }] }
  })
})

test('shares Workspace notes with Literature across two windows and reopening', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Shared PDF project')
  const pdf = await PDFDocument.create()
  pdf.addPage([300, 400])
  pdf.addPage([300, 400])
  await page.locator('input[type="file"][multiple]').setInputFiles({
    name: 'shared-paper.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save())
  })
  await submitPromptViaUi(page, 'Read the attached paper.')
  await expect(
    page.getByText('Deterministic reply: Summarize the deterministic fixture.', { exact: true })
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Preview uploaded attachment shared-paper.pdf', exact: true })
    .click()
  await page.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await page.getByRole('button', { name: 'Add note', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Add document note', exact: true }).click()
  await page.getByLabel('Document note', { exact: true }).fill('Created in Workspace')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('[data-annotation-id]')).toContainText('Created in Workspace')
  expect(
    await page.evaluate(
      async () =>
        (
          await window.api.literature.search({
            scope: 'library',
            entryKind: 'paper',
            limit: 10
          })
        ).entries.length
    )
  ).toBe(0)
  await app.setMainWindowSize(1440, 960)
  await page.getByTestId('preview-file-content-surface').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Add to Literature', exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('add-to-literature-menu.png') })
  await page.keyboard.press('Escape')
  await app.setMainWindowZoomFactor(1.25)
  await page.getByTestId('preview-file-content-surface').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add to Literature', exact: true }).click()
  const adding = page.getByRole('dialog', { name: 'Import PDF', exact: true })
  await app.setMainWindowZoomFactor(1)
  await expect(adding).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Shared PDF project', exact: true, includeHidden: true })
  ).toBeVisible()
  await adding.getByRole('textbox', { name: 'Title', exact: true }).fill('Shared PDF reference')
  await page.screenshot({ path: testInfo.outputPath('workspace-pdf-import.png') })
  await adding.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(adding).toBeHidden()
  const identity = await page.evaluate(async () => {
    const project = (await window.api.projects.list()).find(
      (project) => project.name === 'Shared PDF project'
    )!
    const note = (await window.api.pdfAnnotations.list({ projectId: project.id })).items[0]
    const result = await window.api.literature.search({
      scope: 'library',
      entryKind: 'paper',
      query: 'Shared PDF reference',
      limit: 10
    })
    const item = result.entries.find((entry) => 'item' in entry)!
    if (!('attachments' in item)) throw new Error('Missing reference')
    if (!item.projectIds.includes(project.id)) throw new Error('Missing Project reference link')
    return { projectId: project.id, id: note.id, versionId: item.attachments[0].versions[0].id }
  })
  await page
    .getByRole('dialog', { name: 'Shared PDF reference', exact: true })
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await page.screenshot({ path: testInfo.outputPath('workspace-pdf-imported.png') })
  await page.getByRole('button', { name: 'Back to Project', exact: true }).click()
  await page.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await expect(page.locator('[data-annotation-id]')).toContainText('Created in Workspace')
  const other = await app.openAdditionalRenderer()
  await openAllReferences(other)
  await other.getByText('Shared PDF reference', { exact: true }).click()
  await other.getByRole('button', { name: 'Preview shared-paper.pdf', exact: true }).click()
  await other.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  const note = other.locator(`[data-annotation-id="${identity.id}"]`)
  await expect(note).toContainText('Created in Workspace')
  await note.getByRole('button', { name: 'Edit annotation note' }).click()
  await note.getByRole('textbox', { name: 'Annotation note' }).fill('Edited in Literature')
  await note.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('[data-annotation-id]')).toContainText('Edited in Literature')
  await other.screenshot({ path: testInfo.outputPath('shared-literature-notes.png') })

  const current = await page.evaluate(
    async ({ projectId }) => (await window.api.pdfAnnotations.list({ projectId })).items[0],
    identity
  )
  const writes = await Promise.allSettled([
    page.evaluate(
      ({ identity, updatedAt }) =>
        window.api.pdfAnnotations.update({
          projectId: identity.projectId,
          id: identity.id,
          expectedUpdatedAt: updatedAt,
          note: 'Workspace concurrent edit'
        }),
      { identity, updatedAt: current.updatedAt }
    ),
    other.evaluate(
      ({ identity, updatedAt }) =>
        window.api.pdfAnnotations.update({
          literatureVersionId: identity.versionId,
          id: identity.id,
          expectedUpdatedAt: updatedAt,
          note: 'Literature concurrent edit'
        }),
      { identity, updatedAt: current.updatedAt }
    )
  ])
  expect(writes.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  expect(writes.filter((result) => result.status === 'rejected')).toHaveLength(1)
  const winner = writes.find((result) => result.status === 'fulfilled')!
  if (winner.status !== 'fulfilled') throw new Error('Missing committed edit')
  await expect(note).toContainText(winner.value.note)
  await expect(page.locator('[data-annotation-id]')).toContainText(winner.value.note)

  const reopened = await app.restart()
  const persisted = await reopened.evaluate(
    async (identity) => ({
      workspace: await window.api.pdfAnnotations.list({ projectId: identity.projectId }),
      library: await window.api.pdfAnnotations.list({ literatureVersionId: identity.versionId })
    }),
    identity
  )
  expect(persisted.workspace.items.map((row) => [row.id, row.note])).toEqual([
    [identity.id, winner.value.note]
  ])
  expect(persisted.library.items.map((row) => [row.id, row.note])).toEqual([
    [identity.id, winner.value.note]
  ])
  await reopened.evaluate(
    ({ identity, updatedAt }) =>
      window.api.pdfAnnotations.delete({
        literatureVersionId: identity.versionId,
        id: identity.id,
        expectedUpdatedAt: updatedAt
      }),
    { identity, updatedAt: persisted.library.items[0].updatedAt }
  )
  expect(
    await reopened.evaluate(
      async ({ projectId }) => (await window.api.pdfAnnotations.list({ projectId })).items.length,
      identity
    )
  ).toBe(0)
})

test('shares independently imported native notes without duplication or resurrection', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  const pdf = await PDFDocument.create()
  const sheet = pdf.addPage([300, 400])
  pdf.addPage([300, 400])
  sheet.drawText('Shared native evidence', { x: 20, y: 300, size: 12 })
  sheet.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Text',
          Rect: [20, 200, 40, 220],
          Contents: PDFHexString.fromText('Original embedded note')
        })
      )
    ])
  )
  const bytes = Buffer.from(await pdf.save())
  const path = join(await app.createTestDirectory('sharing-conflict'), 'native.pdf')
  await writeFile(path, bytes)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Independent native notes')
  await page.locator('input[type="file"][multiple]').setInputFiles(path)
  await submitPromptViaUi(page, 'Read this annotated PDF.')
  await expect(
    page.getByText('Deterministic reply: Summarize the deterministic fixture.', { exact: true })
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Preview uploaded attachment native.pdf', exact: true })
    .click()
  await page.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await expect(page.locator('[data-annotation-id]')).toContainText('Original embedded note')
  const projectId = await page.evaluate(
    async () =>
      (await window.api.projects.list()).find((p) => p.name === 'Independent native notes')!.id
  )
  const reference = await page.evaluate(
    (item) => window.api.literature.transact({ kind: 'create-item', item }),
    literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Independent native reference'
    })
  )
  const other = await app.openAdditionalRenderer()
  await openAllReferences(other)
  await other.getByText('Independent native reference', { exact: true }).click()
  await other.locator('input[aria-label="Add files"]').setInputFiles(path)
  await expect(other.getByRole('button', { name: 'Preview native.pdf', exact: true })).toBeEnabled()
  const versionId = await other.evaluate(
    async (id) => (await window.api.literature.get(id))!.attachments[0].versions[0].id,
    reference.id
  )
  await expect
    .poll(() =>
      other.evaluate(
        async (literatureVersionId) =>
          (await window.api.pdfAnnotations.list({ literatureVersionId })).total,
        versionId
      )
    )
    .toBe(1)
  const left = await page.evaluate(async (projectId) => {
    const note = (await window.api.pdfAnnotations.list({ projectId })).items[0]
    return window.api.pdfAnnotations.update({
      projectId,
      id: note.id,
      note: 'Workspace edit',
      expectedUpdatedAt: note.updatedAt
    })
  }, projectId)
  await other.evaluate(async (literatureVersionId) => {
    const note = (await window.api.pdfAnnotations.list({ literatureVersionId })).items[0]
    return window.api.pdfAnnotations.update({
      literatureVersionId,
      id: note.id,
      note: 'Literature edit',
      expectedUpdatedAt: note.updatedAt
    })
  }, versionId)
  const library = await other.evaluate(
    async (literatureVersionId) =>
      (await window.api.pdfAnnotations.list({ literatureVersionId })).items[0],
    versionId
  )
  expect(library.id).toBe(left.id)
  await expect(page.locator('[data-annotation-id]')).toHaveCount(1)
  await expect(page.locator('[data-annotation-id]')).toContainText('Literature edit')
  await other.getByRole('button', { name: 'Preview native.pdf', exact: true }).click()
  await other.getByRole('tab', { name: 'Notes & Annotations', exact: true }).click()
  await expect(other.locator('[data-annotation-id]')).toContainText('Literature edit')
  await other.screenshot({ path: testInfo.outputPath('independent-import-shared-notes.png') })
  await other.evaluate(
    (note) =>
      window.api.pdfAnnotations.delete({
        literatureVersionId: note.literatureVersionId!,
        id: note.id,
        expectedUpdatedAt: note.updatedAt
      }),
    library
  )
  await expect(page.locator('[data-annotation-id]')).toHaveCount(0)
  const reopened = await app.restart()
  expect(
    await reopened.evaluate(
      async (literatureVersionId) =>
        (await window.api.pdfAnnotations.list({ literatureVersionId })).total,
      versionId
    )
  ).toBe(0)
})

test('renders host-located Reading highlights and receives remote annotation updates', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  const directory = await app.createTestDirectory('agent-annotation')
  const file = join(directory, 'reading.pdf')
  const pdf = await PDFDocument.create()
  pdf.addPage([400, 500]).drawText('Before iii WWW after.', { x: 30, y: 420, size: 14 })
  pdf.addPage([400, 500])
  await writeFile(file, await pdf.save())
  const metadata = JSON.parse(
    await readFile(resolve('out/backend/dependencies.json'), 'utf8')
  ) as Array<{
    outputs: Record<string, { entryPoint?: string }>
  }>
  const entry = metadata
    .flatMap((item) => Object.entries(item.outputs))
    .find(
      ([, output]) =>
        output.entryPoint === 'src/main/pdf-annotations/agent-geometry-worker-entry.ts'
    )?.[0]
  if (!entry) throw new Error('Build the backend geometry worker before this regression')
  const worker = new Worker(resolve(entry), {
    execArgv: [],
    workerData: { filePath: file, pageNumber: 1, quote: 'iii WWW' }
  })
  let located: PdfAnnotationGeometryResult
  try {
    located = await new Promise<PdfAnnotationGeometryResult>((resolveResult, reject) => {
      worker.once('error', reject)
      worker.once('message', (message: { result?: PdfAnnotationGeometryResult; error?: string }) =>
        message.result ? resolveResult(message.result) : reject(new Error(message.error))
      )
    })
  } finally {
    await worker.terminate()
  }
  const selector = located.selectors[0]!
  const reference = await page.evaluate(
    (item) => window.api.literature.transact({ kind: 'create-item', item }),
    literatureItemInputSchema.parse({
      itemType: 'journalArticle',
      title: 'Agent annotation geometry'
    })
  )
  await openAllReferences(page)
  await page.getByText('Agent annotation geometry', { exact: true }).click()
  await page.locator('input[aria-label="Add files"]').setInputFiles({
    name: 'reading.pdf',
    mimeType: 'application/pdf',
    buffer: await readFile(file)
  })
  await expect(page.getByRole('button', { name: 'Preview reading.pdf', exact: true })).toBeEnabled()
  const versionId = await page.evaluate(
    async (id) => (await window.api.literature.get(id))!.attachments[0].versions[0].id,
    reference.id
  )
  await page.getByRole('button', { name: 'Preview reading.pdf', exact: true }).click()
  await page.getByRole('tab', { name: 'Original PDF', exact: true }).click()
  const text = page.locator('.textLayer span').filter({ hasText: 'Before iii WWW after.' })
  await expect(text).toBeVisible()
  // Write outside the mounted provider, like an agent tool, to exercise the existing subscription.
  const mark = await page.evaluate(
    async ({ versionId, selector }) => {
      const { source } = await window.api.pdfAnnotations.list({ literatureVersionId: versionId })
      if (!source) throw new Error('Verified source required')
      return window.api.pdfAnnotations.create({
        id: crypto.randomUUID(),
        literatureVersionId: versionId,
        kind: 'highlight',
        note: 'Host-located evidence',
        tagIds: [],
        target: { source, selector }
      })
    },
    { versionId, selector }
  )
  const overlay = page.locator(`[data-pdf-bookmark-highlight="${mark.id}"]`)
  await expect(overlay).toBeVisible()
  const quote = await text.evaluate((span) => {
    const node = span.firstChild!
    const range = document.createRange()
    range.setStart(node, 7)
    range.setEnd(node, 14)
    const box = range.getBoundingClientRect()
    return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width }
  })
  const box = (await overlay.boundingBox())!
  expect(Math.abs(box.x - quote.x)).toBeLessThan(5)
  expect(Math.abs(box.x + box.width - quote.right)).toBeLessThan(5)
  expect(box.y).toBeGreaterThanOrEqual(quote.y - 2)
  expect(box.y + box.height).toBeLessThanOrEqual(quote.bottom + 2)
  await page.getByRole('button', { name: 'Show notes sidebar', exact: true }).click()
  await expect(
    page
      .locator('[data-pdf-notes-sidebar="true"]')
      .getByText('Host-located evidence', { exact: true })
  ).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('agent-highlight-geometry.png') })
})
