# Generates crisp, anti-aliased rebound-mcp icons at every native resolution from medias/icone/icone-1024.png:
#   - interface/icone.svg          (self-contained SVG wrapper for favicon & in-app brand marks)
#   - interface/icone.png          (256x256 PNG favicon & fallback)
#   - medias/icone/icone-tailles.png (multi-size sharpness comparison sheet: 256 down to 16 px)
#   - rust/icone.ico               (10 native Windows DPI sizes: 16, 20, 24, 32, 40, 48, 64, 96, 128, 256)
# Zero external dependencies (pure Python 3 stdlib). Run: python3 scripts/icone.py
import base64
import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
CORNER_RADIUS_RATIO = 0.193


def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else (hi if v > hi else v)


def sd_round_box(px, py, cx, cy, hx, hy, r):
    dx = abs(px - cx) - (hx - r)
    dy = abs(py - cy) - (hy - r)
    ox = dx if dx > 0.0 else 0.0
    oy = dy if dy > 0.0 else 0.0
    outside = math.hypot(ox, oy)
    inside = dx if dx > dy else dy
    if inside > 0.0:
        inside = 0.0
    return outside + inside - r


def decode_png(path):
    """Decode an 8-bit RGBA or RGB PNG file into (width, height, rgba_bytes) using pure stdlib."""
    with open(path, "rb") as f:
        data = f.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"Not a PNG file: {path}"
    pos = 8
    width = height = bit_depth = color_type = 0
    idat_chunks = []
    while pos < len(data):
        length, tag = struct.unpack(">I4s", data[pos : pos + 8])
        chunk_data = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", chunk_data)
            assert bit_depth == 8 and color_type in (2, 6) and comp == 0 and filt == 0 and interlace == 0
        elif tag == b"IDAT":
            idat_chunks.append(chunk_data)
        elif tag == b"IEND":
            break

    raw = zlib.decompress(b"".join(idat_chunks))
    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    recon = bytearray(height * stride)
    src_pos = 0

    for y in range(height):
        ftype = raw[src_pos]
        src_pos += 1
        row_start = y * stride
        prev_start = (y - 1) * stride
        for x in range(stride):
            val = raw[src_pos + x]
            a = recon[row_start + x - bpp] if x >= bpp else 0
            b = recon[prev_start + x] if y > 0 else 0
            c = recon[prev_start + x - bpp] if (y > 0 and x >= bpp) else 0
            if ftype == 0:
                out = val
            elif ftype == 1:
                out = (val + a) & 0xFF
            elif ftype == 2:
                out = (val + b) & 0xFF
            elif ftype == 3:
                out = (val + ((a + b) >> 1)) & 0xFF
            elif ftype == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                out = (val + pr) & 0xFF
            else:
                raise ValueError(f"Unsupported PNG filter {ftype}")
            recon[row_start + x] = out
        src_pos += stride

    if color_type == 6:
        return width, height, bytes(recon)

    rgba = bytearray(width * height * 4)
    si = di = 0
    for _ in range(width * height):
        rgba[di] = recon[si]
        rgba[di + 1] = recon[si + 1]
        rgba[di + 2] = recon[si + 2]
        rgba[di + 3] = 255
        si += 3
        di += 4
    return width, height, bytes(rgba)


def encode_png(width, height, rgba_bytes):
    """Encode raw RGBA8888 bytes into a valid lossless PNG file."""
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba_bytes[y * stride : (y + 1) * stride])

    def chunk(tag, data):
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def lanczos3(x):
    ax = abs(x)
    if ax < 1e-8:
        return 1.0
    if ax >= 3.0:
        return 0.0
    px = math.pi * x
    px3 = px / 3.0
    return (math.sin(px) / px) * (math.sin(px3) / px3)


def resample_icon(src_w, src_h, src_rgba, dst_size):
    """Separable Lanczos-3 downsampler with premultiplied alpha + SDF rounded-corner mask."""
    scale = src_w / float(dst_size)
    radius = 3.0 * scale

    # Precompute horizontal weights
    x_weights = []
    for dx in range(dst_size):
        center = (dx + 0.5) * scale - 0.5
        x0 = max(0, int(math.floor(center - radius)))
        x1 = min(src_w - 1, int(math.ceil(center + radius)))
        ws = []
        wsum = 0.0
        for sx in range(x0, x1 + 1):
            w = lanczos3((sx - center) / scale)
            ws.append((sx, w))
            wsum += w
        x_weights.append([(sx, w / wsum) for sx, w in ws])

    # Horizontal pass (premultiplied RGB + A)
    horiz = [0.0] * (src_h * dst_size * 4)
    for sy in range(src_h):
        row_in = sy * src_w * 4
        row_out = sy * dst_size * 4
        for dx, ws in enumerate(x_weights):
            pr = pg = pb = pa = 0.0
            for sx, w in ws:
                si = row_in + sx * 4
                a = src_rgba[si + 3] / 255.0
                wa = w * a
                pr += src_rgba[si] * wa
                pg += src_rgba[si + 1] * wa
                pb += src_rgba[si + 2] * wa
                pa += wa
            di = row_out + dx * 4
            horiz[di] = pr
            horiz[di + 1] = pg
            horiz[di + 2] = pb
            horiz[di + 3] = pa

    # Vertical pass
    vert = [0.0] * (dst_size * dst_size * 4)
    for dy in range(dst_size):
        center = (dy + 0.5) * scale - 0.5
        y0 = max(0, int(math.floor(center - radius)))
        y1 = min(src_h - 1, int(math.ceil(center + radius)))
        ys = []
        wsum = 0.0
        for sy in range(y0, y1 + 1):
            w = lanczos3((sy - center) / scale)
            ys.append((sy, w))
            wsum += w
        ys = [(sy, w / wsum) for sy, w in ys]

        row_out = dy * dst_size * 4
        for dx in range(dst_size):
            pr = pg = pb = pa = 0.0
            col_off = dx * 4
            for sy, w in ys:
                hi = sy * dst_size * 4 + col_off
                pr += horiz[hi] * w
                pg += horiz[hi + 1] * w
                pb += horiz[hi + 2] * w
                pa += horiz[hi + 3] * w
            di = row_out + col_off
            if pa > 1e-6:
                vert[di] = clamp(pr / pa, 0.0, 255.0)
                vert[di + 1] = clamp(pg / pa, 0.0, 255.0)
                vert[di + 2] = clamp(pb / pa, 0.0, 255.0)
                vert[di + 3] = clamp(pa, 0.0, 1.0)

    # Gentle unsharp micro-contrast on small icons (<= 48px) so fine details remain crisp
    if dst_size <= 48:
        amount = 0.34 if dst_size <= 24 else 0.22
        sharpened = list(vert)
        for y in range(dst_size):
            for x in range(dst_size):
                i = (y * dst_size + x) * 4
                if vert[i + 3] <= 0.05:
                    continue
                for c in range(3):
                    center_v = vert[i + c]
                    acc = 0.0
                    cnt = 0
                    for ny in (max(0, y - 1), y, min(dst_size - 1, y + 1)):
                        for nx in (max(0, x - 1), x, min(dst_size - 1, x + 1)):
                            if nx == x and ny == y:
                                continue
                            ni = (ny * dst_size + nx) * 4
                            if vert[ni + 3] > 0.2:
                                acc += vert[ni + c]
                                cnt += 1
                    if cnt > 0:
                        blur_v = acc / cnt
                        sharpened[i + c] = clamp(center_v + amount * (center_v - blur_v), 0.0, 255.0)
        vert = sharpened

    # Apply exact analytical rounded-rectangle SDF alpha at target resolution
    inv_s = 1.0 / dst_size
    aa = 0.85 * inv_s
    half_ext = 0.5 - 0.5 * inv_s
    out = bytearray(dst_size * dst_size * 4)
    for y in range(dst_size):
        py = (y + 0.5) * inv_s
        for x in range(dst_size):
            px = (x + 0.5) * inv_s
            i = (y * dst_size + x) * 4
            d = sd_round_box(px, py, 0.5, 0.5, half_ext, half_ext, CORNER_RADIUS_RATIO)
            a_mask = clamp(0.5 - d / aa)
            final_a = vert[i + 3] * a_mask
            if final_a <= 0.0:
                out[i] = out[i + 1] = out[i + 2] = out[i + 3] = 0
            else:
                out[i] = int(round(vert[i]))
                out[i + 1] = int(round(vert[i + 1]))
                out[i + 2] = int(round(vert[i + 2]))
                out[i + 3] = int(round(clamp(final_a * 255.0, 0.0, 255.0)))
    return bytes(out)


def encode_ico_bmp_entry(size, rgba_bytes):
    """Encode a 32-bit BGRA DIB + 1-bit AND mask for small ICO entries (<= 40px)."""
    header = struct.pack(
        "<IiiHHIIiiII",
        40,
        size,
        size * 2,
        1,
        32,
        0,
        size * size * 4,
        0,
        0,
        0,
        0,
    )
    xor_mask = bytearray(size * size * 4)
    and_stride = ((size + 31) // 32) * 4
    and_mask = bytearray(and_stride * size)

    for y in range(size):
        src_y = size - 1 - y
        for x in range(size):
            si = (src_y * size + x) * 4
            di = (y * size + x) * 4
            r, g, b, a = rgba_bytes[si], rgba_bytes[si + 1], rgba_bytes[si + 2], rgba_bytes[si + 3]
            xor_mask[di] = b
            xor_mask[di + 1] = g
            xor_mask[di + 2] = r
            xor_mask[di + 3] = a
            if a < 128:
                and_mask[y * and_stride + (x >> 3)] |= 1 << (7 - (x & 7))

    return header + bytes(xor_mask) + bytes(and_mask)


def build_ico(frames):
    """Build a multi-resolution Windows .ico from [(size, rgba_bytes), ...]."""
    payloads = []
    for size, rgba in frames:
        if size >= 48:
            payloads.append((size, encode_png(size, size, rgba)))
        else:
            payloads.append((size, encode_ico_bmp_entry(size, rgba)))

    count = len(payloads)
    header = struct.pack("<HHH", 0, 1, count)
    offset = 6 + count * 16
    dir_entries = bytearray()
    for size, data in payloads:
        w_byte = 0 if size >= 256 else size
        h_byte = 0 if size >= 256 else size
        dir_entries.extend(struct.pack("<BBBBHHII", w_byte, h_byte, 0, 0, 1, 32, len(data), offset))
        offset += len(data)

    return header + bytes(dir_entries) + b"".join(d for _, d in payloads)


def build_contact_sheet(renders):
    """Build medias/icone/icone-tailles.png showing 256px + 64..16px at 1:1 and 4x nearest zoom."""
    w, h = 920, 340
    canvas = bytearray(w * h * 4)
    for i in range(0, len(canvas), 4):
        canvas[i] = 15
        canvas[i + 1] = 23
        canvas[i + 2] = 42
        canvas[i + 3] = 255

    def blit(src, sw, sh, dx, dy, scale=1):
        for sy in range(sh):
            for sx in range(sw):
                si = (sy * sw + sx) * 4
                sr, sg, sb, sa = src[si], src[si + 1], src[si + 2], src[si + 3]
                if sa == 0:
                    continue
                alpha = sa / 255.0
                inv = 1.0 - alpha
                for oy in range(scale):
                    ty = dy + sy * scale + oy
                    if ty < 0 or ty >= h:
                        continue
                    for ox in range(scale):
                        tx = dx + sx * scale + ox
                        if tx < 0 or tx >= w:
                            continue
                        di = (ty * w + tx) * 4
                        canvas[di] = int(sr * alpha + canvas[di] * inv)
                        canvas[di + 1] = int(sg * alpha + canvas[di + 1] * inv)
                        canvas[di + 2] = int(sb * alpha + canvas[di + 2] * inv)

    blit(renders[256], 256, 256, 36, 42, scale=1)

    cx = 340
    for s in [64, 48, 32, 24, 20, 16]:
        blit(renders[s], s, s, cx, 74 - s // 2, scale=1)
        cx += s + 28

    cx = 340
    for s in [32, 24, 20, 16]:
        blit(renders[s], s, s, cx, 160, scale=4)
        cx += s * 4 + 24

    return encode_png(w, h, bytes(canvas))


def build_svg(png_256_bytes):
    b64 = base64.b64encode(png_256_bytes).decode("ascii")
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">\n'
        f'  <image href="data:image/png;base64,{b64}" x="0" y="0" width="256" height="256" preserveAspectRatio="xMidYMid slice"/>\n'
        "</svg>\n"
    )


def main():
    master_path = os.path.join(ROOT, "medias", "icone", "icone-1024.png")
    src_w, src_h, src_rgba = decode_png(master_path)
    renders = {s: resample_icon(src_w, src_h, src_rgba, s) for s in ICO_SIZES}

    with open(os.path.join(ROOT, "medias", "icone", "icone-tailles.png"), "wb") as f:
        f.write(build_contact_sheet(renders))

    png_256 = encode_png(256, 256, renders[256])
    with open(os.path.join(ROOT, "interface", "icone.png"), "wb") as f:
        f.write(png_256)

    with open(os.path.join(ROOT, "interface", "icone.svg"), "w", encoding="utf-8", newline="\n") as f:
        f.write(build_svg(png_256))

    ico_bytes = build_ico([(s, renders[s]) for s in ICO_SIZES])
    ico_path = os.path.join(ROOT, "rust", "icone.ico")
    with open(ico_path, "wb") as f:
        f.write(ico_bytes)

    with open(ico_path, "rb") as f:
        raw = f.read()
    reserved, ico_type, count = struct.unpack("<HHH", raw[:6])
    assert reserved == 0 and ico_type == 1 and count == len(ICO_SIZES), (reserved, ico_type, count)
    sizes_found = []
    for i in range(count):
        wb = raw[6 + i * 16]
        sizes_found.append(256 if wb == 0 else wb)
    assert sizes_found == ICO_SIZES, sizes_found
    print("ok", sizes_found, f"ico={len(ico_bytes)}B", f"png256={len(png_256)}B")


if __name__ == "__main__":
    main()
