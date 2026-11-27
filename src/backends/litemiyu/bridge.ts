import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ImageLimitsView } from '../../agent/capabilities.js'
import type { ImageRef } from '../../agent/events.js'
import { probeImageSize } from '../shared/image-size.js'

const extensions = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp']])
export const imageLimits: ImageLimitsView = {
  mediaTypes: [...extensions.keys()],
  maxImageBytes: 5 * 1024 * 1024,
  maxImagesPerMessage: 8,
  maxMessageImageBytes: 20 * 1024 * 1024,
  maxImageDimension: 2048,
  maxImagePixels: 2048 * 2048,
}

export async function stageImages(images: readonly ImageRef[]) {
  if (images.length > imageLimits.maxImagesPerMessage) throw new Error('Too many LiteMiyu image attachments')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-litemiyu-'))
  const cleanup = () => rm(directory, { recursive: true, force: true })
  try {
    const paths: string[] = []
    let total = 0
    for (const image of images) {
      const extension = extensions.get(image.mediaType ?? '')
      const data = await image.read()
      const size = probeImageSize(data)
      total += data.byteLength
      if (!extension || !size || data.byteLength > imageLimits.maxImageBytes || total > imageLimits.maxMessageImageBytes ||
        size.width > imageLimits.maxImageDimension || size.height > imageLimits.maxImageDimension) {
        throw new Error('Unsupported or oversized LiteMiyu image attachment')
      }
      const path = join(directory, `${paths.length + 1}.${extension}`)
      await writeFile(path, data, { flag: 'wx', mode: 0o600 })
      paths.push(path)
    }
    return { paths, cleanup }
  } catch (error) {
    await cleanup().catch(() => undefined)
    throw error
  }
}
