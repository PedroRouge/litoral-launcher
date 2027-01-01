import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";

export type Language = "en" | "es";

interface LanguageContextValue {
  language: Language;
  setLanguage: (language: Language) => void;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);
const STORAGE_KEY = "mcl.language.v1";

/** The `lang` attribute for a UI language. */
export const htmlLang = (language: Language): string => (language === "es" ? "es-AR" : "en");

export function initialLanguage(): Language {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setValue] = useState<Language>(initialLanguage);
  useEffect(() => { document.documentElement.lang = htmlLang(language); }, [language]);
  const setLanguage = (next: Language) => {
    setValue(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Keep the selected language for this session if storage is unavailable.
    }
  };
  const value = useMemo(() => ({ language, setLanguage }), [language]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageContextValue {
  const value = useContext(LanguageContext);
  if (!value) throw new Error("useLanguage must be used inside <LanguageProvider>");
  return value;
}

export function tx(language: Language, english: string, spanish: string): string {
  return language === "es" ? spanish : english;
}
