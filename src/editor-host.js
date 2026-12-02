/**
 * Outer Nextcloud host bridge (editor.php).
 * - Fetches drawing bytes via WebDAV GET and records ETag (falling back to copy-save if ETag is absent).
 * - Transfers ArrayBuffer into the isolated Open CAD Studio iframe via postMessage.
 * - Surfaces clear host error overlays for WebDAV, WebGL2/WASM, and corrupt drawing failures.
 * - Writes saves (Phase 2+) via mandatory If-Match WebDAV PUT or collision-safe Save as copy.
 */
import axios from '@nextcloud/axios'
import { getRequestToken } from '@nextcloud/auth'
import { generateRemoteUrl, generateUrl } from '@nextcloud/router'

function encodeDavPath(relativePath) {
  return relativePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function buildCopyPath(relativePath, attempt = 1, overrideExt = null) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const suffix = attempt > 1 ? `-${attempt}` : ''
  const slash = relativePath.lastIndexOf('/')
  const dot = relativePath.lastIndexOf('.')
  const hasExt = dot > slash + 1
  const rawStem = hasExt ? relativePath.slice(0, dot) : relativePath
  const origExt = hasExt ? relativePath.slice(dot) : ''
  const cleanStem = rawStem.replace(/ \(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?\)$/, '')
  const finalExt = overrideExt ? `.${String(overrideExt).replace(/^\./, '')}` : origExt
  return `${cleanStem} (${stamp}${suffix})${finalExt}`
}

function extractExtension(name) {
  const dot = (name || '').lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

function extractBasename(name) {
  const s = String(name || '').trim()
  if (!s) return ''
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return idx === -1 ? s : s.slice(idx + 1)
}

function stripExtension(name) {
  const dot = (name || '').lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name || ''
}

function normalizeEtagForCompare(etag) {
  if (typeof etag !== 'string') return ''
  let s = etag.trim()
  if (s.startsWith('W/') || s.startsWith('w/')) {
    s = s.slice(2).trim()
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1)
  }
  return s.replace(/-(?:gzip|br)$/i, '')
}

function isValidCadPayload(buffer, format) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) return false
  const bytes = new Uint8Array(buffer)
  if (format === 'dwg') {
    if (bytes.byteLength < 6) return false
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5])
    return /^AC10\d\d$/.test(magic)
  }
  if (format === 'dxf') {
    if (bytes.byteLength >= 22) {
      let binHeader = ''
      for (let i = 0; i < 22; i++) binHeader += String.fromCharCode(bytes[i])
      if (binHeader === 'AutoCAD Binary DXF\r\n\x1a\0') return true
    }
    const headLen = Math.min(bytes.byteLength, 4096)
    let head = ''
    for (let i = 0; i < headLen; i++) {
      if (bytes[i] === 0) return false
      head += String.fromCharCode(bytes[i])
    }
    if (/(?:^|\r?\n)\s*(?:0\r?\n\s*(?:SECTION|EOF)|999\r?\n)/i.test(head)) return true
    const tailStart = Math.max(0, bytes.byteLength - 1024)
    let tail = ''
    for (let i = tailStart; i < bytes.byteLength; i++) {
      tail += String.fromCharCode(bytes[i])
    }
    return /(?:^|\r?\n)\s*0\r?\n\s*EOF(?:\r?\n|\s|$)/i.test(tail)
  }
  return false
}

const LOCK_TIMEOUT_MS = 15000
const PROPFIND_TIMEOUT_MS = 30000
const TRANSFER_TIMEOUT_MS = 180000

function formatByteSize(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

const XML_ENTITY_MAP = {
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  amp: '&',
}

function unescapeXmlEntities(value) {
  return String(value).replace(/&(quot|apos|lt|gt|amp);/g, (_, name) => XML_ENTITY_MAP[name])
}

function mintRandomTabId() {
  try {
    const bytes = new Uint8Array(12)
    window.crypto.getRandomValues(bytes)
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  }
}

function getInitialStoredTabId() {
  const key = 'ocs_editor_tab_id'
  try {
    const existing = window.sessionStorage.getItem(key)
    if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
      return { id: existing, fromStorage: true }
    }
    const id = mintRandomTabId()
    window.sessionStorage.setItem(key, id)
    return { id, fromStorage: false }
  } catch {
    return { id: mintRandomTabId(), fromStorage: false }
  }
}

async function computeSha256Hex(buffer) {
  try {
    const subtle = window.crypto?.subtle
    if (
      !subtle ||
      typeof subtle.digest !== 'function' ||
      !(buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer))
    ) {
      return null
    }
    const view =
      buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer)
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    const digest = await subtle.digest('SHA-256', view)
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

async function fetchPropfindMeta(url) {
  try {
    const res = await axios.request({
      method: 'PROPFIND',
      url,
      timeout: PROPFIND_TIMEOUT_MS,
      headers: {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      data: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getetag/><d:getcontentlength/><oc:fileid/><oc:checksums/></d:prop></d:propfind>',
      responseType: 'text',
    })
    const xml = typeof res.data === 'string' ? res.data : ''
    const etagMatch = xml.match(
      /<(?:[a-zA-Z0-9_-]+:)?getetag\b[^>]*>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?getetag>/i
    )
    const sizeMatch = xml.match(
      /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>([0-9]+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i
    )
    const idMatch = xml.match(
      /<(?:[a-zA-Z0-9_-]+:)?fileid\b[^>]*>([0-9]+)<\/(?:[a-zA-Z0-9_-]+:)?fileid>/i
    )
    const checksumList = []
    const checksumRe =
      /<(?:[a-zA-Z0-9_-]+:)?checksum\b[^>]*>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?checksum>/gi
    let csMatch
    while ((csMatch = checksumRe.exec(xml)) !== null) {
      const cleaned = unescapeXmlEntities(csMatch[1].trim())
      if (cleaned) checksumList.push(cleaned)
    }
    checksumList.sort()
    return {
      ok: true,
      etag: etagMatch ? unescapeXmlEntities(etagMatch[1].trim()) : null,
      size: sizeMatch ? Number(sizeMatch[1]) : null,
      fileId: idMatch ? Number(idMatch[1]) : null,
      checksums: checksumList.length > 0 ? checksumList.join(' ') : null,
    }
  } catch {
    return { ok: false, etag: null, size: null, fileId: null, checksums: null }
  }
}

const ERROR_TITLES = {
  webgl2_unsupported: 'WebGL2 unavailable',
  wasm_unsupported: 'WebAssembly unsupported',
  bundle_missing: 'Editor bundle missing',
  wasm_init_failed: 'Failed to initialize editor',
  gpu_init_failed: 'Graphics initialization failed',
  open_failed: 'Unable to open drawing',
  save_failed: 'Failed to export drawing',
  host_save_failed: 'Save failed',
  ready_timeout: 'Editor took too long to start',
  load_timeout: 'Drawing took too long to open',
}

document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('ocs-host-root')
  if (!root) return

  const originalFileId = Number(root.dataset.fileId || 0) || null
  let activeFileId = originalFileId
  const originalFileName = root.dataset.fileName || 'drawing.dxf'
  let activeFileName = originalFileName
  const originalRelativePath = root.dataset.relativePath || originalFileName
  let activeRelativePath = originalRelativePath
  const userId = root.dataset.userId || ''
  const canWrite = root.dataset.canWrite === '1'
  const viewOnly = root.dataset.viewOnly !== '0'
  const initialFileSize = Math.max(0, Number(root.dataset.fileSize || 0) || 0)
  const rawWarnSize = root.dataset.warnSizeBytes
  const warnSizeBytes =
    rawWarnSize !== undefined &&
    rawWarnSize !== '' &&
    Number.isFinite(Number(rawWarnSize)) &&
    Number(rawWarnSize) >= 0
      ? Number(rawWarnSize)
      : 20971520
  let lockedBy = root.dataset.lockedBy || ''
  let effectiveReadOnly = viewOnly || !canWrite || Boolean(lockedBy)
  let activeExt = extractExtension(originalFileName)
  let editingOriginalDwg = activeExt === 'dwg'
  let lockLost = false
  let lockLostSameUser = false
  let lockToken = null
  let lockHeartbeatTimer = null
  let lockReady = effectiveReadOnly
  let canTakeOverLock = false
  let takeOverInFlight = false
  let lockReacquireInFlight = false
  let lostHeartbeatInFlight = null
  let lockStateEpoch = 0
  let initialDownloadFailed = false
  let viewOnlyDirty = false
  let pageHidden = false
  let lockExpiresAtMs = 0
  let consecutiveHeartbeatFailures = 0
  const initialTab = getInitialStoredTabId()
  let tabId = initialTab.id
  let tabIdResolved = !initialTab.fromStorage
  let tabIdProbePromise = null
  let claimChannelActive = false
  let activeProbeId = null
  let claimChannel = null
  try {
    if (typeof BroadcastChannel === 'function') {
      claimChannel = new BroadcastChannel('ocs_editor_tab_claim')
      claimChannel.addEventListener('message', (event) => {
        const msg = event?.data
        if (!claimChannelActive || !msg || msg.type !== 'who-owns') return
        if (msg.tabId === tabId && msg.probeId && msg.probeId !== activeProbeId) {
          claimChannel.postMessage({ type: 'i-own', tabId, probeId: msg.probeId })
        }
      })
    }
  } catch {
    claimChannel = null
  }

  function ensureUniqueTabId() {
    if (tabIdResolved) {
      claimChannelActive = true
      return Promise.resolve(tabId)
    }
    if (tabIdProbePromise) {
      return tabIdProbePromise
    }
    if (!claimChannel) {
      tabIdResolved = true
      claimChannelActive = true
      return Promise.resolve(tabId)
    }

    const queriedId = tabId
    const probeId = mintRandomTabId()
    activeProbeId = probeId

    tabIdProbePromise = new Promise((resolve) => {
      let settled = false
      const finish = (claimedByOther) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        window.clearTimeout(retryTimer)
        claimChannel.removeEventListener('message', onReply)
        activeProbeId = null
        if (claimedByOther) {
          tabId = mintRandomTabId()
          try {
            window.sessionStorage.setItem('ocs_editor_tab_id', tabId)
          } catch {
            // non-fatal
          }
        }
        tabIdResolved = true
        claimChannelActive = true
        resolve(tabId)
      }
      const onReply = (event) => {
        const msg = event?.data
        if (
          msg &&
          msg.type === 'i-own' &&
          msg.tabId === queriedId &&
          msg.probeId === probeId
        ) {
          finish(true)
        }
      }
      claimChannel.addEventListener('message', onReply)
      const retryTimer = window.setTimeout(() => {
        if (settled) return
        try {
          claimChannel.postMessage({ type: 'who-owns', tabId: queriedId, probeId })
        } catch {
          // ignore retry error
        }
      }, 40)
      const timer = window.setTimeout(() => finish(false), 120)
      try {
        claimChannel.postMessage({ type: 'who-owns', tabId: queriedId, probeId })
      } catch {
        finish(false)
      }
    })
    return tabIdProbePromise
  }

  const frame = document.getElementById('ocs-editor-frame')
  const toolbarEl = document.getElementById('ocs-toolbar')
  const filenameEl = document.getElementById('ocs-filename')
  const modeBadge = document.getElementById('ocs-mode-badge')
  const statusEl = document.getElementById('ocs-status')
  const takeOverBtn = document.getElementById('ocs-takeover-btn')
  const saveCopyWrap = document.getElementById('ocs-save-copy-wrap')
  const saveDxfBtn = document.getElementById('ocs-save-dxf-btn')
  const saveBtn = document.getElementById('ocs-save-btn')
  const saveCopyCheck = document.getElementById('ocs-save-as-copy')
  const saveCopyLabel = document.getElementById('ocs-save-copy-label')

  const hostErrorEl = document.getElementById('ocs-host-error')
  const hostErrorTitleEl = document.getElementById('ocs-host-error-title')
  const hostErrorMsgEl = document.getElementById('ocs-host-error-message')
  const hostErrorCodeEl = document.getElementById('ocs-host-error-code')
  const retryBtn = document.getElementById('ocs-error-retry-btn')
  const dismissBtn = document.getElementById('ocs-error-dismiss-btn')

  const conflictModal = document.getElementById('ocs-conflict-modal')
  const conflictTitleEl = document.getElementById('ocs-conflict-title')
  const conflictMessageEl = document.getElementById('ocs-conflict-message')
  const conflictSaveCopyBtn = document.getElementById('ocs-conflict-save-copy-btn')
  const conflictCancelBtn = document.getElementById('ocs-conflict-cancel-btn')

  const sizeModal = document.getElementById('ocs-size-modal')
  const sizeMessageEl = document.getElementById('ocs-size-message')
  const sizeContinueBtn = document.getElementById('ocs-size-continue-btn')
  const sizeCancelLink = document.getElementById('ocs-size-cancel-link')

  function setBackgroundInert(isInert) {
    if (toolbarEl) toolbarEl.inert = Boolean(isInert)
    if (frame) frame.inert = Boolean(isInert)
  }

  function trapModalTab(event, candidates) {
    if (event?.key !== 'Tab') return
    const focusables = candidates.filter((el) => el && !el.hidden && !el.disabled)
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (event.shiftKey) {
      if (document.activeElement === first || !focusables.includes(document.activeElement)) {
        event.preventDefault()
        last.focus?.()
      }
    } else if (document.activeElement === last || !focusables.includes(document.activeElement)) {
      event.preventDefault()
      first.focus?.()
    }
  }

  let currentEtag = null
  let currentSize = null
  let currentChecksums = null
  let pendingOpenBuffer = null
  let frameReady = false
  let loaded = false
  let isDirty = false
  let readyWatchdog = null
  let openWatchdog = null
  let saveWatchdog = null
  let requestSaveInFlight = false
  let saveRequestPending = false
  let pendingSaveFormat = null
  let saveQueueRunning = false
  let pendingSaveQueue = []
  let documentEpoch = 0
  let highestAcceptedSaveSeq = 0
  let userSaveCopyPreference = false
  let lockLostForcedCopy = false
  const knownSessionNames = new Set()
  const customSaveTimeoutMs = Number(root.dataset.saveTimeoutMs || 0)

  function registerSessionName(fileName) {
    const base = extractBasename(fileName).toLowerCase()
    if (!base) return
    knownSessionNames.add(base)
    if (extractExtension(base) === 'dwg') {
      knownSessionNames.add(`${stripExtension(base)}.dxf`)
    }
  }
  registerSessionName(originalFileName)

  if (saveCopyCheck) {
    saveCopyCheck.addEventListener('change', () => {
      if (!saveCopyCheck.disabled) {
        userSaveCopyPreference = Boolean(saveCopyCheck.checked)
      }
    })
  }

  function parseSaveSeq(saveId) {
    if (typeof saveId === 'number' && Number.isSafeInteger(saveId) && saveId > 0) {
      return saveId
    }
    if (typeof saveId !== 'string') return null
    const match = /^(?:save-)?(\d+)$/.exec(saveId.trim())
    if (!match) return null
    const seq = Number(match[1])
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null
  }

  function discardPendingSaves(reason) {
    const dropped = pendingSaveQueue
    pendingSaveQueue = []
    for (const batch of dropped) {
      finishSaveIds(batch.saveIds, false, { error: reason })
    }
  }

  const davBase = `${generateRemoteUrl('dav')}/files/${encodeURIComponent(userId)}`

  function refreshModeUi() {
    if (filenameEl) {
      filenameEl.textContent = activeFileName
      filenameEl.title = activeFileName
    }
    if (modeBadge) {
      modeBadge.classList.remove('is-editable', 'is-locked')
      if (effectiveReadOnly) {
        modeBadge.textContent = lockedBy ? `View-only (Locked by ${lockedBy})` : 'View-only'
        if (lockedBy) modeBadge.classList.add('is-locked')
      } else if (lockLost) {
        modeBadge.textContent = 'Copy-only (Lock lost)'
        modeBadge.classList.add('is-locked')
      } else {
        modeBadge.textContent = 'Editable'
        modeBadge.classList.add('is-editable')
      }
    }
    if (effectiveReadOnly) {
      if (takeOverBtn) {
        takeOverBtn.hidden = !canTakeOverLock
        takeOverBtn.disabled = !canTakeOverLock || takeOverInFlight
      }
      if (saveCopyWrap) saveCopyWrap.hidden = true
      if (saveCopyCheck) {
        saveCopyCheck.checked = false
        saveCopyCheck.disabled = true
      }
      if (saveDxfBtn) {
        saveDxfBtn.hidden = true
        saveDxfBtn.disabled = true
      }
      if (saveBtn) {
        saveBtn.hidden = true
        saveBtn.disabled = true
      }
      return
    }
    canTakeOverLock = Boolean(lockLost && lockLostSameUser && canWrite)
    if (takeOverBtn) {
      takeOverBtn.hidden = !canTakeOverLock
      takeOverBtn.disabled = !canTakeOverLock || takeOverInFlight
    }
    if (saveCopyWrap) saveCopyWrap.hidden = false
    if (saveCopyCheck) {
      if (editingOriginalDwg) {
        saveCopyCheck.checked = true
        saveCopyCheck.disabled = true
        if (saveCopyLabel) {
          saveCopyLabel.textContent = 'Save as copy (required for original .dwg)'
        }
      } else if (lockLost) {
        lockLostForcedCopy = true
        saveCopyCheck.checked = true
        saveCopyCheck.disabled = true
        if (saveCopyLabel) {
          saveCopyLabel.textContent = 'Save as copy (edit lock lost)'
        }
      } else {
        saveCopyCheck.disabled = false
        if (lockLostForcedCopy) {
          saveCopyCheck.checked = userSaveCopyPreference
          lockLostForcedCopy = false
        }
        if (saveCopyLabel) {
          saveCopyLabel.textContent = activeExt === 'dwg' ? 'Save as new copy' : 'Save as copy'
        }
      }
    }
    if (saveDxfBtn) {
      const showDxfCopy = activeExt === 'dwg'
      saveDxfBtn.hidden = !showDxfCopy
      saveDxfBtn.disabled = !showDxfCopy || !loaded || saveQueueRunning || lockReacquireInFlight
    }
    if (saveBtn) {
      saveBtn.hidden = false
      saveBtn.disabled = !loaded || saveQueueRunning || lockReacquireInFlight
    }
  }

  refreshModeUi()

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

  function clearSaveWatchdog() {
    if (saveWatchdog !== null) {
      window.clearTimeout(saveWatchdog)
      saveWatchdog = null
    }
  }

  function armSaveWatchdog() {
    clearSaveWatchdog()
    const sizeBytes = Math.max(currentSize || 0, initialFileSize)
    const timeoutMs =
      Number.isFinite(customSaveTimeoutMs) && customSaveTimeoutMs > 0
        ? customSaveTimeoutMs
        : Math.min(120000, Math.max(20000, 20000 + Math.ceil(sizeBytes / (1024 * 1024)) * 1000))
    saveWatchdog = window.setTimeout(() => {
      saveWatchdog = null
      if (!requestSaveInFlight) return
      requestSaveInFlight = false
      saveRequestPending = false
      pendingSaveFormat = null
      refreshModeUi()
      if (statusEl) {
        statusEl.textContent =
          'Save did not complete — finish any active editor prompt and try Save again'
      }
    }, timeoutMs)
  }

  function armOpenWatchdog() {
    clearOpenWatchdog()
    const sizeBytes = Math.max(currentSize || 0, initialFileSize)
    const timeoutMs = Math.min(
      180000,
      Math.max(30000, 30000 + Math.ceil(sizeBytes / (1024 * 1024)) * 1500)
    )
    openWatchdog = window.setTimeout(() => {
      if (hostErrorEl?.hidden) {
        showHostError({
          title: ERROR_TITLES.load_timeout,
          message: 'Open CAD Studio did not finish opening and rendering this drawing in time.',
          code: 'load_timeout',
          canRetry: true,
        })
      }
    }, timeoutMs)
  }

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

  function clearHeartbeat() {
    if (lockHeartbeatTimer !== null) {
      window.clearInterval(lockHeartbeatTimer)
      lockHeartbeatTimer = null
    }
  }

  function recordAcquiredLock(data) {
    lockStateEpoch += 1
    lockToken = data.token
    const expiresAtSec = Number(data?.expiresAt || 0)
    const ttlSec = Number(data?.ttlSeconds || 900)
    lockExpiresAtMs = expiresAtSec > 0 ? expiresAtSec * 1000 : Date.now() + ttlSec * 1000
    consecutiveHeartbeatFailures = 0
  }

  function clearActiveLockState() {
    lockStateEpoch += 1
    clearHeartbeat()
    lockToken = null
    lockExpiresAtMs = 0
    consecutiveHeartbeatFailures = 0
  }

  async function releaseLockById(fileIdToRelease, tokenToRelease) {
    if (!fileIdToRelease || !tokenToRelease) return
    try {
      await axios.post(
        generateUrl('/apps/opencadstudio/lock/{fileId}/release', { fileId: fileIdToRelease }),
        { token: tokenToRelease },
        { timeout: LOCK_TIMEOUT_MS }
      )
    } catch {
      // Best effort
    }
  }

  function releaseLockKeepalive() {
    pageHidden = true
    claimChannelActive = false
    const fileIdToRelease = activeFileId
    const token = lockToken
    clearActiveLockState()
    if (!fileIdToRelease || !token) return
    const csrf = typeof getRequestToken === 'function' ? getRequestToken() : null
    if (!csrf || typeof window.fetch !== 'function') return
    const url = generateUrl('/apps/opencadstudio/lock/{fileId}/release', {
      fileId: fileIdToRelease,
    })
    window
      .fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          requesttoken: csrf,
        },
        body: JSON.stringify({ token }),
      })
      .catch(() => {})
  }

  function formatContentionLabel(data) {
    if (data?.sameUserOtherTab) return 'another tab'
    return data?.holderDisplayName || data?.holderUid || 'another user'
  }

  function handleLostHeartbeat(httpStatus, data) {
    if (lostHeartbeatInFlight) {
      return lostHeartbeatInFlight
    }
    lostHeartbeatInFlight = runLostHeartbeat(httpStatus, data).finally(() => {
      lostHeartbeatInFlight = null
    })
    return lostHeartbeatInFlight
  }

  async function runLostHeartbeat(httpStatus, data) {
    clearActiveLockState()
    const targetFileId = activeFileId
    const epochAtStart = lockStateEpoch
    if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
      lockLost = true
      lockLostSameUser = false
      refreshModeUi()
      if (statusEl) {
        statusEl.textContent =
          httpStatus === 404
            ? 'Drawing removed on server — saves will create a copy'
            : 'Write access lost — saves will create a copy'
      }
      return
    }

    let contendSameUser = Boolean(data?.sameUserOtherTab)
    const davUrl = `${davBase}/${encodeDavPath(activeRelativePath)}`
    const latestMeta = await fetchPropfindMeta(davUrl)
    if (pageHidden || activeFileId !== targetFileId || lockStateEpoch !== epochAtStart) {
      return
    }
    const etagMatches = Boolean(
      latestMeta.ok &&
        latestMeta.etag &&
        currentEtag &&
        normalizeEtagForCompare(latestMeta.etag) === normalizeEtagForCompare(currentEtag)
    )
    const sizeMatches =
      currentSize === null ||
      (latestMeta.ok && (latestMeta.size === null || latestMeta.size === currentSize))
    const checksumsMatch =
      !currentChecksums || (latestMeta.ok && latestMeta.checksums === currentChecksums)

    // Only attempt re-acquire on TTL expiry / bfcache restore (409) when the server file is unchanged.
    if (httpStatus === 409 && etagMatches && sizeMatches && checksumsMatch && targetFileId) {
      try {
        const res = await axios.post(
          generateUrl('/apps/opencadstudio/lock/{fileId}/acquire', { fileId: targetFileId }),
          { tabId },
          { timeout: LOCK_TIMEOUT_MS }
        )
        if (res.data?.acquired && res.data?.token) {
          if (pageHidden || activeFileId !== targetFileId || lockStateEpoch !== epochAtStart) {
            await releaseLockById(targetFileId, res.data.token)
            return
          }
          const recheckMeta = await fetchPropfindMeta(davUrl)
          if (pageHidden || activeFileId !== targetFileId || lockStateEpoch !== epochAtStart) {
            await releaseLockById(targetFileId, res.data.token)
            return
          }
          const recheckSizeOk =
            currentSize === null ||
            (recheckMeta.ok && (recheckMeta.size === null || recheckMeta.size === currentSize))
          const recheckChecksumsOk =
            !currentChecksums || (recheckMeta.ok && recheckMeta.checksums === currentChecksums)
          if (
            recheckMeta.ok &&
            recheckMeta.etag &&
            currentEtag &&
            normalizeEtagForCompare(recheckMeta.etag) === normalizeEtagForCompare(currentEtag) &&
            recheckSizeOk &&
            recheckChecksumsOk
          ) {
            recordAcquiredLock(res.data)
            lockLost = false
            lockLostSameUser = false
            lockedBy = ''
            startHeartbeat(res.data.heartbeatSeconds)
            refreshModeUi()
            return
          }
          await releaseLockById(targetFileId, res.data.token)
        } else if (res.data) {
          lockedBy = formatContentionLabel(res.data)
          contendSameUser = Boolean(res.data.sameUserOtherTab)
        }
      } catch (err) {
        if (err?.response?.status === 423) {
          lockedBy = formatContentionLabel(err.response.data)
          contendSameUser = Boolean(err.response.data?.sameUserOtherTab)
        }
      }
    } else if (httpStatus === 423) {
      lockedBy = formatContentionLabel(data)
      contendSameUser = Boolean(data?.sameUserOtherTab)
    }

    if (pageHidden || activeFileId !== targetFileId || lockStateEpoch !== epochAtStart) {
      return
    }
    lockLost = true
    lockLostSameUser = contendSameUser
    refreshModeUi()
    if (statusEl) {
      statusEl.textContent = lockedBy
        ? `Edit lock held by ${lockedBy} — saves will create a copy`
        : 'Edit lock expired — saves will create a copy'
    }
  }

  function startHeartbeat(heartbeatSeconds = 180) {
    clearHeartbeat()
    if (!activeFileId || !lockToken || effectiveReadOnly || pageHidden) return
    const intervalMs = Math.max(15000, Number(heartbeatSeconds || 180) * 1000)
    lockHeartbeatTimer = window.setInterval(async () => {
      if (!activeFileId || !lockToken || effectiveReadOnly || pageHidden) {
        clearHeartbeat()
        return
      }
      const reqFileId = activeFileId
      const reqToken = lockToken
      const reqEpoch = lockStateEpoch
      const isStaleHeartbeat = () =>
        pageHidden ||
        effectiveReadOnly ||
        activeFileId !== reqFileId ||
        lockToken !== reqToken ||
        lockStateEpoch !== reqEpoch
      try {
        const res = await axios.post(
          generateUrl('/apps/opencadstudio/lock/{fileId}/heartbeat', { fileId: reqFileId }),
          { token: reqToken },
          { timeout: LOCK_TIMEOUT_MS }
        )
        if (isStaleHeartbeat()) return
        if (!res.data?.ok) {
          await handleLostHeartbeat(409, res.data)
          return
        }
        consecutiveHeartbeatFailures = 0
        const expiresAtSec = Number(res.data.expiresAt || 0)
        if (expiresAtSec > 0) {
          lockExpiresAtMs = expiresAtSec * 1000
        }
      } catch (err) {
        if (isStaleHeartbeat()) return
        const status = err?.response?.status
        if (status === 409 || status === 423 || status === 401 || status === 403 || status === 404) {
          await handleLostHeartbeat(status, err.response?.data)
          return
        }
        consecutiveHeartbeatFailures += 1
        if (
          consecutiveHeartbeatFailures >= 3 ||
          (lockExpiresAtMs > 0 && Date.now() + 60000 >= lockExpiresAtMs)
        ) {
          await handleLostHeartbeat(409, null)
        }
      }
    }, intervalMs)
  }

  async function acquireInitialLock() {
    await ensureUniqueTabId()
    if (effectiveReadOnly || !activeFileId || editingOriginalDwg) {
      lockReady = true
      refreshModeUi()
      tryPushDrawing()
      return
    }
    try {
      const res = await axios.post(
        generateUrl('/apps/opencadstudio/lock/{fileId}/acquire', { fileId: activeFileId }),
        { tabId },
        { timeout: LOCK_TIMEOUT_MS }
      )
      if (res.data?.acquired && res.data?.token) {
        if (initialDownloadFailed || pageHidden) {
          await releaseLockById(activeFileId, res.data.token)
          return
        }
        recordAcquiredLock(res.data)
        canTakeOverLock = false
        startHeartbeat(res.data.heartbeatSeconds)
      } else {
        effectiveReadOnly = true
        lockedBy = formatContentionLabel(res.data)
        canTakeOverLock = Boolean(canWrite && !viewOnly && res.data?.sameUserOtherTab)
      }
    } catch (err) {
      const status = err?.response?.status
      if (status === 423) {
        effectiveReadOnly = true
        lockedBy = formatContentionLabel(err.response?.data)
        canTakeOverLock = Boolean(canWrite && !viewOnly && err.response?.data?.sameUserOtherTab)
      } else if (status === 403 || status === 404) {
        effectiveReadOnly = true
        canTakeOverLock = false
      } else {
        effectiveReadOnly = true
        canTakeOverLock = false
        if (statusEl) {
          statusEl.textContent = 'Could not acquire edit lock — opened read-only'
        }
      }
    } finally {
      lockReady = true
      refreshModeUi()
      tryPushDrawing()
    }
  }

  async function takeOverLock() {
    if (!canTakeOverLock || !activeFileId || takeOverInFlight) return
    if (
      (viewOnlyDirty || isDirty) &&
      typeof window.confirm === 'function' &&
      !window.confirm(
        'Taking over editing will reload the latest drawing from Nextcloud and discard unsaved changes in this tab. Continue?'
      )
    ) {
      return
    }
    takeOverInFlight = true
    refreshModeUi()
    if (statusEl) statusEl.textContent = 'Taking over edit lock…'
    try {
      const res = await axios.post(
        generateUrl('/apps/opencadstudio/lock/{fileId}/acquire', { fileId: activeFileId }),
        { tabId, force: true },
        { timeout: LOCK_TIMEOUT_MS }
      )
      if (res.data?.acquired && res.data?.token) {
        documentEpoch += 1
        discardPendingSaves('Canceled by lock takeover')
        recordAcquiredLock(res.data)
        canTakeOverLock = false
        lockedBy = ''
        lockLost = false
        lockLostSameUser = false
        effectiveReadOnly = false
        loaded = false
        isDirty = false
        viewOnlyDirty = false
        initialDownloadFailed = false
        requestSaveInFlight = false
        saveRequestPending = false
        pendingSaveFormat = null
        clearSaveWatchdog()
        lockReady = true
        startHeartbeat(res.data.heartbeatSeconds)
        refreshModeUi()
        await fetchDrawing()
        return
      }
      lockedBy = formatContentionLabel(res.data)
      canTakeOverLock = Boolean(canWrite && !viewOnly && res.data?.sameUserOtherTab)
      if (statusEl) {
        statusEl.textContent = lockedBy ? `Still locked by ${lockedBy}` : 'Could not take over edit lock'
      }
    } catch (err) {
      const status = err?.response?.status
      if (status === 423) {
        lockedBy = formatContentionLabel(err.response?.data)
        canTakeOverLock = Boolean(canWrite && !viewOnly && err.response?.data?.sameUserOtherTab)
        if (statusEl) statusEl.textContent = `Edit lock held by ${lockedBy}`
      } else if (status === 403 || status === 404) {
        canTakeOverLock = false
        if (statusEl) {
          statusEl.textContent =
            status === 404
              ? 'Drawing not found on server'
              : 'You do not have permission to edit this drawing'
        }
      } else if (statusEl) {
        statusEl.textContent = 'Network error while taking over edit lock'
      }
    } finally {
      takeOverInFlight = false
      refreshModeUi()
    }
  }

  async function handlePageShow(event) {
    if (!event?.persisted && !pageHidden) return
    pageHidden = false
    claimChannelActive = true
    if (lostHeartbeatInFlight) {
      await lostHeartbeatInFlight
    }
    if (
      effectiveReadOnly ||
      editingOriginalDwg ||
      lockLost ||
      lockReacquireInFlight ||
      !activeFileId ||
      lockToken
    ) {
      return
    }
    lockReacquireInFlight = true
    refreshModeUi()
    if (statusEl) statusEl.textContent = 'Reconnecting edit lock…'
    try {
      await handleLostHeartbeat(409, null)
      if (!lockLost && loaded && statusEl) {
        statusEl.textContent = 'Ready'
      }
    } finally {
      lockReacquireInFlight = false
      refreshModeUi()
    }
  }

  async function acquireAdoptedLock(newFileId) {
    if (effectiveReadOnly || !newFileId) return
    try {
      const res = await axios.post(
        generateUrl('/apps/opencadstudio/lock/{fileId}/acquire', { fileId: newFileId }),
        { tabId },
        { timeout: LOCK_TIMEOUT_MS }
      )
      if (res.data?.acquired && res.data?.token) {
        recordAcquiredLock(res.data)
        lockLost = false
        lockLostSameUser = false
        startHeartbeat(res.data.heartbeatSeconds)
      } else {
        lockLost = true
        lockLostSameUser = Boolean(res.data?.sameUserOtherTab)
        lockedBy = formatContentionLabel(res.data)
      }
    } catch {
      lockLost = true
    } finally {
      refreshModeUi()
    }
  }

  function tryPushDrawing() {
    if (!frameReady || !pendingOpenBuffer) return
    if (!lockReady) {
      if (statusEl) statusEl.textContent = 'Acquiring edit lock…'
      return
    }
    const buf = pendingOpenBuffer
    pendingOpenBuffer = null
    if (statusEl) statusEl.textContent = 'Parsing drawing…'
    armOpenWatchdog()
    postToFrame(
      'ocs:open',
      { name: activeFileName, buffer: buf, readOnly: effectiveReadOnly },
      [buf]
    )
  }

  async function fetchDrawing() {
    try {
      const url = `${davBase}/${encodeDavPath(activeRelativePath)}`
      const res = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: TRANSFER_TIMEOUT_MS,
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
      const etag = res.headers?.etag || null
      const downloadedSize = res.data instanceof ArrayBuffer ? res.data.byteLength : null
      const meta = await fetchPropfindMeta(url)
      if (!activeFileId && meta.fileId) {
        activeFileId = meta.fileId
      }
      initialDownloadFailed = false
      // Prefer canonical WebDAV PROPFIND ETag when it matches GET (handles Apache mod_deflate -gzip / W/ wrappers)
      // while preserving null when GET intentionally omitted ETag (missing-ETag copy fallback).
      currentEtag =
        etag &&
        meta.ok &&
        meta.etag &&
        normalizeEtagForCompare(meta.etag) === normalizeEtagForCompare(etag)
          ? meta.etag
          : etag
      currentSize = downloadedSize
      currentChecksums =
        meta.ok && (meta.size === null || downloadedSize === null || meta.size === downloadedSize)
          ? meta.checksums
          : null
      pendingOpenBuffer = res.data
      if (statusEl && !frameReady) {
        statusEl.textContent = 'Initializing CAD engine…'
      }
      tryPushDrawing()
    } catch (err) {
      if (!loaded) {
        initialDownloadFailed = true
      }
      clearReadyWatchdog()
      if (activeFileId && lockToken) {
        const token = lockToken
        clearActiveLockState()
        releaseLockById(activeFileId, token)
      }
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

  async function putCopySafely(basePath, buffer, overrideExt = null) {
    const sha = await computeSha256Hex(buffer)
    for (let attempt = 1; attempt <= 10; attempt++) {
      const copyPath = buildCopyPath(basePath, attempt, overrideExt)
      const copyUrl = `${davBase}/${encodeDavPath(copyPath)}`
      try {
        const res = await axios.put(copyUrl, buffer, {
          timeout: TRANSFER_TIMEOUT_MS,
          headers: {
            'Content-Type': 'application/octet-stream',
            'If-None-Match': '*',
            ...(sha ? { 'OC-Checksum': `SHA256:${sha}` } : {}),
          },
        })
        let etag = res.headers?.etag || null
        const meta = await fetchPropfindMeta(copyUrl)
        if (!etag && meta.ok && meta.size === buffer.byteLength) {
          etag = meta.etag
        }
        return {
          copyPath,
          etag,
          fileId: meta.fileId,
          size: meta.size ?? buffer.byteLength,
          checksums:
            meta.ok && meta.size === buffer.byteLength
              ? meta.checksums || (sha ? `SHA256:${sha}` : null)
              : null,
        }
      } catch (err) {
        if (err?.response?.status === 412 && attempt < 10) {
          continue
        }
        throw err
      }
    }
    throw new Error('Could not find an unused copy filename')
  }

  async function adoptCopyTarget({ copyPath, etag, fileId, size, checksums }) {
    const oldFileId = activeFileId
    const oldToken = lockToken
    const nextName = copyPath.split('/').pop() || copyPath

    activeRelativePath = copyPath
    activeFileName = nextName
    activeExt = extractExtension(nextName) || activeExt
    registerSessionName(nextName)
    currentEtag = etag || null
    currentSize = Number.isFinite(size) ? size : null
    currentChecksums = checksums || null
    editingOriginalDwg = false
    lockLost = false
    lockLostSameUser = false
    lockedBy = ''
    userSaveCopyPreference = false
    lockLostForcedCopy = false
    if (saveCopyCheck) saveCopyCheck.checked = false

    try {
      document.title = `${activeFileName} — Open CAD Studio`
    } catch {
      // ignore
    }

    if (fileId && Number.isFinite(fileId)) {
      activeFileId = fileId
      try {
        const nextUrl = generateUrl('/apps/opencadstudio/edit/{fileId}', { fileId })
        window.history.replaceState(null, '', nextUrl)
      } catch {
        // non-fatal
      }
    } else {
      activeFileId = null
    }

    if (oldFileId && oldToken && oldFileId !== activeFileId) {
      clearActiveLockState()
      await releaseLockById(oldFileId, oldToken)
    }

    refreshModeUi()
    if (activeFileId && !effectiveReadOnly && activeFileId !== oldFileId) {
      await acquireAdoptedLock(activeFileId)
    }
  }

  function promptConflictResolution({ status }) {
    if (!conflictModal || !conflictSaveCopyBtn || !conflictCancelBtn) {
      return Promise.resolve(false)
    }
    const previousActive = document.activeElement || null
    if (conflictTitleEl) {
      conflictTitleEl.textContent =
        status === 423 ? 'File locked on server' : 'File modified on server'
    }
    if (conflictMessageEl) {
      conflictMessageEl.textContent =
        status === 423
          ? 'This drawing is currently locked on the server. Save your edits as a separate copy so nothing is overwritten.'
          : 'This drawing changed in Nextcloud since you opened it. Save your edits as a separate copy so nothing is overwritten.'
    }
    setBackgroundInert(true)
    conflictModal.hidden = false
    conflictSaveCopyBtn.focus()

    return new Promise((resolve) => {
      const cleanup = (result) => {
        conflictModal.hidden = true
        setBackgroundInert(false)
        conflictSaveCopyBtn.removeEventListener('click', onCopy)
        conflictCancelBtn.removeEventListener('click', onCancel)
        window.removeEventListener('keydown', onKeyDown)
        previousActive?.focus?.()
        resolve(result)
      }
      const onCopy = () => cleanup(true)
      const onCancel = () => cleanup(false)
      const onKeyDown = (e) => {
        trapModalTab(e, [conflictSaveCopyBtn, conflictCancelBtn])
        if (e.key === 'Escape') {
          e.preventDefault()
          cleanup(false)
        }
      }
      conflictSaveCopyBtn.addEventListener('click', onCopy)
      conflictCancelBtn.addEventListener('click', onCancel)
      window.addEventListener('keydown', onKeyDown)
    })
  }

  function finishSaveIds(saveIds, ok, payload) {
    for (const saveId of saveIds) {
      postToFrame('ocs:saved', { ok, saveId, ...payload })
    }
  }

  async function verifyLockBeforePut() {
    if (lostHeartbeatInFlight) {
      await lostHeartbeatInFlight
    }
    if (!activeFileId || !lockToken || effectiveReadOnly || lockLost || pageHidden) return false
    const reqFileId = activeFileId
    const reqToken = lockToken
    const reqEpoch = lockStateEpoch
    const isStaleCheck = () =>
      pageHidden ||
      effectiveReadOnly ||
      activeFileId !== reqFileId ||
      lockToken !== reqToken ||
      lockStateEpoch !== reqEpoch
    try {
      const res = await axios.post(
        generateUrl('/apps/opencadstudio/lock/{fileId}/heartbeat', { fileId: reqFileId }),
        { token: reqToken },
        { timeout: LOCK_TIMEOUT_MS }
      )
      if (pageHidden || effectiveReadOnly || activeFileId !== reqFileId) return false
      if (isStaleCheck()) {
        if (lostHeartbeatInFlight) {
          await lostHeartbeatInFlight
          return !lockLost && !effectiveReadOnly && !pageHidden && activeFileId === reqFileId && Boolean(lockToken)
        }
        return false
      }
      if (!res.data?.ok) {
        await handleLostHeartbeat(409, res.data)
        return !lockLost && !effectiveReadOnly && !pageHidden && activeFileId === reqFileId && Boolean(lockToken)
      }
      consecutiveHeartbeatFailures = 0
      const expiresAtSec = Number(res.data.expiresAt || 0)
      if (expiresAtSec > 0) {
        lockExpiresAtMs = expiresAtSec * 1000
      }
      return !lockLost && !isStaleCheck()
    } catch (err) {
      if (pageHidden || effectiveReadOnly || activeFileId !== reqFileId) return false
      if (isStaleCheck()) {
        if (lostHeartbeatInFlight) {
          await lostHeartbeatInFlight
          return !lockLost && !effectiveReadOnly && !pageHidden && activeFileId === reqFileId && Boolean(lockToken)
        }
        return false
      }
      const status = err?.response?.status
      if (status === 401 || status === 403 || status === 404 || status === 409 || status === 423) {
        await handleLostHeartbeat(status, err.response?.data)
        return !lockLost && !effectiveReadOnly && !pageHidden && activeFileId === reqFileId && Boolean(lockToken)
      }
      if (lockExpiresAtMs > 0 && Date.now() >= lockExpiresAtMs) {
        await handleLostHeartbeat(409, null)
        return !lockLost && !effectiveReadOnly && !pageHidden && activeFileId === reqFileId && Boolean(lockToken)
      }
      return !lockLost && !isStaleCheck()
    }
  }

  async function executeSerializedSave(buffer, saveIds, saveFormat, batchDocEpoch) {
    if (batchDocEpoch !== documentEpoch) {
      finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
      return
    }
    if (effectiveReadOnly) {
      if (statusEl) statusEl.textContent = 'View-only — edits cannot be saved'
      finishSaveIds(saveIds, false, { error: 'Read-only session' })
      return
    }
    if (lostHeartbeatInFlight) {
      await lostHeartbeatInFlight
    }
    if (batchDocEpoch !== documentEpoch) {
      finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
      return
    }
    const crossFormatCopy = Boolean(saveFormat && saveFormat !== activeExt)
    let lockVerified = true
    if (
      !crossFormatCopy &&
      !saveCopyCheck?.checked &&
      !editingOriginalDwg &&
      !lockLost &&
      activeFileId &&
      lockToken &&
      currentEtag &&
      currentSize !== null
    ) {
      lockVerified = await verifyLockBeforePut()
    }
    if (batchDocEpoch !== documentEpoch) {
      finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
      return
    }
    const missingLock = !activeFileId || !lockToken || !lockVerified
    const missingMeta = !currentEtag || currentSize === null
    const forceCopy =
      crossFormatCopy ||
      Boolean(saveCopyCheck?.checked) ||
      editingOriginalDwg ||
      lockLost ||
      missingLock ||
      missingMeta
    const wasMissingEtag =
      !crossFormatCopy &&
      !saveCopyCheck?.checked &&
      !editingOriginalDwg &&
      !lockLost &&
      !missingLock &&
      missingMeta
    if (statusEl) statusEl.textContent = 'Saving…'

    try {
      if (forceCopy) {
        const adopted = await putCopySafely(
          activeRelativePath,
          buffer,
          crossFormatCopy ? saveFormat : null
        )
        if (batchDocEpoch !== documentEpoch) {
          finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
          return
        }
        await adoptCopyTarget(adopted)
        if (statusEl) {
          statusEl.textContent = wasMissingEtag
            ? `Saved as copy (missing ETag): ${adopted.copyPath}`
            : `Saved copy: ${adopted.copyPath}`
        }
        finishSaveIds(saveIds, true, { name: adopted.copyPath })
        return
      }

      const url = `${davBase}/${encodeDavPath(activeRelativePath)}`
      const sha = await computeSha256Hex(buffer)
      const headers = {
        'Content-Type': 'application/octet-stream',
        'If-Match': currentEtag,
        ...(sha ? { 'OC-Checksum': `SHA256:${sha}` } : {}),
      }
      try {
        const preMeta = await fetchPropfindMeta(url)
        if (batchDocEpoch !== documentEpoch) {
          finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
          return
        }
        if (
          !preMeta.ok ||
          !preMeta.etag ||
          normalizeEtagForCompare(preMeta.etag) !== normalizeEtagForCompare(currentEtag) ||
          (preMeta.size !== null && preMeta.size !== currentSize) ||
          (currentChecksums && preMeta.checksums !== currentChecksums)
        ) {
          const conflictErr = new Error('File changed on server')
          conflictErr.response = { status: 412 }
          throw conflictErr
        }
        const res = await axios.put(url, buffer, { headers, timeout: TRANSFER_TIMEOUT_MS })
        if (batchDocEpoch !== documentEpoch) {
          finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
          return
        }
        if (res.headers?.etag) {
          currentEtag = res.headers.etag
          currentChecksums = sha ? `SHA256:${sha}` : null
        } else {
          const meta = await fetchPropfindMeta(url)
          if (meta.ok && meta.size === buffer.byteLength) {
            currentEtag = meta.etag
            currentChecksums = meta.checksums || (sha ? `SHA256:${sha}` : null)
          } else {
            currentEtag = null
            currentChecksums = null
          }
        }
        currentSize = buffer.byteLength
        if (statusEl) statusEl.textContent = 'Saved'
        finishSaveIds(saveIds, true, { name: activeRelativePath })
      } catch (err) {
        if (batchDocEpoch !== documentEpoch) {
          finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
          return
        }
        const httpStatus = err?.response?.status
        if (httpStatus === 412 || httpStatus === 423) {
          const shouldCopy = await promptConflictResolution({ status: httpStatus })
          if (batchDocEpoch !== documentEpoch) {
            finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
            return
          }
          if (!shouldCopy) {
            isDirty = true
            if (statusEl) statusEl.textContent = 'Save canceled — conflict unresolved'
            finishSaveIds(saveIds, false, { error: 'Save canceled by user' })
            return
          }
          const adopted = await putCopySafely(activeRelativePath, buffer)
          if (batchDocEpoch !== documentEpoch) {
            finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
            return
          }
          await adoptCopyTarget(adopted)
          if (statusEl) {
            statusEl.textContent = `Conflict resolved — saved as copy: ${adopted.copyPath}`
          }
          finishSaveIds(saveIds, true, { name: adopted.copyPath })
          return
        }
        throw err
      }
    } catch (err) {
      if (batchDocEpoch !== documentEpoch) {
        finishSaveIds(saveIds, false, { error: 'Canceled by lock takeover' })
        return
      }
      isDirty = true
      const message = err?.response?.status
        ? `HTTP ${err.response.status}: ${err?.message || 'Save failed'}`
        : err?.message || 'Save failed'
      if (statusEl) statusEl.textContent = `Save failed: ${message}`
      finishSaveIds(saveIds, false, { error: message })
    }
  }

  async function drainSaveQueue() {
    if (saveQueueRunning) return
    saveQueueRunning = true
    refreshModeUi()
    try {
      while (pendingSaveQueue.length > 0) {
        const batch = pendingSaveQueue.shift()
        await executeSerializedSave(batch.buffer, batch.saveIds, batch.format, batch.documentEpoch)
      }
    } finally {
      saveQueueRunning = false
      refreshModeUi()
      if (saveRequestPending && !effectiveReadOnly && loaded && !requestSaveInFlight && !takeOverInFlight) {
        const fmt = pendingSaveFormat
        saveRequestPending = false
        pendingSaveFormat = null
        requestSaveFromFrame(fmt)
      }
    }
  }

  function requestSaveFromFrame(explicitFormat = null) {
    if (effectiveReadOnly || !loaded || takeOverInFlight) return
    if (saveQueueRunning || requestSaveInFlight) {
      saveRequestPending = true
      if (explicitFormat) {
        pendingSaveFormat = explicitFormat
      }
      return
    }
    requestSaveInFlight = true
    armSaveWatchdog()
    if (statusEl) {
      statusEl.textContent = explicitFormat === 'dxf' ? 'Preparing .dxf copy…' : 'Preparing save…'
    }
    // Never pass `format` on normal saves: upstream patch uses format:None guard for web_save_in_flight.
    if (explicitFormat) {
      postToFrame('ocs:request-save', { format: explicitFormat })
    } else {
      postToFrame('ocs:request-save')
    }
  }

  function enqueueSavePayload(buffer, saveId, format, batchDocEpoch) {
    const tail = pendingSaveQueue[pendingSaveQueue.length - 1]
    if (tail && tail.format === format && tail.documentEpoch === batchDocEpoch) {
      tail.buffer = buffer
      tail.saveIds.push(saveId)
    } else {
      pendingSaveQueue.push({ buffer, saveIds: [saveId], format, documentEpoch: batchDocEpoch })
    }
    drainSaveQueue()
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
      case 'ocs:ready': {
        const wasAlreadyReady = frameReady
        frameReady = true
        highestAcceptedSaveSeq = 0
        clearReadyWatchdog()
        if (wasAlreadyReady) {
          documentEpoch += 1
          discardPendingSaves('Editor iframe reloaded')
          loaded = false
          requestSaveInFlight = false
          saveRequestPending = false
          pendingSaveFormat = null
          clearSaveWatchdog()
          refreshModeUi()
          if (pendingOpenBuffer) {
            tryPushDrawing()
          } else if (loadStarted) {
            fetchDrawing()
          }
        } else {
          tryPushDrawing()
        }
        break
      }
      case 'ocs:loaded':
        if (!loaded && typeof data.name === 'string' && data.name.trim()) {
          registerSessionName(data.name)
        }
        loaded = true
        clearOpenWatchdog()
        clearHostError()
        refreshModeUi()
        if (statusEl) {
          if (effectiveReadOnly) {
            statusEl.textContent = lockedBy ? `View-only — locked by ${lockedBy}` : 'View-only'
          } else if (lockLost) {
            statusEl.textContent = 'Edit lock lost — saves will create a copy'
          } else {
            statusEl.textContent = 'Ready'
          }
        }
        if (
          (!hostErrorEl || hostErrorEl.hidden) &&
          (!conflictModal || conflictModal.hidden) &&
          (!sizeModal || sizeModal.hidden)
        ) {
          frame?.focus?.()
        }
        break
      case 'ocs:dirty':
        if (effectiveReadOnly) {
          viewOnlyDirty = Boolean(data.dirty)
          if (data.dirty && statusEl) {
            statusEl.textContent = 'View-only — edits cannot be saved'
          }
        } else {
          isDirty = Boolean(data.dirty)
        }
        break
      case 'ocs:save': {
        requestSaveInFlight = false
        clearSaveWatchdog()
        if (effectiveReadOnly) {
          if (statusEl) statusEl.textContent = 'View-only — edits cannot be saved'
          postToFrame('ocs:saved', { ok: false, saveId: data.saveId, error: 'Read-only session' })
          break
        }
        if (!loaded || takeOverInFlight) {
          if (statusEl) statusEl.textContent = 'Drawing is reloading — try saving again'
          postToFrame('ocs:saved', {
            ok: false,
            saveId: data.saveId,
            error: 'Drawing is reloading after lock takeover',
          })
          break
        }
        const saveSeq = parseSaveSeq(data.saveId)
        if (saveSeq !== null && saveSeq < highestAcceptedSaveSeq) {
          postToFrame('ocs:saved', {
            ok: false,
            saveId: data.saveId,
            error: 'Superseded by a newer save',
          })
          break
        }
        const expectedFmt = activeExt === 'dwg' ? 'dwg' : 'dxf'
        const payloadBase = extractBasename(data.name)
        const payloadExt = extractExtension(payloadBase)
        const formatValid = data.format === 'dxf' || data.format === 'dwg'
        const extConsistent = !payloadExt || payloadExt === data.format
        const formatMatches =
          extConsistent && (activeExt === 'dwg' ? formatValid : data.format === expectedFmt)
        if (!formatValid || !formatMatches) {
          const msg = `Refused save: expected ${expectedFmt} payload.`
          if (statusEl) statusEl.textContent = msg
          postToFrame('ocs:saved', { ok: false, saveId: data.saveId, error: msg })
          break
        }
        if (payloadBase && !knownSessionNames.has(payloadBase.toLowerCase())) {
          const msg = `Refused save: active editor tab (${payloadBase}) does not match ${activeFileName}.`
          if (statusEl) statusEl.textContent = msg
          postToFrame('ocs:saved', { ok: false, saveId: data.saveId, error: msg })
          break
        }
        if (!isValidCadPayload(data.buffer, data.format)) {
          const msg = `Refused save: empty or invalid ${data.format.toUpperCase()} payload.`
          if (statusEl) statusEl.textContent = msg
          postToFrame('ocs:saved', { ok: false, saveId: data.saveId, error: msg })
          break
        }
        if (saveSeq !== null) {
          highestAcceptedSaveSeq = saveSeq
        }
        enqueueSavePayload(data.buffer, data.saveId, data.format, documentEpoch)
        break
      }
      case 'ocs:error': {
        const code = data.code || 'editor_error'
        const msg = data.message || 'An error occurred inside Open CAD Studio.'
        if (code !== 'host_save_failed' && (requestSaveInFlight || saveRequestPending)) {
          requestSaveInFlight = false
          saveRequestPending = false
          pendingSaveFormat = null
          clearSaveWatchdog()
          refreshModeUi()
        } else if (code === 'save_failed') {
          refreshModeUi()
        }
        if (code === 'read_only') {
          if (statusEl) statusEl.textContent = 'View-only (saving disabled)'
          break
        }
        if (code === 'host_save_failed') {
          if (
            statusEl &&
            (!statusEl.textContent ||
              statusEl.textContent === 'Saving…' ||
              statusEl.textContent === 'Saved' ||
              statusEl.textContent === 'Ready')
          ) {
            statusEl.textContent = `Save failed: ${msg}`
          }
          break
        }
        clearReadyWatchdog()
        clearOpenWatchdog()
        const title = ERROR_TITLES[code] || 'Editor error'
        const canRetry =
          code === 'wasm_init_failed' || code === 'gpu_init_failed' || code === 'open_failed'
        const canDismiss =
          code === 'open_failed' || code === 'save_failed' || !(code in ERROR_TITLES)
        showHostError({ title, message: msg, code, canRetry, canDismiss })
        break
      }
    }
  })

  if (takeOverBtn) {
    takeOverBtn.addEventListener('click', () => {
      takeOverLock()
    })
  }

  if (saveDxfBtn) {
    saveDxfBtn.addEventListener('click', () => {
      requestSaveFromFrame('dxf')
      frame?.focus?.()
    })
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      requestSaveFromFrame()
      frame?.focus?.()
    })
  }

  window.addEventListener('keydown', (e) => {
    const key = String(e?.key || '').toLowerCase()
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && key === 's') {
      e.preventDefault()
      const modalOpen =
        (conflictModal && !conflictModal.hidden) ||
        (sizeModal && !sizeModal.hidden) ||
        (hostErrorEl && !hostErrorEl.hidden)
      if (!modalOpen && !effectiveReadOnly && loaded) {
        requestSaveFromFrame()
        frame?.focus?.()
      }
    }
  })

  window.addEventListener('beforeunload', (e) => {
    if (
      !effectiveReadOnly &&
      (isDirty ||
        saveQueueRunning ||
        pendingSaveQueue.length > 0 ||
        requestSaveInFlight ||
        saveRequestPending)
    ) {
      e.preventDefault()
      e.returnValue = ''
    }
  })

  window.addEventListener('pagehide', releaseLockKeepalive)
  window.addEventListener('pageshow', (event) => {
    handlePageShow(event)
  })

  let loadStarted = false
  let onSizeModalKeyDown = null
  function startEditorLoad() {
    if (loadStarted) return
    loadStarted = true
    if (onSizeModalKeyDown) {
      window.removeEventListener('keydown', onSizeModalKeyDown)
      onSizeModalKeyDown = null
    }
    setBackgroundInert(false)
    if (sizeModal) sizeModal.hidden = true
    if (
      frame &&
      root.dataset.frameUrl &&
      (!frame.src || frame.src === 'about:blank' || frame.dataset?.deferredSrc === '1')
    ) {
      if (frame.dataset) delete frame.dataset.deferredSrc
      frame.src = root.dataset.frameUrl
    }
    if (statusEl) statusEl.textContent = 'Loading drawing…'
    resetReadyWatchdog()
    acquireInitialLock()
    fetchDrawing()
  }

  if (warnSizeBytes > 0 && initialFileSize >= warnSizeBytes && sizeModal && sizeContinueBtn) {
    const sizeLabel = formatByteSize(initialFileSize)
    const warnLabel = formatByteSize(warnSizeBytes)
    if (sizeMessageEl) {
      sizeMessageEl.textContent = `This drawing is ${sizeLabel} (warning threshold: ${warnLabel}). Opening it will download and parse the entire file in browser WebAssembly memory, which may take several seconds and use significant RAM.`
    }
    if (statusEl) {
      statusEl.textContent = `Large drawing (${sizeLabel}) — confirmation required`
    }
    setBackgroundInert(true)
    sizeModal.hidden = false
    sizeContinueBtn.focus()
    onSizeModalKeyDown = (e) => {
      trapModalTab(e, [sizeContinueBtn, sizeCancelLink])
    }
    window.addEventListener('keydown', onSizeModalKeyDown)
    sizeContinueBtn.addEventListener(
      'click',
      () => {
        startEditorLoad()
      },
      { once: true }
    )
  } else {
    if (sizeModal) sizeModal.hidden = true
    startEditorLoad()
  }
})
