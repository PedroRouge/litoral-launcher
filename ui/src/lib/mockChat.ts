/** Chat for the browser build (`npm run dev`), so the screen can be reviewed without the Rust side. */
import { checkFile } from "./chat";
import type { ChatMessage, ChatPage, ChatReaction, ChatUpload, SharedInstance, Unread } from "./types";

const messages: Array<ChatMessage & { with: string }> = [];
const reactions: Array<ChatReaction & { with: string }> = [];
const files = new Map<number, Blob>();
const typingUntil = new Map<string, number>();
const unread = new Map<string, number>([["Alex_Lit", 2]]);
let nextId = 0;
let nextFile = 0;

const now = () => Date.now() / 1000;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** `sessionStorage.mockNoFiles` shows the server without storage configured. */
const filesOn = () => !window.sessionStorage.getItem("mockNoFiles");

/** Makes the preview slow and breakable: `!fail` or `!fail:<code>` fails once, `!always:<code>` every time.
 * `sessionStorage.mockDelay` sets the send time in ms and `mockReactFail` an error code for reactions. */
const tried = new Set<string>();
export async function mockSend(text: string, clientId: string): Promise<void> {
  await wait(Number(window.sessionStorage.getItem("mockDelay") ?? 900));
  const asked = /^!(fail|always)(?::([a-z_]+))?/.exec(text);
  if (!asked || (asked[1] === "fail" && tried.has(clientId))) return;
  tried.add(clientId);
  const code = asked[2] ?? "auth_server";
  throw new Error(`${code}: ${code}`);
}
export async function mockReaction(): Promise<void> {
  await wait(600);
  const code = window.sessionStorage.getItem("mockReactFail");
  if (code) throw new Error(`${code}: ${code}`);
}

function push(peer: string, m: Omit<ChatMessage, "id" | "createdAt">, ago = 0): number {
  const id = ++nextId;
  messages.push({ ...m, id, createdAt: now() - ago, with: peer });
  return id;
}

function store(blob: Blob, name: string, durationMs?: number) {
  const id = ++nextFile;
  files.set(id, blob);
  return { id, name, mime: blob.type, size: blob.size, durationMs };
}

/** A short tone as a WAV file. */
function tone(seconds: number): Blob {
  const rate = 8000;
  const n = rate * seconds;
  const view = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + n * 2, true); text(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) view.setInt16(44 + i * 2, Math.sin(i / 3) * 12000 * Math.abs(Math.sin(i / 1100) * Math.sin(i / 260)), true);
  return new Blob([view.buffer], { type: "audio/wav" });
}

function picture(): Promise<Blob> {
  const c = document.createElement("canvas");
  c.width = 640;
  c.height = 360;
  const g = c.getContext("2d");
  if (g) {
    g.fillStyle = "#6ea8d8"; g.fillRect(0, 0, 640, 360);
    for (let x = 0; x < 640; x += 40) {
      const h = 120 + 60 * Math.round(Math.sin(x / 90));
      g.fillStyle = "#4f8a3d"; g.fillRect(x, 360 - h, 40, 24);
      g.fillStyle = "#7a5636"; g.fillRect(x, 384 - h, 40, h);
    }
  }
  return new Promise((r) => c.toBlob((b) => r(b ?? new Blob([], { type: "image/png" })), "image/png"));
}

const seeded = new Set<string>();
async function seed(peer: string) {
  if (seeded.has(peer)) return;
  seeded.add(peer);
  if (peer !== "Alex_Lit") return;
  const shot = await picture();
  push(peer, { mine: false, kind: "text", text: "Hola! Conectate que jugamos" }, 90_000);
  const ask = push(peer, { mine: true, kind: "text", text: "Dale, en 10 estoy. ¿Qué pack?" }, 4000);
  push(peer, { mine: false, kind: "text", text: "ATM10. Ya armé la base al lado del río, mirá:", replyTo: ask }, 3900);
  const img = push(peer, { mine: false, kind: "file", text: "[Archivo: base.png]", attachment: store(shot, "base.png") }, 3890);
  push(peer, { mine: false, kind: "file", attachment: store(tone(4), "nota-de-voz.wav", 4000) }, 200);
  push(peer, { mine: true, kind: "file", caption: "Los waypoints", text: "Los waypoints", attachment: store(new Blob(["base 120 64 -300\n"], { type: "text/plain" }), "waypoints.txt") }, 100);
  reactions.push({ with: peer, messageId: img, emoji: "🔥", mine: true });
  const invite = { id: "shared-alex", name: "Create de Alex", mcVersion: "1.21.1", loader: "neoforge" as const, size: 149 * 1_048_576 };
  push(peer, { mine: false, kind: "text", text: 'Te compartí el servidor "Create de Alex".', server: invite }, 50);
}

export const mockChat = {
  chatSend: async (username: string, text: string, replyTo: number | null, clientId: string, _retry: boolean): Promise<number> => {
    await mockSend(text, clientId);
    return push(username, { mine: true, kind: "text", text, replyTo, clientId });
  },
  chatConversation: async (username: string, after: number): Promise<ChatPage> => {
    await seed(username);
    await wait(120);
    unread.delete(username);
    return {
      messages: messages.filter((m) => m.with === username && m.id > after).map(({ with: _w, ...m }) => m),
      reactions: reactions.filter((r) => r.with === username).map(({ with: _w, ...r }) => r),
      typing: (typingUntil.get(username) ?? 0) > now(),
      files: filesOn(),
    };
  },
  chatUnread: async (): Promise<Unread[]> =>
    window.sessionStorage.getItem("mockLitoral") ? [...unread].map(([username, count]) => ({ username, count, lastId: 1 })) : [],
  chatReact: async (username: string, id: number, emoji: string, on: boolean): Promise<void> => {
    await mockReaction();
    const at = reactions.findIndex((r) => r.messageId === id && r.emoji === emoji && r.mine);
    if (on && at < 0) reactions.push({ with: username, messageId: id, emoji, mine: true });
    if (!on && at >= 0) reactions.splice(at, 1);
  },
  /** The friend "answers" the first time you type, to show the indicator. */
  chatTyping: async (username: string): Promise<void> => {
    if (!typingUntil.has(username)) typingUntil.set(username, now() + 9);
  },
  chatUpload: async (file: ChatUpload, bytes: Uint8Array, onProgress: (sent: number, total: number) => void): Promise<number> => {
    const attachment = await mockAttach(file, bytes, onProgress);
    return push(file.to, { mine: true, kind: "file", caption: file.caption, text: file.caption, replyTo: file.replyTo, clientId: file.clientId, attachment });
  },
  chatFile: async (id: number): Promise<ArrayBuffer> => {
    await wait(200);
    const blob = files.get(id);
    if (!blob) throw new Error("file_gone: That file is no longer available.");
    return blob.arrayBuffer();
  },
  chatFileSave: async (_id: number, _name: string): Promise<boolean> => true,
  pushInstance: (username: string, recipe: SharedInstance): void => {
    push(username, { mine: true, kind: "instance", instance: recipe });
  },
};

/** Takes an upload in: progress, the same refusals as the server, and the stored file. */
export async function mockAttach(file: ChatUpload, bytes: Uint8Array, onProgress: (sent: number, total: number) => void) {
    if (!filesOn()) throw new Error("files_unavailable: Sending files is not available yet.");
    const check = checkFile(file.name, bytes.length);
    if ("problem" in check) throw new Error(`${check.problem}: that file cannot be sent`);
    for (let i = 1; i <= 8; i++) {
      await wait(110);
      onProgress(Math.round((bytes.length * i) / 8), bytes.length);
    }
    if (file.name.startsWith("fail") && !file.retry) throw new Error("storage_failed: The file service did not answer.");
    return store(new Blob([bytes.slice()], { type: file.mime }), file.name, file.durationMs ?? undefined);
}
