import type { MissingCode } from './readiness';

export type GateType = 'isolation' | 'restore';

export type GateReasonCode =
  | MissingCode
  | 'NO_NETWORK'
  | 'NO_ZONE'
  | 'NOT_COMPLETE'
  | 'GROUNDS_ON'
  | 'LOCKS_ON';

export interface GateReason {
  code: GateReasonCode;
  text: string;
}

export interface GateVerdict {
  gate: GateType;
  ready: boolean;
  /** Everything that is missing, in the order to deal with it. Empty when ready. */
  reasons: GateReason[];
}

/** One line that stands for every reason of the same kind. */
export type MergedReasons = Partial<Record<GateReasonCode, string>>;

const MAX_REASONS = 5;
const FALLBACK_TITLE = 'This work order';
const NEXT_STEP =
  'Open the Deadbus panel on this work order to complete the missing steps.';
/** For a reason that stands alone and cannot be dealt with in the panel. */
const NEXT_STEP_ELSEWHERE: Partial<Record<GateReasonCode, string>> = {
  NO_NETWORK: 'Open Deadbus from the project header to set up the network.',
  NOT_COMPLETE:
    'Move this work order to Work complete when the work is finished, then try again.',
};

export const NOT_CONFIGURED_MESSAGE = [
  'Deadbus gate is not configured.',
  "Open the Jira workflow editor, edit this transition's Deadbus work gate validator and select Isolation gate or Restore gate.",
].join('\n');

export const NO_ACCESS_MESSAGE = [
  'Deadbus cannot read this work order, so the gate stays closed.',
  'Ask a Jira administrator to give the Deadbus app access to it.',
].join('\n');

export function gateErrorMessage(ref: string): string {
  return [
    `Deadbus could not check this work order, so the gate stays closed. Reference: ${ref}.`,
    'Try the transition again.',
  ].join('\n');
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cy". */
export function joinNames(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function mergeByKind(
  reasons: readonly GateReason[],
  merged: MergedReasons,
): { text: string; count: number }[] {
  const byCode = new Map<GateReasonCode, string[]>();
  for (const { code, text } of reasons) {
    byCode.set(code, [...(byCode.get(code) ?? []), text]);
  }
  return [...byCode].map(([code, texts]) => ({
    text: texts.length > 1 ? (merged[code] ?? texts.join(' ')) : texts[0]!,
    count: texts.length,
  }));
}

/**
 * The refusal Jira shows. At most five reasons fit, so a longer list first puts
 * every kind of reason on one line: a late step must never drop off the end
 * just because many people are missing a lock.
 */
export function buildGateMessage(
  title: string | null,
  { gate, reasons }: GateVerdict,
  merged: MergedReasons = {},
): string {
  const lines =
    reasons.length > MAX_REASONS
      ? mergeByKind(reasons, merged)
      : reasons.map(({ text }) => ({ text, count: 1 }));
  const hidden = lines
    .slice(MAX_REASONS)
    .reduce((total, line) => total + line.count, 0);
  return [
    `${title ?? FALLBACK_TITLE} ${
      gate === 'isolation' ? 'cannot start yet:' : 'cannot be re-energized yet:'
    }`,
    // Jira joins these lines into one paragraph, so each reason keeps a visible bullet.
    ...lines.slice(0, MAX_REASONS).map((line) => `\u2022 ${line.text}`),
    ...(hidden > 0 ? [`And ${hidden} more on the Deadbus panel.`] : []),
    (reasons.length === 1 && NEXT_STEP_ELSEWHERE[reasons[0]!.code]) || NEXT_STEP,
  ].join('\n');
}
