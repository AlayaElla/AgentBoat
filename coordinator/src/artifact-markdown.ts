import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Marked, Renderer } from 'marked'
import { pluginDataPath } from '../scripts/orca-cli.mjs'
import { fileType, maxLinkFileBytes, maxLinkFiles, readContainedFile, readRegisteredFile } from './link-files'
import { fail, fingerprint } from './store'

export const isMarkdownArtifact = (file: string) => /^\.(?:md|markdown)$/i.test(path.extname(file))
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export async function artifactMarkdownPage(root: string, file: string, directory = pluginDataPath(), cached = false) {
  const { actual, data: source } = cached
    ? { actual: file, data: await readContainedFile(root, file, 1024 ** 2) }
    : await readRegisteredFile(file, 1024 ** 2)
  const imageRoot = path.dirname(actual)
  const images = new Map<string, { id: number; source: string }>()
  const hrefs = new Set<string>()
  const linked = new Set<number>()
  let byteBudget = maxLinkFileBytes - source.length
  const parser = new Marked({ gfm: true, breaks: true, renderer: {
    html: ({ text }) => escape(text),
    text(token) {
      // Marked treats text inside raw HTML such as <code> as already escaped.
      if ('escaped' in token && token.escaped) return escape(token.text)
      return Renderer.prototype.text.call(this, token)
    },
    table(token) {
      return `<div class="table-wrap">${Renderer.prototype.table.call(this, token).trimEnd()}</div>\n`
    },
    link({ href, tokens }) {
      if (images.has(href)) return imageLink(href, escape(this.parser.parseInline(tokens, this.parser.textRenderer)))
      const label = this.parser.parseInline(tokens)
      if (href.startsWith('#')) return `<a href="${escape(href)}">${label}</a>`
      if (/^(?:https?:\/\/|mailto:)/i.test(href) && URL.canParse(href)) {
        return `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      }
      return label
    },
    image: ({ href, text }) => imageLink(href, escape(text))
  } })
  function imageLink(href: string, label: string) {
    const image = images.get(href)
    if (!image) return label
    const { id } = image
    const back = linked.has(id) ? '' : ` id="link-${id}"`
    linked.add(id)
    return `<a${back} href="#image-${id}">${label}</a>`
  }
  const tokens = parser.lexer(source.toString('utf8').replace(/^\uFEFF/, ''))
  parser.walkTokens(tokens, token => {
    if (token.type === 'link' || token.type === 'image') hrefs.add(token.href)
  })
  for (const href of hrefs) {
    if (images.size >= maxLinkFiles || !byteBudget) break
    // Only embed relative raster images within the document directory.
    let name: string
    try { name = decodeURIComponent(href) } catch { continue }
    if (!name || name.startsWith('/') || /[\\:?#\u0000-\u001f\u007f]/.test(name)) continue
    const type = fileType(name)
    if (!/^image\/(?:png|jpeg|webp|gif)$/.test(type)) continue
    const data = await readContainedFile(imageRoot, path.resolve(imageRoot, name), byteBudget).catch(() => undefined)
    if (!data?.length) continue
    byteBudget -= data.length
    images.set(href, { id: images.size + 1, source: `data:${type};base64,${data.toString('base64')}` })
  }
  const body = parser.parser(tokens)
  const figures = [...images.values()].map(({ id, source }) => `<figure id="image-${id}">
    <a href="#link-${id}">返回正文</a><img src="${source}" alt="对照图"></figure>`).join('\n')
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(path.basename(file))}</title>
<style>
:root {
  color-scheme: light dark;
  --paper: #fff; --ink: #263245; --title: #101c30; --muted: #505f74;
  --accent: #165ec7; --soft: #f4f7fb; --head: #edf2f8; --line: #dbe3ed;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #14181f; --ink: #d7dfeb; --title: #f3f6fc; --muted: #b2bfd1;
    --accent: #8abaff; --soft: #1d242f; --head: #252f3e; --line: #354152;
  }
}
body {
  max-width: 56rem; margin: clamp(1.5rem, 5vw, 4rem) auto 5rem; padding: 0 1.25rem;
  font: 16px/1.8 system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--paper); color: var(--ink); overflow-wrap: anywhere;
}
h1,h2,h3,h4,h5,h6 { margin: 1.6em 0 .55em; color: var(--title); line-height: 1.35; font-weight: 650 }
h1 { font-size: clamp(1.7rem, 4vw, 2.2rem); letter-spacing: -.025em }
h2 { font-size: 1.45rem } h3 { font-size: 1.18rem } h4,h5,h6 { font-size: 1rem }
p,ul,ol,blockquote,pre,.table-wrap { margin: 1em 0 }
body > :first-child, blockquote > :first-child { margin-top: 0 }
blockquote > :last-child { margin-bottom: 0 }
ul,ol { padding-left: 1.6em } li+li,li :is(ol,ul) { margin: .25em 0 }
li:has(> input[type=checkbox]:first-child) { list-style: none }
input[type=checkbox] { margin: 0 .45em 0 -1.5em; accent-color: var(--accent) }
a { color: var(--accent); text-underline-offset: .2em; text-decoration-thickness: 1px }
a:hover { text-decoration-thickness: 2px }
blockquote { color: var(--muted); border-left: 3px solid var(--accent); padding: .75em 1.1em; background: var(--soft); border-radius: 0 .5rem .5rem 0 }
hr { margin: 2em 0; border: 0; border-top: 1px solid var(--line) }
code { font: .9em/1.65 ui-monospace, "Cascadia Mono", Consolas, monospace }
:not(pre)>code { padding: .12em .35em; background: var(--soft); border-radius: .3em }
pre { overflow-x: auto; background: var(--soft); border-radius: .65rem; padding: 1em 1.25em; line-height: 1.6 }
.table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: .65rem }
table { width: 100%; border-collapse: collapse; font-size: .94rem; font-variant-numeric: tabular-nums }
th,td { padding: .65em 1em; min-width: 4em; overflow-wrap: normal; vertical-align: top }
th { color: var(--title); background: var(--head); font-weight: 600 }
th:not([align]) { text-align: start }
td { border-top: 1px solid var(--line) }
th+th,td+td { border-left: 1px solid var(--line) }
figure { display: none; margin: 2rem 0 } figure:target { display: block }
img { display: block; max-width: 100%; margin-top: 1rem }
</style><body>${body}${figures}</body></html>`

  const folder = path.join(directory, 'markdown-previews')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (!(await lstat(folder)).isDirectory()) fail('成果预览目录不安全')
  const output = path.join(folder, `${fingerprint([root, file])}.html`)
  const temp = path.join(folder, `${randomUUID()}.tmp`)
  const outputFile = await open(temp, 'wx', 0o600)
  try {
    try { await outputFile.writeFile(html) } finally { await outputFile.close() }
    await rename(temp, output)
  } finally { await rm(temp, { force: true }) }
  return output
}
