/**
 * Browser preview only. `sessionStorage.mockServer` is a comma list:
 * notice, warning, reset, outdated, suspended, banned, nonews, offline, off:voice, off:communities, off:sharing, off:uploads.
 */
import type { NewsItem, ServerStatus } from "./server";

export function mockFlags(): string[] {
  try {
    return (window.sessionStorage.getItem("mockServer") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

const spanish = () => window.localStorage.getItem("mcl.language.v1") === "es";
const DAY = 86_400;

export function mockStatus(): ServerStatus {
  const f = mockFlags();
  const es = spanish();
  return {
    features: { voice: !f.includes("off:voice"), sharing: !f.includes("off:sharing"), uploads: !f.includes("off:uploads"), communities: !f.includes("off:communities") },
    minVersion: f.includes("outdated") ? "9.0.0" : null,
    notice: f.includes("notice") || f.includes("warning")
      ? {
          id: 7,
          level: f.includes("warning") ? "warning" : "info",
          text: es ? "El sábado a las 18 h hay mantenimiento de unos 20 minutos. Los servidores en tu PC siguen andando." : "Maintenance on Saturday at 6 pm, about 20 minutes. Servers on your PC keep running.",
          expiresAt: null,
        }
      : null,
    newsRev: f.includes("nonews") ? 0 : 3,
  };
}

export function mockNews(): { rev: number; news: NewsItem[] } {
  if (mockFlags().includes("nonews")) return { rev: 0, news: [] };
  const es = spanish();
  const now = Math.floor(Date.now() / 1000);
  const item = (id: number, days: number, title: string, body: string, link: string | null = null): NewsItem => ({ id, title, body, link, createdAt: now - days * DAY, updatedAt: now - days * DAY });
  return {
    rev: 3,
    news: es
      ? [
          item(3, 1, "Canales de voz más rápidos", "Ahora se entra con un clic.\nEl reloj de cada canal muestra cuánto lleva activo, no cuánto llevás vos.", "https://github.com/PedroRouge/litoral-launcher/releases"),
          item(2, 6, "Servidores compartidos", "Armá un servidor una vez y turnense para encenderlo. Cada amigo sigue con el mundo donde quedó."),
          item(1, 20, "Bienvenidos a Litoral Launcher", "Instancias, mods y amigos en un solo lugar."),
        ]
      : [
          item(3, 1, "Faster voice channels", "You now join with one click.\nEach channel clock shows how long it has been live, not how long you have.", "https://github.com/PedroRouge/litoral-launcher/releases"),
          item(2, 6, "Shared servers", "Build a server once and take turns running it. Every friend picks up the world where it was left."),
          item(1, 20, "Welcome to Litoral Launcher", "Instances, mods and friends in one place."),
        ],
  };
}

/** What the signed-in calls answer while the account or the launcher is refused. */
export function mockRefusal(): void {
  const f = mockFlags();
  const es = spanish() ? "Insultos repetidos en una comunidad" : "Repeated insults in a community";
  if (f.includes("banned")) throw new Error(`account_banned: This account is banned. Reason: ${es}`);
  if (f.includes("suspended")) {
    const until = new Date(Date.now() + 5 * DAY * 1000).toISOString().slice(0, 16).replace("T", " ");
    throw new Error(`account_suspended: This account is suspended until ${until} UTC. Reason: ${es}`);
  }
}
