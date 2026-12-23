import { describe, expect, it, vi } from 'vitest'
import type { InstanceMetadata } from '../../../shared/types'
import { loadSeriesImageIds, resolveProgressiveTargetIndex, sortInstancesByNumber } from './seriesLoading'

function instances(count: number): InstanceMetadata[] {
  return Array.from({ length: count }, (_item, index) => ({
    sopInstanceUID: `sop-${index}`,
    filePath: `C:/dicom/${index}.dcm`,
    instanceNumber: index
  }))
}

describe('sortInstancesByNumber', () => {
  it('orders by instance number and treats a missing number as first', () => {
    const sorted = sortInstancesByNumber([
      { sopInstanceUID: 'c', filePath: 'c', instanceNumber: 3 },
      { sopInstanceUID: 'a', filePath: 'a', instanceNumber: 1 },
      { sopInstanceUID: 'x', filePath: 'x' }
    ])

    expect(sorted.map((item) => item.sopInstanceUID)).toEqual(['x', 'a', 'c'])
  })

  it('does not mutate the input', () => {
    const input = [
      { sopInstanceUID: 'b', filePath: 'b', instanceNumber: 2 },
      { sopInstanceUID: 'a', filePath: 'a', instanceNumber: 1 }
    ]
    sortInstancesByNumber(input)

    expect(input.map((item) => item.sopInstanceUID)).toEqual(['b', 'a'])
  })
})

describe('resolveProgressiveTargetIndex', () => {
  const imageIds = ['a', 'b', 'c', 'd']

  it('keeps the reviewer on the image they were viewing', () => {
    expect(resolveProgressiveTargetIndex(imageIds, 'c', 0)).toBe(2)
  })

  it('falls back to the bounded current index when that image is gone', () => {
    expect(resolveProgressiveTargetIndex(imageIds, 'missing', 2)).toBe(2)
    expect(resolveProgressiveTargetIndex(imageIds, 'missing', 99)).toBe(3)
  })

  it('uses the bounded index when nothing was visible', () => {
    expect(resolveProgressiveTargetIndex(imageIds, null, 1)).toBe(1)
  })

  it('never returns a negative index for an empty stack', () => {
    expect(resolveProgressiveTargetIndex([], null, 5)).toBe(0)
  })
})

describe('loadSeriesImageIds', () => {
  it('resolves one image id per instance, in stack order', async () => {
    const imageIds = await loadSeriesImageIds({
      instances: instances(5),
      seedImageIds: [],
      startIndex: 0,
      concurrency: 2,
      perFileTimeoutMs: 1000,
      getImageIdForFilePath: async (filePath) => `id:${filePath}`
    })

    expect(imageIds).toEqual([
      'id:C:/dicom/0.dcm',
      'id:C:/dicom/1.dcm',
      'id:C:/dicom/2.dcm',
      'id:C:/dicom/3.dcm',
      'id:C:/dicom/4.dcm'
    ])
  })

  it('keeps a pre-loaded first image and starts after it', async () => {
    const getImageIdForFilePath = vi.fn(async (filePath: string) => `id:${filePath}`)

    const imageIds = await loadSeriesImageIds({
      instances: instances(3),
      seedImageIds: ['preview-id'],
      startIndex: 1,
      concurrency: 2,
      perFileTimeoutMs: 1000,
      getImageIdForFilePath
    })

    expect(imageIds[0]).toBe('preview-id')
    expect(getImageIdForFilePath).toHaveBeenCalledTimes(2)
  })

  it('records a failed instance as empty without failing the series', async () => {
    const imageIds = await loadSeriesImageIds({
      instances: instances(3),
      seedImageIds: [],
      startIndex: 0,
      concurrency: 3,
      perFileTimeoutMs: 1000,
      getImageIdForFilePath: async (filePath) => {
        if (filePath.endsWith('1.dcm')) {
          throw new Error('unreadable')
        }

        return `id:${filePath}`
      }
    })

    expect(imageIds).toEqual(['id:C:/dicom/0.dcm', '', 'id:C:/dicom/2.dcm'])
    expect(imageIds.filter((item) => item.length > 0)).toHaveLength(2)
  })

  it('reports progress once per instance, ending at the total', async () => {
    const progress: number[] = []

    await loadSeriesImageIds({
      instances: instances(4),
      seedImageIds: [],
      startIndex: 0,
      concurrency: 2,
      perFileTimeoutMs: 1000,
      getImageIdForFilePath: async (filePath) => `id:${filePath}`,
      onProgress: (loadedCount) => progress.push(loadedCount)
    })

    expect(progress).toHaveLength(4)
    expect(progress.at(-1)).toBe(4)
  })

  it('never runs more than `concurrency` loads at once', async () => {
    let inFlight = 0
    let peakInFlight = 0

    await loadSeriesImageIds({
      instances: instances(10),
      seedImageIds: [],
      startIndex: 0,
      concurrency: 3,
      perFileTimeoutMs: 1000,
      getImageIdForFilePath: async (filePath) => {
        inFlight += 1
        peakInFlight = Math.max(peakInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inFlight -= 1
        return `id:${filePath}`
      }
    })

    expect(peakInFlight).toBe(3)
  })
})
