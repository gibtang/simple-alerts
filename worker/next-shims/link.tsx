import type { ComponentProps } from 'react';

// Minimal next/link replacement: every usage in the ported pages renders a
// plain same-origin anchor at the DOM level, so a bare <a> keeps the markup
// identical without the Next runtime. Client-only options (prefetch,
// replace, legacyBehavior) are accepted and ignored so page modules stay
// untouched.
type LinkProps = ComponentProps<'a'> & {
  replace?: boolean;
  prefetch?: boolean | null;
  legacyBehavior?: boolean;
};

// className is passed first so the emitted attribute order matches the Next
// app's Link output (<a class="…" href="…">).
export default function Link({
  replace: _replace,
  prefetch: _prefetch,
  legacyBehavior: _legacy,
  className,
  ...anchorProps
}: LinkProps) {
  return <a className={className} {...anchorProps} />;
}
