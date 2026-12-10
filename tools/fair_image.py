# -*- coding: utf-8 -*-
"""
公证抽奖存档图（离线补图用）

线上导出走控制台的 canvas（control.js 里的 exportFairImage），这张脚本是它的
离线版：同样的四段内容，直接读 data/draw-archive 里的存档 JSON 出 PNG。
用处是——现场那张图没存下来、或者事后要把旧记录补成图发出去。

    python tools/fair_image.py [存档JSON路径] [输出PNG路径]
"""
import json
import sys
import os
from datetime import datetime

from PIL import Image, ImageDraw, ImageFont

W = 1080
PAD = 56
CW = W - PAD * 2
HMAX = 9000

F_REG = r"C:\Windows\Fonts\msyh.ttc"
F_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
F_MONO = r"C:\Windows\Fonts\consola.ttf"
F_EMOJI = r"C:\Windows\Fonts\seguiemj.ttf"

C_TXT = (242, 236, 244)
C_DIM = (169, 156, 178)
C_PINK = (240, 166, 196)
C_GOLD = (242, 216, 168)

_font_cache = {}


def font(path, size):
    key = (path, size)
    if key not in _font_cache:
        try:
            _font_cache[key] = ImageFont.truetype(path, size)
        except Exception:
            _font_cache[key] = ImageFont.truetype(F_REG, size)
    return _font_cache[key]


def is_emoji(ch):
    o = ord(ch)
    # 只把真正的表情符号交给 emoji 字体。★☆这类符号微软雅黑里本来就有，
    # 送错了字体会画成小方块（2026-12-10 实测）
    return 0x1F000 <= o <= 0x1FAFF or o in (0x2B50, 0x2764)


def text_width(draw, s, f, fe):
    w = 0.0
    for ch in s:
        w += (fe if is_emoji(ch) else f).getlength(ch)
    return w


def draw_text(draw, xy, s, f, fill, fe=None):
    """逐字符画，表情符号切到 Segoe UI Emoji，不然名单里的 🐱 会变成方块"""
    x, y = xy
    fe = fe or font(F_EMOJI, f.size)
    for ch in s:
        ff = fe if is_emoji(ch) else f
        draw.text((x, y), ch, font=ff, fill=fill)
        x += ff.getlength(ch)
    return x


class Card:
    def __init__(self):
        self.img = Image.new("RGB", (W, HMAX), (23, 16, 33))
        d = ImageDraw.Draw(self.img)
        for i in range(HMAX):
            t = i / HMAX
            d.line(
                [(0, i), (W, i)],
                fill=(
                    int(23 + (37 - 23) * t),
                    int(16 + (22 - 16) * t),
                    int(33 + (51 - 33) * t),
                ),
            )
        self.d = d
        self.y = 66
        self.f_title = font(F_BOLD, 40)
        self.f_sec = font(F_BOLD, 25)
        self.f_body = font(F_REG, 19)
        self.f_small = font(F_REG, 16)
        self.f_mono = font(F_MONO, 15)
        self.f_win = font(F_BOLD, 30)
        self.f_emoji_body = font(F_EMOJI, 19)
        self.f_emoji_win = font(F_EMOJI, 30)

    def wrap(self, text, maxw, f):
        out, cur = [], ""
        for ch in str(text or ""):
            if ch == "\n":
                out.append(cur)
                cur = ""
                continue
            if cur and f.getlength(cur + ch) > maxw:
                out.append(cur)
                cur = ch
            else:
                cur += ch
        if cur:
            out.append(cur)
        return out

    def title(self, s):
        draw_text(self.d, (PAD, self.y), s, self.f_title, C_TXT)
        self.y += 46

    def sub(self, s):
        draw_text(self.d, (PAD, self.y), s, self.f_small, C_DIM)
        self.y += 30

    def section(self, mark, s):
        self.y += 18
        self.d.rectangle([PAD, self.y - 22, PAD + CW, self.y + 18], fill=(45, 30, 50))
        draw_text(self.d, (PAD + 14, self.y - 6), mark + "  " + s, self.f_sec, C_PINK)
        self.y += 42

    def body(self, s, color=C_TXT, f=None, mono=False):
        f = f or self.f_body
        lh = 22 if mono else 30
        for ln in self.wrap(s, CW - 28, f):
            draw_text(self.d, (PAD + 14, self.y), ln, f, color,
                      font(F_EMOJI, f.size))
            self.y += lh

    def kv(self, label, value, color=C_GOLD):
        """中文标签用正文字体，哈希值用等宽字体。
        Consolas 里没有汉字，整行都用等宽画出来标签会变成一排小方块（踩过）。"""
        x = PAD + 14
        maxx = PAD + CW - 28
        cx = draw_text(self.d, (x, self.y), label, self.f_body, C_TXT, self.f_emoji_body)
        for ch in str(value or ""):
            wch = self.f_mono.getlength(ch)
            if cx + wch > maxx:
                self.y += 22
                cx = x
            draw_text(self.d, (cx, self.y), ch, self.f_mono, color)
            cx += wch
        self.y += 26

    def crop(self):
        h = min(HMAX, int(self.y + 42))
        return self.img.crop((0, 0, W, h))


def render(rec, out_path):
    c = Card()
    c.title("公证抽奖 · 存档")
    c.sub("第 %d 轮 · 规则版本 %s · 生成于 %s"
          % (rec["round"], rec["ruleVersion"],
             datetime.now().strftime("%Y/%m/%d %H:%M:%S")))
    c.y += 8

    c.section("①", "随机规则（本场采用的算法）")
    bcn = rec.get("beacon")
    if bcn:
        c.body("1. 抽奖开始前先锁定名单，按「序号|昵称|座号」逐行拼成文本，取 SHA-256 当名单指纹，公示后不再增删。")
        c.body("2. 随机参数取自 drand 公共随机信标 —— 由全球多家独立机构共同维护，每 30 秒产生一轮随机数，全年 24 小时不停。")
        c.body("3. 只取按下开始之前就已经产出并签名完毕的那一轮，正在生成的轮次绝不使用。")
        c.body("4. 两个独立节点同时查询，轮次号与随机值必须完全一致才采信，一家造假另一家当场戳穿。")
        c.body("5. 种子 = SHA-256(规则版本 | 数据源 | 轮次产出时刻 | 信标轮次 | 随机值 | 名单指纹 | 抽奖轮次)。")
        c.body("6. 用种子做拒绝采样的 Fisher-Yates 洗牌（每轮取 32 位无符号整数，超出范围的丢弃重取），取前 N 位即中奖者。")
        c.body("7. 中奖者再按「序号|昵称」拼文本算 SHA-256，作为结果指纹。")
    else:
        c.body("1. 抽奖开始前先锁定名单，按「序号|昵称|座号」逐行拼成文本，取 SHA-256 当名单指纹，公示后不再增删。")
        c.body("2. 随机参数取自开奖之前已经走完的那一分钟行情，正在走的这一分钟绝不使用 —— 那一分钟在按下开始前就已经定死。")
        c.body("3. 数据源：%s。字段：%s。" % (rec["source"]["name"], "、".join(rec["source"]["fieldNames"])))
        c.body("4. 种子 = SHA-256(规则版本 | 数据源 | 各项行情 | 名单指纹 | 轮次)。")
        c.body("5. 用种子做拒绝采样的 Fisher-Yates 洗牌（每轮取 32 位无符号整数，超出范围的丢弃重取），取前 N 位即中奖者。")
        c.body("6. 中奖者再按「序号|昵称」拼文本算 SHA-256，作为结果指纹。")

    c.section("②", "抽奖名单（%d 人）" % rec["roster"]["total"])
    rows = rec["roster"].get("rows")
    if not rows:
        rows = []
        for line in rec["roster"]["text"].split("\n"):
            parts = line.split("|")
            if len(parts) == 3:
                rows.append({"i": int(parts[0]), "name": parts[1], "seat": parts[2]})
    cols = 4
    colw = CW / cols
    f_cell = font(F_REG, 15)
    f_cell_e = font(F_EMOJI, 15)
    for i in range(0, len(rows), cols):
        for k in range(cols):
            if i + k >= len(rows):
                continue
            it = rows[i + k]
            seat = ("（%s）" % it["seat"]) if it.get("seat") else ""
            draw_text(c.d, (PAD + 14 + k * colw, c.y), "%s. %s%s" % (it["i"], it["name"], seat),
                      f_cell, C_TXT, f_cell_e)
        c.y += 25
    c.y += 8
    c.kv("名单指纹 SHA-256：", rec["roster"]["hash"])

    c.section("③", "随机参数（公开可查）")
    ft = datetime.fromtimestamp(rec["param"]["fetchedAt"] / 1000)
    if bcn:
        c.body("数据源：" + rec["source"]["name"])
        c.body("信标轮次 #%d　产出时刻 %s　周期 %d 秒"
               % (bcn["round"], bcn.get("producedAt") or "", bcn.get("period") or 30))
        # 标签必须用 kv：整行走等宽字体的话，Consolas 里没有汉字，标签会变成方块
        c.kv("随机值：", bcn["randomness"])
        c.kv("签名：", bcn["signature"], C_DIM)
        c.kv("公钥：", bcn["publicKey"], C_DIM)
        c.body("抓取时刻：%s，距该轮产出 %d 秒；%s"
               % (ft.strftime("%Y/%m/%d %H:%M:%S"), rec["param"]["lagS"],
                  "两个独立节点交叉核对一致" if (bcn.get("crossChecked") or 1) > 1 else "仅单节点返回"))
        c.body("查证：https://%s/public/%d　链哈希 %s…"
               % (rec["source"].get("host") or "api.drand.sh", bcn["round"],
                  str(bcn.get("chainHash") or "")[:16]))
        c.kv("接口原文长度 %d 字节 · 原文 SHA-256：" % rec["param"]["rawLen"], rec["param"]["rawSha256"])
    else:
        c.body("数据源：" + rec["source"]["name"])
        c.body("取值分钟：" + rec["param"]["d"] + "（" + (rec["source"].get("note") or "") + "）")
        pairs = "　　".join("%s %s" % (n, v) for n, v in zip(rec["source"]["fieldNames"], rec["param"]["fields"]))
        c.body(pairs)
        c.body("抓取时刻：%s，距该分钟收盘 %d 秒" % (ft.strftime("%Y/%m/%d %H:%M:%S"), rec["param"]["lagS"]))
        c.kv("接口原文长度 %d 字节 · 原文 SHA-256：" % rec["param"]["rawLen"], rec["param"]["rawSha256"])
    c.kv("种子 SHA-256：", rec["seed"]["hash"])
    c.kv("种子原文：", rec["seed"]["text"], C_DIM)

    c.section("④", "抽奖结果")
    names = "　　".join(w["name"] + (("（%s）" % w["seat"]) if w.get("seat") else "") for w in rec["picked"])
    # 名字长的时候自动降字号，别让右括号孤零零掉到下一行
    f_win = c.f_win
    for sz in (30, 28, 26, 24, 22, 20):
        f_win = font(F_BOLD, sz)
        if f_win.getlength(names) <= CW - 28:
            break
    for ln in c.wrap(names, CW - 28, f_win):
        draw_text(c.d, (PAD + 14, c.y), ln, f_win, C_GOLD, font(F_EMOJI, f_win.size))
        c.y += max(36, f_win.size + 12)
    c.y += 6
    c.kv("结果指纹 SHA-256：", rec["resultHash"])

    c.y += 20
    c.d.rectangle([PAD, c.y - 18, PAD + CW, c.y - 17], fill=(70, 56, 78))
    c.y += 16
    draw_text(c.d, (PAD + 14, c.y), "怎么自己验", c.f_sec, C_PINK)
    c.y += 34
    if bcn:
        c.body("一、打开 https://%s/public/%d，应看到 ③ 里那串随机值一字不差。"
               % (rec["source"].get("host") or "api.drand.sh", bcn["round"]))
    c.body("二、把 ② 的名单按「序号|昵称|座号」逐行拼接，算 SHA-256，应得 ② 末尾那串。")
    c.body("三、把 ③ 里的「种子原文」整串算 SHA-256，应得同段印的种子。")
    c.body("四、用种子做拒绝采样 + Fisher-Yates 洗牌，前 N 位应与 ④ 完全一致。")
    c.y += 26
    draw_text(c.d, (PAD + 14, c.y), "NikkiStage · 公证抽奖 · " + rec["ruleVersion"], c.f_small, C_DIM)
    c.y += 16

    img = c.crop()
    img.save(out_path, "PNG")
    return img.size


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if len(sys.argv) > 1:
        src = sys.argv[1]
    else:
        latest = json.load(open(os.path.join(root, "data", "draw-archive", "latest.json"), encoding="utf-8"))
        src = os.path.join(root, "data", "draw-archive", "%s-r%d.json" % (latest["runId"], latest["round"]))
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(root, "data", "公证抽奖-" + os.path.basename(src).replace(".json", ".png"))
    rec = json.load(open(src, encoding="utf-8"))
    w, h = render(rec, out)
    print("已生成 %s  (%dx%d)" % (out, w, h))


if __name__ == "__main__":
    main()
