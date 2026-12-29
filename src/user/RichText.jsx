import { parseRichText } from './richTextParse.js'

function Inline({ pieces }) {
  return pieces.map((piece, index) =>
    piece.bold ? <strong key={index}>{piece.text}</strong> : <span key={index}>{piece.text}</span>,
  )
}

/**
 * An assistant reply with its numbered steps, bullets and bold text laid out.
 * Built from parsed data and rendered as React elements only - never as HTML -
 * so nothing in a reply can be interpreted as markup.
 */
export default function RichText({ text }) {
  const blocks = parseRichText(text)

  return (
    <div className="rich-text">
      {blocks.map((block, index) => {
        if (block.type === 'ol' || block.type === 'ul') {
          const List = block.type
          return (
            <List key={index}>
              {block.items.map((pieces, itemIndex) => (
                <li key={itemIndex}>
                  <Inline pieces={pieces} />
                </li>
              ))}
            </List>
          )
        }
        return (
          <p key={index}>
            {block.lines.map((pieces, lineIndex) => (
              <span key={lineIndex}>
                {lineIndex > 0 && <br />}
                <Inline pieces={pieces} />
              </span>
            ))}
          </p>
        )
      })}
    </div>
  )
}
