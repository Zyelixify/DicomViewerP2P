import { useCallback, useEffect, useRef, useState } from 'react'
import type { EvaluationEventPayload } from '../../../shared/types'
import { devLogger } from '../utils/logger'

const READINESS_REFRESH_DEBOUNCE_MS = 300

type EvaluationExportFeedback = {
  type: 'success' | 'error'
  message: string
}

// Owns the research-evaluation side of the app: event logging, export readiness,
// and the survey hand-off. None of it affects viewing or transferring studies.
export function useEvaluationSession() {
  const [metricsWarning, setMetricsWarning] = useState<string | null>(null)
  const [surveyLink, setSurveyLink] = useState<string | null>(null)
  const [hasSessionBegun, setHasSessionBegun] = useState(false)
  const [finalizedStudyCount, setFinalizedStudyCount] = useState(0)
  const [hasActiveP2PSendAccumulator, setHasActiveP2PSendAccumulator] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [exportFeedback, setExportFeedback] = useState<EvaluationExportFeedback | null>(null)

  const droppedEventCountRef = useRef(0)
  const readinessRefreshTimerRef = useRef<number | null>(null)

  const refreshReadiness = useCallback(() => {
    void window.appApi
      .getEvaluationExportReadiness()
      .then((readiness) => {
        setHasSessionBegun(readiness.hasSessionBegun)
        setFinalizedStudyCount(readiness.finalizedStudyCount)
        setHasActiveP2PSendAccumulator(readiness.hasActiveP2PSendAccumulator)
      })
      .catch((error) => {
        devLogger.debug('[useEvaluationSession] Failed to refresh evaluation readiness', error)
      })
  }, [])

  // Events arrive in bursts, so readiness is refreshed once the burst settles.
  const queueReadinessRefresh = useCallback(() => {
    if (readinessRefreshTimerRef.current !== null) {
      window.clearTimeout(readinessRefreshTimerRef.current)
    }

    readinessRefreshTimerRef.current = window.setTimeout(() => {
      readinessRefreshTimerRef.current = null
      refreshReadiness()
    }, READINESS_REFRESH_DEBOUNCE_MS)
  }, [refreshReadiness])

  const logEvaluationEvent = useCallback(
    (payload: EvaluationEventPayload) => {
      setHasSessionBegun(true)
      void window.appApi.logEvaluationEvent(payload).catch((error) => {
        devLogger.debug('[useEvaluationSession] Failed recording evaluation event', error)
        droppedEventCountRef.current += 1
        setMetricsWarning(`Metrics logging degraded: ${droppedEventCountRef.current} event(s) not recorded`)
      })

      queueReadinessRefresh()
    },
    [queueReadinessRefresh]
  )

  useEffect(() => {
    refreshReadiness()
    void window.appApi
      .getSurveyLink()
      .then((value) => {
        setSurveyLink(value && value.trim().length > 0 ? value : null)
      })
      .catch((error) => {
        devLogger.debug('[useEvaluationSession] Failed to load survey link', error)
        setSurveyLink(null)
      })
  }, [refreshReadiness])

  useEffect(() => {
    return () => {
      if (readinessRefreshTimerRef.current !== null) {
        window.clearTimeout(readinessRefreshTimerRef.current)
        readinessRefreshTimerRef.current = null
      }
    }
  }, [])

  const exportSession = async () => {
    setIsExporting(true)
    setExportFeedback(null)

    try {
      const result = await window.appApi.exportEvaluationSession()
      if (result.ok) {
        setExportFeedback({ type: 'success', message: `Evaluation data saved to ${result.filePath}` })
      } else if (!result.canceled) {
        setExportFeedback({ type: 'error', message: result.error })
      }
    } catch (error) {
      devLogger.debug('[useEvaluationSession] Failed exporting evaluation session', error)
      setExportFeedback({ type: 'error', message: 'Could not export evaluation data' })
    } finally {
      setIsExporting(false)
      refreshReadiness()
    }
  }

  const openSurvey = async () => {
    try {
      await window.appApi.openSurveyLink()
    } catch (error) {
      devLogger.debug('[useEvaluationSession] Failed opening survey link', error)
      setExportFeedback({ type: 'error', message: 'Could not open survey link' })
    }
  }

  return {
    logEvaluationEvent,
    metricsWarning,
    surveyLink,
    // A send still in flight would be missing from the export.
    canFinish: finalizedStudyCount > 0 || hasSessionBegun,
    isFinishBlocked: hasActiveP2PSendAccumulator,
    isExporting,
    exportFeedback,
    clearExportFeedback: () => setExportFeedback(null),
    exportSession,
    openSurvey
  }
}
