import { describe, expect, it } from 'vitest';
import { judgeRestore } from '../../src/services/gate';
import { stageNextStep, workStageOf } from '../../src/shared/workStage';

const readiness = { ready: true, nextStep: 'Move this work order to Ready to work.', missing: [] };
const devices = [{ id: 'CB-F3', name: 'Feeder 3 Breaker CB-F3' }] as never[];
const people = { 'acc-ana': 'Ana Silva' };

describe('work stage from the Jira status', () => {
  it('maps every workflow status, ignoring case and spaces', () => {
    expect(
      ['Planned', 'Isolating', 'Ready to work', ' in progress ', 'WORK COMPLETE', 'Re-energize', 'Done', 'Custom'].map(
        workStageOf,
      ),
    ).toEqual(['isolation', 'isolation', 'working', 'working', 'restore', 'restored', 'done', 'isolation']);
    expect(workStageOf(null)).toBe('isolation');
  });

  it('never tells a finished work order to move to Ready to work', () => {
    const grounded = judgeRestore(
      {
        devices,
        people,
        locks: [{ id: 'l1', jobId: 'j', deviceId: 'ATS-1', accountId: 'acc-ana', appliedAt: 'a', removedAt: null, removedBy: null, removalReason: null }],
        grounds: [{ id: 'g1', jobId: 'j', location: 'CB-F3', appliedBy: 'acc-ana', appliedAt: 'a', removedAt: null, removedBy: null }],
      },
      'Work complete',
    );
    expect(stageNextStep('restore', readiness, grounded)).toBe(
      'Remove the grounds first. Grounds are still on at Feeder 3 Breaker CB-F3.',
    );
    const locked = judgeRestore(
      {
        devices,
        people,
        grounds: [],
        locks: [{ id: 'l1', jobId: 'j', deviceId: 'ATS-1', accountId: 'acc-ana', appliedAt: 'a', removedAt: null, removedBy: null, removalReason: null }],
      },
      'Work complete',
    );
    expect(stageNextStep('restore', readiness, locked)).toBe(
      'Each person removes their own lock. Ana Silva still has a lock on ATS-1.',
    );
    const clear = judgeRestore({ devices, people, grounds: [], locks: [] }, 'Work complete');
    expect(stageNextStep('restore', readiness, clear)).toBe(
      'No grounds or locks are left on. Move this work order to Re-energize.',
    );
    expect(stageNextStep('working', readiness, clear)).toMatch(/^The isolation holds\./);
    expect(
      stageNextStep('working', { ...readiness, ready: false, missing: [{ code: 'GROUNDS', text: 'Grounds are not applied at X.' }] }, clear),
    ).toBe('Stop work: the isolation no longer holds. Grounds are not applied at X.');
    expect(stageNextStep('done', readiness, clear)).toBe('This work order is done. Nothing more is needed.');
    expect(stageNextStep('isolation', readiness, clear)).toBe(readiness.nextStep);
  });
});
