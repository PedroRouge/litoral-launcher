# Generates the launcher icon: an isometric block with pixel texture, in the Litoral Labs palette.
import random
random.seed(7)
a = 350.0
cx, cy = 512.0, 512.0
w = a * 3 ** 0.5 / 2
T, UR, LR, B, LL, UL, C = (cx, cy-a), (cx+w, cy-a/2), (cx+w, cy+a/2), (cx, cy+a), (cx-w, cy+a/2), (cx-w, cy-a/2), (cx, cy)

def face(origin, eu, ev, shades, n=4):
    out = []
    for i in range(n):
        for j in range(n):
            u0, u1, v0, v1 = i/n, (i+1)/n, j/n, (j+1)/n
            pts = [(origin[0]+eu[0]*u+ev[0]*v, origin[1]+eu[1]*u+ev[1]*v) for u, v in ((u0, v0), (u1, v0), (u1, v1), (u0, v1))]
            d = " ".join(f"{x:.1f},{y:.1f}" for x, y in pts)
            c = random.choice(shades)
            out.append(f'<polygon points="{d}" fill="{c}" stroke="{c}" stroke-width="1.2" stroke-linejoin="round"/>')
    return "\n    ".join(out)

top = face(UL, (T[0]-UL[0], T[1]-UL[1]), (C[0]-UL[0], C[1]-UL[1]), ["#d4ff00", "#d4ff00", "#c4ee00", "#e3ff55", "#b8e000"])
left = face(UL, (C[0]-UL[0], C[1]-UL[1]), (LL[0]-UL[0], LL[1]-UL[1]), ["#0047ff", "#0047ff", "#003fe0", "#1257ff", "#0039c7"])
right = face(C, (UR[0]-C[0], UR[1]-C[1]), (B[0]-C[0], B[1]-C[1]), ["#0033b8", "#0033b8", "#002fa6", "#0039c7", "#002a94"])
svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" fill="none">
  <rect width="1024" height="1024" rx="224" fill="#0b0b0d"/>
  <g>
    {left}
    {right}
    {top}
  </g>
</svg>
'''
open(__file__.rsplit("/",1)[0] + "/icon.svg", "w").write(svg)
# the same block without the background, for the in-app logo
open(__file__.rsplit("/",1)[0] + "/mark.svg", "w").write(svg.replace('<rect width="1024" height="1024" rx="224" fill="#0b0b0d"/>', '').replace('viewBox="0 0 1024 1024"', f'viewBox="{cx-w-10:.0f} {cy-a-10:.0f} {2*w+20:.0f} {2*a+20:.0f}"'))
