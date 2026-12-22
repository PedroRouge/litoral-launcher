import type { ReactNode } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import { ExternalIcon } from "../glass/Icons";

/** Opens an https link in the system browser, never inside the launcher window. */
export function ExternalLink({ href, children, className = "" }: { href: string; children: ReactNode; className?: string }) {
  const { notify } = useLauncher();
  return (
    <a
      href={href}
      className={`link ext-link ${className}`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        ipc.openExternal(href).catch((err) => notify(`Could not open the link. ${toAppError(err).message}`, "err"));
      }}
    >
      {children}
      <ExternalIcon width={13} height={13} />
    </a>
  );
}
