import { Marked } from 'marked'
import katex from 'katex'
import sanitize from 'sanitize-html'
import { redact } from '../core/common.js'
const md = new Marked({
  gfm: true,
  renderer: {
    image({ text }) {
      return '[附件] ' + text.replace(/[<>&]/g, '')
    },
    html() {
      return ''
    },
    link({ text }) {
      return text.replace(/[<>&]/g, '')
    },
  },
})
const math =
  'math semantics mrow mi mn mo mtext mspace mfrac msqrt mroot mstyle merror mpadded mphantom mfenced menclose msub msup msubsup munder mover munderover mmultiscripts mtable mtr mtd'.split(
    ' ',
  )
export function render(text: string) {
  const body = redact(text).slice(0, 16000)
  const raw = md.parse(body, { async: false }).replace(/\$([^$\n<>]{1,500})\$/g, (_m, formula) => {
    try {
      return katex.renderToString(formula, {
        output: 'mathml',
        throwOnError: true,
        trust: false,
        maxExpand: 100,
        maxSize: 20,
      })
    } catch {
      return formula
    }
  })
  return sanitize(raw, {
    allowedTags: [
      ...math,
      'p',
      'br',
      'strong',
      'em',
      'small',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'ul',
      'ol',
      'li',
      'code',
      'pre',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'h4',
      'hr',
      'del',
    ],
    allowedAttributes: {},
    allowedSchemes: [],
  })
}
export function page<T>(items: T[], before?: number, since?: number) {
  const end = Math.min(before ?? items.length, items.length)
  const start = Math.max(end - 400, since ?? 0, 0)
  return { items: items.slice(start, end), start, end, total: items.length, more: start > 0 }
}
