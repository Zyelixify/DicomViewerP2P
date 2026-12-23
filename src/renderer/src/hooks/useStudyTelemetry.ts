import { useCallback, useState } from 'react'
import type { StudyContextByWorkflow, StudyTelemetryContext } from '../types/ui'

export type StudyTelemetry = ReturnType<typeof useStudyTelemetry>

/**
 * Tracks which study the evaluation metrics should be attributed to. A session can
 * hold one local and one received study at a time; which of them is "current"
 * depends on the browser the user last opened.
 */
export function useStudyTelemetry() {
  const [workflowMode, setWorkflowMode] = useState<'local' | 'p2p_receive'>('local')
  const [contexts, setContexts] = useState<StudyContextByWorkflow>({ local: null, p2p_receive: null })
  const [selectedStudy, setSelectedStudy] = useState<StudyTelemetryContext | null>(null)
  const [seriesSelectedAt, setSeriesSelectedAt] = useState<number | null>(null)

  const resetForLocalScan = useCallback(() => {
    setSelectedStudy(null)
    setContexts({ local: null, p2p_receive: null })
    setWorkflowMode('local')
  }, [])

  const beginLocalStudy = useCallback((studyId: string) => {
    setContexts({ local: { workflowMode: 'local', studyId }, p2p_receive: null })
  }, [])

  const beginReceivedStudy = useCallback((context: StudyTelemetryContext) => {
    setWorkflowMode('p2p_receive')
    setSelectedStudy(context)
    setContexts({ local: null, p2p_receive: context })
  }, [])

  const enterReceivedMode = useCallback(() => {
    setSelectedStudy(null)
    setWorkflowMode('p2p_receive')
    setContexts((previous) => ({ ...previous, local: null }))
  }, [])

  const switchToReceivedMode = useCallback(() => {
    setWorkflowMode('p2p_receive')
  }, [])

  const clearReceivedStudy = useCallback(() => {
    setContexts((previous) => ({ ...previous, p2p_receive: null }))
  }, [])

  const clearSelection = useCallback(() => {
    setSelectedStudy(null)
  }, [])

  // Marks the moment of selection so time-to-first-image can be measured, and
  // returns the study the upcoming events belong to.
  const selectStudyForReview = useCallback((): StudyTelemetryContext | null => {
    const context = workflowMode === 'p2p_receive' ? contexts.p2p_receive : contexts.local

    setSeriesSelectedAt(performance.now())
    setSelectedStudy(context)

    return context
  }, [contexts, workflowMode])

  return {
    workflowMode,
    selectedStudy,
    receivedStudy: contexts.p2p_receive,
    seriesSelectedAt,
    resetForLocalScan,
    beginLocalStudy,
    beginReceivedStudy,
    enterReceivedMode,
    switchToReceivedMode,
    clearReceivedStudy,
    clearSelection,
    selectStudyForReview
  }
}
