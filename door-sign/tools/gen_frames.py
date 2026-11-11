#!/usr/bin/env python3
"""把 assets/svg/*.svg 生成 src/frames.h（四张 400x300 三色帧）。

帧格式：前 15000 字节黑白层，后 15000 字节红层（1=不上红，0=红）。
运行：
  python tools/gen_frames.py
"""
import os
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

WIDTH = 400
HEIGHT = 300
BYTES = WIDTH * HEIGHT // 8  # 15000
SUPERSAMPLE = 2

ROOT = Path(__file__).resolve().parent.parent
SVG_DIR = ROOT / "assets" / "svg"
OUT = ROOT / "src" / "frames.h"

STATES = [
    ("work", "FRAME_WORK"),
    ("rest", "FRAME_REST"),
    ("game", "FRAME_GAME"),
    ("idle", "FRAME_IDLE"),
]


def find_browser():
    candidates = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
    ]
    for candidate in candidates:
        if candidate and os.path.exists(candidate):
            return candidate
    raise SystemExit("未找到 Edge 或 Chrome")


def render_svg(svg_path: Path, png_path: Path):
    browser = find_browser()
    w = WIDTH * SUPERSAMPLE
    h = HEIGHT * SUPERSAMPLE
    svg_text = svg_path.read_text(encoding="utf-8")
    html = (
        "<!doctype html><html><head><meta charset=\"utf-8\"><style>"
        f"html,body{{margin:0;padding:0;width:{w}px;height:{h}px;overflow:hidden;background:#fff;}}"
        f"svg{{width:{w}px;height:{h}px;display:block;}}"
        "</style></head><body>"
        f"{svg_text}"
        "</body></html>"
    )
    with tempfile.TemporaryDirectory() as td:
        html_path = Path(td) / "page.html"
        profile = Path(td) / "profile"
        html_path.write_text(html, encoding="utf-8")
        cmd = [
            browser,
            "--headless",
            "--disable-gpu",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            f"--user-data-dir={profile}",
            f"--window-size={w},{h}",
            f"--screenshot={png_path}",
            html_path.resolve().as_uri(),
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
        if not png_path.exists():
            raise SystemExit(f"渲染失败: {svg_path}\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}")


def pack_gray(img: Image.Image) -> bytes:
    img = img.convert("L")
    img = img.resize((WIDTH, HEIGHT), Image.LANCZOS)
    raw = img.tobytes()
    data = bytearray()
    for i in range(0, len(raw), 8):
        byte = 0
        for j in range(8):
            byte = (byte << 1) | (1 if raw[i + j] >= 128 else 0)
        data.append(byte)
    assert len(data) == BYTES, len(data)
    return bytes(data)


def main():
    lines = [
        "// 自动生成，请勿手改。由 tools/gen_frames.py 生成。",
        "#pragma once",
        "#include <stdint.h>",
        "",
    ]
    for state, ident in STATES:
        svg = SVG_DIR / f"{state}.svg"
        if not svg.exists():
            raise SystemExit(f"缺少 {svg}")
        with tempfile.TemporaryDirectory() as td:
            png = Path(td) / f"{state}.png"
            render_svg(svg, png)
            bw = pack_gray(Image.open(png))
        frame = bw + (b"\xFF" * BYTES)
        lines.append(f"static const uint8_t {ident}[30000] = {{")
        for i in range(0, len(frame), 12):
            lines.append("    " + ", ".join(f"0x{b:02X}" for b in frame[i:i + 12]) + ",")
        lines.append("};")
        lines.append("")
    lines += [
        "struct DoorFrame { const char *state; const uint8_t *data; };",
        "static const DoorFrame DOOR_FRAMES[] = {",
        '    {"work", FRAME_WORK},',
        '    {"rest", FRAME_REST},',
        '    {"game", FRAME_GAME},',
        '    {"idle", FRAME_IDLE},',
        "};",
        "static const int DOOR_FRAME_COUNT = sizeof(DOOR_FRAMES) / sizeof(DOOR_FRAMES[0]);",
        "",
    ]
    OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
