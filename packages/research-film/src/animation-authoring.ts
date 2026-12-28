import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { parseSync, traverse, types as t, type NodePath } from '@babel/core'
import { normalizeVideoCue } from './cues.js'
import type { VideoSpec } from './timeline.js'
import type { FilmVisualIssue } from './visual-review.js'
import {
  ResearchFilmDraftError,
  ResearchFilmIncompleteError,
  writeWithResearchFilmCorrection,
  type FilmAuthoringCheckpoint,
  type FilmValidationAttempt
} from './authoring-correction.js'

export type ResearchVideoAnimationInput = {
  path: string
  shared: boolean
  spec: VideoSpec
  sharedFiles: Record<string, string>
  requiresSessionAppCall?: boolean
}
export type ResearchVideoAnimationWriter = (
  input: ResearchVideoAnimationInput,
  signal: AbortSignal,
  correction?: { draft: string; error: string }
) => Promise<string>

export type FilmAnimationSyntaxFailure = Readonly<{
  animationFile: string
  role: 'shared' | 'scene'
  completed: number
  total: number
  category: 'markup' | 'syntax'
  syntaxMessage: string
}>

export class ResearchFilmAnimationSyntaxError extends ResearchFilmDraftError {
  constructor(
    readonly failure: FilmAnimationSyntaxFailure,
    cause: SyntaxError
  ) {
    const { animationFile, role, completed, total, category, syntaxMessage } = failure
    const description =
      role === 'shared' ? 'shared drawing functions' : 'scene execution statements'
    const format =
      category === 'markup'
        ? 'The draft is raw SVG or HTML markup. Rewrite it as JavaScript. Use JavaScript to add markup with k.dom.'
        : 'Return a complete, syntactically valid JavaScript file.'
    super(
      `Could not compile ${animationFile} (${description}, ${completed}/${total} completed). ${format} ${syntaxMessage}`,
      { cause }
    )
  }
}

export class ResearchFilmAppUsageError extends ResearchFilmDraftError {}

function memberName(node: t.MemberExpression | t.OptionalMemberExpression): string | undefined {
  if (node.computed) return t.isStringLiteral(node.property) ? node.property.value : undefined
  return t.isIdentifier(node.property) ? node.property.name : undefined
}

function kitCall(node: t.Node): string | undefined {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return
  const { callee } = node
  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee))
    if (t.isIdentifier(callee.object, { name: 'k' })) return memberName(callee)
}

function animationAst(code: string): t.File {
  const ast = parseSync(code, { configFile: false, babelrc: false, sourceType: 'script' })
  if (!ast) throw new Error('Animation syntax tree is unavailable.')
  return ast
}

const nonDrawingKitCalls = new Set([
  'alpha',
  'clamp',
  'color',
  'cue',
  'data',
  'ease',
  'flow',
  'font',
  'image',
  'lerp',
  'seg',
  'shade',
  'since',
  'timeline',
  'tint'
])

function forwardedLabelCallee(path: NodePath): string | undefined {
  const property = path.parentPath
  const argument =
    path.key === 'value' &&
    property?.isObjectProperty() &&
    property.parentPath?.isObjectExpression()
      ? property.parentPath
      : path
  const call = argument.parentPath
  if (
    argument.listKey !== 'arguments' ||
    !(call?.isCallExpression() || call?.isOptionalCallExpression()) ||
    !call.parentPath?.isExpressionStatement()
  )
    return
  const { callee } = call.node
  if (t.isIdentifier(callee) && !call.scope.hasBinding(callee.name)) return callee.name
}

function locateVisualIssues(
  spec: VideoSpec,
  issues: FilmVisualIssue[] | undefined,
  scripts: ReadonlyMap<string, string> | undefined
): FilmVisualIssue[] | undefined {
  if (!scripts || !issues?.length) return issues
  type Drawing = {
    methods: Set<string>
    calls: Set<string>
    literals: Map<string, Set<string | undefined>>
    hasDrawing: boolean
  }
  const cache = new Map<string, Drawing>()
  const inspect = (file: string): Drawing => {
    const known = cache.get(file)
    if (known) return known
    const details: Drawing = {
      methods: new Set(),
      calls: new Set(),
      literals: new Map(),
      hasDrawing: false
    }
    const code = scripts.get(file)
    if (code !== undefined)
      traverse(animationAst('(function(k){' + code + '\n})'), {
        enter(path) {
          const { node } = path
          const method = kitCall(node)
          if (method) {
            details.methods.add(method)
            if (!nonDrawingKitCalls.has(method)) details.hasDrawing = true
          }
          if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
            if (t.isIdentifier(node.callee)) details.calls.add(node.callee.name)
            // Raw Canvas, DOM and other member calls make thin-wrapper attribution inconclusive.
            else if (!method) details.hasDrawing = true
          }
          if (t.isStringLiteral(node) || t.isNumericLiteral(node)) {
            const label = String(node.value)
            const uses = details.literals.get(label) ?? new Set()
            uses.add(t.isStringLiteral(node) ? forwardedLabelCallee(path) : undefined)
            details.literals.set(label, uses)
          }
          if (
            (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) &&
            ['ctx', 'dom', 'APP'].includes(memberName(node) ?? '')
          )
            details.hasDrawing = true
        }
      })
    cache.set(file, details)
    return details
  }
  const exportedHelpers = new Map<string, Map<string, number>>()
  return issues.map((issue) => {
    if (!issue.script) return issue
    const scene = spec.scenes.find(({ id }) => id === issue.scene)
    const dependencies = new Set(
      scene?.panels.flatMap((panel) =>
        panel.script === issue.script && Array.isArray(panel.use) ? (panel.use as string[]) : []
      )
    )
    if (!dependencies.size) return issue
    const method = /^(?:(?:16x9|9x16): )?Drawing error: k\.(seriesPlot|matrix|intervals): /u.exec(
      issue.message
    )?.[1]
    if (issue.renderFailure && method) {
      const origins = [issue.script, ...dependencies].filter((file) =>
        inspect(file).methods.has(method)
      )
      return origins.length === 1 ? { ...issue, script: origins[0] } : issue
    }
    if (!issue.textLayout || issue.renderFailure || issue.app || !scripts.has(issue.script))
      return issue

    const local = inspect(issue.script)
    // The reviewer prints the actual overlapping labels or the beginning of a clipped label.
    const labels =
      /Overlapping labels at [^:]+: "([^"]+)" \/ "([^"]+)"/u.exec(issue.message)?.slice(1) ??
      /text "([^"]+)" is \d+ px outside/u.exec(issue.message)?.slice(1) ??
      []
    const origins = [...dependencies].filter((file) => {
      const helper = inspect(file)
      if (!helper.hasDrawing) return false
      let exports = exportedHelpers.get(file)
      if (!exports) {
        exports = helperArity(scripts.get(file))
        exportedHelpers.set(file, exports)
      }
      const called = [...exports.keys()].some((name) => local.calls.has(name))
      if (!called) return false
      if (!local.hasDrawing && dependencies.size === 1) return true
      return (
        labels.length > 0 &&
        labels.every((label) => {
          const uses = local.literals.get(label)
          // The scene can supply label text while the shared helper controls its placement.
          return uses
            ? [...uses].every((callee) => callee !== undefined && exports.has(callee))
            : helper.literals.has(label)
        })
      )
    })
    // Leave mixed or ambiguous drawing ownership with the scene.
    return origins.length === 1 ? { ...issue, script: origins[0] } : issue
  })
}

type SessionAppReference = 'browser' | 'app' | 'export'
type AnimationPath = NodePath<t.Node | null | undefined>

function referencesSessionApp(
  path: AnimationPath | AnimationPath[],
  kind: SessionAppReference,
  seen: ReadonlySet<t.Node> = new Set()
): boolean {
  if (Array.isArray(path) || !path.node || seen.has(path.node) || seen.size >= 24) return false
  const next = new Set(seen).add(path.node)
  const follow = (child: AnimationPath | AnimationPath[], target = kind): boolean =>
    referencesSessionApp(child, target, next)
  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name)
    if (!binding) return kind === 'browser' && ['window', 'globalThis'].includes(path.node.name)
    if (!binding.constant || !binding.path.isVariableDeclarator()) return false
    const init = binding.path.get('init')
    return binding.path.get('id').isObjectPattern()
      ? kind === 'export' && follow(init, 'app')
      : follow(init)
  }
  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    if (kind === 'export') return follow(path.get('object'), 'app') || follow(path.get('object'))
    return (
      kind === 'app' && memberName(path.node) === 'APP' && follow(path.get('object'), 'browser')
    )
  }
  if (path.isConditionalExpression())
    return follow(path.get('consequent')) || follow(path.get('alternate'))
  if (path.isLogicalExpression()) return follow(path.get('left')) || follow(path.get('right'))
  if (!path.isCallExpression() && !path.isOptionalCallExpression()) return false
  const callee = path.get('callee')
  if (Array.isArray(callee) || !callee.isIdentifier()) return false
  const binding = callee.scope.getBinding(callee.node.name)
  if (!binding?.constant) return false
  const helper = binding.path.isVariableDeclarator() ? binding.path.get('init') : binding.path
  if (!helper.isFunction()) return false
  const body = helper.get('body')
  if (Array.isArray(body) || !body.isBlockStatement()) return follow(body)
  let found = false
  body.traverse({
    Function(nested) {
      nested.skip()
    },
    ReturnStatement(returned) {
      if (!follow(returned.get('argument'))) return
      found = true
      returned.stop()
    }
  })
  return found
}

function hasSessionAppCall(ast: t.File): boolean {
  let found = false
  traverse(ast, {
    enter(path) {
      if (!path.isCallExpression() && !path.isOptionalCallExpression() && !path.isNewExpression())
        return
      if (!referencesSessionApp(path.get('callee'), 'export')) return
      found = true
      path.stop()
    }
  })
  return found
}

const animationBrowserCalls = new Set([
  'addEventListener',
  'alert',
  'atob',
  'btoa',
  'cancelAnimationFrame',
  'cancelIdleCallback',
  'clearInterval',
  'clearTimeout',
  'confirm',
  'createImageBitmap',
  'dispatchEvent',
  'fetch',
  'getComputedStyle',
  'matchMedia',
  'postMessage',
  'prompt',
  'queueMicrotask',
  'removeEventListener',
  'requestAnimationFrame',
  'requestIdleCallback',
  'scrollBy',
  'scrollTo',
  'setInterval',
  'setTimeout',
  'structuredClone'
])

function requiredArgs(params: t.Function['params']): number {
  const optional = params.findIndex(
    (param) => t.isAssignmentPattern(param) || t.isRestElement(param)
  )
  return optional < 0 ? params.length : optional
}

function helperArity(source: string | undefined): Map<string, number> {
  const result = new Map<string, number>()
  if (!source) return result
  const ast = parseSync('(function(k){' + source + '\n})', {
    configFile: false,
    babelrc: false,
    sourceType: 'script'
  })
  const outer = ast?.program.body[0]
  if (!t.isExpressionStatement(outer) || !t.isFunctionExpression(outer.expression)) return result
  for (const statement of outer.expression.body.body) {
    if (t.isFunctionDeclaration(statement) && statement.id)
      result.set(statement.id.name, requiredArgs(statement.params))
    if (t.isVariableDeclaration(statement)) {
      for (const { id, init } of statement.declarations)
        if (
          t.isIdentifier(id) &&
          (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init))
        )
          result.set(id.name, requiredArgs(init.params))
    }
  }
  return result
}

function validateHelperCalls(
  ast: t.File,
  file: string,
  helperEnd: number,
  reviewedArity?: ReadonlyMap<string, number>
): void {
  const check = (path: NodePath<t.CallExpression | t.OptionalCallExpression>): void => {
    const { callee } = path.node
    if (!t.isIdentifier(callee)) return
    const { name } = callee
    const binding = path.scope.getBinding(name)
    const previous = reviewedArity?.get(name)
    if (
      binding &&
      previous !== undefined &&
      (path.node.start ?? 0) >= helperEnd &&
      (binding.path.node.start ?? helperEnd) < helperEnd &&
      !path.node.arguments.some((argument) => t.isSpreadElement(argument))
    ) {
      const definition = binding.path.isVariableDeclarator()
        ? binding.path.get('init')
        : binding.path
      if (definition.isFunction()) {
        const minimum = requiredArgs(definition.node.params)
        if (minimum > previous && minimum > path.node.arguments.length)
          throw new ResearchFilmDraftError(
            `${file}: ${name} now requires ${minimum} arguments. Preserve its existing call signature.`
          )
      }
    }
    if (path.scope.hasBinding(name) || animationBrowserCalls.has(name)) return
    const helpers = Object.entries(path.scope.getAllBindings())
      .filter(([, binding]) => {
        const definition = binding.path
        return (
          (definition.node.start ?? helperEnd) < helperEnd &&
          (definition.isFunctionDeclaration() ||
            (definition.isVariableDeclarator() && definition.get('init').isFunction()))
        )
      })
      .map(([name]) => name)
      .sort()
    throw new ResearchFilmDraftError(
      `${file}: ${name} is not defined. Available shared functions: ${helpers.join(', ') || 'none'}. Call a supplied helper or define the function locally.`
    )
  }
  traverse(ast, { CallExpression: check, OptionalCallExpression: check })
}

function animationVisualFeedback(
  issues: FilmVisualIssue[] | undefined,
  script: string
): string | undefined {
  const findings = issues?.filter((issue) => issue.script === script) ?? []
  if (!findings.length) return undefined
  const distinct = new Map<string, string>()
  for (const issue of [
    ...findings.filter((issue) => issue.renderFailure),
    ...findings.filter((issue) => !issue.renderFailure)
  ]) {
    const key =
      issue.scene +
      ':' +
      issue.message
        .replace(/^(?:9x16|16x9): /u, '')
        .replace(/ at \d+(?:\.\d+)?s into the scene/gu, '')
    if (!distinct.has(key)) distinct.set(key, `Scene ${issue.scene}: ${issue.message}`)
    if (distinct.size === 6) break
  }
  return [
    'Fix the listed findings only. Preserve the existing drawing and timing elsewhere. Check both aspect ratios and return concise executable JavaScript only.',
    ...(findings.filter((issue) => issue.textLayout).length >= 2
      ? [
          'When these findings come from a hand-drawn scientific chart, replace its manual axes, separately positioned labels or cell grid with the matching k.seriesPlot, k.matrix or k.intervals call. Use the existing data and give the primitive enough room in both aspect ratios.'
        ]
      : []),
    ...distinct.values()
  ].join('\n')
}

function validateAnimationCalls(
  code: string,
  input: ResearchVideoAnimationInput,
  scenes: VideoSpec['scenes'],
  helperEnd: number,
  reviewedArity?: ReadonlyMap<string, number>
): { appCall: boolean; edits: Array<{ start: number; end: number; value: string }> } {
  const edits: Array<{ start: number; end: number; value: string }> = []
  const replace = (node: t.Node | null | undefined, value: string): void => {
    if (node?.start != null && node.end != null && node.start >= helperEnd)
      edits.push({ start: node.start - helperEnd, end: node.end - helperEnd, value })
  }
  const captions = scenes.map((scene) => scene.lines.map((line) => line.caption))
  const check = (argument: t.Node | null | undefined): void => {
    const cue = t.isStringLiteral(argument)
      ? argument.value
      : t.isTemplateLiteral(argument) && !argument.expressions.length
        ? argument.quasis[0]?.value.cooked
        : undefined
    if (cue == null || !captions.length) return
    let normalized: string[]
    try {
      normalized = captions.map((lines) => normalizeVideoCue(cue, lines) ?? '0')
    } catch {
      throw new ResearchFilmDraftError(
        `${input.path}: invalid cue ${JSON.stringify(cue)}. Use a line index like "0" or a numeric time.`
      )
    }
    if (normalized.some((value) => value !== normalized[0]))
      throw new ResearchFilmDraftError(
        `${input.path}: cue ${JSON.stringify(cue)} resolves differently across scenes. Pass the time from the calling scene.`
      )
    if (normalized[0] !== cue) replace(argument, JSON.stringify(normalized[0]))
  }
  const ast = animationAst(code)
  validateHelperCalls(ast, input.path, helperEnd, reviewedArity)
  t.traverseFast(ast, (node) => {
    if (
      t.isObjectProperty(node) &&
      ((!node.computed && t.isIdentifier(node.key, { name: 'fill' })) ||
        t.isStringLiteral(node.key, { value: 'fill' })) &&
      (t.isCallExpression(node.value) || t.isOptionalCallExpression(node.value)) &&
      kitCall(node.value) === 'tint' &&
      t.isStringLiteral(node.value.arguments[0]) &&
      ['paper', 'surface'].includes(node.value.arguments[0].value) &&
      t.isNumericLiteral(node.value.arguments[1], { value: 0 })
    )
      throw new ResearchFilmDraftError(
        `${input.path}: k.tint mixes with white and stays opaque at 0. For an unfilled shape use fill: null. For translucency use k.alpha(color, opacity).`
      )
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return
    const method = kitCall(node)
    if (!method) return
    if (method === 'matrix' && t.isObjectExpression(node.arguments[1]))
      for (const property of node.arguments[1].properties)
        if (
          t.isObjectProperty(property) &&
          !property.computed &&
          (t.isIdentifier(property.key, { name: 'display' }) ||
            t.isStringLiteral(property.key, { value: 'display' })) &&
          t.isBooleanLiteral(property.value, { value: true })
        )
          replace(property.value, 'void 0')
    if (
      (method === 'camera' || method === 'group') &&
      node.arguments.length < 2 &&
      !node.arguments.some((argument) => t.isSpreadElement(argument))
    )
      throw new ResearchFilmDraftError(
        `${input.path}: k.${method}(options, draw) needs a drawing function as its second argument. Move the intended drawing statements into the callback or remove the call.`
      )
    if (method === 'cue' || method === 'since' || method === 'seg') check(node.arguments[0])
    if (method === 'seg' && !t.isSpreadElement(node.arguments[0])) check(node.arguments[1])
    if (method === 'timeline' && t.isArrayExpression(node.arguments[0])) {
      for (const key of node.arguments[0].elements)
        if (t.isArrayExpression(key)) check(key.elements[0])
    }
  })
  // Check assignments and local helper returns as well as direct calls. The visual
  // review verifies that the App runs, since static inspection cannot prove which scene draws it.
  const appCall =
    'libs' in input.spec &&
    Array.isArray(input.spec.libs) &&
    input.spec.libs.includes('libs/app.js') &&
    hasSessionAppCall(ast)
  if (input.requiresSessionAppCall && !appCall)
    throw new ResearchFilmAppUsageError(
      `${input.path}: call a documented window.APP export in executable drawing code or in a shared helper used by this scene. Displaying the call as text does not render the approved App.`
    )
  return { appCall, edits }
}

/** Validate before authoring so an invalid plan can use the screenplay's correction allowance. */
export function researchVideoAnimationPlan(spec: VideoSpec): {
  panels: VideoSpec['scenes'][number]['panels']
  shared: string[]
  scripts: string[]
} {
  const panels = spec.scenes.flatMap((scene) => scene.panels).filter((p) => p.type === 'animation')
  const path = (value: unknown): string => {
    if (typeof value !== 'string' || !/^anims\/[a-zA-Z0-9][\w-]{0,100}\.js$/.test(value))
      throw new Error('Animation files must use anims/<name>.js')
    return value
  }
  const shared = [...new Set(panels.flatMap((p) => (Array.isArray(p.use) ? p.use : []).map(path)))]
  const scripts = [...new Set(panels.map((p) => path(p.script)))]
  const paths = [...shared, ...scripts]
  if (paths.length > 16 || new Set(paths.map((p) => p.toLowerCase())).size !== paths.length)
    throw new Error(
      'Use at most 16 distinct animation files; shared helpers and scene scripts must have separate names.'
    )
  return { panels, shared, scripts }
}

function withoutLeadingThinking(raw: string): string {
  let text = raw.trim()
  while (text.startsWith('<think>')) {
    const end = text.indexOf('</think>', 7)
    if (end < 0) break
    text = text.slice(end + 8).trimStart()
  }
  return text
}

// Only an unambiguous complete fence can replace a rejected response.
function animationFence(
  text: string
): { language: string; body: string; whole: boolean } | undefined {
  const markers = text.matchAll(/^[ \t]*```([a-z]*)[ \t]*\r?$/gimu)
  const open = markers.next().value
  const close = markers.next().value
  if (!open || !close || close[1] || !markers.next().done) return undefined
  return {
    language: open[1].toLowerCase(),
    body: text.slice(open.index + open[0].length, close.index).trim(),
    whole: open.index === 0 && close.index + close[0].length === text.length
  }
}

function animationSyntaxError(source: string, file: string): SyntaxError | undefined {
  try {
    // Compile only. Model-generated code is never executed by the Node runtime.
    new Script(source, { filename: file })
    return undefined
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return error
  }
}

// Keep only punctuation around V8's caret. Words, identifiers and numbers stay private.
function rejectedSyntaxContext(error: SyntaxError): string | undefined {
  const [, line, caret] = (error.stack ?? '').split('\n', 3)
  const column = caret?.indexOf('^') ?? -1
  if (column < 0 || !line) return undefined
  return line
    .slice(Math.max(0, column - 50), column + 70)
    .replace(/[^()[\]{}<>.,:=;+*/?!&|'"` -]+/gu, '…')
}

/** Original skill format: local shared helpers (`use`) followed by per-scene draw(k) bodies. */
export async function writeResearchVideoAnimations(
  spec: VideoSpec,
  directory: string,
  writer: ResearchVideoAnimationWriter | undefined,
  parentSignal: AbortSignal,
  checkpoint?: FilmAuthoringCheckpoint,
  progress?: (completed: number, total: number) => void,
  visualIssues?: FilmVisualIssue[],
  reviewedScripts?: ReadonlyMap<string, string>,
  onSyntaxError?: (
    failure: FilmAnimationSyntaxFailure,
    attempt: FilmValidationAttempt,
    syntaxContext?: string
  ) => void,
  onRepairFallback?: (file: string, category: string) => void
): Promise<void> {
  const { panels, shared, scripts } = researchVideoAnimationPlan(spec)
  const issues = locateVisualIssues(spec, visualIssues, reviewedScripts)
  const total = shared.length + scripts.length
  let completed = 0
  progress?.(completed, total)
  if (!panels.length) return
  if (!writer) throw new Error('Animation authoring is unavailable.')
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal])
  const files: Record<string, string> = {}
  const sessionAppScript =
    'libs' in spec && Array.isArray(spec.libs) && spec.libs.includes('libs/app.js')
      ? scripts[0]
      : undefined
  let hasSessionAppCall = false
  await mkdir(join(directory, 'anims'), { recursive: false })
  const write = async (name: string, requiresSessionAppCall = false): Promise<void> => {
    signal.throwIfAborted()
    const isShared = shared.includes(name)
    const required = panels.flatMap((panel) => {
      const helpers = Array.isArray(panel.use) ? (panel.use as string[]) : []
      if (panel.script === name) return helpers
      return isShared && helpers.includes(name) ? helpers.filter((helper) => files[helper]) : []
    })
    const scenes = spec.scenes.filter((scene) =>
      scene.panels.some(
        (panel) =>
          panel.script === name ||
          (isShared && Array.isArray(panel.use) && panel.use.includes(name))
      )
    )
    const input: ResearchVideoAnimationInput = {
      path: name,
      shared: isShared,
      spec,
      sharedFiles: Object.fromEntries(shared.filter((p) => files[p]).map((p) => [p, files[p]])),
      ...(requiresSessionAppCall && { requiresSessionAppCall })
    }
    const linkedPanels =
      isShared && reviewedScripts
        ? spec.scenes.flatMap((scene) =>
            scene.panels.flatMap((panel) =>
              panel.type === 'animation' &&
              typeof panel.script === 'string' &&
              Array.isArray(panel.use) &&
              panel.use.includes(name) &&
              reviewedScripts.has(panel.script)
                ? [{ scene, script: panel.script, helpers: panel.use as string[] }]
                : []
            )
          )
        : []
    const checkDependents = (replacement: string): void => {
      if (!linkedPanels.length) return
      const previous = helperArity(reviewedScripts?.get(name))
      for (const { scene, script, helpers } of linkedPanels) {
        const prefix =
          '(function(k){' +
          helpers
            .map((helper) =>
              helper === name ? replacement : (files[helper] ?? reviewedScripts?.get(helper))
            )
            .join('\n;\n') +
          '\n;\n'
        const executable = prefix + reviewedScripts!.get(script) + '\n})'
        try {
          const syntax = animationSyntaxError(executable, script)
          if (syntax) throw syntax
          validateAnimationCalls(
            executable,
            { ...input, path: script },
            [scene],
            prefix.length,
            previous
          )
        } catch (error) {
          throw new ResearchFilmDraftError(
            `${name} breaks ${script}. Preserve the shared functions the scene calls. ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
          )
        }
      }
    }
    let appCall = false
    const validate = (raw: string, attempt: FilmValidationAttempt): string => {
      const text = withoutLeadingThinking(raw)
      const fence = animationFence(text)
      const js = fence?.language === 'js' || fence?.language === 'javascript'
      const markupFence =
        fence?.language === 'html' || fence?.language === 'svg' || fence?.language === 'xml'
      let code = fence?.whole && (js || markupFence || !fence.language) ? fence.body : text
      const helpers = [...new Set(required)].map((p) => files[p]).join('\n;\n')
      const prefix = '(function(k){' + helpers + '\n;\n'
      const wrap = (body: string): string => prefix + body + '\n})'
      let executable = wrap(code)
      let error = animationSyntaxError(executable, name)
      if (error && js && fence && !fence.whole) {
        code = fence.body
        executable = wrap(code)
        error = animationSyntaxError(executable, name)
      }
      if (!code) throw new ResearchFilmDraftError('Animation source must not be empty.')
      if (error) {
        const markup = /^(?:```(?:svg|xml|html)(?:\s|$)|<(?:[!?][a-z]|[a-z][\w.:-]*\b))/iu
        const failure: FilmAnimationSyntaxFailure = {
          animationFile: name,
          role: input.shared ? 'shared' : 'scene',
          completed,
          total,
          category: markupFence || markup.test(code.trimStart()) ? 'markup' : 'syntax',
          syntaxMessage: error.message
        }
        onSyntaxError?.(failure, attempt, rejectedSyntaxContext(error))
        throw new ResearchFilmAnimationSyntaxError(failure, error)
      }
      const checked = validateAnimationCalls(executable, input, scenes, prefix.length)
      for (const edit of checked.edits.sort((a, b) => b.start - a.start))
        code = code.slice(0, edit.start) + edit.value + code.slice(edit.end)
      checkDependents(code)
      appCall = checked.appCall
      return code
    }
    const key = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const reviewed = reviewedScripts?.get(name)
    const units =
      checkpoint && reviewed !== undefined
        ? {
            read: async (lookup: string) => (lookup === key ? reviewed : checkpoint.read(lookup)),
            save: checkpoint.save
          }
        : checkpoint
    const feedback = animationVisualFeedback(issues, name)
    const code = await writeWithResearchFilmCorrection(
      (correction) => writer(input, signal, correction).then(withoutLeadingThinking),
      validate,
      signal,
      units,
      key,
      feedback,
      (parsed) => parsed,
      true,
      feedback &&
        reviewed !== undefined &&
        !issues?.some((issue) => issue.script === name && (issue.renderFailure || issue.app))
        ? (error) => {
            const retained = validate(reviewed, 'checkpoint')
            onRepairFallback?.(
              name,
              error instanceof ResearchFilmAnimationSyntaxError
                ? error.failure.category
                : error instanceof ResearchFilmIncompleteError
                  ? 'incomplete'
                  : 'validation'
            )
            return retained
          }
        : undefined
    )
    signal.throwIfAborted()
    // A layout edit can change the cache key of an otherwise identical drawing.
    if (!feedback && reviewed !== undefined && code === reviewed) await checkpoint?.save(key, code)
    await writeFile(join(directory, name), code, { flag: 'wx', mode: 0o600, signal })
    files[name] = code
    if (!isShared && appCall) hasSessionAppCall = true
    progress?.(++completed, total)
  }
  // Helpers can depend on earlier helpers; scene writers only receive the frozen helper set.
  for (const name of shared) await write(name)
  // Any scene can render the approved App. If the other scenes do not call it, use
  // the opening illustration to introduce it. Playback still verifies actual use.
  const concurrentScripts = sessionAppScript ? scripts.slice(1) : scripts
  let next = 0
  let failure: unknown
  const lane = async (): Promise<void> => {
    try {
      for (
        let name = concurrentScripts[next++];
        name && !signal.aborted;
        name = concurrentScripts[next++]
      )
        await write(name)
    } catch (error) {
      failure ??= error
      controller.abort(error)
      throw error
    }
  }
  // Drain started requests before the presentation owner removes the job directory.
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(2, concurrentScripts.length) }, lane)
  )
  if (results.some((result) => result.status === 'rejected')) throw failure
  signal.throwIfAborted()
  if (sessionAppScript) await write(sessionAppScript, !hasSessionAppCall)
}
