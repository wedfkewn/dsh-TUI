import type { BackendManifest } from '../../agent/backend-manifest.js'

export const manifest: BackendManifest = {
  id: 'litemiyu',
  label: { kind: 'literal', text: 'LiteMiyu' },
  shortLabel: 'LiteMiyu',
  inTree: true,
  backendExport: 'liteMiyuBackend',
  capabilities: ['native', 'images', 'permissions', 'models'],
  grants: [],
}
