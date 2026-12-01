#!/usr/bin/env python3
"""
Full-Colour ASCII Portrait Data Generator for Living ASCII Portrait.

Processes `portrait.jpeg` into `portrait-data.js` preserving the original photo's
natural RGB colour palette, skin tone, eye colour, clothing/knit textures,
flowing hijab/hair regions, and dark cinematic background.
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

DEFAULT_IMG_PATH = os.path.join(PROJECT_DIR, "portrait.jpeg")
DEFAULT_OUT_JS = os.path.join(PROJECT_DIR, "portrait-data.js")

# High-detail ASCII grid matching 16:9 aspect ratio (crisp glyphs + 60fps mobile/desktop)
COLS = 188
ROWS = 78
SRC_W = 1024
SRC_H = 576
CELL_W = SRC_W / COLS
CELL_H = SRC_H / ROWS

# Region IDs
R_HAIR = 1   # Flowing hijab/hood/hair drape
R_FACE = 2   # Forehead, mask, mouth/smile, face regions
R_EYE_L = 3  # Girlfriend's viewer-left eye
R_EYE_R = 4  # Girlfriend's viewer-right eye
R_BODY = 5   # Clothing / shoulders / foreground figure
R_BG = 6     # Street / trees / barrier / twilight road background

# ASCII density ramp (dark -> bright)
RAMP = " .,:;-~=+*!?#%@08&$"

# =============================================================================
# CALIBRATION GEOMETRY FOR portrait.jpeg (scaled to 1024 x 576)
# =============================================================================
# Girlfriend's face + knit mask contour (right figure)
GF_FACE_POLY: List[Tuple[float, float]] = [
    (618, 52), (736, 36), (826, 62), (892, 128), (944, 212),
    (958, 304), (924, 404), (866, 474), (802, 496), (722, 468),
    (656, 412), (618, 336), (592, 232), (576, 134),
]

# Girlfriend's outer hijab/hood & flowing shoulder drape
GF_HIJAB_POLY: List[Tuple[float, float]] = [
    (622, 12), (760, 0), (882, 24), (976, 98), (1024, 212),
    (1024, 576), (602, 576), (620, 480), (594, 376), (572, 246),
    (568, 120), (586, 42),
]

# Boyfriend's head & mask (left figure)
BF_FACE_POLY: List[Tuple[float, float]] = [
    (168, 0), (512, 0), (528, 96), (516, 206), (482, 276),
    (422, 304), (356, 286), (294, 224), (242, 148), (192, 74),
]

# Foreground shoulders, neck & clothing across bottom
BODY_POLY: List[Tuple[float, float]] = [
    (0, 402), (160, 326), (288, 250), (470, 224), (580, 260),
    (628, 380), (630, 576), (0, 576),
]

# Girlfriend's calibrated eye apertures (1024 x 576 coords)
EYE_L: Dict[str, float] = {
    "cx": 649.0,
    "cy": 260.0,
    "rx": 31.0,
    "ry": 13.0,
    "tilt": -0.20,
    "iris_x": 646.0,
    "iris_y": 259.0,
}

EYE_R: Dict[str, float] = {
    "cx": 778.0,
    "cy": 217.5,
    "rx": 30.0,
    "ry": 13.5,
    "tilt": -0.21,
    "iris_x": 780.0,
    "iris_y": 216.0,
}

# Close-up focus center (warm framing centered on her face & eyes)
FACE_CENTER = (735.0, 262.0)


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


def gaussian_blur(lum: List[List[float]], w: int, h: int, passes: int = 1) -> List[List[float]]:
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


def enhance_natural_rgb(
    r: float, g: float, b: float, local_detail: float, region: int
) -> Tuple[int, int, int, float]:
    """
    Preserves the natural RGB hues of the photo while giving dark knit/hijab fabrics
    subtle tactile visibility on pure #000000 and toning down the outdoor background
    slightly so both faces remain the clear focal point.
    """
    lum = 0.299 * r + 0.587 * g + 0.114 * b

    if region == R_BG:
        # Cinematic muted background: preserves real greens, blues, amber curb & road
        target_lum = clamp(lum * 0.58, 12.0, 148.0)
        sat = 1.08
    elif region in (R_EYE_L, R_EYE_R):
        # Preserve warm brown iris, dark pupil, soft natural sclera & specular catchlight
        target_lum = clamp((lum - 8.0) * 1.15 + 16.0, 14.0, 248.0)
        sat = 1.12
    elif lum < 68.0 and region in (R_HAIR, R_FACE, R_BODY):
        # Black knit balaclava, hijab folds & black sweatshirt: keep true warm charcoal/espresso
        # hues and lift knit weave highlights subtly so texture stays visible on #000000
        ridge = max(0.0, local_detail)
        target_lum = clamp(24.0 + lum * 0.72 + ridge * 2.1, 22.0, 96.0)
        sat = 1.05
    else:
        # Skin tones, rosy lips, neck highlights
        target_lum = clamp((lum - 10.0) * 1.14 + 14.0, 24.0, 245.0)
        sat = 1.10

    scale = (target_lum / lum) if lum > 2.0 else 1.0
    if lum <= 2.0:
        # Very dark pure black pixel -> soft warm charcoal so knit fabric isn't invisible
        nr = ng = nb = target_lum
    else:
        nr = clamp(r * scale, 0.0, 255.0)
        ng = clamp(g * scale, 0.0, 255.0)
        nb = clamp(b * scale, 0.0, 255.0)

    avg = (nr + ng + nb) / 3.0
    nr = clamp(avg + (nr - avg) * sat, 0.0, 255.0)
    ng = clamp(avg + (ng - avg) * sat, 0.0, 255.0)
    nb = clamp(avg + (nb - avg) * sat, 0.0, 255.0)

    return int(round(nr)), int(round(ng)), int(round(nb)), target_lum


def quantize_palette(raw_cells: List[Tuple[int, int, int, int, int, int, int, int, int, int, int, int]]) -> Tuple[List[List[int]], List[List[int]]]:
    """
    Quantizes sampled RGB colors into <= 256 natural palette entries (using step-12 RGB
    buckets with exact weighted centroid colors) for fast zero-GC Canvas rendering.
    """
    buckets: Dict[Tuple[int, int, int], List[int]] = {}
    for item in raw_cells:
        cr, cg, cb = item[10], item[11], item[12]
        # Finer color precision on warm skin/lips/eyes, compact step-14 on background/darks
        step = 10 if (cr > 90 or item[4] in (R_EYE_L, R_EYE_R)) else 14
        key = (round(cr / step) * step, round(cg / step) * step, round(cb / step) * step)
        acc = buckets.get(key)
        if acc is None:
            buckets[key] = [cr, cg, cb, 1]
        else:
            acc[0] += cr
            acc[1] += cg
            acc[2] += cb
            acc[3] += 1

    # Sort by frequency so the top 255 buckets cover virtually every nuance
    sorted_items = sorted(buckets.items(), key=lambda kv: kv[1][3], reverse=True)
    if len(sorted_items) > 255:
        sorted_items = sorted_items[:255]

    palette: List[List[int]] = []
    key_to_idx: Dict[Tuple[int, int, int], int] = {}
    for idx, (key, acc) in enumerate(sorted_items):
        cnt = acc[3]
        palette.append([round(acc[0] / cnt), round(acc[1] / cnt), round(acc[2] / cnt)])
        key_to_idx[key] = idx

    def nearest_idx(cr: int, cg: int, cb: int, region: int) -> int:
        step = 10 if (cr > 90 or region in (R_EYE_L, R_EYE_R)) else 14
        key = (round(cr / step) * step, round(cg / step) * step, round(cb / step) * step)
        if key in key_to_idx:
            return key_to_idx[key]
        best_i = 0
        best_d = 1e9
        for i, (pr, pg, pb) in enumerate(palette):
            d = (cr - pr) ** 2 + (cg - pg) ** 2 + (cb - pb) ** 2
            if d < best_d:
                best_d = d
                best_i = i
        return best_i

    packed_cells: List[List[int]] = []
    for item in raw_cells:
        c, r, idx, lum_out, region, hw_i, hs, hz, u_int, v_int, cr, cg, cb = item
        c_idx = nearest_idx(cr, cg, cb, region)
        packed_cells.append([c, r, idx, lum_out, region, hw_i, hs, hz, u_int, v_int, c_idx])

    return palette, packed_cells


def build_portrait(img_path: str, out_js: str, preview_dir: Optional[str] = None) -> None:
    w, h, rgb = load_rgb_image(img_path)
    raw_lum = [[0.299 * r + 0.587 * g + 0.114 * b for (r, g, b) in row] for row in rgb]
    sm_lum = gaussian_blur(raw_lum, w, h, passes=1)
    wide_lum = gaussian_blur(raw_lum, w, h, passes=4)

    raw_cells: List[Tuple[int, int, int, int, int, int, int, int, int, int, int, int, int]] = []
    region_counts = {R_HAIR: 0, R_FACE: 0, R_EYE_L: 0, R_EYE_R: 0, R_BODY: 0, R_BG: 0}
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
            elif point_in_poly(cx, cy, GF_FACE_POLY) or point_in_poly(cx, cy, BF_FACE_POLY):
                region = R_FACE
                eye_uv = None
            elif point_in_poly(cx, cy, GF_HIJAB_POLY):
                region = R_HAIR
                eye_uv = None
            elif point_in_poly(cx, cy, BODY_POLY):
                region = R_BODY
                eye_uv = None
            else:
                region = R_BG
                eye_uv = None

            r_sum = g_sum = b_sum = 0.0
            sm_sum = wide_sum = 0.0
            cnt = 0
            for yy in range(y0, min(h, y1)):
                for xx in range(x0, min(w, x1)):
                    pr, pg, pb = rgb[yy][xx]
                    r_sum += pr
                    g_sum += pg
                    b_sum += pb
                    sm_sum += sm_lum[yy][xx]
                    wide_sum += wide_lum[yy][xx]
                    cnt += 1

            avg_r = r_sum / max(1, cnt)
            avg_g = g_sum / max(1, cnt)
            avg_b = b_sum / max(1, cnt)
            avg_lum_raw = 0.299 * avg_r + 0.587 * avg_g + 0.114 * avg_b
            local_detail = (sm_sum - wide_sum) / max(1, cnt)

            # Reclassify bright road slivers along outer hijab boundary to stationary background
            if region == R_HAIR and avg_lum_raw > 82.0:
                region = R_BG

            cr, cg, cb, eff_lum = enhance_natural_rgb(avg_r, avg_g, avg_b, local_detail, region)

            # Skip ultra-dim background sky gaps so the dark canvas frames naturally
            if region == R_BG and eff_lum < 15.0:
                continue

            # Hair/hijab sway metadata for her flowing veil/drape
            hw = 0.0
            hs = 0
            hz = 0
            is_edge = 0
            if region == R_HAIR:
                d_face = dist_to_poly_edges(cx, cy, GF_FACE_POLY)
                w_dist = min(1.0, d_face / 82.0)
                w_vert = min(1.0, max(0.0, (cy - 20.0) / 260.0))
                hw = max(0.08, min(1.0, 0.25 * w_dist + 0.75 * (w_dist ** 0.65) * (0.35 + 0.65 * w_vert)))
                if cy < 110:
                    hz = 0
                    hs = int((cx - 560) / 36) % 8
                elif cx <= 660:
                    hz = 1
                    hs = int((cx - 550) / 26) % 10
                else:
                    hz = 2 if cy < 320 else 4
                    hs = (10 + int((cx - 820) / 30)) % 16

                outer_c = max(0, c - 2) if cx < 740 else min(COLS - 1, c + 2)
                outer_cx = (outer_c + 0.5) * CELL_W
                if not point_in_poly(outer_cx, cy, GF_HIJAB_POLY) and cy > 30:
                    is_edge = 1

            # Map effective luminance to ASCII ramp density
            if region in (R_EYE_L, R_EYE_R):
                idx = 0 if eff_lum < 14 else min(len(RAMP) - 1, max(1, int((eff_lum / 255.0) ** 0.90 * (len(RAMP) - 1))))
            else:
                idx = min(len(RAMP) - 1, max(1, int((eff_lum / 255.0) ** 0.92 * (len(RAMP) - 1))))

            lum_out = int(clamp(eff_lum, 16.0, 255.0))

            if region in (R_EYE_L, R_EYE_R) and eye_uv is not None:
                u_int = int(round(eye_uv[0] * 100))
                v_int = int(round(eye_uv[1] * 100))
            else:
                u_int = is_edge
                v_int = 0

            raw_cells.append((c, r, idx, lum_out, region, int(round(hw * 100)), hs, hz, u_int, v_int, cr, cg, cb))
            region_counts[region] += 1

            if mask_buf is not None:
                for yy in range(y0, min(h, y0 + 5)):
                    for xx in range(x0, min(w, x0 + 4)):
                        mi = (yy * w + xx) * 3
                        mask_buf[mi], mask_buf[mi + 1], mask_buf[mi + 2] = cr, cg, cb

    palette, packed_cells = quantize_palette(raw_cells)

    # Sample natural eye & eyelid RGB tones directly from her real photo
    lid_samples = []
    sclera_samples = []
    iris_samples = []
    for eye in (EYE_L, EYE_R):
        sx = int(clamp(eye["cx"], 0, w - 1))
        sy = int(clamp(eye["cy"] - eye["ry"] * 1.38, 0, h - 1))
        lr, lg, lb = rgb[sy][sx]
        lr_e, lg_e, lb_e, _ = enhance_natural_rgb(lr, lg, lb, 0.0, R_FACE)
        lid_samples.append([lr_e, lg_e, lb_e])

        # Find brightest sclera pixels inside the open eye corners
        best_sclera = (0.0, 185, 165, 155)
        # Find warm chestnut-brown iris pixels inside the iris ring (excluding pupil/glint)
        iris_cands = []
        for dy in range(-int(eye["ry"]), int(eye["ry"]) + 1):
            for dx in range(-int(eye["rx"]), int(eye["rx"]) + 1):
                px_x = int(clamp(eye["cx"] + dx, 0, w - 1))
                px_y = int(clamp(eye["cy"] + dy, 0, h - 1))
                uv = eye_local_coords(px_x, px_y, eye)
                if uv is None:
                    continue
                pr, pg, pb = rgb[px_y][px_x]
                pl = 0.299 * pr + 0.587 * pg + 0.114 * pb
                u_val, v_val, _ = uv
                if 0.42 <= abs(u_val) <= 0.82 and abs(v_val) < 0.45:
                    if pl > best_sclera[0]:
                        best_sclera = (pl, pr, pg, pb)
                d_ir = math.hypot(px_x - eye["iris_x"], px_y - eye["iris_y"])
                if 4.0 <= d_ir <= 10.0 and 28.0 <= pl <= 105.0:
                    iris_cands.append((pl, pr, pg, pb))

        sr_e, sg_e, sb_e, _ = enhance_natural_rgb(best_sclera[1], best_sclera[2], best_sclera[3], 0.0, R_EYE_L)
        sclera_samples.append([sr_e, sg_e, sb_e])

        if iris_cands:
            iris_cands.sort(key=lambda t: t[0])
            mid = iris_cands[len(iris_cands) // 2]
            ir_e, ig_e, ib_e, _ = enhance_natural_rgb(mid[1], mid[2], mid[3], 0.0, R_EYE_L)
            iris_samples.append([ir_e, ig_e, ib_e])
        else:
            iris_samples.append([74, 46, 38])

    eyelid_rgb = [
        round(sum(s[0] for s in lid_samples) / len(lid_samples)),
        round(sum(s[1] for s in lid_samples) / len(lid_samples)),
        round(sum(s[2] for s in lid_samples) / len(lid_samples)),
    ]
    sclera_rgb = [
        round(sum(s[0] for s in sclera_samples) / len(sclera_samples)),
        round(sum(s[1] for s in sclera_samples) / len(sclera_samples)),
        round(sum(s[2] for s in sclera_samples) / len(sclera_samples)),
    ]
    iris_rgb = [
        round(sum(s[0] for s in iris_samples) / len(iris_samples)),
        round(sum(s[1] for s in iris_samples) / len(iris_samples)),
        round(sum(s[2] for s in iris_samples) / len(iris_samples)),
    ]

    # Append dedicated eye-animation color slots to palette
    lid_shade_indices = []
    for factor in (0.68, 0.86, 1.0, 1.12):
        idx = len(palette)
        palette.append([
            int(clamp(eyelid_rgb[0] * factor, 0, 255)),
            int(clamp(eyelid_rgb[1] * factor, 0, 255)),
            int(clamp(eyelid_rgb[2] * factor, 0, 255)),
        ])
        lid_shade_indices.append(idx)

    eye_palette_indices = {
        "lidShades": lid_shade_indices,
        "lash": len(palette),
        "iris": len(palette) + 1,
        "pupil": len(palette) + 2,
        "sclera": len(palette) + 3,
        "catchlight": len(palette) + 4,
    }
    palette.append([22, 16, 15])          # lash
    palette.append(iris_rgb)              # natural brown iris
    palette.append([18, 12, 11])          # pupil
    palette.append(sclera_rgb)            # natural muted sclera
    palette.append([244, 234, 228])       # warm ivory eye catchlight

    payload = {
        "cols": COLS,
        "rows": ROWS,
        "srcW": SRC_W,
        "srcH": SRC_H,
        "ramp": RAMP,
        "faceCenter": [FACE_CENTER[0] / SRC_W, FACE_CENTER[1] / SRC_H],
        "bounds": {"minX": 0.0, "maxX": 1.0, "minY": 0.0, "maxY": 1.0},
        "eyeColorIdx": eye_palette_indices,
        "palette": palette,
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
        "cells": packed_cells,
    }

    with open(out_js, "w", encoding="utf-8") as f:
        f.write("// Auto-generated full-colour ASCII portrait data\n")
        f.write("window.PORTRAIT_DATA = ")
        json.dump(payload, f, separators=(",", ":"))
        f.write(";\n")

    if mask_buf is not None and preview_dir is not None:
        os.makedirs(preview_dir, exist_ok=True)
        save_ppm_preview(os.path.join(preview_dir, "color_ascii_sample.png"), mask_buf, w, h)

    print(f"Generated {out_js} with {len(packed_cells)} cells and {len(palette)} colors. Regions: {region_counts}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate full-colour ASCII portrait-data.js from portrait.jpeg.")
    parser.add_argument("--image", default=DEFAULT_IMG_PATH, help="Path to source portrait image")
    parser.add_argument("--out", default=DEFAULT_OUT_JS, help="Path to output portrait-data.js")
    parser.add_argument("--preview-dir", default=None, help="Optional directory for color calibration preview PNG")
    args = parser.parse_args()

    build_portrait(args.image, args.out, args.preview_dir)


if __name__ == "__main__":
    main()
