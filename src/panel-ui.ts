export function el(tag: string, attrs: Record<string, any> = {}, ...children: any[]): HTMLElement {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on')) (e as any)[k] = v
    else if (['value', 'checked', 'indeterminate', 'disabled', 'inert'].includes(k)) (e as any)[k] = v
    else e.setAttribute(k, String(v))
  }
  e.append(...children.flat(12).filter(v => v !== undefined && v !== null && v !== false).map(v => v instanceof Node ? v : document.createTextNode(String(v))))
  return e
}
// Interpret a small Markdown subset. Never pass source text to an HTML parser,
// including link labels, fenced code, or unsupported markup.
function inlineMarkdown(parent: HTMLElement, line: string) {
  const token = /`([^`]+)`|\[([^\[\]]+)\]\(([^\s()]*(?:\([^()\s]*\)[^()\s]*)*)\)|https?:\/\/[^\s<>"'`]+|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|(?<!\w)_([^_]+)_(?!\w)/gi
  let offset = 0
  for (const match of line.matchAll(token)) {
    const [raw, code, label, target, bold, strong, italic, emphasis] = match
    parent.append(line.slice(offset, match.index))
    offset = match.index! + raw.length
    if (code) parent.append(el('code', {}, code))
    else if (bold || strong) parent.append(el('strong', {}, bold || strong))
    else if (italic || emphasis) parent.append(el('em', {}, italic || emphasis))
    else {
      const address = target ?? raw.replace(/[。，、；：！？）】.,;!?)\]]+$/u, '')
      let url: URL | undefined
      if (/^https?:\/\//i.test(address)) {
        try { url = new URL(address) } catch { /* malformed links stay literal */ }
      }
      if (url && (url.protocol === 'https:' || url.protocol === 'http:')) {
        parent.append(el('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer' }, label ?? address))
        if (!label) parent.append(raw.slice(address.length))
      } else parent.append(label ?? raw)
    }
  }
  parent.append(line.slice(offset))
}

function tableCells(line: string) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'))
}

export function renderMarkdown(text: string) {
  const root = el('div', { class: 'md' })
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let block: HTMLElement | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], trimmed = line.trim()
    if (!trimmed) { block = undefined; continue }
    const fence = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fence) {
      const start = ++i
      while (i < lines.length && lines[i].trim() !== fence[1]) i++
      root.append(el('pre', {}, el('code', {}, lines.slice(start, i).join('\n'))))
      block = undefined
      continue
    }
    if (trimmed.includes('|') && lines[i + 1]?.includes('|')) {
      const headings = tableCells(trimmed), rules = tableCells(lines[i + 1])
      if (rules.length === headings.length && rules.every(rule => /^:?-+:?$/.test(rule))) {
        const row = (tag: 'th' | 'td', values: string[]) => el('tr', {}, rules.map((rule, column) => {
          const align = rule.endsWith(':') ? rule.startsWith(':') ? 'center' : 'right' : 'left'
          const cell = el(tag, { align })
          inlineMarkdown(cell, values[column] ?? '')
          return cell
        }))
        const body = el('tbody')
        i++
        while (lines[i + 1]?.includes('|')) body.append(row('td', tableCells(lines[++i])))
        root.append(el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, row('th', headings)), body)))
        block = undefined
        continue
      }
    }
    const heading = /^(#{1,6})\s+(.+)/.exec(trimmed)
    if (heading || /^-{3,}$/.test(trimmed)) {
      const node = el(heading ? 'h' + heading[1].length : 'hr')
      if (heading) inlineMarkdown(node, heading[2])
      root.append(node)
      block = undefined
      continue
    }
    const list = /^(?:(\d{1,9})[.)]|[-*])\s+(.+)/.exec(trimmed)
    const quote = /^>\s?(.*)/.exec(trimmed)
    const kind = list ? list[1] ? 'ol' : 'ul' : quote ? 'blockquote' : 'p'
    if (block?.localName !== kind) {
      block = el(kind, { start: list?.[1] })
      root.append(block)
    }
    if (list) {
      const entry = el('li')
      inlineMarkdown(entry, list[2])
      block.append(entry)
    } else {
      if (block.hasChildNodes()) block.append(el('br'))
      inlineMarkdown(block, quote?.[1] ?? line)
    }
  }
  return root
}

export const keyed = (node: HTMLElement, key: string) => { node.dataset.key = key; return node }
export const row = (...c: any[]) => el('div', { class: 'row g2 wrap' }, c)
const group = (cls: string, title: string, action: HTMLElement | null, children: any[]) =>
  el('section', { class: cls, 'aria-label': title, 'data-key': title },
    el('div', { class: 'sec-h between' }, el('h2', { class: 'h2' }, title), action), children)
export const sectionCard = (title: string, action: HTMLElement | null, ...children: any[]) =>
  group('sec sec-card', title, action, children)
export const section = (title: string, ...c: any[]) => {
  const action = c[0] instanceof HTMLElement && (c[0].matches('button') || c[0].tagName === 'SPAN' && c[0].firstElementChild?.matches('button')) ? c.shift() : null
  return group('sec', title, action, c)
}
export const small = (s: string) => el('span', { class: 'muted xs any' }, s)
export const mutedText = (s: string) => el('span', { class: 'muted any' }, s)
export const card = (...c: any[]) => el('div', { class: 'card' }, c)
export const dot = (cls = '', label = '') => el('span', { class: `dot ${cls}`, role: label ? 'img' : undefined, 'aria-label': label || undefined, 'aria-hidden': label ? undefined : 'true' })
export const pill = (n: number) => n ? el('span', { class: 'pill' }, n) : null
export const tag = (t: string, tone = '') => el('span', { class: `status-chip ${tone}` }, t)
export const callout = (text: string | HTMLElement, tone = '') => el('div', { class: `callout ${tone}`, role: tone === 'danger' ? 'alert' : 'status' }, text)
const paths = {
  chevron: 'M9 18l6-6-6-6', back: 'M15 18l-6-6 6-6', close: 'm18 6-12 12M6 6l12 12',
  // Lucide paths used by Orca for settings and refresh-cw.
  refresh: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16 M8 16H3v5',
  settings: 'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915Z M15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0Z',
  home: 'm3 10 9-7 9 7v10h-6v-6H9v6H3z'
}
export function icon(name: keyof typeof paths, cls = '') {
  const holder = el('span', { class: `i ${name === 'chevron' ? 'chev ' : ''}${cls}`, 'aria-hidden': 'true', 'data-key': `icon-${name}` })
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path')
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round')
  path.setAttribute('d', paths[name]); svg.append(path); holder.append(svg)
  return holder
}
export const agentLine = (title: string, meta: string, tone: string, status: string) =>
  el('div', { class: 'pcard-agent' },
    el('div', { class: 'agent-line row' }, dot(tone), el('span', { class: 'agent-title grow trunc', title }, title), tag(status, tone)),
    el('span', { class: 'meta muted trunc', title: meta }, meta))
export const attentionCard = (...content: any[]) => el('div', { class: 'card attention-card' }, content)
export const cardActions = (...content: any[]) => el('div', { class: 'card-actions stack g2' }, content)
export const cardArtifacts = (...content: any[]) => el('div', { class: 'card-artifacts stack g2' }, content)
export const item = (title: string, summary: string, action?: () => any, extra?: any, subtitle?: HTMLElement, description = summary) => el(action ? 'button' : 'div', { type: action ? 'button' : undefined, class: 'item', 'aria-label': title, 'aria-description': description, onclick: action, title }, extra?.classList?.contains('dot') ? extra : null, el('span', { class: 'body' }, el('span', { class: 'trunc' }, title), subtitle ?? (summary ? bodyText(summary) : null)), !extra?.classList?.contains('dot') ? extra : null, action ? icon('chevron') : null)
export function check(label: string, checked: boolean, change: (v: boolean) => void, options: { type?: string; name?: string; value?: string; disabled?: boolean; 'data-focus'?: string } = {}) {
  return el('label', { class: 'opt' }, el('input', { type: 'checkbox', ...options, checked, onchange: (e: Event) => change((e.target as HTMLInputElement).checked) }), el('span', { class: 'any' }, label))
}
export function expansion(open: boolean, content: any, id?: string) {
  return el('div', { class: open ? 'xp open' : 'xp', 'data-key': 'expansion', 'data-expansion': id },
    el('div', { class: 'xp-in', inert: !open, 'aria-hidden': !open ? 'true' : undefined }, content))
}
export const skeleton = () => el('div', { class: 'skeleton', role: 'status', 'aria-label': '正在读取' }, [1, 2, 3].map(i => el('div', { class: `sk sk-${i}`, 'aria-hidden': 'true' })))
export const note = (text: string, label: string, action: () => any, danger = false) => el('button', { type: 'button', class: `note${danger ? ' danger' : ''}`, onclick: action }, dot(danger ? 'bad' : 'need'), el('span', { class: 'grow any' }, text), el('span', { class: 'go' }, label, icon('chevron')))
export const bodyText = (text: string) => el('span', { class: 'any' }, text)
export const emptyState = (text: string) => el('p', { class: 'empty any' }, text)
export const detailPane = (wide: boolean, closing: boolean, header: HTMLElement | null, layers: HTMLElement[]) =>
  el('section', { class: 'pane' + (wide ? ' wide-pane' : '') + (closing ? ' closing' : ''), id: 'detail-pane',
    inert: closing, 'aria-hidden': closing ? 'true' : undefined, 'aria-label': '详情' },
    header, el('div', { class: 'pane-layers' }, layers))
export const previewFailure = (cls: string, reason: string, ...actions: HTMLElement[]) =>
  el('div', { class: cls, role: 'alert' }, bodyText(reason), row(actions))
export const heading = (tag: string, key: string, title: string) => el(tag, { class: 'h1 grow trunc', tabindex: '-1', 'data-heading': '', 'data-key': 'heading-' + key }, title)
export const toolbar = (top: boolean, inert: boolean, ...children: any[]) =>
  el(top ? 'header' : 'div', { class: top ? 'top' : 'pane-top', 'data-key': top ? 'header' : 'pane-top', inert }, children)
export function pageLayer(key: string, label: string, visible: boolean, leaving: boolean, direction: string, skip: boolean | undefined, content: any, home = false) {
  return el('section', { class: 'layer' + (home ? ' home-layer' : '') + (!visible ? leaving ? ' out' : ' covered' : direction ? ' in-' + direction : ''),
    'data-key': key, 'data-skip': skip ? '' : undefined, inert: !visible, 'aria-hidden': !visible ? 'true' : undefined, 'aria-label': label }, content)
}

type UIContext = {
  form: Record<string, any>
  key: string
  busy: boolean
  busyAction: string
  clicked: (id: string) => void
  markDirty: () => void
  render: () => void
}

export function createPanelUI(context: UIContext) {
  let actionIds: Record<string, number> = {}
  const folded = new Map<string, boolean>()
  const expandedDetails = new Set<string>()
  const { render, markDirty } = context
  const beginRender = () => { actionIds = {} }
  function button(text: string, action: () => any, cls = '', disabled = false, title = '', glyph?: keyof typeof paths) {
    const { busy, busyAction } = context
    const label = text || title
    const id = `${label}:${actionIds[label] = (actionIds[label] ?? 0) + 1}`, waiting = busy && id === busyAction
    return el('button', { type: 'button', class: `btn ${cls}`, disabled: disabled || busy, title: title || text, 'data-action': id, 'aria-busy': waiting ? 'true' : undefined,
      'aria-label': !text || cls.includes('icon') || waiting ? label : undefined, onclick: () => { context.clicked(id); void action() } },
    waiting ? [el('span', { class: 'spinner', 'aria-hidden': 'true' }), label.startsWith('提交') ? text : '处理中…'] : [glyph ? icon(glyph) : null, text ? el('span', { class: 't trunc' }, text) : null])
  }
  function entityChip(label: string, action: () => any, tone: string, status: string, compact = false) {
    return el('button', { type: 'button', class: 'entity-chip', title: label + ' · ' + status, disabled: context.busy,
      'aria-label': label, 'aria-description': status, onclick: action },
      dot(tone), el('span', { class: 'name any' }, label), compact ? null : tag(status, tone || 'idle'), icon('chevron'))
  }
  function artifactRow(title: string, label: string, version: string, kind: string, action: () => any, prefix = '打开成果 · ') {
    const name = prefix + title
    const entry = button(name, action, 'artifact-btn')
    entry.setAttribute('aria-label', name)
    entry.setAttribute('aria-description', kind)
    if (entry.hasAttribute('aria-busy')) return entry
    const fileName = version && label.endsWith(' ' + version) ? label.slice(0, -version.length - 1) : label
    entry.replaceChildren(tag(kind, 'artifact-kind'), el('span', { class: 'grow trunc', title }, fileName),
      fileName !== title ? el('span', { class: 'muted artifact-version' }, version) : '', icon('chevron'))
    return entry
  }
  function input(label: string, initial: any = '', type = 'text', change?: (value: string) => void, placeholder?: string, fields = context.form, feedback = false, blur?: () => void) {
    const name = label
    if (!feedback && !(name in fields)) fields[name] = initial
    const e = el(type === 'textarea' ? 'textarea' : 'input', { class: 'in', type: type === 'textarea' ? undefined : type, value: feedback ? initial : fields[name], placeholder, 'data-focus': name, maxlength: type === 'password' ? 4096 : 8000,
      oninput: (e: Event) => { const value = (e.target as HTMLInputElement).value; if (!feedback) { fields[name] = value; if (fields === context.form) markDirty() } change?.(value) },
      ...(blur ? { onblur: blur } : {}) })
    const caption = feedback ? label.split(' ')[0] : label
    return el('label', { class: 'field' }, el('span', { class: 'lb' }, caption), e)
  }
  function select(label: string, options: Record<string, string>, initial: string, change?: (v: string) => void, placeholder?: string, badge?: HTMLElement) {
    const fields = context.form
    if (!(label in fields)) fields[label] = initial
    const s = el('select', { class: 'in', 'aria-label': label, 'data-focus': label, onchange: (e: Event) => { fields[label] = (e.target as HTMLSelectElement).value; if (fields === context.form) markDirty(); change?.(fields[label]) } }, placeholder ? el('option', { value: '', disabled: true }, placeholder) : null, Object.entries(options).map(([v, t]) => el('option', { value: v }, t))) as HTMLSelectElement
    s.value = fields[label]
    return el('label', { class: 'field' }, el('span', { class: badge ? 'lb row g2' : 'lb' }, label, badge), el('span', { class: 'sel' }, s))
  }
  function tabButtons(label: string, entries: { id: string; name: string; count?: number }[], selected: string, choose: (id: string) => void) {
    return el('div', { class: 'tabs', role: 'tablist', 'aria-label': label, style: `--n:${entries.length};--i:${entries.findIndex(({ id }) => id === selected)}`, onkeydown: (e: KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
      const tablist = e.currentTarget as HTMLElement
      const buttons = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role=tab]')), at = buttons.indexOf(document.activeElement as HTMLButtonElement)
      e.preventDefault()
      const next = buttons[e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (at + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]
      next?.click(); next?.focus()
    } }, el('span', { class: 'ind', 'aria-hidden': 'true' }), entries.map(({ id, name, count }) => el('button', {
      type: 'button', role: 'tab', class: 'tab', tabindex: selected === id ? 0 : -1, 'aria-selected': String(selected === id), 'aria-controls': context.key + '-tab',
      onclick: () => choose(id)
    }, name, count ? el('span', { class: 'n', 'aria-hidden': 'true' }, count) : null)))
  }
  function fold(id: string, title: string, body: () => any, { defaultOpen = false, asButton = false } = {}) {
    const open = folded.get(id) ?? defaultOpen
    return el('div', { 'data-key': id }, el('button', { type: 'button', class: asButton ? 'fold-h btn' : 'fold-h', 'aria-expanded': String(open), onclick: () => { folded.set(id, !open); render() } },
      icon('chevron', 'turn'), title),
    expansion(open, open || folded.has(id) ? el('div', { class: 'fold-b', 'data-skip': open ? undefined : '' }, open ? body() : null) : null))
  }
  function returnButton(title: string, action: () => void, count?: number) {
    const control = button(title, action, 'text sm back', false, '返回「' + title + '」', 'back')
    control.setAttribute('aria-label', '返回「' + title + '」')
    if (count) control.append(pill(count)!)
    return control
  }
  function detailsToggle(key: string, bodyId: string, show: string, hide: string) {
    const expanded = expandedDetails.has(key)
    const control = button(expanded ? hide : show, () => {
      if (expanded) expandedDetails.delete(key)
      else expandedDetails.add(key)
      render()
    }, 'text sm details-toggle')
    control.setAttribute('aria-expanded', String(expanded))
    control.setAttribute('aria-controls', bodyId)
    return { expanded, control: keyed(control, bodyId + '-toggle') }
  }
  return { button, entityChip, artifactRow, input, select, tabButtons, fold, beginRender, returnButton, detailsToggle }
}
