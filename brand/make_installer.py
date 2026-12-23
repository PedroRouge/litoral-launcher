"""Builds the NSIS installer artwork (sidebar 164x314, header 150x57) in the Litoral Labs look."""
from PIL import Image, ImageDraw, ImageFont
import sys
FONT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/archivo-black-cond.ttf"
PAPER, INK, LIME, DIM = (11, 11, 13), (244, 243, 239), (212, 255, 0), (70, 70, 74)
icon = Image.open("brand/icon-1024.png").convert("RGBA")

def paste_icon(img, size, xy):
    ic = icon.resize((size, size), Image.LANCZOS)
    img.paste(ic, xy, ic)

def grid(d, w, h, step):
    for x in range(0, w, step): d.line([(x, 0), (x, h)], fill=(22, 22, 25))
    for y in range(0, h, step): d.line([(0, y), (w, y)], fill=(22, 22, 25))

# sidebar: shown on welcome/finish pages
W, H, S = 164, 314, 4
big = Image.new("RGBA", (W * S, H * S), PAPER)
d = ImageDraw.Draw(big)
grid(d, W * S, H * S, 41 * S // 1)
paste_icon(big, 104 * S, (30 * S, 34 * S))
f1 = ImageFont.truetype(FONT, 33 * S)
f2 = ImageFont.truetype(FONT, 20 * S)
d.text((16 * S, 160 * S), "LITORAL", font=f1, fill=INK)
d.text((16 * S, 198 * S), "LAUNCHER", font=f1, fill=LIME)
d.rectangle([16 * S, 272 * S, 148 * S, 274 * S], fill=LIME)
d.text((16 * S, 280 * S), "LITORAL LABS", font=f2, fill=DIM)
big.resize((W, H), Image.LANCZOS).convert("RGB").save("src-tauri/installer/sidebar.bmp")

# header: top-right strip of the inner pages
W, H = 150, 57
big = Image.new("RGBA", (W * S, H * S), PAPER)
d = ImageDraw.Draw(big)
d.rectangle([0, (H - 3) * S, W * S, H * S], fill=LIME)
paste_icon(big, 40 * S, (100 * S, 6 * S))
f3 = ImageFont.truetype(FONT, 26 * S)
d.text((10 * S, 8 * S), "LITORAL", font=f3, fill=INK)
d.text((10 * S, 26 * S), "LAUNCHER", font=f3, fill=LIME)
big.resize((W, H), Image.LANCZOS).convert("RGB").save("src-tauri/installer/header.bmp")
