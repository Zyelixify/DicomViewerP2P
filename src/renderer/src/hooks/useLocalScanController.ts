import { useCallback, type Dispatch } from 'react'
import type { EvaluationEventPayload, SeriesMetadata } from '../../../shared/types'
import type { WorkflowAction } from '../state/workflowReducer'
import type { StudyTelemetry } from './useStudyTelemetry'
import { devLogger } from '../utils/logger'
import { toErrorMessage } from '../utils/viewerUtils'

type UseLocalScanControllerParams = {
  dispatchWorkflow: Dispatch<WorkflowAction>
  setViewerStatus: (message: string) => void
  setLastLoadMetrics: (value: { firstImageMs: number; fullStackMs: number; instanceCount: number } | null) => void
  setConfidenceFeedback: (value: 'adequate' | 'inadequate' | null) => void
  setLocalScanResult: (value: Awaited<ReturnType<typeof window.appApi.pickAndScanFolder>>) => void
  setReceivedScanResult: (value: Awaited<ReturnType<typeof window.appApi.scanTransferInbox>>) => void
  setActiveSeriesUID: (value: string | null) => void
  setPendingSeriesToOpen: (value: SeriesMetadata | null) => void
  resetViewport: () => void
  resetSeriesThumbnails: () => void
  imageIdMapRef: React.MutableRefObject<Map<string, string>>
  openReceivedStudies: () => Promise<Awaited<ReturnType<typeof window.appApi.scanTransferInbox>> | null>
  logEvaluationEvent: (payload: EvaluationEventPayload) => void
  studyTelemetry: StudyTelemetry
}

export function useLocalScanController({
  dispatchWorkflow,
  setViewerStatus,
  setLastLoadMetrics,
  setConfidenceFeedback,
  setLocalScanResult,
  setReceivedScanResult,
  setActiveSeriesUID,
  setPendingSeriesToOpen,
  resetViewport,
  resetSeriesThumbnails,
  imageIdMapRef,
  openReceivedStudies,
  logEvaluationEvent,
  studyTelemetry
}: UseLocalScanControllerParams) {
  const resetViewerTransientState = () => {
    setActiveSeriesUID(null)
    setPendingSeriesToOpen(null)
    imageIdMapRef.current.clear()
    resetViewport()
  }

  const handlePickFolder = async () => {
    dispatchWorkflow({ type: 'scan-started' })
    setViewerStatus('Scanning folder…')
    setLastLoadMetrics(null)
    setConfidenceFeedback(null)
    resetSeriesThumbnails()

    try {
      const result = await window.appApi.pickAndScanFolder()
      setLocalScanResult(result)
      resetViewerTransientState()
      studyTelemetry.resetForLocalScan()
      setViewerStatus(result ? 'Scan complete' : 'Scan canceled')
      dispatchWorkflow(result ? { type: 'scan-succeeded' } : { type: 'scan-canceled' })

      if (result) {
        const localStudyId = result.studyId
        if (!localStudyId) {
          throw new Error('Main process did not provide local studyId')
        }
        studyTelemetry.beginLocalStudy(localStudyId)

        logEvaluationEvent({
          eventType: 'scan_completed',
          workflowMode: 'local',
          studyId: localStudyId,
          elapsedMs: result.elapsedMs,
          studyCount: result.studies.length,
          seriesCount: result.studies.reduce((total, study) => total + study.series.length, 0),
          instanceCount: result.dicomFileCount
        })
      }
    } catch (scanError) {
      devLogger.warn('[useLocalScanController] Folder scan failed', scanError)
      dispatchWorkflow({
        type: 'scan-failed',
        error: toErrorMessage(scanError, 'Could not scan the folder. Please try again.')
      })
      setViewerStatus('Scan failed')
      logEvaluationEvent({
        eventType: 'scan_error',
        workflowMode: 'local',
        errorType: 'scan',
        details: { message: toErrorMessage(scanError, 'Scan failed') }
      })
    } finally {
      dispatchWorkflow({ type: 'loading-finished' })
    }
  }

  const openSeriesInViewer = (series: SeriesMetadata) => {
    const reviewedStudy = studyTelemetry.selectStudyForReview()

    setConfidenceFeedback(null)
    setPendingSeriesToOpen(series)
    dispatchWorkflow({ type: 'series-opening' })

    if (reviewedStudy?.studyId) {
      logEvaluationEvent({
        eventType: 'study_selected',
        workflowMode: reviewedStudy.workflowMode,
        studyId: reviewedStudy.studyId,
        seriesCount: 1,
        instanceCount: series.instances.length,
        details: {
          seriesInstanceUID: series.seriesInstanceUID,
          modality: series.modality,
          instanceCount: series.instances.length,
          availableInstanceCount: series.availableInstanceCount ?? series.instances.length,
          expectedInstanceCount: series.expectedInstanceCount ?? series.instances.length
        }
      })
    }
  }

  // Stable identity: App depends on it from the terminal-offer effect.
  const scanReceivedStudies = useCallback(async () => {
    const result = await openReceivedStudies()
    if (!result) {
      return null
    }

    setReceivedScanResult(result)
    return result
  }, [openReceivedStudies, setReceivedScanResult])

  const handleOpenReceivedStudies = async () => {
    dispatchWorkflow({ type: 'loading-started' })

    try {
      const result = await scanReceivedStudies()
      if (!result) {
        return null
      }

      resetViewerTransientState()
      studyTelemetry.enterReceivedMode()
      dispatchWorkflow({
        type: 'series-ready',
        message: 'Received studies are ready. Select a series to open.',
        showSeriesScreen: true
      })
      return result
    } finally {
      dispatchWorkflow({ type: 'loading-finished' })
    }
  }

  const goToSeriesScreen = () => {
    dispatchWorkflow({ type: 'errors-cleared' })
    dispatchWorkflow({
      type: 'series-ready',
      message: 'Studies are ready. Select a series to open.',
      showSeriesScreen: true
    })
    setPendingSeriesToOpen(null)
  }

  return {
    handlePickFolder,
    openSeriesInViewer,
    scanReceivedStudies,
    handleOpenReceivedStudies,
    goToSeriesScreen
  }
}
