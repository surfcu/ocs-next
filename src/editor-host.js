/**
 * Outer Nextcloud host bridge (editor.php).
 * - Fetches drawing bytes via WebDAV GET and records ETag (with PROPFIND fallback).
 * - Transfers ArrayBuffer into the isolated Open CAD Studio iframe via postMessage.
 * - Surfaces clear host error overlays for WebDAV, WebGL2/WASM, and corrupt drawing failures.
 * - Writes saves (Phase 2+) via mandatory If-Match WebDAV PUT or collision-safe Save as copy.
 */
import axios from '@nextcloud/axios'
import { generateRemoteUrl } from '@nextcloud/router'

function encodeDavPath(relativePath) {
  return relativePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function buildCopyPath(relativePath, attempt = 1) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const suffix = attempt > 1 ? `-${attempt}` : ''
  const dot = relativePath.lastIndexOf('.')
  if (dot === -1) return `${relativePath} (${stamp}${suffix})`
  return `${relativePath.slice(0, dot)} (${stamp}${suffix})${relativePath.slice(dot)}`
}

function extractExtension(name) {
  const dot = (name || '').lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

function unescapeXmlEntities(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

async function fetchPropfindEtag(url) {
  try {
    const res = await axios.request({
      method: 'PROPFIND',
      url,
      headers: {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      data: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',
      responseType: 'text',
    })
    const xml = typeof res.data === 'string' ? res.data : ''
    const match = xml.match(/<(?:[a-zA-Z0-9_-]+:)?getetag\b[^>]*>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?getetag>/i)
    return match ? unescapeXmlEntities(match[1].trim()) : null
  } catch {
    return null
  }
}

const ERROR_TITLES = {
  webgl2_unsupported: 'WebGL2 unavailable',
  wasm_unsupported: 'WebAssembly unsupported',
  bundle_missing: 'Editor bundle missing',
  wasm_init_failed: 'Failed to initialize editor',
  gpu_init_failed: 'Graphics initialization failed',
  open_failed: 'Unable to open drawing',
  ready_timeout: 'Editor took too long to start',
  load_timeout: 'Drawing took too long to open',
}

document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('ocs-host-root')
  if (!root) return

  const fileName = root.dataset.fileName || 'drawing.dxf'
  const relativePath = root.dataset.relativePath || fileName
  const userId = root.dataset.userId || ''
  const canWrite = root.dataset.canWrite === '1'
  const viewOnly = root.dataset.viewOnly !== '0'
  const effectiveReadOnly = viewOnly || !canWrite
  const expectedExt = extractExtension(fileName)
  const isDwg = expectedExt === 'dwg'

  const frame = document.getElementById('ocs-editor-frame')
  const modeBadge = document.getElementById('ocs-mode-badge')
  const statusEl = document.getElementById('ocs-status')
  const saveCopyWrap = document.getElementById('ocs-save-copy-wrap')
  const saveBtn = document.getElementById('ocs-save-btn')
  const saveCopyCheck = document.getElementById('ocs-save-as-copy')

  const hostErrorEl = document.getElementById('ocs-host-error')
  const hostErrorTitleEl = document.getElementById('ocs-host-error-title')
  const hostErrorMsgEl = document.getElementById('ocs-host-error-message')
  const hostErrorCodeEl = document.getElementById('ocs-host-error-code')
  const retryBtn = document.getElementById('ocs-error-retry-btn')
  const dismissBtn = document.getElementById('ocs-error-dismiss-btn')

  if (modeBadge) {
    modeBadge.textContent = effectiveReadOnly ? 'View-only' : 'Editable'
  }
  if (!viewOnly && canWrite) {
    if (saveCopyWrap) saveCopyWrap.hidden = false
    if (saveBtn) saveBtn.hidden = false
  }
  if (saveCopyCheck) {
    saveCopyCheck.checked = isDwg
    saveCopyCheck.disabled = effectiveReadOnly
  }

  let currentEtag = null
  let pendingOpenBuffer = null
  let frameReady = false
  let isDirty = false
  let readyWatchdog = null
  let openWatchdog = null

  const davBase = `${generateRemoteUrl('dav')}/files/${encodeURIComponent(userId)}`

  function clearHostError() {
    if (hostErrorEl) hostErrorEl.hidden = true
  }

  function showHostError({ title, message, code = '', canRetry = false, canDismiss = false }) {
    if (statusEl) statusEl.textContent = title
    if (!hostErrorEl) return
    if (hostErrorTitleEl) hostErrorTitleEl.textContent = title
    if (hostErrorMsgEl) hostErrorMsgEl.textContent = message
    if (hostErrorCodeEl) {
      hostErrorCodeEl.textContent = code ? `Error code: ${code}` : ''
      hostErrorCodeEl.hidden = !code
    }
    if (retryBtn) retryBtn.hidden = !canRetry
    if (dismissBtn) dismissBtn.hidden = !canDismiss
    hostErrorEl.hidden = false
  }

  function clearReadyWatchdog() {
    if (readyWatchdog !== null) {
      window.clearTimeout(readyWatchdog)
      readyWatchdog = null
    }
  }

  function resetReadyWatchdog() {
    clearReadyWatchdog()
    if (frameReady) return
    readyWatchdog = window.setTimeout(() => {
      if (!frameReady && hostErrorEl?.hidden) {
        showHostError({
          title: ERROR_TITLES.ready_timeout,
          message: 'Open CAD Studio WebAssembly runtime stalled before becoming ready.',
          code: 'ready_timeout',
          canRetry: true,
        })
      }
    }, 45000)
  }

  function clearOpenWatchdog() {
    if (openWatchdog !== null) {
      window.clearTimeout(openWatchdog)
      openWatchdog = null
    }
  }

  function armOpenWatchdog() {
    clearOpenWatchdog()
    openWatchdog = window.setTimeout(() => {
      if (hostErrorEl?.hidden) {
        showHostError({
          title: ERROR_TITLES.load_timeout,
          message: 'Open CAD Studio did not finish opening and rendering this drawing in time.',
          code: 'load_timeout',
          canRetry: true,
        })
      }
    }, 30000)
  }

  resetReadyWatchdog()

  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      clearHostError()
      window.location.reload()
    })
  }
  if (dismissBtn) {
    dismissBtn.addEventListener('click', clearHostError)
  }

  function postToFrame(type, payload = {}, transfer = []) {
    if (!frame || !frame.contentWindow) return
    frame.contentWindow.postMessage(
      { source: 'opencadstudio-host', type, ...payload },
      window.location.origin,
      transfer
    )
  }

  function tryPushDrawing() {
    if (!frameReady || !pendingOpenBuffer) return
    const buf = pendingOpenBuffer
    pendingOpenBuffer = null
    if (statusEl) statusEl.textContent = 'Parsing drawing…'
    armOpenWatchdog()
    postToFrame(
      'ocs:open',
      { name: fileName, buffer: buf, readOnly: effectiveReadOnly },
      [buf]
    )
  }

  async function fetchDrawing() {
    try {
      const url = `${davBase}/${encodeDavPath(relativePath)}`
      const res = await axios.get(url, {
        responseType: 'arraybuffer',
        onDownloadProgress: (evt) => {
          if (!evt || !evt.loaded || !statusEl) return
          const loadedKb = Math.round(evt.loaded / 1024)
          if (evt.total) {
            const pct = Math.min(100, Math.round((evt.loaded / evt.total) * 100))
            statusEl.textContent = `Downloading drawing… ${pct}% (${loadedKb} KB)`
          } else {
            statusEl.textContent = `Downloading drawing… (${loadedKb} KB)`
          }
        },
      })
      currentEtag = res.headers.etag || (await fetchPropfindEtag(url)) || null
      pendingOpenBuffer = res.data
      if (statusEl && !frameReady) {
        statusEl.textContent = 'Initializing CAD engine…'
      }
      tryPushDrawing()
    } catch (err) {
      clearReadyWatchdog()
      const status = err?.response?.status
      if (status === 404) {
        showHostError({
          title: 'Drawing not found',
          message: 'The requested drawing could not be found in your Nextcloud files.',
          code: 'http_404',
        })
      } else if (status === 401 || status === 403) {
        showHostError({
          title: 'Permission denied',
          message: 'You do not have permission to read this drawing.',
          code: `http_${status}`,
        })
      } else {
        showHostError({
          title: 'Failed to download drawing',
          message: err?.message || 'Network error while fetching drawing from Nextcloud.',
          code: status ? `http_${status}` : 'network_error',
          canRetry: true,
        })
      }
    }
  }

  async function putCopySafely(basePath, buffer) {
    for (let attempt = 1; attempt <= 10; attempt++) {
      const copyPath = buildCopyPath(basePath, attempt)
      const copyUrl = `${davBase}/${encodeDavPath(copyPath)}`
      try {
        await axios.put(copyUrl, buffer, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'If-None-Match': '*',
          },
        })
        return copyPath
      } catch (err) {
        if (err?.response?.status === 412 && attempt < 10) {
          continue
        }
        throw err
      }
    }
    throw new Error('Could not find an unused copy filename')
  }

  async function saveDrawing(buffer, saveId) {
    if (effectiveReadOnly) {
      postToFrame('ocs:saved', { ok: false, saveId, error: 'Read-only session' })
      return
    }
    const saveAsCopy = saveCopyCheck ? saveCopyCheck.checked : isDwg
    if (statusEl) statusEl.textContent = 'Saving…'

    try {
      if (saveAsCopy || !currentEtag) {
        const copyPath = await putCopySafely(relativePath, buffer)
        isDirty = false
        if (statusEl) {
          statusEl.textContent = !saveAsCopy && !currentEtag
            ? `Saved as copy (missing ETag): ${copyPath}`
            : `Saved copy: ${copyPath}`
        }
        postToFrame('ocs:saved', { ok: true, saveId, name: copyPath })
        return
      }

      const url = `${davBase}/${encodeDavPath(relativePath)}`
      const headers = {
        'Content-Type': 'application/octet-stream',
        'If-Match': currentEtag,
      }
      try {
        const res = await axios.put(url, buffer, { headers })
        if (res.headers.etag) {
          currentEtag = res.headers.etag
        } else {
          currentEtag = await fetchPropfindEtag(url)
        }
        isDirty = false
        if (statusEl) statusEl.textContent = 'Saved'
        postToFrame('ocs:saved', { ok: true, saveId, name: relativePath })
      } catch (err) {
        if (err?.response?.status === 412) {
          const copyPath = await putCopySafely(relativePath, buffer)
          isDirty = false
          if (statusEl) statusEl.textContent = `Conflict detected — saved safely as copy: ${copyPath}`
          postToFrame('ocs:saved', { ok: true, saveId, name: copyPath })
          return
        }
        throw err
      }
    } catch (err) {
      isDirty = true
      const message = err?.message || 'Save failed'
      if (statusEl) statusEl.textContent = `Save failed: ${message}`
      postToFrame('ocs:saved', { ok: false, saveId, error: message })
    }
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== frame?.contentWindow) {
      return
    }
    const data = event.data
    if (!data || data.source !== 'opencadstudio-embed') return

    switch (data.type) {
      case 'ocs:progress':
        resetReadyWatchdog()
        if (!frameReady && statusEl && typeof data.loaded === 'number') {
          const loadedMb = (data.loaded / (1024 * 1024)).toFixed(1)
          if (data.total > 0) {
            const pct = Math.min(100, Math.round((data.loaded / data.total) * 100))
            statusEl.textContent = `Loading CAD engine… ${pct}% (${loadedMb} MB)`
          } else {
            statusEl.textContent = `Loading CAD engine… ${loadedMb} MB`
          }
        }
        break
      case 'ocs:ready':
        frameReady = true
        clearReadyWatchdog()
        tryPushDrawing()
        break
      case 'ocs:loaded':
        clearOpenWatchdog()
        clearHostError()
        if (statusEl) statusEl.textContent = effectiveReadOnly ? 'View-only' : 'Ready'
        if (saveBtn) saveBtn.disabled = effectiveReadOnly
        break
      case 'ocs:dirty':
        if (effectiveReadOnly) {
          if (data.dirty && statusEl) {
            statusEl.textContent = 'View-only — edits cannot be saved'
          }
        } else {
          isDirty = Boolean(data.dirty)
        }
        break
      case 'ocs:save': {
        if (effectiveReadOnly) {
          postToFrame('ocs:saved', { ok: false, saveId: data.saveId, error: 'Read-only session' })
          break
        }
        const expectedFmt = isDwg ? 'dwg' : 'dxf'
        const payloadExt = extractExtension(data.name)
        const formatValid = data.format === 'dxf' || data.format === 'dwg'
        const formatMatches = data.format === expectedFmt && (!payloadExt || payloadExt === expectedExt)
        if (!(data.buffer instanceof ArrayBuffer) || !formatValid || !formatMatches) {
          const msg = `Refused save: expected ${expectedFmt} payload.`
          if (statusEl) statusEl.textContent = msg
          postToFrame('ocs:saved', { ok: false, saveId: data.saveId, error: msg })
          break
        }
        saveDrawing(data.buffer, data.saveId)
        break
      }
      case 'ocs:error': {
        const code = data.code || 'editor_error'
        const msg = data.message || 'An error occurred inside Open CAD Studio.'
        if (code === 'read_only') {
          if (statusEl) statusEl.textContent = 'View-only (saving disabled)'
          break
        }
        clearReadyWatchdog()
        clearOpenWatchdog()
        const title = ERROR_TITLES[code] || 'Editor error'
        const canRetry =
          code === 'wasm_init_failed' || code === 'gpu_init_failed' || code === 'open_failed'
        const canDismiss = code === 'open_failed' || !(code in ERROR_TITLES)
        showHostError({ title, message: msg, code, canRetry, canDismiss })
        break
      }
    }
  })

  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      if (!effectiveReadOnly) postToFrame('ocs:request-save')
    })
  }

  window.addEventListener('beforeunload', (e) => {
    if (!effectiveReadOnly && isDirty) {
      e.preventDefault()
      e.returnValue = ''
    }
  })

  fetchDrawing()
})
