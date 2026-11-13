/**
 * Registers the "Open in Open CAD Studio" action for .dwg and .dxf files in Nextcloud Files.
 * Kept intentionally tiny so multi-version @nextcloud/files updates stay isolated here.
 */
import { registerFileAction, FileAction, DefaultType } from '@nextcloud/files'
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
