# -*- coding: utf-8 -*-
"""
生成「官方磨砂金边」皮肤。

思路：拿官方月历壁纸（tools/assets/nikki_keyart.png, 1920×1080）铺满，
重度模糊后当边框底纹，中间挖掉一个圆角矩形洞，只留一圈边带；
再在内沿压两道描金细线，右下角贴一个很小的官方字标。

用法（PowerShell 或 cmd）：
    "C:/jingjing/voice/venv/Scripts/python.exe" tools/make_skin_frost.py

输出：media/skins/03-frost.png（3840×2160，中间透明）
依赖：Pillow（只在做皮肤时需要，程序本身不依赖）
"""
import os
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'tools', 'assets', 'nikki_keyart.png')
LOGO = os.path.join(ROOT, 'tools', 'assets', 'nikki_logo.png')
OUT_DIR = os.path.join(ROOT, 'media', 'skins')
OUT = os.path.join(OUT_DIR, '03-frost.png')

W, H = 3840, 2160
BAND = 132          # 边带宽度（4K 下 132px，换算到 1080p 是 66px）
RADIUS = 64         # 内侧圆角
FEATHER = 26        # 内沿羽化
GOLD = (233, 207, 157)

def cover(im, w, h):
    """等比铺满并居中裁切"""
    sw, sh = im.size
    k = max(w / sw, h / sh)
    im = im.resize((int(sw * k + 0.5), int(sh * k + 0.5)), Image.LANCZOS)
    x = (im.width - w) // 2
    y = (im.height - h) // 2
    return im.crop((x, y, x + w, y + h))

def main():
    if not os.path.exists(SRC):
        raise SystemExit('缺少官方原图：' + SRC)
    os.makedirs(OUT_DIR, exist_ok=True)

    art = Image.open(SRC).convert('RGB')
    art = cover(art, W, H)
    art = art.filter(ImageFilter.GaussianBlur(26))
    # 压暗一点，免得边带比画面还抢眼
    art = Image.eval(art, lambda v: int(v * 0.62))

    # 遮罩：整张不透，中间挖洞；只羽化内沿（外沿铺到画布外，模糊后不会出现软边）
    mask = Image.new('L', (W, H), 255)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle(
        (BAND, BAND, W - BAND, H - BAND),
        radius=RADIUS, fill=0,
    )
    mask = mask.filter(ImageFilter.GaussianBlur(FEATHER))

    base = art.convert('RGBA')
    base.putalpha(mask)

    # 内沿两道描金线
    line = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    ld = ImageDraw.Draw(line)
    ld.rounded_rectangle(
        (BAND, BAND, W - BAND, H - BAND),
        radius=RADIUS, outline=GOLD + (165,), width=4,
    )
    ld.rounded_rectangle(
        (BAND + 14, BAND + 14, W - BAND - 14, H - BAND - 14),
        radius=max(8, RADIUS - 10), outline=(255, 246, 226, 90), width=2,
    )
    base = Image.alpha_composite(base, line)

    # 右下角官方字标，压在边带上，别盖到画面中间
    if os.path.exists(LOGO):
        lg = Image.open(LOGO).convert('RGBA')
        tw = 210
        th = int(lg.height * tw / lg.width)
        lg = lg.resize((tw, th), Image.LANCZOS)
        a = lg.split()[3].point(lambda v: int(v * 0.6))
        lg.putalpha(a)
        pos = (W - BAND - tw - 60, H - BAND + 20)
        base.alpha_composite(lg, pos)

    base.save(OUT, 'PNG', optimize=True)
    size = os.path.getsize(OUT) / 1024 / 1024
    print('已生成 %s  %dx%d  %.2f MB' % (OUT, W, H, size))

if __name__ == '__main__':
    main()
