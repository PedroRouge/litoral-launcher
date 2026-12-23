import type React from "react";
import type { CatalogSource } from "../../lib/types";
import { tx, useLanguage } from "../../lib/language";

/** Simplified marks of the two catalogs, drawn inline so nothing is fetched. */
export function CurseForgeLogo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="6" fill="#F16436" />
      <path d="M5 8.2h14l-1.1 1.9H11.6c.9.9 1.9 1.4 3.2 1.5L13.5 14c1.1.1 2.1.5 3 1.2l-.7 1.6H9.4l.5-1.6c-.8 0-1.4.1-2 .4l.3-1.6c.7-.3 1.4-.4 2.1-.4-1-.5-1.8-1.3-2.2-2.500l.9-1.3H5z" fill="#fff" />
    </svg>
  );
}

export function ModrinthLogo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="6" fill="#1BD96A" />
      <path d="M12 4.5a7.5 7.5 0 1 0 7.2 9.6l-2.3-.6A5.2 5.2 0 1 1 12 6.800z" fill="#0b1f14" />
      <path d="M12 8.200l3.6 1-.9 3.3-3.3-.9z" fill="#0b1f14" />
    </svg>
  );
}

export function SourceTabs({ value, onChange }: { value: CatalogSource; onChange: (v: CatalogSource) => void }) {
  const { language } = useLanguage();
  const opts: Array<{ id: CatalogSource; name: string; logo: React.ReactNode }> = [
    { id: "curseforge", name: "CurseForge", logo: <CurseForgeLogo /> },
    { id: "modrinth", name: "Modrinth", logo: <ModrinthLogo /> },
  ];
  return (
    <div className="src-tabs" role="radiogroup" aria-label={tx(language, "Catalog", "Catálogo")}>
      {opts.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          className="src-tab"
          data-on={value === o.id}
          data-src={o.id}
          onClick={() => onChange(o.id)}
        >
          {o.logo}
          <span>{o.name}</span>
        </button>
      ))}
    </div>
  );
}
