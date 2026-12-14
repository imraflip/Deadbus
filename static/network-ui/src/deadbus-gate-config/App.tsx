import { useEffect, useRef, useState } from 'react';
import { view } from '@forge/bridge';
import { workflowRules } from '@forge/jira-bridge';

type GateChoice = 'isolation' | 'restore';
type EntryPoint = 'create' | 'edit' | 'view';

interface ValidatorExtensionContext {
  entryPoint?: EntryPoint;
  validatorConfig?: string | { gate?: GateChoice };
}

function parseSavedGate(raw: string | { gate?: GateChoice } | undefined): GateChoice {
  if (!raw) return 'isolation';
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 'isolation';
    }
  }
  if (parsed && typeof parsed === 'object' && 'gate' in parsed) {
    const gate = (parsed as { gate?: string }).gate;
    if (gate === 'isolation' || gate === 'restore') {
      return gate;
    }
  }
  return 'isolation';
}

export default function App() {
  const [entryPoint, setEntryPoint] = useState<EntryPoint>('create');
  const [gate, setGate] = useState<GateChoice>('isolation');
  const gateRef = useRef<GateChoice>('isolation');

  useEffect(() => {
    gateRef.current = gate;
  }, [gate]);

  useEffect(() => {
    let active = true;

    view
      .getContext()
      .then((ctx) => {
        if (!active) return;
        const ext = ctx.extension as ValidatorExtensionContext | undefined;
        if (ext?.entryPoint) {
          setEntryPoint(ext.entryPoint);
        }
        const saved = parseSavedGate(ext?.validatorConfig);
        gateRef.current = saved;
        setGate(saved);
      })
      .catch(() => {
        // Keep default selection if context is unavailable during local preview.
      });

    workflowRules
      .onConfigure(async () => JSON.stringify({ gate: gateRef.current }))
      .catch(() => {
        // Ignore outside Jira workflow editor context.
      });

    return () => {
      active = false;
    };
  }, []);

  const gateLabel = gate === 'restore' ? 'Restore gate' : 'Isolation gate';

  if (entryPoint === 'view') {
    return (
      <div className="db-config-root">
        <h2 className="db-config-heading">Deadbus work gate</h2>
        <p className="db-config-prompt">Active gate: {gateLabel}</p>
      </div>
    );
  }

  return (
    <div className="db-config-root">
      <h2 className="db-config-heading">Deadbus work gate</h2>
      <p className="db-config-prompt">Choose which gate this transition enforces:</p>

      <fieldset className="db-config-fieldset">
        <label className="db-config-option">
          <input
            type="radio"
            name="deadbus-gate"
            value="isolation"
            checked={gate === 'isolation'}
            onChange={() => setGate('isolation')}
          />
          <span>
            <span className="db-config-option-title">Isolation gate (for Ready to work)</span>
            <span className="db-config-option-desc">
              Checks zone isolated, all crew locked, tested for dead and grounded.
            </span>
          </span>
        </label>

        <label className="db-config-option">
          <input
            type="radio"
            name="deadbus-gate"
            value="restore"
            checked={gate === 'restore'}
            onChange={() => setGate('restore')}
          />
          <span>
            <span className="db-config-option-title">Restore gate (for Re-energize)</span>
            <span className="db-config-option-desc">
              Checks all personal locks and grounds are removed and work is complete.
            </span>
          </span>
        </label>
      </fieldset>

      <p className="db-config-status">Selected: {gateLabel}.</p>
    </div>
  );
}
