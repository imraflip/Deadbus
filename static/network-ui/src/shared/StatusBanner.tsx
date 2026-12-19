import type { BannerKind, BannerState } from './bannerTypes';
import { DangerIcon, InfoIcon, WarningIcon } from './DeadbusMark';

export type { BannerKind, BannerState };

interface StatusBannerProps {
  banner: BannerState | null;
  onReload?: () => void;
  onDismiss?: () => void;
}

function BannerGlyph({ kind }: { kind: BannerKind }) {
  if (kind === 'info') {
    return <InfoIcon size={16} className="db-banner-icon db-banner-icon-info" />;
  }
  if (kind === 'conflict') {
    return (
      <WarningIcon size={16} className="db-banner-icon db-banner-icon-conflict" />
    );
  }
  return <DangerIcon size={16} className="db-banner-icon db-banner-icon-danger" />;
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
  const canReload =
    banner.showReload !== false &&
    (banner.kind === 'conflict' || banner.kind === 'error') &&
    Boolean(onReload);

  return (
    <div
      className={`db-banner ${kindClass}`}
      role={role}
      data-testid={`status-banner-${banner.kind}`}
    >
      <div className="db-banner-main">
        <BannerGlyph kind={banner.kind} />
        <div className="db-banner-body">
          <p className="db-banner-title">{banner.title}</p>
          <p className="db-banner-text">
            {banner.message}
            {banner.refCode ? ` Reference: ${banner.refCode}` : ''}
          </p>
        </div>
      </div>
      <div className="db-banner-actions">
        {banner.action ? (
          <button
            type="button"
            className={
              banner.kind === 'info' ? 'db-btn db-btn-primary' : 'db-btn db-btn-subtle'
            }
            onClick={banner.action.onSelect}
            data-testid="banner-action-btn"
          >
            {banner.action.label}
          </button>
        ) : null}
        {canReload && onReload ? (
          <button
            type="button"
            className="db-btn db-btn-subtle"
            onClick={onReload}
            data-testid="banner-reload-btn"
          >
            {banner.kind === 'conflict' ? 'Reload' : 'Retry'}
          </button>
        ) : null}
        {onDismiss && banner.kind !== 'conflict' ? (
          <button
            type="button"
            className="db-btn db-btn-subtle"
            onClick={onDismiss}
            data-testid="banner-dismiss-btn"
          >
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}
