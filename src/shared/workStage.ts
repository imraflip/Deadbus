import type { GateVerdict } from './gateMessage';
import type { Readiness } from './readiness';

/**
 * Where the work order is in its workflow, read from its Jira status.
 * isolation: Planned or Isolating (or a status Deadbus does not know).
 * working: Ready to work or In progress, so the isolation must keep holding.
 * restore: Work complete, so grounds and locks come off before Re-energize.
 * restored: Re-energize, so the switches close in the restore order.
 * done: Done.
 */
export type WorkStage = 'isolation' | 'working' | 'restore' | 'restored' | 'done';

const STAGE_BY_STATUS: Readonly<Record<string, WorkStage>> = {
  'ready to work': 'working',
  'in progress': 'working',
  'work complete': 'restore',
  're-energize': 'restored',
  done: 'done',
};

export function workStageOf(status: string | null | undefined): WorkStage {
  return STAGE_BY_STATUS[(status ?? '').trim().toLowerCase()] ?? 'isolation';
}

/** True once the work is finished and the isolation is being taken down. */
export function isRestoreStage(stage: WorkStage): boolean {
  return stage === 'restore' || stage === 'restored' || stage === 'done';
}

/** The one next step for the work order, for the stage it is in. */
export function stageNextStep(
  stage: WorkStage,
  readiness: Pick<Readiness, 'ready' | 'nextStep' | 'missing'>,
  restoreGate: GateVerdict | null | undefined,
): string {
  switch (stage) {
    case 'isolation':
      return readiness.nextStep;
    case 'working':
      return readiness.ready
        ? 'The isolation holds. When the work is finished, move this work order to Work complete.'
        : `Stop work: the isolation no longer holds. ${readiness.missing[0]?.text ?? ''}`.trim();
    case 'restore': {
      const reasons = restoreGate?.reasons ?? [];
      const grounds = reasons.find((reason) => reason.code === 'GROUNDS_ON');
      if (grounds) {
        return `Remove the grounds first. ${grounds.text}`;
      }
      const locks = reasons.filter((reason) => reason.code === 'LOCKS_ON');
      if (locks.length > 0) {
        return `Each person removes their own lock. ${locks.map((reason) => reason.text).join(' ')}`;
      }
      return 'No grounds or locks are left on. Move this work order to Re-energize.';
    }
    case 'restored':
      return 'Close the switches in the restore order on the Plan tab, then move this work order to Done.';
    case 'done':
      return 'This work order is done. Nothing more is needed.';
  }
}
