// ---------------------------------------------------------------------------
// A small, SAFE reader for the structure an assistant reply may carry:
// paragraphs, numbered steps, bullet points and **bold**.
//
// WHY NOT A MARKDOWN LIBRARY. That would be a new dependency, and most
// libraries can emit HTML. This produces plain data - blocks of text pieces -
// and the component turns it into React elements, which escape everything. No
// string from the server is ever treated as markup, so a reply can not inject
// HTML, a link or a script whatever it contains.
//
// WHAT IT UNDERSTANDS, AND ONLY THIS:
//   blank line            starts a new paragraph
//   1.  or  1)            a numbered step
//   -  *  or  •           a bullet
//   **text**              bold
//   # Heading             shown as a bold line (the # is dropped)
// Anything else is left exactly as written. A reply with no structure comes
// out as one paragraph, so the deterministic one-sentence templates look the
// same as before.
// ---------------------------------------------------------------------------

const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*\S)\s*$/
const BULLET = /^\s*[-*•]\s+(.*\S)\s*$/
const HEADING = /^\s*#{1,6}\s+(.*\S)\s*$/

/** Split one line of text into plain and bold pieces. */
export function inlinePieces(text) {
  const pieces = []
  const pattern = /\*\*([^*\n]+?)\*\*/g
  let last = 0
  for (const match of String(text).matchAll(pattern)) {
    if (match.index > last) pieces.push({ text: text.slice(last, match.index), bold: false })
    pieces.push({ text: match[1], bold: true })
    last = match.index + match[0].length
  }
  if (last < text.length) pieces.push({ text: text.slice(last), bold: false })
  return pieces.length > 0 ? pieces : [{ text: '', bold: false }]
}

/**
 * @param {unknown} input
 * @returns {Array<{type:'p', lines:Array}|{type:'ol'|'ul', items:Array}>}
 */
export function parseRichText(input) {
  const lines = String(input ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let paragraph = null
  let list = null

  const closeParagraph = () => {
    if (paragraph) blocks.push(paragraph)
    paragraph = null
  }
  const closeList = () => {
    if (list) blocks.push(list)
    list = null
  }

  for (const line of lines) {
    if (line.trim() === '') {
      closeParagraph()
      closeList()
      continue
    }

    const numbered = line.match(NUMBERED)
    const bullet = numbered ? null : line.match(BULLET)
    if (numbered || bullet) {
      closeParagraph()
      const type = numbered ? 'ol' : 'ul'
      if (list && list.type !== type) closeList()
      list ??= { type, items: [] }
      list.items.push(inlinePieces((numbered ?? bullet)[1]))
      continue
    }

    closeList()
    const heading = line.match(HEADING)
    paragraph ??= { type: 'p', lines: [] }
    paragraph.lines.push(
      heading
        ? inlinePieces(heading[1]).map((piece) => ({ ...piece, bold: true }))
        : inlinePieces(line.trim()),
    )
  }

  closeParagraph()
  closeList()
  return blocks
}
