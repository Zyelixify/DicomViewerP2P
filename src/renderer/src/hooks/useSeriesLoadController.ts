import { useEffect, useRef, type Dispatch } from 'react'
import { type RenderingEngine, type Types } from '@cornerstonejs/core'
import type { EvaluationEventPayload, SeriesMetadata } from '../../../shared/types'
import type { WorkflowAction } from '../state/workflowReducer'
import type { AppScreen } from '../types/ui'
import type { StudyTelemetry } from './useStudyTelemetry'
import { isOrderedStackExtension, tryExtendStackViewportInPlace } from '../utils/cornerstoneStackViewportAdapter'
import { devLogger } from '../utils/logger'
import { loadSeriesImageIds, resolveProgressiveTargetIndex, sortInstancesByNumber } from '../utils/seriesLoading'
import {
  applyBestEffortDisplaySettings,
  formatMs,
  getImageDisplayAspectRatio,
  isCompressedTransferSyntax,
  toErrorMessage,
  withTimeout
} from '../utils/viewerUtils'

type UseSeriesLoadControllerParams = {
  screen: AppScreen
  dispatchWorkflow: Dispatch<WorkflowAction>
  pendingSeriesToOpen: SeriesMetadata | null
  setPendingSeriesToOpen: (value: SeriesMetadata | null) => void
  activeSeriesUID: string | null
  setActiveSeriesUID: (value: string | null) => void
  setIsSeriesLoading: (value: boolean) => void
  setSeriesLoadProgress: (value: { loaded: number; total: number } | null) => void
  setViewerStatus: (value: string) => void
  setLastLoadMetrics: (value: { firstImageMs: number; fullStackMs: number; instanceCount: number } | null) => void
  getImageIdForFilePath: (filePath: string) => Promise<string>
  ensureViewportReady: () => Promise<RenderingEngine>
  viewportId: string
  loadedImageIdsRef: React.MutableRefObject<string[]>
  currentImageIndex: number
  applyDisplayedImage: (update: {
    imageIds?: string[]
    imageIndex?: number
    stackSize?: number
    voiRange?: { lower: number; upper: number } | null
    aspectRatio?: number | null
  }) => void
  studyTelemetry: StudyTelemetry
  perFileTimeoutMs: number
  setStackTimeoutMs: number
  retrySetStackTimeoutMs: number
  fallbackSingleImageTimeoutMs: number
  concurrency: number
  logEvaluationEvent: (payload: EvaluationEventPayload) => void
}

export function useSeriesLoadController({
  screen,
  dispatchWorkflow,
  pendingSeriesToOpen,
  setPendingSeriesToOpen,
  activeSeriesUID,
  setActiveSeriesUID,
  setIsSeriesLoading,
  setSeriesLoadProgress,
  setViewerStatus,
  setLastLoadMetrics,
  getImageIdForFilePath,
  ensureViewportReady,
  viewportId,
  loadedImageIdsRef,
  currentImageIndex,
  applyDisplayedImage,
  studyTelemetry,
  perFileTimeoutMs,
  setStackTimeoutMs,
  retrySetStackTimeoutMs,
  fallbackSingleImageTimeoutMs,
  concurrency,
  logEvaluationEvent
}: UseSeriesLoadControllerParams) {
  const loadSessionRef = useRef(0)

  const invalidateLoadSession = () => {
    loadSessionRef.current += 1
  }

  const loadSeries = async (series: SeriesMetadata) => {
    const loadSession = ++loadSessionRef.current
    const isStale = () => loadSession !== loadSessionRef.current
    const existingImageIds = [...loadedImageIdsRef.current]
    const currentVisibleImageId =
      existingImageIds[currentImageIndex] ?? existingImageIds[existingImageIds.length - 1] ?? null
    const sortedInstances = sortInstancesByNumber(series.instances)
    const isProgressiveRefresh =
      screen === 'viewer' &&
      activeSeriesUID === series.seriesInstanceUID &&
      existingImageIds.length > 0 &&
      existingImageIds.length < sortedInstances.length

    dispatchWorkflow({ type: 'errors-cleared' })
    setActiveSeriesUID(series.seriesInstanceUID)
    setIsSeriesLoading(!isProgressiveRefresh)
    setSeriesLoadProgress(
      isProgressiveRefresh
        ? null
        : {
            loaded: 0,
            total: sortedInstances.length
          }
    )

    if (isProgressiveRefresh) {
      dispatchWorkflow({ type: 'viewer-ready' })
    } else {
      dispatchWorkflow({ type: 'series-loading', message: 'Preparing series for first image' })
      setViewerStatus('Preparing series…')
      setLastLoadMetrics(null)
    }

    try {
      const renderingEngine = await ensureViewportReady()
      if (isStale()) {
        return
      }
      const viewport = renderingEngine.getViewport(viewportId) as Types.IStackViewport | undefined
      if (!viewport) {
        throw new Error('Viewer is not ready')
      }

      const loadStartedAt = performance.now()

      const transferSyntaxes = new Set(series.instances.map((item) => item.transferSyntaxUID || 'unknown'))
      const hasCompressedSyntax = series.instances.some((instance) =>
        isCompressedTransferSyntax(instance.transferSyntaxUID)
      )

      const firstInstance = sortedInstances[0]
      if (!firstInstance) {
        throw new Error('Series has no instances')
      }

      // Show the first image before the rest of the stack is decoded, so the
      // reviewer sees something as early as possible. Returns its render time.
      const showFirstImagePreview = async () => {
        setViewerStatus('Loading first image preview…')
        const firstImageId = await withTimeout(getImageIdForFilePath(firstInstance.filePath), perFileTimeoutMs)

        await withTimeout(viewport.setStack([firstImageId], 0), setStackTimeoutMs)
        if (isStale()) {
          return null
        }

        const firstRange = await applyBestEffortDisplaySettings(viewport, firstImageId, series.modality)
        const firstAspectRatio = await getImageDisplayAspectRatio(firstImageId)
        viewport.render()
        applyDisplayedImage({
          imageIds: [firstImageId],
          imageIndex: 0,
          stackSize: 1,
          voiRange: firstRange,
          aspectRatio: firstAspectRatio
        })

        const elapsedSinceLoadStart = performance.now() - loadStartedAt
        setViewerStatus(`First image shown in ${formatMs(elapsedSinceLoadStart)}. Loading remaining images…`)
        dispatchWorkflow({
          type: 'series-loading',
          message: `First image shown in ${formatMs(elapsedSinceLoadStart)}. Loading remaining images…`
        })

        const { seriesSelectedAt, selectedStudy } = studyTelemetry
        if (seriesSelectedAt && selectedStudy) {
          logEvaluationEvent({
            eventType: 'first_image_rendered',
            workflowMode: selectedStudy.workflowMode,
            studyId: selectedStudy.studyId,
            elapsedMs: Math.max(0, performance.now() - seriesSelectedAt)
          })
        }

        return { firstImageId, firstImageMs: elapsedSinceLoadStart }
      }

      let firstImageMs: number | undefined
      const seedImageIds: string[] = []

      if (!isProgressiveRefresh) {
        const preview = await showFirstImagePreview()
        if (!preview) {
          return
        }

        seedImageIds[0] = preview.firstImageId
        firstImageMs = preview.firstImageMs
        setSeriesLoadProgress({ loaded: 1, total: sortedInstances.length })
      }

      const imageIds = await loadSeriesImageIds({
        instances: sortedInstances,
        seedImageIds,
        startIndex: isProgressiveRefresh ? 0 : 1,
        concurrency,
        perFileTimeoutMs,
        getImageIdForFilePath,
        onProgress: isProgressiveRefresh
          ? undefined
          : (loadedCount) => setSeriesLoadProgress({ loaded: loadedCount, total: sortedInstances.length })
      })

      if (isStale()) {
        return
      }

      const filteredImageIds = imageIds.filter((item) => item.length > 0)

      if (filteredImageIds.length === 0) {
        throw new Error('No loadable images found')
      }

      const canExtendStackInPlace = isProgressiveRefresh && isOrderedStackExtension(existingImageIds, filteredImageIds)
      const nextProgressiveIndex = Math.min(currentImageIndex, Math.max(0, filteredImageIds.length - 1))

      if (canExtendStackInPlace && tryExtendStackViewportInPlace(viewport, filteredImageIds, nextProgressiveIndex)) {
        applyDisplayedImage({
          imageIds: filteredImageIds,
          imageIndex: nextProgressiveIndex,
          stackSize: filteredImageIds.length
        })
        setViewerStatus(`Viewing ${filteredImageIds.length}/${sortedInstances.length} received images`)
        dispatchWorkflow({ type: 'viewer-ready', message: 'Viewer remains available while transfer continues.' })
        return
      }

      const targetImageIndex = isProgressiveRefresh
        ? resolveProgressiveTargetIndex(filteredImageIds, currentVisibleImageId, currentImageIndex)
        : 0

      const renderFullStack = async (timeoutMs: number) => {
        await withTimeout(viewport.setStack(filteredImageIds, targetImageIndex), timeoutMs)
        if (isStale()) {
          return
        }
        viewport.render()
        applyDisplayedImage({
          imageIds: filteredImageIds,
          imageIndex: targetImageIndex,
          stackSize: filteredImageIds.length
        })
      }

      // Decoding can be slow before it is broken, so the same render is retried
      // with a longer timeout. Returns the last error, or null once one succeeds.
      const renderStackWithRetries = async () => {
        const attempts = [
          { timeoutMs: setStackTimeoutMs, pendingStatus: 'Decoding and rendering…', label: '' },
          {
            timeoutMs: retrySetStackTimeoutMs,
            pendingStatus: 'Decode slow, retrying with extended timeout…',
            label: ' after retry'
          }
        ]

        let lastError: unknown = null

        for (const [attemptIndex, attempt] of attempts.entries()) {
          try {
            if (!isProgressiveRefresh) {
              setViewerStatus(attempt.pendingStatus)
            }

            await renderFullStack(attempt.timeoutMs)

            const fullStackMs = performance.now() - loadStartedAt
            if (typeof firstImageMs === 'number') {
              setLastLoadMetrics({ firstImageMs, fullStackMs, instanceCount: filteredImageIds.length })
            }

            if (!isProgressiveRefresh) {
              setViewerStatus(
                `Loaded ${filteredImageIds.length} images${attempt.label} (first: ${formatMs(firstImageMs ?? 0)}, full: ${formatMs(fullStackMs)})`
              )
              dispatchWorkflow({
                type: 'viewer-ready',
                message: `Viewer ready${attempt.label} (${filteredImageIds.length} images loaded)`
              })
            }

            return null
          } catch (attemptError) {
            lastError = attemptError
            const attemptMessage = toErrorMessage(attemptError, 'Unknown rendering error')
            if (attemptIndex === attempts.length - 1) {
              devLogger.error(`[Series Load] Retry render failed: ${attemptMessage}`)
            } else {
              devLogger.warn(`[Series Load] Initial render failed: ${attemptMessage}`)
            }
          }
        }

        return lastError
      }

      // Last resort for codecs Cornerstone cannot decode as a stack: show frame one
      // so the reviewer gets something rather than an empty viewport.
      const showFirstFrameFallback = async (transferSyntaxLabel: string) => {
        try {
          setViewerStatus('Compressed syntax fallback: trying first frame preview…')
          await withTimeout(viewport.setStack([filteredImageIds[0]], 0), fallbackSingleImageTimeoutMs)
          if (isStale()) {
            return
          }

          const fallbackRange = await applyBestEffortDisplaySettings(viewport, filteredImageIds[0], series.modality)
          const fallbackAspectRatio = await getImageDisplayAspectRatio(filteredImageIds[0])
          viewport.render()
          applyDisplayedImage({
            imageIds: [filteredImageIds[0]],
            imageIndex: 0,
            stackSize: 1,
            voiRange: fallbackRange,
            aspectRatio: fallbackAspectRatio
          })
          dispatchWorkflow({
            type: 'error-raised',
            error: `Compressed transfer syntax fallback applied. Showing first frame only. Transfer Syntaxes: ${transferSyntaxLabel}`
          })
          setViewerStatus('Fallback active: first frame preview only')
          dispatchWorkflow({ type: 'viewer-ready', message: 'Viewer ready with first-frame fallback' })
        } catch (fallbackError) {
          setViewerStatus('Decode failed after retries')
          throw new Error(
            `Decode failed after retry and fallback. Transfer Syntaxes: ${transferSyntaxLabel}. Details: ${toErrorMessage(fallbackError, 'Unknown rendering error')}`,
            { cause: fallbackError }
          )
        }
      }

      const renderError = await renderStackWithRetries()

      if (renderError) {
        const transferSyntaxLabel = Array.from(transferSyntaxes).join(', ')

        if (!isProgressiveRefresh && hasCompressedSyntax && filteredImageIds.length > 0) {
          await showFirstFrameFallback(transferSyntaxLabel)
        } else {
          if (!isProgressiveRefresh) {
            setViewerStatus('Decode failed after retries')
          }
          throw new Error(
            `Series render failed after retry. Transfer Syntaxes: ${transferSyntaxLabel}. Details: ${toErrorMessage(renderError, 'Unknown rendering error')}`,
            { cause: renderError }
          )
        }
      }

      if (filteredImageIds.length < sortedInstances.length) {
        dispatchWorkflow({
          type: 'error-raised',
          error: `Loaded ${filteredImageIds.length}/${sortedInstances.length} instances. Some files were skipped due to read/timeout issues.`
        })
      }
    } catch (scanError) {
      const fallbackMessage =
        'Failed to load selected series in Cornerstone viewer. If this persists, image decode may be failing for this transfer syntax.'
      if (isProgressiveRefresh) {
        devLogger.warn(`[Series Load] Progressive refresh skipped: ${toErrorMessage(scanError, fallbackMessage)}`)
        dispatchWorkflow({
          type: 'error-raised',
          error: 'Newly received images were not ready for refresh yet. Current images remain available.'
        })
        dispatchWorkflow({ type: 'viewer-ready', message: 'Viewer remains available while transfer continues.' })
        return
      }

      dispatchWorkflow({ type: 'series-load-failed', error: toErrorMessage(scanError, fallbackMessage) })
      setViewerStatus('Load failed')
      if (studyTelemetry.selectedStudy) {
        logEvaluationEvent({
          eventType: 'decode_error',
          workflowMode: studyTelemetry.selectedStudy.workflowMode,
          studyId: studyTelemetry.selectedStudy.studyId,
          errorType: 'decode',
          details: { message: toErrorMessage(scanError, fallbackMessage) }
        })
      }
    } finally {
      setIsSeriesLoading(false)
      setSeriesLoadProgress(null)
    }
  }

  useEffect(() => {
    if (screen !== 'viewer' || !pendingSeriesToOpen) {
      return
    }

    let cancelled = false

    const run = async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve())
      })

      if (cancelled) {
        return
      }

      await loadSeries(pendingSeriesToOpen)

      if (!cancelled) {
        setPendingSeriesToOpen(null)
      }
    }

    void run()

    return () => {
      cancelled = true
    }
    // A load is triggered by queueing a series, not by loadSeries changing identity.
    // Including it would restart the load on every render; staleness is instead
    // handled by the load-session token inside loadSeries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, pendingSeriesToOpen])

  return {
    invalidateLoadSession
  }
}
