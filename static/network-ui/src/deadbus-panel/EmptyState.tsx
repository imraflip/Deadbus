import type { ReactNode } from 'react';

interface EmptyStateProps {
  title: string;
  body: string;
  testId: string;
  action?: ReactNode;
}

export function EmptyState({ title, body, testId, action }: EmptyStateProps) {
  return (
    <section className="db-panel-empty" data-testid={testId}>
      <h2 className="db-panel-empty-title">{title}</h2>
      <p className="db-panel-empty-body">{body}</p>
      {action}
    </section>
  );
}
