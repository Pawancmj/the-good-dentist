import Image from "next/image";
import Link from "next/link";

import { CLINIC_NAME } from "@/lib/constants";
import { cn } from "@/lib/utils";

/**
 * Official The Good Dentist logo assets.
 *
 * `LOGO_SRC` is the single swap point for the brand mark. The current file is
 * the official square artwork supplied by the client
 * (`public/images/logo.jpeg`, 1600×1600): it carries the tooth mark, the
 * "The Good Dentist" wordmark and the "Rooted in care." tagline inside the
 * image, so no separate text elements are rendered next to it.
 *
 * The vector square logo stays available at
 * `public/images/branding/the-good-dentist-logo.svg` for print, social cards
 * and the admin shell.
 */
export const LOGO_SRC = "/images/logo.jpeg";
export const LOGO_SQUARE_SRC = "/images/branding/the-good-dentist-logo.svg";

type LogoProps = {
  className?: string;
  /** Hide the wordmark on the smallest breakpoints (mobile menu usage). */
  href?: string;
};

export function Logo({ className, href = "/" }: LogoProps) {
  return (
    <Link
      href={href}
      aria-label={`${CLINIC_NAME} — home`}
      className={cn("group flex items-center", className)}
    >
      {/*
        Official logo — rendered at a fixed height so the original 1:1 aspect
        ratio is always preserved. `object-contain` guarantees no stretching or
        cropping; `priority` keeps the eager loading the plain `<img>` had.
      */}
      <Image
        src={LOGO_SRC}
        alt="The Good Dentist Logo"
        width={1600}
        height={1600}
        priority
        sizes="(min-width: 640px) 56px, 48px"
        className="h-12 w-auto object-contain object-left transition-transform duration-300 group-hover:-translate-y-0.5 sm:h-14"
      />
    </Link>
  );
}
