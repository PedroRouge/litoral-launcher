import type { SharedChoice } from "../../lib/types";
import { tx, useLanguage } from "../../lib/language";
import { newJarsText } from "../../lib/sharedText";
import { Button, Dialog } from "../glass/Glass";

/** Asked when starting a shared server would replace something without permission. */
export default function SharedChoiceDialog({ code, detail, onPick, onClose }: { code: "shared_conflict" | "shared_new_jars"; detail: string; onPick: (c: SharedChoice) => void; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const conflict = code === "shared_conflict";
  return (
    <Dialog
      title={conflict ? t("Two different versions", "Hay dos versiones distintas") : t("New mods from your friend", "Mods nuevos de tu amigo")}
      onClose={onClose}
      footer={conflict ? (
        <>
          <Button onClick={onClose}>{t("Cancel", "Cancelar")}</Button>
          <Button onClick={() => onPick("mine")}>{t("Use mine", "Usar la mía")}</Button>
          <Button variant="primary" onClick={() => onPick("theirs")}>{t("Use my friend's", "Usar la de mi amigo")}</Button>
        </>
      ) : (
        <>
          <Button onClick={onClose}>{t("Cancel", "Cancelar")}</Button>
          <Button variant="primary" onClick={() => onPick("trust")}>{t("I trust them, continue", "Confío, continuar")}</Button>
        </>
      )}
    >
      {conflict ? (
        <>
          <p>{t("This PC has changes that were never sent, and your friend published a newer version after that.", "Esta PC tiene cambios que nunca se enviaron y tu amigo publicó una versión más nueva después.")}</p>
          <p>{t("With your friend's version, a copy of your world is saved first (World copies). With yours, your friend's progress is replaced; their PC saves a copy before receiving it.", "Con la de tu amigo, antes se guarda una copia de tu mundo (Copias). Con la tuya, se reemplaza su avance; su PC guarda una copia antes de recibirla.")}</p>
        </>
      ) : (
        <>
          <p>{t("Mods run code on your PC. Continue only if you expected these:", "Los mods ejecutan código en tu PC. Seguí solo si esperabas estos:")}</p>
          <p>{newJarsText(language, detail)}</p>
        </>
      )}
    </Dialog>
  );
}
