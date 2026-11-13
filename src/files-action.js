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
    handler: async (context) => {
      const dir = context?.path || '/'
      const token = typeof getRequestToken === 'function' ? getRequestToken() : null
      try {
        const res = await fetch(generateUrl('/apps/opencadstudio/new'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { requesttoken: token } : {}),
          },
          body: JSON.stringify({ dir }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data?.editUrl) {
          const msg = data?.message || data?.error || `Failed to create DXF drawing (HTTP ${res.status})`
          console.error('[opencadstudio] New DXF creation failed:', msg)
          if (typeof window !== 'undefined' && typeof window.alert === 'function') {
            window.alert(msg)
          }
          return
        }
        window.location.href = data.editUrl
      } catch (err) {
        console.error('[opencadstudio] New DXF creation error:', err)
        if (typeof window !== 'undefined' && typeof window.alert === 'function') {
          window.alert('Could not create DXF drawing.')
        }
      }
    },
  })
}
