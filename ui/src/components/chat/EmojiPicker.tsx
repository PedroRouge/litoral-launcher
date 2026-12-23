import { useEffect, useRef } from "react";
import { tx, useLanguage } from "../../lib/language";

const EMOJIS = ["😀", "😂", "🤣", "😊", "😍", "😎", "🤔", "😅", "😭", "😡", "😱", "🥳", "😴", "🙄", "😬", "🤯", "👍", "👎", "👏", "🙌", "🙏", "💪", "👀", "🤝", "❤️", "💔", "🔥", "✨", "🎉", "💯", "⚡", "⭐", "🎮", "⛏", "🗡", "🛡", "🏹", "🧱", "💎", "🪓", "🐷", "🐺", "🐉", "💀", "🌋", "🏠", "🍞", "🍕"];

export function EmojiPicker({ onPick, onClose }: { onPick: (emoji: string) => void; onClose: () => void }) {
  const { language } = useLanguage();
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    ref.current?.querySelector("button")?.focus();
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close.current();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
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
