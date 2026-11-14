/**
 * Registers the "Open in Open CAD Studio" action for .dwg/.dxf files and the
 * "New DXF drawing" entry in Nextcloud Files' "+ New" menu.
 */
import {
  registerFileAction,
  FileAction,
  DefaultType,
  addNewFileMenuEntry,
  NewMenuEntryCategory,
  Permission,
  getUniqueName,
  validateFilename,
  InvalidFilenameError,
} from '@nextcloud/files'
import { getRequestToken } from '@nextcloud/auth'
import { generateUrl } from '@nextcloud/router'

const CAD_MIMES = new Set([
  'image/vnd.dwg',
  'image/x-dwg',
  'application/acad',
  'application/x-acad',
  'application/dwg',
  'application/x-dwg',
  'application/autocad_dwg',
  'image/vnd.dxf',
  'image/x-dxf',
  'application/dxf',
  'application/x-dxf',
])

const CAD_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h12v12H2V2zm1.5 1.5v9h9v-9h-9zM5 10.5L11 5l-1-1-6 5.5V10.5H5z"/></svg>'

function extractNodes(arg) {
  if (Array.isArray(arg)) return arg
  if (arg && Array.isArray(arg.nodes)) return arg.nodes
  return arg ? [arg] : []
}

function isCadNode(node) {
  if (!node || (node.type && node.type !== 'file')) return false
  if (node.mime && CAD_MIMES.has(node.mime.toLowerCase())) return true
  const lower = (node.basename || node.name || '').toLowerCase()
  return lower.endsWith('.dwg') || lower.endsWith('.dxf')
}

const definition = {
  id: 'opencadstudio-open',
  displayName: () => 'Open in Open CAD Studio',
  iconSvgInline: () => CAD_ICON_SVG,
  default: DefaultType?.DEFAULT ?? 'default',
  order: -50,
  enabled: (arg) => {
    const nodes = extractNodes(arg)
    return nodes.length === 1 && isCadNode(nodes[0])
  },
  exec: async (arg) => {
    const node = extractNodes(arg)[0]
    const fileId = node?.fileid ?? node?.id
    if (!fileId) return null
    window.location.href = generateUrl('/apps/opencadstudio/edit/{fileId}', { fileId })
    return null
  },
}

registerFileAction(typeof FileAction === 'function' ? new FileAction(definition) : definition)

function extractExistingNames(content) {
  if (!Array.isArray(content)) return []
  return content
    .map((node) => {
      if (typeof node === 'string') return node
      return node?.basename || node?.displayname || ''
    })
    .filter((name) => typeof name === 'string' && name.length > 0)
}

function validateAndNormalizeDxfName(rawValue, existingNames) {
  const trimmed = String(rawValue ?? '').trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return { error: 'Please enter a file name.', fileName: null }
  }
  if (/[/\\\x00-\x1f\x7f]/.test(trimmed)) {
    return { error: 'File name cannot contain slashes or control characters.', fileName: null }
  }
  if (/\.dwg$/i.test(trimmed)) {
    return { error: 'New drawings must use the .dxf extension.', fileName: null }
  }
  const normalized = /\.dxf$/i.test(trimmed) ? trimmed : `${trimmed}.dxf`
  if (normalized.toLocaleLowerCase() === '.dxf') {
    return { error: 'Please enter a file name.', fileName: null }
  }
  if (typeof validateFilename === 'function') {
    try {
      validateFilename(normalized)
    } catch (err) {
      if (
        (typeof InvalidFilenameError === 'function' && err instanceof InvalidFilenameError) ||
        err?.name === 'InvalidFilenameError'
      ) {
        return { error: err.message || 'Invalid file name.', fileName: null }
      }
      // Capabilities may be uninitialized outside the full Nextcloud Files shell.
    }
  }
  const normalizedLower = normalized.toLocaleLowerCase()
  if (existingNames.some((existing) => existing.toLocaleLowerCase() === normalizedLower)) {
    return { error: `A file named "${normalized}" already exists in this folder.`, fileName: null }
  }
  return { error: null, fileName: normalized }
}

function openNewDxfDialog(context, content) {
  if (typeof document === 'undefined' || !document.body) return
  const existingBackdrop = document.querySelector('.ocs-new-backdrop')
  if (existingBackdrop) {
    existingBackdrop.querySelector('.ocs-new-input')?.focus?.()
    return
  }

  const dir = context?.path || '/'
  const existingNames = extractExistingNames(content)
  const defaultName =
    typeof getUniqueName === 'function'
      ? getUniqueName('Untitled.dxf', existingNames)
      : 'Untitled.dxf'
  const previousActive = document.activeElement

  const backdrop = document.createElement('div')
  backdrop.className = 'ocs-new-backdrop'
  backdrop.setAttribute('role', 'presentation')

  const dialog = document.createElement('form')
  dialog.className = 'ocs-new-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-labelledby', 'ocs-new-dialog-title')
  dialog.noValidate = true

  const title = document.createElement('h2')
  title.id = 'ocs-new-dialog-title'
  title.className = 'ocs-new-title'
  title.textContent = 'New DXF drawing'

  const label = document.createElement('label')
  label.className = 'ocs-new-label'
  label.htmlFor = 'ocs-new-filename-input'
  label.textContent = 'File name'

  const input = document.createElement('input')
  input.id = 'ocs-new-filename-input'
  input.className = 'ocs-new-input'
  input.type = 'text'
  input.value = defaultName
  input.autocomplete = 'off'
  input.spellcheck = false
  input.setAttribute('aria-describedby', 'ocs-new-dialog-error')

  const hint = document.createElement('p')
  hint.className = 'ocs-new-hint'
  hint.textContent = 'A .dxf extension is added automatically if omitted.'

  const errorEl = document.createElement('p')
  errorEl.id = 'ocs-new-dialog-error'
  errorEl.className = 'ocs-new-error'
  errorEl.setAttribute('role', 'alert')
  errorEl.setAttribute('aria-live', 'polite')

  const actions = document.createElement('div')
  actions.className = 'ocs-new-actions'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'ocs-new-btn ocs-new-btn-cancel'
  cancelBtn.textContent = 'Cancel'

  const createBtn = document.createElement('button')
  createBtn.type = 'submit'
  createBtn.className = 'ocs-new-btn ocs-new-btn-create'
  createBtn.textContent = 'Create'

  actions.appendChild(cancelBtn)
  actions.appendChild(createBtn)

  dialog.appendChild(title)
  dialog.appendChild(label)
  dialog.appendChild(input)
  dialog.appendChild(hint)
  dialog.appendChild(errorEl)
  dialog.appendChild(actions)
  backdrop.appendChild(dialog)

  let submitting = false
  let focusTimer = null

  const clearFocusTimer = () => {
    if (focusTimer !== null && typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(focusTimer)
      focusTimer = null
    }
  }

  const focusInputStem = () => {
    input.focus?.()
    const currentValue = input.value || defaultName
    const extIdx = currentValue.toLocaleLowerCase().lastIndexOf('.dxf')
    if (typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(0, extIdx > 0 ? extIdx : currentValue.length)
    }
  }

  const setError = (msg) => {
    errorEl.textContent = msg || ''
    if (msg) {
      input.classList.add('ocs-new-input--invalid')
      input.setAttribute('aria-invalid', 'true')
    } else {
      input.classList.remove('ocs-new-input--invalid')
      input.removeAttribute('aria-invalid')
    }
  }

  const onDocumentKeyDown = (event) => {
    if (event.key === 'Escape' && !submitting) {
      event.preventDefault()
      closeDialog()
    }
  }

  const closeDialog = (restoreFocus = true) => {
    clearFocusTimer()
    document.removeEventListener('keydown', onDocumentKeyDown)
    backdrop.remove()
    if (restoreFocus && typeof previousActive?.focus === 'function') {
      previousActive.focus()
    }
  }

  document.addEventListener('keydown', onDocumentKeyDown)

  backdrop.addEventListener('keydown', (event) => {
    event.stopPropagation()
    if (event.key === 'Escape' && !submitting) {
      event.preventDefault()
      closeDialog()
    }
  })

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop && !submitting) {
      closeDialog()
    }
  })

  cancelBtn.addEventListener('click', () => {
    if (!submitting) {
      closeDialog()
    }
  })

  input.addEventListener('input', () => {
    if (errorEl.textContent) {
      setError('')
    }
  })

  dialog.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (submitting) return

    const { error, fileName } = validateAndNormalizeDxfName(input.value, existingNames)
    if (error || !fileName) {
      setError(error || 'Invalid file name.')
      input.focus?.()
      return
    }

    submitting = true
    setError('')
    createBtn.disabled = true
    cancelBtn.disabled = true
    input.readOnly = true
    createBtn.textContent = 'Creating…'

    const token = typeof getRequestToken === 'function' ? getRequestToken() : null
    try {
      const res = await fetch(generateUrl('/apps/opencadstudio/new'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { requesttoken: token } : {}),
        },
        body: JSON.stringify({ dir, name: fileName }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.editUrl) {
        const msg =
          data?.message || data?.error || `Failed to create DXF drawing (HTTP ${res.status})`
        submitting = false
        createBtn.disabled = false
        cancelBtn.disabled = false
        input.readOnly = false
        createBtn.textContent = 'Create'
        setError(msg)
        input.focus?.()
        return
      }
      clearFocusTimer()
      document.removeEventListener('keydown', onDocumentKeyDown)
      window.location.href = data.editUrl
    } catch (err) {
      console.error('[opencadstudio] New DXF creation error:', err)
      submitting = false
      createBtn.disabled = false
      cancelBtn.disabled = false
      input.readOnly = false
      createBtn.textContent = 'Create'
      setError('Could not create DXF drawing.')
      input.focus?.()
    }
  })

  document.body.appendChild(backdrop)
  focusInputStem()
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    focusTimer = window.setTimeout(() => {
      focusTimer = null
      if (backdrop.parentNode && document.activeElement !== input) {
        focusInputStem()
      }
    }, 40)
  }
}

if (typeof addNewFileMenuEntry === 'function') {
  addNewFileMenuEntry({
    id: 'opencadstudio-new-dxf',
    category: NewMenuEntryCategory?.CreateNew ?? 1,
    displayName: 'New DXF drawing',
    iconSvgInline: CAD_ICON_SVG,
    order: 50,
    enabled: (context) => {
      if (!context || typeof context.permissions !== 'number') return false
      const createPerm = Permission?.CREATE ?? 4
      return (context.permissions & createPerm) !== 0
    },
    handler: (context, content) => {
      openNewDxfDialog(context, content)
    },
  })
}
