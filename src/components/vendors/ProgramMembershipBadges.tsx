// OPE-1745 — "Maine Made member ↗" on vendor pages.
//
// Ruled by John, 2026-12-01: option A (text only) now, option B (the program's
// logo) later. The logo waits on written permission from the program and the
// logo file, so this component carries an optional `logo` slot that is OFF by
// default: adding B is passing a `logo` for that program, not a rewrite.
//
// Which memberships qualify is decided by `publicProgramBadges` in
// packages/db-schema/src/vendor-program-memberships.ts (active rows of a known
// program only). This component renders what it is given and nothing else.

import type { PublicProgramBadge } from "@takemetothefair/db-schema";

export interface ProgramBadgeLogo {
  /** Already-transformed `/cdn-cgi/image/...` URL (format=auto). */
  src: string;
  alt: string;
  /** Intrinsic size, so the slot reserves its box (no CLS). */
  width: number;
  height: number;
}

interface ProgramMembershipBadgesProps {
  badges: ReadonlyArray<PublicProgramBadge>;
  /** Option B slot — off unless a logo is passed for that program. */
  logos?: Partial<Record<PublicProgramBadge["program"], ProgramBadgeLogo>>;
  className?: string;
}

export function ProgramMembershipBadges({
  badges,
  logos,
  className,
}: ProgramMembershipBadgesProps) {
  if (badges.length === 0) return null;
  return (
    <span className={className} role="group" aria-label="Program memberships">
      {badges.map((badge) => {
        const logo = logos?.[badge.program];
        return (
          <a
            key={badge.program}
            href={badge.href}
            target="_blank"
            rel="noopener"
            data-program={badge.program}
            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-xs font-medium text-foreground hover:bg-muted"
            title={`Listed as a ${badge.name} member. Opens ${badge.name}'s site in a new tab.`}
          >
            {logo && (
              // eslint-disable-next-line @next/next/no-img-element -- a small, pre-transformed CDN mark with a reserved box
              <img
                src={logo.src}
                alt={logo.alt}
                width={logo.width}
                height={logo.height}
                loading="lazy"
                decoding="async"
                className="h-4 w-auto"
              />
            )}
            {badge.name} member
            <span aria-hidden="true">↗</span>
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        );
      })}
    </span>
  );
}
