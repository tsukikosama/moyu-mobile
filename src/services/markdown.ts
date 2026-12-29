import { marked } from 'marked'
import DOMPurify from 'dompurify'

const renderer = new marked.Renderer()

renderer.code = ({ text, lang }) => {
  const safeLang = (lang || 'text').replace(/[^\w+-]/g, '').slice(0, 20)
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  return `<div class="code-block"><div class="code-head"><span>${safeLang}</span><button type="button" class="copy-code" data-code="${escaped}">复制</button></div><pre><code>${escaped}</code></pre></div>`
}

marked.setOptions({
  breaks: true,
  gfm: true,
  renderer
})

export function renderMarkdown(source: string | undefined): string {
  if (!source) return ''
  const html = marked.parse(source) as string
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['data-code', 'type', 'class']
  })
}
