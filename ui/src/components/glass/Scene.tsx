import { memo, useId, useMemo } from "react";
import type { ReactNode } from "react";
import type { SceneId } from "../../lib/types";

/**
 * Procedural, blocky Minecraft-ish landscapes drawn as SVG.
 * No raster assets: the app stays tiny and works offline.
 * Swap any of these for a real screenshot by dropping a file in ui/public/art/
 * (see README in that folder) and rendering an <img> instead.
 */

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const W = 400;
const H = 240;

/** Stepped (voxel) ridge line filled down to the bottom. */
function ridge(
  seed: number,
  base: number,
  amp: number,
  step: number,
  peak?: { x: number; w: number; h: number },
): string {
  const r = rng(seed);
  const phase = r() * 6;
  let d = `M0 ${H}`;
  for (let x = 0; x < W; x += step) {
    let y = base - (Math.sin(x / 47 + phase) * 0.5 + Math.sin(x / 19 + phase * 2) * 0.3 + r() * 0.25) * amp;
    if (peak) {
      const g = Math.exp(-(((x - peak.x) / peak.w) ** 2));
      y -= g * peak.h;
    }
    y = Math.round(y / 5) * 5;
    d += ` V${y} H${x + step}`;
  }
  return `${d} V${H} Z`;
}

interface PineProps {
  x: number;
  y: number;
  s: number;
  dark: string;
  mid: string;
  light: string;
}

function Pine({ x, y, s, dark, mid, light }: PineProps) {
  const tiers = 5;
  const th = 5 * s;
  return (
    <g>
      <rect x={x - s} y={y + tiers * th - 1} width={2 * s} height={5 * s} fill="#2b1d13" />
      {Array.from({ length: tiers }, (_, i) => {
        const w = (3 + i * 2.6) * s;
        const yy = y + i * th;
        return (
          <g key={i}>
            <rect x={x - w / 2} y={yy} width={w} height={th + 0.5} fill={dark} />
            <rect x={x - w / 2 + s} y={yy} width={w - 2 * s} height={th * 0.6} fill={mid} />
            <rect x={x + w / 2 - 1.6 * s} y={yy} width={1.6 * s} height={th * 0.6} fill={light} opacity=".7" />
          </g>
        );
      })}
    </g>
  );
}

function Pines({
  seed, count, y0, y1, s0, s1, x0 = 0, x1 = W, dark, mid, light,
}: {
  seed: number; count: number; y0: number; y1: number; s0: number; s1: number;
  x0?: number; x1?: number; dark: string; mid: string; light: string;
}) {
  const items = useMemo(() => {
    const r = rng(seed);
    return Array.from({ length: count }, () => {
      const t = r();
      return { x: x0 + r() * (x1 - x0), y: y0 + t * (y1 - y0), s: s0 + t * (s1 - s0) };
    }).sort((a, b) => a.y - b.y);
  }, [seed, count, y0, y1, s0, s1, x0, x1]);
  return (
    <g>
      {items.map((p, i) => (
        <Pine key={i} {...p} dark={dark} mid={mid} light={light} />
      ))}
    </g>
  );
}

function Blocks({
  seed, n, x0, x1, y0, y1, size, colors, op = 1,
}: {
  seed: number; n: number; x0: number; x1: number; y0: number; y1: number; size: number; colors: string[]; op?: number;
}) {
  const items = useMemo(() => {
    const r = rng(seed);
    return Array.from({ length: n }, () => ({
      x: Math.round((x0 + r() * (x1 - x0)) / size) * size,
      y: Math.round((y0 + r() * (y1 - y0)) / size) * size,
      c: colors[Math.floor(r() * colors.length)] ?? "#000",
    }));
  }, [seed, n, x0, x1, y0, y1, size, colors]);
  return (
    <g opacity={op}>
      {items.map((b, i) => (
        <rect key={i} x={b.x} y={b.y} width={size} height={size} fill={b.c} />
      ))}
    </g>
  );
}

/** Sparse, sub-pixel stars: soft points of different brightness, never square blobs. */
function Stars({ seed, n, y1, x0 = 0, x1 = W }: { seed: number; n: number; y1: number; x0?: number; x1?: number }) {
  const items = useMemo(() => {
    const r = rng(seed);
    return Array.from({ length: n }, () => {
      const y = r() * y1;
      return {
        x: x0 + r() * (x1 - x0),
        y,
        r: 0.35 + r() * 0.5,
        o: (0.25 + r() * 0.65) * (1 - (y / y1) * 0.7),
      };
    });
  }, [seed, n, y1, x0, x1]);
  return (
    <g shapeRendering="geometricPrecision" fill="#fff6e6">
      {items.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={p.r} opacity={p.o} />
      ))}
    </g>
  );
}


function Atm(): ReactNode {
  const id = useId();
  return (
    <>
      <defs>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1f2845" />
          <stop offset=".45" stopColor="#6b5a72" />
          <stop offset=".78" stopColor="#d9915a" />
          <stop offset="1" stopColor="#f4c27d" />
        </linearGradient>
        <radialGradient id={`${id}g`} cx=".62" cy=".66" r=".5">
          <stop offset="0" stopColor="#ffd9a0" stopOpacity=".95" />
          <stop offset=".5" stopColor="#f2a35e" stopOpacity=".4" />
          <stop offset="1" stopColor="#f2a35e" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}h`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f2b377" stopOpacity="0" />
          <stop offset="1" stopColor="#f2b377" stopOpacity=".45" />
        </linearGradient>
        <clipPath id={`${id}c`}>
          <rect x="0" y="0" width={W} height="92" />
        </clipPath>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}s)`} />
      <rect width={W} height={H} fill={`url(#${id}g)`} />
      <Stars seed={4} n={22} y1={64} />
      <path d={ridge(11, 150, 26, 10)} fill="#5d4d62" opacity=".7" />
      <path d={ridge(7, 138, 18, 10, { x: 285, w: 52, h: 82 })} fill="#7a5a52" />
      <path d={ridge(7, 138, 18, 10, { x: 285, w: 52, h: 82 })} fill="#d8c3bd" clipPath={`url(#${id}c)`} opacity=".8" />
      <path d={ridge(7, 138, 18, 10, { x: 285, w: 52, h: 82 })} fill="#9a7568" opacity=".35" />
      <rect y="100" width={W} height="100" fill={`url(#${id}h)`} />
      <path d={ridge(21, 168, 14, 8)} fill="#4a4a3a" />
      <Pines seed={3} count={26} y0={126} y1={152} s0={0.55} s1={0.9} x0={60} x1={W} dark="#2a3a22" mid="#34472a" light="#c58b5a" />
      <path d={ridge(31, 188, 12, 8)} fill="#2d3a24" />
      <path d="M0 184 Q140 168 250 180 T400 176 V190 Q250 186 120 192 T0 190Z" fill="#e8b47a" opacity=".55" />
      <Pines seed={9} count={14} y0={110} y1={160} s0={1.1} s1={2} x0={250} x1={W} dark="#1f3319" mid="#2c4a22" light="#c98a58" />
      <Blocks seed={5} n={70} x0={0} x1={W} y0={185} y1={H} size={6} colors={["#2a3a1f", "#33471f", "#243219", "#3b4d22"]} />
      <rect y="206" width={W} height="34" fill="#141a10" opacity=".55" />
    </>
  );
}

function Forest(): ReactNode {
  const id = useId();
  const motes = useMemo(() => {
    const r = rng(52);
    return Array.from({ length: 16 }, () => ({ x: 20 + r() * 360, y: 110 + r() * 90, r: 0.8 + r() * 1.4, o: 0.35 + r() * 0.5 }));
  }, []);
  return (
    <>
      <defs>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1e4a5c" />
          <stop offset=".5" stopColor="#5f9c93" />
          <stop offset=".85" stopColor="#e9d6a0" />
          <stop offset="1" stopColor="#f6dfae" />
        </linearGradient>
        <radialGradient id={`${id}u`} cx=".74" cy=".34" r=".5">
          <stop offset="0" stopColor="#fff3c8" stopOpacity="1" />
          <stop offset=".18" stopColor="#ffe9a8" stopOpacity=".7" />
          <stop offset="1" stopColor="#ffe9a8" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}f`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#d8efe4" stopOpacity="0" />
          <stop offset="1" stopColor="#d8efe4" stopOpacity=".6" />
        </linearGradient>
        <linearGradient id={`${id}r`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff2c4" stopOpacity=".38" />
          <stop offset="1" stopColor="#fff2c4" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}v`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0c1f18" stopOpacity="0" />
          <stop offset="1" stopColor="#0c1f18" stopOpacity=".85" />
        </linearGradient>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}s)`} />
      <rect width={W} height={H} fill={`url(#${id}u)`} />
      <Stars seed={19} n={14} y1={46} x1={220} />
      <circle cx="296" cy="82" r="13" fill="#fff6d6" opacity=".95" shapeRendering="geometricPrecision" />
      {/* depth layers: far to near, each softened by a band of mist */}
      <path d={ridge(2, 150, 26, 10, { x: 120, w: 60, h: 34 })} fill="#7fb0a2" />
      <rect y="96" width={W} height="70" fill={`url(#${id}f)`} />
      <path d={ridge(9, 168, 20, 10)} fill="#5c9684" />
      <Pines seed={21} count={30} y0={122} y1={146} s0={0.4} s1={0.6} dark="#4d8571" mid="#5b9680" light="#bfe0c4" />
      <rect y="120" width={W} height="64" fill={`url(#${id}f)`} />
      {/* ruined tower on the mid ridge */}
      <g fill="#355f50">
        <rect x="104" y="118" width="14" height="52" />
        <rect x="102" y="114" width="18" height="5" />
        <rect x="104" y="110" width="4" height="5" />
        <rect x="112" y="110" width="4" height="5" />
      </g>
      <rect x="109" y="130" width="3" height="5" fill="#ffd98a" opacity=".9" />
      <path d={ridge(14, 186, 14, 8)} fill="#3b7260" />
      <Pines seed={5} count={24} y0={134} y1={170} s0={0.7} s1={1.15} dark="#2f6350" mid="#3b7660" light="#8cc7a0" />
      <rect y="150" width={W} height="56" fill={`url(#${id}f)`} />
      {/* god rays */}
      <g>
        <polygon points="296,82 210,240 262,240" fill={`url(#${id}r)`} />
        <polygon points="296,82 276,240 326,240" fill={`url(#${id}r)`} />
        <polygon points="296,82 340,240 396,240" fill={`url(#${id}r)`} />
      </g>
      <path d={ridge(33, 210, 10, 8)} fill="#23493b" />
      <Pines seed={7} count={13} y0={150} y1={200} s0={1.3} s1={2.3} x0={-10} x1={W} dark="#173529" mid="#1f4838" light="#5e9d78" />
      <rect y="170" width={W} height="70" fill={`url(#${id}v)`} />
      <path d={ridge(44, 232, 6, 8)} fill="#0f241b" />
      <g shapeRendering="geometricPrecision" fill="#fff3b0">
        {motes.map((m, i) => (
          <circle key={i} cx={m.x} cy={m.y} r={m.r} opacity={m.o} />
        ))}
      </g>
    </>
  );
}

function Castle(): ReactNode {
  const id = useId();
  const win = useMemo(() => {
    const r = rng(77);
    return Array.from({ length: 34 }, () => ({ x: 128 + r() * 150, y: 96 + r() * 62 }));
  }, []);
  return (
    <>
      <defs>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0d1530" />
          <stop offset=".7" stopColor="#25365c" />
          <stop offset="1" stopColor="#3d4f74" />
        </linearGradient>
        <linearGradient id={`${id}m`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#3d4f74" stopOpacity="0" />
          <stop offset="1" stopColor="#4d6088" stopOpacity=".7" />
        </linearGradient>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}s)`} />
      <Stars seed={6} n={38} y1={92} />
      <path d={ridge(15, 140, 22, 10)} fill="#1b2744" />
      <g fill="#10172b">
        <rect x="150" y="104" width="130" height="64" />
        <rect x="130" y="78" width="26" height="90" />
        <rect x="266" y="82" width="26" height="86" />
        <rect x="192" y="64" width="34" height="104" />
        <rect x="170" y="90" width="12" height="78" />
        <rect x="240" y="92" width="14" height="76" />
        <polygon points="126,78 143,38 160,78" />
        <polygon points="262,82 279,44 296,82" />
        <polygon points="188,64 209,12 230,64" />
        <polygon points="167,90 176,60 185,90" />
        <polygon points="237,92 247,64 257,92" />
        <rect x="150" y="98" width="130" height="8" />
        {[152, 164, 176, 224, 236, 248, 260, 272].map((x) => (
          <rect key={x} x={x} y="92" width="6" height="8" />
        ))}
      </g>
      <g fill="#f4c15c">
        {win.map((w, i) => (
          <rect key={i} x={Math.round(w.x / 6) * 6} y={Math.round(w.y / 6) * 6} width="3" height="5" opacity={0.55 + (i % 3) * 0.2} />
        ))}
      </g>
      <rect y="120" width={W} height="60" fill={`url(#${id}m)`} />
      <path d={ridge(19, 188, 10, 8)} fill="#0c1424" />
      <Pines seed={13} count={22} y0={148} y1={190} s0={0.9} s1={1.8} dark="#0a111f" mid="#101a2e" light="#2a3d63" />
      <rect y="214" width={W} height="26" fill="#070b14" />
    </>
  );
}

function Gear(): ReactNode {
  const id = useId();
  const teeth = Array.from({ length: 14 }, (_, i) => i * (360 / 14));
  return (
    <>
      <defs>
        <linearGradient id={`${id}b`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#2a1a10" />
          <stop offset="1" stopColor="#4d3220" />
        </linearGradient>
        <radialGradient id={`${id}l`} cx=".35" cy=".4" r=".7">
          <stop offset="0" stopColor="#ffb862" stopOpacity=".55" />
          <stop offset="1" stopColor="#ffb862" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}b)`} />
      <Blocks seed={3} n={120} x0={0} x1={W} y0={0} y1={H} size={20} colors={["#3a2616", "#42291a", "#33210f"]} op={0.55} />
      <rect width={W} height={H} fill={`url(#${id}l)`} />
      <g transform="translate(120 112)">
        <g>
          {teeth.map((a) => (
            <rect key={a} x="-8" y="-72" width="16" height="22" fill="#c28a35" transform={`rotate(${a})`} />
          ))}
          <circle r="62" fill="#b97f2e" />
          <circle r="62" fill="none" stroke="#e6b25a" strokeWidth="3" opacity=".6" />
          <circle r="40" fill="#3b2614" />
          {[0, 60, 120, 180, 240, 300].map((a) => (
            <rect key={a} x="-5" y="-40" width="10" height="26" fill="#a06d26" transform={`rotate(${a})`} />
          ))}
          <circle r="16" fill="#d9a04a" />
          <rect x="-6" y="-6" width="12" height="12" fill="#2b1a0c" />
        </g>
      </g>
      <g transform="translate(212 52)">
        {Array.from({ length: 10 }, (_, i) => i * 36).map((a) => (
          <rect key={a} x="-4" y="-24" width="8" height="10" fill="#9a6b2c" transform={`rotate(${a})`} />
        ))}
        <circle r="18" fill="#a9772f" />
        <circle r="6" fill="#2b1a0c" />
      </g>
      <rect x="176" y="106" width="150" height="8" fill="#7a7a78" />
      <rect x="176" y="109" width="150" height="2" fill="#a3a3a0" />
      {[[236, 128, 70, 62], [310, 150, 60, 52], [188, 168, 40, 40]].map(([x, y, w, h], i) => (
        <g key={i}>
          <rect x={x} y={y} width={w} height={h} fill="#6b4524" />
          <rect x={x} y={y} width={w} height="6" fill="#8b5d30" />
          <rect x={(x ?? 0) + (w ?? 0) / 2 - 3} y={y} width="6" height={h} fill="#2b2b2b" opacity=".75" />
          <rect x={x} y={(y ?? 0) + (h ?? 0) / 2} width={w} height="5" fill="#2b2b2b" opacity=".6" />
        </g>
      ))}
      <rect y="206" width={W} height="34" fill="#1a1008" />
      <Blocks seed={9} n={50} x0={0} x1={W} y0={206} y1={H} size={10} colors={["#2a1a0c", "#35210f", "#1f1309"]} />
    </>
  );
}

function Plain(): ReactNode {
  const id = useId();
  return (
    <>
      <defs>
        <linearGradient id={`${id}p`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1d2a2a" />
          <stop offset="1" stopColor="#3b4a3b" />
        </linearGradient>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}p)`} />
      <path d={ridge(40, 170, 22, 10)} fill="#18221a" />
    </>
  );
}

interface SceneProps {
  scene: SceneId;
  className?: string;
}

export const Scene = memo(function Scene({ scene, className }: SceneProps) {
  const body: ReactNode =
    scene === "atm" ? <Atm /> :
    scene === "forest" ? <Forest /> :
    scene === "castle" ? <Castle /> :
    scene === "gear" ? <Gear /> : <Plain />;
  return (
    <svg
      className={className}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid slice"
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {body}
    </svg>
  );
});
