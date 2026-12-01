/**
 * Isolated iframe bootstrap for Open CAD Studio WASM inside Nextcloud.
 * - Probes WebAssembly + WebGL2 before downloading the ~86.6 MiB WASM binary.
 * - Streams WASM download progress to the parent host to keep the ready watchdog accurate.
 * - Rewrites relative worker, font, and metadata JSON URLs to Nextcloud paths.
 * - Surfaces boot/WebGL2/panic diagnostics to the parent host via ocs:error.
 */
const body = document.getElementById('ocs-frame-body')
const loadingEl = document.getElementById('loading')
const loadingSubEl = document.getElementById('loading-sub')

function postToParent(type, payload = {}) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      {
        source: 'opencadstudio-embed',
        type,
        ...payload,
      },
      window.location.origin
    )
  }
}

function postError(code, message) {
  if (loadingEl) loadingEl.classList.add('is-error')
  if (loadingSubEl) {
    loadingSubEl.classList.add('error')
    loadingSubEl.textContent = message
  }
  postToParent('ocs:error', { code, message })
}

function installAssetShims(wasmBaseUrl, metaUrlTemplate, fontUrlTemplate, workerVer) {
  const NativeWorker = window.Worker
  if (typeof NativeWorker === 'function') {
    window.Worker = class OcsPatchedWorker extends NativeWorker {
      constructor(scriptURL, options) {
        let resolved = scriptURL
        const rawUrl =
          typeof scriptURL === 'string'
            ? scriptURL
            : scriptURL && typeof scriptURL.href === 'string'
              ? scriptURL.href
              : null
        if (rawUrl) {
          const clean = rawUrl.replace(/^\.\//, '')
          if (/(?:^|\/)ocs-parse-worker\.js(?:$|\?)/.test(clean)) {
            const queryIdx = clean.indexOf('?')
            const query = queryIdx >= 0 ? clean.slice(queryIdx) : ''
            const urlObj = new URL(`ocs-parse-worker.js${query}`, wasmBaseUrl)
            if (workerVer) {
              urlObj.searchParams.set('b', workerVer)
            }
            resolved = urlObj.toString()
          }
        }
        super(resolved, options)
      }
    }
  }

  const nativeFetch = window.fetch.bind(window)
  const metaFiles = new Set(['locale-labels.json', 'discussions.json', 'videos.json'])

  function resolveTarget(input) {
    if (typeof input !== 'string') return input
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) || input.startsWith('//') || input.startsWith('/')) {
      return input
    }
    const clean = input.replace(/^\.\//, '')
    const baseName = clean.split('?')[0]
    if (metaFiles.has(baseName) && metaUrlTemplate) {
      return metaUrlTemplate.replace('__OCS_META__', encodeURIComponent(baseName))
    }
    if (clean.startsWith('fonts/')) {
      const fontName = baseName.slice('fonts/'.length)
      if (fontUrlTemplate && /^[a-z0-9_]+\.ttf$/i.test(fontName)) {
        return fontUrlTemplate.replace('__OCS_FONT__', encodeURIComponent(fontName))
      }
      if (/^[a-z0-9_.-]+$/i.test(fontName) && fontName !== '.' && fontName !== '..') {
        return new URL(`fonts/${fontName}`, wasmBaseUrl).toString()
      }
      return input
    }
    return input
  }

  window.fetch = (input, init) => nativeFetch(resolveTarget(input), init)
  return nativeFetch
}

function localizeSplash() {
  window
    .fetch('locale-labels.json')
    .then((response) => (response.ok ? response.json() : null))
    .then((labels) => {
      if (!labels) return
      let saved
      try {
        saved = JSON.parse(localStorage.getItem('opencadstudio.settings'))?.settings?.language
      } catch {
        saved = undefined
      }
      const preferred = navigator.languages?.length ? navigator.languages : [navigator.language]
      const requested = typeof saved === 'string' && saved !== 'system' ? [saved, ...preferred] : preferred
      const available = Object.keys(labels)
      let locale = 'en-US'
      for (const candidate of requested) {
        try {
          const language = new Intl.Locale(candidate)
          const match =
            available.find((value) => value.toLowerCase() === language.baseName.toLowerCase()) ||
            (language.language === 'zh'
              ? language.maximize().script === 'Hant'
                ? 'zh-TW'
                : 'zh-CN'
              : available.find((value) => value.startsWith(`${language.language}-`)))
          if (match) {
            locale = match
            break
          }
        } catch {
          // Ignore malformed locale strings
        }
      }
      if (labels[locale]) {
        document.title = labels[locale].title || document.title
        document.documentElement.lang = locale
        document.documentElement.dir = locale === 'ar-SA' ? 'rtl' : 'ltr'
        if (loadingSubEl && !loadingEl?.classList.contains('is-error')) {
          loadingSubEl.textContent = labels[locale].loading || loadingSubEl.textContent
        }
      }
    })
    .catch(() => {})
}

function observeCanvasAndDiag() {
  let canvasReady = Boolean(document.querySelector('canvas'))
  const hideSplash = () => {
    canvasReady = true
    if (!loadingEl || loadingEl.classList.contains('is-error')) return
    loadingEl.classList.add('hide')
    setTimeout(() => loadingEl.remove(), 450)
  }

  let reportedDiag = false
  const checkDiag = () => {
    if (reportedDiag) return
    const diagEl = document.getElementById('ocs-err-text')
    const text = diagEl?.textContent?.trim()
    if (text) {
      reportedDiag = true
      postError('gpu_init_failed', text.split('\n')[0].slice(0, 300))
    }
  }

  if (canvasReady) {
    hideSplash()
  }

  const observer = new MutationObserver(() => {
    if (document.querySelector('canvas')) {
      hideSplash()
    }
    checkDiag()
  })
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })

  window.addEventListener('unhandledrejection', (event) => {
    const msg = event?.reason?.message || String(event?.reason || 'Unhandled async failure')
    const isFatalPanic = /RuntimeError:\s*unreachable|panicked at/i.test(msg)
    const isGpuBootError =
      !canvasReady && /\bwgpu\b|\bwebgl2?\b|shader\s+compil|requestAdapter|requestDevice/i.test(msg)
    if (isFatalPanic || isGpuBootError) {
      postError('gpu_init_failed', msg)
    }
  })
}

async function fetchWasmWithProgress(nativeFetch, wasmBgUrl) {
  const response = await nativeFetch(wasmBgUrl)
  if (!response.ok) {
    throw new Error(`Failed to fetch CAD WebAssembly (${response.status})`)
  }
  const encoding = (response.headers.get('content-encoding') || '').trim().toLowerCase()
  const rawLength = Number(response.headers.get('content-length') || 0)
  const total = !encoding || encoding === 'identity' ? rawLength : 0
  if (!response.body || typeof ReadableStream !== 'function') {
    postToParent('ocs:progress', { phase: 'wasm', loaded: total, total })
    return response
  }

  const reader = response.body.getReader()
  let loaded = 0
  let lastEmit = 0

  const emitProgress = (force = false) => {
    const now = performance.now()
    if (!force && now - lastEmit < 400) return
    lastEmit = now
    postToParent('ocs:progress', { phase: 'wasm', loaded, total })
    if (loadingSubEl && !loadingEl?.classList.contains('is-error')) {
      const loadedMb = (loaded / (1024 * 1024)).toFixed(1)
      if (total > 0) {
        const pct = Math.min(100, Math.round((loaded / total) * 100))
        loadingSubEl.textContent = `Loading CAD engine… ${pct}% (${loadedMb} MB)`
      } else {
        loadingSubEl.textContent = `Loading CAD engine… ${loadedMb} MB`
      }
    }
  }

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          emitProgress(true)
          controller.close()
          return
        }
        loaded += value.byteLength
        emitProgress(false)
        controller.enqueue(value)
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: {
      'Content-Type': response.headers.get('Content-Type') || 'application/wasm',
    },
  })
}

async function boot() {
  if (!body) return
  const { bundleMissing, wasmBase, wasmJs, wasmBg, metaUrlTemplate, fontUrlTemplate, workerVer } = body.dataset

  if (bundleMissing === '1' || !wasmBase || !wasmJs || !wasmBg) {
    postError(
      'bundle_missing',
      'Open CAD Studio WebAssembly assets are missing. Run ./spike/build-ocs-wasm.sh --install-app.'
    )
    return
  }

  if (typeof WebAssembly !== 'object') {
    postError('wasm_unsupported', 'This browser does not support WebAssembly.')
    return
  }

  const forceDisableWebgl2 =
    new URLSearchParams(window.location.search).get('disableWebgl2') === '1'
  let gl = null
  if (!forceDisableWebgl2) {
    try {
      gl = document.createElement('canvas').getContext('webgl2')
    } catch {
      gl = null
    }
  }
  if (!gl) {
    postError(
      'webgl2_unsupported',
      'WebGL2 is disabled or unavailable in this browser. Enable hardware acceleration or WebGL2 to view CAD drawings.'
    )
    return
  }
  gl.getExtension('WEBGL_lose_context')?.loseContext()
  gl = null

  const wasmBaseUrl = new URL(wasmBase, window.location.origin)
  const nativeFetch = installAssetShims(
    wasmBaseUrl,
    metaUrlTemplate || '',
    fontUrlTemplate || '',
    workerVer || ''
  )
  localizeSplash()
  observeCanvasAndDiag()

  try {
    const [bindings, wasmResponse] = await Promise.all([
      import(/* @vite-ignore */ wasmJs),
      fetchWasmWithProgress(nativeFetch, wasmBg),
    ])
    const wasm = await bindings.default({ module_or_path: wasmResponse })
    window.dispatchEvent(new CustomEvent('TrunkApplicationStarted', { detail: { wasm } }))
  } catch (err) {
    postError('wasm_init_failed', err?.message || String(err))
  }
}

boot()
