import { useEffect, useRef, useState } from 'react';
import { view } from '@forge/bridge';
import { workflowRules } from '@forge/jira-bridge';
import { GATE_NAMES, parseSavedGate, readEntryPoint, statusText } from './gateChoice';
import type { EntryPoint, GateChoice, GateExtensionContext } from './gateChoice';
import { WarningIcon } from '../shared/DeadbusMark';

interface Option {
  gate: GateChoice;
  title: string;
  description: string;
}

const OPTIONS: Option[] = [
  {
    gate: 'isolation',
    title: 'Isolation gate (for Ready to work)',
    description: 'Checks zone isolated, all crew locked, tested for dead and grounded.',
  },
  {
    gate: 'restore',
    title: 'Restore gate (for Re-energize)',
    description: 'Checks all personal locks and grounds are removed and work is complete.',
  },
];

export default function App() {
  const [entryPoint, setEntryPoint] = useState<EntryPoint | null>(null);
  const [savedGate, setSavedGate] = useState<GateChoice | null>(null);
  const [gate, setGate] = useState<GateChoice | null>(null);
  const [saveRefused, setSaveRefused] = useState(false);
  const gateRef = useRef<GateChoice | null>(null);

  useEffect(() => {
    let active = true;

    view
      .getContext()
      .then((ctx) => {
        if (!active) return;
        const ext = ctx.extension as GateExtensionContext | undefined;
        const saved = parseSavedGate(ext?.validatorConfig);
        gateRef.current = saved;
        setSavedGate(saved);
        setGate(saved);
        setEntryPoint(readEntryPoint(ext));
      })
      .catch(() => {
        // Without a context there is no saved gate to show, so start from the empty form.
        if (active) setEntryPoint('create');
      });

    workflowRules
      .onConfigure(() => {
        if (!gateRef.current) {
          setSaveRefused(true);
          // Jira keeps the dialog open and saves nothing when the callback returns undefined.
          return undefined as unknown as string;
        }
        return JSON.stringify({ gate: gateRef.current });
      })
      .catch(() => {
        // The read-only view has no save button to register with.
      });

    return () => {
      active = false;
    };
  }, []);

  function choose(next: GateChoice) {
    gateRef.current = next;
    setGate(next);
    setSaveRefused(false);
  }

  if (!entryPoint) {
    return (
      <main className="db-config-root" aria-busy="true">
        <h1 className="db-config-heading">Deadbus work gate</h1>
        <p className="db-loading-text" role="status">
          Loading gate configuration...
        </p>
      </main>
    );
  }

  if (entryPoint === 'view') {
    const saved = OPTIONS.find((option) => option.gate === savedGate);
    return (
      <main className="db-config-root" data-testid="gate-config-view">
        <h1 className="db-config-heading">Deadbus work gate</h1>
        {saved ? (
          <>
            <p className="db-config-prompt">Active gate: {GATE_NAMES[saved.gate]}</p>
            <p className="db-config-status">{saved.description}</p>
          </>
        ) : (
          <div
            className="db-config-warning"
            role="alert"
            data-testid="gate-config-not-configured"
          >
            <WarningIcon size={16} className="db-config-warning-icon" />
            <div className="db-config-warning-body">
              <p className="db-config-warning-title">
                Deadbus gate is not configured
              </p>
              <p className="db-config-warning-text">
                Open the Jira workflow editor, edit this transition&apos;s Deadbus work gate
                validator and select Isolation gate or Restore gate.
              </p>
            </div>
          </div>
        )}
      </main>
    );
  }

  return (
    <main className="db-config-root" data-testid="gate-config-form">
      <h1 className="db-config-heading">Deadbus work gate</h1>

      <fieldset className="db-config-fieldset" aria-describedby="deadbus-gate-status">
        <legend className="db-config-prompt db-config-legend">
          {savedGate && gate === savedGate
            ? 'Active gate:'
            : 'Choose which gate this transition enforces:'}
        </legend>
        {OPTIONS.map((option) => (
          <label key={option.gate} className="db-config-option">
            <input
              type="radio"
              name="deadbus-gate"
              value={option.gate}
              checked={gate === option.gate}
              onChange={() => choose(option.gate)}
            />
            <span className="db-config-option-text">
              <span className="db-config-option-title">{option.title}</span>
              {savedGate ? null : (
                <span className="db-config-option-desc">{option.description}</span>
              )}
            </span>
          </label>
        ))}
      </fieldset>

      <p
        id="deadbus-gate-status"
        className={saveRefused ? 'db-config-status db-config-status-error' : 'db-config-status'}
        role="status"
        data-testid="gate-config-status"
      >
        {statusText(entryPoint, savedGate, gate, saveRefused)}
      </p>
    </main>
  );
}
