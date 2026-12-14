export type BannerKind = 'info' | 'conflict' | 'forbidden' | 'error';

export interface BannerState {
  kind: BannerKind;
  title: string;
  message: string;
  refCode?: string;
}

interface StatusBannerProps {
  banner: BannerState | null;
  onReload?: () => void;
  onDismiss?: () => void;
}

export function StatusBanner({
  banner,
  onReload,
  onDismiss,
}: StatusBannerProps) {
  if (!banner) {
    return null;
  }

  const role = banner.kind === 'info' ? 'status' : 'alert';
  const kindClass = `db-banner-${banner.kind}`;

  return (
    <div
      className={`db-banner ${kindClass}`}
      role={role}
      data-testid={`status-banner-${banner.kind}`}
    >
      <div className="db-banner-body">
        <p className="db-banner-title">{banner.title}</p>
        <p className="db-banner-text">
          {banner.message}
          {banner.refCode ? ` Reference: ${banner.refCode}` : ''}
        </p>
      </div>
      <div className="db-banner-actions">
        {(banner.kind === 'conflict' || banner.kind === 'error') && onReload ? (
          <button
            type="button"
            className="db-btn db-btn-subtle"
            onClick={onReload}
          >
            {banner.kind === 'conflict' ? 'Reload' : 'Retry'}
          </button>
        ) : null}
        {onDismiss && banner.kind !== 'conflict' ? (
          <button
            type="button"
            className="db-btn db-btn-subtle"
            onClick={onDismiss}
          >
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}
