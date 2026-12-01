/**
 * Markdown grammar tests.
 *
 * The parser is pure and lives apart from the component precisely so it can be checked here:
 * list nesting, ordered-versus-unordered boundaries, unterminated fences and inline precedence
 * are all easy to get subtly wrong, and verifying them through rendered pixels is slow and
 * indirect.
 */

export async function runMarkdownTests(check, section) {
  const { parseBlocks, parseInline, splitSettled, streamingParser } = await import('./built/markdown.js')

  const blocks = (src) => parseBlocks(src)
  const kinds = (src) => blocks(src).map((b) => b.kind).join(',')

  section('Markdown: block structure')

  const headings = blocks('# one\n\n### three')
  check('heading levels are captured', headings[0].level === 1 && headings[1].level === 3)
  check('paragraph is the fallback', kinds('just some prose') === 'p')
  check('horizontal rule', kinds('---') === 'hr')
  check('blockquote', kinds('> quoted') === 'quote')
  check('empty input yields no blocks', blocks('').length === 0)
  check('blank lines do not create blocks', blocks('\n\n\n').length === 0)

  // The defect this guards: a change of marker was absorbed into the previous list, so
  // "1. one" following "- a" rendered as a bullet and lost its number.
  const mixed = blocks('- a\n- b\n1. one\n2. two')
  check('unordered and ordered lists do not merge', mixed.length === 2, kinds('- a\n- b\n1. one\n2. two'))
  check('the first list stays unordered', mixed[0].ordered === false)
  check('the second list is ordered', mixed[1]?.ordered === true)
  check('no items are lost across the split', mixed[0].items.length === 2 && mixed[1].items.length === 2)
  check('ordered-then-unordered also splits', blocks('1. a\n- b').length === 2)

  // Indentation is structural, not decorative.
  const nested = blocks('- a\n  - b\n    - c')[0]
  check('nesting depth is captured', nested.items.map((i) => i.depth).join() === '0,1,2')
  check('a nested marker change does not split', blocks('- a\n  1. b').length === 1)

  // A blank line between items makes a loose list, not two lists that each restart at 1.
  const loose = blocks('1. a\n\n2. b\n\n3. c')
  check('a loose ordered list is one list', loose.length === 1 && loose[0].items.length === 3, kinds('1. a\n\n2. b\n\n3. c'))
  check('a loose bullet list is one list', blocks('- a\n\n- b').length === 1)
  check('an ordered list starts at its first number', blocks('3. c\n4. d')[0].start === 3)
  check('an ordinary ordered list starts at 1', blocks('1. a\n2. b')[0].start === 1)
  check('a bullet list then a blank then prose ends the list', kinds('- a\n\nafter') === 'list,p')
  check('a bullet list then a blank then the other kind of list splits', kinds('- a\n\n1. b') === 'list,list')
  const moreOfA = blocks('- a\n\n  more of a\n- b')
  check('an indented paragraph after a blank line stays in the item', moreOfA.length === 1 && moreOfA[0].items[0].text === 'a more of a')
  check('a heading after a blank line still ends the list', kinds('1. a\n\n# h') === 'list,heading')
  check('trailing blank lines do not extend a list', blocks('- a\n\n\n').length === 1)

  // GitHub-style task items carry their state and lose the marker from the text.
  const tasks = blocks('- [ ] write it\n- [x] test it\n- [X] ship it\n- [] not a task\n- plain\n  - [ ] nested')[0].items
  check('an open task item is todo', tasks[0].task === 'todo' && tasks[0].text === 'write it', JSON.stringify(tasks[0]))
  check('a checked task item is done', tasks[1].task === 'done' && tasks[1].text === 'test it')
  check('a capital X also counts as done', tasks[2].task === 'done')
  check('a malformed box is plain text', tasks[3].task === undefined && tasks[3].text === '[] not a task')
  check('an ordinary item is not a task', tasks[4].task === undefined)
  check('a nested task keeps its depth', tasks[5].task === 'todo' && tasks[5].depth === 1)
  check('a link-looking box with a target is not a task', blocks('- [x](https://example.com) here')[0].items[0].task === undefined)

  // An unterminated fence is exactly what a streaming reply looks like mid-block.
  const openFence = blocks('```ts\nconst x = 1')
  check('unterminated code fence still parses as code', openFence[0].kind === 'code')
  check('code fence keeps its language', openFence[0].lang === 'ts')
  check('closed fence excludes its delimiters', blocks('```\nbody\n```')[0].lines.join() === 'body')
  check('markup inside a fence is not parsed', blocks('```\n# not a heading\n```')[0].lines[0] === '# not a heading')

  // Fences: ~~~ works, and a longer fence can carry a shorter one as plain text.
  const tilde = blocks('~~~py\nprint(1)\n~~~\nafter')
  check('a tilde fence is code', tilde[0].kind === 'code' && tilde[0].lang === 'py' && tilde[0].lines.join() === 'print(1)' && tilde[1].kind === 'p')
  check('a backtick fence does not close on tildes', blocks('```\na\n~~~\nb\n```')[0].lines.join() === 'a,~~~,b')
  const nestedFence = blocks('````md\n```js\nx\n```\n````\nafter')
  check('a four-backtick fence holds a three-backtick one', nestedFence[0].kind === 'code' && nestedFence[0].lines.join('|') === '```js|x|```' && nestedFence[1].kind === 'p', JSON.stringify(nestedFence))
  check('a longer closing fence closes a shorter one', blocks('```\na\n````\nb')[1].kind === 'p')
  check('closing text after a fence does not close it', blocks('```\na\n```js\nb\n```').length === 1)

  const table = blocks('| a | b |\n|---|---|\n| 1 | 2 |')[0]
  check('table header parsed', table.kind === 'table' && table.header.join() === 'a,b')
  check('table rows parsed', table.rows.length === 1 && table.rows[0].join() === '1,2')
  check('a lone pipe line is not a table', blocks('a | b')[0].kind === 'p')

  section('Markdown: inline grammar')

  const types = (s) => parseInline(s).map((t) => t.type).join(',')
  const values = (s) => parseInline(s).map((t) => t.value)

  check('bold', types('**x**') === 'bold')
  check('italic with asterisk', types('*x*') === 'italic')
  check('strikethrough', types('~~x~~') === 'strike')
  check('inline code', types('`x`') === 'code')
  check('plain text is a single token', types('hello world') === 'text')
  check('mixed sequence keeps order', types('a **b** c `d`') === 'text,bold,text,code')

  // Code binds tightest, which matters when the model explains markdown itself.
  check('markup inside code stays literal', values('`**not bold**`')[0] === '**not bold**')

  // Identifiers must survive: snake_case turning into italics is a classic renderer bug.
  check('underscores mid-word are not emphasis', types('a_b_c') === 'text', types('a_b_c'))
  check('a bare asterisk is literal', types('2 * 3') === 'text', types('2 * 3'))

  const link = parseInline('[text](https://example.com)')[0]
  check('link text and href are separated', link.type === 'link' && link.value === 'text' && link.href === 'https://example.com')

  const wiki = parseInline('see [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now')
  check('a link target may hold balanced parentheses', wiki[1].type === 'link' && wiki[1].href === 'https://en.wikipedia.org/wiki/Foo_(bar)' && wiki[2].value === ' now', JSON.stringify(wiki))
  check('a link with a title keeps just the target', parseInline('[a](https://x.dev "title")')[0].href === 'https://x.dev')

  // The renderer only turns http(s) into anchors, but the parser should still tokenise it so
  // the label is shown rather than the raw target.
  const script = parseInline('[click](javascript:alert(1))')[0]
  check('a non-http link is still parsed as a link token', script.type === 'link')
  check('and its label is preserved', script.value === 'click')

  check('unclosed emphasis does not swallow the line', types('**unterminated') === 'text', types('**unterminated'))

  section('Markdown: a streaming reply settles without changing what it renders')

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const reply = [
    '# Plan',
    '',
    'First, a paragraph that runs',
    'across two lines.',
    '',
    '- one',
    '- two',
    '  - nested',
    '1. ordered',
    '',
    '> a quote',
    '> that continues',
    '',
    '```ts',
    'const a = 1',
    '',
    'const b = 2',
    '```',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '---',
    'Closing words with **bold** and `code`.',
    '',
    '  # an indented hash',
    '',
    'after | it',
    '',
    'Last.'
  ].join('\n')

  const split = splitSettled(reply)
  check('the settled part and the tail make up the whole reply', split.settled + split.tail === reply)
  check('a long reply settles most of itself', split.settled.length > reply.length / 2, `${split.settled.length} of ${reply.length}`)
  check('the two parts parse to what the whole does', same([...parseBlocks(split.settled), ...parseBlocks(split.tail)], parseBlocks(reply)))

  const fenced = splitSettled('p1\n\np2\n\np3\n\n```\na\n\nb\n\nc\n\nd')
  check('an open code fence is never cut, whatever blank lines it holds', fenced.tail.includes('```\na\n\nb\n\nc\n\nd') && !fenced.settled.includes('```'))
  check('a reply of one or two blocks settles nothing', splitSettled('just\n\ntwo').settled === '')

  // Every step of a reply arriving a character at a time renders exactly what parsing it whole would.
  const paragraphs = Array.from({ length: 24 }, (_, i) => `Paragraph ${i} with *some* text${i % 5 ? '' : '\n- and\n- a list'}.`).join('\n\n')
  const loosePlan = ['Steps', '', '1. one', '', '2. two', '', '   still two', '', '3. three', '', 'After the list.', '', '- a', '', '  - nested', '', '```', 'x', '```', '', 'End.'].join('\n')
  const documents = { reply, crlf: reply.replace(/\n/g, '\r\n'), paragraphs, loosePlan }
  for (const [name, doc] of Object.entries(documents)) {
    for (const keep of [1, 2]) {
      const parse = streamingParser(keep)
      let differsAt = -1
      for (let n = 0; n <= doc.length; n++) {
        const { settled, live } = parse(doc.slice(0, n))
        if (!same([...settled, ...live], parseBlocks(doc.slice(0, n)))) {
          differsAt = n
          break
        }
      }
      check(`streamed a character at a time, ${name} renders as it would whole (keeping ${keep} live)`, differsAt === -1, `first differs at ${differsAt}`)
    }
  }

  const stable = streamingParser()
  const earlier = stable(paragraphs.slice(0, 400)).settled
  const later = stable(paragraphs.slice(0, 600)).settled
  check('blocks that have settled come back as the same objects', earlier.length > 0 && later.length > earlier.length && earlier.every((b, i) => later[i] === b))

  const restarted = streamingParser()
  restarted(reply)
  const other = restarted('Another\n\nreply entirely')
  check('a different reply starts over', same([...other.settled, ...other.live], parseBlocks('Another\n\nreply entirely')))
}
