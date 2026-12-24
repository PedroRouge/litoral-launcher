import { useLanguage, tx } from "../../lib/language";

/** In place of a section the administrators have turned off. */
export function FeatureOff() {
  const { language } = useLanguage();
  return (
    <div className="empty" role="status">
      <p className="empty-title">{tx(language, "Communities are turned off", "Las comunidades están apagadas")}</p>
      <p className="empty-text">{tx(language, "The administrators have paused them for now. Nothing was deleted.", "Los administradores las pausaron por ahora. No se borró nada.")}</p>
    </div>
  );
}
