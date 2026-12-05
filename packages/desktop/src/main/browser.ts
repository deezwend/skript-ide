import { ipcMain, session, WebContentsView, type BrowserWindow, type Debugger, type WebContents } from 'electron'
import { ToolError, type BrowserController, type ImageBlock } from '@skript-ide/agent'
import { IpcChannel, type BrowserBounds, type BrowserState } from '../shared/ipc'

/** Kalıcı oturum: çerezler uygulama kapansa da saklanır, kullanıcı hesaplarına bir kez giriş yapar. */
const PARTITION = 'persist:agent-browser'
const START_PAGE = 'https://www.google.com/'
const LOAD_TIMEOUT_MS = 20_000
/** Panelin açılıp konumunu bildirmesi için bekleme sınırı. */
const REVEAL_TIMEOUT_MS = 3000
/** Yükle düğmesine tıklandıktan sonra dosya seçme penceresinin açılması için bekleme sınırı. */
const CHOOSER_TIMEOUT_MS = 2500
/** Sayfa metni ve öğe listesi modele gitmeden önce kısaltılır. */
const MAX_TEXT = 4500
const MAX_ELEMENTS = 140
/** Ekran görüntüsü genişlik üst sınırı (token ve boyut dengesi). */
const MAX_SCREENSHOT_WIDTH = 1280

/**
 * Sayfada çalışan betik: görünür etkileşimli öğeleri (Shadow DOM, same-origin iframe, cursor:pointer
 * menü/satır öğeleri ve açık modal/dropdown katmanları dahil) numaralar ve sayfa özetini döndürür.
 */
const SNAPSHOT_SCRIPT = `(() => {
  const BASE_SELECTOR = 'a[href], button, input, select, textarea, summary, label[for], [role=button], [role=link], [role=checkbox], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=switch], [role=option], [role=radio], [role=combobox], [role=textbox], [role=searchbox], [contenteditable=""], [contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])'
  const POINTER_TAGS = new Set(['DIV', 'SPAN', 'LI', 'LABEL', 'TR', 'TD', 'A', 'I', 'SVG'])
  const LAYER_SELECTOR = '[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [aria-modal=true], dialog[open], .modal.show, .modal.open, .dropdown-menu.show, .dropdown-menu.open, .dropdown.open, .popover.show'
  const ROW_SELECTOR = 'tr, li, [role=row], [role=listitem], .file, .file-item, .list-item, .card'

  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim()
  const isFile = (el) => el.tagName === 'INPUT' && el.type === 'file'
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) return false
    const s = getComputedStyle(el)
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0
  }

  const seen = new Set()
  const layerCandidates = []
  const normalCandidates = []
  const fileInputs = []

  const inActiveLayer = (el) => {
    try {
      const layer = el.closest(LAYER_SELECTOR)
      if (!layer) return null
      if (!visible(layer)) return null
      const role = layer.getAttribute('role') || ''
      if (role === 'menu' || role === 'listbox' || /dropdown|popover/i.test(layer.className || '')) return 'menu'
      return 'modal'
    } catch { return null }
  }

  const collect = (root) => {
    // 1) Bilinen etkileşimli öğeler
    for (const el of root.querySelectorAll(BASE_SELECTOR)) {
      if (seen.has(el) || el.disabled) continue
      if (isFile(el)) { seen.add(el); fileInputs.push(el); continue }
      if (!visible(el)) continue
      const r = el.getBoundingClientRect()
      if (r.bottom < -50 || r.top > innerHeight * 3) continue
      seen.add(el)
      const layer = inActiveLayer(el)
      ;(layer ? layerCandidates : normalCandidates).push({ el, layer })
    }
    // 2) Modern UI'larda div/li/span/label ile yapılan tıklanabilir menü/buton öğeleri (cursor: pointer)
    const maxArea = innerWidth * innerHeight * 0.45
    for (const el of root.querySelectorAll('div, span, li, label, a:not([href])')) {
      if (seen.has(el) || el.disabled) continue
      if (!POINTER_TAGS.has(el.tagName)) continue
      const r = el.getBoundingClientRect()
      if (r.width < 8 || r.height < 8 || r.width * r.height > maxArea) continue
      if (r.bottom < -50 || r.top > innerHeight * 3) continue
      const s = getComputedStyle(el)
      if (s.cursor !== 'pointer' || s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) continue
      // İçinde zaten yakalanmış etkileşimli öğe varsa dış kapsayıcıyı ekleme
      if (el.querySelector(BASE_SELECTOR)) continue
      const label = clean(el.getAttribute('aria-label') || el.innerText || el.title || '')
      if (!label || label.length > 100) continue
      // Ebeveyni de zaten eklenmişse tekrar etme
      let dup = false
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (seen.has(p)) { dup = true; break }
      }
      if (dup) continue
      seen.add(el)
      const layer = inActiveLayer(el)
      ;(layer ? layerCandidates : normalCandidates).push({ el, layer })
    }
    // 3) Gizli dosya girişleri
    for (const el of root.querySelectorAll('input[type=file]')) {
      if (seen.has(el) || el.disabled) continue
      seen.add(el)
      fileInputs.push(el)
    }
    // 4) Açık Shadow DOM ve same-origin iframe'ler
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collect(el.shadowRoot)
    }
    if (root === document) {
      for (const frame of document.querySelectorAll('iframe')) {
        try {
          if (frame.contentDocument && visible(frame)) collect(frame.contentDocument)
        } catch {}
      }
    }
  }

  collect(document)

  const refs = []
  const items = []
  const add = (el, layer) => {
    const tag = el.tagName.toLowerCase()
    const type = tag === 'input' ? (el.type || 'text') : ''
    let label = clean(el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.alt || el.name || '').slice(0, 80)
    const extra = []
    if (layer) extra.push(layer)
    if (tag === 'a' && el.href) {
      try { extra.push(new URL(el.href, location.href).href.slice(0, 120)) } catch {}
    }
    if (type === 'password') extra.push('password field')
    else if (tag === 'input' || tag === 'textarea') { if (el.value) extra.push('value=' + JSON.stringify(el.value.slice(0, 60))) }
    if (el.checked) extra.push('checked')
    if (el.getAttribute('aria-expanded') === 'true') extra.push('expanded')
    if (el.getAttribute('aria-selected') === 'true') extra.push('selected')
    if (tag === 'select') {
      const sel = el.options[el.selectedIndex]
      if (sel) extra.push('selected=' + JSON.stringify(clean(sel.text)))
      extra.push('options: ' + [...el.options].slice(0, 10).map((o) => clean(o.text)).join(' | '))
    }
    // İkon butonları veya tekrarlayan kısa butonlar için satır/kapsayıcı bağlamı
    if (label.length < 18 && !layer) {
      try {
        const row = el.closest(ROW_SELECTOR)
        if (row && row !== el) {
          const ctx = clean(row.innerText || '').slice(0, 48)
          if (ctx && ctx !== label && !ctx.startsWith(label + ' ')) extra.push('in ' + JSON.stringify(ctx))
        }
      } catch {}
    }
    refs.push(el)
    const role = type ? tag + '[' + type + ']' : (el.getAttribute('role') || tag)
    items.push({ n: refs.length, role, label, extra: extra.join(', ') })
  }

  let omitted = false
  for (const entry of [...layerCandidates, ...normalCandidates]) {
    if (refs.length >= ${MAX_ELEMENTS}) { omitted = true; break }
    add(entry.el, entry.layer)
  }
  for (const el of fileInputs.slice(0, 10)) {
    add(el, null)
  }

  window.__agentRefs = refs
  const text = clean(document.body ? document.body.innerText : '')
  return { url: location.href, title: document.title, text: text.slice(0, ${MAX_TEXT}), truncated: text.length > ${MAX_TEXT}, items, omitted, scrollY: Math.round(scrollY), scrollMax: Math.round(Math.max(0, document.documentElement.scrollHeight - innerHeight)) }
})()`

interface Snapshot {
  url: string
  title: string
  text: string
  truncated: boolean
  items: { n: number; role: string; label: string; extra: string }[]
  omitted: boolean
  scrollY: number
  scrollMax: number
}

interface ElementInfo {
  x: number
  y: number
  role: string
  label: string
  editable: boolean
  obscured: boolean
}

interface FileChooser {
  backendNodeId: number
  multiple: boolean
}

interface Tab {
  id: number
  view: WebContentsView
}

const KEYS: Record<string, string> = {
  enter: 'Enter',
  tab: 'Tab',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  arrowdown: 'Down',
  arrowup: 'Up',
  arrowleft: 'Left',
  arrowright: 'Right',
  pagedown: 'PageDown',
  pageup: 'PageUp',
  home: 'Home',
  end: 'End',
  space: 'Space'
}

/** Kullanıcının yazdığı metni adrese çevirir; adres gibi görünmüyorsa web'de arar. */
export function addressFromInput(raw: string): string {
  const text = raw.trim()
  if (!text) return START_PAGE
  if (/^https?:\/\//i.test(text)) return text
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^localhost:\d/i.test(text) && !/^\d+\.\d+\.\d+\.\d+:\d/.test(text)) {
    throw new ToolError('Only http and https addresses can be opened.')
  }
  const looksLikeHost = !/\s/.test(text) && (/^localhost(:\d+)?(\/|$)/i.test(text) || /^[^\s/]+\.[^\s/.]{2,}(:\d+)?(\/|$|\?)/.test(text))
  return looksLikeHost ? `https://${text}` : `https://www.google.com/search?q=${encodeURIComponent(text)}`
}

/**
 * Ana pencerenin içindeki sekmeli tarayıcı. Her sekme kalıcı oturumlu, uygulama arayüzünden yalıtılmış
 * (preload ve node erişimi yok) bir `WebContentsView`'dir; yalnızca etkin sekme, arayüzün bildirdiği
 * dikdörtgende gösterilir. İndirmeler ve izin istekleri (kamera, bildirim...) reddedilir.
 * Agent etkin sekmeyi sürer ve işlem yaparken paneli açtırır.
 */
export class AgentBrowser implements BrowserController {
  private tabs: Tab[] = []
  private activeId: number | null = null
  private nextId = 1
  /** `null`: panel kapalı, görünüm gizli. */
  private bounds: BrowserBounds | null = null
  private attached: WebContentsView | null = null
  private configured = false
  private emitTimer: NodeJS.Timeout | null = null
  private revealWaiters: (() => void)[] = []

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  // --- Pencere ve arayüz ---

  private configure(): void {
    if (this.configured) return
    this.configured = true
    const ses = session.fromPartition(PARTITION)
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ses.on('will-download', (event) => event.preventDefault())
  }

  private emitSoon(): void {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      const win = this.getWindow()
      if (win && !win.isDestroyed()) win.webContents.send(IpcChannel.browserState, this.state())
    }, 40)
  }

  state(): BrowserState {
    const active = this.activeTab()
    const history = active?.view.webContents.navigationHistory
    return {
      tabs: this.tabs.map(({ id, view }) => ({
        id,
        title: view.webContents.getTitle() || view.webContents.getURL() || 'New tab',
        url: view.webContents.getURL(),
        loading: view.webContents.isLoading()
      })),
      activeId: this.activeId,
      canGoBack: history?.canGoBack() ?? false,
      canGoForward: history?.canGoForward() ?? false
    }
  }

  /** Etkin sekmeyi, panel açıksa konumuna yerleştirir; değilse gizler. */
  private layout(): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    const target = this.bounds ? (this.activeTab()?.view ?? null) : null
    if (this.attached && this.attached !== target) {
      win.contentView.removeChildView(this.attached)
      this.attached = null
    }
    if (!target || !this.bounds) return
    if (this.attached !== target) {
      win.contentView.addChildView(target)
      this.attached = target
    }
    target.setBounds({
      x: Math.round(this.bounds.x),
      y: Math.round(this.bounds.y),
      width: Math.max(0, Math.round(this.bounds.width)),
      height: Math.max(0, Math.round(this.bounds.height))
    })
  }

  setBounds(bounds: BrowserBounds | null): void {
    this.bounds = bounds
    this.layout()
    if (bounds) {
      const waiters = this.revealWaiters.splice(0)
      for (const resolve of waiters) resolve()
    }
  }

  /** Arayüze paneli açtırır ve konumunu bildirmesini bekler (görünmeyen sayfa girdi almaz). */
  private async reveal(): Promise<void> {
    if (this.bounds) return
    const win = this.getWindow()
    if (!win || win.isDestroyed()) throw new ToolError('The app window is not available.')
    win.webContents.send(IpcChannel.browserReveal)
    await new Promise<void>((resolve) => {
      const done = () => resolve()
      this.revealWaiters.push(done)
      setTimeout(done, REVEAL_TIMEOUT_MS)
    })
  }

  show(): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.focus()
    if (!this.bounds) win.webContents.send(IpcChannel.browserReveal)
  }

  // --- Sekmeler ---

  private activeTab(): Tab | undefined {
    return this.tabs.find((tab) => tab.id === this.activeId)
  }

  createTab(input?: string): Tab {
    this.configure()
    const view = new WebContentsView({
      webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    view.setBackgroundColor('#ffffff')
    const tab: Tab = { id: this.nextId++, view }
    const contents = view.webContents
    // target=_blank ve window.open yeni sekmede açılır
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) this.createTab(url)
      return { action: 'deny' }
    })
    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading'] as const) {
      contents.on(event as 'did-navigate', () => this.emitSoon())
    }
    this.tabs.push(tab)
    this.activeId = tab.id
    this.layout()
    this.emitSoon()
    void contents.loadURL(addressFromInput(input ?? START_PAGE)).catch(() => {})
    return tab
  }

  selectTabById(id: number): void {
    if (!this.tabs.some((tab) => tab.id === id)) throw new ToolError(`There is no tab ${id}.`)
    this.activeId = id
    this.layout()
    this.emitSoon()
  }

  closeTabById(id: number): void {
    const index = this.tabs.findIndex((tab) => tab.id === id)
    if (index < 0) throw new ToolError(`There is no tab ${id}.`)
    const [tab] = this.tabs.splice(index, 1)
    if (this.activeId === id) this.activeId = (this.tabs[index] ?? this.tabs[index - 1])?.id ?? null
    this.layout()
    if (this.attached === tab.view) this.attached = null
    this.getWindow()?.contentView.removeChildView(tab.view)
    tab.view.webContents.close()
    this.emitSoon()
  }

  /** Etkin sekmenin içeriği; hiç sekme yoksa bir tane açar. */
  private contents(): WebContents {
    return (this.activeTab() ?? this.createTab()).view.webContents
  }

  // --- Kullanıcı eylemleri (arayüzden) ---

  navigateActive(input: string): void {
    const url = addressFromInput(input)
    const contents = this.contents()
    void contents.loadURL(url).catch(() => {})
  }

  goBack(): void {
    this.activeTab()?.view.webContents.navigationHistory.goBack()
  }

  goForward(): void {
    this.activeTab()?.view.webContents.navigationHistory.goForward()
  }

  reload(): void {
    this.activeTab()?.view.webContents.reload()
  }

  // --- Agent (BrowserController) ---

  currentUrl(): string | null {
    const url = this.activeTab()?.view.webContents.getURL()
    return url && url !== 'about:blank' ? url : null
  }

  listTabs(): string {
    if (this.tabs.length === 0) return 'No tabs are open.'
    return this.tabs
      .map(({ id, view }) => `${id === this.activeId ? '*' : ' '} [${id}] ${view.webContents.getTitle() || '(untitled)'} — ${view.webContents.getURL() || 'about:blank'}`)
      .join('\n')
  }

  /** Sayfa yüklenmesini bekler; zaman aşımında olduğu haliyle devam eder. */
  private settle(contents: WebContents, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout
      let done = false
      const finish = (delayMs: number) => {
        if (done) return
        done = true
        clearTimeout(timer)
        contents.off('did-stop-loading', onStop)
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted || delayMs <= 0) return resolve()
        setTimeout(resolve, delayMs)
      }
      const onStop = () => finish(350)
      const onAbort = () => finish(0)
      timer = setTimeout(() => finish(0), LOAD_TIMEOUT_MS)
      signal.addEventListener('abort', onAbort, { once: true })
      // Tıklamanın başlattığı gezinme biraz sonra başlar: kısa bir süre sonra hâlâ yüklenmiyorsa bitmiştir
      setTimeout(() => {
        if (done) return
        if (!contents.isLoading()) return finish(250)
        contents.on('did-stop-loading', onStop)
      }, 150)
    })
  }

  private async load(contents: WebContents, url: string, signal: AbortSignal): Promise<void> {
    try {
      await contents.loadURL(url)
    } catch (error) {
      // Yönlendirme ya da iptal hataları sayfa yine de yüklenmiş olabilir; ağ hatasında bildir
      const message = (error as Error).message
      if (!/ERR_ABORTED/.test(message)) throw new ToolError(`Could not load ${url}: ${message}`)
    }
    await this.settle(contents, signal)
  }

  async navigate(raw: string, signal: AbortSignal): Promise<string> {
    const url = this.agentUrl(raw)
    await this.reveal()
    await this.load(this.contents(), url, signal)
    return this.snapshot()
  }

  /** Agent yalnızca http(s) adresi açar; arama metni açmaz. */
  private agentUrl(raw: string): string {
    let url: URL
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    } catch {
      throw new ToolError(`"${raw}" is not a valid address.`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('Only http and https addresses can be opened.')
    return url.href
  }

  async newTab(raw: string | undefined, signal: AbortSignal): Promise<string> {
    const url = raw ? this.agentUrl(raw) : undefined
    await this.reveal()
    const tab = this.createTab(url ?? 'about:blank')
    if (url) await this.settle(tab.view.webContents, signal)
    return this.currentUrl() ? this.snapshot() : `Opened tab ${tab.id} (blank). Use browser_open to load a page in it.`
  }

  async selectTab(id: number): Promise<string> {
    this.selectTabById(id)
    await this.reveal()
    return this.currentUrl() ? this.snapshot() : `Switched to tab ${id} (blank).`
  }

  async closeTab(id: number): Promise<string> {
    this.closeTabById(id)
    return `Closed tab ${id}.\n${this.listTabs()}`
  }

  async snapshot(): Promise<string> {
    if (!this.currentUrl()) throw new ToolError('No page is open yet. Call browser_open first.')
    await this.reveal()
    const contents = this.contents()
    const page = (await contents.executeJavaScript(SNAPSHOT_SCRIPT)) as Snapshot
    const lines = [`Tab: ${this.activeId} of ${this.tabs.length}`, `URL: ${page.url}`, `Title: ${page.title}`]
    const more = page.scrollMax - page.scrollY
    lines.push(`Scroll: ${page.scrollY}px${more > 20 ? `, about ${more}px more below` : ' (bottom)'}`)
    lines.push('', 'Page text:', page.text || '(empty)')
    if (page.truncated) lines.push('(text truncated; scroll or use elements below)')
    lines.push('', 'Interactive elements:')
    if (page.items.length === 0) lines.push('(none)')
    for (const item of page.items) {
      lines.push(`[${item.n}] ${item.role}${item.label ? ` "${item.label}"` : ''}${item.extra ? ` (${item.extra})` : ''}`)
    }
    if (page.omitted) lines.push(`(only the first ${MAX_ELEMENTS} elements are listed; scroll to reach the others. File inputs are always listed.)`)
    return lines.join('\n')
  }

  /** Öğeyi görünür alana kaydırır, tıklanabilir noktasını ve rolünü döndürür; numara eskidiyse hata verir. */
  private async locate(ref: number): Promise<ElementInfo> {
    await this.reveal()
    const info = (await this.contents().executeJavaScript(`(() => {
      const el = (window.__agentRefs || [])[${ref - 1}]
      if (!el || !el.isConnected) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      const cx = Math.round(r.left + r.width / 2)
      const cy = Math.round(r.top + r.height / 2)
      const hits = (x, y) => {
        const top = document.elementFromPoint(x, y)
        return Boolean(top && (top === el || el.contains(top) || top.contains(el)))
      }
      let x = cx
      let y = cy
      let obscured = !hits(cx, cy)
      if (obscured && r.width > 6 && r.height > 6) {
        const probes = [
          [Math.round(r.left + 4), cy],
          [Math.round(r.right - 4), cy],
          [cx, Math.round(r.top + 4)],
          [cx, Math.round(r.bottom - 4)]
        ]
        for (const [px, py] of probes) {
          if (hits(px, py)) { x = px; y = py; obscured = false; break }
        }
      }
      const tag = el.tagName.toLowerCase()
      const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
      const editable = tag === 'input' || tag === 'textarea' || el.isContentEditable
      return { x, y, role: el.getAttribute('role') || tag, label, editable, obscured }
    })()`)) as ElementInfo | null
    if (!info) throw new ToolError(`Element ${ref} is no longer on the page. Call browser_snapshot and use the new numbers.`)
    return info
  }

  async describe(ref: number): Promise<string> {
    const info = await this.locate(ref)
    return `${info.role}${info.label ? ` "${info.label}"` : ''} [${ref}]`
  }

  /**
   * Sayfada agent'a özel canlı sanal imleci hedef koordinata kaydırır; `click` verilirse
   * tıklama anında hafif basma ve dalga (ripple) efekti gösterir. `pointer-events: none`
   * olduğu için sayfa etkileşimlerini ve `elementFromPoint` sonucunu etkilemez.
   */
  private async moveCursor(contents: WebContents, x: number, y: number, options?: { click?: boolean }): Promise<void> {
    const click = options?.click === true
    try {
      await contents.executeJavaScript(`(() => {
        if (!document.getElementById('__agent-cursor-style')) {
          const style = document.createElement('style')
          style.id = '__agent-cursor-style'
          style.textContent = \`
            #__agent-cursor {
              position: fixed; left: 0; top: 0; pointer-events: none; z-index: 2147483647;
              transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
              will-change: transform, opacity;
            }
            #__agent-cursor .ac-arrow {
              display: block; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.45));
              transition: transform 110ms ease; transform-origin: 2px 2px;
            }
            #__agent-cursor.pressing .ac-arrow { transform: scale(0.84); }
            #__agent-cursor .ac-badge {
              position: absolute; left: 16px; top: 18px;
              background: #2563eb; color: #fff; font: 600 9px/1 system-ui, sans-serif;
              padding: 2px 4px; border-radius: 3px; letter-spacing: 0.04em;
              box-shadow: 0 1px 3px rgba(0,0,0,0.35);
            }
            .ac-ripple {
              position: fixed; pointer-events: none; z-index: 2147483646;
              width: 28px; height: 28px; margin-left: -14px; margin-top: -14px;
              border-radius: 50%; border: 2px solid #3b82f6;
              background: rgba(59, 130, 246, 0.22);
              animation: ac-ripple 380ms ease-out forwards;
            }
            @keyframes ac-ripple {
              0% { transform: scale(0.25); opacity: 0.95; }
              100% { transform: scale(1.45); opacity: 0; }
            }
          \`
          ;(document.head || document.documentElement).appendChild(style)
        }
        let cursor = document.getElementById('__agent-cursor')
        if (!cursor) {
          cursor = document.createElement('div')
          cursor.id = '__agent-cursor'
          cursor.innerHTML = '<svg class="ac-arrow" width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M4 3L19.5 11.2L12.4 13.4L9.2 20.5L4 3Z" fill="#3b82f6" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/></svg><span class="ac-badge">AI</span>'
          const startX = Math.round(innerWidth * 0.5)
          const startY = Math.round(innerHeight * 0.5)
          cursor.style.transform = 'translate3d(' + startX + 'px,' + startY + 'px,0)'
          cursor.style.opacity = '0'
          document.documentElement.appendChild(cursor)
          cursor.getBoundingClientRect()
        }
        clearTimeout(window.__agentCursorFade)
        cursor.style.opacity = '1'
        cursor.style.transform = 'translate3d(' + ${Math.round(x)} + 'px,' + ${Math.round(y)} + 'px,0)'
        window.__agentCursorFade = setTimeout(() => {
          const c = document.getElementById('__agent-cursor')
          if (c) c.style.opacity = '0.35'
        }, 8000)
      })()`)
      contents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) })
      await new Promise((resolve) => setTimeout(resolve, 250))
      if (click) {
        await contents.executeJavaScript(`(() => {
          const cursor = document.getElementById('__agent-cursor')
          if (cursor) {
            cursor.classList.add('pressing')
            setTimeout(() => cursor.classList.remove('pressing'), 150)
          }
          const ripple = document.createElement('div')
          ripple.className = 'ac-ripple'
          ripple.style.left = '${Math.round(x)}px'
          ripple.style.top = '${Math.round(y)}px'
          document.documentElement.appendChild(ripple)
          setTimeout(() => ripple.remove(), 400)
        })()`)
      }
    } catch {
      // Sayfa gezinme/yenileme sırasında betik çalışamazsa sessizce devam et
    }
  }

  private async triggerClick(contents: WebContents, ref: number, info: ElementInfo): Promise<void> {
    await this.moveCursor(contents, info.x, info.y, { click: true })
    if (!info.obscured) {
      this.mouseClick(contents, info)
      return
    }
    // Öğe bir üst katman/sticky header altında kalmışsa doğrudan DOM tıklaması dene
    await contents.executeJavaScript(`(() => { const el = (window.__agentRefs || [])[${ref - 1}]; if (el) el.click() })()`)
  }

  async click(ref: number, signal: AbortSignal): Promise<string> {
    const contents = this.contents()
    const info = await this.locate(ref)
    // Tıklama yerel dosya seçme penceresini açarsa agent onu süremez: pencere yakalanır ve açılmaz
    let clicked = false
    let chooser: FileChooser | null = null
    try {
      chooser = await this.withDebugger(contents, (dbg) =>
        this.interceptChooser(dbg, async () => {
          clicked = true
          await this.triggerClick(contents, ref, info)
          await this.settle(contents, signal)
        })
      )
    } catch (error) {
      // Hata ayıklayıcı bağlanamadıysa (ör. DevTools açık) yakalamadan tıklanır
      if (clicked) throw error
      await this.triggerClick(contents, ref, info)
      await this.settle(contents, signal)
    }
    const page = await this.snapshot()
    if (!chooser) return page
    return `This click opened a file chooser (nothing was chosen, no dialog is shown). To upload, call browser_upload with ref ${ref} and the file paths.\n\n${page}`
  }

  private mouseClick(contents: WebContents, info: ElementInfo): void {
    const base = { x: info.x, y: info.y, button: 'left' as const, clickCount: 1 }
    contents.sendInputEvent({ type: 'mouseMove', x: info.x, y: info.y })
    contents.sendInputEvent({ type: 'mouseDown', ...base })
    contents.sendInputEvent({ type: 'mouseUp', ...base })
  }

  /** DevTools protokolünü kullanır; hata ayıklayıcı zaten bağlıysa ona dokunmaz. */
  private async withDebugger<T>(contents: WebContents, run: (dbg: Debugger) => Promise<T>): Promise<T> {
    const dbg = contents.debugger
    const attachedHere = !dbg.isAttached()
    if (attachedHere) dbg.attach('1.3')
    try {
      return await run(dbg)
    } finally {
      if (attachedHere && dbg.isAttached()) dbg.detach()
    }
  }

  /**
   * `action` sürerken açılan dosya seçme penceresini yakalar (yerel pencere gösterilmez) ve ilkini döndürür.
   * `wait` verilirse eylemden sonra pencerenin açılmasını en fazla o kadar bekler.
   */
  private async interceptChooser(dbg: Debugger, action: () => Promise<void>, wait = 0): Promise<FileChooser | null> {
    let chooser: FileChooser | null = null
    let wake: (() => void) | null = null
    const onMessage = (_event: unknown, method: string, params: { backendNodeId?: number; mode?: string }) => {
      if (method !== 'Page.fileChooserOpened' || chooser || typeof params.backendNodeId !== 'number') return
      chooser = { backendNodeId: params.backendNodeId, multiple: params.mode === 'selectMultiple' }
      wake?.()
    }
    dbg.on('message', onMessage)
    try {
      await dbg.sendCommand('Page.enable')
      await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true })
      await action()
      if (!chooser && wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait)
          wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      }
      return chooser
    } finally {
      dbg.off('message', onMessage)
      if (dbg.isAttached()) await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    }
  }

  async type(ref: number, text: string, options: { clear: boolean; submit: boolean }, signal: AbortSignal): Promise<string> {
    const contents = this.contents()
    const info = await this.locate(ref)
    if (!info.editable) throw new ToolError(`Element ${ref} (${info.role}) cannot take text. Pick an input, textarea or editable element.`)
    const type = (await contents.executeJavaScript(`(window.__agentRefs[${ref - 1}].type || '')`)) as string
    if (type === 'password') {
      throw new ToolError('This is a password field. Do not type passwords: call browser_show and ask the user to enter it themselves.')
    }
    await this.moveCursor(contents, info.x, info.y, { click: true })
    await contents.executeJavaScript(`(() => { const el = window.__agentRefs[${ref - 1}]; el.focus(); ${options.clear ? 'if (el.select) el.select(); else document.execCommand("selectAll")' : ''} })()`)
    if (options.clear && text === '') contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
    if (text) await contents.insertText(text)
    if (options.submit) this.key(contents, 'Enter')
    await this.settle(contents, signal)
    return this.snapshot()
  }

  private key(contents: WebContents, keyCode: string): void {
    contents.sendInputEvent({ type: 'keyDown', keyCode })
    if (keyCode === 'Enter') contents.sendInputEvent({ type: 'char', keyCode: '\r' })
    contents.sendInputEvent({ type: 'keyUp', keyCode })
  }

  /**
   * Dosya girişine doğrudan dosya verir. Öğe bir düğmeyse (ör. "Yükle") tıklar, açılan dosya seçme penceresini
   * yakalar ve dosyaları ona verir; pencere açılmazsa tıklamadan sonra sayfadaki tek dosya girişini kullanır.
   * Düğme dosya seçici yerine bir menü/modal açtıysa hata fırlatmak yerine güncel snapshot'ı döndürür.
   */
  async upload(ref: number, files: readonly string[], signal: AbortSignal): Promise<string> {
    await this.reveal()
    const contents = this.contents()
    const kind = (await contents.executeJavaScript(
      `(() => { const el = (window.__agentRefs || [])[${ref - 1}]; if (!el || !el.isConnected) return null; return el.tagName === 'INPUT' && el.type === 'file' ? 'file' : 'other' })()`
    )) as 'file' | 'other' | null
    if (!kind) throw new ToolError(`Element ${ref} is no longer on the page. Call browser_snapshot and use the new numbers.`)
    const paths = [...files]
    let via = ''
    let openedMenu = false
    await this.withDebugger(contents, async (dbg) => {
      if (kind === 'file') {
        await this.setInputFiles(dbg, `window.__agentRefs[${ref - 1}]`, paths, ref)
        return
      }
      const info = await this.locate(ref)
      const chooser = await this.interceptChooser(dbg, async () => this.triggerClick(contents, ref, info), CHOOSER_TIMEOUT_MS)
      if (chooser) {
        if (!chooser.multiple && paths.length > 1) {
          throw new ToolError('This upload accepts one file at a time. Call browser_upload once per file.')
        }
        await dbg.sendCommand('DOM.setFileInputFiles', { files: paths, backendNodeId: chooser.backendNodeId })
        via = ' through the file chooser the click opened'
        return
      }
      // Pencere açılmadı: tıklama sayfaya bir yükleme penceresi ve dosya girişi eklemiş olabilir
      await new Promise((resolve) => setTimeout(resolve, 300))
      const count = (await contents.executeJavaScript(`document.querySelectorAll('input[type=file]:not([disabled])').length`)) as number
      if (count === 1) {
        await this.setInputFiles(dbg, `document.querySelector('input[type=file]:not([disabled])')`, paths, ref)
        via = ' to the file input on the page'
        return
      }
      // Dosya seçici açılmadı; muhtemelen bir dropdown menü veya modal açıldı — güncel snapshot'ı göster
      openedMenu = true
    })
    await this.settle(contents, signal)
    const page = await this.snapshot()
    if (openedMenu) {
      return `Clicking element ${ref} did not open a file chooser directly (it may have opened a menu or dialog). Pick the file-upload option or input[file] from the updated snapshot below and call browser_upload again.\n\n${page}`
    }
    return `Attached ${paths.length} file(s)${via}. If the page shows its own upload/confirm button, click it next; then check the file list.\n\n${page}`
  }

  private async setInputFiles(dbg: Debugger, expression: string, files: string[], ref: number): Promise<void> {
    const { result } = (await dbg.sendCommand('Runtime.evaluate', { expression })) as { result: { objectId?: string } }
    if (!result.objectId) throw new ToolError(`Element ${ref} is no longer on the page. Call browser_snapshot and use the new numbers.`)
    await dbg.sendCommand('DOM.setFileInputFiles', { files, objectId: result.objectId })
  }

  async press(key: string, signal: AbortSignal): Promise<string> {
    const keyCode = KEYS[key.toLowerCase()]
    if (!keyCode) throw new ToolError(`Unsupported key "${key}". Use one of: ${[...new Set(Object.values(KEYS))].join(', ')}.`)
    await this.reveal()
    const contents = this.contents()
    this.key(contents, keyCode)
    await this.settle(contents, signal)
    return this.snapshot()
  }

  async scroll(direction: 'up' | 'down', signal: AbortSignal, ref?: number): Promise<string> {
    await this.reveal()
    const contents = this.contents()
    const sign = direction === 'up' ? -1 : 1
    await contents.executeJavaScript(`(() => {
      const sign = ${sign}
      const isScrollable = (el) => {
        if (!el || el === document.body || el === document.documentElement) return false
        const s = getComputedStyle(el)
        if (!/(auto|scroll|overlay)/.test(s.overflowY)) return false
        return el.scrollHeight > el.clientHeight + 8
      }
      let target = null
      ${ref !== undefined ? `
      const start = (window.__agentRefs || [])[${ref - 1}]
      for (let p = start; p; p = p.parentElement) {
        if (isScrollable(p)) { target = p; break }
      }` : ''}
      if (!target && document.documentElement.scrollHeight <= innerHeight + 10) {
        // Pencere kaydırılamıyorsa en büyük görünür kaydırılabilir konteyneri bul
        let bestArea = 0
        for (const el of document.querySelectorAll('*')) {
          if (!isScrollable(el)) continue
          const r = el.getBoundingClientRect()
          const area = r.width * r.height
          if (area > bestArea && r.width > 120 && r.height > 120) { bestArea = area; target = el }
        }
      }
      if (target) {
        target.scrollBy({ top: sign * Math.round(target.clientHeight * 0.85), behavior: 'instant' })
      } else {
        window.scrollBy({ top: sign * Math.round(innerHeight * 0.85), behavior: 'instant' })
      }
    })()`)
    await this.settle(contents, signal)
    return this.snapshot()
  }

  async select(ref: number, value: string, signal: AbortSignal): Promise<string> {
    await this.reveal()
    const contents = this.contents()
    const info = await this.locate(ref)
    await this.moveCursor(contents, info.x, info.y, { click: true })
    const res = (await contents.executeJavaScript(`(() => {
      const el = (window.__agentRefs || [])[${ref - 1}]
      if (!el || !el.isConnected) return { error: 'gone' }
      if (el.tagName !== 'SELECT') return { error: 'not-select', tag: el.tagName.toLowerCase() }
      const wanted = ${JSON.stringify(value)}.trim().toLowerCase()
      const opts = [...el.options]
      const match =
        opts.find((o) => o.value.toLowerCase() === wanted || o.text.trim().toLowerCase() === wanted) ||
        opts.find((o) => o.text.trim().toLowerCase().includes(wanted) || o.value.toLowerCase().includes(wanted))
      if (!match) return { error: 'no-option', options: opts.slice(0, 15).map((o) => o.text.trim()) }
      el.value = match.value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, chosen: match.text.trim() }
    })()`)) as { ok?: boolean; chosen?: string; error?: string; tag?: string; options?: string[] }
    if (res.error === 'gone') throw new ToolError(`Element ${ref} is no longer on the page. Call browser_snapshot and use the new numbers.`)
    if (res.error === 'not-select') throw new ToolError(`Element ${ref} is a <${res.tag}>, not a <select> dropdown. Use browser_click for custom dropdowns.`)
    if (res.error === 'no-option') throw new ToolError(`No option matching "${value}". Available: ${(res.options ?? []).join(' | ')}`)
    await this.settle(contents, signal)
    const page = await this.snapshot()
    return `Selected "${res.chosen}".\n\n${page}`
  }

  async wait(options: { text?: string; gone?: string; timeoutMs?: number }, signal: AbortSignal): Promise<string> {
    if (!this.currentUrl()) throw new ToolError('No page is open yet. Call browser_open first.')
    await this.reveal()
    const contents = this.contents()
    const timeout = Math.min(15_000, Math.max(200, options.timeoutMs ?? (options.text || options.gone ? 5000 : 1500)))
    const deadline = Date.now() + timeout
    const wantText = options.text?.trim().toLowerCase() || ''
    const goneText = options.gone?.trim().toLowerCase() || ''
    let matched = !wantText && !goneText
    while (Date.now() < deadline && !signal.aborted) {
      if (wantText || goneText) {
        const body = ((await contents.executeJavaScript(`(document.body ? document.body.innerText : '').toLowerCase()`)) as string) || ''
        const okWant = !wantText || body.includes(wantText)
        const okGone = !goneText || !body.includes(goneText)
        if (okWant && okGone) {
          matched = true
          break
        }
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 200)
        signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
      })
    }
    const page = await this.snapshot()
    if (!matched) {
      const cond = [wantText ? `text "${options.text}"` : '', goneText ? `"${options.gone}" to disappear` : ''].filter(Boolean).join(' and ')
      return `Timed out after ${timeout}ms waiting for ${cond}.\n\n${page}`
    }
    return page
  }

  async find(query: string, signal: AbortSignal): Promise<string> {
    if (!this.currentUrl()) throw new ToolError('No page is open yet. Call browser_open first.')
    await this.reveal()
    const contents = this.contents()
    const found = (await contents.executeJavaScript(`(() => {
      const q = ${JSON.stringify(query)}.trim().toLowerCase()
      if (!q) return { scrolled: false, count: 0 }
      const visible = (el) => {
        const r = el.getBoundingClientRect()
        if (r.width < 2 || r.height < 2) return false
        const s = getComputedStyle(el)
        return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0
      }
      const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim()
      const matches = []
      const candidates = document.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=link], [role=menuitem], [role=option], [role=tab], label, li, tr, h1, h2, h3, h4, div, span')
      for (const el of candidates) {
        if (!visible(el)) continue
        const label = clean(el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || '')
        if (!label || label.length > 200) continue
        if (!label.toLowerCase().includes(q)) continue
        // Daha spesifik çocuk eşleşiyorsa dış kapsayıcıyı atla
        if (matches.some((m) => el.contains(m))) continue
        matches.push(el)
        if (matches.length >= 20) break
      }
      if (matches.length > 0) {
        matches[0].scrollIntoView({ block: 'center', inline: 'center' })
      }
      return { scrolled: matches.length > 0, count: matches.length }
    })()`)) as { scrolled: boolean; count: number }
    if (found.scrolled) await this.settle(contents, signal)
    const page = await this.snapshot()
    const qLower = query.trim().toLowerCase()
    const matchingLines = page
      .split('\n')
      .filter((line) => /^\[\d+\] /.test(line) && line.toLowerCase().includes(qLower))
    const header =
      found.count === 0 && matchingLines.length === 0
        ? `No elements matching "${query}" were found on the page.`
        : `Matches for "${query}" (${matchingLines.length} interactive element(s) in view):\n${matchingLines.slice(0, 15).join('\n') || '(matched non-interactive text; scrolled into view)'}`
    return `${header}\n\n${page}`
  }

  async screenshot(options: { annotate?: boolean }, _signal: AbortSignal): Promise<{ content: string; images: ImageBlock[] }> {
    if (!this.currentUrl()) throw new ToolError('No page is open yet. Call browser_open first.')
    await this.reveal()
    const contents = this.contents()
    const text = await this.snapshot()
    const annotate = options.annotate !== false
    try {
      await contents.executeJavaScript(`(() => { const c = document.getElementById('__agent-cursor'); if (c) c.style.visibility = 'hidden' })()`).catch(() => {})
      if (annotate) {
        await contents.executeJavaScript(`(() => {
          document.getElementById('__agent-som-overlay')?.remove()
          const host = document.createElement('div')
          host.id = '__agent-som-overlay'
          host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;'
          const refs = window.__agentRefs || []
          for (let i = 0; i < refs.length; i++) {
            const el = refs[i]
            if (!el || !el.isConnected) continue
            const r = el.getBoundingClientRect()
            if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue
            const badge = document.createElement('div')
            badge.textContent = String(i + 1)
            badge.style.cssText = 'position:fixed;left:' + Math.max(0, Math.round(r.left)) + 'px;top:' + Math.max(0, Math.round(r.top)) + 'px;background:#d93025;color:#fff;font:bold 11px/1 monospace;padding:2px 3px;border-radius:2px;box-shadow:0 0 0 1px #fff;'
            host.appendChild(badge)
          }
          document.documentElement.appendChild(host)
        })()`)
        await new Promise((resolve) => setTimeout(resolve, 60))
      }
      let img = await contents.capturePage()
      const size = img.getSize()
      if (size.width > MAX_SCREENSHOT_WIDTH) {
        img = img.resize({ width: MAX_SCREENSHOT_WIDTH })
      }
      const data = img.toJPEG(75).toString('base64')
      const images: ImageBlock[] = [{ type: 'image', mediaType: 'image/jpeg', data }]
      return { content: text, images }
    } finally {
      await contents.executeJavaScript(`(() => { const c = document.getElementById('__agent-cursor'); if (c) c.style.visibility = '' })()`).catch(() => {})
      if (annotate) {
        await contents.executeJavaScript(`document.getElementById('__agent-som-overlay')?.remove()`).catch(() => {})
      }
    }
  }

  async back(signal: AbortSignal): Promise<string> {
    const contents = this.contents()
    if (!contents.navigationHistory.canGoBack()) throw new ToolError('There is no earlier page in the history.')
    contents.navigationHistory.goBack()
    await this.settle(contents, signal)
    return this.snapshot()
  }

  /** Uygulama kapanırken sekmeleri kapatır. */
  dispose(): void {
    for (const tab of this.tabs) {
      try {
        tab.view.webContents.close()
      } catch {
        // Pencere zaten kapanmış olabilir
      }
    }
    this.tabs = []
    this.attached = null
  }
}

/** Arayüzün tarayıcı panelini yöneten IPC kanalları. */
export function setupBrowserIpc(browser: AgentBrowser): void {
  ipcMain.handle(IpcChannel.browserGetState, () => browser.state())
  ipcMain.handle(IpcChannel.browserNewTab, (_event, input: unknown) => {
    browser.createTab(typeof input === 'string' && input.trim() ? input : undefined)
  })
  ipcMain.handle(IpcChannel.browserCloseTab, (_event, id: unknown) => {
    if (typeof id === 'number') browser.closeTabById(id)
  })
  ipcMain.handle(IpcChannel.browserSelectTab, (_event, id: unknown) => {
    if (typeof id === 'number') browser.selectTabById(id)
  })
  ipcMain.handle(IpcChannel.browserNavigate, (_event, input: unknown) => {
    if (typeof input === 'string') browser.navigateActive(input)
  })
  ipcMain.handle(IpcChannel.browserBack, () => browser.goBack())
  ipcMain.handle(IpcChannel.browserForward, () => browser.goForward())
  ipcMain.handle(IpcChannel.browserReload, () => browser.reload())
  ipcMain.on(IpcChannel.browserSetBounds, (_event, bounds: unknown) => {
    const b = bounds as Partial<BrowserBounds> | null
    const ok = b && [b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && Number.isFinite(n))
    browser.setBounds(ok ? (b as BrowserBounds) : null)
  })
}
