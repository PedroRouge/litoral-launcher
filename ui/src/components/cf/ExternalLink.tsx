import type { ReactNode } from "react";
import { useOpenExternal } from "../../hooks/useOpenExternal";
import { ExternalIcon } from "../glass/Icons";

/** Opens an https link in the system browser, never inside the launcher window. */
export function ExternalLink({ href, children, className = "" }: { href: string; children: ReactNode; className?: string }) {
  const openLink = useOpenExternal();
  return (
    <a
      href={href}
      className={`link ext-link ${className}`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        void openLink(href);
      }}
    >
      {children}
      <ExternalIcon width={13} height={13} />
    </a>
  );
}
