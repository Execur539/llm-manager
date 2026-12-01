import { Fragment, memo, useRef, useState, type JSX, type ReactNode } from 'react'
import { parseBlocks, parseInline, streamingParser, type Block, type ListItem, type StreamingBlocks } from '../lib/markdown'
import Icon from './Icon'

/** Copies a code block, and says so for a moment. */
function CopyButton({ text }: { text: string }): JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="md-copy"
      onClick={() => {
        // Without the invisible mark of where a save stopped, should it fall inside this block.
        void navigator.clipboard?.writeText(text.replace(/\u2064/g, '')).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1400)
        })
      }}
      aria-label={copied ? 'Copied' : 'Copy code'}
      title={copied ? 'Copied' : 'Copy code'}
    >
      <Icon name={copied ? 'check' : 'copy'} size={13} />
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

/**
 * Minimal markdown renderer for assistant messages.
 *
 * Builds React elements directly rather than producing an HTML string. Model output is
 * untrusted — it can repeat anything it read from a file or a web page — so it must never reach
 * `dangerouslySetInnerHTML`. React escapes every text node here by construction, which removes
 * the injection surface entirely instead of trying to sanitise it away.
 *
 * Scope is deliberately what a chat reply actually uses: headings, emphasis, code, lists, tables,
 * quotes, links and rules. Anything unrecognised falls through as plain text rather than being
 * silently dropped.
 */

// ---------------------------------------------------------------- inline

// Parsing lives in ../lib/markdown so it can be unit-tested without React.

/**
 * Turn inline tokens into elements.
 *
 * Every value arrives as a text node, so React escapes it. There is no path here by which model
 * output becomes markup.
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return parseInline(text).map((token, i) => {
    const key = `${keyPrefix}-${i}`
    switch (token.type) {
      case 'code':
        return (
          <code className="md-code" key={key}>
            {token.value}
          </code>
        )
      case 'bold':
        return <strong key={key}>{renderInline(token.value, key)}</strong>
      case 'italic':
        return <em key={key}>{renderInline(token.value, key)}</em>
      case 'strike':
        return <s key={key}>{renderInline(token.value, key)}</s>
      case 'link':
        // Only http(s) links become anchors; anything else stays inert text, so a model cannot
        // emit a javascript: or file: target and have it rendered as clickable.
        return /^https?:\/\//i.test(token.href ?? '') ? (
          <a href={token.href} key={key} target="_blank" rel="noreferrer noopener" title={token.href}>
            {token.value}
          </a>
        ) : (
          <Fragment key={key}>{token.value}</Fragment>
        )
      default:
        return <Fragment key={key}>{token.value}</Fragment>
    }
  })
}

// ---------------------------------------------------------------- render

function renderList(
  block: Extract<Block, { kind: 'list' }>,
  key: string,
  tail: ReactNode = null
): JSX.Element {
  // Flat items with a depth are turned into real nesting, so indentation is structural.
  const render = (items: ListItem[], depth: number, prefix: string): JSX.Element => {
    const Tag = block.ordered && depth === 0 ? 'ol' : 'ul'
    const children: ReactNode[] = []
    for (let i = 0; i < items.length; ) {
      const item = items[i]
      const nested: ListItem[] = []
      let j = i + 1
      while (j < items.length && items[j].depth > depth) {
        nested.push(items[j])
        j++
      }
      const isFinalItem = j >= items.length
      children.push(
        <li key={`${prefix}-${i}`} className={item.task ? 'md-task' : undefined}>
          {item.task && (
            // A read-only box: the reply states what is done, the reader cannot change it.
            <input type="checkbox" disabled checked={item.task === 'done'} aria-label={item.task === 'done' ? 'Done' : 'To do'} />
          )}
          {renderInline(item.text, `${prefix}-${i}`)}
          {nested.length === 0 && isFinalItem && tail}
          {nested.length > 0 && render(nested, depth + 1, `${prefix}-${i}-n`)}
        </li>
      )
      i = j
    }
    // An ordered list that does not begin at 1 says so ("3. c" renders as 3, not 1).
    if (Tag === 'ol' && block.start !== 1) {
      return (
        <ol className="md-list" start={block.start}>
          {children}
        </ol>
      )
    }
    return <Tag className="md-list">{children}</Tag>
  }
  const top = block.items.filter((it) => it.depth === 0).length ? 0 : Math.min(...block.items.map((it) => it.depth))
  return <Fragment key={key}>{render(block.items, top, key)}</Fragment>
}

/**
 * One block, with the streaming caret inside it when it is the last block still being written.
 *
 * The caret has to be rendered *inside* the last block, not after the markdown. Markdown blocks
 * are block-level elements, so a sibling `<span>` after the last `<p>` starts a new line — the
 * caret sat one line below the text it was supposed to be trailing.
 */
function renderBlock(block: Block, key: string, tail: ReactNode): JSX.Element {
  switch (block.kind) {
    case 'heading': {
      const Tag = `h${Math.min(block.level + 2, 6)}` as 'h3' | 'h4' | 'h5' | 'h6'
      return (
        <Tag className="md-heading" key={key}>
          {renderInline(block.text, key)}
          {tail}
        </Tag>
      )
    }
    case 'code':
      return (
        <div className="md-codeblock" key={key}>
          <div className="md-codehead">
            <span className="md-lang">{block.lang || 'text'}</span>
            <CopyButton text={block.lines.join('\n')} />
          </div>
          <pre className="md-pre">
            <code>
              {block.lines.join('\n')}
              {tail}
            </code>
          </pre>
        </div>
      )
    case 'list':
      return renderList(block, key, tail)
    case 'quote':
      return (
        <blockquote className="md-quote" key={key}>
          {renderInline(block.lines.join(' '), key)}
          {tail}
        </blockquote>
      )
    case 'table':
      return (
        <div className="md-table-wrap" key={key}>
          <table className="md-table">
            <thead>
              <tr>
                {block.header.map((h, hi) => (
                  <th key={hi}>{renderInline(h, `${key}-h${hi}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{renderInline(cell, `${key}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {tail}
        </div>
      )
    case 'hr':
      return (
        <Fragment key={key}>
          <hr className="md-hr" />
          {tail}
        </Fragment>
      )
    default:
      return (
        <p className="md-p" key={key}>
          {renderInline(block.lines.join('\n'), key)}
          {tail}
        </p>
      )
  }
}

/**
 * One block of a reply that is still arriving.
 *
 * Memoised on the block object. The streaming parser hands back the same object for every block
 * that has settled, so on each token React skips the paragraphs above the one being written instead
 * of rebuilding them; only the blocks still being written arrive as new objects and render again.
 * Settled and live blocks share this component and a key by position, so a block settling is not a
 * remount either.
 */
const StreamedBlock = memo(function StreamedBlock({
  block,
  id,
  caret
}: {
  block: Block
  id: string
  caret: boolean
}): JSX.Element {
  return renderBlock(block, id, caret ? <span className="cursor" /> : null)
})

function Markdown({ source, caret = false }: { source: string; caret?: boolean }): JSX.Element {
  const parser = useRef<((source: string) => StreamingBlocks) | null>(null)

  if (!caret) {
    return <div className="markdown">{parseBlocks(source).map((block, i) => renderBlock(block, `b${i}`, null))}</div>
  }

  // While streaming, each token costs what it changed — see streamingParser.
  parser.current ??= streamingParser()
  const { settled, live } = parser.current(source)
  const blocks = settled.length ? settled.concat(live) : live

  return (
    <div className="markdown">
      {blocks.map((block, i) => (
        <StreamedBlock key={`b${i}`} id={`b${i}`} block={block} caret={i === blocks.length - 1} />
      ))}
    </div>
  )
}

/**
 * Memoised on its props, so a finished message is not parsed again when something else changes.
 *
 * The transcript re-renders on every streamed token, because the streaming state lives in the same
 * store — so without this, every earlier message in the conversation was re-parsed for every token
 * of the one being written.
 */
export default memo(Markdown)
