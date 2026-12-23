import { describe, expect, it } from 'vitest'
import type { ScanResult, TransferFileProgress, TransferSessionState } from '../../../shared/types'
import {
  buildProgressiveReceiveViewModel,
  buildReceivedBrowserStatus,
  type ProgressiveReceiveOfferSummary
} from './progressiveReceive'

function transferState(overrides: Partial<TransferSessionState> = {}): TransferSessionState {
  return {
    isServerRunning: true,
    serverPort: 37862,
    localPeerId: 'local',
    connectedPeer: null,
    activeOutboundOfferId: null,
    outboundFileTransfers: [],
    inboundStudyOffers: [],
    inboundStudyManifests: [],
    inboundFileTransfers: [],
    inboxDirectory: 'C:/inbox',
    lastEvent: 'idle',
    lastTerminalOffer: null,
    ...overrides
  }
}

function manifest(instanceCount: number) {
  return {
    offerId: 'offer-1',
    senderPeerId: 'peer-1',
    senderDisplayName: 'Peer One',
    receivedAt: 1,
    payload: {
      rootLabel: 'C:/dicom',
      studyCount: 1,
      seriesCount: 1,
      instanceCount,
      studies: [
        {
          studyInstanceUID: 'study-1',
          patientName: 'Doe^Jane',
          series: [
            {
              seriesInstanceUID: 'series-1',
              modality: 'CT',
              seriesDescription: 'Chest',
              instanceCount
            }
          ]
        }
      ],
      files: Array.from({ length: instanceCount }, (_item, index) => ({
        fileId: `file-${index + 1}`,
        fileName: `image-${index + 1}.dcm`,
        sizeBytes: 100,
        studyInstanceUID: 'study-1',
        seriesInstanceUID: 'series-1',
        sopInstanceUID: `sop-${index + 1}`,
        instanceNumber: index + 1
      }))
    }
  }
}

function fileProgress(
  fileId: string,
  status: TransferFileProgress['status'],
  savedToPath?: string
): TransferFileProgress {
  return {
    transferId: `transfer-${fileId}`,
    fileId,
    offerId: 'offer-1',
    fileName: `${fileId}.dcm`,
    totalBytes: 100,
    receivedBytes: status === 'complete' ? 100 : 50,
    totalChunks: 1,
    receivedChunks: status === 'complete' ? 1 : 0,
    status,
    savedToPath,
    retryCount: 0
  }
}

const emptyScan: ScanResult = {
  rootFolder: 'C:/inbox',
  studies: [],
  scannedFileCount: 0,
  dicomFileCount: 0,
  elapsedMs: 0
}

describe('buildReceivedBrowserStatus', () => {
  function offer(overrides: Partial<ProgressiveReceiveOfferSummary> = {}): ProgressiveReceiveOfferSummary {
    return {
      offerId: 'offer-1',
      studyCount: 1,
      seriesCount: 1,
      expectedInstanceCount: 10,
      availableInstanceCount: 10,
      hasOpenableSeries: true,
      isComplete: true,
      hasErrors: false,
      ...overrides
    }
  }

  it('falls back to the receive-mode message when no offer is active', () => {
    expect(buildReceivedBrowserStatus(null, 'Waiting for an incoming study…')).toBe('Waiting for an incoming study…')
  })

  it('reports progress while the transfer is running', () => {
    expect(buildReceivedBrowserStatus(offer({ isComplete: false }), 'ignored')).toBe('Transfer in progress')
  })

  it('distinguishes a usable partial study from a total failure', () => {
    expect(buildReceivedBrowserStatus(offer({ hasErrors: true, isComplete: false }), 'ignored')).toBe(
      'Partial study available'
    )
    expect(
      buildReceivedBrowserStatus(offer({ hasErrors: true, hasOpenableSeries: false, isComplete: false }), 'ignored')
    ).toBe('Transfer finished with errors')
  })

  it('uses the receive-mode message once the offer completes cleanly', () => {
    expect(buildReceivedBrowserStatus(offer(), 'Receive complete')).toBe('Receive complete')
  })
})

describe('buildProgressiveReceiveViewModel', () => {
  it('falls back to the inbox directory when no scan has happened', () => {
    const view = buildProgressiveReceiveViewModel(null, transferState())

    expect(view.rootFolder).toBe('C:/inbox')
    expect(view.seriesEntries).toEqual([])
    expect(view.offers).toEqual([])
  })

  it('exposes completed files as openable instances while the transfer continues', () => {
    const view = buildProgressiveReceiveViewModel(
      emptyScan,
      transferState({
        inboundStudyManifests: [manifest(3)],
        inboundFileTransfers: [
          fileProgress('file-1', 'complete', 'C:/inbox/file-1.dcm'),
          fileProgress('file-2', 'receiving')
        ]
      })
    )

    const [series] = view.seriesEntries
    expect(series.series.instances.map((item) => item.filePath)).toEqual(['C:/inbox/file-1.dcm'])
    expect(series.series.availableInstanceCount).toBe(1)
    expect(series.series.expectedInstanceCount).toBe(3)
    expect(series.series.receiveProgressStatus).toBe('receiving')
    expect(view.availableDicomFileCount).toBe(1)
    expect(view.expectedDicomFileCount).toBe(3)
    expect(view.offers[0]).toMatchObject({
      offerId: 'offer-1',
      availableInstanceCount: 1,
      expectedInstanceCount: 3,
      hasOpenableSeries: true,
      isComplete: false,
      hasErrors: false
    })
  })

  it('marks a series complete once every declared instance has arrived', () => {
    const view = buildProgressiveReceiveViewModel(
      emptyScan,
      transferState({
        inboundStudyManifests: [manifest(2)],
        inboundFileTransfers: [
          fileProgress('file-1', 'complete', 'C:/inbox/file-1.dcm'),
          fileProgress('file-2', 'complete', 'C:/inbox/file-2.dcm')
        ]
      })
    )

    expect(view.seriesEntries[0].series.receiveProgressStatus).toBe('complete')
    expect(view.offers[0].isComplete).toBe(true)
    expect(view.expectedDicomFileCount).toBeUndefined()
  })

  it('reports a partial series when some files failed and nothing is still arriving', () => {
    const view = buildProgressiveReceiveViewModel(
      emptyScan,
      transferState({
        inboundStudyManifests: [manifest(2)],
        inboundFileTransfers: [
          fileProgress('file-1', 'complete', 'C:/inbox/file-1.dcm'),
          fileProgress('file-2', 'error')
        ]
      })
    )

    expect(view.seriesEntries[0].series.receiveProgressStatus).toBe('partial')
    expect(view.offers[0]).toMatchObject({ hasErrors: true, hasOpenableSeries: true, isComplete: false })
  })

  it('reports a failed series when every file failed', () => {
    const view = buildProgressiveReceiveViewModel(
      emptyScan,
      transferState({
        inboundStudyManifests: [manifest(1)],
        inboundFileTransfers: [fileProgress('file-1', 'error')]
      })
    )

    expect(view.seriesEntries[0].series.receiveProgressStatus).toBe('failed')
    expect(view.offers[0].hasOpenableSeries).toBe(false)
  })

  it('prefers already-scanned instances over transient transfer paths', () => {
    const scanned: ScanResult = {
      rootFolder: 'C:/inbox',
      scannedFileCount: 1,
      dicomFileCount: 1,
      elapsedMs: 5,
      studies: [
        {
          studyInstanceUID: 'study-1',
          patientName: 'Doe^Jane',
          series: [
            {
              seriesInstanceUID: 'series-1',
              modality: 'CT',
              instances: [
                {
                  sopInstanceUID: 'sop-1',
                  filePath: 'C:/inbox/scanned-1.dcm'
                }
              ]
            }
          ]
        }
      ]
    }

    const view = buildProgressiveReceiveViewModel(
      scanned,
      transferState({
        inboundStudyManifests: [manifest(2)],
        inboundFileTransfers: [
          fileProgress('file-1', 'complete', 'C:/inbox/file-1.dcm'),
          fileProgress('file-2', 'complete', 'C:/inbox/file-2.dcm')
        ]
      })
    )

    expect(view.seriesEntries[0].series.instances.map((item) => item.filePath)).toEqual([
      'C:/inbox/scanned-1.dcm',
      'C:/inbox/file-2.dcm'
    ])
    // One instance came from the scan, one is transient, so the scan count is not double counted.
    expect(view.availableDicomFileCount).toBe(2)
  })
})
