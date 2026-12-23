import { useCallback, useEffect, useRef, useState } from "react";
import { formatClock, formatDecimal, formatGb } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { PlayerAction, ServerInfo, ServerStats } from "../../lib/types";
import { Button } from "../glass/Glass";

const REFRESH_MS = 5000;

function uptime(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** Live data and player actions of a running server, inside its card. */
export function ServerPanel({ s }: { s: ServerInfo }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [stats, setStats] = useState<ServerStats | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ name: string; action: PlayerAction } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copying, setCopying] = useState(false);

  const panel = useRef<HTMLElement>(null);
  /** The button that asked for the open confirmation (`data-act` value). */
  const origin = useRef<string | null>(null);

  // Closing a confirmation removes the focused button: hand focus back to where it came from.
  useEffect(() => {
    if (confirm || !origin.current) return;
    const button = panel.current?.querySelector<HTMLElement>(`[data-act="${origin.current}"]`);
    (button ?? panel.current)?.focus();
    origin.current = null;
  }, [confirm]);

  const ask = (name: string, action: PlayerAction) => {
    origin.current = `${name}:${action === "kick" ? "kick" : "rank"}`;
    setConfirm({ name, action });
  };

  const load = useCallback(async () => {
    try {
      setStats(await ipc.serverStats(s.id));
      setLoadError(null);
    } catch (e) {
      setLoadError(toAppError(e).message);
    }
  }, [s.id]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = async (action: PlayerAction, name: string) => {
    setBusy(true);
    setActionError(null);
    try {
      await ipc.serverPlayerAction(s.id, action, name);
      // A kicked player's row is about to leave: keep focus on the panel.
      if (action === "kick") origin.current = "panel";
      setConfirm(null);
      // The server takes a moment to write the change down.
      window.setTimeout(() => void load(), 600);
    } catch (e) {
      setActionError(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    setCopying(true);
    setActionError(null);
    try {
      await ipc.serverBackupNow(s.id);
    } catch (e) {
      setActionError(toAppError(e).message);
    } finally {
      setCopying(false);
      void load();
    }
  };

  if (!stats) {
    return (
      <div className="srv-panel">
        {loadError ? (
          <p className="form-err" role="alert">
            {loadError} <button type="button" className="link" onClick={() => void load()}>{t("Retry", "Reintentar")}</button>
          </p>
        ) : (
          <p className="srv-empty" role="status">{t("Reading the server", "Leyendo el servidor")}</p>
        )}
      </div>
    );
  }

  const slow = stats.tps !== null ? stats.tps < 18 : stats.lagWarnings > 0;
  const lag = stats.lagWarnings === 0
    ? t("No lag warnings in 10 min", "Sin atrasos en 10 min")
    : t(`Lag warnings in 10 min: ${stats.lagWarnings}`, `Atrasos en 10 min: ${stats.lagWarnings}`);
  const behind = stats.lastLagMs === null ? null : t(`Last one ${formatDecimal(stats.lastLagMs / 1000, language)} s behind`, `El último, ${formatDecimal(stats.lastLagMs / 1000, language)} s de atraso`);
  const used = stats.memoryMb;
  const working = copying || stats.copying;
  const question: Record<PlayerAction, (n: string) => string> = {
    kick: (n) => t(`Kick ${n}?`, `¿Expulsar a ${n}?`),
    op: (n) => t(`Give ${n} admin commands?`, `¿Dar comandos de administrador a ${n}?`),
    deop: (n) => t(`Remove ${n} as operator?`, `¿Quitar a ${n} como operador?`),
  };
  const verb: Record<PlayerAction, string> = {
    kick: t("Kick", "Expulsar"),
    op: t("Make operator", "Hacer operador"),
    deop: t("Remove operator", "Quitar operador"),
  };

  return (
    <section ref={panel} tabIndex={-1} className="srv-panel" aria-label={t(`Live status of ${s.name}`, `Estado en vivo de ${s.name}`)}>
      <dl className="srv-vitals">
        <div>
          <dt>{t("Memory", "Memoria")}</dt>
          <dd>
            {used === null ? t("Not available", "No disponible") : t(`${formatGb(used, language)} of ${formatGb(s.ramMb, language)}`, `${formatGb(used, language)} de ${formatGb(s.ramMb, language)}`)}
            {used !== null && (
              <span className="srv-mem" aria-hidden="true"><i style={{ transform: `scaleX(${Math.min(1, used / s.ramMb)})` }} /></span>
            )}
          </dd>
        </div>
        <div>
          <dt>{t("Performance", "Rendimiento")}</dt>
          <dd data-slow={slow || undefined}>
            {stats.tps === null ? lag : `${formatDecimal(stats.tps, language)} TPS`}
            <small>
              {stats.tps === null
                ? behind
                : stats.lagWarnings > 0 ? lag : t(`${formatDecimal(stats.tickMs ?? 0, language)} ms per tick`, `${formatDecimal(stats.tickMs ?? 0, language)} ms por tick`)}
            </small>
          </dd>
        </div>
        <div>
          <dt>{t("Up for", "Encendido")}</dt>
          <dd>{uptime(stats.uptimeMs)}</dd>
        </div>
      </dl>

      {stats.players.length === 0 ? (
        <p className="srv-empty">{t("Nobody is connected.", "No hay nadie conectado.")}</p>
      ) : (
        <ul className="srv-players" aria-label={t(`Connected players: ${stats.players.length}`, `Jugadores conectados: ${stats.players.length}`)}>
          {stats.players.map((p) => {
            const asking = confirm?.name === p.name ? confirm.action : null;
            const rank: PlayerAction = p.op ? "deop" : "op";
            return (
              <li key={p.name} className="srv-player">
                <b>{p.name}{p.op && <span className="tag-pill">{t("Operator", "Operador")}</span>}</b>
                {asking ? (
                  <span className="srv-player-actions">
                    <span>{question[asking](p.name)}</span>
                    <Button variant={asking === "kick" ? "danger" : "primary"} disabled={busy} onClick={() => void act(asking, p.name)}>{verb[asking]}</Button>
                    <Button autoFocus onClick={() => setConfirm(null)}>{t("Cancel", "Cancelar")}</Button>
                  </span>
                ) : (
                  <span className="srv-player-actions">
                    <Button data-act={`${p.name}:rank`} aria-label={`${verb[rank]}: ${p.name}`} onClick={() => ask(p.name, rank)}>{verb[rank]}</Button>
                    <Button data-act={`${p.name}:kick`} aria-label={`${verb.kick}: ${p.name}`} onClick={() => ask(p.name, "kick")}>{verb.kick}</Button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="srv-copy">
        <span className="field-hint" role="status">
          {working
            ? t("Copying the world", "Copiando el mundo")
            : stats.lastCopyMs === null
              ? t("No copy since the launcher opened", "Sin copias desde que abriste el launcher")
              : t(`Last copy at ${formatClock(stats.lastCopyMs).slice(0, 5)}`, `Última copia a las ${formatClock(stats.lastCopyMs).slice(0, 5)}`)}
        </span>
        <Button disabled={working} onClick={() => void copy()}>{t("Back up now", "Copiar ahora")}</Button>
      </div>
      {(actionError ?? stats.copyError ?? loadError) && <p className="form-err" role="alert">{actionError ?? stats.copyError ?? loadError}</p>}
    </section>
  );
}
