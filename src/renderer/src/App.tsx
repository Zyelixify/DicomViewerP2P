import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Enums, RenderingEngine, type Types } from '@cornerstonejs/core'
import dicomImageLoader from '@cornerstonejs/dicom-image-loader'
import type { DiscoveredPeer, ScanResult, SeriesMetadata } from '../../shared/types'
import { SeriesBrowser } from './components/SeriesBrowser'
import { ViewerPanel } from './components/ViewerPanel'
import { WorkflowStatusRail } from './components/WorkflowStatusRail'
import { DiscoveryModal } from './components/DiscoveryModal'
import type { SeriesViewMode } from './types/ui'
import { useStudyTelemetry } from './hooks/useStudyTelemetry'
import { initialWorkflowState, workflowReducer } from './state/workflowReducer'
import { initializeCornerstone } from './utils/cornerstoneInit'
import { useSeriesThumbnails } from './hooks/useSeriesThumbnails'
import { usePeerTransferController } from './hooks/usePeerTransferController'
import { useViewerViewportController } from './hooks/useViewerViewportController'
import { useLocalScanController } from './hooks/useLocalScanController'
import { useEvaluationSession } from './hooks/useEvaluationSession'
import { useSeriesLoadController } from './hooks/useSeriesLoadController'
import {
  buildOutboundTransferProgress,
  buildSelectedStudyOfferPayload,
  buildSendStudyOptions,
  buildSeriesEntries,
  buildStudyOfferPayload,
  getActiveReceivedSeriesEntry,
  type SeriesEntry
} from './utils/appSelectors'
import { devLogger } from './utils/logger'
import { buildProgressiveReceiveViewModel, buildReceivedBrowserStatus } from './utils/progressiveReceive'
import { rangeToWindowLevel } from './utils/viewerUtils'

const VIEWPORT_ID = 'primary-stack-viewport'
const RENDERING_ENGINE_ID = 'primary-rendering-engine'
const SERIES_LOAD_CONCURRENCY = 6
const PER_FILE_TIMEOUT_MS = 10000
const SET_STACK_TIMEOUT_MS = 15000
const RETRY_SET_STACK_TIMEOUT_MS = 45000
const FALLBACK_SINGLE_IMAGE_TIMEOUT_MS = 60000
const PROGRESSIVE_VIEWER_REFRESH_BATCH_SIZE = 2
const UI_DEBOUNCE_MS = 300
const SEND_COMPLETION_CLOSE_DELAY_MS = 1400

type ReceiveOfferPrompt = {
  offerId: string
  senderDisplayName: string
  studyCount: number
  seriesCount: number
  instanceCount: number
}

const withOfferId = (offerIds: Set<string>, offerId: string) => new Set(offerIds).add(offerId)

const withoutOfferId = (offerIds: Set<string>, offerId: string) => {
  const remaining = new Set(offerIds)
  remaining.delete(offerId)
  return remaining
}

export function App() {
  const [workflow, dispatchWorkflow] = useReducer(workflowReducer, initialWorkflowState)
  const { screen, phase: workflowPhase, message: workflowMessage, error, isLoading } = workflow

  const [seriesViewMode, setSeriesViewMode] = useState<SeriesViewMode>('local')
  const [isSeriesLoading, setIsSeriesLoading] = useState(false)
  const [localScanResult, setLocalScanResult] = useState<ScanResult | null>(null)
  const [receivedScanResult, setReceivedScanResult] = useState<ScanResult | null>(null)
  const [activeSeriesUID, setActiveSeriesUID] = useState<string | null>(null)
  const [pendingSeriesToOpen, setPendingSeriesToOpen] = useState<SeriesMetadata | null>(null)
  const [seriesLoadProgress, setSeriesLoadProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [viewerStatus, setViewerStatus] = useState<string>('Idle')
  const [lastLoadMetrics, setLastLoadMetrics] = useState<{
    firstImageMs: number
    fullStackMs: number
    instanceCount: number
  } | null>(null)
  const [isDiscoveryModalOpen, setIsDiscoveryModalOpen] = useState(false)
  const [selectedStudyInstanceUIDs, setSelectedStudyInstanceUIDs] = useState<string[]>([])
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null)
  const [isReceiveModeActive, setIsReceiveModeActive] = useState(false)
  const [receiveStatusMessage, setReceiveStatusMessage] = useState('Receive mode is inactive')
  const studyTelemetry = useStudyTelemetry()
  const { selectedStudy, receivedStudy, switchToReceivedMode } = studyTelemetry
  const [confidenceFeedback, setConfidenceFeedback] = useState<'adequate' | 'inadequate' | null>(null)
  const [isConfidencePromptVisible, setIsConfidencePromptVisible] = useState(true)
  const [activeReceiveOfferId, setActiveReceiveOfferId] = useState<string | null>(null)
  // Offers the user has already acted on, so the prompt does not reappear.
  const [acceptedOfferIds, setAcceptedOfferIds] = useState<Set<string>>(new Set())
  const [acceptingOfferIds, setAcceptingOfferIds] = useState<Set<string>>(new Set())
  const [dismissedOfferIds, setDismissedOfferIds] = useState<Set<string>>(new Set())
  const [isFinishEvaluationModalOpen, setIsFinishEvaluationModalOpen] = useState(false)
  const [sendCompletionMessage, setSendCompletionMessage] = useState<string | null>(null)

  const {
    logEvaluationEvent,
    metricsWarning,
    surveyLink,
    canFinish: canFinishEvaluation,
    isFinishBlocked: isFinishEvaluationDisabled,
    isExporting: isEvaluationExporting,
    exportFeedback: evaluationExportFeedback,
    clearExportFeedback,
    exportSession,
    openSurvey
  } = useEvaluationSession()

  const viewportElementRef = useRef<HTMLDivElement>(null)
  const renderingEngineRef = useRef<RenderingEngine | null>(null)
  const imageIdMapRef = useRef<Map<string, string>>(new Map())
  const lastHandledTerminalOfferRef = useRef<string>('')
  const studyVisibleOfferIdsRef = useRef<Set<string>>(new Set())
  const reviewReadyOfferIdsRef = useRef<Set<string>>(new Set())
  const progressiveViewerRefreshTimerRef = useRef<number | null>(null)
  const sendCompletionCloseTimerRef = useRef<number | null>(null)

  const localSeriesEntries = useMemo<SeriesEntry[]>(() => buildSeriesEntries(localScanResult), [localScanResult])

  const currentScanOfferPayload = useMemo(() => {
    if (!localScanResult) {
      return null
    }

    return buildStudyOfferPayload(localScanResult.rootFolder, localScanResult.studies)
  }, [localScanResult])

  const sendStudyOptions = useMemo(() => buildSendStudyOptions(localScanResult), [localScanResult])

  const {
    peerState,
    transferState,
    isPeerActionBusy,
    peerError,
    setPeerError,
    refreshPeerState,
    stopSendDiscovery,
    startReceiveMode,
    stopReceiveMode,
    sendStudyToPeer,
    acceptIncomingOffer,
    openReceivedStudies
  } = usePeerTransferController({
    currentScanOfferPayload,
    isDiscoveryModalOpen,
    isReceiveModeActive,
    onReceiveStudyContextCreated: (context) => {
      studyTelemetry.beginReceivedStudy(context)
    },
    logEvaluationEvent
  })

  const receivedLibraryView = useMemo(
    () => buildProgressiveReceiveViewModel(receivedScanResult, transferState),
    [receivedScanResult, transferState]
  )
  const receivedSeriesEntries = receivedLibraryView.seriesEntries
  const displayedSeriesEntries = seriesViewMode === 'received' ? receivedSeriesEntries : localSeriesEntries
  const displayedRootFolder =
    seriesViewMode === 'received' ? receivedLibraryView.rootFolder : (localScanResult?.rootFolder ?? '')
  const displayedScannedFileCount =
    seriesViewMode === 'received' ? receivedLibraryView.scannedFileCount : (localScanResult?.scannedFileCount ?? 0)
  const displayedDicomFileCount =
    seriesViewMode === 'received' ? receivedLibraryView.availableDicomFileCount : (localScanResult?.dicomFileCount ?? 0)
  const displayedExpectedDicomFileCount =
    seriesViewMode === 'received' ? receivedLibraryView.expectedDicomFileCount : undefined
  const displayedElapsedMs =
    seriesViewMode === 'received' ? receivedLibraryView.elapsedMs : (localScanResult?.elapsedMs ?? 0)
  const displayedStudyCount =
    seriesViewMode === 'received' ? receivedLibraryView.studyCount : (localScanResult?.studies.length ?? 0)

  const {
    currentImageIndex,
    currentStackSize,
    currentVoiRange,
    viewportAspectRatio,
    isWindowLevelDragging,
    loadedImageIdsRef,
    applyDisplayedImage,
    resetViewport,
    setViewportIndex,
    navigateStack,
    handleViewportPointerDown,
    handleViewportPointerMove,
    handleViewportPointerUp,
    handleViewportWheelDelta
  } = useViewerViewportController({
    renderingEngineRef,
    viewportId: VIEWPORT_ID,
    isSeriesLoading
  })

  const ensureViewportReady = async () => {
    await initializeCornerstone()

    const targetElement = viewportElementRef.current
    if (!targetElement) {
      throw new Error('Viewer is not ready')
    }

    let renderingEngine = renderingEngineRef.current

    if (!renderingEngine) {
      renderingEngine = new RenderingEngine(RENDERING_ENGINE_ID)
      renderingEngineRef.current = renderingEngine
    }

    const existingViewport = renderingEngine.getViewport(VIEWPORT_ID) as
      (Types.IStackViewport & { element?: HTMLDivElement }) | undefined

    if (existingViewport?.element !== targetElement) {
      if (existingViewport) {
        try {
          renderingEngine.disableElement(VIEWPORT_ID)
        } catch (error) {
          devLogger.debug('[App] Failed to disable existing viewport', error)
        }
      }

      renderingEngine.enableElement({
        viewportId: VIEWPORT_ID,
        type: Enums.ViewportType.STACK,
        element: targetElement
      })
    }

    return renderingEngine
  }

  useEffect(() => {
    return () => {
      renderingEngineRef.current?.destroy()
      renderingEngineRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      if (progressiveViewerRefreshTimerRef.current !== null) {
        window.clearTimeout(progressiveViewerRefreshTimerRef.current)
        progressiveViewerRefreshTimerRef.current = null
      }
      if (sendCompletionCloseTimerRef.current !== null) {
        window.clearTimeout(sendCompletionCloseTimerRef.current)
        sendCompletionCloseTimerRef.current = null
      }
    }
  }, [])

  const getImageIdForFilePath = useCallback(async (filePath: string): Promise<string> => {
    const cached = imageIdMapRef.current.get(filePath)
    if (cached) {
      return cached
    }

    const buffer = await window.appApi.readDicomFile(filePath)
    const fileName = filePath.split(/[\\/]/).pop() || 'image.dcm'
    const file = new File([buffer], fileName, { type: 'application/dicom' })
    const imageId = dicomImageLoader.wadouri.fileManager.add(file)
    imageIdMapRef.current.set(filePath, imageId)
    return imageId
  }, [])

  const { seriesThumbnails, isPreparingThumbnails, preparedThumbnailsCount, totalSeriesCount, resetSeriesThumbnails } =
    useSeriesThumbnails({
      enabled: displayedSeriesEntries.length > 0 && screen === 'series',
      seriesEntries: displayedSeriesEntries,
      perFileTimeoutMs: PER_FILE_TIMEOUT_MS,
      getImageIdForFilePath
    })

  const {
    handlePickFolder,
    openSeriesInViewer,
    scanReceivedStudies,
    handleOpenReceivedStudies,
    goToSeriesScreen: baseGoToSeriesScreen
  } = useLocalScanController({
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
  })

  const { invalidateLoadSession } = useSeriesLoadController({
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
    viewportId: VIEWPORT_ID,
    loadedImageIdsRef,
    currentImageIndex,
    applyDisplayedImage,
    studyTelemetry,
    perFileTimeoutMs: PER_FILE_TIMEOUT_MS,
    setStackTimeoutMs: SET_STACK_TIMEOUT_MS,
    retrySetStackTimeoutMs: RETRY_SET_STACK_TIMEOUT_MS,
    fallbackSingleImageTimeoutMs: FALLBACK_SINGLE_IMAGE_TIMEOUT_MS,
    concurrency: SERIES_LOAD_CONCURRENCY,
    logEvaluationEvent
  })

  const goToSeriesScreen = () => {
    invalidateLoadSession()
    studyTelemetry.clearSelection()
    baseGoToSeriesScreen()
  }

  const availableReceivingPeers = (peerState?.peers || []).map((peer) => ({
    ...peer,
    displayName: peer.displayName?.trim() || `Device ${peer.peerId.slice(0, 8)}`
  }))

  const canSendCurrentStudy = Boolean(currentScanOfferPayload)

  const pendingReceiveOffer = useMemo<ReceiveOfferPrompt | null>(() => {
    if (!isReceiveModeActive || isPeerActionBusy) {
      return null
    }

    const nextOffer = transferState?.inboundStudyOffers.find(
      (offer) =>
        !acceptedOfferIds.has(offer.offerId) &&
        !acceptingOfferIds.has(offer.offerId) &&
        !dismissedOfferIds.has(offer.offerId)
    )

    if (!nextOffer) {
      return null
    }

    return {
      offerId: nextOffer.offerId,
      senderDisplayName: nextOffer.senderDisplayName,
      studyCount: nextOffer.studyCount,
      seriesCount: nextOffer.seriesCount,
      instanceCount: nextOffer.instanceCount
    }
  }, [
    acceptedOfferIds,
    acceptingOfferIds,
    dismissedOfferIds,
    isPeerActionBusy,
    isReceiveModeActive,
    transferState?.inboundStudyOffers
  ])

  const outboundTransferProgress = useMemo(() => buildOutboundTransferProgress(transferState), [transferState])

  const activeLocalSeriesEntry =
    localSeriesEntries.find((entry) => entry.series.seriesInstanceUID === activeSeriesUID) ?? null

  const activeReceivedSeriesEntry = getActiveReceivedSeriesEntry(
    receivedSeriesEntries,
    activeSeriesUID,
    activeReceiveOfferId
  )

  const activeViewerSeries =
    seriesViewMode === 'received'
      ? (activeReceivedSeriesEntry?.series ?? null)
      : (activeLocalSeriesEntry?.series ?? null)

  const handleBackToPick = () => {
    dispatchWorkflow({ type: 'returned-to-pick' })
  }

  const handleOpenLocalFolder = async () => {
    setSeriesViewMode('local')
    await handlePickFolder()
  }

  const handleOpenReceiveBrowser = async () => {
    setSeriesViewMode('received')
    const hasStableReceivedLibrary = Boolean(receivedScanResult)
    const hasLiveReceiveState = receivedLibraryView.offers.length > 0

    if (!hasStableReceivedLibrary && !hasLiveReceiveState) {
      await handleOpenReceivedStudies()
      return
    }

    studyTelemetry.switchToReceivedMode()
    dispatchWorkflow({
      type: 'series-ready',
      showSeriesScreen: true,
      message: receivedLibraryView.offers.some((offer) => offer.hasOpenableSeries)
        ? 'Received studies are visible. Review can begin before transfer completes.'
        : receivedLibraryView.offers.length > 0
          ? 'Incoming studies are visible. Review unlocks as images arrive.'
          : 'Received studies are ready. Select a series to open.'
    })
  }

  const handleEnableReceiveMode = async () => {
    logEvaluationEvent({
      eventType: 'receive_clicked',
      workflowMode: 'p2p_receive'
    })

    setPeerError(null)
    studyTelemetry.clearReceivedStudy()
    studyVisibleOfferIdsRef.current.clear()
    reviewReadyOfferIdsRef.current.clear()
    lastHandledTerminalOfferRef.current = ''
    setAcceptingOfferIds(new Set())
    setDismissedOfferIds(new Set())
    setActiveReceiveOfferId(null)
    setReceiveStatusMessage('Entering receive mode…')
    try {
      await startReceiveMode()
      setIsReceiveModeActive(true)
      setReceiveStatusMessage('Waiting for an incoming study…')
    } catch (error) {
      devLogger.debug('[App] Failed to enter receive mode', error)
      setIsReceiveModeActive(false)
      setReceiveStatusMessage('Could not enter receive mode')
    }
  }

  const handleDisableReceiveMode = async () => {
    setPeerError(null)
    setReceiveStatusMessage('Stopping receive mode…')
    try {
      await stopReceiveMode()
      setIsReceiveModeActive(false)
      setAcceptedOfferIds(new Set())
      setAcceptingOfferIds(new Set())
      setDismissedOfferIds(new Set())
      studyVisibleOfferIdsRef.current.clear()
      reviewReadyOfferIdsRef.current.clear()
      studyTelemetry.clearReceivedStudy()
      setActiveReceiveOfferId(null)
      setReceiveStatusMessage('Receive mode is inactive')
    } catch (error) {
      devLogger.debug('[App] Failed to exit receive mode', error)
      setReceiveStatusMessage('Could not stop receive mode')
    }
  }

  const handleClearReceivedCache = async () => {
    setPeerError(null)
    setReceiveStatusMessage('Clearing received cache…')

    try {
      await window.appApi.clearTransferInbox()
      setReceivedScanResult(null)
      setAcceptedOfferIds(new Set())
      setAcceptingOfferIds(new Set())
      studyVisibleOfferIdsRef.current.clear()
      reviewReadyOfferIdsRef.current.clear()
      setReceiveStatusMessage('Received cache cleared')
    } catch (error) {
      devLogger.debug('[App] Failed to clear received cache', error)
      setReceiveStatusMessage('Could not clear received cache')
    }
  }

  const handleOpenSendStudy = async () => {
    logEvaluationEvent({
      eventType: 'send_clicked',
      workflowMode: 'p2p_send'
    })

    setPeerError(null)
    setSendCompletionMessage(null)
    if (sendCompletionCloseTimerRef.current !== null) {
      window.clearTimeout(sendCompletionCloseTimerRef.current)
      sendCompletionCloseTimerRef.current = null
    }
    setIsDiscoveryModalOpen(true)
    setSelectedStudyInstanceUIDs([])
    setSelectedPeerId(null)
    await refreshPeerState()
  }

  // Memoized because the terminal-offer effect depends on it.
  const handleCloseSendStudy = useCallback(async () => {
    if (sendCompletionCloseTimerRef.current !== null) {
      window.clearTimeout(sendCompletionCloseTimerRef.current)
      sendCompletionCloseTimerRef.current = null
    }

    setSendCompletionMessage(null)
    setIsDiscoveryModalOpen(false)
    setSelectedStudyInstanceUIDs([])
    setSelectedPeerId(null)

    if (!isReceiveModeActive) {
      await stopSendDiscovery()
    }
  }, [isReceiveModeActive, stopSendDiscovery])

  const handleSendStudyToPeer = async (peer: DiscoveredPeer) => {
    if (!canSendCurrentStudy) {
      return
    }

    setPeerError(null)

    const selectedOfferPayload = buildSelectedStudyOfferPayload(localScanResult, selectedStudyInstanceUIDs)
    if (!selectedOfferPayload || selectedOfferPayload.instanceCount <= 0) {
      setPeerError('Select at least one study with transferable DICOM files before sending.')
      return
    }

    setSelectedPeerId(peer.peerId)
    setSendCompletionMessage(null)
    try {
      await sendStudyToPeer(peer, selectedOfferPayload)
    } catch (error) {
      devLogger.debug(`[App] Failed sending studies to ${peer.peerId}`, error)
      setSelectedPeerId(null)
    }
  }

  useEffect(() => {
    if (outboundTransferProgress?.isComplete || outboundTransferProgress?.hasError) {
      setSelectedPeerId(null)
    }
  }, [outboundTransferProgress?.hasError, outboundTransferProgress?.isComplete])

  const handleAcceptReceiveOffer = async () => {
    if (!pendingReceiveOffer) {
      return
    }

    const offerId = pendingReceiveOffer.offerId
    studyVisibleOfferIdsRef.current.delete(offerId)
    setAcceptingOfferIds((previous) => withOfferId(previous, offerId))
    setPeerError(null)

    try {
      await acceptIncomingOffer(offerId)
      setAcceptedOfferIds((previous) => withOfferId(previous, offerId))
      setActiveReceiveOfferId(offerId)
      setReceiveStatusMessage('Receiving files…')
    } finally {
      setAcceptingOfferIds((previous) => withoutOfferId(previous, offerId))
    }
  }

  const activeReceiveOfferSummary =
    receivedLibraryView.offers.find((offer) => offer.offerId === activeReceiveOfferId) ?? null

  useEffect(() => {
    if (!isReceiveModeActive || !activeReceiveOfferId || !receivedStudy || !activeReceiveOfferSummary) {
      return
    }

    if (!studyVisibleOfferIdsRef.current.has(activeReceiveOfferId)) {
      logEvaluationEvent({
        eventType: 'study_visible',
        workflowMode: 'p2p_receive',
        studyId: receivedStudy.studyId,
        details: {
          offerId: activeReceiveOfferId,
          availableInstanceCount: activeReceiveOfferSummary.availableInstanceCount,
          expectedInstanceCount: activeReceiveOfferSummary.expectedInstanceCount
        }
      })
      studyVisibleOfferIdsRef.current.add(activeReceiveOfferId)
    }

    if (!activeReceiveOfferSummary.hasOpenableSeries) {
      return
    }

    const hasAlreadyAnnouncedOpenableSeries = reviewReadyOfferIdsRef.current.has(activeReceiveOfferId)

    if (!hasAlreadyAnnouncedOpenableSeries) {
      setReceiveStatusMessage('First files received. You can review while transfer continues.')

      // Only pull the user forward from the pick screen; never interrupt the viewer.
      if (screen !== 'viewer') {
        if (screen === 'pick') {
          setSeriesViewMode('received')
          switchToReceivedMode()
        }

        dispatchWorkflow({
          type: 'series-ready',
          message: 'Incoming study is ready for progressive review.',
          showSeriesScreen: screen === 'pick'
        })
      }

      reviewReadyOfferIdsRef.current.add(activeReceiveOfferId)
    }
  }, [
    activeReceiveOfferId,
    activeReceiveOfferSummary,
    isReceiveModeActive,
    logEvaluationEvent,
    receivedStudy,
    screen,
    switchToReceivedMode
  ])

  useEffect(() => {
    if (!transferState?.lastTerminalOffer) {
      return
    }

    const terminal = transferState.lastTerminalOffer
    const token = `${terminal.workflowMode}:${terminal.offerId}:${terminal.status}:${terminal.at}`
    if (token === lastHandledTerminalOfferRef.current) {
      return
    }
    lastHandledTerminalOfferRef.current = token

    if (terminal.workflowMode === 'p2p_send' && terminal.status === 'completed' && isDiscoveryModalOpen) {
      setSelectedPeerId(null)
      setSendCompletionMessage('Transfer complete. Closing…')

      if (sendCompletionCloseTimerRef.current !== null) {
        window.clearTimeout(sendCompletionCloseTimerRef.current)
      }

      sendCompletionCloseTimerRef.current = window.setTimeout(() => {
        sendCompletionCloseTimerRef.current = null
        void handleCloseSendStudy()
      }, SEND_COMPLETION_CLOSE_DELAY_MS)
    }

    if (terminal.workflowMode === 'p2p_receive' && terminal.status === 'completed') {
      void scanReceivedStudies()
    }

    if (terminal.workflowMode === 'p2p_receive' && terminal.offerId === activeReceiveOfferId) {
      if (terminal.status === 'completed') {
        setReceiveStatusMessage('Receive complete')

        if (screen !== 'viewer') {
          setSeriesViewMode('received')
          switchToReceivedMode()
          dispatchWorkflow({
            type: 'series-ready',
            message: 'Receive complete. Received studies are ready to review.',
            showSeriesScreen: true
          })
        }
        setActiveReceiveOfferId(null)
      } else {
        setActiveReceiveOfferId(null)
        setReceiveStatusMessage('Receive finished with errors')
      }
    }
  }, [
    activeReceiveOfferId,
    isDiscoveryModalOpen,
    handleCloseSendStudy,
    scanReceivedStudies,
    screen,
    switchToReceivedMode,
    transferState?.lastTerminalOffer
  ])

  useEffect(() => {
    if (transferState?.lastEvent !== 'transfer inbox cleared') {
      return
    }

    setReceivedScanResult(null)
  }, [transferState?.lastEvent])

  useEffect(() => {
    if (progressiveViewerRefreshTimerRef.current !== null) {
      window.clearTimeout(progressiveViewerRefreshTimerRef.current)
      progressiveViewerRefreshTimerRef.current = null
    }

    if (screen !== 'viewer' || seriesViewMode !== 'received' || !activeReceivedSeriesEntry?.series || isSeriesLoading) {
      return
    }

    const nextSeries = activeReceivedSeriesEntry.series

    if (pendingSeriesToOpen?.seriesInstanceUID === nextSeries.seriesInstanceUID) {
      return
    }

    const availableInstanceCount = nextSeries.instances.length
    const loadedInstanceCount = loadedImageIdsRef.current.length
    if (availableInstanceCount === 0 || availableInstanceCount <= loadedInstanceCount) {
      return
    }

    const expectedInstanceCount = nextSeries.expectedInstanceCount ?? availableInstanceCount
    const hasReachedRefreshBatch = availableInstanceCount - loadedInstanceCount >= PROGRESSIVE_VIEWER_REFRESH_BATCH_SIZE
    const isSeriesComplete = expectedInstanceCount > 0 && availableInstanceCount >= expectedInstanceCount
    const queueViewerRefresh = () => {
      const latestLoadedCount = loadedImageIdsRef.current.length
      if (latestLoadedCount >= nextSeries.instances.length || isSeriesLoading) {
        return
      }

      setPendingSeriesToOpen(nextSeries)
    }

    const scheduleViewerRefresh = (delayMs: number) => {
      progressiveViewerRefreshTimerRef.current = window.setTimeout(() => {
        progressiveViewerRefreshTimerRef.current = null
        queueViewerRefresh()
      }, delayMs)
    }

    if (hasReachedRefreshBatch || isSeriesComplete) {
      queueViewerRefresh()
      return
    }

    scheduleViewerRefresh(UI_DEBOUNCE_MS)

    return () => {
      if (progressiveViewerRefreshTimerRef.current !== null) {
        window.clearTimeout(progressiveViewerRefreshTimerRef.current)
        progressiveViewerRefreshTimerRef.current = null
      }
    }
  }, [activeReceivedSeriesEntry, isSeriesLoading, loadedImageIdsRef, pendingSeriesToOpen, screen, seriesViewMode])

  useEffect(() => {
    if (!lastLoadMetrics || !selectedStudy) {
      return
    }

    logEvaluationEvent({
      eventType: 'viewer_series_loaded',
      workflowMode: selectedStudy.workflowMode,
      studyId: selectedStudy.studyId,
      elapsedMs: Math.round(lastLoadMetrics.fullStackMs),
      seriesCount: 1,
      instanceCount: lastLoadMetrics.instanceCount,
      details: {
        firstImageMs: lastLoadMetrics.firstImageMs,
        fullStackMs: lastLoadMetrics.fullStackMs,
        instanceCount: lastLoadMetrics.instanceCount
      }
    })
  }, [lastLoadMetrics, logEvaluationEvent, selectedStudy])

  useEffect(() => {
    if (screen !== 'viewer') {
      setIsConfidencePromptVisible(true)
    }
  }, [screen])

  const submitConfidenceFeedback = (value: 'adequate' | 'inadequate') => {
    setConfidenceFeedback(value)
    if (!selectedStudy) {
      return
    }

    logEvaluationEvent({
      eventType: 'viewer_confidence_feedback',
      workflowMode: selectedStudy.workflowMode,
      studyId: selectedStudy.studyId,
      confidenceScore: value === 'adequate' ? 1 : 0,
      details: { value }
    })
  }

  const handleOpenSeriesFolder = async (folderPath: string) => {
    try {
      await window.appApi.openFolderInSystem(folderPath)
    } catch (error) {
      devLogger.debug(`[App] Failed opening folder in system explorer: ${folderPath}`, error)
      dispatchWorkflow({ type: 'error-raised', error: 'Could not open folder in the system file explorer.' })
    }
  }

  const shouldHideWorkflowRail =
    (screen === 'viewer' && workflowPhase === 'viewer-ready') ||
    (screen === 'pick' && workflowPhase === 'idle') ||
    (screen === 'series' && workflowPhase === 'series-ready') ||
    workflowPhase === 'scanning'

  const receivedBrowserStatusMessage = buildReceivedBrowserStatus(activeReceiveOfferSummary, receiveStatusMessage)

  const seriesBrowserHeaderActions =
    seriesViewMode === 'received'
      ? [
          {
            id: 'receive-toggle',
            label: isReceiveModeActive ? 'Stop Receiving' : 'Start Receiving',
            disabled: isPeerActionBusy,
            onClick: () => {
              void (isReceiveModeActive ? handleDisableReceiveMode() : handleEnableReceiveMode())
            }
          },
          {
            id: 'refresh-received',
            label: 'Refresh Received Studies',
            variant: 'secondary' as const,
            disabled: isPeerActionBusy || isLoading,
            onClick: () => {
              void handleOpenReceivedStudies()
            }
          },
          {
            id: 'clear-cache',
            label: 'Clear Received Cache',
            variant: 'secondary' as const,
            disabled: isPeerActionBusy,
            onClick: () => {
              void handleClearReceivedCache()
            }
          }
        ]
      : [
          {
            id: 'send-study',
            label: 'Send Study',
            disabled: !canSendCurrentStudy || isPeerActionBusy,
            onClick: () => {
              void handleOpenSendStudy()
            }
          }
        ]

  return (
    <main className="page">
      <header className="app-header">
        <h1>Peer-to-Peer DICOM Viewer</h1>
        <div className="app-header-actions">
          {canFinishEvaluation ? (
            <button
              className="primary-button"
              disabled={isFinishEvaluationDisabled}
              onClick={() => {
                if (isFinishEvaluationDisabled) {
                  return
                }
                clearExportFeedback()
                setIsFinishEvaluationModalOpen(true)
              }}
            >
              Finish Evaluation
            </button>
          ) : null}
        </div>
      </header>

      {!shouldHideWorkflowRail ? (
        <WorkflowStatusRail
          phase={workflowPhase}
          message={workflowMessage}
          elapsedMs={screen === 'series' ? displayedElapsedMs || undefined : undefined}
          progress={isSeriesLoading ? seriesLoadProgress : null}
        />
      ) : null}

      {error ? <p className="error">{error}</p> : null}
      {peerError && !isDiscoveryModalOpen ? <p className="error">{peerError}</p> : null}
      {metricsWarning ? <p className="error">{metricsWarning}</p> : null}

      {isFinishEvaluationModalOpen ? (
        <div className="discovery-modal-overlay" role="dialog" aria-modal="true" aria-label="Finish evaluation">
          <section className="discovery-modal finish-evaluation-modal">
            <header>
              <h3>Finish Evaluation</h3>
            </header>

            <section className="transfer-progress-panel finish-evaluation-section">
              <h4>Export Evaluation Data</h4>
              <p className="muted">Download your evaluation data as a JSON file.</p>
              <p className="muted">You will upload this file in the survey form.</p>
              <button
                className="primary-button"
                disabled={isEvaluationExporting}
                onClick={() => {
                  void exportSession()
                }}
              >
                {isEvaluationExporting ? 'Saving…' : 'Download JSON'}
              </button>
            </section>

            {surveyLink ? (
              <section className="transfer-progress-panel finish-evaluation-section">
                <h4>Complete Online Survey</h4>
                <p className="muted">After saving your evaluation file, please complete the survey.</p>
                <button
                  className="secondary-button"
                  onClick={() => {
                    void openSurvey()
                  }}
                >
                  Open Survey
                </button>
              </section>
            ) : null}

            {evaluationExportFeedback ? (
              <p className={evaluationExportFeedback.type === 'error' ? 'error' : 'status-banner'}>
                {evaluationExportFeedback.message}
              </p>
            ) : null}

            <div className="discovery-modal-actions">
              <button
                className="secondary-button"
                onClick={() => {
                  setIsFinishEvaluationModalOpen(false)
                }}
              >
                Close
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {pendingReceiveOffer ? (
        <div
          className="discovery-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Incoming study transfer request"
        >
          <section className="discovery-modal">
            <header>
              <h3>Incoming Study Transfer</h3>
              <p className="muted">
                {pendingReceiveOffer.senderDisplayName || 'Unknown sender'} wants to send studies to this device.
              </p>
            </header>
            <section className="transfer-progress-panel" aria-live="polite">
              <p className="muted">
                {pendingReceiveOffer.studyCount} studies · {pendingReceiveOffer.seriesCount} series ·{' '}
                {pendingReceiveOffer.instanceCount} instances
              </p>
            </section>
            <div className="discovery-modal-actions">
              <button
                className="secondary-button"
                disabled={isPeerActionBusy}
                onClick={() => {
                  setDismissedOfferIds((previous) => withOfferId(previous, pendingReceiveOffer.offerId))
                  setReceiveStatusMessage('Transfer request declined')
                }}
              >
                Decline
              </button>
              <button
                className="primary-button"
                disabled={isPeerActionBusy}
                onClick={() => {
                  void handleAcceptReceiveOffer()
                }}
              >
                Accept
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {screen === 'pick' ? (
        <section className="pick-screen">
          <h2>Open a DICOM study folder</h2>
          <p className="screen-subtitle">Open a local folder or browse previously received studies.</p>
          <div className="pick-actions">
            <button
              disabled={isLoading}
              className="primary-button"
              onClick={() => {
                void handleOpenLocalFolder()
              }}
            >
              {isLoading ? 'Scanning folder…' : 'Open Local Folder'}
            </button>
            <button
              disabled={isLoading}
              className="secondary-button"
              onClick={() => {
                void handleOpenReceiveBrowser()
              }}
            >
              Open Received Studies
            </button>
          </div>
        </section>
      ) : null}

      {screen === 'series' ? (
        <SeriesBrowser
          title={seriesViewMode === 'received' ? 'Received Studies' : 'Series Browser'}
          rootFolder={displayedRootFolder}
          scannedFileCount={displayedScannedFileCount}
          dicomFileCount={displayedDicomFileCount}
          expectedDicomFileCount={displayedExpectedDicomFileCount}
          elapsedMs={displayedElapsedMs}
          studyCount={displayedStudyCount}
          seriesEntries={displayedSeriesEntries}
          thumbnails={seriesThumbnails}
          isPreparingThumbnails={isPreparingThumbnails}
          preparedThumbnailsCount={preparedThumbnailsCount}
          totalSeriesCount={totalSeriesCount}
          activeSeriesUID={activeSeriesUID}
          isSeriesLoading={isSeriesLoading}
          statusMessage={seriesViewMode === 'received' ? receivedBrowserStatusMessage : undefined}
          headerActions={seriesBrowserHeaderActions}
          onLoadSeries={openSeriesInViewer}
          onOpenFolder={handleOpenSeriesFolder}
          onBack={handleBackToPick}
        />
      ) : null}

      {screen === 'viewer' ? (
        <section className="viewer-screen">
          <ViewerPanel
            viewerStatus={viewerStatus}
            currentVoiRange={currentVoiRange}
            currentImageIndex={currentImageIndex}
            currentStackSize={currentStackSize}
            isSeriesLoading={isSeriesLoading}
            seriesLoadProgress={seriesLoadProgress}
            isWindowLevelDragging={isWindowLevelDragging}
            viewportAspectRatio={viewportAspectRatio}
            viewportElementRef={viewportElementRef}
            rangeToWindowLevel={rangeToWindowLevel}
            onPrevSlice={() => {
              void navigateStack('prev')
            }}
            onNextSlice={() => {
              void navigateStack('next')
            }}
            onSliderChange={(index) => {
              void setViewportIndex(index)
            }}
            onViewportPointerDown={handleViewportPointerDown}
            onViewportPointerMove={handleViewportPointerMove}
            onViewportPointerUp={handleViewportPointerUp}
            onViewportPointerCancel={handleViewportPointerUp}
            onViewportWheelDelta={handleViewportWheelDelta}
            onBackToSeries={goToSeriesScreen}
            confidenceFeedback={confidenceFeedback}
            isConfidencePromptVisible={isConfidencePromptVisible}
            onConfidenceFeedback={submitConfidenceFeedback}
            onDismissConfidencePrompt={() => {
              setIsConfidencePromptVisible(false)
            }}
            activeSeries={activeViewerSeries}
            sourceLabel={seriesViewMode === 'received' ? 'Received series' : 'Local series'}
          />
        </section>
      ) : null}

      <DiscoveryModal
        isOpen={isDiscoveryModalOpen}
        devices={availableReceivingPeers}
        studies={sendStudyOptions.map((study) => ({
          ...study,
          selected: selectedStudyInstanceUIDs.includes(study.studyInstanceUID)
        }))}
        selectedPeerId={selectedPeerId}
        transferProgress={outboundTransferProgress}
        completionMessage={sendCompletionMessage}
        isBusy={isPeerActionBusy}
        errorMessage={peerError}
        onToggleStudy={(studyInstanceUID) => {
          setSelectedStudyInstanceUIDs((previous) =>
            previous.includes(studyInstanceUID)
              ? previous.filter((item) => item !== studyInstanceUID)
              : [...previous, studyInstanceUID]
          )
        }}
        onClose={() => {
          void handleCloseSendStudy()
        }}
        onRefresh={() => {
          void refreshPeerState()
        }}
        onSelectDevice={(peer) => {
          void handleSendStudyToPeer(peer)
        }}
      />
    </main>
  )
}
