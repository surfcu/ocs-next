/**
 * Nextcloud Admin Settings controller for Open CAD Studio:
 * - Configures large_file_warn_bytes and optional font_source_base_url.
 * - Downloads and removes SHA-256-verified Noto script font packs stored in IAppData.
 */
import axios from '@nextcloud/axios'

function formatSize(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${n} B`
}

function parseJsonAttr(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}

function setBanner(el, message, kind) {
  if (!el) return
  el.classList.remove('is-success', 'is-error')
  if (!message) {
    el.textContent = ''
    el.hidden = true
    return
  }
  if (kind === 'success') el.classList.add('is-success')
  if (kind === 'error') el.classList.add('is-error')
  el.textContent = message
  el.hidden = false
}

function makeSummaryItem(label, value) {
  const span = document.createElement('span')
  span.className = 'ocs-summary-item'
  const strong = document.createElement('strong')
  strong.textContent = `${label}: `
  span.appendChild(strong)
  span.appendChild(document.createTextNode(value))
  return span
}

function initAdminSettings() {
  const root = document.getElementById('ocs-admin-settings')
  if (!root || root.dataset.ocsBound === '1') return
  root.dataset.ocsBound = '1'

  const initial = parseJsonAttr(root.dataset.initial, {})
  const routes = parseJsonAttr(root.dataset.routes, {})

  const summaryEl = document.getElementById('ocs-engine-summary')
  const formEl = document.getElementById('ocs-settings-form')
  const warnInputEl = document.getElementById('ocs-warn-mib')
  const baseUrlInputEl = document.getElementById('ocs-font-base-url')
  const defaultBaseUrlEl = document.getElementById('ocs-default-base-url')
  const saveBtnEl = document.getElementById('ocs-save-config-btn')
  const configStatusEl = document.getElementById('ocs-config-status')
  const refreshBtnEl = document.getElementById('ocs-refresh-packs-btn')
  const fontsStatusEl = document.getElementById('ocs-fonts-status')
  const packsBodyEl = document.getElementById('ocs-font-packs-body')

  const state = {
    engine: initial.engine || {},
    config: initial.config || {},
    fontState: initial.fontState || { bundled: [], packs: [], summary: {} },
    busyPackId: null,
  }
  let warnInputDirty = false

  function renderSummary() {
    if (!summaryEl) return
    summaryEl.textContent = ''
    const engine = state.engine || {}
    const summary = state.fontState?.summary || {}
    const bundledCount = Array.isArray(state.fontState?.bundled) ? state.fontState.bundled.length : 0
    const commitShort = engine.ocsCommit ? String(engine.ocsCommit).slice(0, 12) : 'unknown'
    const profileLabel = engine.optLevel
      ? `opt-level=${engine.optLevel}, lto=${engine.lto || 'thin'}`
      : 'default'

    summaryEl.appendChild(makeSummaryItem('CAD Engine', `${engine.ocsRef || 'unknown'} (${commitShort})`))
    summaryEl.appendChild(makeSummaryItem('WASM Profile', profileLabel))
    summaryEl.appendChild(makeSummaryItem('Bundled Fonts', `${bundledCount} core scripts`))
    summaryEl.appendChild(
      makeSummaryItem(
        'Optional Packs',
        `${summary.installedPackCount || 0} / ${summary.totalPackCount || 0} installed (${formatSize(summary.appdataBytes || 0)} in appdata)`
      )
    )
  }

  function renderConfig() {
    if (warnInputEl && typeof state.config.largeFileWarnMib === 'number') {
      warnInputEl.value = String(state.config.largeFileWarnMib)
    }
    if (baseUrlInputEl) {
      baseUrlInputEl.value = state.config.fontSourceBaseUrl || ''
      baseUrlInputEl.placeholder = state.config.defaultBaseUrl || ''
    }
    if (defaultBaseUrlEl) {
      defaultBaseUrlEl.textContent = state.config.defaultBaseUrl || ''
    }
  }

  function renderPackTable() {
    if (!packsBodyEl) return
    packsBodyEl.textContent = ''

    const bundled = Array.isArray(state.fontState?.bundled) ? state.fontState.bundled : []
    if (bundled.length > 0) {
      const tr = document.createElement('tr')
      const tdName = document.createElement('td')
      const nameEl = document.createElement('div')
      nameEl.className = 'ocs-pack-name'
      nameEl.textContent = 'Latin & Greek (Core Bundle)'
      const descEl = document.createElement('div')
      descEl.className = 'ocs-pack-desc'
      descEl.textContent = 'English, Turkish, European languages, and Greek CAD symbols'
      tdName.appendChild(nameEl)
      tdName.appendChild(descEl)

      const tdFiles = document.createElement('td')
      const filesEl = document.createElement('div')
      filesEl.className = 'ocs-pack-files'
      filesEl.textContent = bundled.map((f) => f.file).join(', ')
      const shaEl = document.createElement('div')
      shaEl.className = 'ocs-pack-sha'
      shaEl.textContent = bundled.map((f) => `${f.file}: ${String(f.sha256 || '').slice(0, 12)}…`).join(' | ')
      tdFiles.appendChild(filesEl)
      tdFiles.appendChild(shaEl)

      const tdSize = document.createElement('td')
      tdSize.textContent = formatSize(bundled.reduce((acc, f) => acc + (Number(f.size) || 0), 0))

      const tdStatus = document.createElement('td')
      const pill = document.createElement('span')
      pill.className = 'ocs-pill is-bundled'
      pill.textContent = 'Bundled'
      tdStatus.appendChild(pill)

      const tdAction = document.createElement('td')
      tdAction.textContent = 'Always active'

      tr.append(tdName, tdFiles, tdSize, tdStatus, tdAction)
      packsBodyEl.appendChild(tr)
    }

    const packs = Array.isArray(state.fontState?.packs) ? state.fontState.packs : []
    for (const pack of packs) {
      const tr = document.createElement('tr')
      tr.dataset.packId = pack.id

      const tdName = document.createElement('td')
      const nameEl = document.createElement('div')
      nameEl.className = 'ocs-pack-name'
      nameEl.textContent = pack.name
      const descEl = document.createElement('div')
      descEl.className = 'ocs-pack-desc'
      descEl.textContent = pack.description
      tdName.appendChild(nameEl)
      tdName.appendChild(descEl)

      const tdFiles = document.createElement('td')
      const files = Array.isArray(pack.files) ? pack.files : []
      const filesEl = document.createElement('div')
      filesEl.className = 'ocs-pack-files'
      filesEl.textContent = files.map((f) => f.file).join(', ')
      const shaEl = document.createElement('div')
      shaEl.className = 'ocs-pack-sha'
      shaEl.textContent = `sha256: ${files.map((f) => `${String(f.sha256 || '').slice(0, 12)}…`).join(', ')}`
      tdFiles.appendChild(filesEl)
      tdFiles.appendChild(shaEl)

      const tdSize = document.createElement('td')
      tdSize.textContent = formatSize(pack.totalSize)

      const tdStatus = document.createElement('td')
      const pill = document.createElement('span')
      if (pack.bundled) {
        pill.className = 'ocs-pill is-bundled'
        pill.textContent = 'Bundled'
      } else if (pack.installed) {
        pill.className = 'ocs-pill is-installed'
        pill.textContent = 'Installed in appdata'
      } else {
        pill.className = 'ocs-pill is-missing'
        pill.textContent = 'Not installed'
      }
      tdStatus.appendChild(pill)

      const tdAction = document.createElement('td')
      if (pack.bundled) {
        tdAction.textContent = 'Always active'
      } else {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = pack.installed ? 'ocs-pack-action-btn' : 'primary ocs-pack-action-btn'
        const isBusyThis = state.busyPackId === pack.id
        btn.disabled = Boolean(state.busyPackId)
        if (isBusyThis) {
          btn.textContent = pack.installed ? 'Removing…' : 'Downloading & verifying…'
        } else {
          btn.textContent = pack.installed ? 'Remove' : 'Download & verify'
        }
        btn.addEventListener('click', () => {
          if (pack.installed) {
            void handlePackAction(pack.id, 'remove')
          } else {
            void handlePackAction(pack.id, 'install')
          }
        })
        tdAction.appendChild(btn)
      }

      tr.append(tdName, tdFiles, tdSize, tdStatus, tdAction)
      packsBodyEl.appendChild(tr)
    }
  }

  async function refreshPacks() {
    if (!routes.listUrl) return
    if (refreshBtnEl) refreshBtnEl.disabled = true
    try {
      const res = await axios.get(routes.listUrl)
      if (res?.data && Array.isArray(res.data.packs)) {
        state.fontState = res.data
        renderSummary()
        renderPackTable()
      }
    } catch (err) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to refresh font packs.'
      setBanner(fontsStatusEl, msg, 'error')
    } finally {
      if (refreshBtnEl) refreshBtnEl.disabled = false
    }
  }

  async function handlePackAction(packId, action) {
    if (state.busyPackId) return
    const template = action === 'remove' ? routes.removeUrlTemplate : routes.installUrlTemplate
    if (!template) return

    const url = template.replace('__OCS_PACK__', encodeURIComponent(packId))
    state.busyPackId = packId
    setBanner(
      fontsStatusEl,
      action === 'remove'
        ? `Removing ${packId} font pack from appdata…`
        : `Downloading and verifying ${packId} font pack…`,
      'info'
    )
    renderPackTable()

    try {
      const res = await axios.post(url, {})
      if (res?.data && Array.isArray(res.data.packs)) {
        state.fontState = res.data
      }
      setBanner(
        fontsStatusEl,
        action === 'remove'
          ? `Removed ${packId} font pack from appdata.`
          : `Installed and verified ${packId} font pack (SHA-256 OK).`,
        'success'
      )
    } catch (err) {
      const data = err?.response?.data
      const code = data?.errorCode ? ` (${data.errorCode})` : ''
      const msg = data?.error || err?.message || `Failed to ${action} ${packId} font pack.`
      setBanner(fontsStatusEl, `${msg}${code}`, 'error')
    } finally {
      state.busyPackId = null
      renderSummary()
      renderPackTable()
    }
  }

  if (warnInputEl) {
    const markWarnDirty = () => {
      warnInputDirty = true
    }
    warnInputEl.addEventListener('input', markWarnDirty)
    warnInputEl.addEventListener('change', markWarnDirty)
  }

  if (formEl) {
    formEl.addEventListener('submit', async (event) => {
      event.preventDefault()
      if (!routes.saveConfigUrl) return
      if (saveBtnEl) saveBtnEl.disabled = true
      setBanner(configStatusEl, 'Saving settings…', 'info')
      try {
        const payload = {
          fontSourceBaseUrl: baseUrlInputEl ? String(baseUrlInputEl.value).trim() : '',
        }
        if (warnInputDirty || !state.config?.largeFileWarnSubMib) {
          payload.largeFileWarnMib = warnInputEl ? String(warnInputEl.value).trim() : '20'
        }
        const res = await axios.post(routes.saveConfigUrl, payload)
        if (res?.data?.ok) {
          warnInputDirty = false
          state.config = {
            largeFileWarnBytes: res.data.largeFileWarnBytes,
            largeFileWarnMib: res.data.largeFileWarnMib,
            largeFileWarnSubMib: Boolean(res.data.largeFileWarnSubMib),
            fontSourceBaseUrl: res.data.fontSourceBaseUrl,
            defaultBaseUrl: res.data.defaultBaseUrl,
          }
          renderConfig()
          setBanner(configStatusEl, 'Settings saved.', 'success')
        }
      } catch (err) {
        const msg = err?.response?.data?.error || err?.message || 'Failed to save settings.'
        setBanner(configStatusEl, msg, 'error')
      } finally {
        if (saveBtnEl) saveBtnEl.disabled = false
      }
    })
  }

  if (refreshBtnEl) {
    refreshBtnEl.addEventListener('click', () => {
      setBanner(fontsStatusEl, '', 'info')
      void refreshPacks()
    })
  }

  renderSummary()
  renderConfig()
  renderPackTable()
  if (state.fontState?.catalogError) {
    setBanner(fontsStatusEl, state.fontState.catalogError, 'error')
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initAdminSettings)
} else {
  initAdminSettings()
}
