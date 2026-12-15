export type GateChoice = 'isolation' | 'restore';
export type EntryPoint = 'create' | 'edit' | 'view';

export interface GateExtensionContext {
  entryPoint?: string;
  validatorConfig?: unknown;
}

export const GATE_NAMES: Record<GateChoice, string> = {
  isolation: 'Isolation gate',
  restore: 'Restore gate',
};

/** Returns null for a missing or unknown gate, so the form never preselects one nobody chose. */
export function parseSavedGate(raw: unknown): GateChoice | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const gate = (parsed as { gate?: unknown }).gate;
  return gate === 'isolation' || gate === 'restore' ? gate : null;
}

export function readEntryPoint(ext: GateExtensionContext | undefined): EntryPoint {
  return ext?.entryPoint === 'view' || ext?.entryPoint === 'edit' ? ext.entryPoint : 'create';
}

export function statusText(
  entryPoint: EntryPoint,
  saved: GateChoice | null,
  selected: GateChoice | null,
  saveRefused: boolean,
): string {
  if (!selected) {
    return saveRefused
      ? 'Nothing was saved. Select a gate to save this validator.'
      : 'Select a gate to save this validator.';
  }
  if (selected === saved) {
    return `Saved. This transition enforces ${GATE_NAMES[saved]}.`;
  }
  // The editor's button saves the rule to the draft; "Update workflow" puts the draft in force.
  const button = entryPoint === 'edit' ? 'Update' : 'Add';
  return `${GATE_NAMES[selected]} is not saved yet. Select ${button}, then Update workflow.`;
}
