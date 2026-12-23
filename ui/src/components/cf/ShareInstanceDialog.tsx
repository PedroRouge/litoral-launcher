import { useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { findSkin } from "../../lib/friendSkin";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { Instance, RecipeBuild } from "../../lib/types";
import { Button, Dialog, Field } from "../glass/Glass";
import { AlertIcon, CheckIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";

export function ShareInstanceDialog({ inst, onClose }: { inst: Instance; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends, litoral } = useLauncher();
  const list = friends?.friends ?? [];
  const [to, setTo] = useState(list[0]?.username ?? "");
  const [preview, setPreview] = useState<RecipeBuild | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    ipc.sharePreview(inst.id).then(setPreview, (e) => setErr(toAppError(e).message));
  }, [inst.id]);

  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      await ipc.shareSend(inst.id, to);
      setDone(true);
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const footer = (
    <>
      <Button onClick={onClose}>{done ? t("Close", "Cerrar") : t("Cancel", "Cancelar")}</Button>
      {!done && <Button variant="primary" disabled={busy || !to || !preview || !litoral} onClick={() => void send()}>{busy ? t("Sending", "Enviando") : t("Send to chat", "Enviar por chat")}</Button>}
    </>
  );

  return (
    <Dialog title={t(`Share ${inst.name}`, `Compartir ${inst.name}`)} onClose={onClose} footer={footer}>
      <p className="pd-summary">
        {t(
          "Your friend gets a message with this instance's recipe: the Minecraft version, the loader and the exact mods, resource packs and shaders from CurseForge and Modrinth. Their launcher downloads everything from there.",
          "Tu amigo recibe un mensaje con la receta de esta instancia: la versión de Minecraft, el loader y los mods, paquetes de recursos y shaders exactos de CurseForge y Modrinth. Su launcher lo descarga todo de ahí.",
        )}
      </p>
      {preview && preview.untracked > 0 && (
        <div className="notice notice-warn" role="status">
          <AlertIcon width={16} height={16} />
          <p>{t(`${preview.untracked} file(s) did not come from a catalog and will not be included.`, `${preview.untracked} archivo(s) no vienen de un catálogo y no se van a incluir.`)}</p>
        </div>
      )}
      {!litoral && <p className="field-hint field-hint-err" role="alert">{t("Sign in with your Litoral account to use the chat.", "Entrá con tu cuenta Litoral para usar el chat.")}</p>}
      {litoral && list.length === 0 && <p className="field-hint field-hint-err" role="alert">{t("Add a friend first.", "Primero agregá un amigo.")}</p>}
      {list.length > 0 && !done && (
        <Field label={t("Send to", "Enviar a")}>
          <div className="friend-pick">
          <SkinHead name={to} size={34} skin={findSkin(friends, to)} />
          <select className="input" value={to} onChange={(e) => setTo(e.target.value)} aria-label={t("Friend", "Amigo")}>
            {list.map((f) => <option key={f.username} value={f.username}>{f.username}</option>)}
          </select>
          </div>
        </Field>
      )}
      {preview && !done && <p className="friend-sub">{preview.recipe.mods.length === 1 ? t("1 file in the recipe.", "1 archivo en la receta.") : t(`${preview.recipe.mods.length} files in the recipe.`, `${preview.recipe.mods.length} archivos en la receta.`)}</p>}
      {done && <div className="notice notice-ok" role="status"><CheckIcon width={16} height={16} /><p>{t(`Sent to ${to}. They can install it from the chat.`, `Enviado a ${to}. Lo puede instalar desde el chat.`)}</p></div>}
      {err && <p className="form-err" role="alert">{err}</p>}
    </Dialog>
  );
}
