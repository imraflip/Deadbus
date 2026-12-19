interface BrandMarkProps {
  size?: number;
  className?: string;
}

/** Deadbus 3D faceted monolith mark served from the app static bundle. */
export function DeadbusMark({ size = 20, className }: BrandMarkProps) {
  return (
    <img
      src="./deadbus-mark.png"
      alt=""
      width={size}
      height={size}
      decoding="async"
      aria-hidden="true"
      className={className ? `db-brand-mark ${className}` : 'db-brand-mark'}
    />
  );
}

interface IconProps {
  size?: number;
  className?: string;
}

function iconClass(extra?: string): string {
  return extra ? `db-icon ${extra}` : 'db-icon';
}

export function UploadIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M8 10.5V2.5" />
      <path d="M4.75 5.75L8 2.5l3.25 3.25" />
      <path d="M2.5 11.25v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1.5" />
    </svg>
  );
}

export function SaveIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M3 2.5h8.25L13.5 4.75V13a.75.75 0 0 1-.75.75h-9.5A.75.75 0 0 1 2.5 13V3.25A.75.75 0 0 1 3.25 2.5z" />
      <path d="M5 2.5v3.5h5V2.5" />
      <path d="M5 13.75V9.5h6v4.25" />
    </svg>
  );
}

export function LegendIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M2.5 4h3.5" strokeWidth={2.4} />
      <path d="M8.5 4h5" />
      <path d="M2.5 8h3.5" strokeDasharray="2 1.8" />
      <path d="M8.5 8h5" />
      <path d="M2.5 11.2h3.5M2.5 13h3.5" strokeWidth={1.3} />
      <path d="M8.5 12h5" />
    </svg>
  );
}

export function InfoIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx={8} cy={8} r={6} />
      <path d="M8 7.25V11" />
      <circle cx={8} cy={4.8} r={0.7} fill="currentColor" stroke="none" />
    </svg>
  );
}

export function WarningIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M8 2.25 14.25 13.25H1.75L8 2.25Z" />
      <path d="M8 6.25V9.5" />
      <circle cx={8} cy={11.45} r={0.7} fill="currentColor" stroke="none" />
    </svg>
  );
}

export function DangerIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx={8} cy={8} r={6} />
      <path d="M5.75 5.75 10.25 10.25M10.25 5.75 5.75 10.25" />
    </svg>
  );
}

export function CheckCircleIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx={8} cy={8} r={6} />
      <path d="M5.25 8.15 7.1 10l3.65-3.9" />
    </svg>
  );
}

export function LockInlineIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <path d="M5 7V5.25a3 3 0 0 1 6 0V7" />
      <rect x={3.25} y={7} width={9.5} height={6.5} rx={1.5} fill="currentColor" stroke="none" />
    </svg>
  );
}

export function QuestionInlineIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={iconClass(className)}
    >
      <circle cx={8} cy={8} r={6} />
      <path d="M6.25 6.1a1.85 1.85 0 0 1 3.55.7c0 1.1-1.3 1.4-1.8 2.1v.35" />
      <circle cx={8} cy={11.55} r={0.7} fill="currentColor" stroke="none" />
    </svg>
  );
}
