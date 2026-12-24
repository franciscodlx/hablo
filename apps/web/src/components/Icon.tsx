/**
 * The few icons Hablo uses, as inline SVG (one stroke style, sized by the text around them). They replace
 * emoji, which look different on every system. Decorative by default: the text next to them says it.
 */
const PATHS = {
  phone:
    'M5 4h3.5l2 5-2.4 1.5a11 11 0 0 0 5.4 5.4L15 13.5l5 2V19a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z',
  phoneIncoming:
    'M5 4h3.5l2 5-2.4 1.5a11 11 0 0 0 5.4 5.4L15 13.5l5 2V19a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z M15 3v6h6 M21 3l-6 6',
  keyboard: 'M3 6h18v12H3z M7 10h.01 M11 10h.01 M15 10h.01 M7 14h10',
  mic: 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z M5 11a7 7 0 0 0 14 0 M12 18v3',
  check: 'M4 12.5 9.5 18 20 6.5',
  half: 'M12 3a9 9 0 1 0 0 18Z M12 3a9 9 0 0 1 0 18',
  cross: 'M6 6l12 12 M18 6 6 18',
  hand: 'M8 13V5.5a1.5 1.5 0 0 1 3 0V11 M11 10V4.5a1.5 1.5 0 0 1 3 0V11 M14 10.5V6a1.5 1.5 0 0 1 3 0v8a7 7 0 0 1-7 7h-.5a6 6 0 0 1-5-2.7L3 15.5a1.6 1.6 0 0 1 2.6-1.9L8 16',
  message: 'M4 5h16v11H9l-5 4Z',
  reply: 'M10 8 5 12l5 4 M5 12h9a5 5 0 0 1 5 5v1',
  keys: 'M6 5h.01 M12 5h.01 M18 5h.01 M6 11h.01 M12 11h.01 M18 11h.01 M6 17h.01 M12 17h.01 M18 17h.01',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon(props: { readonly name: IconName; readonly className?: string }) {
  return (
    <svg
      className={props.className === undefined ? 'icon' : `icon ${props.className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={props.name === 'keys' ? 3 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[props.name]} />
    </svg>
  );
}
