/* eslint-disable @typescript-eslint/explicit-function-return-type -- Standalone browser JavaScript. */
// Drawing kit for animation panels. A model writes only the body of draw(k); it runs every frame and must depend on k.t only.
// The kit draws in the house style (colours, fonts, line weights), reads the session's data, times things to the voice,
// and records what was drawn so the checks can report problems (errors, off-canvas drawing, colliding text, no motion).
;(() => {
  const TK = window.TOKENS
  const C = {
    ...TK.color,
    ...TK.videoExtensions,
    goldDeep: TK.color.accentText,
    grid: TK.color.border
  }
  const FONT = TK.font
  // Keep palette access deterministic for drawings authored with property notation.
  const palette = Object.freeze(
    Object.assign((name) => {
      if (!Object.hasOwn(C, name))
        throw new Error(`no palette colour '${name}' (colours: ${Object.keys(C).join(', ')})`)
      return C[name]
    }, C)
  )
  let offPalette = null // set per animation while it draws
  // a colour is on-brand when it is a palette colour or one of its tints (toward white) or shades (toward black);
  // natural subject colours count as palette colours. Anything else is reported.
  const col = (c, d) => {
    if (c == null) return d
    if (C[c]) return C[c]
    if (offPalette && !inFamily(c) && !offPalette.includes(c)) offPalette.push(c)
    return c
  }
  const EASE = {
    linear: (p) => p,
    in: (p) => p * p * p,
    out: (p) => 1 - Math.pow(1 - p, 3),
    inOut: (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
    outBack: (p) => 1 + 2.70158 * Math.pow(p - 1, 3) + 1.70158 * Math.pow(p - 1, 2),
    outElastic: (p) =>
      p === 0 || p === 1
        ? p
        : Math.pow(2, -10 * p) * Math.sin((p * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1
  }
  // particle presets (any option can still be overridden): direction is a default, set angle for your case
  const PRESET = {
    exhaust: {
      rate: 160,
      life: 0.9,
      angle: 90,
      spread: 18,
      speed: 520,
      size: 10,
      grow: 34,
      color: 'sky',
      alpha: 0.55
    },
    smoke: {
      rate: 40,
      life: 2.2,
      angle: -90,
      spread: 40,
      speed: 60,
      size: 10,
      grow: 40,
      color: 'badgeBorder',
      alpha: 0.35
    },
    sparks: {
      rate: 120,
      life: 0.45,
      angle: -90,
      spread: 160,
      speed: 420,
      gravity: 900,
      size: 3,
      grow: 0,
      color: 'gold',
      alpha: 0.9
    },
    bubbles: {
      rate: 25,
      life: 2.0,
      angle: -90,
      spread: 20,
      speed: 90,
      size: 4,
      grow: 6,
      color: 'sky',
      alpha: 0.6
    },
    flow: {
      rate: 90,
      life: 1.1,
      angle: 0,
      spread: 8,
      speed: 300,
      size: 5,
      grow: 2,
      color: 'blue',
      alpha: 0.6
    },
    dust: {
      rate: 60,
      life: 1.0,
      angle: -90,
      spread: 120,
      speed: 160,
      gravity: 200,
      size: 6,
      grow: 22,
      color: 'line',
      alpha: 0.45
    }
  }
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x))
  const contains = ([left, top, right, bottom], x, y) =>
    x >= left && x <= right && y >= top && y <= bottom
  function chartLabelRegion(label, W, H, cards) {
    const { x, y, bounds } = label
    const owner = cards.findLast((card) => contains(card, x, y))
    const regions = [[0, 0, W, H], ...(owner ? [owner] : []), ...(bounds ? [bounds] : [])]
    return [
      Math.max(...regions.map((r) => r[0])),
      Math.max(...regions.map((r) => r[1])),
      Math.min(...regions.map((r) => r[2])),
      Math.min(...regions.map((r) => r[3]))
    ]
  }
  function chartLabelPosition({ x, y }, w, h, { W, H, region, gap }, occupied, occ) {
    const [left, top, right, bottom] = region
    const l = left + gap
    const t = top + gap
    const r = right - gap - w
    const b = bottom - gap - h
    if (r < l || b < t)
      return [
        clamp(x - w, gap, Math.max(gap, W - w - gap)),
        clamp(y - h / 2, gap, Math.max(gap, H - h - gap))
      ]
    let best
    let bestScore = Infinity
    const consider = (col, row) => {
      const bx = clamp(col, l, r)
      const by = clamp(row, t, b)
      let score = Math.hypot(x - bx - w / 2, y - by - h / 2)
      for (const [left, top, right, bottom] of occupied) {
        const dx = Math.min(bx + w + gap, right) - Math.max(bx - gap, left)
        const dy = Math.min(by + h + gap, bottom) - Math.max(by - gap, top)
        if (dx > 0 && dy > 0) score += 2 * (W + H) + dx * dy
      }
      const firstCol = Math.floor((bx / W) * 16)
      const lastCol = Math.floor(((bx + w) / W) * 16)
      const firstRow = Math.floor((by / H) * 10)
      const lastRow = Math.floor(((by + h) / H) * 10)
      for (let cy = firstRow; cy <= lastRow; cy++)
        for (let cx = firstCol; cx <= lastCol; cx++) if (occ[cy * 16 + cx] & 2) score += 24
      if (score < bestScore) {
        bestScore = score
        best = [bx, by]
      }
    }
    for (const xx of [x - w - gap, x + gap, x - w / 2])
      for (const yy of [y - h / 2, y - h - gap, y + gap]) consider(xx, yy)
    for (const xx of [l, r]) for (const yy of [t, b]) consider(xx, yy)
    for (let row = t; row <= b; row += h / 2 + gap)
      for (let col = l; col <= r; col += Math.max(24, w / 2)) consider(col, row)
    return best
  }
  const lerp = (a, b, p) => a + (b - a) * p
  const hash = (n) => {
    const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453
    return x - Math.floor(x)
  }
  const probe = document.createElement('canvas').getContext('2d')
  const rgbOf = (c) => {
    if (typeof c !== 'string') return null
    probe.fillStyle = '#010203'
    probe.fillStyle = c
    const v = probe.fillStyle
    if (v === '#010203' && c.trim().toLowerCase() !== '#010203') return null
    if (v[0] === '#')
      return [
        parseInt(v.slice(1, 3), 16),
        parseInt(v.slice(3, 5), 16),
        parseInt(v.slice(5, 7), 16),
        1
      ]
    const m = v.match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const q = m[1].split(',').map(Number)
    return [q[0], q[1], q[2], q[3] ?? 1]
  }
  const FAMILY = [...new Set(Object.values(C).concat(Object.values(TK.subjectColors || {})))]
    .map(rgbOf)
    .filter(Boolean)
  const inFamily = (c) => {
    const v = rgbOf(c)
    if (!v || v[3] === 0) return true // not a plain colour (gradient, pattern) or invisible
    for (const P of FAMILY)
      for (const T of [
        [255, 255, 255],
        [0, 0, 0]
      ]) {
        const d = [T[0] - P[0], T[1] - P[1], T[2] - P[2]],
          q = [v[0] - P[0], v[1] - P[1], v[2] - P[2]],
          L = d[0] * d[0] + d[1] * d[1] + d[2] * d[2]
        const a = L ? clamp((q[0] * d[0] + q[1] * d[1] + q[2] * d[2]) / L) : 0
        if (Math.hypot(q[0] - a * d[0], q[1] - a * d[1], q[2] - a * d[2]) <= 24) return true
      }
    return false
  }
  const mix = (name, to, a) => {
    const P = rgbOf(C[name] || name) || [17, 17, 17]
    return `rgb(${P.map((x, i) => Math.round(x + (to[i] - x) * clamp(a)))
      .slice(0, 3)
      .join(', ')})`
  }
  const strHash = (s) => {
    let x = 0
    for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) % 1000000007
    return x
  }

  // ---- typography: the named text styles, for canvas text (k.font) and HTML/SVG text (class "t-<style>") ----
  const famOf = (f) => String(f).split(',')[0].replace(/["']/g, '').trim().toLowerCase()
  const STYLES = Object.entries(TK.text).map(([n, s]) => ({
    n,
    size: s.size,
    fam: famOf(FONT[s.font] || FONT.sans)
  }))
  const styleOf = (size, family) =>
    STYLES.find((s) => Math.abs(s.size - size) < 0.6 && s.fam === famOf(family))
  {
    const css = Object.entries(TK.text)
      .map(
        ([n, s]) =>
          `.t-${n}{font-family:${FONT[s.font] || FONT.sans};font-size:${s.size}px;font-weight:${s.weight};` +
          `letter-spacing:${s.tracking ?? 0}px;line-height:${s.line ?? Math.round(s.size * 1.2)}px;${s.upper ? 'text-transform:uppercase;' : ''}color:${C[s.color] || s.color || C.ink}}`
      )
      .join('\n')
    const st = document.createElement('style')
    st.textContent =
      css + '\n.kit-layer{position:absolute;left:0;top:0;overflow:hidden;pointer-events:none}'
    document.head.append(st)
  }

  // ---- icons (Lucide, the design system's icon set): 24×24 outlines, 2px stroke ----
  const iconPath = (name) => {
    const d = (window.LUCIDE || {})[name]
    if (!d) {
      const near = Object.keys(window.LUCIDE || {})
        .filter((k2) => k2.includes(String(name).split('-')[0]))
        .slice(0, 8)
      throw new Error(
        `no icon '${name}'${near.length ? ` (similar: ${near.join(', ')})` : ''} — names at https://lucide.dev/icons`
      )
    }
    const P2 = new Path2D()
    for (const part of d) P2.addPath(new Path2D(part))
    return P2
  }
  // natural colours for subjects and generators (tokens.subjectColors), e.g. Rubik stickers, atoms
  const NAT = () => TK.subjectColors || {}

  // ---- subjects: designed once per case (subjects/<name>.json), drawn from parts in the house style ----
  // part types: profile (outline points, smoothed), circle, ellipse, rect, line (open polyline). Coordinates are in the subject's own box size [w, h].
  // rounded-corner path through the points: straight edges, each corner rounded by `round` (0 = sharp, 1 = fully round);
  // a point may carry its own amount as a third value: [x, y, 0] keeps that corner sharp. Never overshoots, never wobbles.
  function roundedPath(g, pts, closed, round) {
    const n = pts.length,
      P = (i) => pts[(i + n) % n]
    const cut = (a, b, f) => {
      const d = (Math.hypot(b[0] - a[0], b[1] - a[1]) / 2) * f
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
      return [a[0] + ((b[0] - a[0]) * d) / L, a[1] + ((b[1] - a[1]) * d) / L]
    }
    const amt = (i) => clamp(pts[i][2] ?? round)
    if (!closed) {
      g.moveTo(pts[0][0], pts[0][1])
      for (let i = 1; i < n - 1; i++) {
        const f = amt(i),
          a = cut(pts[i], pts[i - 1], f),
          b = cut(pts[i], pts[i + 1], f)
        g.lineTo(a[0], a[1])
        g.quadraticCurveTo(pts[i][0], pts[i][1], b[0], b[1])
      }
      g.lineTo(pts[n - 1][0], pts[n - 1][1])
      return
    }
    const start = cut(P(0), P(1), amt(0))
    g.moveTo(start[0], start[1])
    for (let i = 1; i <= n; i++) {
      const c = P(i),
        f = amt(i % n),
        a = cut(c, P(i - 1), f),
        b = cut(c, P(i + 1), f)
      g.lineTo(a[0], a[1])
      g.quadraticCurveTo(c[0], c[1], b[0], b[1])
    }
    g.closePath()
  }
  // expand mirrored parts: "mirror": "x" reflects across the vertical centre line of the subject box (left/right symmetric things)
  function partsOf(subj) {
    const out = []
    // mirror line: subj.mirrorAt, else the centre line of the main silhouette (the first profile part)
    let mx = subj.mirrorAt
    if (mx == null) {
      const main = subj.parts.find((q) => q.type === 'profile') || subj.parts[0]
      const xs = main.points
        ? main.points.map((v) => v[0])
        : [main.x - (main.r || main.rx || 0), main.x + (main.r || main.rx || main.w || 0)]
      mx = (Math.min(...xs) + Math.max(...xs)) / 2
    }
    for (const q of subj.parts) {
      out.push(q)
      if (q.mirror === 'x') {
        const f = (x) => 2 * mx - x,
          m = { ...q, mirror: null }
        if (q.points) m.points = q.points.map(([x, y]) => [f(x), y]).reverse()
        if (q.x != null) m.x = q.type === 'rect' ? 2 * mx - q.x - q.w : f(q.x)
        if (q.rotate) m.rotate = -q.rotate
        out.push(m)
      }
    }
    return out
  }
  // natural colours (tokens.subjectColors) are allowed inside subjects only
  const subjCol = (col) => (c, d) =>
    c && TK.subjectColors && TK.subjectColors[c] ? TK.subjectColors[c] : col(c, d)
  // the drawing's own bounds in subject coordinates (strokes included): subjects are fitted to these, so no box tuning is needed
  function boundsOf(subj) {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity
    const add = (a, b, c, d, pad) => {
      x0 = Math.min(x0, a - pad)
      y0 = Math.min(y0, b - pad)
      x1 = Math.max(x1, c + pad)
      y1 = Math.max(y1, d + pad)
    }
    for (const q of partsOf(subj)) {
      const pad = (q.stroke || q.type === 'line' ? (q.width ?? 3) : 0) / 2
      if (q.points)
        add(
          Math.min(...q.points.map((v) => v[0])),
          Math.min(...q.points.map((v) => v[1])),
          Math.max(...q.points.map((v) => v[0])),
          Math.max(...q.points.map((v) => v[1])),
          pad
        )
      else if (q.type === 'circle') add(q.x - q.r, q.y - q.r, q.x + q.r, q.y + q.r, pad)
      else if (q.type === 'icon')
        add(q.x - q.size / 2, q.y - q.size / 2, q.x + q.size / 2, q.y + q.size / 2, 1)
      else if (q.type === 'rect') add(q.x, q.y, q.x + q.w, q.y + q.h, pad)
      else if (q.type === 'ellipse') {
        const a = q.rotate || 0,
          hx = Math.hypot(q.rx * Math.cos(a), q.ry * Math.sin(a)),
          hy = Math.hypot(q.rx * Math.sin(a), q.ry * Math.cos(a))
        add(q.x - hx, q.y - hy, q.x + hx, q.y + hy, pad)
      }
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }
  function renderSubject(g, subj, col0, onBox) {
    const col = subjCol(col0)
    for (const q of partsOf(subj)) {
      const fill = q.fill ? col(q.fill) : null,
        stroke = q.stroke ? col(q.stroke) : null
      g.save()
      g.globalAlpha *= q.alpha ?? 1
      g.lineWidth = q.width ?? 3
      g.lineCap = 'round'
      g.lineJoin = 'round'
      g.beginPath()
      if (q.type === 'profile' || q.type === 'line') {
        const closed = q.type === 'profile',
          pts = q.points
        roundedPath(g, pts, closed, q.round ?? (closed ? 0.6 : 0.8))
        if (onBox)
          onBox(
            Math.min(...pts.map((v) => v[0])),
            Math.min(...pts.map((v) => v[1])),
            Math.max(...pts.map((v) => v[0])),
            Math.max(...pts.map((v) => v[1]))
          )
      } else if (q.type === 'circle') {
        g.arc(q.x, q.y, q.r, 0, 2 * Math.PI)
        if (onBox) onBox(q.x - q.r, q.y - q.r, q.x + q.r, q.y + q.r)
      } else if (q.type === 'ellipse') {
        g.ellipse(q.x, q.y, q.rx, q.ry, q.rotate || 0, 0, 2 * Math.PI)
        if (onBox)
          onBox(
            q.x - Math.max(q.rx, q.ry),
            q.y - Math.max(q.rx, q.ry),
            q.x + Math.max(q.rx, q.ry),
            q.y + Math.max(q.rx, q.ry)
          )
      } else if (q.type === 'rect') {
        g.roundRect ? g.roundRect(q.x, q.y, q.w, q.h, q.radius || 0) : g.rect(q.x, q.y, q.w, q.h)
        if (onBox) onBox(q.x, q.y, q.x + q.w, q.y + q.h)
      } else if (q.type === 'icon') {
        if (onBox) onBox(q.x - q.size / 2, q.y - q.size / 2, q.x + q.size / 2, q.y + q.size / 2)
        const sc = q.size / 24
        g.translate(q.x - q.size / 2, q.y - q.size / 2)
        g.scale(sc, sc)
        g.lineWidth = (q.width ?? 2 * sc) / sc
        g.strokeStyle = stroke || col('ink')
        if (fill) {
          g.fillStyle = fill
          g.fill(iconPath(q.name))
        }
        g.stroke(iconPath(q.name))
        g.restore()
        continue
      }
      if (fill && q.type !== 'line') {
        g.fillStyle = fill
        g.fill()
      }
      if (stroke || q.type === 'line') {
        g.strokeStyle = stroke || col('ink')
        g.stroke()
      }
      g.restore()
    }
  }

  // ---- data tables (preloaded by the build from the session's CSV files) ----
  function table(name, cols, n) {
    const T = {
      name,
      rows: n,
      columns: Object.keys(cols),
      col(c) {
        if (!(c in cols))
          throw new Error(
            `data '${name}': no column '${c}' (columns: ${Object.keys(cols).join(', ')})`
          )
        return cols[c]
      },
      where(cond) {
        const keep = []
        for (let i = 0; i < n; i++)
          if (Object.entries(cond).every(([c, v]) => T.col(c)[i] == v)) keep.push(i)
        if (!keep.length) throw new Error(`data '${name}': no rows where ${JSON.stringify(cond)}`)
        return table(
          name,
          Object.fromEntries(Object.entries(cols).map(([c, a]) => [c, keep.map((i) => a[i])])),
          keep.length
        )
      },
      min(c) {
        return Math.min(...T.col(c).filter((v) => v != null))
      },
      max(c) {
        return Math.max(...T.col(c).filter((v) => v != null))
      },
      first(c) {
        return T.col(c)[0]
      },
      last(c) {
        return T.col(c)[n - 1]
      },
      // value of column y where column x == xv (linear interpolation; x must increase)
      at(y, x, xv) {
        const X = T.col(x),
          Y = T.col(y)
        if (xv <= X[0]) return Y[0]
        for (let i = 1; i < n; i++)
          if (X[i] >= xv) {
            const f = (xv - X[i - 1]) / (X[i] - X[i - 1] || 1)
            return lerp(Y[i - 1], Y[i], f)
          }
        return Y[n - 1]
      }
    }
    return T
  }

  // ---- cue resolution (same syntax as the spec): "1", "1+0.4", "1:thrust", "1.end", "end-1.5" ----
  const normalizeCueWord = (word) => word.toLowerCase().replace(/[^\p{L}\p{N}_.%,]/gu, '')
  function cueTime(cue, sc, warnings) {
    if (Number.isFinite(cue)) return cue
    const text = typeof cue === 'string' ? cue : ''
    const m = text.match(
      /^(end|\d+)(\.end|:([^\s+-]+(?:-[^\s+\d-][^\s+-]*)*))?([+-]\d+(?:\.\d+)?)?$/
    )
    const off = Number(m?.[4] || 0)
    if (m?.[1] === 'end' && !m[2]) return sc.dur + off
    const line = m && sc.lines[+m[1]]
    if (line && !m[2]) return line.t0 + off
    if (line && m[2] === '.end') return line.t1 + off
    const bare = !m && /^[\p{L}\p{N}][\p{L}\p{N}_.%,-]*$/u.test(text)
    const key = normalizeCueWord(m?.[3] || (bare ? text : ''))
    if (key) {
      for (const candidate of line ? [line] : bare ? sc.lines : []) {
        if (!candidate.words.length) return candidate.t0 + off
        const word = candidate.words.find(([token]) => normalizeCueWord(token).startsWith(key))
        if (word) return word[1] + off
      }
    }
    const warning =
      "Unresolved animation cue '" +
      text.slice(0, 48) +
      "'; using the " +
      (line ? 'caption' : 'scene') +
      ' start.'
    if (warnings.length < 8 && !warnings.includes(warning)) warnings.push(warning)
    return line?.t0 ?? 0
  }

  const plotTones = ['blue', 'gold', 'good', 'steel']
  const tickText = (value) => String(Number(value.toPrecision(6)))
  const finiteValues = (values, length) =>
    Array.isArray(values) &&
    values.length === length &&
    !values.includes(undefined) &&
    values.every(Number.isFinite)
  function plotRange(columns) {
    let min = Infinity
    let max = -Infinity
    for (const column of columns)
      for (const value of column) {
        min = Math.min(min, value)
        max = Math.max(max, value)
      }
    return [min, max]
  }

  function plotScale([min, max], start, end) {
    if (min === max) return () => lerp(start, end, 0.5)
    const span = max - min
    if (Number.isFinite(span)) return (v) => lerp(start, end, (v - min) / span)
    // A range spanning large finite values of opposite signs can overflow.
    return (v) => lerp(start, end, (v / 2 - min / 2) / (max / 2 - min / 2))
  }

  const textTracking = (token, size) => token.tracking * Math.min(1, size / token.size)
  const plotLineHeight = (style, size) => (TK.text[style].line / TK.text[style].size) * size

  function textWidth(k, text, style, size = TK.text[style].size) {
    const g = k.ctx
    const token = TK.text[style]
    g.save()
    try {
      g.font = `${token.weight} ${size}px ${FONT[token.font] || FONT.sans}`
      g.letterSpacing = `${textTracking(token, size)}px`
      return g.measureText(token.upper ? String(text).toUpperCase() : text).width
    } finally {
      g.restore()
    }
  }

  const maxTextWidth = (k, strings, style, size) =>
    strings.reduce((max, text) => Math.max(max, textWidth(k, text, style, size)), 0)

  function fitPlotSize(k, strings, style, width, height, limit = TK.text[style].size) {
    const size = Math.min(limit, height / plotLineHeight(style, 1))
    const measured = maxTextWidth(k, strings, style, size)
    return measured > width ? size * (width / measured) : size
  }

  function plotLabel(k, text, width, style = 'label', { size = TK.text[style].size } = {}) {
    const lines = []
    const fits = (str) => textWidth(k, str, style, size) <= width
    let line = ''
    const push = () => {
      if (line) lines.push(line)
      line = ''
    }
    for (const word of String(text).trim().split(/\s+/u)) {
      const candidate = line ? line + ' ' + word : word
      if (fits(candidate)) {
        line = candidate
        continue
      }
      push()
      if (fits(word)) {
        line = word
        continue
      }
      for (const char of word) {
        if (line && !fits(line + char)) push()
        line += char
      }
    }
    push()
    return lines
  }

  function plotLabelLayout(k, lines, style, size) {
    return {
      lines,
      style,
      size,
      width: maxTextWidth(k, lines, style, size),
      height: lines.length * plotLineHeight(style, size)
    }
  }

  function fitPlotLabel(k, text, width, height, style = 'label') {
    const layout = (size) =>
      plotLabelLayout(k, plotLabel(k, text, width, style, { size }), style, size)
    const preferred = layout(TK.text[style].size)
    if (preferred.width <= width && preferred.height <= height) return preferred
    const min = Math.min(preferred.size, TK.minTextSize)
    const compact = layout(min)
    if (compact.width <= width && compact.height <= height) return compact
    const wrappedSize = fitPlotSize(
      k,
      compact.lines,
      style,
      width,
      height / compact.lines.length,
      min
    )
    const singleSize = fitPlotSize(k, [text], style, width, height, min)
    // Reflow once at the fitted size so fitting a long word does not keep its old hard breaks.
    const fitted = layout(Math.max(wrappedSize, singleSize))
    const scale = Math.min(1, width / fitted.width, height / fitted.height)
    return scale < 1 ? plotLabelLayout(k, fitted.lines, style, fitted.size * scale) : fitted
  }

  function drawPlotLabel(txt, { lines, style, size }, x, y, options = {}) {
    lines.forEach((line, i) =>
      txt(line, x, y + i * plotLineHeight(style, size), style, {
        ...options,
        size,
        baseline: 'top'
      })
    )
  }

  const noPaint = (value) =>
    !value || (typeof value === 'string' && /^(?:none|transparent)?$/iu.test(value.trim()))
  const validBox = (box) =>
    [box.x, box.y, box.w, box.h].every(Number.isFinite) && box.w > 0 && box.h > 0
  const alignment = (value, start, end) => (value === start ? 0 : value === end ? 1 : 0.5)

  function flow(box, specs, { dir = 'col', gap = 16, pad = 0 } = {}) {
    if (!validBox(box) || !Number.isFinite(gap) || !Number.isFinite(pad))
      throw new Error('k.flow requires a positive finite box, gap, and padding.')
    if (!specs.length) return []
    const row = dir === 'row' || (dir === 'auto' && box.w >= box.h * 1.15)
    pad = clamp(pad, 0, Math.min(box.w, box.h) / 2)
    const length = (row ? box.w : box.h) - 2 * pad
    gap = clamp(gap, 0, length / specs.length)
    const available = length - gap * (specs.length - 1)
    const slots = specs.map((spec) => {
      if (typeof spec === 'number')
        return spec > 0 && spec <= 10 ? { size: 0, weight: spec } : { size: spec, weight: 0 }
      if (typeof spec === 'string') {
        const match = /^(\d+(?:\.\d+)?)(fr|%)$/u.exec(spec)
        const amount = match ? Number(match[1]) : NaN
        return match?.[2] === '%'
          ? { size: available * (amount / 100), weight: 0 }
          : { size: 0, weight: amount }
      }
      return spec.fixed == null
        ? { size: spec.min ?? 0, weight: spec.weight ?? 1 }
        : { size: Math.max(spec.fixed, spec.min ?? 0), weight: 0 }
    })
    if (
      slots.some(
        ({ size, weight }) =>
          !Number.isFinite(size) || size < 0 || !Number.isFinite(weight) || weight < 0
      )
    )
      throw new Error('k.flow requires nonnegative fixed sizes, minimums, and weights.')
    const largest = slots.reduce((max, { size }) => Math.max(max, size), 1)
    const weightUnit = slots.reduce((max, { weight }) => Math.max(max, weight), 1)
    const total = slots.reduce((sum, { size }) => sum + size / largest, 0)
    const weights = slots.reduce((sum, { weight }) => sum + weight / weightUnit, 0)
    const requested = total * largest
    const remaining = Math.max(0, available - requested)
    let offset = 0
    return slots.map(({ size, weight }) => {
      const allocated =
        requested > available
          ? (size / largest / total) * available
          : size + remaining * (weight / weightUnit / (weights || 1))
      const span = Math.max(0, Math.min(allocated, length - offset))
      const child = row
        ? { x: box.x + pad + offset, y: box.y + pad, w: span, h: box.h - 2 * pad }
        : { x: box.x + pad, y: box.y + pad + offset, w: box.w - 2 * pad, h: span }
      offset = Math.min(length, offset + span + gap)
      return child
    })
  }

  function drawChart(name, box, draw) {
    try {
      if (!validBox(box))
        throw new Error('Supply a finite chart box with positive width and height.')
      draw()
    } catch (error) {
      throw new Error(`k.${name}: ${error.message}`, { cause: error })
    }
  }

  function plotLegend(k, series, width, height) {
    const layout = (size) => {
      const inset = Math.min(size * 1.18, width * 0.18)
      const gap = size * 0.36
      let x = 0
      let y = 0
      let rowHeight = 0
      const entries = series.map((entry, i) => {
        const color = entry.tone ?? plotTones[i % plotTones.length]
        const lines = plotLabel(k, entry.label, width - inset, 'label', { size })
        const fontSize = fitPlotSize(k, lines, 'label', width - inset, Infinity, size)
        const label = plotLabelLayout(k, lines, 'label', fontSize)
        const itemWidth = inset + label.width
        if (x > 0 && x + itemWidth > width) {
          x = 0
          y += rowHeight + gap
          rowHeight = 0
        }
        const item = { label, x, y, color }
        x += itemWidth + size * 0.9
        rowHeight = Math.max(rowHeight, label.height, plotLineHeight('label', size))
        return item
      })
      return { entries, inset, height: y + rowHeight }
    }
    const preferred = layout(TK.text.label.size)
    if (preferred.height <= height) return { ...preferred, scale: 1 }
    const compact = layout(TK.minTextSize)
    return { ...compact, scale: Math.min(1, height / compact.height) }
  }

  function seriesPlot(k, txt, box, spec, o) {
    const { x, series, refs = [], marks = [] } = spec
    const numeric = Array.isArray(x) && finiteValues(x, x.length)
    const categorical =
      Array.isArray(x) &&
      !x.includes(undefined) &&
      x.every((value) => typeof value === 'string' && value.trim())
    if (
      !x?.length ||
      (!numeric && !categorical) ||
      (numeric && x.some((v, i) => i > 0 && v < x[i - 1])) ||
      !Array.isArray(series) ||
      !series.length ||
      series.includes(undefined) ||
      series.some(
        ({ y, lo, hi }) =>
          !finiteValues(y, x.length) ||
          (lo !== undefined && !finiteValues(lo, x.length)) ||
          (hi !== undefined && !finiteValues(hi, x.length)) ||
          y.some((v, i) => (lo?.[i] ?? v) > v || (hi?.[i] ?? v) < v)
      ) ||
      !Array.isArray(refs) ||
      refs.includes(undefined) ||
      refs.some(({ y }) => !Number.isFinite(y))
    )
      throw new Error(
        'Use ordered finite x values or nonempty categories, matching series and uncertainty bounds that contain each estimate.'
      )
    if (
      !Array.isArray(marks) ||
      marks.includes(undefined) ||
      marks.some(
        ({ index, series: si }) =>
          !Number.isInteger(index) || !Number.isInteger(si) || !series[si] || x[index] === undefined
      )
    )
      throw new Error('A seriesPlot mark must identify an existing series and point.')
    if (box.w < 40 || box.h < 40)
      throw new Error('Give seriesPlot a box at least 40 pixels wide and high.')

    const pad = Math.min(8, box.w * 0.06, box.h * 0.06)
    const x0 = box.x + pad
    const y0 = box.y + pad
    const width = box.w - 2 * pad
    const height = box.h - 2 * pad
    const gap = Math.min(8, width / 24, height / 24)
    const legend = plotLegend(k, series, width, height * 0.32)
    const legendTop = y0 + height - legend.height * legend.scale
    const titleHeight = Math.min(
      height * 0.17,
      Math.max(height * 0.11, plotLineHeight('label', TK.minTextSize))
    )
    const yTitle = fitPlotLabel(k, o.yLabel ?? '', width, titleHeight)
    const xTitle = fitPlotLabel(k, o.xLabel ?? '', width, titleHeight)
    const axesTop = y0 + yTitle.height + (yTitle.height ? gap : 0)
    const xTitleTop = legendTop - gap - xTitle.height
    const axesBottom = xTitleTop - (xTitle.height ? gap : 0)
    const axesHeight = axesBottom - axesTop
    const [minY, maxY] = plotRange([
      ...series.flatMap(({ y, lo = [], hi = [] }) => [y, lo, hi]),
      refs.map(({ y }) => y)
    ])
    const minTickLine = plotLineHeight('dataSm', TK.minTextSize)
    const xTickBudget = Math.min(axesHeight * 0.34, Math.max(axesHeight * 0.22, minTickLine))
    const xTickCount =
      numeric && x[0] === x.at(-1)
        ? 1
        : Math.min(x.length, clamp(Math.floor(width / 120) + 1, 2, k.tall ? 4 : 6))
    const xTickWidth = width * (numeric ? 0.23 : Math.min(0.32, 0.7 / xTickCount))
    const xTickStyle = numeric ? 'dataSm' : 'label'
    const xTicks = Array.from({ length: xTickCount }, (_, i) => {
      const index = Math.round((i * (x.length - 1)) / (xTickCount - 1 || 1))
      const text = numeric ? tickText(x[index]) : x[index]
      return {
        index,
        label: fitPlotLabel(k, text, xTickWidth, xTickBudget, xTickStyle)
      }
    })
    const xTickHeight = Math.max(...xTicks.map(({ label }) => label.height))
    const xTickPad = numeric ? Math.max(...xTicks.map(({ label }) => label.width)) / 2 : 0
    const yTickSpace = axesHeight - xTickHeight - gap
    const tickCount = clamp(Math.floor(yTickSpace / minTickLine), 2, k.tall ? 4 : 5)
    const yTicks =
      minY === maxY
        ? [minY]
        : [
            ...new Set(
              Array.from({ length: tickCount }, (_, i) => {
                const p = i / (tickCount - 1)
                return minY * (1 - p) + maxY * p
              })
            )
          ]
    const yText = yTicks.map(tickText)
    const ySize = fitPlotSize(k, yText, 'dataSm', width * 0.23, yTickSpace / yTicks.length)
    const yTickWidth = maxTextWidth(k, yText, 'dataSm', ySize)
    const left = x0 + Math.max(yTickWidth + gap, xTickPad, pad)
    const right = x0 + width - Math.max(xTickPad, pad)
    const top = axesTop + ySize / 2
    const base = axesBottom - xTickHeight - gap - ySize / 2
    const numericX = numeric ? plotScale([x[0], x.at(-1)], left, right) : null
    const X = numericX ? (i) => numericX(x[i]) : (i) => lerp(left, right, (i + 0.5) / x.length)
    const Y = plotScale([minY, maxY], base, top)
    drawPlotLabel(txt, yTitle, x0, y0)
    drawPlotLabel(txt, xTitle, x0 + width / 2, xTitleTop, { align: 'center' })
    for (const v of yTicks) {
      const py = Y(v)
      k.line(left, py, right, py, { stroke: 'border', width: 1 })
      txt(tickText(v), left - gap, py, 'dataSm', { size: ySize, align: 'right' })
    }
    k.line(left, top, left, base, { stroke: 'steel', width: 1 })
    k.line(left, base, right, base, { stroke: 'steel', width: 1 })
    let lastTick = -Infinity
    const tickCenter = ({ index, label }) =>
      clamp(X(index), x0 + label.width / 2, x0 + width - label.width / 2)
    const finalTick = xTicks.at(-1)
    const endTickLeft = tickCenter(finalTick) - finalTick.label.width / 2
    for (const tick of xTicks) {
      const { label } = tick
      const xx = tickCenter(tick)
      const half = label.width / 2
      if (tick !== finalTick && (xx + half + gap > endTickLeft || xx - half < lastTick + gap))
        continue
      drawPlotLabel(txt, label, xx, base + ySize / 2 + gap, { align: 'center' })
      lastTick = xx + half
    }
    const progress = clamp(o.p ?? 1)
    const annotationBounds = { x: left, y: top, w: right - left, h: base - top }
    for (const { label, y, tone: color = 'steel' } of refs) {
      k.line(left, Y(y), right, Y(y), { stroke: color, dash: [6, 6], width: 1.5 })
      if (progress > 0 && label)
        k.chartLabel(label, right, Y(y), { lineColor: color, bounds: annotationBounds })
    }
    const drawn = progress * (x.length - 1)
    series.forEach((entry, j) => {
      const { color, label, x: lx, y: ly } = legend.entries[j]
      const inset = legend.inset * legend.scale
      const labelX = x0 + lx * legend.scale
      const labelY = legendTop + ly * legend.scale
      const mid = labelY + (label.size * legend.scale) / 2
      k.line(labelX, mid, labelX + inset * 0.7, mid, {
        stroke: color,
        width: Math.min(4, inset * 0.2)
      })
      drawPlotLabel(txt, { ...label, size: label.size * legend.scale }, labelX + inset, labelY)
      for (let i = 0; i <= drawn; i++) {
        const xx = X(i)
        const yy = Y(entry.y[i])
        const phase = Math.min(1, (drawn - i) * 3 + progress)
        if (entry.lo || entry.hi) {
          const low = Y(entry.lo?.[i] ?? entry.y[i])
          const high = Y(entry.hi?.[i] ?? entry.y[i])
          const stroke = k.tint(color, 0.28)
          k.line(xx, low, xx, high, { stroke, width: 2, alpha: phase })
          for (const y of [low, high])
            k.line(xx - pad, y, xx + pad, y, { stroke, width: 2, alpha: phase })
        }
        if (i + 1 < x.length) {
          const p = Math.min(1, drawn - i)
          if (p > 0)
            k.line(xx, yy, lerp(xx, X(i + 1), p), lerp(yy, Y(entry.y[i + 1]), p), {
              stroke: color,
              width: 3
            })
        }
        k.circle(xx, yy, Math.min(4, pad), { fill: color, alpha: phase })
      }
    })
    for (const mark of marks) {
      if (progress > 0 && mark.index <= drawn && mark.label)
        k.chartLabel(mark.label, X(mark.index), Y(series[mark.series].y[mark.index]), {
          lineColor: legend.entries[mark.series].color,
          bounds: annotationBounds
        })
    }
  }

  function matrix(k, txt, box, spec, o) {
    const { rows, cols, values, display, focus = [] } = spec
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.includes(undefined) ||
      !Array.isArray(cols) ||
      !cols.length ||
      cols.includes(undefined) ||
      !Array.isArray(values) ||
      values.length !== rows.length ||
      values.includes(undefined) ||
      values.some((row) => !finiteValues(row, cols.length)) ||
      (display !== undefined &&
        (!Array.isArray(display) ||
          display.length !== rows.length ||
          display.includes(undefined) ||
          display.some(
            (row) =>
              !Array.isArray(row) ||
              row.length !== cols.length ||
              row.includes(undefined) ||
              row.some((value) => typeof value !== 'string' || !value.trim())
          )))
    )
      throw new Error('Supply a finite value for every matrix cell, with matching display strings.')
    const idealColumnGap = clamp(Math.floor(box.w / ((cols.length + 1) * 14)), 2, 8)
    const idealRowGap = clamp(Math.floor(box.h / ((rows.length + 1) * 14)), 2, 8)
    const labelWidth = Math.min(box.w * 0.36, maxTextWidth(k, rows, 'label') + 2 * idealColumnGap)
    const slotWidth = (box.w - labelWidth) / cols.length
    const slotEstimate = box.h / (rows.length + 1)
    const columnGap = Math.min(idealColumnGap, slotWidth / 4, labelWidth / 4)
    const rowGap = Math.min(idealRowGap, slotEstimate / 4)
    const cellWidth = slotWidth - columnGap
    const headerBudget = Math.min(box.h * 0.36, slotEstimate * 1.6) - rowGap
    const heads = cols.map((name) => fitPlotLabel(k, name, cellWidth, headerBudget))
    const headingHeight = heads.reduce((max, head) => Math.max(max, head.height), 0) + rowGap
    const slotHeight = (box.h - headingHeight) / rows.length
    const cellHeight = slotHeight - rowGap
    const labels = rows.map((name) => fitPlotLabel(k, name, labelWidth - columnGap, cellHeight))
    const readouts = display ?? values.map((row) => row.map(String))
    const valSize = fitPlotSize(
      k,
      readouts.flat(),
      'data',
      cellWidth - 2 * Math.min(columnGap, cellWidth / 6),
      cellHeight - 2 * Math.min(rowGap, cellHeight / 6)
    )
    const intensity = plotScale(plotRange(values), 0, 1)
    const tone = o.tone ?? 'blue'
    const progress = clamp(o.p ?? 1) * (rows.length + cols.length - 1)
    heads.forEach((head, c) => {
      const x = box.x + labelWidth + (c + 0.5) * slotWidth
      drawPlotLabel(txt, head, x, box.y + headingHeight - rowGap - head.height, {
        align: 'center'
      })
    })
    labels.forEach((label, r) => {
      const y = box.y + headingHeight + r * slotHeight + rowGap / 2
      drawPlotLabel(txt, label, box.x + columnGap / 2, y + (cellHeight - label.height) / 2)
      values[r].forEach((value, c) => {
        const alpha = clamp(progress - r - c)
        if (alpha <= 0) return
        const x = box.x + labelWidth + c * slotWidth + columnGap / 2
        const mix = intensity(value)
        const fill =
          mix < 0.65
            ? k.tint(tone, lerp(0.91, 0.43, mix / 0.65))
            : k.shade(tone, lerp(0.42, 0.7, (mix - 0.65) / 0.35))
        const active = focus.some(([row, col]) => row === r && col === c)
        k.rect(x, y, cellWidth, cellHeight, {
          fill,
          stroke: active ? 'gold' : undefined,
          width: Math.min(3, rowGap, columnGap),
          radius: 8,
          alpha
        })
        txt(readouts[r][c], x + cellWidth / 2, y + cellHeight / 2, 'data', {
          size: valSize,
          align: 'center',
          color: mix < 0.65 ? 'ink' : 'paper',
          alpha
        })
      })
    })
  }

  function intervals(k, txt, box, items, o) {
    const { ref, unit } = o
    if (
      !Array.isArray(items) ||
      !items.length ||
      items.includes(undefined) ||
      items.some(
        ({ mean, lo, hi }) => ![mean, lo, hi].every(Number.isFinite) || lo > mean || hi < mean
      ) ||
      (ref && !Number.isFinite(ref.value))
    )
      throw new Error('Supply an ordered finite interval and its estimate for every row.')
    const gap = Math.min(12, box.w * 0.04, box.h * 0.04)
    const width = box.w - gap * 2
    const start = box.x + gap
    const end = start + width
    const header = fitPlotLabel(k, unit ?? '', width, box.h * 0.12)
    const reference = fitPlotLabel(k, ref?.label ?? '', width, box.h * 0.12)
    drawPlotLabel(txt, header, start, box.y)
    drawPlotLabel(txt, reference, start, box.y + header.height)
    const top = box.y + header.height + reference.height + gap
    const bottom = box.y + box.h - gap
    const slotHeight = (bottom - top) / items.length
    const readouts = items.map(({ display, mean, lo, hi }) => display ?? `${mean} [${lo}, ${hi}]`)
    const idealLeft = maxTextWidth(
      k,
      items.map(({ label }) => label),
      'label'
    )
    const idealRight = maxTextWidth(k, readouts, 'dataSm')
    const minTrack = Math.min(width * 0.56, Math.max(48, width * 0.28))
    const textSpace = width - minTrack - 2 * gap
    const share = clamp(idealLeft / (idealLeft + idealRight || 1), 0.2, 0.8)
    const labelWidth = Math.min(textSpace * share, idealLeft || 1)
    const displayWidth = Math.min(textSpace * (1 - share), idealRight || 1)
    const left = start + labelWidth + gap
    const right = end - displayWidth - gap
    const radius = Math.min(6, slotHeight * 0.19, (right - left) / 4)
    const X = plotScale(
      plotRange([items.flatMap(({ lo, hi }) => [lo, hi]), ref ? [ref.value] : []]),
      left + radius,
      right - radius
    )
    if (ref) k.line(X(ref.value), top, X(ref.value), bottom, { stroke: 'steel', dash: [5, 5] })
    const progress = clamp(o.p ?? 1) * items.length
    items.forEach(({ label: text, lo, mean, hi, tone }, i) => {
      const color = tone ?? plotTones[i % plotTones.length]
      const label = fitPlotLabel(k, text, labelWidth, slotHeight * 0.88)
      const py = top + (i + 0.5) * slotHeight
      const alpha = clamp(progress - i)
      drawPlotLabel(txt, label, start, py - label.height / 2)
      if (alpha > 0) {
        const display = fitPlotLabel(k, readouts[i], displayWidth, slotHeight * 0.88, 'dataSm')
        drawPlotLabel(txt, display, end, py - display.height / 2, {
          align: 'right',
          alpha
        })
        const a = lerp(X(mean), X(lo), alpha)
        const b = lerp(X(mean), X(hi), alpha)
        k.line(a, py, b, py, { stroke: color, width: Math.min(3, radius), alpha })
        for (const cap of [a, b])
          k.line(cap, py - radius, cap, py + radius, {
            stroke: color,
            width: Math.min(2, radius),
            alpha
          })
        k.circle(X(mean), py, radius, { fill: color, alpha })
      }
    })
  }

  // ---- one animation = one canvas + a compiled draw(k) ----
  function create(box, p, ctx) {
    const strokeOnlyOutlines = window.DATA.meta?.strokeOnlyOutlines === true
    const closedShapeFill = (o) =>
      strokeOnlyOutlines && !noPaint(o.stroke) && o.stroke ? null : C.ink
    const tall = ctx.tall
    const size = p.size || 'wide'
    const dims = tall
      ? {
          wide: [900, 760],
          square: [900, 860],
          tall: [860, 980],
          slim: [900, 300],
          band: [900, 320]
        }
      : {
          wide: [1240, 600],
          square: [760, 660],
          tall: [620, 700],
          slim: [460, 600],
          band: [1240, 260]
        }
    const [W, H] =
      (ctx.layout === 'row' || ctx.layout === 'side') && !tall
        ? [Math.min(dims[size][0], 760), dims[size][1]]
        : dims[size]
    const dpr = window.devicePixelRatio || 1
    const cv = window.A.h('canvas', {
      width: W * dpr,
      height: H * dpr,
      style: { width: `${W}px`, height: `${H}px`, display: 'block' }
    })
    const g = cv.getContext('2d')
    // the open layer: HTML, inline SVG, CSS (3D transforms included) and canvases of its own (e.g. WebGL), same size as the canvas
    const layer = window.A.h('div', {
      class: 'kit-layer',
      style: { width: `${W}px`, height: `${H}px` }
    })
    const wrap = window.A.h('div', {
      style: { position: 'relative', width: `${W}px`, height: `${H}px` }
    })
    wrap.append(cv, layer)
    box.append(wrap)
    // the video clock: inside a script, Math.random is seeded per frame, the wall clock and timers are unavailable
    let seed = 1
    const MATH = Object.create(Math)
    MATH.random = () => {
      seed = (seed * 16807) % 2147483647
      return (seed - 1) / 2147483646
    }
    const wall = (what) => () => {
      throw new Error(
        `${what} runs on the wall clock — drive everything from k.t, so every render is the same`
      )
    }
    const NoDate = function () {
      throw new Error('Date is the wall clock — use k.t (seconds into the scene)')
    }
    NoDate.now = wall('Date.now()')
    // the raw canvas is open too; its colours, gradient stops and text are recorded for the checks
    const CP = CanvasRenderingContext2D.prototype
    let inner = false,
      rawText = () => {}
    for (const prop of ['fillStyle', 'strokeStyle', 'shadowColor']) {
      const d0 = Object.getOwnPropertyDescriptor(CP, prop)
      Object.defineProperty(g, prop, {
        configurable: true,
        get() {
          return d0.get.call(g)
        },
        set(v) {
          if (!inner && typeof v === 'string') col(v)
          d0.set.call(g, v)
        }
      })
    }
    for (const m of ['createLinearGradient', 'createRadialGradient', 'createConicGradient'])
      if (CP[m])
        g[m] = (...a) => {
          const gr = CP[m].apply(g, a),
            add = gr.addColorStop.bind(gr)
          gr.addColorStop = (o, c) => {
            col(c)
            add(o, c)
          }
          return gr
        }
    for (const m of ['fillText', 'strokeText'])
      g[m] = (s, x, y, mw) => {
        if (!inner) rawText(String(s), x, y)
        return mw == null ? CP[m].call(g, s, x, y) : CP[m].call(g, s, x, y, mw)
      }
    const persist = {}
    let fn = null,
      compileError = null
    fn = window.VIDEO_ANIMATIONS?.[p.code]
    if (!fn) compileError = 'Animation function is missing'
    const diag = {
      opaqueOutline: false,
      errors: compileError ? [compileError] : [],
      cueWarnings: [],
      outside: [],
      textHits: [],
      small: [],
      last: [],
      frames: 0,
      cover: 0,
      offPalette: [],
      freeText: [],
      cardSpill: []
    }
    const sc = ctx.scene
    const resolveCue = (cue) => cueTime(cue, sc, diag.cueWarnings)
    const tables = window.DATA.tables || {}
    const cache = {}

    function draw(t) {
      offPalette = diag.offPalette
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.clearRect(0, 0, W, H)
      if (!fn) return
      const texts = []
      const chartLabels = []
      const cards = []
      diag.last = []
      const occ = new Uint8Array(16 * 10)
      const transformedBounds = (x0, y0, x1, y1) => {
        const m = g.getTransform(),
          pts = [
            [x0, y0],
            [x1, y0],
            [x0, y1],
            [x1, y1]
          ].map(([x, y]) => [(m.a * x + m.c * y + m.e) / dpr, (m.b * x + m.d * y + m.f) / dpr])
        const xs = pts.map((q) => q[0]),
          ys = pts.map((q) => q[1])
        return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
      }
      const track = (x0, y0, x1, y1, what, geometry = true) => {
        const r = transformedBounds(x0, y0, x1, y1)
        // occupancy on a 16×10 grid: cells covered by drawn shapes (thin lines count only where they run)
        if ((r[2] - r[0] < W * 0.98 || r[3] - r[1] < H * 0.98) && g.globalAlpha > 0.2) {
          const c0 = Math.max(0, Math.floor((r[0] / W) * 16)),
            c1 = Math.min(15, Math.floor((r[2] / W) * 16)),
            r0 = Math.max(0, Math.floor((r[1] / H) * 10)),
            r1 = Math.min(9, Math.floor((r[3] / H) * 10))
          const mask = geometry && !what.startsWith('text "') ? 3 : 1
          for (let cy = r0; cy <= r1; cy++)
            for (let cx = c0; cx <= c1; cx++) occ[cy * 16 + cx] |= mask
        }
        const over = Math.max(-r[0], -r[1], r[2] - W, r[3] - H)
        if (
          over > 4 &&
          !k._cam &&
          diag.outside.length < 12 &&
          !diag.outside.some(
            (o) => o.what.replace(/[\d.,]+/g, '#') === what.replace(/[\d.,]+/g, '#')
          )
        )
          diag.outside.push({ what, by: Math.round(over), t: +t.toFixed(2) })
        return r
      }
      const style = (o, defFill, defStroke) => {
        g.globalAlpha = clamp(o.alpha ?? 1) * (k._alpha ?? 1)
        g.setLineDash(o.dash ? (Array.isArray(o.dash) ? o.dash : [10, 8]) : [])
        g.lineWidth = o.width ?? 3
        g.lineCap = 'round'
        g.lineJoin = 'round'
        if (o.shadow) {
          g.shadowColor = 'rgba(0,0,0,.18)'
          g.shadowBlur = 18
          g.shadowOffsetY = 6
        } else {
          g.shadowColor = 'transparent'
          g.shadowBlur = 0
          g.shadowOffsetY = 0
        }
        const fill = o.fill === undefined ? defFill : noPaint(o.fill) ? null : col(o.fill)
        // Review the resolved paint for each live shape, including helpers with
        // computed options. A visible border must not introduce an implicit fill.
        if (window.__CHECK && strokeOnlyOutlines && o.stroke && o.fill == null && fill)
          diag.opaqueOutline = true
        return {
          fill,
          stroke: o.stroke === undefined ? defStroke : noPaint(o.stroke) ? null : col(o.stroke)
        }
      }
      const paint = (s) => {
        if (s.fill) {
          g.fillStyle = s.fill
          g.fill()
        }
        if (s.stroke) {
          g.strokeStyle = s.stroke
          g.stroke()
        }
        g.globalAlpha = 1
        g.shadowColor = 'transparent'
      }

      // text drawn on the raw canvas: it must use a named style (k.font(name)); recorded for overlap and number checks
      rawText = (s, x, y) => {
        const m = /([\d.]+)px\s+(.+)$/.exec(g.font) || [],
          size = +m[1] || 0
        if (!styleOf(size, m[2] || '') && diag.freeText.length < 8 && !diag.freeText.includes(s))
          diag.freeText.push(s)
        if (size && size < TK.minTextSize && !diag.small.includes(s)) diag.small.push(s)
        if (!diag.last.includes(s)) diag.last.push(s)
        const w = CP.measureText.call(g, s).width,
          al = g.textAlign,
          bl = g.textBaseline
        const x0 = al === 'center' ? x - w / 2 : al === 'right' || al === 'end' ? x - w : x,
          y0 = bl === 'top' || bl === 'hanging' ? y : bl === 'middle' ? y - size / 2 : y - size
        if (g.globalAlpha > 0.5)
          texts.push({ str: s, r: track(x0, y0, x0 + w, y0 + size, `text "${s.slice(0, 24)}"`) })
      }
      // styled text (internal): every visible word goes through a named style from tokens.json
      const txt = (str, x, y, styleName, o = {}) => {
        const T0 = TK.text[styleName] || TK.text.body
        str = T0.upper ? String(str).toUpperCase() : String(str)
        const size = o.size ?? T0.size
        if (size < TK.minTextSize && !diag.small.includes(str)) diag.small.push(str)
        g.globalAlpha = clamp(o.alpha ?? 1) * (k._alpha ?? 1)
        g.font = `${o.weight ?? T0.weight} ${size}px ${FONT[o.font || T0.font] || FONT.sans}`
        g.letterSpacing = `${textTracking(T0, size)}px`
        g.fillStyle = col(o.color, col(T0.color))
        g.shadowColor = 'transparent'
        g.textAlign = o.align || 'left'
        g.textBaseline = o.baseline || 'middle'
        const w = g.measureText(str).width,
          x0 = g.textAlign === 'center' ? x - w / 2 : g.textAlign === 'right' ? x - w : x
        const y0 =
          g.textBaseline === 'top'
            ? y
            : g.textBaseline === 'bottom' || g.textBaseline === 'alphabetic'
              ? y - size
              : y - size / 2
        if (!diag.last.includes(str)) diag.last.push(str)
        if ((o.alpha ?? 1) * (k._alpha ?? 1) > 0.5)
          texts.push({ str, r: track(x0, y0, x0 + w, y0 + size, `text "${str.slice(0, 24)}"`) })
        inner = true
        g.fillText(str, x, y)
        inner = false
        g.globalAlpha = 1
        g.letterSpacing = '0px'
        return w
      }
      const tagWidth = (str, size) => textWidth(k, str, 'tag', size) + size * 1.2
      const drawBadge = (str, x, y, o, size = TK.text.tag.size) => {
        const tone = o.tone || 'ink'
        const w = tagWidth(str, size)
        const h = size * 1.75
        const x0 = o.align === 'left' ? x : o.align === 'right' ? x - w : x - w / 2
        k.rect(x0, y - h / 2, w, h, {
          fill: tone === 'paper' ? 'surface' : tone === 'muted' ? 'badgeBorder' : tone,
          stroke: tone === 'paper' ? 'border' : null,
          width: Math.min(1.5, size * 0.1),
          radius: h / 2,
          alpha: o.alpha,
          shadow: o.shadow
        })
        txt(str, x0 + w / 2, y + size / TK.text.tag.size, 'tag', {
          size,
          align: 'center',
          color: ['gold', 'paper', 'muted', 'goldSoft'].includes(tone) ? 'ink' : 'paper',
          alpha: o.alpha
        })
        return w
      }
      const k = {
        t,
        W,
        H,
        tall,
        C,
        ease: EASE,
        clamp,
        lerp,
        start: p.t_in,
        local: t - p.t_in,
        sceneEnd: sc.dur,
        scene: sc.id,
        // the full toolset: the raw 2D canvas (already cleared and scaled; save/restore around your own transforms) and the open layer
        ctx: g,
        dom: layer,
        // build things once (DOM nodes, SVG, a WebGL scene, precomputed geometry) and update them every frame from k.t
        once: (key, make) => (key in persist ? persist[key] : (persist[key] = make())),
        // typography and colour: named styles and the palette families
        font: (name) => {
          const s = TK.text[name]
          if (!s)
            throw new Error(`no text style '${name}' (styles: ${Object.keys(TK.text).join(', ')})`)
          return `${s.weight} ${s.size}px ${FONT[s.font] || FONT.sans}`
        },
        color: palette,
        tint: (name, a) => mix(name, [255, 255, 255], a),
        alpha(name, a) {
          const rgb = rgbOf(C[name] || name)
          if (!rgb || !Number.isFinite(a))
            throw new Error('k.alpha requires a color and finite opacity.')
          return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamp(a)})`
        },
        shade: (name, a) => mix(name, [0, 0, 0], a),
        // the case's assets (cases/<case>/assets/): SVG markup to inline, decoded images to draw, or a URL
        svg: (name) => {
          const s = (window.DATA.svgs || {})[name]
          if (s == null)
            throw new Error(
              `no SVG asset '${name}' (assets: ${(window.DATA.assets || []).join(', ') || 'none'})`
            )
          return s
        },
        image: (name) => {
          const im = (window.__assetImages || {})[name]
          if (!im)
            throw new Error(
              `no image asset '${name}' (assets: ${(window.DATA.assets || []).join(', ') || 'none'})`
            )
          return im
        },
        asset: (name) => `assets/${name}`,
        cue: resolveCue,
        // progress 0→1 of time through [a, b] (numbers or cues), eased
        seg(a, b, e = 'inOut') {
          const A0 = resolveCue(a),
            B0 = resolveCue(b)
          return (EASE[e] || EASE.inOut)(clamp((t - A0) / (B0 - A0 || 1e-6)))
        },
        since: (c) => t - resolveCue(c),
        wave: (period = 1, phase = 0) => Math.sin((t / period + phase) * 2 * Math.PI),
        rand: (seed) => hash(seed),
        // gravity: drop from rest at height h0 (m) for dt seconds → { h, v (m/s, down), landed, tLand }
        fall(h0, dt, gAcc = 9.81) {
          const tLand = Math.sqrt((2 * h0) / gAcc),
            u = clamp(dt, 0, tLand)
          return { h: h0 - 0.5 * gAcc * u * u, v: gAcc * u, landed: dt >= tLand, tLand }
        },
        data(name) {
          if (!cache[name]) {
            const d = tables[name]
            if (!d)
              throw new Error(
                `no data '${name}' — list it in the panel's "data" (available: ${Object.keys(tables).join(', ') || 'none'})`
              )
            cache[name] = table(name, d.cols, d.n)
          }
          return cache[name]
        },
        // value that follows the voice: keys [[cue or seconds, value], ...] → value now (eased between keys, held outside them).
        // Use it to map data time (or any quantity) so the data's key moments land on the words that name them.
        timeline(keys, e = 'linear') {
          const ks = keys.map(([c, v]) => [resolveCue(c), v]).sort((a, b) => a[0] - b[0])
          if (t <= ks[0][0]) return ks[0][1]
          for (let i = 1; i < ks.length; i++)
            if (t <= ks[i][0])
              return lerp(
                ks[i - 1][1],
                ks[i][1],
                (EASE[e] || EASE.linear)(
                  clamp((t - ks[i - 1][0]) / (ks[i][0] - ks[i - 1][0] || 1e-6))
                )
              )
          return ks.at(-1)[1]
        },
        // number counting from a to b with progress p, formatted with d decimals and thousands commas
        count: (a, b, p, d = 0) =>
          lerp(a, b, clamp(p)).toLocaleString('en-US', {
            minimumFractionDigits: d,
            maximumFractionDigits: d
          }),
        // canvas split into a main area (the subject) and a side column (readouts) — side by side in 16:9, stacked in 9:16
        areas(o = {}) {
          const m = o.margin ?? 30,
            gap = 24,
            f = o.main ?? 0.62
          if (!tall && W > H * 1.15) {
            const mw = (W - 2 * m - gap) * f
            return {
              main: { x: m, y: m, w: mw, h: H - 2 * m },
              side: { x: m + mw + gap, y: m, w: W - 2 * m - gap - mw, h: H - 2 * m }
            }
          }
          const mh = (H - 2 * m - gap) * f
          return {
            main: { x: m, y: m, w: W - 2 * m, h: mh },
            side: { x: m, y: m + mh + gap, w: W - 2 * m, h: H - 2 * m - gap - mh }
          }
        },
        flow,
        fitIn(box, contentW, contentH, draw, o = {}) {
          const pad = Math.max(0, o.pad ?? 8)
          if (
            !validBox(box) ||
            ![contentW, contentH, pad].every(Number.isFinite) ||
            contentW <= 0 ||
            contentH <= 0 ||
            typeof draw !== 'function'
          )
            throw new Error('k.fitIn requires finite positive dimensions and a drawing callback.')
          const width = box.w - 2 * pad
          const height = box.h - 2 * pad
          if (width <= 0 || height <= 0) return
          const scale = Math.min(width / contentW, height / contentH)
          const x = box.x + pad + (width - contentW * scale) * alignment(o.align, 'left', 'right')
          const y = box.y + pad + (height - contentH * scale) * alignment(o.valign, 'top', 'bottom')
          k.group({ x, y, scale, alpha: o.alpha }, () => {
            g.beginPath()
            g.rect(0, 0, contentW, contentH)
            g.clip()
            g.beginPath()
            draw(k)
          })
        },
        metricRow(box, items, o = {}) {
          if (!validBox(box) || !items.length) return
          const column =
            o.dir === 'col' || (o.dir === 'auto' && box.h > box.w * 1.15 && items.length > 1)
          const slots = flow(
            box,
            items.map(() => '1fr'),
            {
              dir: column ? 'col' : 'row',
              gap: Math.min(
                o.gap ?? (column ? 14 : 16),
                (column ? box.h : box.w) / (items.length * 3)
              )
            }
          )
          const width = Math.min(...slots.map(({ w }) => w))
          const values = items.map(({ value }) => String(value))
          const labels = items.map(({ label }) => label)
          const align = o.align ?? 'center'
          const factor = alignment(align, 'left', 'right')
          const slotHeight = Math.min(...slots.map(({ h }) => h))
          const gap = Math.min(4, slotHeight * 0.06)
          const height = slotHeight - gap
          const style = height >= TK.text.value.line + TK.text.label.line ? 'value' : 'valueSm'
          const valueSize = fitPlotSize(k, values, style, width, height)
          const labelSize = fitPlotSize(k, labels, 'label', width, height)
          const scale = Math.min(
            1,
            height / (plotLineHeight(style, valueSize) + plotLineHeight('label', labelSize))
          )
          const valueHeight = plotLineHeight(style, valueSize * scale)
          const labelHeight = plotLineHeight('label', labelSize * scale)
          const alpha = (o.alpha ?? 1) * clamp(o.p ?? 1)
          slots.forEach(({ x, y: top, w, h }, i) => {
            const y = top + (h - gap - valueHeight - labelHeight) / 2
            const left = x + w * factor
            txt(values[i], left, y, style, {
              size: valueSize * scale,
              align,
              baseline: 'top',
              color: items[i].tone,
              alpha
            })
            txt(labels[i], left, y + valueHeight + gap, 'label', {
              size: labelSize * scale,
              align,
              baseline: 'top',
              alpha
            })
          })
        },
        textBox(box, text, o = {}) {
          if (!validBox(box)) return 0
          const layout = fitPlotLabel(k, text, box.w, box.h, o.style ?? 'body')
          const align = o.align ?? 'left'
          const x = box.x + box.w * alignment(align, 'left', 'right')
          const y = box.y + (box.h - layout.height) * alignment(o.valign ?? 'top', 'top', 'bottom')
          drawPlotLabel(txt, layout, x, y, { align, color: o.color, alpha: o.alpha })
          return layout.height
        },
        // a metric (design system rule: the value sits directly above its label). o: { tone, small, align }. Returns the height used.
        metric(x, y, value, label, o = {}) {
          const vs = o.small ? 'valueSm' : 'value',
            V = TK.text[vs],
            Lb = TK.text.label
          txt(String(value), x, y, vs, {
            color: o.tone,
            align: o.align,
            baseline: 'top',
            alpha: o.alpha
          })
          txt(label, x, y + V.line + 4, 'label', {
            align: o.align,
            baseline: 'top',
            alpha: o.alpha
          })
          return V.line + 4 + Lb.line
        },
        // live readouts: rows [[label, value, tone?], ...] — data-style values above small labels; returns the height used
        readouts(x, y, rows, o = {}) {
          const D = TK.text.data,
            Lb = TK.text.label,
            gap = o.gap ?? 18
          let yy = y
          for (const [lab, val, tone] of rows) {
            txt(String(val), x, yy, 'data', { color: tone, baseline: 'top', alpha: o.alpha })
            txt(lab, x, yy + D.line + 4, 'label', { baseline: 'top', alpha: o.alpha })
            yy += D.line + 4 + Lb.line + gap
          }
          return yy - y - gap
        },
        // small comparison bars inside an animation: items [{ label, value, display, tone }], grown by o.p (0→1)
        readoutCard(x, y, w, rows, o = {}) {
          const pad = o.pad ?? 28
          const rowHeight = k.readouts(x, y, rows, { gap: o.gap, alpha: 0 })
          const height = rowHeight + 2 * pad + (o.eyebrow ? TK.text.eyebrow.line + 10 : 0)
          const content = k.card(x, y, w, height, o)
          k.readouts(content.x, content.y, rows, { gap: o.gap, alpha: o.alpha })
          return { x, y, w, h: height }
        },
        seriesPlot: (box, spec, o = {}) =>
          drawChart('seriesPlot', box, () => seriesPlot(k, txt, box, spec, o)),
        matrix: (box, spec, o = {}) => drawChart('matrix', box, () => matrix(k, txt, box, spec, o)),
        intervals: (box, items, o = {}) =>
          drawChart('intervals', box, () => intervals(k, txt, box, items, o)),
        bars(x, y, w, items, o = {}) {
          if (
            items.some(({ value }) => !Number.isFinite(value)) ||
            (o.max != null && !Number.isFinite(o.max))
          )
            throw new Error('k.bars: Supply finite bar values and maximum.')
          const max = o.max ?? items.reduce((highest, { value }) => Math.max(highest, value), 0),
            bh = o.height ?? 32,
            Lb = TK.text.label,
            p = o.p ?? 1
          let yy = y
          for (const it of items) {
            txt(it.label, x, yy, 'label', { baseline: 'top' })
            const by = yy + Lb.line + 6
            k.rect(x, by, w, bh, { fill: 'track', radius: bh / 2 })
            const vw = max > 0 && it.value > 0 ? w * clamp(it.value / max) * clamp(p) : 0
            const inside = vw > 0 && vw + 130 > w
            if (vw > 0) k.rect(x, by, vw, bh, { fill: it.tone || 'gold', radius: bh / 2 })
            txt(
              it.display ?? String(it.value),
              inside ? x + 14 : x + vw + 12,
              by + bh / 2,
              'dataSm',
              {
                color: inside
                  ? ['gold', 'goldSoft', 'track', 'sky'].includes(it.tone || 'gold')
                    ? 'ink'
                    : 'paper'
                  : 'ink'
              }
            )
            yy = by + bh + 20
          }
          return yy - y - 20
        },
        // emphasis for a key event (impact, success, failure, breakthrough): rings + rays expanding with p (0→1)
        burst(x, y, p, o = {}) {
          if (p <= 0 || p >= 1) return
          const r = (o.size ?? 90) * EASE.out(p),
            c = o.tone || 'gold'
          k.circle(x, y, r, { fill: null, stroke: c, width: 6 * (1 - p) + 1, alpha: 1 - p })
          k.circle(x, y, r * 0.6, {
            fill: null,
            stroke: c,
            width: 4 * (1 - p) + 1,
            alpha: (1 - p) * 0.7
          })
          for (let i = 0; i < (o.rays ?? 10); i++) {
            const a = (i / (o.rays ?? 10)) * 2 * Math.PI + 0.3
            k.line(
              x + Math.cos(a) * r * 0.75,
              y + Math.sin(a) * r * 0.75,
              x + Math.cos(a) * r * 1.15,
              y + Math.sin(a) * r * 1.15,
              { stroke: c, width: 4, alpha: 1 - p }
            )
          }
        },
        // screen shake after an event: returns [dx, dy] that fade out over the shake; p is 0→1 through it
        shake(p, amount = 10) {
          if (p <= 0 || p >= 1) return [0, 0]
          const a = amount * (1 - p)
          return [a * Math.sin(p * 61), a * Math.cos(p * 47)]
        },
        // a grid of n cells (trials, wells, samples, pixels) inside a box: calls fn(i, x, y, size) for each cell
        grid(x, y, w, h, n, fn, o = {}) {
          const cols = o.cols ?? Math.ceil(Math.sqrt((n * w) / h)),
            rows = Math.ceil(n / cols),
            gap = o.gap ?? 6
          const s0 = Math.min((w - gap * (cols - 1)) / cols, (h - gap * (rows - 1)) / rows)
          const ox = x + (w - (cols * s0 + gap * (cols - 1))) / 2,
            oy = y + (h - (rows * s0 + gap * (rows - 1))) / 2
          for (let i = 0; i < n; i++)
            fn(i, ox + (i % cols) * (s0 + gap), oy + Math.floor(i / cols) * (s0 + gap), s0)
        },
        // a Lucide icon (design system icon set), centred on (x, y), `size` px. o: { color (default ink), fill, width (stroke px, default size/12), alpha }
        icon(name, x, y, size, o = {}) {
          const P2 = iconPath(name),
            sc = size / 24
          track(x - size / 2, y - size / 2, x + size / 2, y + size / 2, `icon ${name}`)
          g.save()
          g.globalAlpha = clamp(o.alpha ?? 1) * (k._alpha ?? 1)
          g.translate(x - size / 2, y - size / 2)
          g.scale(sc, sc)
          g.lineWidth = (o.width ?? size / 12) / sc
          g.lineCap = 'round'
          g.lineJoin = 'round'
          if (o.fill) {
            g.fillStyle = col(o.fill)
            g.fill(P2)
          }
          g.strokeStyle = col(o.color, C.ink)
          g.stroke(P2)
          g.restore()
        },
        // GENERATOR · a Rubik-style cube, n×n×n, in 3D, centred on (x, y), `size` px across.
        // o: { n (3), yaw, pitch (radians; default a ¾ view), turn: { axis: 'x'|'y'|'z', layer: index 0..n-1, angle (radians) },
        //      stickers: { U, D, F, B, L, R: [n*n colour names] } (default solved), gap (0.08) }
        cube(x, y, size, o = {}) {
          const n = o.n ?? 3,
            N = NAT()
          const DEF = {
            U: 'surface',
            D: 'goldSoft',
            F: N.red || '#C0392B',
            B: 'warn',
            L: 'blue',
            R: N.leaf || '#4E8A3E'
          }
          const yaw = o.yaw ?? -0.62,
            pitch = o.pitch ?? 0.52,
            gap = o.gap ?? 0.08,
            h0 = (n - 1) / 2
          const rot = (v, ax, a) => {
            const [c, s0] = [Math.cos(a), Math.sin(a)]
            const [X, Y, Z] = v
            return ax === 'x'
              ? [X, Y * c - Z * s0, Y * s0 + Z * c]
              : ax === 'y'
                ? [X * c + Z * s0, Y, -X * s0 + Z * c]
                : [X * c - Y * s0, X * s0 + Y * c, Z]
          }
          const view = (v) => rot(rot(v, 'y', yaw), 'x', pitch)
          const unit = size / (n * 1.75)
          const faces = []
          const FACE = {
            U: [[0, -1, 0], (i, j) => j === 0, (i, j, k2) => i + k2 * n],
            D: [[0, 1, 0], (i, j) => j === n - 1, (i, j, k2) => i + (n - 1 - k2) * n],
            F: [[0, 0, -1], (i, j, k2) => k2 === 0, (i, j) => i + j * n],
            B: [[0, 0, 1], (i, j, k2) => k2 === n - 1, (i, j) => n - 1 - i + j * n],
            L: [[-1, 0, 0], (i) => i === 0, (i, j, k2) => n - 1 - k2 + j * n],
            R: [[1, 0, 0], (i) => i === n - 1, (i, j, k2) => k2 + j * n]
          }
          for (let i = 0; i < n; i++)
            for (let j = 0; j < n; j++)
              for (let k2 = 0; k2 < n; k2++) {
                const c0 = [i - h0, j - h0, k2 - h0]
                const t = o.turn,
                  inLayer = t && { x: i, y: j, z: k2 }[t.axis] === t.layer
                for (const [fk, [nv, has, idx]] of Object.entries(FACE)) {
                  if (!has(i, j, k2)) continue
                  // face corners in cubie-local space
                  const ax = nv[0] ? 0 : nv[1] ? 1 : 2,
                    u = [0, 1, 2].filter((q) => q !== ax)
                  const corner = (a, b) => {
                    const v = [...c0]
                    v[ax] += nv[ax] * 0.5
                    v[u[0]] += a * (0.5 - gap / 2)
                    v[u[1]] += b * (0.5 - gap / 2)
                    return v
                  }
                  let pts = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)],
                    nrm = nv
                  if (inLayer) {
                    pts = pts.map((v) => rot(v, t.axis, t.angle))
                    nrm = rot(nv, t.axis, t.angle)
                  }
                  const nvw = view(nrm)
                  if (nvw[2] >= -0.02) continue // facing away
                  const pv = pts.map(view),
                    depth = pv.reduce((a2, v) => a2 + v[2], 0) / 4
                  const st =
                    (o.stickers && o.stickers[fk] && o.stickers[fk][idx(i, j, k2)]) || DEF[fk]
                  faces.push({
                    pv,
                    depth,
                    color: N[st] || st,
                    shade: 0.75 + 0.25 * Math.abs(nvw[1] < 0 ? -nvw[1] : nvw[2])
                  })
                }
              }
          // body (black core) then stickers, back to front
          faces.sort((a2, b2) => b2.depth - a2.depth)
          for (const f of faces) {
            const P = f.pv.map(([X, Y]) => [x + X * unit, y + Y * unit])
            k.poly(P, { close: true, fill: 'ink', stroke: 'ink', width: unit * gap * 1.6 })
            k.poly(P, { close: true, fill: f.color, alpha: 1 })
            k.poly(P, { close: true, fill: '#000', alpha: (1 - f.shade) * 0.6 })
          }
        },
        // GENERATOR · a network: layers (e.g. [4, 6, 6, 3], drawn left→right) or a radial cluster (o.nodes).
        // o: { layers, nodes, w, h, seed, p (0→1 grows in), pulse (0→1 signal travelling left→right), active: [node indices], tone }
        network(x, y, w, h, o = {}) {
          const pts = [],
            edges = [],
            seed = o.seed ?? 5
          if (o.layers) {
            o.layers.forEach((cnt, li) => {
              for (let q = 0; q < cnt; q++)
                pts.push({
                  x: x + (o.layers.length === 1 ? w / 2 : (li / (o.layers.length - 1)) * w),
                  y: y + (cnt === 1 ? h / 2 : (q / (cnt - 1)) * h),
                  l: li
                })
            })
            for (let a2 = 0; a2 < pts.length; a2++)
              for (let b2 = 0; b2 < pts.length; b2++)
                if (pts[b2].l === pts[a2].l + 1 && hash(a2 * 31 + b2 + seed) < (o.density ?? 0.7))
                  edges.push([a2, b2])
          } else {
            const n0 = o.nodes ?? 24
            for (let q = 0; q < n0; q++) {
              const a3 = q * 2.39996 + hash(q + seed),
                r3 = Math.sqrt((q + 0.5) / n0)
              pts.push({
                x: x + w / 2 + (Math.cos(a3) * r3 * w) / 2,
                y: y + h / 2 + (Math.sin(a3) * r3 * h) / 2,
                l: 0
              })
            }
            for (let a2 = 0; a2 < n0; a2++) {
              const near = pts
                .map((q, b2) => [Math.hypot(q.x - pts[a2].x, q.y - pts[a2].y), b2])
                .sort((u1, u2) => u1[0] - u2[0])
                .slice(1, 3)
              for (const [, b2] of near) if (a2 < b2) edges.push([a2, b2])
            }
          }
          const p = o.p ?? 1,
            act = new Set(o.active || []),
            layersN = o.layers ? o.layers.length : 1
          for (const [a2, b2] of edges) {
            const A2 = pts[a2],
              B2 = pts[b2],
              ep = clamp(p * 1.4 - (A2.l / Math.max(1, layersN)) * 0.4)
            if (ep <= 0) continue
            k.line(A2.x, A2.y, lerp(A2.x, B2.x, ep), lerp(A2.y, B2.y, ep), {
              stroke: act.has(a2) && act.has(b2) ? o.tone || 'gold' : 'line',
              width: act.has(a2) && act.has(b2) ? 3 : 1.5,
              alpha: 0.8
            })
            if (o.pulse != null && o.layers) {
              const pu = o.pulse * (layersN - 1) - A2.l
              if (pu > 0 && pu < 1)
                k.circle(lerp(A2.x, B2.x, pu), lerp(A2.y, B2.y, pu), 3.5, {
                  fill: o.tone || 'gold'
                })
            }
          }
          pts.forEach((q, i3) => {
            const np = clamp(p * 1.4 - (q.l / Math.max(1, layersN)) * 0.4)
            if (np > 0)
              k.circle(q.x, q.y, (o.r ?? 9) * EASE.outBack(np), {
                fill: act.has(i3) ? o.tone || 'gold' : 'ink',
                stroke: 'surface',
                width: 2
              })
          })
          return pts
        },
        // GENERATOR · a molecule from atoms + bonds, fitted into a box centred on (x, y), `size` px across.
        // atoms: [{ el: 'C'|'O'|'N'|'H'|'S'|'P'|…, x, y }] (any units), bonds: [[i, j, order]]. o: { rotate, p (0→1 grows in), labels }
        molecule(x, y, size, atoms, bonds = [], o = {}) {
          const N = NAT(),
            EL = {
              C: 'ink',
              O: N.red || '#C0392B',
              N: 'blue',
              H: 'surface',
              S: 'goldSoft',
              P: N.amber || '#C98A2B',
              Cl: N.leaf || '#4E8A3E',
              F: N.leaf || '#4E8A3E'
            }
          const R0 = { H: 0.55, C: 0.8, N: 0.8, O: 0.8 }
          const xs = atoms.map((a2) => a2.x),
            ys = atoms.map((a2) => a2.y),
            cx0 = (Math.min(...xs) + Math.max(...xs)) / 2,
            cy0 = (Math.min(...ys) + Math.max(...ys)) / 2
          const span =
              Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 1) + 2,
            sc = size / span,
            rr = o.rotate || 0,
            p = o.p ?? 1
          const P = atoms.map((a2) => {
            const dx = a2.x - cx0,
              dy = a2.y - cy0
            return [
              x + (dx * Math.cos(rr) - dy * Math.sin(rr)) * sc,
              y + (dx * Math.sin(rr) + dy * Math.cos(rr)) * sc
            ]
          })
          for (const [i3, j3, ord = 1] of bonds) {
            const [a2, b2] = [P[i3], P[j3]],
              bp = clamp(p * 1.5 - 0.3)
            if (bp <= 0) continue
            const nx = -(b2[1] - a2[1]),
              ny = b2[0] - a2[0],
              L = Math.hypot(nx, ny) || 1,
              off = sc * 0.13
            for (let m = 0; m < ord; m++) {
              const s3 = (m - (ord - 1) / 2) * off
              k.line(
                a2[0] + (nx / L) * s3,
                a2[1] + (ny / L) * s3,
                lerp(a2[0], b2[0], bp) + (nx / L) * s3,
                lerp(a2[1], b2[1], bp) + (ny / L) * s3,
                { stroke: 'steel', width: Math.max(2, sc * 0.08) }
              )
            }
          }
          atoms.forEach((a2, i3) => {
            const ap = clamp(p * 1.5 - (i3 / atoms.length) * 0.5)
            if (ap <= 0) return
            const r3 = sc * 0.38 * (R0[a2.el] ?? 0.9) * EASE.outBack(ap)
            k.circle(P[i3][0], P[i3][1], r3, {
              fill: EL[a2.el] || 'steel',
              stroke: a2.el === 'H' ? 'line' : null,
              width: 2
            })
            if (o.labels !== false && a2.el !== 'C' && a2.el !== 'H' && r3 > 14)
              txt(a2.el, P[i3][0], P[i3][1] + 1, 'tag', {
                align: 'center',
                color: a2.el === 'S' ? 'ink' : 'paper'
              })
          })
        },
        // a designed subject (subjects/<name>.json): drawn centred on (x, y), `width` px wide. o: { flip, rotate, alpha }
        subject(name, x, y, width, o = {}) {
          const S0 = (window.DATA.subjects || {})[name]
          if (!S0)
            throw new Error(
              `no subject '${name}' (available: ${Object.keys(window.DATA.subjects || {}).join(', ') || 'none'})`
            )
          const B = boundsOf(S0),
            sc = width / B.w,
            h0 = B.h * sc
          k.group({ x, y, rotate: o.rotate, alpha: o.alpha }, () => {
            g.save()
            g.scale(o.flip ? -sc : sc, sc)
            g.translate(-(B.x + B.w / 2), -(B.y + B.h / 2))
            g.globalAlpha = clamp(o.alpha ?? 1) * (k._alpha ?? 1)
            renderSubject(g, S0, col, (x0, y0, x1, y1) => track(x0, y0, x1, y1, `subject ${name}`))
            g.restore()
          })
          return { w: width, h: h0 }
        },
        // where a named point of a subject (its "anchors", e.g. a nozzle or a wheel) lands when drawn with k.subject(name, x, y, width)
        anchor(name, key, x, y, width, o = {}) {
          const S0 = (window.DATA.subjects || {})[name],
            a = S0 && S0.anchors && S0.anchors[key]
          if (!a)
            throw new Error(
              `subject '${name}' has no anchor '${key}' (anchors: ${Object.keys((S0 && S0.anchors) || {}).join(', ') || 'none'})`
            )
          const B = boundsOf(S0),
            sc = width / B.w
          return [
            x + (o.flip ? -1 : 1) * (a[0] - (B.x + B.w / 2)) * sc,
            y + (a[1] - (B.y + B.h / 2)) * sc
          ]
        },
        // shapes · o: { fill, stroke, width, alpha, dash, shadow }
        rect(x, y, w, h, o = {}) {
          const s = style(o, closedShapeFill(o), null)
          track(x, y, x + w, y + h, 'rect', !o.cardBackground)
          g.beginPath()
          g.roundRect ? g.roundRect(x, y, w, h, o.radius ?? 0) : g.rect(x, y, w, h)
          paint(s)
        },
        circle(x, y, r, o = {}) {
          const s = style(o, closedShapeFill(o), null)
          track(x - r, y - r, x + r, y + r, 'circle')
          g.beginPath()
          g.arc(x, y, Math.max(0, r), 0, 2 * Math.PI)
          paint(s)
        },
        ellipse(x, y, rx, ry, o = {}) {
          const s = style(o, closedShapeFill(o), null)
          track(x - rx, y - ry, x + rx, y + ry, 'ellipse')
          g.beginPath()
          g.ellipse(x, y, Math.max(0, rx), Math.max(0, ry), o.rotate || 0, 0, 2 * Math.PI)
          paint(s)
        },
        line(x1, y1, x2, y2, o = {}) {
          const s = style(o, null, C.ink)
          track(Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2), 'line')
          g.beginPath()
          g.moveTo(x1, y1)
          g.lineTo(x2, y2)
          paint(s)
        },
        // points [[x,y],...]; o.close fills a shape; o.smooth draws a curve through the points
        poly(pts, o = {}) {
          if (!pts.length) return
          const s = style(o, o.close ? closedShapeFill(o) : null, o.close ? null : C.ink)
          track(
            Math.min(...pts.map((q) => q[0])),
            Math.min(...pts.map((q) => q[1])),
            Math.max(...pts.map((q) => q[0])),
            Math.max(...pts.map((q) => q[1])),
            'poly'
          )
          g.beginPath()
          g.moveTo(pts[0][0], pts[0][1])
          if (o.smooth && pts.length > 2) {
            for (let i = 1; i < pts.length - 1; i++) {
              const mx = (pts[i][0] + pts[i + 1][0]) / 2,
                my = (pts[i][1] + pts[i + 1][1]) / 2
              g.quadraticCurveTo(pts[i][0], pts[i][1], mx, my)
            }
            g.lineTo(pts.at(-1)[0], pts.at(-1)[1])
          } else for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1])
          if (o.close) g.closePath()
          paint(s)
        },
        // SVG path data, drawn at (x, y) with scale; o.box = [w, h] of the path's own coordinates, for the off-canvas check
        path(d, x = 0, y = 0, scale = 1, o = {}) {
          const s = style(o, closedShapeFill(o), null)
          g.save()
          g.translate(x, y)
          g.scale(scale, scale)
          if (o.box) track(0, 0, o.box[0], o.box[1], 'path')
          g.lineWidth = (o.width ?? 3) / scale
          const P = new Path2D(d)
          if (s.fill) {
            g.fillStyle = s.fill
            g.fill(P)
          }
          if (s.stroke) {
            g.strokeStyle = s.stroke
            g.stroke(P)
          }
          g.restore()
          g.globalAlpha = 1
        },
        arrow(x1, y1, x2, y2, o = {}) {
          const s = style(o, null, C.ink),
            a = Math.atan2(y2 - y1, x2 - x1),
            hd = o.head ?? 16
          track(Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2), 'arrow')
          g.beginPath()
          g.moveTo(x1, y1)
          g.lineTo(x2, y2)
          g.moveTo(x2 - hd * Math.cos(a - 0.45), y2 - hd * Math.sin(a - 0.45))
          g.lineTo(x2, y2)
          g.lineTo(x2 - hd * Math.cos(a + 0.45), y2 - hd * Math.sin(a + 0.45))
          paint(s)
        },
        // text in a named style (tokens.json): o: { style, color, align: left|center|right, baseline: middle|top|bottom, alpha }
        // styles: display, section, cardTitle, value, valueSm, heading, body, label, eyebrow, data, dataSm, tag
        text(str, x, y, o = {}) {
          if (
            (o.size != null || o.font != null || o.weight != null) &&
            diag.freeText.length < 8 &&
            !diag.freeText.includes(String(str))
          )
            diag.freeText.push(String(str))
          return txt(str, x, y, o.style || 'body', o)
        },
        // small pill tag: tone ink|gold|good|bad|muted|paper
        label: (str, x, y, o = {}) => drawBadge(str, x, y, o),
        // Queue upright annotations so point values drawn later in the frame take priority.
        chartLabel(str, x, y, o = {}) {
          const anchor = g.getTransform().transformPoint({ x, y })
          chartLabels.push({
            str,
            x: anchor.x / dpr,
            y: anchor.y / dpr,
            tone: o.tone ?? 'paper',
            lineColor: o.lineColor ?? 'steel',
            bounds:
              o.bounds &&
              transformedBounds(
                o.bounds.x,
                o.bounds.y,
                o.bounds.x + o.bounds.w,
                o.bounds.y + o.bounds.h
              ),
            alpha: (o.alpha ?? 1) * (k._alpha ?? 1)
          })
        },
        // a card in the house style (white surface, border, soft shadow, rounded): optional eyebrow/title; returns the inner box
        card(x, y, w, h, o = {}) {
          const pad = o.pad ?? 28
          k.rect(x, y, w, h, {
            fill: 'surface',
            stroke: 'border',
            width: 1.5,
            radius: TK.radius.inner,
            shadow: true,
            cardBackground: true,
            alpha: o.alpha
          })
          if ((o.alpha ?? 1) * (k._alpha ?? 1) > 0.5)
            cards.push(transformedBounds(x, y, x + w, y + h))
          let iy = y + pad
          if (o.eyebrow) {
            txt(o.eyebrow, x + pad, iy, 'eyebrow', { baseline: 'top', alpha: o.alpha })
            iy += TK.text.eyebrow.line + 10
          }
          if (o.title) {
            txt(o.title, x + pad, iy, 'cardTitle', { baseline: 'top', alpha: o.alpha })
            iy += TK.text.cardTitle.line + 12
          }
          return { x: x + pad, y: iy, w: w - 2 * pad, h: y + h - pad - iy }
        },
        // brand motif · concentric rings (design system): grows in with o.p; o: { n, tone, alpha, width }
        rings(x, y, r, o = {}) {
          const n = o.n ?? 4,
            p = o.p ?? 1
          for (let i = 1; i <= n; i++) {
            const pi = clamp(p * n - (i - 1))
            if (pi > 0)
              k.circle(x, y, ((r * i) / n) * EASE.out(pi), {
                fill: null,
                stroke: o.tone || 'border',
                width: o.width ?? 2,
                alpha: (o.alpha ?? 1) * pi
              })
          }
        },
        // brand motif · sparse connected nodes around a core (design system): radial links from (x, y) to n dots; o: { n, seed, p, tone }
        nodes(x, y, r, o = {}) {
          const n = o.n ?? 10,
            p = o.p ?? 1,
            seed = o.seed ?? 3
          for (let i = 0; i < n; i++) {
            const a = (i / n) * 2 * Math.PI + hash(i + seed) * 0.5,
              rr = r * (0.55 + 0.45 * hash(i * 3 + seed)),
              pi = clamp(p * n * 0.6 - i * 0.6 + 0.6)
            if (pi <= 0) continue
            const nx = x + Math.cos(a) * rr * EASE.out(pi),
              ny = y + Math.sin(a) * rr * EASE.out(pi)
            k.line(x, y, nx, ny, {
              stroke: o.tone || 'border',
              width: 1.5,
              alpha: (o.alpha ?? 1) * pi
            })
            k.circle(nx, ny, 3 + 4 * hash(i + seed * 7), {
              fill: o.tone === 'gold' && i % 3 === 0 ? 'gold' : 'ink',
              alpha: (o.alpha ?? 1) * pi
            })
          }
        },
        // stamped verdict that pops in with progress p (0→1): tone good|bad
        stamp(str, x, y, p, o = {}) {
          if (p <= 0) return
          const sc2 = lerp(1.6, 1, EASE.outBack(clamp(p)))
          k.group({ x, y, scale: sc2 * 1.25, alpha: clamp(p * 2), rotate: o.rotate ?? -0.05 }, () =>
            k.label(`${o.tone === 'bad' ? '✕' : '✓'} ${str}`, 0, 0, {
              tone: o.tone || 'good',
              shadow: true
            })
          )
        },
        // bar gauge: value 0→1 · o: { tone, label, vertical, track }
        gauge(x, y, w, h, value, o = {}) {
          const v = clamp(value)
          k.rect(x, y, w, h, { fill: o.track || 'track', radius: Math.min(w, h) / 2 })
          if (v > 0.002)
            o.vertical
              ? k.rect(x, y + h * (1 - v), w, h * v, { fill: o.tone || 'gold', radius: w / 2 })
              : k.rect(x, y, w * v, h, { fill: o.tone || 'gold', radius: h / 2 })
          if (o.label)
            txt(o.label, o.vertical ? x + w / 2 : x, o.vertical ? y + h + 22 : y - 18, 'label', {
              align: o.vertical ? 'center' : 'left'
            })
        },
        // camera: brings (o.x, o.y) to the canvas centre (or o.to: [x, y]) at o.zoom (1 = as drawn); what runs past the
        // canvas edge inside it is cropped by the shot, not reported. Draw readouts and labels after it, outside the camera.
        camera(o, fn2) {
          if (typeof fn2 !== 'function')
            throw new TypeError('k.camera(options, draw) requires a drawing function.')
          const z = o.zoom ?? 1,
            [tx, ty] = o.to || [W / 2, H / 2]
          g.save()
          g.beginPath()
          g.rect(0, 0, W, H)
          g.clip()
          g.translate(tx, ty)
          g.scale(z, z)
          g.translate(-(o.x ?? W / 2), -(o.y ?? H / 2))
          const pc = k._cam
          k._cam = true
          try {
            fn2()
          } finally {
            k._cam = pc
            g.restore()
          }
        },
        // transforms: everything drawn inside fn is moved / scaled / rotated (radians) / faded together
        group(o, fn2) {
          if (typeof fn2 !== 'function')
            throw new TypeError('k.group(options, draw) requires a drawing function.')
          g.save()
          g.translate(o.x || 0, o.y || 0)
          if (o.rotate) g.rotate(o.rotate)
          if (o.scale != null) g.scale(o.scale, o.scaleY ?? o.scale)
          const pa = k._alpha
          k._alpha = (pa ?? 1) * (o.alpha ?? 1)
          try {
            fn2()
          } finally {
            k._alpha = pa
            g.restore()
          }
        },
        // deterministic particles (exhaust, sparks, flow, dust). Each particle is born at time te and lives `life` seconds.
        // o: { from: te => [x, y] (emitter position at birth), on: te => bool (emitting?), rate (per s), life, angle (deg, 90 = down),
        //      spread (deg), speed (px/s), gravity (px/s²), size, grow (size gained over life), color, alpha, seed }
        particles(o) {
          o = { ...(PRESET[o.preset] || {}), ...o }
          const rate = o.rate ?? 60,
            life = o.life ?? 1,
            seed = o.seed ?? 1
          for (let n = Math.ceil((t - life) * rate); n <= Math.floor(t * rate); n++) {
            const te = n / rate,
              age = t - te
            if (age < 0 || te < 0 || (o.on && !o.on(te))) continue
            const r1 = hash(n * 7.1 + seed),
              r2 = hash(n * 3.7 + seed * 2),
              r3 = hash(n * 1.3 + seed * 3)
            const [x0, y0] = o.from ? o.from(te) : [W / 2, H / 2]
            const ang = (((o.angle ?? 90) + (r1 - 0.5) * (o.spread ?? 30)) * Math.PI) / 180,
              sp = (o.speed ?? 200) * (0.6 + 0.8 * r2)
            let x = x0 + Math.cos(ang) * sp * age,
              y = y0 + Math.sin(ang) * sp * age + 0.5 * (o.gravity ?? 0) * age * age
            if (o.floor != null && y > o.floor) {
              const over = y - o.floor
              y = o.floor - over * 0.15
              x += (r3 < 0.5 ? -1 : 1) * over * 0.9
            }
            const f = age / life,
              size = (o.size ?? 10) + (o.grow ?? 20) * f
            g.globalAlpha = clamp((o.alpha ?? 0.5) * (1 - f)) * (k._alpha ?? 1)
            g.fillStyle = col(o.color, C.sky)
            g.beginPath()
            g.arc(x, y, size, 0, 2 * Math.PI)
            g.fill()
          }
          g.globalAlpha = 1
        }
      }

      seed = 1 // the same sequence every frame: Math.random() gives a stable pattern, not flicker (vary on purpose with k.rand(n))
      try {
        fn(
          k,
          MATH,
          NoDate,
          { now: () => t * 1000 },
          wall('requestAnimationFrame'),
          wall('setTimeout'),
          wall('setInterval')
        )
        if (chartLabels.length) {
          g.save()
          try {
            g.setTransform(dpr, 0, 0, dpr, 0, 0)
            const occupied = texts.map((text) => text.r)
            for (const label of chartLabels) {
              const { str, x, y, tone, lineColor, alpha } = label
              if (alpha <= 0) continue
              const region = chartLabelRegion(label, W, H, cards)
              let gap = 8
              let size = TK.text.tag.size
              if (label.bounds) {
                const width = region[2] - region[0]
                const height = region[3] - region[1]
                if (width <= 0 || height <= 0) continue
                gap = Math.min(gap, width / 10, height / 10)
                size *= Math.min(
                  1,
                  ((width - 2 * gap) * 0.99) / tagWidth(str, size),
                  ((height - 2 * gap) * 0.99) / (size * 1.75)
                )
              }
              const w = tagWidth(str, size)
              const h = size * 1.75
              const [bx, by] = chartLabelPosition(label, w, h, { W, H, region, gap }, occupied, occ)
              const edgeX = clamp(x, bx, bx + w)
              const edgeY = clamp(y, by, by + h)
              if (Math.hypot(x - edgeX, y - edgeY) >= 8)
                k.line(x, y, edgeX, edgeY, { stroke: lineColor, width: 2, alpha })
              drawBadge(str, bx, by + h / 2, { align: 'left', tone, alpha }, size)
              occupied.push([bx, by, bx + w, by + h])
            }
          } finally {
            g.restore()
          }
        }
      } catch (e) {
        const msg = String((e && e.message) || e)
        if (!diag.errors.includes(msg)) diag.errors.push(msg)
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        g.clearRect(0, 0, W, H)
      }
      if (window.__CHECK) {
        scanLayer(t, texts, occ)
        pixelCells(occ)
      }
      // text that collides with other text
      for (let i = 0; i < texts.length; i++)
        for (let j = i + 1; j < texts.length; j++) {
          const a = texts[i].r,
            b = texts[j].r,
            ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]),
            oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
          const area = Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
          if (ox > 2 && oy > 2 && ox * oy > 0.15 * area) {
            const key = `"${texts[i].str}" / "${texts[j].str}"`,
              shape = key.replace(/[\d.,]+/g, '#')
            if (diag.textHits.length < 10 && !diag.textHits.some((x) => x.shape === shape))
              diag.textHits.push({ key, shape, t: +t.toFixed(2), depth: Math.round(oy) })
          }
        }
      for (const { str, r } of texts) {
        const owns = (c) =>
          contains(c, r[0] + 1, r[1] + 1) || contains(c, (r[0] + r[2]) / 2, (r[1] + r[3]) / 2)
        const owner = cards.findLast(owns)
        for (const c of owner ? [owner] : cards) {
          // A detached label can still belong to a column of readouts on the card.
          if (
            !owner &&
            !(
              r[0] >= c[0] &&
              r[2] <= c[2] + 4 &&
              r[1] < c[3] + 90 &&
              r[3] > c[1] - 90 &&
              texts.some(
                (other) =>
                  other.r !== r &&
                  Math.abs(other.r[0] - r[0]) < 2 &&
                  contains(c, (other.r[0] + other.r[2]) / 2, (other.r[1] + other.r[3]) / 2)
              )
            )
          )
            continue
          const by = Math.max(c[0] - r[0], c[1] - r[1], r[2] - c[2], r[3] - c[3])
          const shape = str.replace(/[\d.,]+/g, '#')
          if (
            by > 3 &&
            diag.cardSpill.length < 8 &&
            !diag.cardSpill.some((hit) => hit.shape === shape)
          )
            diag.cardSpill.push({ str, shape, by: Math.round(by), t: +t.toFixed(2) })
        }
      }
      diag.cover = Math.max(diag.cover, occ.reduce((a, b) => a + Number(b !== 0), 0) / occ.length)
      diag.frames++
    }
    const signature = () => {
      const d = g.getImageData(0, 0, cv.width, cv.height).data
      let s = 0,
        ink = 0
      for (let i = 0; i < d.length; i += 64) {
        s = (s * 31 + d[i] + d[i + 1] * 3 + d[i + 3] * 7) % 1000000007
        if (d[i + 3] > 10) ink++
      }
      if (layer.firstChild) {
        s = (s * 31 + strHash(layer.innerHTML)) % 1000000007
        ink += layer.querySelectorAll('*').length
      }
      return { s, ink }
    }
    // cells of the 16×10 occupancy grid with visible canvas pixels (whatever drew them)
    const pixelCells = (occ) => {
      const d = g.getImageData(0, 0, cv.width, cv.height).data,
        cw = cv.width,
        ch = cv.height
      for (let cy = 0; cy < 10; cy++)
        for (let cx = 0; cx < 16; cx++) {
          if (occ[cy * 16 + cx]) continue
          let hit = 0
          for (let sy = 1; sy < 6 && !hit; sy++)
            for (let sx = 1; sx < 6 && !hit; sx++) {
              const px = Math.floor(((cx + sx / 6) * cw) / 16),
                py = Math.floor(((cy + sy / 6) * ch) / 10)
              if (d[(py * cw + px) * 4 + 3] > 40) hit = 1
            }
          if (hit) occ[cy * 16 + cx] = 1
        }
    }
    // the open layer, measured as rendered: overflow, text styles and overlaps, numbers, colours, occupancy, CSS clocks
    const scanLayer = (t, texts, occ) => {
      if (!layer.firstChild) return
      const Lr = layer.getBoundingClientRect()
      if (!Lr.width) return
      const s = Lr.width / W
      if (
        layer.getAnimations &&
        layer.getAnimations({ subtree: true }).length &&
        !diag.errors.some((e) => e.startsWith('CSS animation'))
      )
        diag.errors.push(
          'CSS animations/transitions run on the wall clock — set styles from k.t every frame instead'
        )
      for (const el of layer.querySelectorAll('*')) {
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue
        const R = el.getBoundingClientRect()
        if (R.width * R.height < 1) continue
        const r = [
            (R.left - Lr.left) / s,
            (R.top - Lr.top) / s,
            (R.right - Lr.left) / s,
            (R.bottom - Lr.top) / s
          ],
          tag = el.tagName.toLowerCase()
        const over = Math.max(-r[0], -r[1], r[2] - W, r[3] - H)
        if (
          over > 4 &&
          !el.closest('[data-crop]') &&
          diag.outside.length < 12 &&
          !diag.outside.some((o) => o.what === `<${tag}>`)
        )
          diag.outside.push({ what: `<${tag}>`, by: Math.round(over), t: +t.toFixed(2) })
        if (r[2] - r[0] < W * 0.98 || r[3] - r[1] < H * 0.98) {
          const c0 = Math.max(0, Math.floor((r[0] / W) * 16)),
            c1 = Math.min(15, Math.floor((r[2] / W) * 16)),
            r0 = Math.max(0, Math.floor((r[1] / H) * 10)),
            r1 = Math.min(9, Math.floor((r[3] / H) * 10))
          for (let cy = r0; cy <= r1; cy++) for (let cx = c0; cx <= c1; cx++) occ[cy * 16 + cx] = 1
        }
        for (const prop of ['color', 'backgroundColor', 'fill', 'stroke', 'borderTopColor']) {
          const v = cs[prop]
          if (v && v !== 'none' && !/^url/.test(v)) col(v)
        }
        if (cs.backgroundImage && cs.backgroundImage !== 'none')
          (cs.backgroundImage.match(/rgba?\([^)]*\)/g) || []).forEach((c) => col(c))
        const own = [...el.childNodes]
          .filter((n) => n.nodeType === 3 && n.textContent.trim())
          .map((n) => n.textContent.trim())
          .join(' ')
        if (own) {
          let size = parseFloat(cs.fontSize)
          if (el instanceof SVGElement && el.getScreenCTM) {
            const m = el.getScreenCTM()
            if (m) size *= Math.hypot(m.a, m.b) / s
          }
          if (
            !styleOf(size, cs.fontFamily) &&
            diag.freeText.length < 8 &&
            !diag.freeText.includes(own)
          )
            diag.freeText.push(own)
          if (size < TK.minTextSize - 0.5 && !diag.small.includes(own)) diag.small.push(own)
          if (!diag.last.includes(own)) diag.last.push(own)
          if (+cs.opacity > 0.5) texts.push({ str: own, r })
        }
      }
    }
    return { draw, diag, signature, W, H }
  }

  window.Kit = {
    create,
    C,
    renderSubject: (g, subj) => renderSubject(g, subj, col),
    partsOf,
    boundsOf
  }
})()
