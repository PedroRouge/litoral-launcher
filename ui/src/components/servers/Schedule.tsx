import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createPortal } from "react-dom";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { Language } from "../../lib/language";
import type { RestartMode, ServerInfo, ServerSchedule, ServerScheduleView } from "../../lib/types";
import { usePolling } from "../../lib/lightMode";
import { Button, Dialog, Field, Segmented } from "../glass/Glass";

/** "today 04:30", "tomorrow 04:30" or a short date with the time. */
function when(ms: number, language: Language): string {
  const locale = language === "es" ? "es-AR" : "en-US";
  const at = new Date(ms);
  const time = at.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
  const days = Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return tx(language, `today ${time}`, `hoy ${time}`);
  if (days === 1) return tx(language, `tomorrow ${time}`, `mañana ${time}`);
  return `${at.toLocaleDateString(locale, { day: "numeric", month: "short" })} ${time}`;
}

/** Removable values plus the field that adds one. */
function ValueList<T extends string | number>({ label, hint, values, format, onChange, max, type, parse, addLabel, placeholder, bad }: {
  label: string; hint: string; values: T[]; format: (v: T) => string; onChange: (v: T[]) => void; max: number;
  type: "time" | "number"; parse: (raw: string) => T | null; addLabel: string; placeholder: string; bad: string;
}) {
  const { language } = useLanguage();
  const [draft, setDraft] = useState("");
  const parsed = parse(draft);
  const add = () => {
    if (parsed === null || values.length >= max) return;
    if (!values.includes(parsed)) onChange([...values, parsed].sort((a, b) => (typeof a === "number" ? (b as number) - a : String(a).localeCompare(String(b)))));
    setDraft("");
  };
  return (
    <Field label={label} hint={hint}>
      <div className="values">
        {values.map((v) => (
          <span key={v} className="value-chip">
            {format(v)}
            <button type="button" aria-label={tx(language, `Remove ${format(v)}`, `Quitar ${format(v)}`)} onClick={() => onChange(values.filter((x) => x !== v))}>&times;</button>
          </span>
        ))}
        <input
          className="input value-input"
          type={type}
          min={type === "number" ? 1 : undefined}
          max={type === "number" ? 60 : undefined}
          value={draft}
          disabled={values.length >= max}
          aria-label={`${label}: ${addLabel}`}
          aria-invalid={draft !== "" && parsed === null}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
        />
        <Button disabled={parsed === null || values.length >= max} onClick={add}>{addLabel}</Button>
      </div>
      {draft !== "" && parsed === null && <p className="field-hint field-hint-err" role="alert">{bad}</p>}
      {values.length >= max && <p className="field-hint">{tx(language, `That is the most you can add (${max}).`, `Es el máximo que se puede agregar (${max}).`)}</p>}
    </Field>
  );
}

const inRange = (raw: string, min: number, max: number) => /^\d+$/.test(raw) && Number(raw) >= min && Number(raw) <= max;
const time = (raw: string) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : null);

function ScheduleDialog({ s, onClose, onSaved }: { s: ServerInfo; onClose: () => void; onSaved: (v: ServerScheduleView) => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [draft, setDraft] = useState<ServerSchedule | null>(null);
  const [every, setEvery] = useState("6");
  const [keep, setKeep] = useState("5");
  const [age, setAge] = useState("0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    ipc.serverScheduleGet(s.id).then(
      ({ schedule }) => {
        setDraft(schedule);
        setEvery(String(schedule.restartEveryHours));
        setKeep(String(schedule.keepAuto));
        setAge(String(schedule.maxAgeDays));
      },
      (e) => setError(toAppError(e).message),
    );
  }, [s.id]);
  useEffect(load, [load]);

  const patch = (p: Partial<ServerSchedule>) => { setError(null); setDraft((d) => (d ? { ...d, ...p } : d)); };
  const everyOk = draft?.restartMode !== "interval" || inRange(every, 1, 168);
  const timesOk = draft?.restartMode !== "daily" || draft.restartTimes.length > 0;
  const keepOk = inRange(keep, 1, 50);
  const ageOk = inRange(age, 0, 365);
  const valid = !!draft && everyOk && timesOk && keepOk && ageOk;

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!draft || !valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const view = await ipc.serverScheduleSet(s.id, {
        ...draft,
        restartEveryHours: inRange(every, 1, 168) ? Number(every) : draft.restartEveryHours,
        keepAuto: Number(keep),
        maxAgeDays: Number(age),
      });
      onSaved(view);
      onClose();
    } catch (x) {
      setError(toAppError(x).message);
      setBusy(false);
    }
  };

  return (
    <Dialog
      wide
      title={t(`Schedule of ${s.name}`, `Horarios de ${s.name}`)}
      onClose={onClose}
      footer={<><Button onClick={onClose}>{t("Cancel", "Cancelar")}</Button><Button variant="primary" disabled={!valid || busy} onClick={() => void save()}>{busy ? t("Saving", "Guardando") : t("Save schedule", "Guardar horarios")}</Button></>}
    >
      <p className="notice">{t("Planned restarts and copies run while the launcher is open or in the tray. If you quit it completely, they do not run.", "Los reinicios y las copias programadas corren con el launcher abierto o en la bandeja. Si lo cerrás del todo, no corren.")}</p>
      {!draft && !error && <p className="field-hint" role="status">{t("Loading…", "Cargando…")}</p>}
      {!draft && error && <p className="form-err" role="alert">{error} <button type="button" className="link" onClick={load}>{t("Try again", "Reintentar")}</button></p>}
      {draft && (
        <form className="form sched" onSubmit={(e) => void save(e)}>
          <h3>{t("Restarts", "Reinicios")}</h3>
          <Segmented<RestartMode>
            label={t("Restarts", "Reinicios")}
            value={draft.restartMode}
            onChange={(restartMode) => patch({ restartMode })}
            options={[
              { value: "off", label: t("Off", "No reiniciar") },
              { value: "daily", label: t("At set times", "A ciertas horas") },
              { value: "interval", label: t("Every few hours", "Cada tantas horas") },
            ]}
          />
          {draft.restartMode === "daily" && (
            <>
              <ValueList label={t("Restart times", "Horas de reinicio")} hint={t("This PC's time, up to 8.", "Hora de esta PC, hasta 8.")} values={draft.restartTimes} format={(v) => v} max={8} type="time" parse={time} addLabel={t("Add time", "Agregar hora")} placeholder="HH:MM" bad={t("Use a time from 00:00 to 23:59.", "Usá una hora de 00:00 a 23:59.")} onChange={(restartTimes) => patch({ restartTimes })} />
              {!timesOk && <p className="field-hint field-hint-err" role="alert">{t("Add at least one time.", "Agregá al menos una hora.")}</p>}
            </>
          )}
          {draft.restartMode === "interval" && (
            <Field label={t("Hours between restarts", "Horas entre reinicios")} hint={t("From 1 to 168.", "De 1 a 168.")}>
              <input className="input short" type="number" min={1} max={168} value={every} aria-invalid={!everyOk} aria-label={t("Hours between restarts", "Horas entre reinicios")} onChange={(e) => setEvery(e.target.value)} />
              {!everyOk && <p className="field-hint field-hint-err" role="alert">{t("Use a whole number of hours from 1 to 168.", "Usá un número entero de horas, de 1 a 168.")}</p>}
            </Field>
          )}
          {draft.restartMode !== "off" && (
            <>
              <ValueList label={t("Warn players before (minutes)", "Avisar a los jugadores antes (minutos)")} hint={t("From 1 to 60, up to 6 warnings.", "De 1 a 60, hasta 6 avisos.")} values={draft.warnMinutes} format={(v) => `${v} min`} max={6} type="number" parse={(raw) => (inRange(raw, 1, 60) ? Number(raw) : null)} addLabel={t("Add warning", "Agregar aviso")} placeholder={t("minutes", "minutos")} bad={t("Use a whole number of minutes from 1 to 60.", "Usá un número entero de minutos, de 1 a 60.")} onChange={(warnMinutes) => patch({ warnMinutes })} />
              <label className="check-row">
                <input type="checkbox" checked={draft.backupBeforeRestart} onChange={(e) => patch({ backupBeforeRestart: e.target.checked })} />
                <span>{t("Copy the world before each restart", "Copiar el mundo antes de cada reinicio")}</span>
              </label>
            </>
          )}
          <h3>{t("World copies", "Copias del mundo")}</h3>
          <ValueList label={t("Daily copy times", "Horas de copia diaria")} hint={t("Up to 8. They add to the automatic copies chosen on the server card.", "Hasta 8. Se suman a las copias automáticas elegidas en la tarjeta del servidor.")} values={draft.backupTimes} format={(v) => v} max={8} type="time" parse={time} addLabel={t("Add time", "Agregar hora")} placeholder="HH:MM" bad={t("Use a time from 00:00 to 23:59.", "Usá una hora de 00:00 a 23:59.")} onChange={(backupTimes) => patch({ backupTimes })} />
          <div className="form-row">
            <Field label={t("Automatic copies kept per world", "Copias automáticas por mundo")} hint={t("From 1 to 50.", "De 1 a 50.")}>
              <input className="input" type="number" min={1} max={50} value={keep} aria-invalid={!keepOk} aria-label={t("Automatic copies kept per world", "Copias automáticas por mundo")} onChange={(e) => setKeep(e.target.value)} />
              {!keepOk && <p className="field-hint field-hint-err" role="alert">{t("Use a whole number from 1 to 50.", "Usá un número entero de 1 a 50.")}</p>}
            </Field>
            <Field label={t("Delete them after (days)", "Borrarlas después de (días)")} hint={t("0 keeps them regardless of age. Up to 365.", "Con 0 no vencen. Hasta 365.")}>
              <input className="input" type="number" min={0} max={365} value={age} aria-invalid={!ageOk} aria-label={t("Delete them after (days)", "Borrarlas después de (días)")} onChange={(e) => setAge(e.target.value)} />
              {!ageOk && <p className="field-hint field-hint-err" role="alert">{t("Use a whole number of days from 0 to 365.", "Usá un número entero de días, de 0 a 365.")}</p>}
            </Field>
          </div>
          {error && <p className="form-err" role="alert">{error}</p>}
          <button type="submit" hidden />
        </form>
      )}
    </Dialog>
  );
}

/** The card's line about what is planned, with the way to change it. */
export function ScheduleRow({ s }: { s: ServerInfo }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [view, setView] = useState<ServerScheduleView | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  // Only the newest request may write: an answer for a previous server or an unmounted card is dropped.
  const latest = useRef(0);
  const load = useCallback(() => {
    const mine = ++latest.current;
    return ipc.serverScheduleGet(s.id).then(
      (v) => { if (latest.current === mine) { setView(v); setFailed(false); } },
      () => { if (latest.current === mine) setFailed(true); },
    );
  }, [s.id]);
  useEffect(() => {
    void load();
    return () => { latest.current++; };
  }, [load, s.status]);
  usePolling(() => void load(), 60_000);

  const plan = view?.schedule;
  const summary = () => {
    if (failed) return t("Could not read the schedule.", "No se pudieron leer los horarios.");
    if (!view || !plan) return t("Loading…", "Cargando…");
    if (plan.restartMode === "off" && plan.backupTimes.length === 0) return t("No restarts or copy times planned", "Sin reinicios ni horas de copia programados");
    const next = [
      view.nextRestartMs ? t(`Restart ${when(view.nextRestartMs, language)}`, `Reinicio ${when(view.nextRestartMs, language)}`) : null,
      view.nextBackupMs ? t(`Copy ${when(view.nextBackupMs, language)}`, `Copia ${when(view.nextBackupMs, language)}`) : null,
    ].filter(Boolean);
    if (next.length) return next.join(". ");
    return t("Planned. Times show while the server runs.", "Programado. Las horas se ven con el servidor encendido.");
  };

  return (
    <div className="srv-note srv-line">
      <span>{summary()}</span>
      <Button variant="ghost" onClick={() => setEditing(true)}>{t("Schedule", "Horarios")}</Button>
      {editing && createPortal(<ScheduleDialog s={s} onClose={() => setEditing(false)} onSaved={setView} />, document.querySelector(".window") ?? document.body)}
    </div>
  );
}
