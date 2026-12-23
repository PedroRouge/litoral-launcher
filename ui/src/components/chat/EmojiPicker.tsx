import { useEffect, useLayoutEffect, useRef } from "react";
import { tx, useLanguage } from "../../lib/language";

const EMOJIS = ["😀", "😂", "🤣", "😊", "😍", "😎", "🤔", "😅", "😭", "😡", "😱", "🥳", "😴", "🙄", "😬", "🤯", "👍", "👎", "👏", "🙌", "🙏", "💪", "👀", "🤝", "❤️", "💔", "🔥", "✨", "🎉", "💯", "⚡", "⭐", "🎮", "⛏", "🗡", "🛡", "🏹", "🧱", "💎", "🪓", "🐷", "🐺", "🐉", "💀", "🌋", "🏠", "🍞", "🍕"];

export function EmojiPicker({ onPick, onClose }: { onPick: (emoji: string) => void; onClose: () => void }) {
  const { language } = useLanguage();
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Under a message near the end of the log there is no room below: open upwards.
  useLayoutEffect(() => {
    const el = ref.current;
    const log = el?.closest(".conv-log");
    const bar = el?.parentElement;
    if (!el || !log || !bar) return;
    const view = log.getBoundingClientRect();
    const at = bar.getBoundingClientRect();
    const below = view.bottom - at.bottom;
    if (below < el.offsetHeight + 8 && at.top - view.top > below) el.dataset.up = "";
  }, []);

  useEffect(() => {
    // The button that opened the picker gets the focus back on Escape.
    const trigger = ref.current?.parentElement?.querySelector<HTMLElement>("[aria-expanded]");
    ref.current?.querySelector("button")?.focus();
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close.current();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      trigger?.focus();
      close.current();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, []);

  return (
    <div ref={ref} className="cemoji" data-pop role="group" aria-label={tx(language, "Emojis", "Emojis")}>
      {EMOJIS.map((e) => (
        <button key={e} type="button" onClick={() => onPick(e)}>{e}</button>
      ))}
    </div>
  );
}
