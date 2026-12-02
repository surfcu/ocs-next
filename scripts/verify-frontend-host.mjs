#!/usr/bin/env node
/**
 * Live Nextcloud 31 + compiled frontend host integration suite.
 * Executes production `js/frame-boot.js` and `js/editor-host.js` bundles inside a
 * Node `vm` DOM shim backed by real HTTP requests, Nextcloud cookies/CSRF tokens,
 * WebDAV ETag/PROPFIND/PUT/DELETE, TTL LockController APIs, and `ocs_web_worker.js`.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASE_URL = (process.env.OCS_NC_URL || 'http://127.0.0.1:8088').replace(/\/$/, '')
const NC_USER = process.env.OCS_NC_USER || 'admin'
const NC_PASS = process.env.OCS_NC_PASS || 'adminpass123!'
const EDITOR2_USER = process.env.OCS_EDITOR2_USER || 'editor2'
const EDITOR2_PASS = process.env.OCS_EDITOR2_PASS || 'editorpass123!'

function pass(msg) {
  console.log(`PASS: ${msg}`)
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function unescapeHtml(str) {
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

class NcHttpClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl
    this.cookies = new Map()
    this.requestToken = null
  }

  _updateCookies(res) {
    const setCookies =
      typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const raw of setCookies) {
      const pair = raw.split(';', 1)[0]
      const eq = pair.indexOf('=')
      if (eq > 0) {
        const name = pair.slice(0, eq).trim()
        const val = pair.slice(eq + 1).trim()
        if (!val || val === 'deleted' || raw.toLowerCase().includes('max-age=0')) {
          this.cookies.delete(name)
        } else {
          this.cookies.set(name, val)
        }
      }
    }
  }

  _cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
  }

  async fetch(input, init = {}) {
    let urlStr
    let reqMethod = init.method
    let mergedHeaders = new Headers(init.headers || {})
    let body = init.body

    if (input instanceof Request) {
      urlStr = input.url
      if (!reqMethod) reqMethod = input.method
      if (!init.headers) {
        mergedHeaders = new Headers(input.headers)
      }
      if (body === undefined && input.body !== null) {
        body = await input.arrayBuffer()
      }
    } else {
      urlStr = String(input)
    }

    const fullUrl = new URL(urlStr, this.baseUrl).toString()
    const cookieHdr = this._cookieHeader()
    if (cookieHdr) {
      mergedHeaders.set('Cookie', cookieHdr)
    }

    const res = await globalThis.fetch(fullUrl, {
      ...init,
      method: reqMethod || 'GET',
      headers: mergedHeaders,
      body,
      redirect: init.redirect || 'manual',
    })
    this._updateCookies(res)

    if (
      (init.redirect === undefined || init.redirect === 'follow') &&
      res.status >= 300 &&
      res.status < 400
    ) {
      const loc = res.headers.get('location')
      if (loc) {
        return this.fetch(loc, { ...init, method: 'GET', body: undefined })
      }
    }
    return res
  }

  async login(user, password) {
    const loginRes = await this.fetch('/login')
    const loginHtml = await loginRes.text()
    const tokenMatch =
      loginHtml.match(/data-requesttoken="([^"]+)"/) ||
      loginHtml.match(/name="requesttoken"\s+value="([^"]+)"/)
    assert(tokenMatch, `Could not find login requesttoken for ${user}`)
    const token = unescapeHtml(tokenMatch[1])

    const form = new URLSearchParams({
      user,
      password,
      requesttoken: token,
      timezone: 'UTC',
      timezone_offset: '0',
    })
    const postRes = await this.fetch('/login', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Origin: this.baseUrl,
        Referer: `${this.baseUrl}/login`,
        requesttoken: token,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    })
    assert(
      postRes.status === 302 || postRes.status === 303 || postRes.status === 200,
      `Login failed for ${user}: HTTP ${postRes.status}`
    )
    await postRes.arrayBuffer()

    const homeRes = await this.fetch('/index.php/apps/files/')
    const homeHtml = await homeRes.text()
    const postTokenMatch = homeHtml.match(/data-requesttoken="([^"]+)"/)
    if (postTokenMatch) {
      this.requestToken = unescapeHtml(postTokenMatch[1])
    }
  }

  davFetch(urlOrPath, init = {}) {
    const headers = new Headers(init.headers || {})
    if (this.requestToken && !headers.has('requesttoken')) {
      headers.set('requesttoken', this.requestToken)
    }
    return this.fetch(urlOrPath, { ...init, headers })
  }

  async getEditorSsr(fileId) {
    const path = `/index.php/apps/opencadstudio/edit/${fileId}`
    const res = await this.fetch(path)
    assert.equal(res.status, 200, `GET ${path} returned HTTP ${res.status}`)
    const html = await res.text()
    const rtMatch = html.match(/data-requesttoken="([^"]+)"/)
    assert(rtMatch, `Missing data-requesttoken in ${path}`)

    const attrs = {}
    const rootMatch = html.match(/<div id="ocs-host-root"([\s\S]*?)>/)
    assert(rootMatch, `Missing #ocs-host-root in ${path}`)
    for (const m of rootMatch[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
      const camel = m[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      attrs[camel] = unescapeHtml(m[2])
    }
    const token = unescapeHtml(rtMatch[1])
    this.requestToken = token
    const deferredSrc = /<iframe id="ocs-editor-frame"[\s\S]*?data-deferred-src="1"/.test(html)
    return { requestToken: token, dataset: attrs, path, deferredSrc }
  }

  async propfindFileId(davRelativePath) {
    const davPath = `/remote.php/dav/files/${encodeURIComponent(NC_USER)}/${davRelativePath
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/')}`
    const res = await this.davFetch(davPath, {
      method: 'PROPFIND',
      headers: {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getetag/><oc:fileid/></d:prop></d:propfind>',
    })
    assert(res.status === 200 || res.status === 207, `PROPFIND ${davPath} -> HTTP ${res.status}`)
    const xml = await res.text()
    const idMatch = xml.match(/<(?:[a-zA-Z0-9_-]+:)?fileid[^>]*>([0-9]+)</)
    const etagMatch = xml.match(/<(?:[a-zA-Z0-9_-]+:)?getetag[^>]*>([^<]+)</)
    assert(idMatch, `Missing fileid in PROPFIND ${davPath}`)
    return {
      fileId: Number(idMatch[1]),
      etag: etagMatch ? unescapeHtml(etagMatch[1].trim()) : null,
      davPath,
    }
  }
}

function makeClassList(initial = []) {
  const set = new Set(initial)
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    contains: (name) => set.has(name),
    toArray: () => Array.from(set),
  }
}

function makeElement(id, initial = {}) {
  const listeners = new Map()
  return {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    textContent: '',
    title: '',
    dataset: {},
    classList: makeClassList(),
    focusCalled: 0,
    focus() {
      this.focusCalled += 1
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    async click() {
      for (const fn of Array.from(listeners.get('click') || [])) {
        await fn({ type: 'click', target: this, preventDefault() {} })
      }
    },
    ...initial,
  }
}

async function waitFor(predicate, label, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, 20))
  }
  const resolvedLabel = typeof label === 'function' ? label() : label
  throw new Error(`Timed out waiting for: ${resolvedLabel}`)
}

async function runTestAFrameBootWorkerUrl() {
  const frameBootCode = await readFile(resolve(ROOT_DIR, 'js/frame-boot.js'), 'utf8')
  const manifest = JSON.parse(
    await readFile(resolve(ROOT_DIR, 'public/wasm/asset-manifest.json'), 'utf8')
  )
  const spawnedWorkerUrls = []
  const fetchUrls = []

  const bodyEl = makeElement('ocs-frame-body', {
    dataset: {
      bundleMissing: '0',
      wasmBase: '/custom_apps/opencadstudio/public/wasm/',
      wasmJs: `/custom_apps/opencadstudio/public/wasm/${manifest.js}`,
      wasmBg: `/custom_apps/opencadstudio/public/wasm/${manifest.wasm}`,
      workerVer: manifest.workerVersion,
      metaUrlTemplate: '/index.php/apps/opencadstudio/meta/__OCS_META__',
      fontUrlTemplate: '/index.php/apps/opencadstudio/font/__OCS_FONT__?v=abc123def456',
    },
  })
  const loadingEl = makeElement('loading')
  const loadingSubEl = makeElement('loading-sub')

  class FakeWorker {
    constructor(url) {
      spawnedWorkerUrls.push(String(url))
    }
  }

  const fakeWin = {
    location: {
      origin: BASE_URL,
      href: `${BASE_URL}/index.php/apps/opencadstudio/frame?embed=1`,
      search: '?embed=1',
    },
    parent: null,
    Worker: FakeWorker,
    fetch: async (input) => {
      fetchUrls.push(String(input))
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
    addEventListener() {},
    dispatchEvent() {},
  }
  fakeWin.parent = fakeWin

  const fakeDoc = {
    body: bodyEl,
    documentElement: { lang: 'en', dir: 'ltr', dataset: { locale: 'en_US' } },
    title: 'Open CAD Studio',
    getElementById: (id) =>
      id === 'ocs-frame-body'
        ? bodyEl
        : id === 'loading'
          ? loadingEl
          : id === 'loading-sub'
            ? loadingSubEl
            : null,
    querySelector: () => null,
    createElement: (tag) =>
      tag === 'canvas'
        ? {
            getContext: (kind) =>
              kind === 'webgl2'
                ? { getExtension: () => ({ loseContext() {} }) }
                : null,
          }
        : makeElement(tag),
  }

  const ctx = vm.createContext({
    window: fakeWin,
    document: fakeDoc,
    navigator: { languages: ['en-US'], language: 'en-US' },
    localStorage: { getItem: () => null },
    MutationObserver: class {
      observe() {}
    },
    WebAssembly,
    URL,
    URLSearchParams,
    Response,
    Headers,
    ReadableStream,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type
        this.detail = init.detail
      }
    },
    performance,
    console,
    setTimeout,
    clearTimeout,
  })
  const script = new vm.Script(frameBootCode, {
    filename: 'js/frame-boot.js',
    importModuleDynamically: async () => ({
      default: async () => ({}),
    }),
  })
  script.runInContext(ctx)
  await waitFor(() => fakeWin.Worker !== FakeWorker, 'frame-boot Worker shim install')

  new fakeWin.Worker('./ocs-parse-worker.js')
  new fakeWin.Worker(
    new URL('./ocs-parse-worker.js', `${BASE_URL}/custom_apps/opencadstudio/public/wasm/${manifest.js}`)
  )
  new fakeWin.Worker('/index.php/apps/opencadstudio/ocs-parse-worker.js')
  const expectedWorkerUrl = `${BASE_URL}/custom_apps/opencadstudio/public/wasm/ocs-parse-worker.js?b=${manifest.workerVersion}`
  assert.deepEqual(spawnedWorkerUrls, [expectedWorkerUrl, expectedWorkerUrl, expectedWorkerUrl])
  assert(
    fetchUrls.includes('/index.php/apps/opencadstudio/meta/locale-labels.json'),
    `Expected meta URL rewrite in fetchUrls, got: ${fetchUrls.join(', ')}`
  )
  await fakeWin.fetch('fonts/latin.ttf')
  await fakeWin.fetch('fonts/japanese.ttf')
  assert(
    fetchUrls.includes('/index.php/apps/opencadstudio/font/latin.ttf?v=abc123def456'),
    `Expected versioned latin font URL rewrite in fetchUrls, got: ${fetchUrls.join(', ')}`
  )
  assert(
    fetchUrls.includes('/index.php/apps/opencadstudio/font/japanese.ttf?v=abc123def456'),
    `Expected versioned japanese font URL rewrite in fetchUrls, got: ${fetchUrls.join(', ')}`
  )

  const runBootErrorCase = (datasetOverrides, hasWebgl2) => {
    const errors = []
    const errBody = makeElement('ocs-frame-body', { dataset: datasetOverrides })
    const errLoading = makeElement('loading')
    const errSub = makeElement('loading-sub')
    const parentWin = { postMessage: (msg) => errors.push(msg) }
    const win = {
      location: { origin: BASE_URL, href: `${BASE_URL}/frame?embed=1`, search: '?embed=1' },
      parent: parentWin,
      Worker: FakeWorker,
      fetch: async () => new Response('{}', { status: 200 }),
      addEventListener() {},
      dispatchEvent() {},
    }
    const doc = {
      body: errBody,
      documentElement: { lang: 'en', dir: 'ltr', dataset: {} },
      getElementById: (id) =>
        id === 'ocs-frame-body' ? errBody : id === 'loading' ? errLoading : id === 'loading-sub' ? errSub : null,
      createElement: () => ({
        getContext: () => (hasWebgl2 ? { getExtension: () => ({ loseContext() {} }) } : null),
      }),
    }
    const errCtx = vm.createContext({
      window: win,
      document: doc,
      navigator: { languages: ['en-US'] },
      localStorage: { getItem: () => null },
      WebAssembly,
      URL,
      URLSearchParams,
      performance,
      console,
      setTimeout,
      clearTimeout,
    })
    new vm.Script(frameBootCode, { filename: 'js/frame-boot.js' }).runInContext(errCtx)
    return errors
  }

  const missingErrs = runBootErrorCase({ bundleMissing: '1', wasmBase: '', wasmJs: '', wasmBg: '' }, true)
  assert.equal(missingErrs[0]?.type, 'ocs:error')
  assert.equal(missingErrs[0]?.code, 'bundle_missing')

  const webglErrs = runBootErrorCase(
    {
      bundleMissing: '0',
      wasmBase: '/custom_apps/opencadstudio/public/wasm/',
      wasmJs: `/custom_apps/opencadstudio/public/wasm/${manifest.js}`,
      wasmBg: `/custom_apps/opencadstudio/public/wasm/${manifest.wasm}`,
    },
    false
  )
  assert.equal(webglErrs[0]?.type, 'ocs:error')
  assert.equal(webglErrs[0]?.code, 'webgl2_unsupported')

  pass(`Test A: js/frame-boot.js rewrites worker (?b=${manifest.workerVersion}), meta JSON, versioned fonts, and bundle_missing/webgl2_unsupported errors`)
}

async function runTestB0FilesActionRegistration(adminToken) {
  const filesActionCode = await readFile(resolve(ROOT_DIR, 'js/files-action.js'), 'utf8')

  const makeStrictNewMenu = () => ({
    _entries: [],
    getEntries(context) {
      return context
        ? this._entries.filter((entry) => typeof entry.enabled !== 'function' || entry.enabled(context))
        : this._entries
    },
    getEntryIndex(id) {
      return this._entries.findIndex((entry) => entry.id === id)
    },
    validateEntry(entry) {
      if (!(entry?.id && entry?.displayName && (entry?.iconSvgInline || entry?.iconClass) && entry?.handler)) {
        throw new Error('Invalid entry')
      }
      if (typeof entry.id !== 'string' || typeof entry.displayName !== 'string') {
        throw new Error('Invalid id or displayName property')
      }
      if (
        (entry.iconClass && typeof entry.iconClass !== 'string') ||
        (entry.iconSvgInline && typeof entry.iconSvgInline !== 'string')
      ) {
        throw new Error('Invalid icon provided')
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== 'function') {
        throw new Error('Invalid enabled property')
      }
      if (typeof entry.handler !== 'function') {
        throw new Error('Invalid handler property')
      }
      if ('order' in entry && typeof entry.order !== 'number') {
        throw new Error('Invalid order property')
      }
      if (this.getEntryIndex(entry.id) !== -1) {
        throw new Error('Duplicate entry')
      }
    },
    registerEntry(entry) {
      this.validateEntry(entry)
      entry.category = entry.category ?? 1
      this._entries.push(entry)
    },
    unregisterEntry(entry) {
      const idx = typeof entry === 'string' ? this.getEntryIndex(entry) : this.getEntryIndex(entry?.id)
      if (idx !== -1) this._entries.splice(idx, 1)
    },
  })

  const createFilesActionContext = (initialWin = {}) => {
    const headAttrs = new Map([['data-requesttoken', adminToken]])
    const headEl = {
      dataset: { requesttoken: adminToken },
      getAttribute: (k) => headAttrs.get(String(k)) ?? null,
      setAttribute: (k, v) => headAttrs.set(String(k), String(v)),
    }
    const fakeDoc = {
      head: headEl,
      body: { appendChild() {}, querySelector: () => null },
      activeElement: null,
      documentElement: { lang: 'en', dir: 'ltr', dataset: { locale: 'en_US' } },
      createElement: () => ({}),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: (tag) => (String(tag).toLowerCase() === 'head' ? [headEl] : []),
      addEventListener() {},
      removeEventListener() {},
    }
    const makeStorage = () => {
      const map = new Map()
      return {
        getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
        setItem: (k, v) => map.set(String(k), String(v)),
        removeItem: (k) => map.delete(String(k)),
        clear: () => map.clear(),
      }
    }
    const localStorageStub = makeStorage()
    const sessionStorageStub = makeStorage()
    const fakeWin = {
      location: {
        origin: BASE_URL,
        href: `${BASE_URL}/index.php/apps/files/`,
        pathname: '/index.php/apps/files/',
        protocol: new URL(BASE_URL).protocol,
        host: new URL(BASE_URL).host,
      },
      _oc_webroot: '',
      OC: {
        requestToken: adminToken,
        config: { modRewriteWorking: false },
      },
      localStorage: localStorageStub,
      sessionStorage: sessionStorageStub,
      btoa: globalThis.btoa,
      atob: globalThis.atob,
      fetch: async () => new Response('{}', { status: 200 }),
      CustomEvent: globalThis.CustomEvent,
      ...initialWin,
    }
    const ctx = vm.createContext({
      window: fakeWin,
      self: fakeWin,
      document: fakeDoc,
      location: fakeWin.location,
      navigator: { languages: ['en-US'], language: 'en-US' },
      OC: fakeWin.OC,
      localStorage: localStorageStub,
      sessionStorage: sessionStorageStub,
      btoa: globalThis.btoa,
      atob: globalThis.atob,
      fetch: fakeWin.fetch,
      CustomEvent: globalThis.CustomEvent,
      console,
      URL,
      URLSearchParams,
      Response,
      Headers,
      Set,
      Map,
      Proxy,
      Intl,
    })
    return { fakeWin, ctx }
  }

  // Scenario 1: Legacy v3 + v4.0 early load (no pre-existing Nextcloud Files globals)
  {
    const { fakeWin, ctx } = createFilesActionContext()
    vm.runInContext(filesActionCode, ctx, { filename: 'js/files-action.js' })

    // v3 checks
    assert(Array.isArray(fakeWin._nc_fileactions), 'Expected window._nc_fileactions array for NC 31-32')
    const v3Action = fakeWin._nc_fileactions.find((a) => a.id === 'opencadstudio-open')
    assert(v3Action, 'Expected opencadstudio-open in window._nc_fileactions')
    assert.equal(v3Action.default, 'default')
    assert.equal(v3Action.order, -50)
    assert.equal(v3Action.displayName(), 'Open in Open CAD Studio')
    assert(v3Action.iconSvgInline().includes('<svg'), 'Expected SVG icon from iconSvgInline()')
    assert.equal(
      v3Action.enabled([{ type: 'file', basename: 'plan.dwg', mime: 'image/vnd.dwg', fileid: 42 }]),
      true
    )
    assert.equal(
      v3Action.enabled([{ type: 'file', basename: 'plan.dxf', mime: 'application/octet-stream', fileid: 43 }]),
      true
    )
    assert.equal(
      v3Action.enabled([{ type: 'file', basename: 'readme.pdf', mime: 'application/pdf', fileid: 44 }]),
      false
    )
    assert.equal(v3Action.enabled([{ type: 'folder', basename: 'plan.dxf', fileid: 45 }]), false)
    assert.equal(
      v3Action.enabled([
        { type: 'file', basename: 'a.dwg', fileid: 46 },
        { type: 'file', basename: 'b.dxf', fileid: 47 },
      ]),
      false
    )
    const v3ExecRes = await v3Action.exec({ type: 'file', basename: 'plan.dwg', fileid: 42 })
    assert.equal(v3ExecRes, null)
    assert(
      fakeWin.location.href.includes('/apps/opencadstudio/edit/42'),
      `Expected v3 exec redirect to edit/42, got: ${fakeWin.location.href}`
    )

    assert(fakeWin._nc_newfilemenu, 'Expected legacy window._nc_newfilemenu')
    assert(
      fakeWin._nc_newfilemenu.getEntries({ permissions: 4 }).some((e) => e.id === 'opencadstudio-new-dxf'),
      'Expected opencadstudio-new-dxf in _nc_newfilemenu for CREATE permission'
    )
    assert.equal(
      fakeWin._nc_newfilemenu.getEntries({ permissions: 1 }).some((e) => e.id === 'opencadstudio-new-dxf'),
      false,
      'Expected opencadstudio-new-dxf excluded from _nc_newfilemenu without CREATE permission'
    )

    // v4 early-load checks
    const v4 = fakeWin._nc_files_scope?.v4_0
    assert(v4, 'Expected window._nc_files_scope.v4_0')
    assert(v4.fileActions instanceof Map, 'Expected v4_0.fileActions to be a Map')
    const v4Action = v4.fileActions.get('opencadstudio-open')
    assert(v4Action, 'Expected opencadstudio-open in v4_0.fileActions')
    assert.equal(v4Action.default, 'default')
    assert.equal(v4Action.order, -50)
    assert.equal(
      v4Action.enabled({ nodes: [{ type: 'file', basename: 'plan.dxf', mime: 'image/vnd.dxf', fileid: 77 }] }),
      true
    )
    assert.equal(
      v4Action.enabled({ nodes: [{ type: 'file', basename: 'readme.pdf', mime: 'application/pdf', fileid: 78 }] }),
      false
    )
    assert.equal(
      v4Action.enabled({ nodes: [{ type: 'folder', basename: 'dir.dxf', fileid: 79 }] }),
      false
    )
    assert.equal(
      v4Action.enabled({
        nodes: [
          { type: 'file', basename: 'a.dxf', fileid: 80 },
          { type: 'file', basename: 'b.dxf', fileid: 81 },
        ],
      }),
      false
    )
    const v4ExecRes = await v4Action.exec({
      nodes: [{ type: 'file', basename: 'plan.dxf', fileid: 77 }],
    })
    assert.equal(v4ExecRes, null)
    assert(
      fakeWin.location.href.includes('/apps/opencadstudio/edit/77'),
      `Expected v4 exec redirect to edit/77, got: ${fakeWin.location.href}`
    )
    assert.equal(v4.registry, undefined, 'Early load must leave v4_0.registry undefined')
    assert(
      v4.newFileMenu.getEntries({ permissions: 4 }).some((e) => e.id === 'opencadstudio-new-dxf'),
      'Expected opencadstudio-new-dxf in v4_0.newFileMenu for CREATE permission'
    )
    assert.equal(
      v4.newFileMenu.getEntries({ permissions: 1 }).some((e) => e.id === 'opencadstudio-new-dxf'),
      false,
      'Expected opencadstudio-new-dxf excluded from v4_0.newFileMenu without CREATE permission'
    )

    // Simulate files-init.js takeover (v4_0.newFileMenu ??= ...; window._nc_newfilemenu = new Proxy(...))
    fakeWin._nc_newfilemenu = new Proxy(v4.newFileMenu, {
      get: (e, s) => e[s],
      set: (e, s, t) => ((e[s] = t), true),
    })
    fakeWin._nc_newfilemenu.registerEntry({
      id: 'other-v4-entry',
      displayName: 'V4 Entry',
      iconSvgInline: '<svg></svg>',
      handler: () => {},
    })
    fakeWin._nc_newfilemenu.registerEntry({
      id: 'other-v3-entry',
      displayName: 'Legacy iconClass Entry',
      iconClass: 'icon-add',
      handler: () => {},
    })
    const postInitIds = fakeWin._nc_newfilemenu.getEntries({ permissions: 4 }).map((e) => e.id)
    assert(postInitIds.includes('opencadstudio-new-dxf'))
    assert(postInitIds.includes('other-v4-entry'))
    assert(postInitIds.includes('other-v3-entry'))
  }

  // Scenario 2: v4.0 late load (existing registry + NewMenu + Proxy on _nc_newfilemenu) + idempotency
  {
    const existingMenu = makeStrictNewMenu()
    existingMenu.registerEntry({
      id: 'new-folder',
      displayName: 'New folder',
      iconSvgInline: '<svg></svg>',
      handler: () => {},
    })
    const dispatched = []
    const mockRegistry = {
      dispatchTypedEvent(type, ev) {
        dispatched.push({ type, ev })
      },
    }
    const existingActions = new Map([['download', { id: 'download' }]])
    const { fakeWin, ctx } = createFilesActionContext({
      _nc_files_scope: {
        v4_0: {
          fileActions: existingActions,
          registry: mockRegistry,
          newFileMenu: existingMenu,
        },
      },
      _nc_newfilemenu: new Proxy(existingMenu, {
        get: (e, s) => e[s],
        set: (e, s, t) => ((e[s] = t), true),
      }),
    })

    vm.runInContext(filesActionCode, ctx, { filename: 'js/files-action.js' })
    // Re-running must remain idempotent and never trigger Duplicate entry
    vm.runInContext(filesActionCode, ctx, { filename: 'js/files-action.js' })

    assert(fakeWin._nc_files_scope.v4_0.fileActions.has('download'))
    assert(fakeWin._nc_files_scope.v4_0.fileActions.has('opencadstudio-open'))
    assert.equal(dispatched.length, 1, `Expected 1 register:action event, got ${dispatched.length}`)
    assert.equal(dispatched[0].type, 'register:action')
    assert.equal(dispatched[0].ev.type, 'register:action')
    assert.equal(dispatched[0].ev.detail.id, 'opencadstudio-open')

    const existingMenuIds = existingMenu.getEntries({ permissions: 4 }).map((e) => e.id)
    const proxyMenuIds = fakeWin._nc_newfilemenu.getEntries({ permissions: 4 }).map((e) => e.id)
    assert(existingMenuIds.includes('new-folder'))
    assert.equal(
      existingMenuIds.filter((id) => id === 'opencadstudio-new-dxf').length,
      1,
      'Expected exactly 1 opencadstudio-new-dxf entry in existingMenu'
    )
    assert.deepEqual(proxyMenuIds, existingMenuIds)
  }

  // Scenario 3: v4.0 late load dispatchEvent fallback
  {
    const fallbackEvents = []
    const { ctx } = createFilesActionContext({
      _nc_files_scope: {
        v4_0: {
          fileActions: new Map(),
          registry: {
            dispatchEvent(ev) {
              fallbackEvents.push(ev)
            },
          },
        },
      },
    })
    vm.runInContext(filesActionCode, ctx, { filename: 'js/files-action.js' })
    assert.equal(fallbackEvents.length, 1)
    assert.equal(fallbackEvents[0].type, 'register:action')
    assert.equal(fallbackEvents[0].detail.id, 'opencadstudio-open')
  }

  pass('Test B0: js/files-action.js dual v3 + v4.0 (early & late load) registration verified')
}

async function runTestBNewDxfAndWasmWorker(adminClient, adminToken) {
  const testNewDir = '/CAD/_verify_host_new'
  const testNewDavDir = `/remote.php/dav/files/${encodeURIComponent(NC_USER)}/CAD/_verify_host_new`
  await adminClient.davFetch(testNewDavDir, { method: 'DELETE' }).catch(() => {})
  const mkRes = await adminClient.davFetch(testNewDavDir, { method: 'MKCOL' })
  assert(mkRes.status === 201 || mkRes.status === 405, `MKCOL expected 201, got ${mkRes.status}`)

  const filesActionCode = await readFile(resolve(ROOT_DIR, 'js/files-action.js'), 'utf8')

  const makeMockDomNode = (tagName = 'div') => {
    const listeners = new Map()
    const attrs = new Map()
    const cls = makeClassList()
    const node = {
      tagName: String(tagName).toUpperCase(),
      id: '',
      _className: '',
      get className() {
        return Array.from(new Set([...this._className.split(/\s+/).filter(Boolean), ...cls.toArray()])).join(' ')
      },
      set className(val) {
        this._className = String(val || '')
        for (const token of this._className.split(/\s+/).filter(Boolean)) {
          cls.add(token)
        }
      },
      classList: cls,
      children: [],
      parentNode: null,
      textContent: '',
      value: '',
      type: '',
      htmlFor: '',
      autocomplete: '',
      spellcheck: false,
      noValidate: false,
      readOnly: false,
      disabled: false,
      selectionRange: null,
      focusedCount: 0,
      dataset: {},
      style: undefined,
      setAttribute(k, v) {
        attrs.set(String(k), String(v))
      },
      getAttribute(k) {
        if (k === 'style') return attrs.get('style') ?? null
        return attrs.get(String(k)) ?? null
      },
      removeAttribute(k) {
        attrs.delete(String(k))
      },
      appendChild(child) {
        child.parentNode = node
        node.children.push(child)
        return child
      },
      remove() {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
      },
      focus() {
        node.focusedCount += 1
        fakeDoc.activeElement = node
      },
      setSelectionRange(start, end) {
        node.selectionRange = [start, end]
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      async dispatch(type, extra = {}) {
        const evt = {
          type,
          target: node,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true
          },
          ...extra,
        }
        for (const fn of Array.from(listeners.get(type) || [])) {
          await fn(evt)
        }
        return evt
      },
      querySelector(selector) {
        const matchSel = (el) => {
          if (selector.startsWith('.')) return el.classList.contains(selector.slice(1))
          if (selector.startsWith('#')) return el.id === selector.slice(1)
          return el.tagName.toLowerCase() === selector.toLowerCase()
        }
        for (const child of node.children) {
          if (matchSel(child)) return child
          const nested = child.querySelector(selector)
          if (nested) return nested
        }
        return null
      },
    }
    return node
  }

  const headEl = makeMockDomNode('head')
  headEl.dataset.requesttoken = adminToken
  headEl.setAttribute('data-requesttoken', adminToken)
  const bodyEl = makeMockDomNode('body')
  const triggerBtn = makeMockDomNode('button')
  const docListeners = new Map()
  const fakeDoc = {
    head: headEl,
    body: bodyEl,
    activeElement: triggerBtn,
    documentElement: { lang: 'en', dir: 'ltr', dataset: { locale: 'en_US' } },
    createElement: (tag) => makeMockDomNode(tag),
    querySelector: (selector) => bodyEl.querySelector(selector),
    querySelectorAll: () => [],
    getElementsByTagName: (tag) => (String(tag).toLowerCase() === 'head' ? [headEl] : []),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    async dispatchKey(key) {
      for (const fn of Array.from(docListeners.get('keydown') || [])) {
        await fn({ key, preventDefault() {} })
      }
    },
  }

  const makeStorage = () => {
    const map = new Map()
    return {
      getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
      setItem: (k, v) => map.set(String(k), String(v)),
      removeItem: (k) => map.delete(String(k)),
      clear: () => map.clear(),
    }
  }
  const localStorageStub = makeStorage()
  const sessionStorageStub = makeStorage()

  const postCalls = []
  const fakeWin = {
    location: {
      origin: BASE_URL,
      href: `${BASE_URL}/index.php/apps/files/`,
      pathname: '/index.php/apps/files/',
      protocol: new URL(BASE_URL).protocol,
      host: new URL(BASE_URL).host,
    },
    _oc_webroot: '',
    OC: {
      requestToken: adminToken,
      config: { modRewriteWorking: false },
    },
    localStorage: localStorageStub,
    sessionStorage: sessionStorageStub,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    fetch: async (url, init = {}) => {
      postCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null })
      return adminClient.fetch(String(url), init)
    },
    alert(msg) {
      throw new Error(`Unexpected window.alert in New DXF flow: ${msg}`)
    },
  }

  const ctx = vm.createContext({
    window: fakeWin,
    self: fakeWin,
    document: fakeDoc,
    location: fakeWin.location,
    navigator: { languages: ['en-US'], language: 'en-US' },
    OC: fakeWin.OC,
    localStorage: localStorageStub,
    sessionStorage: sessionStorageStub,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    fetch: fakeWin.fetch,
    console,
    URL,
    URLSearchParams,
    Response,
    Headers,
    Set,
    Map,
    Proxy,
    Intl,
  })
  vm.runInContext(filesActionCode, ctx, { filename: 'files-action.js' })

  const entries = fakeWin._nc_newfilemenu?._entries || []
  const newDxfEntry = entries.find((entry) => entry.id === 'opencadstudio-new-dxf')
  assert(newDxfEntry, 'files-action.js did not register opencadstudio-new-dxf in _nc_newfilemenu')
  assert.equal(newDxfEntry.enabled({ permissions: 4 }), true)
  assert.equal(newDxfEntry.enabled({ permissions: 1 }), false)

  try {
    // 1. Opening "+ New -> New DXF drawing" opens dialog without immediately creating Untitled.dxf
    newDxfEntry.handler({ path: testNewDir, permissions: 31 }, [{ basename: 'Untitled.dxf' }])
    assert.equal(postCalls.length, 0, 'Handler must wait for Create button instead of immediate POST /new')

    let backdrop = fakeDoc.querySelector('.ocs-new-backdrop')
    assert(backdrop, 'Expected .ocs-new-backdrop modal in document.body')
    let input = backdrop.querySelector('.ocs-new-input')
    assert.equal(input.value, 'Untitled (1).dxf')
    assert.deepEqual(input.selectionRange, [0, 'Untitled (1)'.length])
    const checkNoInlineStyle = (el) => {
      assert.equal(el.getAttribute('style'), null, `Unexpected inline style attribute on ${el.tagName}`)
      el.children.forEach(checkNoInlineStyle)
    }
    checkNoInlineStyle(backdrop)

    // 2. Cancel closes the dialog cleanly without making requests
    await backdrop.querySelector('.ocs-new-btn-cancel').dispatch('click')
    assert.equal(fakeDoc.querySelector('.ocs-new-backdrop'), null, 'Cancel should remove modal')
    assert.equal(postCalls.length, 0)

    // 3. Re-open, validate client-side duplicate/invalid errors, then create "site-layout.dxf"
    newDxfEntry.handler({ path: testNewDir, permissions: 31 }, [{ basename: 'Untitled.dxf' }])
    backdrop = fakeDoc.querySelector('.ocs-new-backdrop')
    const form = backdrop.querySelector('.ocs-new-dialog')
    input = backdrop.querySelector('.ocs-new-input')
    const errorEl = backdrop.querySelector('.ocs-new-error')

    input.value = 'Untitled'
    await form.dispatch('submit')
    assert.match(errorEl.textContent, /already exists/i)
    assert.equal(postCalls.length, 0, 'Client duplicate check must block POST')

    input.value = 'bad/name'
    await form.dispatch('submit')
    assert.match(errorEl.textContent, /slashes/i)
    assert.equal(postCalls.length, 0, 'Client slash check must block POST')

    input.value = 'site-layout'
    await form.dispatch('submit')
    await waitFor(
      () => fakeWin.location.href.includes('/apps/opencadstudio/edit/'),
      () => `Redirect after Create (href=${fakeWin.location.href}, error=${errorEl.textContent})`
    )
    assert.equal(postCalls.length, 1)
    assert.deepEqual(postCalls[0].body, { dir: testNewDir, name: 'site-layout.dxf' })

    // 4. Stale client folder list hitting server-side 409 Conflict keeps dialog open with inline error
    backdrop.remove()
    newDxfEntry.handler({ path: testNewDir, permissions: 31 }, [])
    backdrop = fakeDoc.querySelector('.ocs-new-backdrop')
    const dupForm = backdrop.querySelector('.ocs-new-dialog')
    const dupInput = backdrop.querySelector('.ocs-new-input')
    const dupErr = backdrop.querySelector('.ocs-new-error')
    dupInput.value = 'site-layout'
    await dupForm.dispatch('submit')
    await waitFor(
      () => dupErr.textContent.length > 0 && backdrop.querySelector('.ocs-new-btn-create').disabled === false,
      '409 Conflict inline error in dialog'
    )
    assert.match(dupErr.textContent, /already exists/i)
    await fakeDoc.dispatchKey('Escape')
    assert.equal(fakeDoc.querySelector('.ocs-new-backdrop'), null, 'Escape should dismiss modal')

    const davPath = `${testNewDavDir}/site-layout.dxf`
    const dl = await adminClient.davFetch(davPath)
    assert.equal(dl.status, 200)
    const dxfBytes = new Uint8Array(await dl.arrayBuffer())

    const workerMod = await import(
      pathToFileURL(resolve(ROOT_DIR, 'public/wasm/worker_pkg/ocs_web_worker.js')).href
    )
    const workerWasm = await readFile(resolve(ROOT_DIR, 'public/wasm/worker_pkg/ocs_web_worker_bg.wasm'))
    await workerMod.default(workerWasm)

    const stages = []
    const encoded = workerMod.parse_document('site-layout.dxf', dxfBytes, false, '', (st) =>
      stages.push(st)
    )
    const prefixHex = Buffer.from(encoded.slice(0, 16)).toString('hex')
    assert(stages.includes('serialize document'), `Unexpected worker stages: ${stages.join(', ')}`)
    assert.equal(prefixHex, '07000000000008000000000100000000', `Unexpected bincode prefix: ${prefixHex}`)
    pass(
      `Test B: New DXF dialog (default, Cancel, validation, 409) created ${testNewDir}/site-layout.dxf (${dxfBytes.byteLength} B), parsed cleanly by ocs_web_worker.js`
    )
  } finally {
    await adminClient.davFetch(testNewDavDir, { method: 'DELETE' }).catch(() => {})
  }
}

async function mountEditorHost({
  client,
  ssr,
  editorHostCode,
  sessionStorageMap,
  broadcastChannelHub = null,
  confirmImpl = null,
  fetchInterceptor = null,
}) {
  const docListeners = new Map()
  const winListeners = new Map()
  const intervals = new Set()
  const intervalCallbacks = []
  const timeouts = new Set()
  const openedBroadcastChannels = []
  const outboundMessages = []
  const keepaliveRequests = []
  const fetchHistory = []
  const confirmCalls = []
  let currentConfirmImpl = confirmImpl
  let currentFetchInterceptor = fetchInterceptor

  let currentHref = `${BASE_URL}${ssr.path}`
  let currentPathname = ssr.path

  const mockFrameWindow = {
    postMessage(msg) {
      const cloned = { ...msg }
      if (msg && msg.buffer && typeof msg.buffer.byteLength === 'number') {
        cloned.buffer = new Uint8Array(msg.buffer).slice().buffer
      }
      outboundMessages.push(cloned)
    },
  }

  const els = {
    'ocs-host-root': makeElement('ocs-host-root', { dataset: { ...ssr.dataset } }),
    'ocs-filename': makeElement('ocs-filename', {
      textContent: ssr.dataset.fileName || '',
      title: ssr.dataset.fileName || '',
    }),
    'ocs-mode-badge': makeElement('ocs-mode-badge', {
      textContent: 'View-only',
      classList: makeClassList(['ocs-mode-badge']),
    }),
    'ocs-status': makeElement('ocs-status', { textContent: 'Loading drawing…' }),
    'ocs-takeover-btn': makeElement('ocs-takeover-btn', { hidden: true, disabled: true }),
    'ocs-save-copy-wrap': makeElement('ocs-save-copy-wrap', { hidden: true }),
    'ocs-save-as-copy': makeElement('ocs-save-as-copy', { checked: false, disabled: false }),
    'ocs-save-copy-label': makeElement('ocs-save-copy-label', {
      textContent: 'Save as copy (recommended for .dwg)',
    }),
    'ocs-save-dxf-btn': makeElement('ocs-save-dxf-btn', { hidden: true, disabled: true }),
    'ocs-save-btn': makeElement('ocs-save-btn', { hidden: true, disabled: true }),
    'ocs-host-error': makeElement('ocs-host-error', { hidden: true }),
    'ocs-host-error-title': makeElement('ocs-host-error-title'),
    'ocs-host-error-message': makeElement('ocs-host-error-message'),
    'ocs-host-error-code': makeElement('ocs-host-error-code', { hidden: true }),
    'ocs-error-retry-btn': makeElement('ocs-error-retry-btn', { hidden: true }),
    'ocs-error-dismiss-btn': makeElement('ocs-error-dismiss-btn', { hidden: true }),
    'ocs-conflict-modal': makeElement('ocs-conflict-modal', { hidden: true }),
    'ocs-conflict-title': makeElement('ocs-conflict-title'),
    'ocs-conflict-message': makeElement('ocs-conflict-message'),
    'ocs-conflict-save-copy-btn': makeElement('ocs-conflict-save-copy-btn'),
    'ocs-conflict-cancel-btn': makeElement('ocs-conflict-cancel-btn'),
    'ocs-size-modal': makeElement('ocs-size-modal', { hidden: !ssr.deferredSrc }),
    'ocs-size-title': makeElement('ocs-size-title', { textContent: 'Large CAD drawing' }),
    'ocs-size-message': makeElement('ocs-size-message'),
    'ocs-size-continue-btn': makeElement('ocs-size-continue-btn'),
    'ocs-size-cancel-link': makeElement('ocs-size-cancel-link'),
    'ocs-editor-frame': makeElement('ocs-editor-frame', {
      contentWindow: mockFrameWindow,
      src: ssr.deferredSrc ? '' : ssr.dataset.frameUrl || '',
      dataset: ssr.deferredSrc ? { deferredSrc: '1' } : {},
    }),
  }

  const locationObj = {
    protocol: 'http:',
    host: new URL(BASE_URL).host,
    origin: BASE_URL,
    get href() {
      return currentHref
    },
    get pathname() {
      return currentPathname
    },
  }

  const fakeHistory = {
    replaceState(_state, _title, nextUrl) {
      const parsed = new URL(nextUrl, BASE_URL)
      currentHref = parsed.toString()
      currentPathname = parsed.pathname
    },
  }

  const localStorageMap = new Map()
  const makeStorage = (storeMap) => ({
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  })
  const fakeSessionStorage = makeStorage(sessionStorageMap)
  const fakeLocalStorage = makeStorage(localStorageMap)

  let VmUint8Array = Uint8Array
  const wrappedFetch = async (input, init = {}) => {
    const targetUrl = typeof input === 'string' ? input : input?.url
    const reqMethod = (
      init?.method ||
      (typeof input === 'object' && input?.method) ||
      'GET'
    ).toUpperCase()
    const historyEntry = { url: String(targetUrl), method: reqMethod, completed: false }
    fetchHistory.push(historyEntry)
    if (init && init.keepalive) {
      keepaliveRequests.push({ url: String(targetUrl), method: init.method, body: init.body })
    }
    let resp = null
    if (typeof currentFetchInterceptor === 'function') {
      resp = await currentFetchInterceptor({
        url: String(targetUrl),
        method: reqMethod,
        input,
        init,
      })
    }
    if (!resp) {
      resp = await client.fetch(input, init)
    }
    historyEntry.completed = true
    if (resp && typeof resp.arrayBuffer === 'function') {
      const origArrayBuffer = resp.arrayBuffer.bind(resp)
      Object.defineProperty(resp, 'arrayBuffer', {
        configurable: true,
        value: async () => {
          const outerBuf = await origArrayBuffer()
          const src = new Uint8Array(outerBuf)
          const vmArr = new VmUint8Array(src.length)
          vmArr.set(src)
          return vmArr.buffer
        },
      })
    }
    return resp
  }

  const TabBroadcastChannel = broadcastChannelHub
    ? class extends broadcastChannelHub.MockBroadcastChannel {
        constructor(name) {
          super(name)
          openedBroadcastChannels.push(this)
        }
      }
    : undefined

  const fakeWin = {
    location: locationObj,
    history: fakeHistory,
    sessionStorage: fakeSessionStorage,
    localStorage: fakeLocalStorage,
    crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0' },
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    ...(TabBroadcastChannel ? { BroadcastChannel: TabBroadcastChannel } : {}),
    OC: { config: { modRewriteWorking: false }, requestToken: ssr.requestToken },
    fetch: wrappedFetch,
    confirm(msg) {
      confirmCalls.push(String(msg))
      return typeof currentConfirmImpl === 'function' ? Boolean(currentConfirmImpl(msg)) : true
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
    setTimeout(fn, ms) {
      const t = globalThis.setTimeout(fn, ms)
      timeouts.add(t)
      return t
    },
    clearTimeout(t) {
      timeouts.delete(t)
      return globalThis.clearTimeout(t)
    },
    setInterval(fn, ms) {
      const t = globalThis.setInterval(fn, ms)
      intervals.add(t)
      intervalCallbacks.push({ timer: t, fn })
      return t
    },
    clearInterval(t) {
      intervals.delete(t)
      const idx = intervalCallbacks.findIndex((item) => item.timer === t)
      if (idx >= 0) intervalCallbacks.splice(idx, 1)
      return globalThis.clearInterval(t)
    },
  }

  const fakeDoc = {
    head: { dataset: { requesttoken: ssr.requestToken } },
    title: `${ssr.dataset.fileName} — Open CAD Studio`,
    getElementById: (id) => els[id] || null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
  }

  const ctxObj = {
    window: fakeWin,
    document: fakeDoc,
    location: locationObj,
    history: fakeHistory,
    sessionStorage: fakeSessionStorage,
    localStorage: fakeLocalStorage,
    crypto: globalThis.crypto,
    navigator: fakeWin.navigator,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    fetch: wrappedFetch,
    Request: class VmRequest extends globalThis.Request {
      constructor(input, init) {
        const resolved = typeof input === 'string' ? new URL(input, currentHref).toString() : input
        super(resolved, init)
      }
    },
    Response: globalThis.Response,
    Headers: globalThis.Headers,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    FormData: globalThis.FormData,
    Blob: globalThis.Blob,
    AbortController: globalThis.AbortController,
    ...(TabBroadcastChannel ? { BroadcastChannel: TabBroadcastChannel } : {}),
    console,
    setTimeout: fakeWin.setTimeout,
    clearTimeout: fakeWin.clearTimeout,
    setInterval: fakeWin.setInterval,
    clearInterval: fakeWin.clearInterval,
  }
  ctxObj.self = fakeWin
  ctxObj.globalThis = ctxObj

  const ctx = vm.createContext(ctxObj)
  VmUint8Array = vm.runInContext('Uint8Array', ctx)
  vm.runInContext(editorHostCode, ctx, { filename: 'js/editor-host.js' })

  for (const fn of docListeners.get('DOMContentLoaded') || []) {
    fn({ type: 'DOMContentLoaded' })
  }

  function dispatchFromFrame(payload) {
    const normalized = { source: 'opencadstudio-embed', ...payload }
    if (payload.buffer) {
      // Ensure `data.buffer instanceof ArrayBuffer` succeeds inside the VM realm.
      const src = new Uint8Array(payload.buffer)
      const vmArr = new VmUint8Array(src.length)
      vmArr.set(src)
      normalized.buffer = vmArr.buffer
    }
    for (const fn of Array.from(winListeners.get('message') || [])) {
      fn({
        type: 'message',
        origin: BASE_URL,
        source: mockFrameWindow,
        data: normalized,
      })
    }
  }

  function checkBeforeUnloadBlocked() {
    let prevented = false
    const evt = {
      type: 'beforeunload',
      returnValue: undefined,
      preventDefault() {
        prevented = true
      },
    }
    for (const fn of Array.from(winListeners.get('beforeunload') || [])) {
      fn(evt)
    }
    return prevented || evt.returnValue === ''
  }

  function dispatchWindowKeyDown(evtInit = {}) {
    let prevented = false
    const evt = {
      type: 'keydown',
      key: '',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      ...evtInit,
      preventDefault() {
        prevented = true
      },
    }
    for (const fn of Array.from(winListeners.get('keydown') || [])) {
      fn(evt)
    }
    return prevented
  }

  async function triggerPageHide() {
    for (const fn of Array.from(winListeners.get('pagehide') || [])) {
      fn({ type: 'pagehide', persisted: false })
    }
    await new Promise((r) => setTimeout(r, 80))
  }

  async function triggerPageShow(persisted = true) {
    for (const fn of Array.from(winListeners.get('pageshow') || [])) {
      fn({ type: 'pageshow', persisted })
    }
    await new Promise((r) => setTimeout(r, 80))
  }

  function destroy() {
    for (const t of intervals) globalThis.clearInterval(t)
    for (const t of timeouts) globalThis.clearTimeout(t)
    for (const ch of openedBroadcastChannels) ch.close()
    intervals.clear()
    timeouts.clear()
    openedBroadcastChannels.length = 0
  }

  async function fireHeartbeatTick() {
    const active = intervalCallbacks[intervalCallbacks.length - 1]
    if (active && typeof active.fn === 'function') {
      await active.fn()
    }
  }

  return {
    els,
    locationObj,
    outboundMessages,
    keepaliveRequests,
    fetchHistory,
    confirmCalls,
    setConfirmImpl(fn) {
      currentConfirmImpl = fn
    },
    setFetchInterceptor(fn) {
      currentFetchInterceptor = fn
    },
    fireHeartbeatTick,
    dispatchFromFrame,
    checkBeforeUnloadBlocked,
    dispatchWindowKeyDown,
    triggerPageHide,
    triggerPageShow,
    destroy,
  }
}

function makeBroadcastChannelHub() {
  const channelsByName = new Map()
  class MockBroadcastChannel {
    constructor(name) {
      this.name = String(name)
      this._listeners = new Set()
      this._closed = false
      if (!channelsByName.has(this.name)) channelsByName.set(this.name, new Set())
      channelsByName.get(this.name).add(this)
    }

    addEventListener(type, fn) {
      if (type === 'message') this._listeners.add(fn)
    }

    removeEventListener(type, fn) {
      if (type === 'message') this._listeners.delete(fn)
    }

    postMessage(data) {
      if (this._closed) return
      const peers = Array.from(channelsByName.get(this.name) || [])
      for (const peer of peers) {
        if (peer === this || peer._closed) continue
        const cloned = structuredClone(data)
        queueMicrotask(() => {
          if (peer._closed) return
          for (const fn of Array.from(peer._listeners)) {
            fn({ type: 'message', data: cloned })
          }
        })
      }
    }

    close() {
      this._closed = true
      channelsByName.get(this.name)?.delete(this)
    }
  }
  return { MockBroadcastChannel }
}

async function main() {
  const editorHostCode = await readFile(resolve(ROOT_DIR, 'js/editor-host.js'), 'utf8')
  const origDxfBytes = await readFile(resolve(ROOT_DIR, 'tests/fixtures/viewport_associations.dxf'))
  const origDwgBytes = await readFile(resolve(ROOT_DIR, 'tests/fixtures/page-setups-metric.dwg'))
  const bcHub = makeBroadcastChannelHub()

  const adminClient = new NcHttpClient(BASE_URL)
  const editor2Client = new NcHttpClient(BASE_URL)
  await adminClient.login(NC_USER, NC_PASS)
  await editor2Client.login(EDITOR2_USER, EDITOR2_PASS)

  const dxfMeta = await adminClient.propfindFileId('CAD/viewport_associations.dxf')
  const dwgMeta = await adminClient.propfindFileId('CAD/page-setups-metric.dwg')
  const dxfId = dxfMeta.fileId
  const dwgId = dwgMeta.fileId

  await runTestAFrameBootWorkerUrl()

  const adminInitSsr = await adminClient.getEditorSsr(dxfId)
  await runTestB0FilesActionRegistration(adminInitSsr.requestToken)
  await runTestBNewDxfAndWasmWorker(adminClient, adminInitSsr.requestToken)

  let tab1 = null
  let tab2 = null
  let ed2Tab = null
  let dwgTab = null
  let gTab = null
  let hTab = null
  const createdCopiesToDelete = []

  try {
    // Restore clean DXF fixture before starting edit workflow
    const setupPut = await adminClient.davFetch(dxfMeta.davPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: origDxfBytes,
    })
    assert(setupPut.ok, `Fixture restore PUT failed: HTTP ${setupPut.status}`)
    await setupPut.arrayBuffer()

    // Test C: Editable DXF boot, isDirty/beforeunload invariant, and serialized double-save
    const tab1Storage = new Map()
    const ssrTab1 = await adminClient.getEditorSsr(dxfId)
    tab1 = await mountEditorHost({
      client: adminClient,
      ssr: ssrTab1,
      editorHostCode,
      sessionStorageMap: tab1Storage,
      broadcastChannelHub: bcHub,
    })
    tab1.dispatchFromFrame({ type: 'ocs:ready', version: '2026.45' })

    const openMsg1 = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:open'),
      'Tab 1 ocs:open'
    )
    assert.equal(openMsg1.readOnly, false, 'Tab 1 expected editable ocs:open')
    assert.equal(openMsg1.buffer.byteLength, origDxfBytes.byteLength)

    tab1.dispatchFromFrame({ type: 'ocs:loaded', name: openMsg1.name, readOnly: false })
    assert.equal(tab1.els['ocs-mode-badge'].textContent, 'Editable')
    assert(tab1.els['ocs-mode-badge'].classList.contains('is-editable'))
    assert.equal(tab1.els['ocs-status'].textContent, 'Ready')
    assert.equal(tab1.els['ocs-save-btn'].disabled, false)
    assert.equal(tab1.els['ocs-save-as-copy'].checked, false)
    assert.equal(tab1.els['ocs-save-as-copy'].disabled, false)

    // Verify dirty beforeunload invariant
    tab1.dispatchFromFrame({ type: 'ocs:dirty', dirty: true })
    assert.equal(tab1.checkBeforeUnloadBlocked(), true, 'beforeunload must block when dirty')

    // Record ETag before Test C saves and advance past Nextcloud's 1 s mtime ETag bucket
    const preSaveMeta = await adminClient.propfindFileId('CAD/viewport_associations.dxf')
    await new Promise((r) => setTimeout(r, 1100))

    // Click Save twice rapidly and emit overlapping ocs:save events
    await tab1.els['ocs-save-btn'].click()
    await tab1.els['ocs-save-btn'].click()
    const reqSave1 = tab1.outboundMessages.find((m) => m.type === 'ocs:request-save')
    assert(reqSave1, 'Expected ocs:request-save')
    assert.equal('format' in reqSave1, false, 'ocs:request-save must omit format (Opus Item 1)')

    const v2DxfBytes = Buffer.concat([origDxfBytes, Buffer.from('\n999\nHOST_SAVE\n')])
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-1',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-2',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })

    await waitFor(
      () =>
        tab1.outboundMessages.filter((m) => m.type === 'ocs:saved').length >= 2 &&
        tab1.els['ocs-save-btn'].disabled === false,
      'Tab 1 serialized double-save acks'
    )
    // Answer trailing coalesced ocs:request-save from second click if emitted cleanly
    const reqSaveMsgs = tab1.outboundMessages.filter((m) => m.type === 'ocs:request-save')
    if (reqSaveMsgs.length > 1) {
      tab1.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-trailing',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: v2DxfBytes,
      })
      await waitFor(
        () => tab1.outboundMessages.some((m) => m.type === 'ocs:saved' && m.saveId === 'save-trailing'),
        'Tab 1 trailing coalesced save ack'
      )
    }

    const postSaveMeta = await adminClient.propfindFileId('CAD/viewport_associations.dxf')
    assert.notEqual(postSaveMeta.etag, preSaveMeta.etag, 'Expected ETag to advance after Test C save')

    for (const ack of tab1.outboundMessages.filter((m) => m.type === 'ocs:saved')) {
      assert.equal(ack.ok, true, `Unexpected save failure: ${JSON.stringify(ack)}`)
      assert.equal(ack.name, 'CAD/viewport_associations.dxf')
    }
    assert.equal(tab1.els['ocs-status'].textContent, 'Saved')
    // Opus blocker invariant (f561f61): Save ack MUST NOT eagerly clear isDirty; only ocs:dirty clears it
    assert.equal(
      tab1.checkBeforeUnloadBlocked(),
      true,
      'isDirty must remain true until iframe emits ocs:dirty=false'
    )
    tab1.dispatchFromFrame({ type: 'ocs:dirty', dirty: false })
    assert.equal(
      tab1.checkBeforeUnloadBlocked(),
      false,
      'beforeunload should unblock after ocs:dirty=false'
    )
    pass('Test C: js/editor-host.js editable DXF save serialization, ETag update, and ocs:dirty invariant passed')

    // Test D: Cross-user editor2 423 (no takeover), Duplicate-tab BroadcastChannel isolation,
    // same-user second tab 423 -> Take over editing, and displaced-tab pre-PUT lock check
    const ssrEd2 = await editor2Client.getEditorSsr(dxfId)
    assert.equal(ssrEd2.dataset.viewOnly, '1')
    assert(ssrEd2.dataset.lockedBy.length > 0)
    ed2Tab = await mountEditorHost({
      client: editor2Client,
      ssr: ssrEd2,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
    })
    ed2Tab.dispatchFromFrame({ type: 'ocs:ready' })
    const openMsgEd2 = await waitFor(
      () => ed2Tab.outboundMessages.find((m) => m.type === 'ocs:open'),
      'Editor2 ocs:open'
    )
    assert.equal(openMsgEd2.readOnly, true)
    ed2Tab.dispatchFromFrame({ type: 'ocs:loaded', name: openMsgEd2.name, readOnly: true })
    assert.match(ed2Tab.els['ocs-mode-badge'].textContent, /^View-only \(Locked by /)
    assert(ed2Tab.els['ocs-mode-badge'].classList.contains('is-locked'))
    assert.equal(ed2Tab.els['ocs-takeover-btn'].hidden, true, 'Cross-user locked view must not show Take over button')
    assert.equal(ed2Tab.els['ocs-save-btn'].hidden, true)
    ed2Tab.destroy()
    ed2Tab = null

    // Duplicate-tab scenario: cloned sessionStorage tabId must detect live tab1 via BroadcastChannel
    const ssrDup = await adminClient.getEditorSsr(dxfId)
    const dupStorage = new Map(tab1Storage)
    const dupTab = await mountEditorHost({
      client: adminClient,
      ssr: ssrDup,
      editorHostCode,
      sessionStorageMap: dupStorage,
      broadcastChannelHub: bcHub,
    })
    try {
      dupTab.dispatchFromFrame({ type: 'ocs:ready' })
      const openMsgDup = await waitFor(
        () => dupTab.outboundMessages.find((m) => m.type === 'ocs:open'),
        'Duplicate tab ocs:open'
      )
      assert.equal(openMsgDup.readOnly, true, 'Duplicate tab must open read-only instead of stealing lock')
      assert.notEqual(
        dupStorage.get('ocs_editor_tab_id'),
        tab1Storage.get('ocs_editor_tab_id'),
        'Duplicate tab must mint a distinct tabId via BroadcastChannel claim detection'
      )
      dupTab.dispatchFromFrame({ type: 'ocs:loaded', name: openMsgDup.name, readOnly: true })
      assert.equal(dupTab.els['ocs-mode-badge'].textContent, 'View-only (Locked by another tab)')
      assert.equal(dupTab.els['ocs-takeover-btn'].hidden, false)
    } finally {
      dupTab.destroy()
    }

    const ssrTab2 = await adminClient.getEditorSsr(dxfId)
    tab2 = await mountEditorHost({
      client: adminClient,
      ssr: ssrTab2,
      editorHostCode,
      sessionStorageMap: new Map(), // distinct tab sessionStorage
      broadcastChannelHub: bcHub,
    })
    tab2.dispatchFromFrame({ type: 'ocs:ready' })
    const openMsg2 = await waitFor(
      () => tab2.outboundMessages.find((m) => m.type === 'ocs:open'),
      'Tab 2 ocs:open'
    )
    assert.equal(openMsg2.readOnly, true)
    tab2.dispatchFromFrame({ type: 'ocs:loaded', name: openMsg2.name, readOnly: true })
    assert.equal(tab2.els['ocs-mode-badge'].textContent, 'View-only (Locked by another tab)')
    assert(tab2.els['ocs-mode-badge'].classList.contains('is-locked'))
    assert.equal(tab2.els['ocs-takeover-btn'].hidden, false, 'Same-user second tab must show Take over button')
    assert.equal(tab2.els['ocs-takeover-btn'].disabled, false)
    assert.equal(tab2.els['ocs-save-btn'].hidden, true)

    const prevOpenCount = tab2.outboundMessages.filter((m) => m.type === 'ocs:open').length
    tab2.dispatchFromFrame({ type: 'ocs:dirty', dirty: true })
    tab2.setConfirmImpl(() => false)
    await tab2.els['ocs-takeover-btn'].click()
    assert.equal(tab2.confirmCalls.length, 1, 'Expected confirm prompt when view-only canvas has unsaved edits')
    assert.equal(
      tab2.els['ocs-mode-badge'].textContent,
      'View-only (Locked by another tab)',
      'Canceling confirm prompt must abort takeover'
    )
    tab2.setConfirmImpl(() => true)
    await tab2.els['ocs-takeover-btn'].click()
    assert.equal(tab2.confirmCalls.length, 2, 'Expected second confirm prompt on retry')
    const takeoverOpen = await waitFor(
      () => tab2.outboundMessages.filter((m) => m.type === 'ocs:open')[prevOpenCount],
      'Tab 2 editable ocs:open after takeover'
    )
    assert.equal(takeoverOpen.readOnly, false)
    assert.equal(takeoverOpen.buffer.byteLength, v2DxfBytes.byteLength)
    tab2.dispatchFromFrame({ type: 'ocs:loaded', name: takeoverOpen.name, readOnly: false })
    assert.equal(tab2.els['ocs-mode-badge'].textContent, 'Editable')
    assert(tab2.els['ocs-mode-badge'].classList.contains('is-editable'))
    assert.equal(tab2.els['ocs-takeover-btn'].hidden, true)
    assert.equal(tab2.els['ocs-save-btn'].hidden, false)
    assert.equal(tab2.els['ocs-save-btn'].disabled, false)

    // Displaced tab1 still has an active local lockToken and unexpired timer; pre-PUT heartbeat must catch takeover
    const fetchIdxBeforeDisplacedSave = tab1.fetchHistory.length
    await tab1.els['ocs-save-btn'].click()
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-displaced-tab1',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })
    const displacedAck = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-displaced-tab1'),
      'Displaced tab1 pre-PUT lock check copy ack'
    )
    assert.equal(displacedAck.ok, true)
    createdCopiesToDelete.push(displacedAck.name)
    assert.match(
      displacedAck.name,
      /^CAD\/viewport_associations \([^)]+\)\.dxf$/,
      'Displaced tab1 pre-PUT check must detect takeover and save a copy'
    )
    assert.match(tab1.els['ocs-status'].textContent, /^Saved copy: /)
    const displacedFetches = tab1.fetchHistory.slice(fetchIdxBeforeDisplacedSave)
    assert(
      displacedFetches.some((r) => r.method === 'POST' && r.url.includes(`/lock/${dxfId}/heartbeat`)),
      'Expected pre-PUT heartbeat verification before displaced save'
    )
    assert.equal(
      displacedFetches.some((r) => r.method === 'PUT' && r.url.endsWith('/CAD/viewport_associations.dxf')),
      false,
      'Displaced tab1 must NOT issue an in-place PUT to the original file'
    )
    await tab1.triggerPageHide()

    tab1.destroy()
    tab1 = tab2
    tab2 = null
    pass('Test D: Cross-user 423, duplicate-tab BroadcastChannel isolation, takeover, and displaced pre-PUT check passed')

    // Test E: Sub-second size-drift conflict + same-size wire 412 conflict modal -> Save as copy -> Target adoption
    const serverMutBytes = Buffer.concat([v2DxfBytes, Buffer.from('\n999\nCONFLICT_MUT\n')])
    const mutPut = await adminClient.davFetch(dxfMeta.davPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: serverMutBytes,
    })
    assert(mutPut.ok, `Out-of-band size-drift PUT failed: HTTP ${mutPut.status}`)
    await mutPut.arrayBuffer()

    tab1.dispatchFromFrame({ type: 'ocs:dirty', dirty: true })
    await tab1.els['ocs-save-btn'].click()
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-conflict-cancel',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })

    await waitFor(
      () => tab1.els['ocs-conflict-modal'].hidden === false,
      () =>
        `Conflict modal visible on size-drift 412 (status=${tab1.els['ocs-status'].textContent}, modalHidden=${tab1.els['ocs-conflict-modal'].hidden}, saveBtnDisabled=${tab1.els['ocs-save-btn'].disabled}, acks=${JSON.stringify(tab1.outboundMessages.filter((m) => m.type === 'ocs:saved'))})`
    )
    assert.equal(tab1.els['ocs-conflict-title'].textContent, 'File modified on server')
    assert.equal(tab1.els['ocs-conflict-save-copy-btn'].focusCalled > 0, true)

    await tab1.els['ocs-conflict-cancel-btn'].click()
    const cancelAck = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-conflict-cancel'),
      'Canceled 412 ack'
    )
    assert.equal(cancelAck.ok, false)
    tab1.dispatchFromFrame({
      type: 'ocs:error',
      code: 'host_save_failed',
      message: cancelAck.error || 'Host save failed',
    })
    assert.equal(
      tab1.els['ocs-host-error'].hidden,
      true,
      'host_save_failed echo must NOT open #ocs-host-error overlay (Opus B1)'
    )
    assert.equal(
      tab1.els['ocs-status'].textContent,
      'Save canceled — conflict unresolved'
    )
    assert.equal(tab1.els['ocs-conflict-modal'].hidden, true)
    assert.equal(tab1.checkBeforeUnloadBlocked(), true, 'Keep editing must keep dirty state')

    // Same-size mutation across a 1 s mtime boundary to exercise genuine wire If-Match 412
    await new Promise((r) => setTimeout(r, 1100))
    const sameSizeMutBytes = Buffer.from(
      v2DxfBytes.toString('latin1').replace('HOST_SAVE', 'SERV_SAVE'),
      'latin1'
    )
    assert.equal(sameSizeMutBytes.byteLength, v2DxfBytes.byteLength)
    assert.equal(sameSizeMutBytes.equals(v2DxfBytes), false)
    const mutPut2 = await adminClient.davFetch(dxfMeta.davPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: sameSizeMutBytes,
    })
    assert(mutPut2.ok, `Out-of-band same-size PUT failed: HTTP ${mutPut2.status}`)
    await mutPut2.arrayBuffer()
    assert.notEqual(mutPut2.headers.get('etag'), postSaveMeta.etag, 'Out-of-band same-size PUT must rotate ETag')

    const prevReqSavesBeforeRetry = tab1.outboundMessages.filter((m) => m.type === 'ocs:request-save').length
    const retryCtrlSPrevented = tab1.dispatchWindowKeyDown({ key: 's', ctrlKey: true })
    assert.equal(retryCtrlSPrevented, true, 'Expected outer Ctrl+S to prevent browser Save Page dialog')
    assert.equal(
      tab1.outboundMessages.filter((m) => m.type === 'ocs:request-save').length,
      prevReqSavesBeforeRetry + 1,
      'Outer Ctrl+S must still trigger ocs:request-save after Keep editing + host_save_failed (Opus B1)'
    )
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-conflict-copy',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })
    await waitFor(
      () => tab1.els['ocs-conflict-modal'].hidden === false,
      'Conflict modal second trigger'
    )
    await tab1.els['ocs-conflict-save-copy-btn'].click()

    const copyAck = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-conflict-copy'),
      'Conflict copy save ack'
    )
    assert.equal(copyAck.ok, true)
    const adoptedPath = copyAck.name
    createdCopiesToDelete.push(adoptedPath)
    assert.match(adoptedPath, /^CAD\/viewport_associations \([^)]+\)\.dxf$/)
    assert.equal(tab1.els['ocs-filename'].textContent, adoptedPath.split('/').pop())
    assert.equal(tab1.els['ocs-save-as-copy'].checked, false)
    assert.match(tab1.locationObj.pathname, /^\/index\.php\/apps\/opencadstudio\/edit\/\d+$/)
    const adoptedFileId = Number(tab1.locationObj.pathname.split('/').pop())
    assert.notEqual(adoptedFileId, dxfId, 'history.replaceState must move to adopted copy fileId')

    // Original file lock should now be released cleanly (editor2 can acquire/open editable)
    const ssrEd2AfterAdopt = await editor2Client.getEditorSsr(dxfId)
    assert.equal(ssrEd2AfterAdopt.dataset.lockedBy, '', 'Original file lock should be released after copy adoption')

    // Second save while still in same session must save IN-PLACE to adopted copy (Opus Item 2)
    await tab1.els['ocs-save-btn'].click()
    const adoptedEdit2Bytes = Buffer.concat([v2DxfBytes, Buffer.from('\n999\nADOPTED_EDIT2\n')])
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-adopted-inplace',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: adoptedEdit2Bytes,
    })
    const inplaceAck = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-adopted-inplace'),
      'In-place save on adopted copy ack'
    )
    assert.equal(inplaceAck.ok, true)
    assert.equal(inplaceAck.name, adoptedPath, 'Second Save must target adopted copy in-place')
    assert.equal(tab1.els['ocs-status'].textContent, 'Saved')

    // V1: Sub-second same-size external PUT (no sleep!) must be caught via oc:checksums guard
    const adoptedDavPath = `/remote.php/dav/files/${encodeURIComponent(NC_USER)}/${adoptedPath
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/')}`
    const subsecSameSizeBytes = Buffer.from(
      adoptedEdit2Bytes.toString('latin1').replace('ADOPTED_EDIT2', 'SUBSEC_MUTAT2'),
      'latin1'
    )
    assert.equal(subsecSameSizeBytes.byteLength, adoptedEdit2Bytes.byteLength)
    assert.equal(subsecSameSizeBytes.equals(adoptedEdit2Bytes), false)
    const subsecMutPut = await adminClient.davFetch(adoptedDavPath, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'OC-Checksum': `SHA256:${sha256Hex(subsecSameSizeBytes)}`,
      },
      body: subsecSameSizeBytes,
    })
    assert(subsecMutPut.ok, `Sub-second same-size PUT failed: HTTP ${subsecMutPut.status}`)
    await subsecMutPut.arrayBuffer()

    await tab1.els['ocs-save-btn'].click()
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-subsec-checksum',
      name: adoptedPath.split('/').pop(),
      format: 'dxf',
      buffer: Buffer.concat([v2DxfBytes, Buffer.from('\n999\nADOPTED_EDIT3\n')]),
    })
    await waitFor(
      () => tab1.els['ocs-conflict-modal'].hidden === false,
      () => `Sub-second same-size checksum conflict modal must appear without waiting for ETag mtime bucket (status=${tab1.els['ocs-status'].textContent})`
    )
    assert.equal(tab1.els['ocs-editor-frame'].inert, true, 'Conflict modal must set frame inert while open')
    await tab1.els['ocs-conflict-cancel-btn'].click()
    const subsecCancelAck = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-subsec-checksum'),
      'Sub-second checksum conflict cancel ack'
    )
    assert.equal(subsecCancelAck.ok, false)
    assert.equal(tab1.els['ocs-editor-frame'].inert, false, 'Conflict modal close must clear frame inert')
    const afterSubsecRes = await adminClient.davFetch(adoptedDavPath)
    const afterSubsecBuf = Buffer.from(await afterSubsecRes.arrayBuffer())
    assert.equal(
      sha256Hex(afterSubsecBuf),
      sha256Hex(subsecSameSizeBytes),
      'Sub-second same-size concurrent edit must NOT be overwritten'
    )

    // Third save with explicit Save-as-copy checked must NOT nest timestamps (`x (ts1) (ts2).dxf`)
    tab1.els['ocs-save-as-copy'].checked = true
    await tab1.els['ocs-save-btn'].click()
    tab1.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-adopted-copy2',
      name: adoptedPath.split('/').pop(),
      format: 'dxf',
      buffer: Buffer.concat([v2DxfBytes, Buffer.from('\n999\nADOPTED_COPY2\n')]),
    })
    const copy2Ack = await waitFor(
      () => tab1.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-adopted-copy2'),
      'Copy-of-copy save ack'
    )
    assert.equal(copy2Ack.ok, true)
    createdCopiesToDelete.push(copy2Ack.name)
    assert.match(
      copy2Ack.name,
      /^CAD\/viewport_associations \(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?\)\.dxf$/,
      `Copy-of-copy must strip prior timestamp instead of nesting: ${copy2Ack.name}`
    )
    const adoptedFileId2 = Number(tab1.locationObj.pathname.split('/').pop())

    // Clean dirty flag & verify pagehide keepalive release
    tab1.dispatchFromFrame({ type: 'ocs:dirty', dirty: false })
    await tab1.triggerPageHide()
    assert(
      tab1.keepaliveRequests.some((r) => r.url.includes(`/lock/${adoptedFileId2}/release`)),
      `Expected pagehide keepalive release for adopted fileId=${adoptedFileId2}`
    )
    tab1.destroy()
    tab1 = null
    pass(`Test E: 412 modal -> Save as copy (${adoptedPath}) -> in-place Save -> non-nested copy (${copy2Ack.name}) & pagehide release passed`)

    // Test F: Original .dwg locked Save as copy default leaves original untouched (Opus Item 6)
    const beforeDwgSha = sha256Hex(origDwgBytes)
    const ssrDwg = await adminClient.getEditorSsr(dwgId)
    dwgTab = await mountEditorHost({
      client: adminClient,
      ssr: ssrDwg,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
    })
    dwgTab.dispatchFromFrame({ type: 'ocs:ready' })
    const openDwg = await waitFor(
      () => dwgTab.outboundMessages.find((m) => m.type === 'ocs:open'),
      'DWG ocs:open'
    )
    assert.equal(openDwg.readOnly, false)
    dwgTab.dispatchFromFrame({ type: 'ocs:loaded', name: openDwg.name, readOnly: false })
    assert.equal(dwgTab.els['ocs-save-as-copy'].checked, true)
    assert.equal(dwgTab.els['ocs-save-as-copy'].disabled, true)
    assert.equal(dwgTab.els['ocs-save-dxf-btn'].hidden, false, 'Editable .dwg must show Save copy as .dxf button')
    assert.equal(dwgTab.els['ocs-save-dxf-btn'].disabled, false)
    assert.equal(
      dwgTab.els['ocs-save-copy-label'].textContent,
      'Save as copy (required for original .dwg)'
    )
    assert.equal(
      dwgTab.fetchHistory.some((r) => r.method === 'POST' && r.url.includes(`/lock/${dwgId}/acquire`)),
      false,
      'Original .dwg open must NOT acquire an exclusive edit lock until copy adoption (Opus L4)'
    )

    dwgTab.dispatchFromFrame({ type: 'ocs:dirty', dirty: true })
    await dwgTab.els['ocs-save-btn'].click()
    dwgTab.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-dwg-1',
      name: 'page-setups-metric.dwg',
      format: 'dwg',
      buffer: origDwgBytes,
    })
    const dwgAck = await waitFor(
      () => dwgTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-dwg-1'),
      'DWG copy save ack'
    )
    assert.equal(dwgAck.ok, true)
    createdCopiesToDelete.push(dwgAck.name)
    assert.match(dwgAck.name, /^CAD\/page-setups-metric \([^)]+\)\.dwg$/)
    assert.equal(dwgTab.els['ocs-save-as-copy'].checked, false)
    assert.equal(dwgTab.els['ocs-save-as-copy'].disabled, false)
    assert.equal(dwgTab.els['ocs-save-copy-label'].textContent, 'Save as new copy')
    assert.equal(dwgTab.els['ocs-save-dxf-btn'].hidden, false, 'Adopted .dwg copy still offers Save copy as .dxf')

    // Click "Save copy as .dxf" escape hatch -> adopts .dxf copy -> subsequent Save updates .dxf in-place
    const reqCountBeforeDxfExport = dwgTab.outboundMessages.filter((m) => m.type === 'ocs:request-save').length
    await dwgTab.els['ocs-save-dxf-btn'].click()
    const dxfExportReq = dwgTab.outboundMessages.filter((m) => m.type === 'ocs:request-save')[reqCountBeforeDxfExport]
    assert(dxfExportReq, 'Expected ocs:request-save from Save copy as .dxf button')
    assert.equal(dxfExportReq.format, 'dxf')
    dwgTab.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-dwg-as-dxf',
      name: 'page-setups-metric.dxf',
      format: 'dxf',
      buffer: origDxfBytes,
    })
    const dxfFromDwgAck = await waitFor(
      () => dwgTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-dwg-as-dxf'),
      '.dwg -> .dxf copy save ack'
    )
    assert.equal(dxfFromDwgAck.ok, true)
    createdCopiesToDelete.push(dxfFromDwgAck.name)
    assert.match(
      dxfFromDwgAck.name,
      /^CAD\/page-setups-metric \(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?\)\.dxf$/,
      `Expected clean .dxf copy path from .dwg session, got: ${dxfFromDwgAck.name}`
    )
    assert.equal(dwgTab.els['ocs-save-dxf-btn'].hidden, true, 'Save copy as .dxf hides once session adopts .dxf')
    assert.equal(dwgTab.els['ocs-save-copy-label'].textContent, 'Save as copy')

    await dwgTab.els['ocs-save-btn'].click()
    const plainAfterDxfReq = dwgTab.outboundMessages.filter((m) => m.type === 'ocs:request-save').pop()
    assert.equal('format' in plainAfterDxfReq, false, 'Subsequent plain Save must omit format')
    dwgTab.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-dxf-after-dwg-inplace',
      name: dxfFromDwgAck.name.split('/').pop(),
      format: 'dxf',
      buffer: Buffer.concat([origDxfBytes, Buffer.from('\n999\nDXF_FROM_DWG_EDIT\n')]),
    })
    const dxfAfterDwgInplaceAck = await waitFor(
      () => dwgTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-dxf-after-dwg-inplace'),
      'In-place save on adopted .dxf from .dwg'
    )
    assert.equal(dxfAfterDwgInplaceAck.ok, true)
    assert.equal(dxfAfterDwgInplaceAck.name, dxfFromDwgAck.name, 'Adopted .dxf copy must save in-place')

    const afterDwgRes = await adminClient.davFetch(dwgMeta.davPath)
    const afterDwgBytes = Buffer.from(await afterDwgRes.arrayBuffer())
    assert.equal(sha256Hex(afterDwgBytes), beforeDwgSha, 'Original .dwg bytes must remain untouched')
    await dwgTab.triggerPageHide()
    dwgTab.destroy()
    dwgTab = null
    pass(`Test F: Original .dwg forced copy-save (${dwgAck.name}) + Save copy as .dxf (${dxfFromDwgAck.name}) -> in-place .dxf passed`)

    // Test G: bfcache pagehide -> pageshow recovery (uncontended editable vs contended copy-only)
    const ssrG = await adminClient.getEditorSsr(dxfId)
    gTab = await mountEditorHost({
      client: adminClient,
      ssr: ssrG,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
    })
    gTab.dispatchFromFrame({ type: 'ocs:ready' })
    const openG = await waitFor(
      () => gTab.outboundMessages.find((m) => m.type === 'ocs:open'),
      'Test G ocs:open'
    )
    assert.equal(openG.readOnly, false)
    gTab.dispatchFromFrame({ type: 'ocs:loaded', name: openG.name, readOnly: false })
    assert.equal(gTab.els['ocs-mode-badge'].textContent, 'Editable')

    // G1: Uncontended bfcache hide -> show restores active lock and allows in-place save
    await gTab.triggerPageHide()
    assert(
      gTab.keepaliveRequests.some((r) => r.url.includes(`/lock/${dxfId}/release`)),
      'Expected Test G1 pagehide keepalive release'
    )
    await gTab.triggerPageShow(true)
    await waitFor(
      () =>
        gTab.els['ocs-status'].textContent === 'Ready' &&
        gTab.els['ocs-mode-badge'].textContent === 'Editable' &&
        gTab.els['ocs-save-btn'].disabled === false,
      () =>
        `Test G1 bfcache re-acquire (status=${gTab.els['ocs-status'].textContent}, badge=${gTab.els['ocs-mode-badge'].textContent}, saveDisabled=${gTab.els['ocs-save-btn'].disabled})`
    )

    gTab.dispatchFromFrame({ type: 'ocs:dirty', dirty: true })
    await gTab.els['ocs-save-btn'].click()
    gTab.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-bfcache-inplace',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })
    const gInplaceAck = await waitFor(
      () => gTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-bfcache-inplace'),
      'Test G1 bfcache in-place save ack'
    )
    assert.equal(gInplaceAck.ok, true)
    assert.equal(gInplaceAck.name, 'CAD/viewport_associations.dxf')
    gTab.dispatchFromFrame({ type: 'ocs:dirty', dirty: false })

    // G1b: Single-flight handleLostHeartbeat (#6) — concurrent 409 triggers must issue only ONE re-acquire
    const tempRotRes = await adminClient.fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/acquire`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        requesttoken: adminClient.requestToken,
      },
      body: JSON.stringify({ tabId: 'temp-expire-sim', force: true }),
    })
    const tempRotJson = await tempRotRes.json()
    await adminClient
      .fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/release`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          requesttoken: adminClient.requestToken,
        },
        body: JSON.stringify({ token: tempRotJson.token }),
      })
      .then((r) => r.arrayBuffer())

    const idxBeforeRace409 = gTab.fetchHistory.length
    gTab.setFetchInterceptor(async ({ method }) => {
      if (method === 'PROPFIND') {
        await new Promise((r) => setTimeout(r, 50))
      }
      return null
    })
    const tickPromise = gTab.fireHeartbeatTick()
    await new Promise((r) => setTimeout(r, 15))
    await gTab.els['ocs-save-btn'].click()
    gTab.dispatchFromFrame({
      type: 'ocs:save',
      saveId: 'save-singleflight-409',
      name: 'viewport_associations.dxf',
      format: 'dxf',
      buffer: v2DxfBytes,
    })
    const singleflightAck = await waitFor(
      () => gTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-singleflight-409'),
      'Single-flight 409 recovery save ack'
    )
    await tickPromise
    gTab.setFetchInterceptor(null)
    assert.equal(singleflightAck.ok, true)
    assert.equal(
      singleflightAck.name,
      'CAD/viewport_associations.dxf',
      'Single-flight 409 recovery must preserve in-place save without token clobbering'
    )
    const race409AcquireCount = gTab.fetchHistory
      .slice(idxBeforeRace409)
      .filter((r) => r.method === 'POST' && r.url.includes(`/lock/${dxfId}/acquire`)).length
    assert.equal(race409AcquireCount, 1, `Expected exactly 1 re-acquire POST during concurrent 409, got ${race409AcquireCount}`)
    await gTab.fireHeartbeatTick()
    assert.equal(gTab.els['ocs-mode-badge'].textContent, 'Editable', 'Retained lockToken must pass subsequent heartbeat')

    // G2: Contended bfcache hide -> editor2 acquires lock -> show enters Copy-only & saves a copy
    await gTab.triggerPageHide()
    const ed2AcquireRes = await editor2Client.fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/acquire`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        requesttoken: editor2Client.requestToken,
      },
      body: JSON.stringify({ tabId: 'ed2-bfcache' }),
    })
    assert.equal(ed2AcquireRes.status, 200, `Expected editor2 lock acquire 200, got ${ed2AcquireRes.status}`)
    const ed2AcqJson = await ed2AcquireRes.json()
    assert.equal(ed2AcqJson.acquired, true)

    try {
      await gTab.triggerPageShow(true)
      await waitFor(
        () => gTab.els['ocs-mode-badge'].textContent === 'Copy-only (Lock lost)',
        () =>
          `Test G2 contended bfcache copy-only (badge=${gTab.els['ocs-mode-badge'].textContent}, status=${gTab.els['ocs-status'].textContent})`
      )
      assert.equal(gTab.els['ocs-save-as-copy'].checked, true)
      assert.equal(gTab.els['ocs-save-as-copy'].disabled, true)

      gTab.dispatchFromFrame({ type: 'ocs:dirty', dirty: true })
      await gTab.els['ocs-save-btn'].click()
      gTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-bfcache-copy',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: v2DxfBytes,
      })
      const gCopyAck = await waitFor(
        () => gTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-bfcache-copy'),
        'Test G2 bfcache contended copy save ack'
      )
      assert.equal(gCopyAck.ok, true)
      createdCopiesToDelete.push(gCopyAck.name)
      assert.match(gCopyAck.name, /^CAD\/viewport_associations \([^)]+\)\.dxf$/)
    } finally {
      await editor2Client
        .fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/release`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            requesttoken: editor2Client.requestToken,
          },
          body: JSON.stringify({ token: ed2AcqJson.token }),
        })
        .then((r) => r.arrayBuffer())
        .catch(() => {})
    }
    await gTab.triggerPageHide()
    gTab.destroy()
    gTab = null
    pass('Test G: bfcache pagehide/pageshow recovery and contended copy-only fallback passed')

    // Test H: Large-drawing warning gate + deferred iframe load + outer Ctrl+S shortcut isolation
    // + save-request error/watchdog recovery
    const baseHSsr = await adminClient.getEditorSsr(dxfId)
    const hSsr = {
      ...baseHSsr,
      deferredSrc: true,
      dataset: { ...baseHSsr.dataset, warnSizeBytes: '1024' },
    }
    hTab = await mountEditorHost({
      client: adminClient,
      ssr: hSsr,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
    })
    assert.equal(hTab.els['ocs-size-modal'].hidden, false, 'Large-file warning modal must start visible')
    assert.equal(hTab.els['ocs-editor-frame'].src, '', 'Iframe src must stay deferred until user confirms')
    assert.equal(hTab.fetchHistory.length, 0, 'Must not acquire lock or download WebDAV before confirmation')
    assert.match(hTab.els['ocs-size-message'].textContent, /\bKB\b|\bMB\b/)

    await hTab.els['ocs-size-continue-btn'].click()
    assert.equal(hTab.els['ocs-size-modal'].hidden, true, 'Large-file warning modal must hide on Open drawing')
    assert.equal(
      hTab.els['ocs-editor-frame'].src,
      hSsr.dataset.frameUrl,
      'Iframe src must load frameUrl after user confirms'
    )

    hTab.dispatchFromFrame({ type: 'ocs:ready', version: '2026.45' })
    const hOpenMsg = await waitFor(
      () => hTab.outboundMessages.find((m) => m.type === 'ocs:open'),
      'Test H ocs:open after large-file confirm'
    )
    assert.equal(hOpenMsg.buffer.byteLength, Number(baseHSsr.dataset.fileSize))
    hTab.dispatchFromFrame({ type: 'ocs:loaded', name: hOpenMsg.name, readOnly: false })
    assert.equal(hTab.els['ocs-status'].textContent, 'Ready')
    assert(hTab.els['ocs-editor-frame'].focusCalled >= 1, 'Expected iframe focus() after ocs:loaded')

    const preventedCtrlS = hTab.dispatchWindowKeyDown({ key: 's', ctrlKey: true })
    assert.equal(preventedCtrlS, true, 'Expected outer Ctrl+S to prevent browser Save Page dialog')
    assert.equal(
      hTab.outboundMessages.filter((m) => m.type === 'ocs:request-save').length,
      1,
      'Expected outer Ctrl+S to forward ocs:request-save to frame'
    )

    // Reset requestSaveInFlight on read_only error so Save does not wedge
    hTab.dispatchFromFrame({
      type: 'ocs:error',
      code: 'read_only',
      message: 'Read-only session: saving is disabled.',
    })
    assert.equal(hTab.els['ocs-status'].textContent, 'View-only (saving disabled)')
    await hTab.els['ocs-save-btn'].click()
    assert.equal(
      hTab.outboundMessages.filter((m) => m.type === 'ocs:request-save').length,
      2,
      'read_only error must reset requestSaveInFlight so subsequent Save works'
    )
    await hTab.triggerPageHide()
    hTab.destroy()
    hTab = null

    // Watchdog recovery when frame silently swallows ocs:request-save (e.g. cancelled modal)
    const wdSsr = {
      ...baseHSsr,
      deferredSrc: false,
      dataset: { ...baseHSsr.dataset, saveTimeoutMs: '80' },
    }
    const wdTab = await mountEditorHost({
      client: adminClient,
      ssr: wdSsr,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
    })
    try {
      wdTab.dispatchFromFrame({ type: 'ocs:ready', version: '2026.45' })
      const wdOpen = await waitFor(
        () => wdTab.outboundMessages.find((m) => m.type === 'ocs:open'),
        'Watchdog test ocs:open'
      )
      wdTab.dispatchFromFrame({ type: 'ocs:loaded', name: wdOpen.name, readOnly: false })
      await wdTab.els['ocs-save-btn'].click()
      await wdTab.els['ocs-save-btn'].click()
      assert.equal(
        wdTab.checkBeforeUnloadBlocked(),
        true,
        'beforeunload must block while save request is pending'
      )
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(
        wdTab.checkBeforeUnloadBlocked(),
        false,
        'Save watchdog expiry must clear requestSaveInFlight and saveRequestPending'
      )
      assert.equal(wdTab.els['ocs-host-error'].hidden, true, 'Save watchdog must not open error overlay')
      assert.match(wdTab.els['ocs-status'].textContent, /^Save did not complete/)
      await wdTab.els['ocs-save-btn'].click()
      assert.equal(
        wdTab.outboundMessages.filter((m) => m.type === 'ocs:request-save').length,
        2,
        'Save must recover after save watchdog expiry'
      )
      await wdTab.triggerPageHide()
    } finally {
      wdTab.destroy()
    }

    // L5 race check: initial WebDAV GET failing (404) before acquireInitialLock resolves must immediately release lock
    const race404Ssr = { ...baseHSsr, deferredSrc: false }
    const race404Tab = await mountEditorHost({
      client: adminClient,
      ssr: race404Ssr,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
      fetchInterceptor: async ({ url, method }) => {
        if (method === 'POST' && url.includes(`/lock/${dxfId}/acquire`)) {
          await new Promise((r) => setTimeout(r, 70))
          return null
        }
        if (method === 'GET' && url.endsWith('/CAD/viewport_associations.dxf')) {
          return new Response('Not Found', { status: 404 })
        }
        return null
      },
    })
    try {
      await waitFor(
        () =>
          race404Tab.fetchHistory.some(
            (r) => r.completed && r.method === 'POST' && r.url.includes(`/lock/${dxfId}/release`)
          ),
        'Late-acquired lock release after initial 404 download failure (L5)'
      )
      const ssrAfter404Race = await editor2Client.getEditorSsr(dxfId)
      assert.equal(
        ssrAfter404Race.dataset.lockedBy,
        '',
        'File must not remain locked after failed initial download'
      )
    } finally {
      race404Tab.destroy()
    }

    // Missing ETag fallback (M3): stripping ETag from GET forces Save-as-copy without in-place PUT
    const noEtagSsr = { ...baseHSsr, deferredSrc: false }
    const noEtagTab = await mountEditorHost({
      client: adminClient,
      ssr: noEtagSsr,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
      fetchInterceptor: async ({ url, method, input, init }) => {
        if (method === 'GET' && url.endsWith('/CAD/viewport_associations.dxf')) {
          const realRes = await adminClient.fetch(input, init)
          const buf = await realRes.arrayBuffer()
          return new Response(buf, {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          })
        }
        return null
      },
    })
    try {
      noEtagTab.dispatchFromFrame({ type: 'ocs:ready', version: '2026.46' })
      const noEtagOpen = await waitFor(
        () => noEtagTab.outboundMessages.find((m) => m.type === 'ocs:open'),
        'Missing-ETag ocs:open'
      )
      assert.equal(noEtagOpen.readOnly, false)
      noEtagTab.dispatchFromFrame({ type: 'ocs:loaded', name: noEtagOpen.name, readOnly: false })
      const idxBeforeNoEtagSave = noEtagTab.fetchHistory.length
      await noEtagTab.els['ocs-save-btn'].click()
      noEtagTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-missing-etag',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: v2DxfBytes,
      })
      const noEtagAck = await waitFor(
        () => noEtagTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-missing-etag'),
        'Missing-ETag forced copy save ack'
      )
      assert.equal(noEtagAck.ok, true)
      createdCopiesToDelete.push(noEtagAck.name)
      assert.match(noEtagAck.name, /^CAD\/viewport_associations \([^)]+\)\.dxf$/)
      assert.match(noEtagTab.els['ocs-status'].textContent, /^Saved as copy \(missing ETag\): /)
      assert.equal(
        noEtagTab.fetchHistory
          .slice(idxBeforeNoEtagSave)
          .some((r) => r.method === 'PUT' && r.url.endsWith('/CAD/viewport_associations.dxf')),
        false,
        'Missing ETag session must NOT issue an in-place PUT'
      )
      await noEtagTab.triggerPageHide()
    } finally {
      noEtagTab.destroy()
    }
    pass('Test H: large-drawing gate, deferred iframe load, Ctrl+S isolation, save-watchdog, L5 lock release, and missing-ETag copy fallback passed')

    // Test I: Concurrency & conflict hardening (S2-F01, S2-F02, S2-F03, S2-F04)
    const iSsr = await adminClient.getEditorSsr(dxfId)
    const iTab = await mountEditorHost({
      client: adminClient,
      ssr: iSsr,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
    })
    try {
      iTab.dispatchFromFrame({ type: 'ocs:ready', version: '2026.48' })
      const iOpen1 = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:open'),
        'Test I initial ocs:open'
      )
      assert.equal(iOpen1.readOnly, false)
      iTab.dispatchFromFrame({ type: 'ocs:loaded', name: iOpen1.name, readOnly: false })

      // I1 (S2-F01): Out-of-order lower numeric saveId must be rejected cleanly
      await new Promise((r) => setTimeout(r, 1100))
      const newerBytes = Buffer.concat([origDxfBytes, Buffer.from('\n999\nSAVE_SEQ_10\n')])
      const staleBytes = Buffer.concat([origDxfBytes, Buffer.from('\n999\nSAVE_SEQ_09_STALE\n')])
      iTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-10',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: newerBytes,
      })
      const ack10 = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-10'),
        'Test I1 save-10 ack'
      )
      assert.equal(ack10.ok, true)

      const idxBeforeStale9 = iTab.fetchHistory.length
      iTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-9',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: staleBytes,
      })
      const ack9 = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-9'),
        'Test I1 stale save-9 rejection'
      )
      assert.equal(ack9.ok, false)
      assert.match(ack9.error || '', /superseded/i)
      assert.equal(
        iTab.fetchHistory.slice(idxBeforeStale9).some((r) => r.method === 'PUT'),
        false,
        'Stale lower saveId must NOT trigger any WebDAV PUT'
      )

      // I2 (S2-F03): Pre-PUT PROPFIND failure must fail closed with conflict modal (no blind PUT)
      const idxBeforePropfindFail = iTab.fetchHistory.length
      iTab.setFetchInterceptor(async ({ method }) => {
        if (method === 'PROPFIND') {
          return new Response('', { status: 500 })
        }
        return null
      })
      iTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-11',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: newerBytes,
      })
      await waitFor(
        () => iTab.els['ocs-conflict-modal'].hidden === false,
        'Test I2 conflict modal on pre-PUT PROPFIND failure'
      )
      assert.equal(
        iTab.fetchHistory.slice(idxBeforePropfindFail).some((r) => r.method === 'PUT'),
        false,
        'Failed pre-PUT PROPFIND must NOT issue an in-place PUT'
      )
      await iTab.els['ocs-conflict-cancel-btn'].click()
      const ack11 = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-11'),
        'Test I2 canceled conflict ack'
      )
      assert.equal(ack11.ok, false)
      iTab.setFetchInterceptor(null)

      // I3 (S2-F02): Pre-takeover ocs:save during lock takeover reload must be rejected and never overwrite server file
      const stealRes = await adminClient.fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', requesttoken: adminClient.requestToken },
        body: JSON.stringify({ tabId: 'test-i-other-tab', force: true }),
      })
      assert.equal(stealRes.status, 200)
      const stealJson = await stealRes.json()
      assert.equal(stealJson.acquired, true)

      // Heartbeat notices same-user other-tab steal -> Copy-only (Lock lost) with Take over enabled
      await iTab.fireHeartbeatTick()
      await waitFor(
        () =>
          iTab.els['ocs-mode-badge'].textContent === 'Copy-only (Lock lost)' &&
          iTab.els['ocs-takeover-btn'].hidden === false,
        'Test I3 Copy-only (Lock lost) with takeover enabled'
      )

      const serverLatestBytes = Buffer.concat([origDxfBytes, Buffer.from('\n999\nSERVER_AFTER_STEAL\n')])
      const putLatest = await adminClient.davFetch(dxfMeta.davPath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: serverLatestBytes,
      })
      assert(putLatest.ok, `Test I3 server update failed: HTTP ${putLatest.status}`)
      await putLatest.arrayBuffer()

      // Pause takeover's drawing GET so we can emit a stale pre-takeover ocs:save mid-reload
      let releaseTakeoverGet = null
      const takeoverGetStarted = new Promise((resolve) => {
        iTab.setFetchInterceptor(async ({ method, url }) => {
          if (method === 'GET' && url.includes('/remote.php/dav/files/')) {
            resolve()
            await new Promise((r) => {
              releaseTakeoverGet = r
            })
          }
          return null
        })
      })
      const opensBeforeTakeover = iTab.outboundMessages.filter((m) => m.type === 'ocs:open').length
      iTab.els['ocs-takeover-btn'].click()
      await takeoverGetStarted

      // Emit pre-takeover ocs:save while takeover reload is in flight (loaded === false)
      iTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-12',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: staleBytes,
      })
      const preTakeoverAck = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-12'),
        'Test I3 pre-takeover save rejection'
      )
      assert.equal(preTakeoverAck.ok, false)

      releaseTakeoverGet()
      iTab.setFetchInterceptor(null)
      await waitFor(
        () => iTab.outboundMessages.filter((m) => m.type === 'ocs:open').length > opensBeforeTakeover,
        'Test I3 post-takeover ocs:open'
      )
      // Still not loaded -> a late pre-takeover ocs:save before ocs:loaded must also be rejected
      iTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-13',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: staleBytes,
      })
      const preLoadedAck = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-13'),
        'Test I3 pre-loaded save rejection'
      )
      assert.equal(preLoadedAck.ok, false)

      const verifyServerRes = await adminClient.davFetch(dxfMeta.davPath)
      const verifyServerBuf = Buffer.from(await verifyServerRes.arrayBuffer())
      assert.equal(
        verifyServerBuf.equals(serverLatestBytes),
        true,
        'Pre-takeover ocs:save must NEVER overwrite post-takeover server drawing'
      )
      iTab.dispatchFromFrame({ type: 'ocs:loaded', name: 'viewport_associations.dxf', readOnly: false })

      // I4 (S2-F04): Delayed 409 heartbeat from old file must NOT clobber newly adopted copy's lock
      let releaseDelayedHb = null
      const hbStarted = new Promise((resolve) => {
        iTab.setFetchInterceptor(async ({ method, url }) => {
          if (method === 'POST' && url.includes(`/lock/${dxfId}/heartbeat`)) {
            resolve()
            await new Promise((r) => {
              releaseDelayedHb = r
            })
            return new Response(JSON.stringify({ ok: false, error: 'Lock expired' }), {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return null
        })
      })
      const hbPromise = iTab.fireHeartbeatTick()
      await hbStarted

      // While old-file heartbeat is pending, Save as copy -> adoptCopyTarget acquires lock on the new copy
      iTab.els['ocs-save-as-copy'].checked = true
      iTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-14',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: serverLatestBytes,
      })
      const adoptedCopyAck = await waitFor(
        () => iTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-14'),
        'Test I4 copy adoption ack'
      )
      assert.equal(adoptedCopyAck.ok, true)
      createdCopiesToDelete.push(adoptedCopyAck.name)
      assert.equal(iTab.els['ocs-mode-badge'].textContent, 'Editable')

      // Now deliver the delayed 409 from the OLD file's heartbeat
      releaseDelayedHb()
      await hbPromise
      iTab.setFetchInterceptor(null)
      assert.equal(
        iTab.els['ocs-mode-badge'].textContent,
        'Editable',
        'Delayed 409 heartbeat from superseded file must NOT clobber adopted copy lock'
      )
      await iTab.triggerPageHide()
    } finally {
      iTab.destroy()
    }
    pass('Test I: stale saveId rejection (S2-F01), pre-PUT PROPFIND fail-closed (S2-F03), pre-takeover save guard (S2-F02), and stale heartbeat isolation (S2-F04) passed')

    // Test J: Opus 5.5 High hardening regressions (H2, M2, L2, L3, L7)
    const jSsr = await adminClient.getEditorSsr(dxfId)
    const jTab = await mountEditorHost({
      client: adminClient,
      ssr: jSsr,
      editorHostCode,
      sessionStorageMap: new Map(),
      broadcastChannelHub: bcHub,
      fetchInterceptor: async ({ url, method, input, init }) => {
        // L7: simulate Apache mod_deflate wrapping GET ETag as W/"<etag>-gzip"
        if (method === 'GET' && url.endsWith('/CAD/viewport_associations.dxf')) {
          const realRes = await adminClient.fetch(input, init)
          const buf = await realRes.arrayBuffer()
          const rawEtag = realRes.headers.get('etag') || '"fallback"'
          const inner = rawEtag.replace(/^"|"$/g, '')
          return new Response(buf, {
            status: 200,
            headers: {
              'Content-Type': 'application/octet-stream',
              ETag: `W/"${inner}-gzip"`,
            },
          })
        }
        return null
      },
    })
    try {
      jTab.dispatchFromFrame({ type: 'ocs:ready', version: '2026.48' })
      const jOpen1 = await waitFor(
        () => jTab.outboundMessages.find((m) => m.type === 'ocs:open'),
        'Test J initial ocs:open'
      )
      assert.equal(jOpen1.readOnly, false)
      jTab.dispatchFromFrame({ type: 'ocs:loaded', name: jOpen1.name, readOnly: false })

      // L7: weak/gzip GET ETag must normalize cleanly against canonical PROPFIND ETag for in-place PUT
      await new Promise((r) => setTimeout(r, 1100))
      const jEdit1 = Buffer.concat([origDxfBytes, Buffer.from('\n999\nOPUS_L7_GZIP_ETAG\n')])
      jTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-20',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: jEdit1,
      })
      const jAck20 = await waitFor(
        () => jTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-20'),
        'Test J L7 weak/gzip ETag in-place save ack'
      )
      assert.equal(jAck20.ok, true)
      assert.equal(jAck20.name, 'CAD/viewport_associations.dxf')

      // H2: unrelated drawing tab name must be refused without touching server file
      const idxBeforeH2 = jTab.fetchHistory.length
      jTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-21',
        name: 'other_local_drawing.dxf',
        format: 'dxf',
        buffer: jEdit1,
      })
      const h2Ack = await waitFor(
        () => jTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-21'),
        'Test J H2 mismatched tab save rejection'
      )
      assert.equal(h2Ack.ok, false)
      assert.match(h2Ack.error || '', /does not match/i)
      assert.equal(
        jTab.fetchHistory.slice(idxBeforeH2).some((r) => r.method === 'PUT'),
        false,
        'Mismatched drawing name must NOT trigger WebDAV PUT (Opus H2)'
      )

      // M2: empty 0-byte and garbage non-CAD payloads must be refused
      const idxBeforeM2 = jTab.fetchHistory.length
      jTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-22',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: Buffer.alloc(0),
      })
      const m2EmptyAck = await waitFor(
        () => jTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-22'),
        'Test J M2 empty buffer rejection'
      )
      assert.equal(m2EmptyAck.ok, false)
      assert.match(m2EmptyAck.error || '', /empty or invalid/i)

      jTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-23',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: Buffer.from('<html><body>not a dxf</body></html>'),
      })
      const m2GarbageAck = await waitFor(
        () => jTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-23'),
        'Test J M2 garbage buffer rejection'
      )
      assert.equal(m2GarbageAck.ok, false)
      assert.match(m2GarbageAck.error || '', /empty or invalid/i)
      assert.equal(
        jTab.fetchHistory.slice(idxBeforeM2).some((r) => r.method === 'PUT'),
        false,
        'Empty/garbage CAD payload must NOT trigger WebDAV PUT (Opus M2)'
      )

      // L3: saveCopyCheck forced on by lockLost must restore user's unchecked preference on re-acquire
      assert.equal(jTab.els['ocs-save-as-copy'].checked, false)
      const tempSteal = await adminClient.fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', requesttoken: adminClient.requestToken },
        body: JSON.stringify({ tabId: 'test-j-l3-other', force: true }),
      })
      const tempStealJson = await tempSteal.json()
      assert.equal(tempStealJson.acquired, true)
      await jTab.fireHeartbeatTick()
      await waitFor(
        () =>
          jTab.els['ocs-mode-badge'].textContent === 'Copy-only (Lock lost)' &&
          jTab.els['ocs-save-as-copy'].checked === true,
        'Test J L3 lockLost forces save-as-copy checked'
      )
      // Release other tab's lock and recover via bfcache pageshow -> lock re-acquired, checkbox restored to false
      await adminClient
        .fetch(`/index.php/apps/opencadstudio/lock/${dxfId}/release`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', requesttoken: adminClient.requestToken },
          body: JSON.stringify({ token: tempStealJson.token }),
        })
        .then((r) => r.arrayBuffer())
      // Trigger takeover on jTab? Instead test handleLostHeartbeat(409) recovery via another expired-token cycle:
      await jTab.els['ocs-takeover-btn'].click()
      await waitFor(
        () => jTab.outboundMessages.filter((m) => m.type === 'ocs:open').length >= 2,
        'Test J L3 post-takeover ocs:open'
      )
      jTab.dispatchFromFrame({ type: 'ocs:loaded', name: 'viewport_associations.dxf', readOnly: false })
      assert.equal(
        jTab.els['ocs-save-as-copy'].checked,
        false,
        'saveCopyCheck.checked must restore to unchecked after lock recovery (Opus L3)'
      )

      // L2: repeated ocs:ready (iframe reload) must re-fetch drawing and reset highestAcceptedSaveSeq
      const opensBeforeReload = jTab.outboundMessages.filter((m) => m.type === 'ocs:open').length
      jTab.dispatchFromFrame({ type: 'ocs:ready', version: '2026.48' })
      await waitFor(
        () => jTab.outboundMessages.filter((m) => m.type === 'ocs:open').length > opensBeforeReload,
        'Test J L2 repeated ocs:ready re-pushes drawing'
      )
      jTab.dispatchFromFrame({ type: 'ocs:loaded', name: 'viewport_associations.dxf', readOnly: false })
      await new Promise((r) => setTimeout(r, 1100))
      const jEdit2 = Buffer.concat([origDxfBytes, Buffer.from('\n999\nOPUS_L2_AFTER_RELOAD\n')])
      jTab.dispatchFromFrame({
        type: 'ocs:save',
        saveId: 'save-1',
        name: 'viewport_associations.dxf',
        format: 'dxf',
        buffer: jEdit2,
      })
      const l2Ack = await waitFor(
        () => jTab.outboundMessages.find((m) => m.type === 'ocs:saved' && m.saveId === 'save-1'),
        'Test J L2 save-1 after iframe reload'
      )
      assert.equal(l2Ack.ok, true, `Expected save-1 to succeed after iframe reload, got ${JSON.stringify(l2Ack)}`)
      assert.equal(l2Ack.name, 'CAD/viewport_associations.dxf')
      await jTab.triggerPageHide()
    } finally {
      jTab.destroy()
    }
    pass('Test J: document-name binding (H2), CAD magic/empty guard (M2), iframe reload seq reset (L2), checkbox restore (L3), and weak/gzip ETag normalization (L7) passed')

    console.log('ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED')
  } finally {
    await tab1?.triggerPageHide().catch(() => {})
    await dwgTab?.triggerPageHide().catch(() => {})
    await gTab?.triggerPageHide().catch(() => {})
    await hTab?.triggerPageHide().catch(() => {})
    tab1?.destroy()
    tab2?.destroy()
    ed2Tab?.destroy()
    dwgTab?.destroy()
    gTab?.destroy()
    hTab?.destroy()
    // Restore original CAD/viewport_associations.dxf bytes and delete temporary copy artifacts
    await adminClient
      .davFetch(dxfMeta.davPath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: origDxfBytes,
      })
      .then((res) => res.arrayBuffer())
      .catch(() => {})
    for (const relPath of createdCopiesToDelete) {
      const encoded = `/remote.php/dav/files/${encodeURIComponent(NC_USER)}/${relPath
        .split('/')
        .map((s) => encodeURIComponent(s))
        .join('/')}`
      await adminClient.davFetch(encoded, { method: 'DELETE' }).catch(() => {})
    }
  }
}

main().catch((err) => {
  console.error('FAIL:', err)
  process.exit(1)
})
