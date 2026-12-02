# Mockup da embalagem a partir da arte da clicheria (frente do saco):
# recorta o painel frontal, coloca a foto real do grão na janela transparente
# (área cinza, sem cobrir as patas do gato) e aplica volume de saco cheio.
# Uso: python mockup-clicheria.py <clicheria.jpg> <foto-graos.webp> <saida.webp>
import sys, numpy as np
from PIL import Image, ImageFilter, ImageEnhance
from scipy import ndimage as ndi
src, grains, out = sys.argv[1:4]
art = Image.open(src).convert('RGB')
x0, x1, y0 = 3, 411, 28; y1 = y0 + round((x1 - x0) * 350 / 270)   # 270 x 350 mm
panel = art.crop((x0, y0, x1, y1))
S = 4
P = panel.resize((panel.width * S, panel.height * S), Image.LANCZOS).filter(ImageFilter.UnsharpMask(2.2, 90, 2))
a = np.asarray(P).astype(float); H, W = a.shape[:2]
# janela: cinza claro e neutro na faixa da janela
wx0, wx1, wy0, wy1 = (37 - x0) * S, (373 - x0) * S, (428 - y0) * S, (491 - y0) * S
box = np.zeros((H, W), bool); box[wy0:wy1 + S, wx0:wx1 + S] = True
gray = (a.min(2) > 185) & (a.max(2) - a.min(2) < 22)
win = ndi.binary_opening(gray & box, iterations=2)
win = ndi.binary_closing(win, iterations=2) & box & ~((a.max(2) - a.min(2)) > 40)
win = ndi.binary_dilation(win, iterations=3) & box & ~(((a.max(2) - a.min(2)) > 40) & ~(a.min(2) > 150))
m = ndi.gaussian_filter(win.astype(float), 1.2)[..., None]
# textura: miolo do monte de grãos, escalado para grão pequeno como no saco real
g = Image.open(grains).convert('RGB')
g = g.crop((int(g.width * .16), int(g.height * .40), int(g.width * .84), int(g.height * .66)))
tw = wx1 - wx0 + S; th = wy1 - wy0 + S
k = max(tw / g.width, th / g.height)   # um recorte largo e contínuo, sem repetir a foto
g = g.resize((int(g.width * k) + 2, int(g.height * k) + 2), Image.LANCZOS).filter(ImageFilter.UnsharpMask(1.5, 70, 2))
g = ImageEnhance.Contrast(g).enhance(1.1)
gt = np.asarray(g).astype(float)
oy = (gt.shape[0] - th) // 2; gt = gt[oy:]
tex = np.zeros_like(a)
tex[wy0:wy0 + th, wx0:wx0 + tw] = gt[:th, :tw]
# leve sombra interna (grãos atrás do plástico)
inner = ndi.gaussian_filter(win.astype(float), 10)
tex *= (0.80 + 0.20 * inner)[..., None]
a = a * (1 - m) + tex * m
# brilho do plástico sobre a janela
Y, X = np.mgrid[0:H, 0:W].astype(float)
gloss = np.exp(-(((Y - wy0 - th * .25) / (th * .18)) ** 2)) * 0.18 * win
a = a + (255 - a) * gloss[..., None]
# ---- volume de saco cheio ----
t = Y / H
pinch = (np.exp(-t / 0.06) + np.exp(-(1 - t) / 0.045)) * 0.04 * W + 0.01 * W * (1 - np.sin(np.pi * t))
u = (X - W / 2) / (W / 2 - pinch); inside = np.abs(u) <= 1
srcX = np.clip(W / 2 + u * W / 2, 0, W - 1)
a = np.stack([ndi.map_coordinates(a[..., c], [Y, srcX], order=1) for c in range(3)], -1)
shade = 0.80 + 0.20 * np.sqrt(np.clip(1 - np.abs(u) ** 2.4, 0, 1))
shade += 0.10 * np.exp(-((u + 0.42) / 0.10) ** 2) + 0.05 * np.exp(-((u - 0.55) / 0.06) ** 2)
shade *= 1 - 0.18 * np.exp(-t / 0.03) - 0.20 * np.exp(-(1 - t) / 0.025)
shade += np.sin(X / W * 38 + Y / H * 9) * np.exp(-t / 0.045) * 0.04 + np.sin(X / W * 44 - Y / H * 7) * np.exp(-(1 - t) / 0.035) * 0.04
sealh = int(0.018 * H)
shade += np.where((Y < sealh) | (Y > H - sealh), 0.06 * np.sign(np.sin(X / 6)) - 0.04, 0)
a = np.clip(a * shade[..., None], 0, 255)
alpha = np.clip((1 - np.abs(u)) * W * 0.5, 0, 1) * inside
from PIL import ImageDraw
cm = Image.new('L', (W, H), 0); ImageDraw.Draw(cm).rounded_rectangle([0, 0, W - 1, H - 1], radius=int(W * .012), fill=255)
alpha *= np.asarray(cm) / 255
bag = Image.fromarray(np.dstack([a, alpha * 255]).astype(np.uint8), 'RGBA')
# composição em fundo branco 3:4 com sombra no chão
CW, CH = 900, 1200; bh = 1080; bw = round(bag.width * bh / bag.height)
bag = bag.resize((bw, bh), Image.LANCZOS)
canvas = Image.new('RGBA', (CW, CH), (255, 255, 255, 255))
sh = Image.new('L', (CW, CH), 0); ImageDraw.Draw(sh).ellipse([CW / 2 - bw * .46, 60 + bh - 26, CW / 2 + bw * .46, 60 + bh + 30], fill=150)
sh = sh.filter(ImageFilter.GaussianBlur(22))
canvas = Image.composite(Image.new('RGBA', (CW, CH), (40, 30, 50, 255)), canvas, sh.point(lambda v: v * .55))
canvas.alpha_composite(bag, ((CW - bw) // 2, 50))
canvas.convert('RGB').resize((675, 900), Image.LANCZOS).save(out, quality=90)
