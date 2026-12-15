import { renderMarkdown } from './panel-ui'
import { readableArtifact } from './artifact-kind'
import type {} from 'orca/frame'
import type { ArtifactRef, StreamMethod } from './link-artifacts'

export type PreviewFileInfo = { name: string; type: string; size: number; key: string; method?: StreamMethod }
export type PreviewCached = { name: string; type: string; size: number; blob: Blob; method?: StreamMethod }
export type PreviewOptions = {
  reader?: boolean
  cached?: PreviewCached
  pending?: () => Promise<PreviewCached | undefined>
  openAction?: { label: string; run: () => void }
}
export const previewableImageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/avif', 'image/bmp', 'image/x-icon'] as const

export async function readArtifactBytes(
  file: PreviewFileInfo,
  read: (key: string, offset: number) => Promise<string>,
  aborted?: () => boolean
): Promise<Uint8Array<ArrayBuffer> | null> {
  const bytes = new Uint8Array(file.size)
  for (let offset = 0; offset < bytes.length;) {
    const raw = atob(await read(file.key, offset))
    if (aborted?.()) return null
    if (!raw.length || offset + raw.length > bytes.length) throw Error('成果读取不完整，请重新获取')
    for (let i = 0; i < raw.length; i++) bytes[offset++] = raw.charCodeAt(i)
  }
  return bytes
}

async function showPdf(bytes: Uint8Array, body: HTMLElement, dialog: HTMLDialogElement) {
  const base = new URL('./assets/pdf/', document.baseURI)
  const pdfjs: typeof import('pdfjs-dist') = await import(new URL('pdf.min.mjs', base).href)
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', base).href
  const task = pdfjs.getDocument({ data: bytes, cMapUrl: new URL('cmaps/', base).href, cMapPacked: true,
    standardFontDataUrl: new URL('standard_fonts/', base).href, wasmUrl: new URL('wasm/', base).href,
    useWasm: false, maxImageSize: 16_000_000 })
  const dispose = () => { void task.destroy().catch(() => {}) }
  if (!dialog.open) { dispose(); return }
  dialog.addEventListener('close', dispose, { once: true })
  const pdf = await task.promise
  const canvas = document.createElement('canvas'), count = document.createElement('span')
  const previous = document.createElement('button'), next = document.createElement('button')
  previous.textContent = '上一页'; next.textContent = '下一页'
  let current = 1
  async function draw() {
    previous.disabled = next.disabled = true
    const page = await pdf.getPage(current)
    const unit = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: Math.min(2, 1600 / Math.max(unit.width, unit.height)) })
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height)
    await page.render({ canvas, viewport }).promise
    count.textContent = current + ' / ' + pdf.numPages
    previous.disabled = current === 1; next.disabled = current === pdf.numPages
    page.cleanup()
  }
  const turn = (by: number) => {
    current += by
    void draw().catch(() => { body.textContent = '此页无法预览' })
  }
  previous.onclick = () => turn(-1); next.onclick = () => turn(1)
  body.replaceChildren(canvas)
  if (pdf.numPages > 1) body.append(previous, count, next)
  await draw()
}

function attachBlankClose(dialog: HTMLDialogElement, body: HTMLElement) {
  const isBlank = (e: MouseEvent) => {
    if (e.target === body) return true
    if (e.target !== dialog) return false
    const rect = dialog.getBoundingClientRect()
    const outside = e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom
    if (outside) return true
    const inContentX = e.clientX >= rect.left + dialog.clientLeft && e.clientX < rect.left + dialog.clientLeft + dialog.clientWidth
    const inContentY = e.clientY >= rect.top + dialog.clientTop && e.clientY < rect.top + dialog.clientTop + dialog.clientHeight
    return inContentX && inContentY
  }
  let blankDown = false
  dialog.addEventListener('pointerdown', e => { blankDown = e.button === 0 && isBlank(e) })
  dialog.addEventListener('click', e => {
    if (isBlank(e) && (blankDown || e.detail === 0)) dialog.close()
    blankDown = false
  })
}

function createPreviewDialog(label: string, initialStatus = '', openAction?: PreviewOptions['openAction']) {
  const dialog = document.createElement('dialog'), body = document.createElement('div')
  dialog.className = 'artifact-preview'
  dialog.setAttribute('aria-label', label)
  const title = document.createElement('h2'), close = document.createElement('button')
  title.textContent = label; close.textContent = '关闭'; close.onclick = () => dialog.close()
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  status.textContent = initialStatus
  const header = document.createElement('header'), open = document.createElement('button')
  header.append(title)
  if (openAction) {
    open.textContent = openAction.label
    open.onclick = () => { dialog.close(); openAction.run() }
    header.append(open)
  }
  header.append(close)
  dialog.append(header, body, status)
  attachBlankClose(dialog, body)
  dialog.addEventListener('close', () => dialog.remove(), { once: true })
  document.body.append(dialog); dialog.showModal()
  return { dialog, body, status, open }
}

export async function previewArtifact(
  label: string,
  ref: (ArtifactRef & { id: string }) | undefined,
  getFile: () => Promise<PreviewFileInfo>,
  read: (key: string, offset: number) => Promise<string>,
  options?: PreviewOptions
) {
  if (document.querySelector('dialog.artifact-preview[open]')) return
  const { dialog, body, status, open } = createPreviewDialog(
    label,
    options?.cached ? '' : ref ? '正在从对方取文件…' : '正在读取附件…',
    options?.openAction
  )
  const methodLabel = (method: StreamMethod) => method === 'direct' ? '整文件直传' : '分块传输'
  const progress = !options?.cached && ref ? orca.plugin.on('workspace.artifactProgress', p => {
    if (p.id === ref.id && p.projectId === ref.projectId && p.taskId === ref.taskId && p.artifactId === ref.artifactId)
      status.textContent = !p.size ? methodLabel(p.method) : `${methodLabel(p.method)} ${(p.received / 1e6).toFixed(1)}/${(p.size / 1e6).toFixed(1)} MB`
  }) : undefined
  let progressDisposed = false
  const disposeProgress = () => { if (!progressDisposed) { progressDisposed = true; progress?.dispose() } }
  if (progress) dialog.addEventListener('close', disposeProgress, { once: true })
  try {
    let fileName: string, fileType: string
    let blob: Blob
    let rawBytes: Uint8Array | undefined
    let cached = options?.cached
    if (!cached && options?.pending) {
      cached = await options.pending()
      if (!dialog.open) return
    }
    if (cached) {
      disposeProgress()
      fileName = cached.name
      fileType = cached.type
      blob = cached.blob
    } else {
      const file = await getFile().finally(disposeProgress)
      if (!dialog.open) return
      if (options?.reader && options.openAction) {
        if (!readableArtifact(file.name)) { dialog.close(); options.openAction.run(); return }
        if (file.type === 'text/markdown') open.textContent = '在系统浏览器打开'
      }
      const bytes = await readArtifactBytes(file, read, () => !dialog.open)
      if (!bytes || !dialog.open) return
      fileName = file.name; fileType = file.type
      rawBytes = bytes
      blob = new Blob([bytes], { type: file.type })
    }
    status.textContent = ''
    const save = document.createElement('button')
    save.textContent = '保存到本机'
    save.onclick = async () => {
      try {
        if (!orca.files) throw Error('请在 Orca 桌面面板中保存')
        save.disabled = true
        const data = rawBytes ?? new Uint8Array(await blob.arrayBuffer())
        if ((await orca.files.saveAs({ suggestedName: fileName, data })).status === 'saved') status.textContent = '已保存'
      } catch { status.textContent = '暂时无法保存，请在 Orca 桌面面板中重试' }
      finally { save.disabled = false }
    }
    dialog.append(save)
    if ((previewableImageTypes as readonly string[]).includes(fileType)) {
      const img = document.createElement('img')
      const url = URL.createObjectURL(blob)
      dialog.addEventListener('close', () => URL.revokeObjectURL(url), { once: true })
      img.alt = label
      img.onload = () => { if (img.getBoundingClientRect().width === 0) img.style.width = '100%' }
      img.onerror = () => { status.textContent = '此图片无法预览' }
      img.src = url
      body.append(img)
    } else if (fileType === 'application/pdf') {
      const bytes = rawBytes ?? new Uint8Array(await blob.arrayBuffer())
      try { await showPdf(bytes.slice(), body, dialog) }
      catch { status.textContent = '此 PDF 无法预览，可以保存到本机查看' }
    }
    else if (['text/plain', 'text/markdown', 'text/csv', 'application/json'].includes(fileType)) {
      const bytes = rawBytes ?? new Uint8Array(await blob.arrayBuffer())
      const text = new TextDecoder().decode(bytes)
      if (options?.reader && fileType === 'text/markdown') body.append(renderMarkdown(text))
      else {
        const pre = document.createElement('pre')
        pre.textContent = text; body.append(pre)
      }
    }
  } catch (e) {
    if (!dialog.open) return
    status.textContent = e instanceof Error ? e.message : '暂时无法查看此成果'
    const retry = document.createElement('button')
    retry.textContent = '重试'
    retry.onclick = () => { dialog.close(); void previewArtifact(label, ref, getFile, read, options?.openAction ? { reader: options.reader, openAction: options.openAction } : undefined) }
    body.replaceChildren(retry)
  } finally {
    disposeProgress()
  }
}

export function previewImageUrl(label: string, url: string) {
  if (document.querySelector('dialog.artifact-preview[open]')) return
  const { body, status } = createPreviewDialog(label)
  const img = document.createElement('img')
  img.alt = label
  img.onload = () => { if (img.getBoundingClientRect().width === 0) img.style.width = '100%' }
  img.onerror = () => { status.textContent = '此图片无法预览' }
  img.src = url
  body.append(img)
}
