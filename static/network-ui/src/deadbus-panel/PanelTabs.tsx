import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export const PANEL_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'plan', label: 'Plan' },
  { id: 'locks', label: 'Locks' },
  { id: 'tests', label: 'Test and grounds' },
  { id: 'sheet', label: 'Clearance sheet' },
  { id: 'log', label: 'Log' },
] as const;

export type PanelTabId = (typeof PANEL_TABS)[number]['id'];

interface PanelTabsProps {
  active: PanelTabId;
  onChange: (tab: PanelTabId) => void;
  children: ReactNode;
}

export function PanelTabs({ active, onChange, children }: PanelTabsProps) {
  const tabRefs = useRef(new Map<PanelTabId, HTMLButtonElement>());

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = PANEL_TABS.findIndex((tab) => tab.id === active);
    const last = PANEL_TABS.length - 1;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = index === last ? 0 : index + 1;
        break;
      case 'ArrowLeft':
        next = index === 0 ? last : index - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = PANEL_TABS[next]!.id;
    onChange(target);
    tabRefs.current.get(target)?.focus();
  };

  return (
    <>
      <div
        className="db-tabs"
        role="tablist"
        aria-label="Work order sections"
        onKeyDown={handleKeyDown}
      >
        {PANEL_TABS.map((tab) => (
          <button
            key={tab.id}
            ref={(node) => {
              if (node) {
                tabRefs.current.set(tab.id, node);
              } else {
                tabRefs.current.delete(tab.id);
              }
            }}
            type="button"
            role="tab"
            id={`db-tab-${tab.id}`}
            className="db-tab"
            aria-selected={tab.id === active}
            aria-controls="db-tabpanel"
            tabIndex={tab.id === active ? 0 : -1}
            onClick={() => onChange(tab.id)}
            data-testid={`tab-${tab.id}`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id="db-tabpanel"
        className="db-tabpanel"
        aria-labelledby={`db-tab-${active}`}
        tabIndex={0}
        data-testid={`tabpanel-${active}`}
      >
        {children}
      </div>
    </>
  );
}
