import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { findSkin } from "../../lib/friendSkin";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ChatMessage, RecipeInstall, SharedInstance } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";
import { SkinHead } from "../glass/Sidebar";

function InstanceCard({ recipe, mine }: { recipe: SharedInstance; mine: boolean }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { refreshInstances, runInstall, queued } = useLauncher();
  const [phase, setPhase] = useState<"idle" | "busy" | "done" | "err">("idle");
  const [out, setOut] = useState<RecipeInstall | null>(null);
  const [err, setErr] = useState("");
  const go = async () => {
    setPhase("busy");
    try {
      setOut(await runInstall(recipe.name, true, null, () => ipc.shareInstall(recipe)));
      await refreshInstances().catch(() => undefined);
      setPhase("done");
    } catch (e) {
      if (isCancelled(e)) return setPhase("idle");
      setErr(toAppError(e).message);
      setPhase("err");
    }
  };
  return (
    <div className="chat-inst">
      <strong>{recipe.name}</strong>
      <span>Minecraft {recipe.mcVersion} · {recipe.loader} · {recipe.mods.length} {t("files", "archivos")}</span>
      {!mine && phase !== "done" && (
        <Button variant="primary" disabled={phase === "busy"} onClick={() => void go()}>
          {phase === "busy" ? queued.some((q) => q.title === recipe.name) ? t("Queued", "En cola") : t("Installing…", "Instalando…") : phase === "err" ? t("Try again", "Reintentar") : t("Install this instance", "Instalar esta instancia")}
        </Button>
      )}
      {phase === "done" && out && (
        <span role="status">
          {t(`Installed ${out.installed} of ${recipe.mods.length}.`, `Se instalaron ${out.installed} de ${recipe.mods.length}.`)}
          {out.failed.length > 0 && ` ${t("Failed:", "Fallaron:")} ${out.failed.slice(0, 3).join("; ")}`}
        </span>
      )}
      {phase === "err" && <span className="form-err" role="alert">{err}</span>}
    </div>
  );
}

export function ChatDialog({ friend, onClose }: { friend: string; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends } = useLauncher();
  const [msgs, setMsgs] = useState<ChatMessage[]>([]);
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const last = useRef(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      ipc.chatConversation(friend, last.current).then(
        (l) => {
          if (!alive || l.length === 0) return;
          last.current = Math.max(last.current, ...l.map((m) => m.id));
          setMsgs((cur) => [...cur, ...l.filter((m) => !cur.some((c) => c.id === m.id))]);
        },
        (e) => alive && setErr(toAppError(e).message),
      );
    void load();
    const timer = window.setInterval(load, 4000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [friend]);

  useEffect(() => { box.current?.scrollTo({ top: box.current.scrollHeight }); }, [msgs.length]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setErr(null);
    try {
      await ipc.chatSend(friend, body);
      setText("");
      const l = await ipc.chatConversation(friend, last.current);
      if (l.length) {
        last.current = Math.max(last.current, ...l.map((m) => m.id));
        setMsgs((cur) => [...cur, ...l.filter((m) => !cur.some((c) => c.id === m.id))]);
      }
    } catch (x) {
      setErr(toAppError(x).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog wide title={t(`Chat with ${friend}`, `Chat con ${friend}`)} onClose={onClose} footer={<Button onClick={onClose}>{t("Close", "Cerrar")}</Button>}>
      <div className="chat-peer">
        <SkinHead name={friend} size={32} skin={findSkin(friends, friend)} />
        <strong>{friend}</strong>
      </div>
      <div className="chat-box" ref={box} role="log" aria-live="polite">
        {msgs.length === 0 && <p className="friend-sub">{t("No messages yet. Say hi!", "Todavía no hay mensajes. ¡Saludá!")}</p>}
        {msgs.map((m) => (
          <div key={m.id} className="chat-msg" data-mine={m.mine}>
            {m.kind === "instance" && m.instance ? <InstanceCard recipe={m.instance} mine={m.mine} /> : <p>{m.text}</p>}
          </div>
        ))}
      </div>
      {err && <p className="form-err" role="alert">{err}</p>}
      <form className="friends-add" onSubmit={send}>
        <input className="input" value={text} maxLength={500} onChange={(e) => setText(e.target.value)} placeholder={t("Write a message", "Escribí un mensaje")} aria-label={t("Message", "Mensaje")} autoComplete="off" />
        <Button variant="primary" type="submit" disabled={sending || !text.trim()}>{t("Send", "Enviar")}</Button>
      </form>
    </Dialog>
  );
}
