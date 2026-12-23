import type { InstanceMetadata } from '../../../shared/types'
import { devLogger } from './logger'
import { withTimeout } from './viewerUtils'

export function sortInstancesByNumber(instances: InstanceMetadata[]): InstanceMetadata[] {
  return [...instances].sort((a, b) => (a.instanceNumber ?? 0) - (b.instanceNumber ?? 0))
}

// On a progressive refresh the stack is rebuilt, so keep the reviewer on the
// image they were looking at rather than snapping back to the start.
export function resolveProgressiveTargetIndex(
  imageIds: string[],
  currentVisibleImageId: string | null,
  currentImageIndex: number
): number {
  const boundedIndex = Math.min(currentImageIndex, Math.max(0, imageIds.length - 1))
  if (!currentVisibleImageId) {
    return boundedIndex
  }

  const restoredIndex = imageIds.indexOf(currentVisibleImageId)
  return Math.max(0, restoredIndex >= 0 ? restoredIndex : boundedIndex)
}

/**
 * Resolves an image id per instance using a fixed-size worker pool. Instances that
 * fail or time out yield an empty string so the caller can keep the successful
 * ones in stack order rather than losing the whole series.
 */
export async function loadSeriesImageIds(input: {
  instances: InstanceMetadata[]
  seedImageIds: string[]
  startIndex: number
  concurrency: number
  perFileTimeoutMs: number
  getImageIdForFilePath: (filePath: string) => Promise<string>
  onProgress?: (loadedCount: number) => void
}): Promise<string[]> {
  const { instances, seedImageIds, startIndex, concurrency, perFileTimeoutMs, getImageIdForFilePath, onProgress } =
    input

  const imageIds = [...seedImageIds]
  let cursor = startIndex
  let loadedCount = startIndex

  const workers = Array.from({ length: Math.min(concurrency, instances.length) }, async () => {
    while (cursor < instances.length) {
      const index = cursor
      cursor += 1

      const instance = instances[index]
      if (!instance) {
        continue
      }

      try {
        imageIds[index] = await withTimeout(getImageIdForFilePath(instance.filePath), perFileTimeoutMs)
      } catch (error) {
        devLogger.debug(`[seriesLoading] Failed loading image for ${instance.filePath}`, error)
        imageIds[index] = ''
      } finally {
        loadedCount += 1
        onProgress?.(loadedCount)
      }
    }
  })

  await Promise.all(workers)

  return imageIds
}
