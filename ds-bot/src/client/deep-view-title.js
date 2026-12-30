const squash = text => text.replace(/\s+/g, ' ').trim()

// The words of a line that is only a heading or only bold or italic; undefined when the line
// holds anything the plain title above it would not show, such as a link, code or a footnote.
function plainLine(text) {
  const line = squash(text.replace(/^\s*#{1,6}\s+/, ''))
  const words = /^(\*\*|__|\*|_)(.+)\1$/.exec(line)?.[2] ?? line
  return /[*`[\]<>\\@$~]|:\/\/|\bwww\./.test(words) ? undefined : words
}

// A view often opens with a line that says the card's title again. The title is drawn
// above the view, so that line goes; a view that holds nothing else keeps it.
export function viewUnderTitle(title, view) {
  if (typeof title !== 'string' || squash(title) === '' || view?.type !== 'stack' || !Array.isArray(view.children) || view.children.length < 2) return view
  const [first, ...rest] = view.children
  return first?.type === 'text' && typeof first.text === 'string' && plainLine(first.text) === squash(title) ? { ...view, children: rest } : view
}
