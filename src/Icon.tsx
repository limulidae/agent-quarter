import type { ReactNode } from 'react';

/* Inline SVG icon set — one consistent stroke style, no emoji icons. */
const ICON_PATHS: Record<string, ReactNode> = {
  building: (
    <>
      <path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16" />
      <path d="M16 9h3a1 1 0 0 1 1 1v11" />
      <path d="M2 21h20" />
      <path d="M8 7h2M8 11h2M8 15h2M12 7h0M12 11h0M12 15h0" />
    </>
  ),
  sparkles: (
    <>
      <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z" />
      <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9Z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </>
  ),
  hand: (
    <>
      <path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11m0-6.5v-1a1.5 1.5 0 0 1 3 0V11m0-6a1.5 1.5 0 0 1 3 0v7m0-4a1.5 1.5 0 0 1 3 0v5a7 7 0 0 1-7 7h-1a7 7 0 0 1-6-3.3L4.6 13a1.6 1.6 0 0 1 2.7-1.6L8 13" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </>
  ),
  check: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.5 2.5 2.5 4.5-5" />
    </>
  ),
  alert: (
    <>
      <path d="M12 3 2.5 20h19Z" />
      <path d="M12 10v4M12 17.5h0" />
    </>
  ),
  send: (
    <>
      <path d="M21 3 10 14" />
      <path d="M21 3 14 21l-4-7-7-4Z" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
  walk: (
    <>
      <circle cx="13" cy="4.5" r="1.8" />
      <path d="m12.5 8-2.3 3 1.6 2.6.7 4.4" />
      <path d="m10.2 11-2.7 1.6-1 3.4" />
      <path d="m11.8 13.6 2.4 1.8 1 4.6" />
      <path d="m12.5 8 2.2 1.4 2.3.4" />
    </>
  ),
  seat: (
    <>
      <path d="M6 11V6a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3v5" />
      <path d="M4 13a2 2 0 0 1 4 0v1h8v-1a2 2 0 0 1 4 0v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z" />
      <path d="M6 20v1M18 20v1" />
    </>
  ),
  palette: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="8.5" cy="10" r="1" fill="currentColor" />
      <circle cx="12" cy="7.5" r="1" fill="currentColor" />
      <circle cx="15.5" cy="10" r="1" fill="currentColor" />
      <path d="M12 21a2.5 2.5 0 0 1 0-5h2a4 4 0 0 0 4-4" />
    </>
  ),
  camera: (
    <>
      <path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
      <circle cx="12" cy="14" r="3.5" />
    </>
  ),
  moon: (
    <>
      <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M19.5 4.5l-1.4 1.4M5.9 18.1l-1.4 1.4" />
    </>
  ),
  mask: (
    <>
      <path d="M3 5c3 1.5 6 2 9 2s6-.5 9-2c0 7-3 13-9 15C6 18 3 12 3 5Z" />
      <path d="M7.5 10h.01M16.5 10h.01M9 15c1.8 1.2 4.2 1.2 6 0" />
    </>
  ),
  clipboard: (
    <>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4a3 3 0 0 1 6 0" />
      <path d="M9 11h6M9 15h4" />
    </>
  ),
  telescope: (
    <>
      <path d="m14 4 6 6-9 3-3-3Z" />
      <path d="m11 13-4 8M14 14l3 7M8 16l-3 5" />
    </>
  ),
  party: (
    <>
      <path d="M5 21 8 10l6 6Z" />
      <path d="M14 4h.01M19 7h.01M16 11h.01M21 13h.01M11 2h.01" />
      <path d="M15 7c1.5.5 2.5-.5 3-2M18 12c1.5.5 2.5-.5 3-2" />
    </>
  ),
  brain: (
    <>
      <path d="M12 4a4 4 0 0 1 4 4c2 .5 3 2 3 4a5 5 0 0 1-3 4.6V19a2 2 0 0 1-2 2h-2Z" />
      <path d="M12 4a4 4 0 0 0-4 4c-2 .5-3 2-3 4a5 5 0 0 0 3 4.6V19a2 2 0 0 0 2 2h2Z" />
    </>
  ),
  sprout: (
    <>
      <path d="M12 21v-8" />
      <path d="M12 13C12 9 9 6 4.5 6c0 4.5 3 7 7.5 7Z" />
      <path d="M12 11c0-4 3-7 7.5-7 0 4.5-3 7-7.5 7Z" />
    </>
  ),
  store: (
    <>
      <path d="M4 10v10h16V10" />
      <path d="M3 6l1.5-3h15L21 6c0 2-1.5 3.5-3.5 3.5S14 8 12 8s-3.5 1.5-5.5 1.5S3 8 3 6Z" />
      <path d="M9 20v-6h6v6" />
    </>
  ),
  news: (
    <>
      <rect x="3" y="5" width="15" height="14" rx="2" />
      <path d="M18 9h2a1 1 0 0 1 1 1v8a2 2 0 0 1-2 2" />
      <path d="M7 9h7M7 13h7M7 17h4" />
    </>
  ),
  code: (
    <>
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="m9 9-2.5 2L9 13M15 9l2.5 2L15 13M8 21h8" />
    </>
  ),
  square: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="3" strokeDasharray="4 3" />
    </>
  ),
  star: (
    <>
      <path d="m12 3 2.7 5.6 6.1.8-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.8Z" />
    </>
  ),
  home: (
    <>
      <path d="m3 11 9-8 9 8" />
      <path d="M5 10v10h14V10" />
    </>
  ),
  cloud: (
    <>
      <path d="M7 18a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 18.3 11 3.8 3.8 0 0 1 17.5 18Z" />
    </>
  ),
  play: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m10 8.5 6 3.5-6 3.5Z" />
    </>
  ),
  sparkle: (
    <>
      <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z" />
      <path d="M19 15l.9 2.6L22.5 18.5l-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9Z" />
    </>
  ),
  orbit: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M20.2 15.5c1.3-.6 2-1.5 1.8-2.6-.4-2.4-5-3.9-10.4-3.4C6.2 9.9 2.3 12.3 2.7 14.7c.2 1.1 1.2 1.9 2.7 2.2" />
      <circle cx="19" cy="5" r="1.6" />
    </>
  ),
  swap: (
    <>
      <path d="M4 7h13M13 3l4 4-4 4" />
      <path d="M20 17H7M11 13l-4 4 4 4" />
    </>
  ),
  phone: (
    <>
      <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
      <path d="M11 18.5h2" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="4.5" />
      <path d="M11.2 11.8 20 3M16.5 6.5l3 3M13.8 9.2l2.2 2.2" />
    </>
  ),
};
export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[name] ?? ICON_PATHS.sparkle}
    </svg>
  );
}
