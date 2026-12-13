import type { ReactNode, SVGProps } from 'react';

/**
 * Hand-rolled icon set. 24×24, 1.7 stroke, currentColor.
 * Kept inline on purpose: no icon-package version churn, tree-shakes to nothing.
 */
const PATHS = {
  pulse: <path d="M3 12h4l2.5-7 4 14 2.5-7h5" />,
  list: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M3.5 9.5h17M9 13.5h6" />
    </>
  ),
  shield: <path d="M12 3l7.5 3v6c0 4.7-3.2 8-7.5 9.4C7.7 20 4.5 16.7 4.5 12V6z" />,
  shieldCheck: (
    <>
      <path d="M12 3l7.5 3v6c0 4.7-3.2 8-7.5 9.4C7.7 20 4.5 16.7 4.5 12V6z" />
      <path d="M9 12l2 2 4.2-4.2" />
    </>
  ),
  shieldAlert: (
    <>
      <path d="M12 3l7.5 3v6c0 4.7-3.2 8-7.5 9.4C7.7 20 4.5 16.7 4.5 12V6z" />
      <path d="M12 8.8v3.4M12 15.6v.4" />
    </>
  ),
  shieldX: (
    <>
      <path d="M12 3l7.5 3v6c0 4.7-3.2 8-7.5 9.4C7.7 20 4.5 16.7 4.5 12V6z" />
      <path d="M10 10l4 4M14 10l-4 4" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h9M17.5 7H20M4 17h4.5M13 17h7" />
      <circle cx="15" cy="7" r="2.2" />
      <circle cx="10.5" cy="17" r="2.2" />
    </>
  ),
  chart: (
    <>
      <path d="M4 4v16h16" />
      <path d="M7.5 15l3.2-4.2 3 2.1L18 7" />
    </>
  ),
  cpu: (
    <>
      <rect x="4.5" y="4.5" width="15" height="15" rx="2.5" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
      <path d="M9 2.5v2M15 2.5v2M9 19.5v2M15 19.5v2M2.5 9h2M2.5 15h2M19.5 9h2M19.5 15h2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4" />
    </>
  ),
  moon: <path d="M21 12.9A9 9 0 1 1 11.1 3a7.2 7.2 0 0 0 9.9 9.9z" />,
  bell: (
    <>
      <path d="M18 8.5A6 6 0 0 0 6 8.5c0 6.5-2.5 8.5-2.5 8.5h17S18 15 18 8.5" />
      <path d="M13.7 20.5a2 2 0 0 1-3.4 0" />
    </>
  ),
  minimize: <path d="M3 12h18" />,
  maximize: <rect x="3.5" y="3.5" width="17" height="17" rx="1.5" />,
  close: <path d="M5 5l14 14M19 5L5 19" />,
  refresh: (
    <>
      <path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1" />
      <path d="M20.5 3.5v5.2h-5.2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.8" />
      <path d="M20 20l-4.4-4.4" />
    </>
  ),
  check: <path d="M20 6.5L9.2 17.5 4 12.3" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  alert: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.8v4.6M12 16.2v.4" />
    </>
  ),
  chevronRight: <path d="M9.5 5.5L16 12l-6.5 6.5" />,
  chevronLeft: <path d="M14.5 5.5L8 12l6.5 6.5" />,
  chevronDown: <path d="M5.5 9.5L12 16l6.5-6.5" />,
  terminal: (
    <>
      <path d="M4 17l6.2-5L4 7" />
      <path d="M12.5 19h7.5" />
    </>
  ),
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
  message: <path d="M20.5 14.5a2.2 2.2 0 0 1-2.2 2.2H7.8L3.5 20.9V5.7a2.2 2.2 0 0 1 2.2-2.2h12.6a2.2 2.2 0 0 1 2.2 2.2z" />,
  arrowRight: <path d="M4.5 12h15M13.5 6l6 6-6 6" />,
  play: <path d="M8.5 5.4l10 6.6-10 6.6z" />,
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" />,
  copy: (
    <>
      <rect x="8.5" y="8.5" width="12" height="12" rx="2" />
      <path d="M15.5 8.5v-3a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3" />
    </>
  ),
  flag: <path d="M5 21V4M5 5h12.5l-2.2 4 2.2 4H5" />,
  zap: <path d="M13.5 2.5L4 14h6.5l-1 7.5L20 10h-6.5z" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="M12 7.2V12l3.2 2" />
    </>
  ),
  database: (
    <>
      <ellipse cx="12" cy="6" rx="7.5" ry="3" />
      <path d="M4.5 6v12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6" />
      <path d="M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3" />
    </>
  ),
  network: (
    <>
      <circle cx="12" cy="5" r="2.5" />
      <circle cx="5" cy="19" r="2.5" />
      <circle cx="19" cy="19" r="2.5" />
      <path d="M12 7.5v4M12 11.5L6.3 16.7M12 11.5l5.7 5.2" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="M6.2 6.2l11.6 11.6" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.8" />
      <path d="M4.8 20.5c.6-3.6 3.7-5.7 7.2-5.7s6.6 2.1 7.2 5.7" />
    </>
  ),
  hash: <path d="M9.5 3.5L7 20.5M17 3.5l-2.5 17M3.8 9h16.4M3 15h16.4" />,
  external: (
    <>
      <path d="M13.5 4.5h6v6" />
      <path d="M19.5 4.5L11 13" />
      <path d="M18 14.5v4a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
    </>
  ),
  layers: (
    <>
      <path d="M12 2.8l9 4.7-9 4.7-9-4.7z" />
      <path d="M3 12.2l9 4.7 9-4.7M3 16.8l9 4.7 9-4.7" />
    </>
  ),
  dot: <circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none" />,
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h.1a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName;
  size?: number;
}

export function Icon({ name, size = 16, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {PATHS[name]}
    </svg>
  );
}
