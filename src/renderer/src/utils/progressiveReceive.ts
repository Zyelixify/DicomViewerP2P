import type {
  ReceiveProgressStatus,
  ScanResult,
  SeriesManifestSummary,
  SeriesMetadata,
  StudyManifestSummary,
  TransferFileDescriptor,
  TransferFileProgress,
  TransferSessionState
} from '../../../shared/types'

export const RECEIVE_PROGRESS_LABEL: Record<ReceiveProgressStatus, string> = {
  receiving: 'Receiving',
  complete: 'Complete',
  partial: 'Partial',
  failed: 'Failed'
}

export type ProgressiveReceiveSeriesEntry = {
  studyInstanceUID: string
  patientName: string
  series: SeriesMetadata
}

export type ProgressiveReceiveOfferSummary = {
  offerId: string
  studyCount: number
  seriesCount: number
  expectedInstanceCount: number
  availableInstanceCount: number
  hasOpenableSeries: boolean
  isComplete: boolean
  hasErrors: boolean
}

export type ProgressiveReceiveViewModel = {
  rootFolder: string
  studyCount: number
  seriesCount: number
  scannedFileCount: number
  availableDicomFileCount: number
  expectedDicomFileCount?: number
  elapsedMs: number
  seriesEntries: ProgressiveReceiveSeriesEntry[]
  offers: ProgressiveReceiveOfferSummary[]
}

type SeriesEntryMapValue = {
  entry: ProgressiveReceiveSeriesEntry
  order: number
}

function normalizeForSort(value?: string) {
  return (value ?? '').trim().toLowerCase()
}

const TRANSFER_STATUS_SORT_ORDER = new Map<TransferFileProgress['status'], number>([
  ['complete', 0],
  ['receiving', 1],
  ['retrying', 2],
  ['error', 3]
])

function compareTransferFileProgress(a: TransferFileProgress, b: TransferFileProgress) {
  const aOrder = TRANSFER_STATUS_SORT_ORDER.get(a.status) ?? 99
  const bOrder = TRANSFER_STATUS_SORT_ORDER.get(b.status) ?? 99
  if (aOrder !== bOrder) {
    return aOrder - bOrder
  }

  return normalizeForSort(a.fileName).localeCompare(normalizeForSort(b.fileName))
}

function createSeriesKey(studyInstanceUID: string, seriesInstanceUID: string) {
  return `${studyInstanceUID}::${seriesInstanceUID}`
}

function createEmptyScanResult(transferState: TransferSessionState | null): ScanResult {
  return {
    rootFolder: transferState?.inboxDirectory ?? '',
    studies: [],
    scannedFileCount: 0,
    dicomFileCount: 0,
    elapsedMs: 0
  }
}

function buildReceivedSeriesEntryMap(scanResult: ScanResult) {
  const map = new Map<string, SeriesEntryMapValue>()
  let order = 0

  for (const study of scanResult.studies) {
    for (const series of study.series) {
      map.set(createSeriesKey(study.studyInstanceUID, series.seriesInstanceUID), {
        entry: {
          studyInstanceUID: study.studyInstanceUID,
          patientName: study.patientName,
          series
        },
        order
      })
      order += 1
    }
  }

  return map
}

function createInstancePool(instances: SeriesMetadata['instances']) {
  const pool = new Map<string, SeriesMetadata['instances']>()

  for (const instance of instances) {
    const existing = pool.get(instance.sopInstanceUID)
    if (existing) {
      existing.push(instance)
      continue
    }

    pool.set(instance.sopInstanceUID, [instance])
  }

  return pool
}

function sortDescriptors(descriptors: TransferFileDescriptor[]) {
  return [...descriptors].sort((a, b) => {
    const aNumber = a.instanceNumber ?? Number.MAX_SAFE_INTEGER
    const bNumber = b.instanceNumber ?? Number.MAX_SAFE_INTEGER
    if (aNumber !== bNumber) {
      return aNumber - bNumber
    }

    const bySop = normalizeForSort(a.sopInstanceUID).localeCompare(normalizeForSort(b.sopInstanceUID))
    if (bySop !== 0) {
      return bySop
    }

    return normalizeForSort(a.fileName).localeCompare(normalizeForSort(b.fileName))
  })
}

function buildAvailableInstances(
  descriptors: TransferFileDescriptor[],
  scannedInstances: SeriesMetadata['instances'],
  progressByFileId: Map<string, TransferFileProgress>
) {
  const instancePool = createInstancePool(scannedInstances)
  const availableInstances: SeriesMetadata['instances'] = []
  let transientInstanceCount = 0

  for (const descriptor of descriptors) {
    const instancesForSop = instancePool.get(descriptor.sopInstanceUID)
    const matchedInstance = instancesForSop?.shift()
    if (matchedInstance) {
      availableInstances.push(matchedInstance)
      continue
    }

    const progress = progressByFileId.get(descriptor.fileId)
    if (progress?.status !== 'complete' || !progress.savedToPath) {
      continue
    }

    availableInstances.push({
      sopInstanceUID: descriptor.sopInstanceUID,
      filePath: progress.savedToPath,
      transferFileId: descriptor.fileId,
      transferSyntaxUID: descriptor.transferSyntaxUID,
      instanceNumber: descriptor.instanceNumber
    })
    transientInstanceCount += 1
  }

  return {
    availableInstances,
    transientInstanceCount
  }
}

function buildProgressByOfferId(transferState: TransferSessionState | null) {
  const progressByOfferId = new Map<string, Map<string, TransferFileProgress>>()

  if (!transferState) {
    return progressByOfferId
  }

  for (const transfer of transferState.inboundFileTransfers) {
    let transfersForOffer = progressByOfferId.get(transfer.offerId)
    if (!transfersForOffer) {
      transfersForOffer = new Map<string, TransferFileProgress>()
      progressByOfferId.set(transfer.offerId, transfersForOffer)
    }

    const existing = transfersForOffer.get(transfer.fileId)
    if (!existing || compareTransferFileProgress(transfer, existing) < 0) {
      transfersForOffer.set(transfer.fileId, transfer)
    }
  }

  return progressByOfferId
}

// What the series browser shows for the offer being received; falls back to the
// receive-mode message once there is no offer in flight.
export function buildReceivedBrowserStatus(
  activeOffer: ProgressiveReceiveOfferSummary | null,
  receiveStatusMessage: string
): string {
  if (activeOffer?.hasErrors) {
    return activeOffer.hasOpenableSeries ? 'Partial study available' : 'Transfer finished with errors'
  }

  if (activeOffer && !activeOffer.isComplete) {
    return 'Transfer in progress'
  }

  return receiveStatusMessage
}

function resolveReceiveProgressStatus(counts: {
  expectedInstanceCount: number
  availableInstanceCount: number
  failedInstanceCount: number
  activeInstanceCount: number
}): ReceiveProgressStatus | undefined {
  const { expectedInstanceCount, availableInstanceCount, failedInstanceCount, activeInstanceCount } = counts

  if (expectedInstanceCount <= 0) {
    return undefined
  }

  // Nothing is still in flight, so the counts below are final.
  const isSettled = activeInstanceCount === 0

  if (availableInstanceCount >= expectedInstanceCount && failedInstanceCount === 0 && isSettled) {
    return 'complete'
  }

  if (!isSettled || failedInstanceCount === 0) {
    return 'receiving'
  }

  return availableInstanceCount > 0 ? 'partial' : 'failed'
}

type SeriesProgress = {
  entry: ProgressiveReceiveSeriesEntry
  expectedInstanceCount: number
  availableInstanceCount: number
  failedInstanceCount: number
  activeInstanceCount: number
  transientInstanceCount: number
}

// Merges what the sender declared for one series with what has actually landed on
// disk, so a partially received series is still openable.
function buildSeriesProgress(input: {
  offerId: string
  study: StudyManifestSummary
  summarySeries: SeriesManifestSummary
  descriptors: TransferFileDescriptor[]
  existingEntry: ProgressiveReceiveSeriesEntry | undefined
  progressByFileId: Map<string, TransferFileProgress>
}): SeriesProgress {
  const { offerId, study, summarySeries, descriptors, existingEntry, progressByFileId } = input
  const scannedInstances = existingEntry?.series.instances ?? []

  const { availableInstances, transientInstanceCount } =
    descriptors.length > 0
      ? buildAvailableInstances(descriptors, scannedInstances, progressByFileId)
      : { availableInstances: scannedInstances, transientInstanceCount: 0 }

  const availableInstanceCount = availableInstances.length
  const expectedInstanceCount =
    summarySeries.instanceCount > 0
      ? summarySeries.instanceCount
      : Math.max(availableInstanceCount, descriptors.length, scannedInstances.length)

  let failedInstanceCount = 0
  let activeInstanceCount = 0
  for (const descriptor of descriptors) {
    const status = progressByFileId.get(descriptor.fileId)?.status
    if (status === 'error') {
      failedInstanceCount += 1
    } else if (status === 'receiving' || status === 'retrying') {
      activeInstanceCount += 1
    }
  }

  return {
    entry: {
      studyInstanceUID: study.studyInstanceUID,
      patientName: existingEntry?.patientName || study.patientName,
      series: {
        seriesInstanceUID: summarySeries.seriesInstanceUID,
        modality: existingEntry?.series.modality || summarySeries.modality,
        seriesDescription: existingEntry?.series.seriesDescription || summarySeries.seriesDescription,
        instances: availableInstances,
        expectedInstanceCount,
        availableInstanceCount,
        receiveProgressStatus: resolveReceiveProgressStatus({
          expectedInstanceCount,
          availableInstanceCount,
          failedInstanceCount,
          activeInstanceCount
        }),
        receiveOfferId: offerId
      }
    },
    expectedInstanceCount,
    availableInstanceCount,
    failedInstanceCount,
    activeInstanceCount,
    transientInstanceCount
  }
}

export function buildProgressiveReceiveViewModel(
  receivedScanResult: ScanResult | null,
  transferState: TransferSessionState | null
): ProgressiveReceiveViewModel {
  const stableScanResult = receivedScanResult ?? createEmptyScanResult(transferState)
  const seriesEntriesByKey = buildReceivedSeriesEntryMap(stableScanResult)
  const progressByOfferId = buildProgressByOfferId(transferState)
  const offers: ProgressiveReceiveOfferSummary[] = []
  let nextOrder = seriesEntriesByKey.size
  let extraAvailableInstanceCount = 0
  let remainingExpectedInstanceCount = 0

  for (const manifest of transferState?.inboundStudyManifests ?? []) {
    const progressByFileId = progressByOfferId.get(manifest.offerId) ?? new Map<string, TransferFileProgress>()
    let offerAvailableCount = 0
    let offerHasErrors = false
    let offerHasOpenableSeries = false
    let offerIsComplete = true

    for (const study of manifest.payload.studies) {
      for (const summarySeries of study.series) {
        const descriptors = sortDescriptors(
          manifest.payload.files.filter(
            (file) =>
              file.studyInstanceUID === study.studyInstanceUID &&
              file.seriesInstanceUID === summarySeries.seriesInstanceUID
          )
        )

        const seriesKey = createSeriesKey(study.studyInstanceUID, summarySeries.seriesInstanceUID)
        const existingEntry = seriesEntriesByKey.get(seriesKey)
        const progress = buildSeriesProgress({
          offerId: manifest.offerId,
          study,
          summarySeries,
          descriptors,
          existingEntry: existingEntry?.entry,
          progressByFileId
        })

        offerAvailableCount += progress.availableInstanceCount
        offerHasErrors = offerHasErrors || progress.failedInstanceCount > 0
        offerHasOpenableSeries = offerHasOpenableSeries || progress.availableInstanceCount > 0
        offerIsComplete = offerIsComplete && progress.entry.series.receiveProgressStatus === 'complete'
        extraAvailableInstanceCount += progress.transientInstanceCount
        remainingExpectedInstanceCount += Math.max(0, progress.expectedInstanceCount - progress.availableInstanceCount)

        seriesEntriesByKey.set(seriesKey, {
          entry: progress.entry,
          order: existingEntry?.order ?? nextOrder
        })

        if (!existingEntry) {
          nextOrder += 1
        }
      }
    }

    offers.push({
      offerId: manifest.offerId,
      studyCount: manifest.payload.studyCount,
      seriesCount: manifest.payload.seriesCount,
      expectedInstanceCount: manifest.payload.instanceCount,
      availableInstanceCount: offerAvailableCount,
      hasOpenableSeries: offerHasOpenableSeries,
      isComplete:
        manifest.payload.instanceCount > 0 && offerAvailableCount >= manifest.payload.instanceCount && offerIsComplete,
      hasErrors: offerHasErrors
    })
  }

  const seriesEntries = [...seriesEntriesByKey.values()].sort((a, b) => a.order - b.order).map((value) => value.entry)

  return {
    rootFolder: stableScanResult.rootFolder,
    studyCount: new Set(seriesEntries.map((entry) => entry.studyInstanceUID)).size,
    seriesCount: seriesEntries.length,
    scannedFileCount: stableScanResult.scannedFileCount,
    availableDicomFileCount: stableScanResult.dicomFileCount + extraAvailableInstanceCount,
    expectedDicomFileCount:
      remainingExpectedInstanceCount > 0
        ? stableScanResult.dicomFileCount + extraAvailableInstanceCount + remainingExpectedInstanceCount
        : undefined,
    elapsedMs: stableScanResult.elapsedMs,
    seriesEntries,
    offers
  }
}
