/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Descriptive parenthetical qualifiers do not turn a coordinated finite
// Figure subject into a caption. Parse each reference once; punctuation after
// an ordinal or after the list still belongs to a genuine caption title.
export function isCoordinatedFigureSubject(text) {
  let tail = text,
    count = 0
  for (;;) {
    const label = /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\b/iu.exec(tail)
    if (!label) return false
    tail = tail.slice(label[0].length)
    const qualifier = /^\s*\(([\p{L}\p{N}\s-]+)\)/u.exec(tail)
    if (qualifier) tail = tail.slice(qualifier[0].length)
    count++
    const separator = /^\s*(?:,\s*(?:(?:and|&)\s+)?|(?:and|&)\s+)/iu.exec(tail)
    if (!separator) break
    tail = tail.slice(separator[0].length)
  }
  return (
    count >= 2 &&
    /^\s+(?:(?:also|further)\s+)?(?:show(?:s)?|compare(?:s)?|illustrate(?:s)?|depict(?:s)?|present(?:s)?|describe(?:s)?|demonstrate(?:s)?)\b/iu.test(
      tail
    )
  )
}

export function captionKind(text) {
  // Normalize every compact reference before applying the coordinated-subject
  // guards, including the second reference in a running sentence.
  text = (text ?? '').replace(/\bFig\.(?=\d)/gi, 'Fig. ')
  // A punctuation-delimited alphabetic ordinal uses the same caption grammar
  // as a numbered title. This local alias never changes displayed source text.
  text = text.replace(/^((?:Fig\.?|Figure)\s+)[A-Z](?=[.:]\s+\p{L})/u, '$11')
  if (isCoordinatedFigureSubject(text ?? '')) return undefined
  if (
    /^(?:Figure|Fig\.)\s+[A-Z]?\d+\s+\((?:Appendix|Supplement(?:ary)?(?: material)?)\)\s+(?:shows?|illustrates?|depicts?|presents?|describes?)\b/iu.test(
      text
    )
  )
    return undefined
  // A printed supplementary ordinal may use several letters. Classify only
  // its punctuation-delimited title through the existing single-letter
  // grammar; the source label and all prose-reference guards remain intact.
  text = (text ?? '').replace(
    /^((?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure)\s+)[A-Z]{2,3}(\d+(?:\.\d+)*)(?=[.:]\s+\p{L})/iu,
    '$1S$2'
  )
  // A same-page continued block can carry only its ordinal and source row
  // range. Require the entire label so narrative uses of "continued" stay prose.
  if (
    /^(?:Table|Tab\.?)\s+(?:[A-Z]?\d+(?:\.\d+)*|[A-Z]\.\d+|[IVXLCDM]+)\s*,\s*(?:continued|contd\.?)(?:\s+\((?:items|rows)\s+\d+\s*[-–]\s*\d+\))?\.?$/i.test(
      text?.trim() ?? ''
    )
  )
    return 'table'
  // Preserve the printed label; these substitutions are only classification
  // aliases. Finite-verb references remain prose in each supported language.
  if (
    /^(?:Figura|Tabla|▶?\s*(?:Abb\.|Tab\.))\s*[A-Z]?\d+\.?\s+(?:muestra|muestran|presenta|presentan|ilustra|ilustran|se\s+(?:muestra|presenta)|zeigt|zeigen|enthält|enthalten|stellt|stellen)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // These numbered references are paragraph prose rather than captions. The
  // citation form is especially distinctive. Panel references with a sentence
  // opener and unpunctuated quantifier references are likewise paragraph prose.
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+of\s+[\p{L}][\p{L}-]*(?:\s+et\s+al\.)?\s*\(\d{4}[a-z]?\)/iu.test(
      text ?? ''
    )
  )
    return undefined
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+\((?:left|right|top|bottom|middle|center|centre|[A-Za-z])\)\.\s+(?:The|This|These|Those|Our|Their|It|They)\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+\(Section\s+[^)]+\)\.\s+(?:The|This|These|Those|Our|Their|It|They)\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*[.:]\s+(?:The|This|These|Those|Our|Their|It|They)\b[^.!?]{0,180}\b(?:in|from|of|after)\s+\[\d+\]\s+(?:is|are|was|were)\s+to\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+(?:all|both|each)\b/i.test(text ?? '')
  )
    return undefined
  // A numbered figure reference can be split at the start of a paragraph
  // before a short sentence opener. Keep these narrow prose shapes out of
  // caption ownership while preserving ordinary noun titles.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*[,:]\s+(?:we|our)\s+(?:show|present|compare|evaluate|report|describe|visuali[sz]e|plot)\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*[.:]\s+(?:Therefore|Thus),?\b/i.test(text ?? '') ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+and\s+Appendix\s+Tab\.?\s+[A-Z]?\d+\s+(?:we|our)\b/i.test(
      text ?? ''
    ) ||
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*(?:\s+and\s+(?:(?:Fig\.?|Figure)\s+)?[A-Z]?\d+|\s+and\s+Appendix\s+Tab\.?\s+[A-Z]?\d+)?\s+(?:we|our)\s+(?:show|present|compare|evaluate|report|describe|visuali[sz]e|plot)\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+(?:top|bottom|left|right|middle)\s+row\.\s+Note\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+and\s+[A-Z]?\d+[.:]\s+(?:To|For|As|In|When|Where|Since|Because)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  text = (text ?? '')
    // Some publishers punctuate the full keyword before its printed ordinal.
    // This is a classification alias only; preserve every source caption glyph.
    .replace(/^Figure\.(?=\s+[A-Z]?\d)/i, 'Figure')
    .replace(/^Figura(?=\s+[A-Z]?\d)/i, 'Figure')
    .replace(/^Tabla(?=\s+[A-Z]?\d)/i, 'Table')
    .replace(/^▶?\s*Abb\.(?=\s*[A-Z]?\d)/i, 'Fig.')
    .replace(/^▶\s*Tab\.(?=\s*[A-Z]?\d)/i, 'Table')
  // Panel-qualified figure references at the start of a paragraph are not
  // captions when the next sentence reads as ordinary prose.
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s*[A-Za-z]\.[\s]+(?:The|This|These|Those|Our|Their|It|They|Results?)\b[^.!?]{0,90}\b(?:is|are|was|were|has|have|had|does|do|did|shows?|demonstrates?|indicates?|describes?|reveals?|suggests?|compares?|contains?|includes?|uses?|achieves?|improves?|changes?|remains?|represents?|provides?|illustrates?)\b/i.test(
      text
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+and\s+(?:Fig\.?|Figure)\s+[A-Z]?\d+\.[\s]+(?:As|For|In|When|Where|Since|Because|The|This|These|Those)\b/i.test(
      text
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+[A-Za-z]?\s+and\s+(?:is|are|was|were|suggests?|shows?|indicates?|demonstrates?|describes?|reveals?)\b/i.test(
      text
    )
  )
    return undefined
  if (/^\(Table\s+[A-Z]?\d+\)\s+(?:Contd|Continued)[.．…]*$/i.test(text?.trim() ?? ''))
    return 'table'
  if (/^\((?:Fig\.?|Figure)\s+\d+\s+continues on (?:the )?next page\)$/i.test(text?.trim() ?? ''))
    return 'figure'
  // Publisher/appendix prefixes belong to the displayed label. Normalize only
  // for classification; keep the original caption text and source rectangle.
  text = (text ?? '')
    .replace(/^TaggedEnd(?=Table\s+\d)/, '')
    .replace(/^Appendix\s+(?=(?:Figure|Fig\.|Table)\b)/i, '')
    .replace(/^Legend to\s+(?=(?:Figure|Fig\.?)\s+[A-Z]?\d+[.:])/i, '')
    .replace(/^Tableau(?=\s+[A-Z]?\d+(?:[.:\s]|$))/i, 'Table')
    .replace(/^Fig\.(?=\d)/i, 'Fig. ')
  // Apply the shared prose guards before the appendix branch can return.
  // Panel markers and hyphenated labels cannot hide a finite narrative verb;
  // punctuation-delimited noun titles keep their ordinary caption ownership.
  const narrativeReferenceLabel =
    '(?:(?:Supplementary|Supplemental)\\s+)?(?:Table|Tab\\.?|Chart|Fig\\.?|Figure)\\s+(?:[A-Z]?\\d+(?:\\.\\d+)?|[A-Z][.-]\\d+(?:\\.\\d+)*|[IVXLCDM]+)'
  // An article-led noun title ("A review of ...") is not panel A plus a verb.
  const narrativeReferencePanel =
    '(?:\\s+(?!a\\s+(?:review|display|measure|list|report|contrast|complement|plot|split|break|set|use|show|exhibit)\\b)[A-Za-z](?=\\s)|\\s*\\((?:[A-Za-z]|left|right|top|bottom|middle|center|centre)\\)(?:\\s*(?:,|and|&)\\s*\\((?:[A-Za-z]|left|right|top|bottom|middle|center|centre)\\))*)?'
  const narrativeReferenceVerb =
    '(?:is|are|was|were|has|have|had|shows?|shown|presents?|presented|compares?|compared(?=\\s+(?:the|these|those|this|that|our)\\b)|contrasts?|measures?|reports?|reported|confirms?|reveals?|illustrat(?:es?|ed)|visuali[sz](?:es?|ed)|analy[sz](?:es?|ed)|provides?|plots|flips|clarifies|assesses|gives?|follows?|splits?|separates?|breaks?|lists?|decomposes?|contains?|depict(?:s|ed)?|represents?|reiterates?|reviews|summari[sz](?:e(?:s|d)?|ing)|indicates?|suggests?|describes?|demonstrates?|displays?|exhibits?|highlights?|details?|achieves?|carr(?:y|ies|ied)|extends?|preserves?|retains?|grounds?|defines?|makes?|sets?|adds?|complements?|uses?(?=\\s+(?:one|a|an|the|our|this|these|those|its|their|\\d+)\\b)|examines?|var(?:y|ies|ied)|evaluates?|isolates?|paves?|introduces?)'
  // A singular numbered subject takes "reviews" as its finite verb. Bare
  // "review" can head a noun title; coordinated subjects still take "review".
  const coordinatedPanel =
    '(?:\\((?:[A-Za-z]|left|right|top|bottom|middle|center|centre)\\)|[A-Za-z])'
  if (
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}(?:\\s*(?:,|and|&)\\s*(?:${narrativeReferenceLabel}|[A-Z]?\\d+(?:\\.\\d+)?)${narrativeReferencePanel})+\\s+(?:(?:also|further|first)\\s+)?review\\b`,
      'iu'
    ).test(text) ||
    new RegExp(
      `^${narrativeReferenceLabel}\\s*${coordinatedPanel}(?:\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)${coordinatedPanel})+\\s+(?:(?:also|further|first)\\s+)?review\\b`,
      'iu'
    ).test(text)
  )
    return undefined
  const narrativeReference = new RegExp(
    `^${narrativeReferenceLabel}${narrativeReferencePanel}(?:\\s*(?:,|and|&)\\s*(?:${narrativeReferenceLabel}|[A-Z]?\\d+(?:\\.\\d+)?)${narrativeReferencePanel})*\\s+(?:(?:also|further|first)\\s+)?${narrativeReferenceVerb}\\b`,
    'i'
  )
  // Keep "score" as a noun in titles such as "Figure 2 score distributions";
  // reject only the finite-verb form when a following object establishes prose.
  const scoredReference = new RegExp(
    `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+scores\\b(?!\\s+for\\b)\\s+\\p{L}{2,}(?:\\s+(?:by|on|across|over|for|using|with|from)\\b|\\s+\\p{L}{2,}\\b)`,
    'iu'
  )
  if (scoredReference.test(text)) return undefined
  // An unpunctuated figure subject followed by an inflected transitive verb
  // and a determiner-led object is running prose. Require the complete local
  // grammar: noun titles and punctuation-delimited captions retain ownership.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Figure|Fig\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+(?:(?:also|further|directly)\\s+)?[a-z]+(?:ifies|izes|ises|ates)\\s+(?:the|this|that|these|those|our|their|its|a|an)\\s+\\p{L}`,
      'iu'
    ).test(text)
  )
    return undefined
  // A complete panel range followed by show/shows is a running Figure subject.
  // Keep punctuation-delimited and noun titles outside this narrow grammar.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Figure|Fig\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}(?:\\s*\\([A-Za-z]\\)\\s*-\\s*\\([A-Za-z]\\)|\\s*[A-Za-z]\\s*[-–]\\s*[A-Za-z])\\s+(?:(?:also|further)\\s+)?shows?\\b`,
      'i'
    ).test(text)
  )
    return undefined
  // These finite figure subjects introduce prose, while a punctuation-delimited
  // title can still describe a translation or verification. Keep the added
  // verbs out of the broader punctuated-subject and title guards below.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Figure|Fig\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+(?:(?:also|further|directly)\\s+)?(?:translates?|verif(?:y|ies)|reflects?|integrates|turns(?=\\s+(?:this|that|these|those)\\b)|overlays(?=\\s+(?:the|these|those|this|that|our|their|its|a|an)\\b))\\b`,
      'i'
    ).test(text)
  )
    return undefined
  // These finite subjects require an explicit object determiner. Noun titles
  // such as "Records of ..." and punctuation-delimited captions remain titles.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Figure|Fig\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+(?:records|pairs|renders|tests|showcases|takes|supplements|encodes|expands|combines)\\s+(?:the|this|that|these|those|a|an|our|their|its|both|each|some|several|multiple|one|two|\\d+)\\s+\\p{L}`,
      'iu'
    ).test(text)
  )
    return undefined
  // "Costs of ..." is a noun title; an unpunctuated table subject followed
  // by "costs" and a determiner-led object is running prose.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Table|Tab\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+costs\\s+(?:the|this|that|these|those|our|their|its|a|an)\\s+\\p{L}`,
      'iu'
    ).test(text)
  )
    return undefined

  // A local side qualifier does not change a finite Figure subject into a title.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Figure|Fig\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+on\\s+the\\s+(?:(?:upper|lower)\\s+)?(?:left|right)\\s+(?:(?:also|further)\\s+)?${narrativeReferenceVerb}\\b`,
      'i'
    ).test(text)
  )
    return undefined
  // A local document qualifier can separate a Figure subject from its verb.
  // Require an unpunctuated label and the existing finite-verb grammar; a
  // noun title or a colon before its description keeps caption ownership.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Figure|Fig\.?)\s+/i.test(text) &&
    new RegExp(
      `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+of\\s+the\\s+(?:main\\s+)?(?:paper|article)\\s+(?:(?:also|further)\\s+)?${narrativeReferenceVerb}\\b`,
      'i'
    ).test(text)
  )
    return undefined
  const unpunctuatedFigureReference =
    /^(?:fig\.?|figure)\s+(?:[A-Z]?\d+|[A-Z][.-]\d+(?:\.\d+)*)\s+(?:for|in|as|when|where|since|because|to|the|this|these|those|however|therefore|thus)\b/i.test(
      text ?? ''
    )
  // Appendix ordinals have a letter followed by a decimal or hyphenated number. Classify
  // the whole printed ordinal before the Roman-label path can mistake C.1
  // for table C. The source text is never rewritten.
  const appendix =
    /^(Table|Tab\.?|Fig\.?|Figure|Chart)\s+[A-Z][.-]\d+(?:\.\d+)*(?=[\s.:)]|$)(.*)$/i.exec(text)
  if (appendix) {
    if (narrativeReference.test(text) || unpunctuatedFigureReference) return undefined
    const tail = appendix[2]
    if (
      /^\)/.test(tail) ||
      /^[,:]\s+(?:we|our)\s+(?:show|present|compare|evaluate|report|describe|visuali[sz]e|plot)\b/i.test(
        tail
      ) ||
      /^[.:]\s+(?:Therefore|Thus),?\b/i.test(tail) ||
      /^\s+(?:and\s+(?:Table|Tab\.?|Fig\.?|Figure|Chart)\s+[A-Z][.-]\d+(?:\.\d+)*\s+)?(?:(?:also|further)\s+)?(?:is|are|was|were|has|have|had|reports?|reported|shows?|shown|presents?|presented|illustrat(?:es?|ed)|visuali[sz](?:es?|ed)|plots?|gives?|follows?|ablates?|sweeps?|tests?|evaluates?|compares?|measures?|depict(?:s|ed)?|represents?|contains?|lists?|summari[sz](?:e(?:s|d)?|ing)|indicates?|suggests?|describes?|demonstrates?|preserves?|retains?|grounds?|defines?|makes?|sets?|adds?|complements?|uses?(?=\s+(?:one|a|an|the|our|this|these|those|its|their|\d+)\b)|in\s+(?:the\s+)?(?:Appendix|Supplement(?:ary)?|Section|ESM))\b/i.test(
        tail
      ) ||
      /^[.:]\s+(?:It|This|These|Those)\s+(?:should|is|are|was|were|has|have|had|contains?|includes?)\b/i.test(
        tail
      )
    )
      return undefined
    return /^(?:Table|Tab\.?)$/i.test(appendix[1]) ? 'table' : 'figure'
  }
  // Some appendices omit the separator in labels such as "Table D4.". Keep
  // this compact form narrow: a punctuation-delimited title is required so
  // running references such as "Table S6 generalizes ..." still reach the
  // existing prose guards below.
  const compactTableAppendix = /^(Table|Tab\.?)\s+[A-Z]\d+(?:\.\d+)*(?=[\s.:)]|$)(.*)$/i.exec(text)
  const romanTableTail = /^(?:Table|Tab\.?)\s+[IVXLCDM]+\s*([.:]\s+.*)$/i.exec(text)?.[1]
  const punctuatedTableTail = compactTableAppendix?.[2] ?? romanTableTail
  if (
    punctuatedTableTail &&
    (/^[.:]\s+(?:Therefore|Thus|However|Meanwhile|Additionally|Moreover),?\s+(?:reports?|shows?|presents?|describes?|indicates?|demonstrates?)\b/i.test(
      punctuatedTableTail
    ) ||
      /^[.:]\s+(?:Among|Below|In each|For instance|Unlike)\b(?=[\s\S]*\b(?:is|are|differ|differs|report|reports|increase|increases|improve|improves|achieves?|shows?)\b)/i.test(
        punctuatedTableTail
      ) ||
      /^[.:]\s+To\s+(?:compare|check|verify)\b[\s\S]*\bwe\s+(?:repeat|compare|report|find|show|use|measure)\b/i.test(
        punctuatedTableTail
      ))
  )
    return undefined
  // The final numbered-label matcher already accepts compact appendix
  // ordinals. Let them pass through the same remaining prose guards as
  // ordinary numbered captions before assigning ownership.
  // A closing parenthesis ends an inline cross-reference, not a caption.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure|Table)\s+[A-Z]?\d+(?:\s+[A-Z](?:\s*(?:[+,&/–-]|and)\s*[A-Z])*)?(?:\s+and\s+(?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure|Table)\s+[A-Z]?\d+)?\)[.,]/i.test(
      text
    )
  )
    return undefined
  // Hungarian captions place the ordinal before the figure/table noun.
  // Require the complete noun, retaining inflected in-text references as prose.
  const ordinalLabel = /^\d+\.\s+(ábra|táblázat)(?=\s|$)/i.exec(text)
  if (ordinalLabel) return ordinalLabel[1].toLowerCase() === 'ábra' ? 'figure' : 'table'
  if (/^(?:Figure|Fig\.?)\s+\d+\s+(?:but\b|\(available\b)/i.test(text)) return undefined
  // Retain the publisher's standalone full-keyword label with spaced punctuation.
  // A tight label-only prefix needs a descriptive title before claiming a region.
  if (/^Figure\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)\s+[.:]\s*$/i.test(text.trim())) return 'figure'
  if (/^(?:Fig\.?|Figure)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)[.:]\s*$/i.test(text.trim()))
    return undefined
  // Small-caps manuscript labels use an all-caps TABLE prefix. Keep that
  // source form eligible so the ruled-title continuation pass can attach its
  // centered number to the descriptive title below.
  if (/^TABLE\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)\.\s*$/u.test(text.trim())) return 'table'
  if (/^(?:Table|Tab\.?)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)\.\s*$/i.test(text.trim()))
    return undefined
  // "List of ..." is a noun title; "lists ..." remains a finite-verb reference.
  if (/^Table\s+[A-Z]?\d+\s+List of\s+\p{L}/u.test(text)) return 'table'
  // A numbered table reference can look like a caption when a PDF stream
  // starts a new line at the reference. These finite-verb forms introduce
  // surrounding prose, not a table title; keep them out of ownership and
  // crop matching. Descriptive titles remain eligible after the label.
  if (
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+(?:reports?|reported|shows?|shown|presents?|presented|describes?|contains?|lists?|summari[sz](?:es|ed|ing)?|indicates?|demonstrates?|highlights?|consolidates?|places?|outlines?|changes?|records?|generalizes?|measures?|reveals?|reads?|sweeps?|groups?|excludes?|distinguishes?|denotes?|details?|removes?|expresses?|separates?|explains?|tracks?|trains?|evaluates?|ablates?|moves?|scores?|repeats?|reproduc(?:es?|ed)|isolates?|expands?|covers?|buckets?|combines?)\b/i.test(
      text
    ) ||
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+[.:]\s+(?:It|This|These|Those)\s+(?:should|is|are|was|were|has|have|had|contains?|includes?)\b/i.test(
      text
    )
  )
    return undefined
  // A reference followed by a discourse connector and a finite verb is a
  // sentence lead, not a caption title. Keep the connector set narrow so
  // ordinary noun captions such as `Table S4: Retrieval results` remain
  // eligible while prose like `Table S4 therefore reports ...` cannot claim
  // the neighboring table region.
  if (
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+(?:\.\d+)*\s+(?:therefore|thus|however|meanwhile|additionally|moreover),?\s+(?:reports?|shows?|presents?|describes?|indicates?|demonstrates?|summari[sz](?:es|ed|ing)?|lists?|contains?|reveals?|records?)\b/i.test(
      text
    )
  )
    return undefined
  if (/^table\.\s+First,/i.test(text)) return undefined
  if (/^(?:Table|Tab\.?)\s+[A-Z]?\d+[.:]\s+Spearman\s+ρ\s*=/iu.test(text)) return undefined
  if (/^(?:Table|Tab\.?)\s+[A-Z]?\d+[.:]\s+(?:Among|Below)\b/i.test(text)) return undefined
  if (/^Table\s+[A-Z]\s*=\s*\(/.test(text)) return undefined
  if (/^Table\s+[A-Z]?\d+\s+use\s+predicted\b/i.test(text)) return undefined
  // A few next-batch references keep the same sentence shape but use a
  // parenthetical appendix marker, a Roman ordinal, an omitted repeated
  // label, or an infinitive continuation. These are paragraph prose rather
  // than captions; keep the guards narrow so noun titles remain eligible.
  if (
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+\([^)]*\)\s+(?:changes?|enumerates?|repeats?|quantifies?|summari[sz](?:es|ed|ing)?|gives?|provides?)\b/i.test(
      text
    ) ||
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+(?:enumerates?)\b/i.test(text) ||
    /^(?:Table|Tab\.?)\s+[IVXLCDM]+\s+(?:repeats?|quantifies?|enumerates?|collects?|records?|gives?|provides?)\b/i.test(
      text
    ) ||
    /^(?:Table|Tab\.?)\s+[IVXLCDM]+\s+\([^)]*%[^)]*\)\.\s+D(?:[_a-z]*,\s*j)\b/i.test(text) ||
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+to\s+the\s+full\b/i.test(text) ||
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+and\s+[A-Z]?\d+\s+(?:gives?|provide|provides?|repeats?|quantifies?)\b/i.test(
      text
    )
  )
    return undefined
  if (
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+[.:]\s+Equation\s+\(\d+\)\s+agrees?\b/i.test(text) ||
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+[.:]\s+Unlike\s+the\b/i.test(text)
  )
    return undefined
  // Roman-numbered references and sentence-opening continuations use the
  // same label shape but are still running prose (for example, "Table IV
  // details ..." or "Table 1. For instance, ..."). Keep these narrow forms
  // out of caption ownership while leaving descriptive noun titles eligible.
  if (
    /^(?:Table|Tab\.?)\s+[IVXLCDM]+\s+details?\b/i.test(text) ||
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+(?:[.:])\s+(?:In each|For instance)\b/i.test(text)
  )
    return undefined
  if (/^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+(?:contrasts?|collects?)\b/i.test(text)) return undefined
  // A page-direction phrase makes a numbered table label an in-text pointer,
  // even when the following verb is split onto the same extracted line. Such
  // references commonly introduce tables on the next page and must not own a
  // table or absorb the surrounding paragraph as a caption.
  if (
    /^(?:Table|Tab\.?)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)\s+(?:on|in|from)\s+(?:the\s+)?(?:next|following|previous)\s+page\b/i.test(
      text
    )
  )
    return undefined
  // A table label can begin a sentence that explains how a comparison was
  // performed, rather than naming the table itself.  Keep this guard narrow:
  // require the observed infinitive/propositional openings and a later
  // sentence-level continuation, while leaving noun titles such as
  // "Table 5. To-scale measurements" eligible.
  if (
    /^(?:Table|Tab\.?)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)\s*[.:]\s+To\s+(?:check|verify|confirm|ensure|compare|assess|test)\b[\s\S]*(?:,\s+(?:we|our|the|they|this|these)\b|\b(?:we|our|they)\s+(?:repeat|compare|report|find|show|use|measure))\b/i.test(
      text
    ) ||
    /^(?:Table|Tab\.?)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)\s+to\s+(?:our|the)\s+sign\s+convention\b/i.test(
      text
    )
  )
    return undefined
  // Reproduction maps often begin rows with a figure label and a section
  // reference (for example, "Figure 1 (§4.7) figures/..."). These are table
  // cells, not figure captions; the bare section form can be emitted as a
  // separate line by the PDF text stream.
  if (/^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+\(§?\s*\d+(?:\.\d+)*\)(?:\s|$)/i.test(text))
    return undefined
  if (/^Table\s+[A-Z]?\d+\s+maps\s+each\s+figure\s+and\s+data\s+table\b/i.test(text))
    return undefined
  if (
    /^(?:Table|Fig\.?|Figure)\s+(?:[A-Z]?\d+|[IVXLCDM]+)\s+in\s+(?:the\s+)?(?:Appendix|Supplement(?:ary)?|Section|ESM)\b/i.test(
      text
    )
  )
    return undefined
  if (narrativeReference.test(text ?? '')) return undefined
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*\s+(?:solidifies|connects|serves\s+(?:two|three|several)\s+purposes)\b/i.test(
      text
    )
  )
    return undefined
  // A plain numbered label followed by a sentence opener is body prose even
  // when the opener is capitalized after a period. The panel-specific guard
  // below intentionally handles letter-suffixed labels; keep this companion
  // rule broad enough for ordinary `Fig./Figure N. As|For|In ...` references
  // while requiring a later finite verb so noun titles such as
  // `Figure 3. Inference results` remain valid captions.
  // A complete parenthetical qualifier before that sentence-ending period
  // still belongs to the reference; a caption colon before it remains distinct.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*(?:\s+\([^()\r\n]+\))?[.:]\s+(?:As|For|In|When|Where|Since|Because|Like|Unlike)\b(?=[\s\S]*\b(?:is|are|was|were|has|have|had|does|do|did|shows?|presents?|contains?|includes?|uses?|provides?|reports?|describes?|demonstrates?|indicates?|suggests?|reveals?|means?)\b)/i.test(
      text ?? ''
    )
  )
    return undefined
  if (/^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+we\s+plot\b/i.test(text ?? '')) return undefined
  if (/^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+asks?\s+whether\b/i.test(text ?? '')) return undefined
  // A lower-case `fig.` at the start of a paragraph can be an inline
  // reference whose sentence subject is carried directly after the label.
  // Keep noun-style titles eligible, but reject the finite-sentence forms
  // that otherwise claim the preceding figure's graphics as a second crop.
  if (
    /^fig\.\s+[A-Z]?\d+(?:\.\d+)*[.:]\s+(?:Our|This|These|Their)\b(?=[\s\S]*\b(?:is|are|was|were|has|have|had|does|do|did|shows?|presents?|contains?|includes?|uses?|provides?|reports?|describes?|demonstrates?|indicates?|suggests?|reveals?|enables?|allows?)\b)/i.test(
      text ?? ''
    )
  )
    return undefined
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+(?:ranks?|restores?|traces?)\b/i.test(text ?? '') ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+paves?\b/i.test(text ?? '') ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+[.:]\s+[^.!?]{1,48}\bpaves?\b/i.test(text ?? '') ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+further\s+compares?\b/i.test(text ?? '') ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+(?:stratifies|identifies|projects?|resolves?)\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+over\s+each\s+panel(?:'s|’s)\b/i.test(text ?? '')
  )
    return undefined
  // Keep an unpunctuated title such as "Figure 1 Outline of ..." eligible;
  // only the lower-case verb form is a running-prose reference.
  if (/^(?:[Ff]ig(?:ure)?\.?)\s+[A-Z]?\d+\s+outlines\b/.test(text ?? '')) return undefined
  // Lowercase figure references can continue directly into a sentence after a
  // conjunction (for example, "fig. 6 and the same whole-domain error").
  // This is body prose, while a combined caption normally uses a colon or
  // punctuation-delimited title after the label.
  if (/^fig\.\s+[A-Z]?\d+\s+and\s+(?:the|same|this|these|those|our|their|its)\b/i.test(text ?? ''))
    return undefined
  if (/^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+confirms?\b/i.test(text ?? '')) return undefined
  if (/^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+we\s+(?:see|study|evaluate|report)\b/i.test(text ?? ''))
    return undefined
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+and\s+reference\s+scores?\s+in\s+(?:Table|Tab\.?)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // A bracketed citation followed by a sentence opener is an inline body
  // reference (for example, "Fig. 1 [30]. The two tasks ..."), not a caption.
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+\[\d+(?:\s*[-,]\s*\d+)*\]\.\s+(?:The|This|These|Those|Our|Their|It|They)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // A label followed by an adverb and a finite verb is still running prose
  // when PDF extraction keeps the reference at the start of a line (for
  // example, "Fig. 4 qualitatively compares ...").  Restrict this guard to
  // adverbs ending in -ly and the irregular "likewise" so noun-phrase captions
  // such as "Figure 4 visual comparison ..." remain eligible.
  const adverbNarrativeReference = new RegExp(
    `^(?:(?:Supplementary|Supplemental)\\s+)?(?:Fig\\.?|Figure|Chart)\\s+(?:[A-Z]?\\d+(?:\\.\\d+)?|[A-Z]\\.\\d+|[IVXLCDM]+)${narrativeReferencePanel}\\s+(?:[a-z]+ly|likewise)\\s+${narrativeReferenceVerb}\\b`,
    'i'
  )
  if (adverbNarrativeReference.test(text ?? '')) return undefined
  // Generated-figure index rows can begin with a figure number followed by a
  // source filename. They are metadata prose, not figure captions.
  if (
    /^(?:Fig(?:ure)?\.?\s*[A-Z]?\d+(?:\.\d+)?)\s+(?:[\w-]+\s+)*[\w-]+\.(?:py|ipynb|js|jsx|ts|tsx|json|ya?ml|csv|tex|sh|r|jl|m)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  if (/^fig\d+\s+.+\.(?:py|ipynb|js|jsx|ts|tsx|json|ya?ml|csv|tex|sh|r|jl|m)\b/i.test(text ?? ''))
    return undefined
  if (
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+(?:draws?|places?|dissects?|magnifies?|puts?|sits?|sitting)\b/i.test(
      text ?? ''
    ) ||
    /^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s+and\s+(?:briefly\s+)?(?:describe|discuss|compare|summari[sz]e|explain|outline)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // Sentence-level transitions after a punctuated label are running prose,
  // not caption titles (for example, "Fig. 4. First, the situation ...").
  if (
    /^(?:Fig\.?|Figure)\s+(?:[A-Z]?\d+|[IVXLCDM]+)\s*\.\s+(?:First|Second|Third|However|Therefore|Thus|Meanwhile|Additionally|Moreover)\s*,/i.test(
      text ?? ''
    )
  )
    return undefined
  // A bare label followed by a relative clause is an inline reference when
  // extraction starts the sentence at the label (for example, "Figure 5 where
  // the bounding box ...").  Punctuation-delimited captions remain eligible.
  const relativeClauseReference = new RegExp(
    `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s+(?:where|which|that)\\b`,
    'i'
  )
  if (relativeClauseReference.test(text ?? '')) return undefined
  // Letter-suffixed panel references can be followed by a prose opener after
  // a period (for example, "Figure 7b. For pie charts ...").  Keep ordinary
  // panel captions such as "Figure 7b. Accuracy by chart type" eligible.
  if (
    /^(?:(?:Supplementary|Supplemental)\s+)?(?:Fig\.?|Figure)\s+[A-Z]?\d+(?:\.\d+)*[A-Za-z][.:]\s+(?:For|In|As|When|Where|Since|Because|The|This|These|Our)\b(?=[\s\S]*\b(?:is|are|was|were|has|have|had|does|do|did|shows?|presents?|contains?|includes?|uses?|provides?|reports?|passes?)\b)/i.test(
      text ?? ''
    )
  )
    return undefined
  // OCR/table-row extraction can put a data row behind a label-like token
  // (for example, "Table 77-81 82.2 ...").  A continuation made entirely of
  // numeric values and separators is data, not a descriptive caption.
  // Parse the label separately so a nonnumeric suffix cannot make the engine
  // repartition one long run of values into exponentially many token groups.
  const numericRowTail = /^\s+[\d.,:%()+/–—-][\d.,:%()+/–—\s-]*$/
  const integerRowLabel = /^(?:Table|Tab\.?|Figure|Fig\.?)\s+[A-Z]?\d+/i.exec(text)
  if (integerRowLabel) {
    const tail = text.slice(integerRowLabel[0].length)
    if (numericRowTail.test(tail)) return undefined
    const ordinalRange = /^\s*[-–—]\s*[A-Z]?\d+/i.exec(tail)
    if (ordinalRange && numericRowTail.test(tail.slice(ordinalRange[0].length))) return undefined
  }
  // Decimal-looking table labels followed only by numeric values are common
  // extracted data rows (for example, "Table 82.9 82.2 86.3 ..."), not
  // descriptive captions. Handle the decimal label before the general row
  // guard, whose first ordinal intentionally accepts only integers.
  const decimalRowLabel = /^(?:Table|Tab\.?)\s+[A-Z]?\d+\.\d+/i.exec(text)
  if (decimalRowLabel && numericRowTail.test(text.slice(decimalRowLabel[0].length)))
    return undefined
  // Some references repeat the kind only once and use a bare second ordinal
  // ("Table 3 and 4, where ...").  Require a prose continuation after a
  // comma so a real combined caption such as "Table 3 and 4: Results" stays
  // eligible.
  if (
    /^(?:Table|Tab\.?)\s+[A-Z]?\d+\s+and\s+[A-Z]?\d+\s*,\s*(?:where|which|that|as|while|respectively)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // Appendix cross-reference indexes can start with a figure label followed by
  // shorthand and a "Main text"/"Supp. Table" destination. These are table
  // cells, not captions, even though they begin with a printed figure number.
  if (
    /^(?:Figure|Fig\.?)\s+[A-Z]?\d+\s+[A-Z]{1,8}\s+\d+.*\b(?:Main text|Supp(?:lementary)?\.?\s+Table)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // Supplementary index tables may omit the "Main text" destination while
  // retaining an SM method number and a list of supplementary tables/figures.
  if (
    /^(?:Figure|Fig\.?)\s+[A-Z]?\d+\s+SM\s+\d+.*\bSupp(?:lementary)?\.?\s+(?:Tables?|Figs?\.?|Figures?)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // A symbol immediately after a printed label usually belongs to a table
  // footnote continuation (for example, "Table 9. † means ..."), not a new
  // caption heading.
  if (/^(?:Table|Tab\.?|Figure|Fig\.?)\s+[A-Z]?\d+[.:]\s+[†‡*#]/i.test(text ?? '')) return undefined
  // Lowercase, unnumbered "table."/"figure." lines are usually sentence
  // continuations from body prose rather than captions.  Preserve the
  // explicit uppercase form handled below for single-table manuscripts.
  if (
    /^table[.:]\s+(?:Subsequently|The|This|These|Those|In|As|For|When|Where|Since|Because|Also|Moreover|Additionally|Furthermore|Overall)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  if (
    /^(?:fig\.?|figure)[.:]\s+(?:For|In|As|When|Where|Since|Because|To|The|This|These|Those|However|Therefore|Thus)\b/.test(
      text ?? ''
    )
  )
    return undefined
  if (
    /^(?:fig\.?|figure)\s+[A-Z]?\d+[.:]\s+(?:For|In|As|When|Where|Since|Because|To|The|This|These|Those|However|Therefore|Thus)\b/.test(
      text ?? ''
    )
  )
    return undefined
  if (unpunctuatedFigureReference) return undefined
  if (
    /^figure[.:]\s+[A-Z][A-Z\s-]+,\s+(?:however|therefore|thus|meanwhile|additionally|moreover)\b/.test(
      text ?? ''
    )
  )
    return undefined
  // Some IEEE captions are split from a sentence after the label and begin
  // with a short proper subject ("Fig. 4. ASTER exhibits ...").  Requiring a
  // capitalized subject and a finite verb keeps ordinary noun titles such as
  // "Figure 1. Plot of the results" eligible.
  const subjectNarrativeReference = new RegExp(
    `^${narrativeReferenceLabel}${narrativeReferencePanel}\\s*\\.\\s+(?!(?:there|the|this|these|those|our|their|its|it|they|a|an)\\b)\\p{Lu}[\\p{L}\\p{N}-]*\\s+${narrativeReferenceVerb}\\s+\\p{L}(?=\\s|[.,;:!?]|$)`,
    'iu'
  )
  if (subjectNarrativeReference.test(text ?? '')) return undefined
  if (
    /^(?:Table|Tab\.?)\s+[IVXLCDM]+\s*\.\s+\p{Lu}[\p{L}\p{N}-]*\s+(?:achieves?|reports?|shows?|indicates?|describes?)\b/iu.test(
      text ?? ''
    )
  )
    return undefined
  if (/^(?:Fig\.?|Figure)\s+[A-Z]?\d+\s*\.\s+Results\s+use\b/i.test(text ?? '')) return undefined
  // A panel list followed by a closing parenthesis is another common inline
  // form ("Fig. 4 (b) and (c)). The adapter ...").  It has no caption title;
  // reject it without affecting the normal "Figure 4. (A) ..." heading.
  if (
    new RegExp(
      `^${narrativeReferenceLabel}\\s+\\([A-Za-z]\\)(?:\\s*(?:,|and|&)\\s*\\([A-Za-z]\\))*\\)+\\.`,
      'i'
    ).test(text ?? '')
  )
    return undefined
  if (
    /^(?:Table|Chart|Fig\.?|Figure)\s+[A-Z]?\d+(?:\s+and\s+(?:(?:Supplementary|Supplemental)\s+)?(?:Table|Chart|Fig\.?|Figure)\s+[A-Z]?\d+)?\s+(?:shows?|shown|presents?|presented|compares?|compared(?=\s+(?:the|these|those|this|that|our)\b)|illustrat(?:es?|ed)|visuali[sz](?:es?|ed)|plots|gives?|follows?|depict(?:s|ed)?|represents?|reiterates?|reviews|summari[sz](?:e(?:s|d)?|ing)|indicates?|suggests?|describes?|demonstrates?)\b/i.test(
      text ?? ''
    )
  )
    return undefined
  // Some appendices label the diagram directly instead of assigning a figure number.
  if (/^Appendix\s+[A-Z][.:]\s+(?:CONSORT\s+)?(?:flow diagram|flowchart)\.?$/i.test(text ?? ''))
    return 'figure'
  // Single-table articles can use an explicit label without a sequence number.
  const unnumbered = /^(Table|Figure)[.:]\s+/i.exec(text)
  if (unnumbered && /^\p{Lu}\p{L}/u.test(text.slice(unnumbered[0].length)))
    return unnumbered[1].toLowerCase() === 'table' ? 'table' : 'figure'
  if (/^(?:Figure|Fig\.?)\s+[A-Z]?\d+\s*[—–-]\s*Continued\.?$/i.test(text)) return 'figure'
  if (/^Figure\s+(?:[n▪■]\s+)?(?:Flow diagram|Flowchart)\b/.test(text ?? '')) return 'figure'
  // Pathology journals use decorated Image labels; a closing marker followed
  // by a period is an inline reference, not a caption heading.
  if (/^(?:❚Image\s+\d+❚\s+[A-Z]|Image\s+\d+[.:]\s+)/.test(text ?? '')) return 'figure'
  if (/^(?:Table|Fig\.?|Figure)\s*\(\d+\)\s*[:.]/i.test(text ?? ''))
    return /^Table/i.test(text) ? 'table' : 'figure'
  if (/^(?:Fig\.?|Figure)\s+\d+[A-Z]$/i.test(text)) return 'figure'
  if (/^(?:Fig\.?|Figure)\s+\d+\.?[A-Z](?:[-–][A-Z])?[.:](?:\s|$)/i.test(text ?? ''))
    return 'figure'
  // An adjacent pipe is an explicit supplementary title delimiter, not an
  // arithmetic bar or a second ordinal. Keep the ordinary prose guards above.
  const supplementaryPipe = /^((?:Fig\.?|Figure)\s+S\d+)\|(?=\s+\p{Lu}\p{L})/u.exec(text ?? '')
  if (supplementaryPipe)
    return captionKind(`${supplementaryPipe[1]}:${text.slice(supplementaryPipe[0].length)}`)
  if (/^(?:Table|Tab\.)\s+[IVXLCDM]+(?=[\s.:：．、]|$)/i.test(text ?? '')) return 'table'
  // Czech and Slovak publishers use this explicit abbreviation for figures.
  if (/^Obr\.\s*\d+(?=[\s.:]|$)/i.test(text)) return 'figure'
  if (/^(?:Supplementary|Supplemental) Table(?: \(online only\))?\.\s+\p{Lu}/u.test(text))
    return 'table'
  if (/^Box\s+\d+[.:]\s+\p{Lu}/u.test(text)) return 'table'
  // A letter suffix identifies a separate table, while a dash can delimit the
  // title without whitespace. Require a title after the delimiter so ranges
  // and inline references do not become captions.
  const dashed =
    /^(Table|TABLE|Tab\.|TAB\.|Figure|FIGURE|Fig\.?|FIG\.?)\s+[A-Z]?\d+[A-Z]?\s*[—–-]\s*\p{Lu}/u.exec(
      text ?? ''
    )
  if (dashed) return /^(?:Table|Tab\.)$/i.test(dashed[1]) ? 'table' : 'figure'
  const match =
    /^(?:(?:Supplementary|Supplemental|Supplement|Extended\s+Data)\s+)?(F\s*I\s*G\s*U\s*R\s*E|F\s*I\s*G\.?|C\s*H\s*A\s*R\s*T|T\s*A\s*B\s*L\s*E|T\s*A\s*B\.?|图|圖|表)\s*[A-Z]?\d+(?:[.-]\d+)*(?=[\s.:：．、。]|$)/i.exec(
      text ?? ''
    )
  return match
    ? /^(?:Table|Tab\.?|表)$/i.test(match[1].replace(/\s/g, ''))
      ? 'table'
      : 'figure'
    : undefined
}
