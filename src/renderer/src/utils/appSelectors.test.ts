import { describe, expect, it } from 'vitest'
import type { OutboundTransferFileProgress, ScanResult, TransferSessionState } from '../../../shared/types'
import {
  buildOutboundTransferProgress,
  buildSelectedStudyOfferPayload,
  buildSendStudyOptions,
  buildSeriesEntries,
  buildStudyOfferPayload,
  getActiveReceivedSeriesEntry,
  type SeriesEntry
} from './appSelectors'

function instance(sopInstanceUID: string, instanceNumber?: number, transferFileId?: string) {
  return {
    sopInstanceUID,
    filePath: `C:/dicom/${sopInstanceUID}.dcm`,
    transferFileId,
    instanceNumber
  }
}

function scanResult(): ScanResult {
  return {
    rootFolder: 'C:/dicom',
    scannedFileCount: 4,
    dicomFileCount: 4,
    elapsedMs: 10,
    studies: [
      {
        studyInstanceUID: 'study-1',
        patientName: 'Doe^Jane',
        series: [
          // Deliberately the smaller series first: transfer ordering must reorder it.
          { seriesInstanceUID: 'series-small', modality: 'CT', instances: [instance('sop-3', 1, 'file-3')] },
          {
            seriesInstanceUID: 'series-large',
            modality: 'CT',
            instances: [instance('sop-2', 2, 'file-2'), instance('sop-1', 1, 'file-1')]
          }
        ]
      },
      {
        studyInstanceUID: 'study-2',
        patientName: '  ',
        series: [{ seriesInstanceUID: 'series-other', modality: 'MR', instances: [instance('sop-4', 1)] }]
      }
    ]
  }
}

describe('buildSeriesEntries', () => {
  it('flattens studies into one entry per series', () => {
    expect(buildSeriesEntries(scanResult()).map((entry) => entry.series.seriesInstanceUID)).toEqual([
      'series-small',
      'series-large',
      'series-other'
    ])
  })

  it('returns nothing without a scan', () => {
    expect(buildSeriesEntries(null)).toEqual([])
  })
})

describe('buildSendStudyOptions', () => {
  it('summarises each study and falls back to a placeholder patient label', () => {
    expect(buildSendStudyOptions(scanResult())).toEqual([
      { studyInstanceUID: 'study-1', label: 'Doe^Jane', seriesCount: 2, instanceCount: 3 },
      { studyInstanceUID: 'study-2', label: 'Unknown Patient', seriesCount: 1, instanceCount: 1 }
    ])
  })
})

describe('buildStudyOfferPayload', () => {
  it('sends the largest series first and orders instances by instance number', () => {
    const payload = buildStudyOfferPayload('C:/dicom', scanResult().studies)

    expect(payload?.files.map((file) => file.transferFileId)).toEqual(['file-1', 'file-2', 'file-3'])
    expect(payload?.studies[0].series.map((series) => series.seriesInstanceUID)).toEqual([
      'series-large',
      'series-small'
    ])
  })

  it('counts only instances that carry a transfer file id', () => {
    const payload = buildStudyOfferPayload('C:/dicom', scanResult().studies)

    // study-2's single instance has no transferFileId, so it is not transferable.
    expect(payload?.instanceCount).toBe(3)
    expect(payload?.files).toHaveLength(3)
    expect(payload?.studyCount).toBe(2)
    expect(payload?.seriesCount).toBe(3)
  })

  it('returns null when there are no studies', () => {
    expect(buildStudyOfferPayload('C:/dicom', [])).toBeNull()
  })
})

describe('buildSelectedStudyOfferPayload', () => {
  it('includes only the selected studies', () => {
    const payload = buildSelectedStudyOfferPayload(scanResult(), ['study-1'])

    expect(payload?.studyCount).toBe(1)
    expect(payload?.instanceCount).toBe(3)
    expect(payload?.studies[0].studyInstanceUID).toBe('study-1')
  })

  it('returns null when nothing selected matches', () => {
    expect(buildSelectedStudyOfferPayload(scanResult(), ['missing'])).toBeNull()
  })
})

describe('buildOutboundTransferProgress', () => {
  function outboundTransfer(
    fileId: string,
    status: OutboundTransferFileProgress['status'],
    sentBytes: number,
    offerId = 'offer-1'
  ): OutboundTransferFileProgress {
    return {
      transferId: `transfer-${fileId}`,
      offerId,
      fileId,
      fileName: `${fileId}.dcm`,
      totalBytes: 100,
      sentBytes,
      totalChunks: 1,
      sentChunks: sentBytes === 100 ? 1 : 0,
      status
    }
  }

  function sessionWith(outboundFileTransfers: OutboundTransferFileProgress[], activeOutboundOfferId: string | null) {
    return {
      isServerRunning: true,
      serverPort: 37862,
      localPeerId: 'local',
      connectedPeer: null,
      activeOutboundOfferId,
      outboundFileTransfers,
      inboundStudyOffers: [],
      inboundStudyManifests: [],
      inboundFileTransfers: [],
      inboxDirectory: 'C:/inbox',
      lastEvent: 'idle',
      lastTerminalOffer: null
    } satisfies TransferSessionState
  }

  it('returns null when nothing is being sent', () => {
    expect(buildOutboundTransferProgress(null)).toBeNull()
    expect(buildOutboundTransferProgress(sessionWith([], null))).toBeNull()
  })

  it('counts only the files belonging to the active offer', () => {
    const progress = buildOutboundTransferProgress(
      sessionWith(
        [
          outboundTransfer('file-1', 'complete', 100),
          outboundTransfer('file-2', 'streaming', 50),
          outboundTransfer('old-file', 'complete', 100, 'offer-0')
        ],
        'offer-1'
      )
    )

    expect(progress).toEqual({
      sentBytes: 150,
      totalBytes: 200,
      sentFiles: 1,
      totalFiles: 2,
      percent: 75,
      hasError: false,
      isComplete: false
    })
  })

  it('is complete only when every file finished without error', () => {
    expect(
      buildOutboundTransferProgress(
        sessionWith(
          [outboundTransfer('file-1', 'complete', 100), outboundTransfer('file-2', 'complete', 100)],
          'offer-1'
        )
      )
    ).toMatchObject({ isComplete: true, percent: 100, hasError: false })

    expect(
      buildOutboundTransferProgress(
        sessionWith([outboundTransfer('file-1', 'complete', 100), outboundTransfer('file-2', 'error', 20)], 'offer-1')
      )
    ).toMatchObject({ isComplete: false, hasError: true })
  })

  it('falls back to the first tracked offer when none is marked active', () => {
    const progress = buildOutboundTransferProgress(sessionWith([outboundTransfer('file-1', 'streaming', 25)], null))

    expect(progress).toMatchObject({ totalFiles: 1, percent: 25 })
  })
})

describe('getActiveReceivedSeriesEntry', () => {
  const entries: SeriesEntry[] = [
    {
      studyInstanceUID: 'study-1',
      patientName: 'Doe^Jane',
      series: { seriesInstanceUID: 'series-1', modality: 'CT', instances: [], receiveOfferId: 'offer-a' }
    },
    {
      studyInstanceUID: 'study-1',
      patientName: 'Doe^Jane',
      series: { seriesInstanceUID: 'series-1', modality: 'CT', instances: [], receiveOfferId: 'offer-b' }
    }
  ]

  it('prefers the entry belonging to the active offer', () => {
    expect(getActiveReceivedSeriesEntry(entries, 'series-1', 'offer-b')?.series.receiveOfferId).toBe('offer-b')
  })

  it('falls back to the first match when the offer does not match', () => {
    expect(getActiveReceivedSeriesEntry(entries, 'series-1', 'offer-z')?.series.receiveOfferId).toBe('offer-a')
  })

  it('returns null when no series matches', () => {
    expect(getActiveReceivedSeriesEntry(entries, 'series-missing', 'offer-a')).toBeNull()
  })
})
