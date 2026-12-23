import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  configureEvaluationMetrics,
  exportEvaluationSession,
  getEvaluationExportReadiness,
  logEvaluationEvent,
  recordTransferChunkBytes,
  resetEvaluationSession
} from './evaluationMetrics'

let metricsRoot: string

beforeAll(async () => {
  metricsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'p2p-dicom-metrics-'))
  await configureEvaluationMetrics(metricsRoot)
})

afterAll(async () => {
  await fs.rm(metricsRoot, { recursive: true, force: true })
})

// Every case starts from an empty session, so they can run in any order.
beforeEach(() => {
  resetEvaluationSession()
})

function onlyStudy() {
  const { studies } = exportEvaluationSession()
  expect(studies).toHaveLength(1)
  return studies[0]
}

describe('local studies', () => {
  beforeEach(async () => {
    await logEvaluationEvent({
      eventType: 'scan_completed',
      workflowMode: 'local',
      studyId: 'local-1',
      instanceCount: 12
    })
    await logEvaluationEvent({ eventType: 'study_selected', workflowMode: 'local', studyId: 'local-1' })
    await logEvaluationEvent({ eventType: 'first_image_rendered', workflowMode: 'local', studyId: 'local-1' })
  })

  it('finalizes on reviewer feedback and records the review outcome', async () => {
    await logEvaluationEvent({
      eventType: 'viewer_confidence_feedback',
      workflowMode: 'local',
      studyId: 'local-1',
      confidenceScore: 0
    })

    expect(onlyStudy()).toMatchObject({
      workflowMode: 'local',
      outcome: 'completed_reviewed',
      adequacyForTask: 'inadequate',
      confidenceScore: 0,
      totalStudyInstanceCount: 12,
      errorCount: 0
    })
    expect(onlyStudy().direction).toBeUndefined()
  })

  it('omits the transfer-only fields', async () => {
    await logEvaluationEvent({
      eventType: 'viewer_confidence_feedback',
      workflowMode: 'local',
      studyId: 'local-1',
      confidenceScore: 1
    })

    const record = onlyStudy()
    expect(record).not.toHaveProperty('studyAvailableMs')
    expect(record).not.toHaveProperty('completenessPercent')
    expect(record).not.toHaveProperty('receivedInstanceCount')
    expect(record).not.toHaveProperty('reviewStartedBeforeTransferComplete')
    expect(record).not.toHaveProperty('waitAfterFirstReviewMs')
  })
})

describe('send studies', () => {
  it('completes without review and counts as fully transferred', async () => {
    await logEvaluationEvent({
      eventType: 'transfer_started',
      workflowMode: 'p2p_send',
      studyId: 'send-1',
      instanceCount: 8,
      details: { offerId: 'offer-send-1' }
    })
    recordTransferChunkBytes({ offerId: 'offer-send-1', byteLength: 4096 })
    await logEvaluationEvent({
      eventType: 'transfer_completed',
      workflowMode: 'p2p_send',
      studyId: 'send-1',
      details: { offerId: 'offer-send-1', totalBytes: 4096 }
    })

    expect(onlyStudy()).toMatchObject({
      direction: 'send',
      outcome: 'completed_not_reviewed',
      completenessPercent: 100,
      totalStudyInstanceCount: 8,
      transferBytesTotal: 4096,
      totalBytes: 4096
    })
  })

  it('blocks export readiness while a send is still in flight', async () => {
    await logEvaluationEvent({
      eventType: 'transfer_started',
      workflowMode: 'p2p_send',
      studyId: 'send-2',
      details: { offerId: 'offer-send-2' }
    })

    expect(getEvaluationExportReadiness()).toMatchObject({
      hasSessionBegun: true,
      finalizedStudyCount: 0,
      hasActiveP2PSendAccumulator: true
    })
  })
})

describe('receive studies', () => {
  it('captures progressive review against the completed transfer', async () => {
    await logEvaluationEvent({
      eventType: 'transfer_started',
      workflowMode: 'p2p_receive',
      studyId: 'receive-1',
      details: { offerId: 'offer-receive-1' }
    })
    await logEvaluationEvent({
      eventType: 'study_visible',
      workflowMode: 'p2p_receive',
      studyId: 'receive-1',
      details: { availableInstanceCount: 2, expectedInstanceCount: 10 }
    })
    await logEvaluationEvent({
      eventType: 'study_selected',
      workflowMode: 'p2p_receive',
      studyId: 'receive-1',
      details: { availableInstanceCount: 5, expectedInstanceCount: 10 }
    })
    await logEvaluationEvent({
      eventType: 'first_image_rendered',
      workflowMode: 'p2p_receive',
      studyId: 'receive-1'
    })
    await logEvaluationEvent({
      eventType: 'transfer_completed',
      workflowMode: 'p2p_receive',
      studyId: 'receive-1',
      details: { offerId: 'offer-receive-1', totalBytes: 8192 }
    })
    await logEvaluationEvent({
      eventType: 'viewer_confidence_feedback',
      workflowMode: 'p2p_receive',
      studyId: 'receive-1',
      confidenceScore: 1
    })

    expect(onlyStudy()).toMatchObject({
      direction: 'receive',
      outcome: 'completed_reviewed',
      adequacyForTask: 'adequate',
      reviewStartedBeforeTransferComplete: true,
      // Review started with 5 of the 10 expected instances available.
      firstReviewAvailabilityPercent: 50,
      completenessPercent: 100,
      receivedInstanceCount: 10
    })
  })

  it('records a failure before review as failed_before_review', async () => {
    await logEvaluationEvent({
      eventType: 'transfer_started',
      workflowMode: 'p2p_receive',
      studyId: 'receive-2',
      details: { offerId: 'offer-receive-2' }
    })
    await logEvaluationEvent({
      eventType: 'transfer_failed',
      workflowMode: 'p2p_receive',
      studyId: 'receive-2',
      errorType: 'transfer',
      details: { offerId: 'offer-receive-2' }
    })

    expect(onlyStudy()).toMatchObject({
      outcome: 'failed_before_review',
      failureType: 'transfer',
      errorCount: 1
    })
    expect(onlyStudy().adequacyForTask).toBeUndefined()
  })
})

describe('session export', () => {
  it('aggregates every finalized study into the summary', async () => {
    await logEvaluationEvent({
      eventType: 'transfer_started',
      workflowMode: 'p2p_send',
      studyId: 'send-1',
      details: { offerId: 'offer-send-1' }
    })
    await logEvaluationEvent({
      eventType: 'transfer_completed',
      workflowMode: 'p2p_send',
      studyId: 'send-1',
      details: { offerId: 'offer-send-1' }
    })
    await logEvaluationEvent({ eventType: 'first_image_rendered', workflowMode: 'local', studyId: 'local-1' })
    await logEvaluationEvent({
      eventType: 'viewer_confidence_feedback',
      workflowMode: 'local',
      studyId: 'local-1',
      confidenceScore: 1
    })

    const exported = exportEvaluationSession()

    expect(exported.sessionSummary).toMatchObject({
      totalStudyCount: 2,
      sendStudyCount: 1,
      receiveStudyCount: 0,
      adequacyCounts: { adequate: 1, inadequate: 0, missing: 0 },
      failureCounts: { transfer: 0, decode: 0, scan: 0, accept: 0, connect: 0 }
    })
    expect(exported.rawEvents.map((event) => event.sequence)).toEqual([1, 2, 3, 4])
    expect(exported.exportedAt).toEqual(expect.any(String))
  })

  it('finalizes a study that never reached a terminal state', async () => {
    await logEvaluationEvent({
      eventType: 'transfer_started',
      workflowMode: 'p2p_receive',
      studyId: 'receive-stuck',
      details: { offerId: 'offer-stuck' }
    })

    expect(onlyStudy()).toMatchObject({
      incomplete: true,
      incompleteReason: 'receive_timeout_after_transfer'
    })
  })

  it('writes every event to the session log on disk', async () => {
    await logEvaluationEvent({ eventType: 'send_clicked', workflowMode: 'p2p_send' })

    const logFiles = await fs.readdir(metricsRoot)
    const sessionLog = logFiles.find((name) => name.endsWith('.jsonl'))
    expect(sessionLog).toBeDefined()

    const contents = await fs.readFile(path.join(metricsRoot, sessionLog as string), 'utf8')
    expect(contents).toContain('send_clicked')
  })
})
