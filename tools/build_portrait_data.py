#!/usr/bin/env python3
"""
Clean-room ASCII Portrait Data Generator for Living ASCII Portrait.

Processes the target portrait photo into `portrait-data.js` containing calibrated
ASCII character cells, luminance values, and region tags (hair, face, eyes, neck/body).

Works out-of-the-box on macOS via `sips` (no third-party packages required), and also
supports Pillow if installed on Linux/Windows.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import struct
import subprocess
import tempfile
from typing import Dict, List, Optional, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(SCRIPT_DIR)

DEFAULT_IMG_PATH = os.path.join(PROJECT_DIR, "portrait.jpg")
DEFAULT_OUT_JS = os.path.join(PROJECT_DIR, "portrait-data.js")

# Grid & source resolution
COLS = 220
ROWS = 92
SRC_W = 1024
SRC_H = 576
CELL_W = SRC_W / COLS
CELL_H = SRC_H / ROWS

# Region IDs
R_HAIR = 1
R_FACE = 2
R_EYE_L = 3
R_EYE_R = 4
R_BODY = 5

# ASCII density ramp (dark -> bright)
RAMP = " .,:;-~=+*!?#%@08&$"

# =============================================================================
# CALIBRATION GEOMETRY FOR HER PORTRAIT (1024 x 576 reference coordinates)
# Adjust any polygon or eye tuple below and re-run this script to recalibrate.
# =============================================================================
FACE_POLY: List[Tuple[float, float]] = [
    (410, 0), (618, 0), (642, 42), (664, 96), (684, 154),
    (700, 214), (696, 260), (668, 298), (620, 330), (566, 346),
    (512, 342), (464, 318), (426, 290), (392, 294), (356, 278),
    (326, 240), (336, 198), (366, 154), (386, 94), (398, 36),
]

NECK_POLY: List[Tuple[float, float]] = [
    (422, 292), (568, 344), (622, 356), (654, 412), (662, 488),
    (645, 540), (454, 540), (446, 442), (434, 356),
]

HAIR_POLY: List[Tuple[float, float]] = [
    (264, 0), (412, 0), (398, 36), (386, 94), (366, 154),
    (336, 198), (326, 240), (356, 278), (392, 294), (428, 304),
    (446, 430), (456, 542), (174, 542), (186, 390), (212, 248),
    (238, 114),
]

RIGHT_HAIR_POLY: List[Tuple[float, float]] = [
    (616, 0), (662, 0), (690, 82), (712, 180), (722, 276),
    (706, 342), (648, 368), (620, 330), (668, 298), (696, 260),
    (700, 214), (684, 154), (664, 96), (642, 42),
]

# Eye definitions (viewer-left and viewer-right almond apertures)
EYE_L: Dict[str, float] = {
    "cx": 486.0,
    "cy": 141.5,
    "rx": 29.5,
    "ry": 13.2,
    "tilt": -0.31,
    "iris_x": 486.5,
    "iris_y": 140.5,
}

EYE_R: Dict[str, float] = {
    "cx": 619.0,
    "cy": 86.5,
    "rx": 26.5,
    "ry": 12.4,
    "tilt": -0.31,
    "iris_x": 619.5,
    "iris_y": 86.0,
}

FACE_CENTER = (526.0, 186.0)


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def point_in_poly(x: float, y: float, poly: List[Tuple[float, float]]) -> bool:
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-9) + xi):
            inside = not inside
        j = i
    return inside


def dist_to_poly_edges(x: float, y: float, poly: List[Tuple[float, float]]) -> float:
    min_d = 1e9
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        dx, dy = x2 - x1, y2 - y1
        l2 = dx * dx + dy * dy
        if l2 < 1e-9:
            d = math.hypot(x - x1, y - y1)
        else:
            t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / l2))
            d = math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))
        if d < min_d:
            min_d = d
    return min_d


def eye_local_coords(x: float, y: float, eye: Dict[str, float]) -> Optional[Tuple[float, float, float]]:
    dx = x - eye["cx"]
    dy = y - eye["cy"]
    # Rotate into eye-aligned frame (negative tilt rotates tilted eye back to horizontal)
    ct, st = math.cos(-eye["tilt"]), math.sin(-eye["tilt"])
    rx_p = dx * ct - dy * st
    ry_p = dx * st + dy * ct
    u = rx_p / eye["rx"]
    v = ry_p / eye["ry"]
    if abs(u) >= 1.0:
        return None
    max_v = (1.0 - u * u) ** 0.70
    if abs(v) <= max_v:
        return (u, v / (max_v + 1e-6), max_v)
    return None


def load_rgb_image(img_path: str) -> Tuple[int, int, List[List[Tuple[int, int, int]]]]:
    """Loads an image resized to SRC_W x SRC_H as a 2D list of (r, g, b) tuples."""
    try:
        from PIL import Image  # type: ignore

        im = Image.open(img_path).convert("RGB").resize((SRC_W, SRC_H), Image.Resampling.LANCZOS)
        px = im.load()
        grid = [[px[x, y] for x in range(SRC_W)] for y in range(SRC_H)]
        return SRC_W, SRC_H, grid
    except ImportError:
        pass

    sips_bin = shutil.which("sips")
    if not sips_bin:
        raise RuntimeError("Neither Pillow nor macOS `sips` is available to decode images.")

    with tempfile.NamedTemporaryFile(suffix=".bmp", delete=False) as tmp:
        tmp_bmp = tmp.name

    try:
        subprocess.run(
            [sips_bin, "-s", "format", "bmp", "-z", str(SRC_H), str(SRC_W), img_path, "--out", tmp_bmp],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with open(tmp_bmp, "rb") as f:
            data = f.read()
    finally:
        if os.path.exists(tmp_bmp):
            os.remove(tmp_bmp)

    offset = struct.unpack_from("<I", data, 10)[0]
    bw, bh = struct.unpack_from("<ii", data, 18)
    bpp = struct.unpack_from("<H", data, 28)[0]
    ah = abs(bh)
    bytes_pp = bpp // 8
    row_stride = ((bw * bytes_pp + 3) // 4) * 4

    grid: List[List[Tuple[int, int, int]]] = []
    for y in range(ah):
        row_idx = (ah - 1 - y) if bh > 0 else y
        base = offset + row_idx * row_stride
        row_pixels: List[Tuple[int, int, int]] = []
        for x in range(bw):
            i = base + x * bytes_pp
            b, g, r = data[i], data[i + 1], data[i + 2]
            row_pixels.append((r, g, b))
        grid.append(row_pixels)
    return bw, ah, grid


def gaussian_blur(lum: List[List[float]], w: int, h: int, passes: int = 2) -> List[List[float]]:
    cur = [row[:] for row in lum]
    for _ in range(passes):
        nxt = [row[:] for row in cur]
        for y in range(1, h - 1):
            r_up, r_mid, r_dn = cur[y - 1], cur[y], cur[y + 1]
            out_row = nxt[y]
            for x in range(1, w - 1):
                out_row[x] = (
                    r_up[x - 1] + 2.0 * r_up[x] + r_up[x + 1]
                    + 2.0 * r_mid[x - 1] + 4.0 * r_mid[x] + 2.0 * r_mid[x + 1]
                    + r_dn[x - 1] + 2.0 * r_dn[x] + r_dn[x + 1]
                ) / 16.0
        cur = nxt
    return cur


def save_ppm_preview(path: str, buf: bytearray, w: int, h: int) -> None:
    ppm_path = os.path.splitext(path)[0] + ".ppm"
    with open(ppm_path, "wb") as f:
        f.write(f"P6\n{w} {h}\n255\n".encode("ascii"))
        f.write(buf)
    sips_bin = shutil.which("sips")
    if sips_bin:
        subprocess.run(
            [sips_bin, "-s", "format", "png", ppm_path, "--out", path],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        os.remove(ppm_path)


def build_portrait(img_path: str, out_js: str, preview_dir: Optional[str] = None) -> None:
    w, h, rgb = load_rgb_image(img_path)
    raw_lum = [[0.299 * r + 0.587 * g + 0.114 * b for (r, g, b) in row] for row in rgb]
    sm_lum = gaussian_blur(raw_lum, w, h, passes=2)

    # Measure natural facial tonal bounds so indoor selfie contrast maps crisply to ASCII
    face_samples: List[float] = []
    for y in range(20, 340, 4):
        for x in range(380, 690, 4):
            if point_in_poly(x, y, FACE_POLY):
                face_samples.append(sm_lum[y][x])
    face_samples.sort()
    p_low = face_samples[int(len(face_samples) * 0.04)] if face_samples else 76.0
    p_high = face_samples[int(len(face_samples) * 0.985)] if face_samples else 156.0
    p_span = max(25.0, p_high - p_low)

    cells: List[List[int]] = []
    region_counts = {R_HAIR: 0, R_FACE: 0, R_EYE_L: 0, R_EYE_R: 0, R_BODY: 0}

    mask_buf = bytearray(w * h * 3) if preview_dir else None

    for r in range(ROWS):
        y0 = int(r * CELL_H)
        y1 = max(y0 + 1, int((r + 1) * CELL_H))
        cy = (r + 0.5) * CELL_H

        for c in range(COLS):
            x0 = int(c * CELL_W)
            x1 = max(x0 + 1, int((c + 1) * CELL_W))
            cx = (c + 0.5) * CELL_W

            el = eye_local_coords(cx, cy, EYE_L)
            er = eye_local_coords(cx, cy, EYE_R)

            if el is not None:
                region = R_EYE_L
                eye_uv = el
            elif er is not None:
                region = R_EYE_R
                eye_uv = er
            elif point_in_poly(cx, cy, FACE_POLY):
                region = R_FACE
                eye_uv = None
            elif point_in_poly(cx, cy, NECK_POLY):
                region = R_BODY
                eye_uv = None
            elif point_in_poly(cx, cy, HAIR_POLY) or point_in_poly(cx, cy, RIGHT_HAIR_POLY):
                region = R_HAIR
                eye_uv = None
            else:
                continue  # Keep background wall/pillow/bedsheet pure black

            # Sample cell brightness & subtle edge contrast
            sm_sum = 0.0
            raw_sum = 0.0
            red_diff_sum = 0.0
            cnt = 0
            for yy in range(y0, min(h, y1)):
                for xx in range(x0, min(w, x1)):
                    sm_sum += sm_lum[yy][xx]
                    raw_sum += raw_lum[yy][xx]
                    pr, pg, _ = rgb[yy][xx]
                    red_diff_sum += (pr - pg)
                    cnt += 1

            val_sm = sm_sum / max(1, cnt)
            val_raw = raw_sum / max(1, cnt)
            raw_v = 0.58 * val_sm + 0.42 * val_raw
            lip_rose = max(0.0, red_diff_sum / max(1, cnt))

            # Exclude light beige wall in outer hair corners while keeping hairline seam intact
            if region == R_HAIR and cx < 320 and raw_v > 74.0:
                continue
            if region == R_HAIR and cx > 670 and raw_v > 82.0:
                continue

            # Organic curved bottom fade above floral top
            bottom_fade = 1.0
            fade_y = cy + math.sin(cx * 0.032) * 14.0
            if fade_y > 405.0:
                t_b = clamp((fade_y - 405.0) / 115.0, 0.0, 1.0)
                bottom_fade = 1.0 - (t_b * t_b * (3.0 - 2.0 * t_b))
            if bottom_fade < 0.06:
                continue

            # Region-calibrated luminance shaping
            if region == R_HAIR:
                # Subtle strand texture & wave highlights without overpowering face
                v = clamp((raw_v - 14.0) * 1.65, 16.0, 165.0) * bottom_fade
                threshold = 14.0
            elif region in (R_EYE_L, R_EYE_R):
                # Keep every eye socket cell so living pupil & eyelid animation blend seamlessly
                norm_e = clamp((raw_v - (p_low - 16.0)) / (p_span + 10.0), 0.02, 1.0)
                v = (norm_e ** 1.15) * 238.0
                threshold = -1.0
            elif region == R_BODY:
                norm_b = clamp((raw_v - (p_low - 8.0)) / p_span, 0.0, 1.0)
                v = (norm_b ** 1.24) * 215.0 * bottom_fade
                threshold = 14.0
            else:
                # Face: crisp brows, nose, cheeks, chin, ear, and rosy lips with 3D chiaroscuro
                norm_f = clamp((raw_v - (p_low - 10.0)) / p_span, 0.03, 1.0)
                v = (norm_f ** 1.24) * 246.0
                if 540 < cx < 650 and 230 < cy < 290 and lip_rose > 28:
                    v = clamp(v * 0.90 + 10.0, 14.0, 230.0)
                threshold = 5.0

            if v < threshold:
                continue

            hw = 0.0
            hs = 0
            hz = 0
            is_edge = 0

            if region == R_HAIR:
                d_face = dist_to_poly_edges(cx, cy, FACE_POLY)
                w_dist = min(1.0, d_face / 88.0)
                w_vert = min(1.0, max(0.0, (cy - 16.0) / 250.0))
                hw = max(0.08, min(1.0, 0.24 * w_dist + 0.76 * (w_dist ** 0.65) * (0.35 + 0.65 * w_vert)))
                if cy > 340:
                    hw = min(1.0, hw * 1.15)

                # Hair zones: 0=crown, 1=left long cascade, 2=right cascade, 3=left shoulder, 4=right neck
                if cy < 85 and 290 < cx < 660:
                    hz = 0
                    hs = int((cx - 290) / 34) % 8
                elif cx <= 460:
                    hz = 3 if (cy > 330 and cx > 340) else 1
                    wave_shift = math.sin(cy * 0.015) * 24.0
                    hs = int(((cx + wave_shift) - 170) / 32.0) % 10
                else:
                    hz = 4 if cy > 260 else 2
                    wave_shift = math.sin(cy * 0.017 + 1.1) * 18.0
                    hs = (10 + int(((cx - 615) + wave_shift) / 26.0)) % 16

                outer_c = max(0, c - 2) if cx < 460 else min(COLS - 1, c + 2)
                ox0 = int(outer_c * CELL_W)
                ox1 = max(ox0 + 1, int((outer_c + 1) * CELL_W))
                outer_cx = (outer_c + 0.5) * CELL_W
                in_outer_hair = point_in_poly(outer_cx, cy, HAIR_POLY) or point_in_poly(outer_cx, cy, RIGHT_HAIR_POLY)
                if not in_outer_hair and cy > 40:
                    is_edge = 1

            idx = 0 if v < 10 else min(len(RAMP) - 1, max(1, int((v / 255.0) ** 0.92 * (len(RAMP) - 1))))
            lum_out = int(min(255, 0 if v < 10 else (42 + v * 0.84)))

            if region in (R_EYE_L, R_EYE_R) and eye_uv is not None:
                u_int = int(round(eye_uv[0] * 100))
                v_int = int(round(eye_uv[1] * 100))
            else:
                u_int = is_edge
                v_int = 0

            cells.append([c, r, idx, lum_out, region, int(round(hw * 100)), hs, hz, u_int, v_int])
            region_counts[region] += 1

            if mask_buf is not None and (idx > 0 or region in (R_EYE_L, R_EYE_R)):
                col_map = {
                    R_HAIR: (45, 145, 255),
                    R_FACE: (255, 200, 90),
                    R_EYE_L: (80, 255, 120),
                    R_EYE_R: (80, 255, 120),
                    R_BODY: (175, 175, 175),
                }
                mr, mg, mb = col_map[region]
                for yy in range(y0, min(h, y0 + 4)):
                    for xx in range(x0, min(w, x0 + 3)):
                        mi = (yy * w + xx) * 3
                        mask_buf[mi], mask_buf[mi + 1], mask_buf[mi + 2] = mr, mg, mb

    payload = {
        "cols": COLS,
        "rows": ROWS,
        "srcW": SRC_W,
        "srcH": SRC_H,
        "ramp": RAMP,
        "faceCenter": [FACE_CENTER[0] / SRC_W, FACE_CENTER[1] / SRC_H],
        "bounds": {"minX": 174 / SRC_W, "maxX": 722 / SRC_W, "minY": 0.0, "maxY": 542 / SRC_H},
        "eyes": {
            "left": {
                "cx": EYE_L["cx"] / SRC_W,
                "cy": EYE_L["cy"] / SRC_H,
                "rx": EYE_L["rx"] / SRC_W,
                "ry": EYE_L["ry"] / SRC_H,
                "tilt": EYE_L["tilt"],
            },
            "right": {
                "cx": EYE_R["cx"] / SRC_W,
                "cy": EYE_R["cy"] / SRC_H,
                "rx": EYE_R["rx"] / SRC_W,
                "ry": EYE_R["ry"] / SRC_H,
                "tilt": EYE_R["tilt"],
            },
        },
        "cells": cells,
    }

    with open(out_js, "w", encoding="utf-8") as f:
        f.write("// Auto-generated ASCII portrait data for Living ASCII Portrait\n")
        f.write("window.PORTRAIT_DATA = ")
        json.dump(payload, f, separators=(",", ":"))
        f.write(";\n")

    if mask_buf is not None and preview_dir is not None:
        os.makedirs(preview_dir, exist_ok=True)
        save_ppm_preview(os.path.join(preview_dir, "ascii_mask_preview.png"), mask_buf, w, h)

    print(f"Generated {out_js} with {len(cells)} cells. Breakdown: {region_counts}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate calibrated ASCII portrait-data.js from a portrait image.")
    parser.add_argument("--image", default=DEFAULT_IMG_PATH, help="Path to source portrait image")
    parser.add_argument("--out", default=DEFAULT_OUT_JS, help="Path to output portrait-data.js")
    parser.add_argument("--preview-dir", default=None, help="Optional directory to write region mask preview PNG")
    args = parser.parse_args()

    build_portrait(args.image, args.out, args.preview_dir)


if __name__ == "__main__":
    main()
