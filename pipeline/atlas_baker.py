import os
import json
import struct
import io
import collections
import numpy as np
from PIL import Image


def _wrap_pad_tile(pil_img, inner_size=240, pad=8, fast=False):
    """Resize image to inner_size x inner_size and add seamless periodic wrap padding."""
    resample = Image.Resampling.BILINEAR if fast else Image.Resampling.LANCZOS
    rgba = pil_img.convert("RGBA").resize((inner_size, inner_size), resample)
    arr = np.asarray(rgba, dtype=np.uint8)
    # Periodic wrap padding along both axes so fract() + bilinear + mipmaps never bleed
    padded = np.pad(arr, ((pad, pad), (pad, pad), (0, 0)), mode="wrap")
    return Image.fromarray(padded, mode="RGBA")


def build_atlas_image(pil_images, grid_n=8, cell_size=256, pad=8, fast=False):
    """Pack up to grid_n*grid_n PIL images into a single square RGBA atlas."""
    atlas_size = grid_n * cell_size
    inner_size = cell_size - 2 * pad
    atlas = Image.new("RGBA", (atlas_size, atlas_size), (192, 192, 198, 255))

    slots = {}
    for idx, (key, img) in enumerate(pil_images):
        col = idx % grid_n
        row = idx // grid_n
        tile = _wrap_pad_tile(img, inner_size=inner_size, pad=pad, fast=fast)
        atlas.paste(tile, (col * cell_size, row * cell_size))
        slots[key] = (col / float(grid_n), row / float(grid_n))

    buf = io.BytesIO()
    atlas.save(buf, format="PNG", compress_level=1)
    return buf.getvalue(), slots


def _pad4(data: bytes, fill: bytes = b"\x00") -> bytes:
    rem = len(data) % 4
    if rem:
        return data + fill * (4 - rem)
    return data


def export_atlas_glb(batches, out_glb_path, grid_n=8, cell_size=256, pad=8):
    """
    batches: list of dicts:
      {
        "alpha_mode": "OPAQUE" | "MASK" | "BLEND",
        "double_sided": bool,
        "geoms": [(trimesh_geom, tex_key, pil_img_or_None, base_color_rgba)]
      }
    Exports a GLB 2.0 with:
      - Atlas-merged OPAQUE / MASK batches using TEXCOORD_0 + TEXCOORD_1 (atlas slot offset)
        and material name "__ATLAS_8x8__"
      - Standard materials for BLEND (or if > grid_n^2 textures overflow into a second atlas page)
    """
    bin_chunks = bytearray()
    buffer_views = []
    accessors = []
    images = []
    textures = []
    materials = []
    meshes = []
    nodes = []

    def append_buf(raw_bytes: bytes, target=None):
        offset = len(bin_chunks)
        bin_chunks.extend(_pad4(raw_bytes))
        bv = {"buffer": 0, "byteOffset": offset, "byteLength": len(raw_bytes)}
        if target is not None:
            bv["target"] = target
        bv_idx = len(buffer_views)
        buffer_views.append(bv)
        return bv_idx

    def add_accessor(bv_idx, comp_type, count, acc_type, min_v=None, max_v=None, normalized=False):
        acc = {
            "bufferView": bv_idx,
            "componentType": comp_type,
            "count": int(count),
            "type": acc_type,
        }
        if normalized:
            acc["normalized"] = True
        if min_v is not None:
            acc["min"] = min_v
        if max_v is not None:
            acc["max"] = max_v
        idx = len(accessors)
        accessors.append(acc)
        return idx

    def add_png_image(png_bytes: bytes):
        bv_idx = append_buf(png_bytes)
        img_idx = len(images)
        images.append({"bufferView": bv_idx, "mimeType": "image/png"})
        tex_idx = len(textures)
        textures.append({"source": img_idx})
        return tex_idx

    cap = grid_n * grid_n
    mesh_counter = 0

    for batch in batches:
        alpha_mode = batch["alpha_mode"]
        double_sided = batch["double_sided"]
        items = batch["geoms"]
        if not items:
            continue

        # Collect unique textures in this batch (solid color uses a 4x4 dummy slot)
        tex_map = collections.OrderedDict()
        for _geom, tkey, pil_img, base_col in items:
            if tkey not in tex_map:
                if pil_img is None:
                    r, g, b, a = base_col
                    pil_img = Image.new("RGBA", (16, 16), (int(r), int(g), int(b), int(a)))
                tex_map[tkey] = pil_img

        # Partition textures into pages of <= cap, shrinking grid_n per page to avoid huge empty atlases
        tex_items = list(tex_map.items())
        for page_start in range(0, len(tex_items), cap):
            page_tex = tex_items[page_start:page_start + cap]
            n_tex = len(page_tex)
            eff_grid_n = grid_n
            for cand in (2, 4, 6, 8, 12, 16):
                if cand >= grid_n:
                    eff_grid_n = grid_n
                    break
                if n_tex <= cand * cand:
                    eff_grid_n = cand
                    break

            page_keys = set(k for k, _ in page_tex)
            page_geoms = [it for it in items if it[1] in page_keys]
            if not page_geoms:
                continue

            atlas_png, slots = build_atlas_image(page_tex, grid_n=eff_grid_n, cell_size=cell_size, pad=pad, fast=(cell_size <= 128))
            tex_idx = add_png_image(atlas_png)

            mat_idx = len(materials)
            mat_def = {
                "name": f"__ATLAS_{eff_grid_n}x{eff_grid_n}__",
                "doubleSided": bool(double_sided),
                "alphaMode": alpha_mode,
                "pbrMetallicRoughness": {
                    "baseColorTexture": {"index": tex_idx},
                    "metallicFactor": 0.05,
                    "roughnessFactor": 0.90,
                },
            }
            if alpha_mode == "MASK":
                mat_def["alphaCutoff"] = 0.5
            materials.append(mat_def)

            # Merge all vertex arrays for this atlas page
            pos_list, norm_list, uv0_list, uv1_list, col_list, idx_list = [], [], [], [], [], []
            v_cursor = 0
            any_vc = False

            for geom, tkey, _img, _col in page_geoms:
                verts = np.asarray(geom.vertices, dtype=np.float32)
                faces = np.asarray(geom.faces, dtype=np.uint32).reshape(-1)
                n_verts = len(verts)
                if n_verts == 0 or len(faces) == 0:
                    continue

                norms = np.asarray(geom.vertex_normals, dtype=np.float32)
                if norms.shape != (n_verts, 3):
                    norms = np.tile(np.array([[0.0, 1.0, 0.0]], dtype=np.float32), (n_verts, 1))

                vis = getattr(geom, "visual", None)
                uv = getattr(vis, "uv", None)
                if uv is not None and len(uv) == n_verts:
                    uv0 = np.asarray(uv, dtype=np.float32)
                    uv0 = np.column_stack([uv0[:, 0], 1.0 - uv0[:, 1]]).astype(np.float32)
                else:
                    uv0 = np.zeros((n_verts, 2), dtype=np.float32)

                sx, sy = slots[tkey]
                uv1 = np.tile(np.array([[sx, sy]], dtype=np.float32), (n_verts, 1))

                vc = getattr(vis, "vertex_colors", None)
                if vc is not None and len(vc) == n_verts:
                    any_vc = True
                    col = np.asarray(vc, dtype=np.uint8)[:, :4]
                else:
                    col = np.full((n_verts, 4), 255, dtype=np.uint8)

                pos_list.append(verts)
                norm_list.append(norms)
                uv0_list.append(uv0)
                uv1_list.append(uv1)
                col_list.append(col)
                idx_list.append(faces + v_cursor)
                v_cursor += n_verts

            if v_cursor == 0:
                continue

            pos_arr = np.ascontiguousarray(np.vstack(pos_list), dtype=np.float32)
            norm_arr = np.ascontiguousarray(np.vstack(norm_list), dtype=np.float32)
            uv0_arr = np.ascontiguousarray(np.vstack(uv0_list), dtype=np.float32)
            uv1_arr = np.ascontiguousarray(np.vstack(uv1_list), dtype=np.float32)
            idx_arr = np.ascontiguousarray(np.concatenate(idx_list), dtype=np.uint32)

            pmin = pos_arr.min(axis=0).tolist()
            pmax = pos_arr.max(axis=0).tolist()

            bv_pos = append_buf(pos_arr.tobytes(), 34962)
            bv_norm = append_buf(norm_arr.tobytes(), 34962)
            bv_uv0 = append_buf(uv0_arr.tobytes(), 34962)
            bv_uv1 = append_buf(uv1_arr.tobytes(), 34962)
            bv_idx = append_buf(idx_arr.tobytes(), 34963)

            acc_pos = add_accessor(bv_pos, 5126, v_cursor, "VEC3", pmin, pmax)
            acc_norm = add_accessor(bv_norm, 5126, v_cursor, "VEC3")
            acc_uv0 = add_accessor(bv_uv0, 5126, v_cursor, "VEC2")
            acc_uv1 = add_accessor(bv_uv1, 5126, v_cursor, "VEC2")
            acc_idx = add_accessor(bv_idx, 5125, len(idx_arr), "SCALAR")

            attrs = {
                "POSITION": acc_pos,
                "NORMAL": acc_norm,
                "TEXCOORD_0": acc_uv0,
                "TEXCOORD_1": acc_uv1,
            }
            if any_vc:
                col_arr = np.ascontiguousarray(np.vstack(col_list), dtype=np.uint8)
                bv_col = append_buf(col_arr.tobytes(), 34962)
                attrs["COLOR_0"] = add_accessor(bv_col, 5121, v_cursor, "VEC4", normalized=True)

            mesh_idx = len(meshes)
            meshes.append({
                "name": f"atlas_mesh_{mesh_counter}",
                "primitives": [{
                    "attributes": attrs,
                    "indices": acc_idx,
                    "material": mat_idx,
                }],
            })
            nodes.append({"name": f"atlas_node_{mesh_counter}", "mesh": mesh_idx})
            mesh_counter += 1

    if not meshes:
        return False

    gltf_json = {
        "asset": {"version": "2.0", "generator": "GTA5Web3D_AtlasBaker"},
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": materials,
        "textures": textures,
        "images": images,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_chunks)}],
    }

    json_bytes = _pad4(json.dumps(gltf_json, separators=(",", ":")).encode("utf-8"), b" ")
    bin_bytes = _pad4(bytes(bin_chunks), b"\x00")
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)

    os.makedirs(os.path.dirname(out_glb_path), exist_ok=True)
    with open(out_glb_path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total_len))
        f.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        f.write(json_bytes)
        f.write(struct.pack("<II", len(bin_bytes), 0x004E4942))
        f.write(bin_bytes)
    return True
