import os
import json
import math
import time
import shutil
import argparse
import subprocess
import collections
from concurrent.futures import ProcessPoolExecutor, as_completed

import numpy as np
import trimesh
from scipy.spatial.transform import Rotation as R

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def resolve_gltfpack(explicit_path=None):
    """Resolve gltfpack executable from explicit path, <repo>/tools, or system PATH."""
    if explicit_path and os.path.isfile(explicit_path):
        return explicit_path
    exe_name = "gltfpack.exe" if os.name == "nt" else "gltfpack"
    local_bin = os.path.join(ROOT_DIR, "tools", exe_name)
    if os.path.isfile(local_bin):
        return local_bin
    in_path = shutil.which("gltfpack")
    if in_path:
        return in_path
    raise FileNotFoundError(
        f"gltfpack executable not found (checked {local_bin} and system PATH).\n"
        "Run 'python scripts/setup_tools.py' to download official gltfpack v1.3 automatically."
    )


def _is_valid_glb(path):
    try:
        if not os.path.exists(path):
            return False
        sz = os.path.getsize(path)
        if sz < 20:
            return False
        with open(path, "rb") as f:
            hdr = f.read(12)
        return len(hdr) == 12 and hdr[:4] == b"glTF" and int.from_bytes(hdr[8:12], "little") == sz
    except Exception:
        return False


def _bake_col_chunk_worker(args):
    key, tris_bytes, out_glb, tmp_glb, gltfpack_exe, is_cached = args
    if is_cached and _is_valid_glb(out_glb):
        return key, True, True

    tris = np.frombuffer(tris_bytes, dtype=np.float32).reshape(-1, 3, 3)
    if len(tris) == 0:
        return key, False, False

    verts = tris.reshape(-1, 3)
    faces = np.arange(len(verts), dtype=np.int32).reshape(-1, 3)
    mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    mesh.export(tmp_glb, file_type="glb")

    cmd = [gltfpack_exe, "-i", tmp_glb, "-o", out_glb, "-c", "-vpf", "-mm"]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0 or not _is_valid_glb(out_glb):
        shutil.copy2(tmp_glb, out_glb)
    try:
        os.remove(tmp_glb)
    except OSError:
        pass
    return key, _is_valid_glb(out_glb), False


def build_collision_chunks(
    raw_dir=None,
    out_dir=None,
    gltfpack_exe=None,
    workers=4,
):
    raw_dir = raw_dir or os.path.join(ROOT_DIR, "pipeline", "raw_export")
    out_dir = out_dir or os.path.join(ROOT_DIR, "output")
    gltfpack_exe = resolve_gltfpack(gltfpack_exe)
    t0 = time.time()
    world_index_path = os.path.join(out_dir, "world_index.json")
    entities_json_path = os.path.join(raw_dir, "entities.json")
    col_manifest_path = os.path.join(raw_dir, "col_manifest.json")
    col_static_path = os.path.join(raw_dir, "col_static.bin")
    col_arch_dir = os.path.join(raw_dir, "col_archetypes")

    for p in (world_index_path, entities_json_path, col_manifest_path, col_static_path):
        if not os.path.exists(p):
            raise FileNotFoundError(f"Missing required file: {p}")

    with open(world_index_path, "r", encoding="utf-8") as f:
        world_index = json.load(f)
    with open(col_manifest_path, "r", encoding="utf-8") as f:
        col_manifest = json.load(f)
    with open(entities_json_path, "r", encoding="utf-8") as f:
        raw_data = json.load(f)

    chunk_size = float(world_index.get("chunkSize", 150.0))
    ox, oy, oz = [float(v) for v in world_index["originWeb"]]
    bounds = world_index["bounds"]
    min_gx, max_gx = int(bounds["minGx"]), int(bounds["maxGx"])
    min_gz, max_gz = int(bounds["minGz"]), int(bounds["maxGz"])
    existing_chunks = set(world_index.get("chunks", {}).keys())

    # 1. Load static YBN triangles
    static_tris = np.fromfile(col_static_path, dtype=np.float32)
    if len(static_tris) % 9 != 0:
        static_tris = static_tris[: (len(static_tris) // 9) * 9]
    static_tris = static_tris.reshape(-1, 3, 3).copy()
    if len(static_tris) > 0:
        static_tris[:, :, 0] -= ox
        static_tris[:, :, 1] -= oy
        static_tris[:, :, 2] -= oz
    print(f"[build_col] Static YBN triangles: {len(static_tris):,}", flush=True)

    # 2. Load embedded Drawable.Bound triangles for HD entities with (flags & 4) == 0
    col_archs = col_manifest.get("archetypes", {})
    arch_tris_cache = {}
    for arch_name in col_archs.keys():
        bin_path = os.path.join(col_arch_dir, f"{arch_name}.bin")
        if os.path.exists(bin_path):
            arr = np.fromfile(bin_path, dtype=np.float32)
            n = (len(arr) // 9) * 9
            if n > 0:
                arch_tris_cache[arch_name] = arr[:n].reshape(-1, 3, 3)

    entities = raw_data.get("entities", [])
    ent_tris_chunks = []
    placed_ent_count = 0
    for e in entities:
        lvl = e.get("lodLevel", "")
        if "HD" not in lvl:
            continue
        if (int(e.get("flags", 0)) & 4) != 0:
            continue
        local_tris = arch_tris_cache.get(e["archetype"])
        if local_tris is None:
            continue

        px, py, pz = e["posWeb"]
        rot_mat = R.from_quat(e["rotWeb"]).as_matrix().astype(np.float32)
        scale = np.array(e["scaleWeb"], dtype=np.float32)
        trans = np.array([px - ox, py - oy, pz - oz], dtype=np.float32)

        # Row-vector transform matches (local * scale) @ rot_mat.T + trans
        scaled = local_tris * scale
        world_t = np.einsum("ijk,lk->ijl", scaled, rot_mat) + trans
        ent_tris_chunks.append(world_t.astype(np.float32))
        placed_ent_count += 1

    ent_tris = np.concatenate(ent_tris_chunks, axis=0) if ent_tris_chunks else np.zeros((0, 3, 3), dtype=np.float32)
    print(f"[build_col] Entity Drawable.Bound instances: {placed_ent_count:,} ({len(ent_tris):,} tris)", flush=True)

    all_tris = np.concatenate([static_tris, ent_tris], axis=0) if len(ent_tris) > 0 else static_tris
    if len(all_tris) == 0:
        print("[build_col] Warning: 0 collision triangles found.")
        return

    # 3. Assign each triangle to all 150m chunks it overlaps (with 0.5m pad for seamless borders)
    tri_min_x = np.min(all_tris[:, :, 0], axis=1) - 0.5
    tri_max_x = np.max(all_tris[:, :, 0], axis=1) + 0.5
    tri_min_z = np.min(all_tris[:, :, 2], axis=1) - 0.5
    tri_max_z = np.max(all_tris[:, :, 2], axis=1) + 0.5

    gx0 = np.clip(np.floor(tri_min_x / chunk_size).astype(np.int32), min_gx, max_gx)
    gx1 = np.clip(np.floor(tri_max_x / chunk_size).astype(np.int32), min_gx, max_gx)
    gz0 = np.clip(np.floor(tri_min_z / chunk_size).astype(np.int32), min_gz, max_gz)
    gz1 = np.clip(np.floor(tri_max_z / chunk_size).astype(np.int32), min_gz, max_gz)

    # Filter out triangles completely outside extracted bbox
    in_bounds = (tri_max_x >= min_gx * chunk_size) & (tri_min_x <= (max_gx + 1) * chunk_size) & \
                (tri_max_z >= min_gz * chunk_size) & (tri_min_z <= (max_gz + 1) * chunk_size)
    valid_idx = np.nonzero(in_bounds)[0]

    chunk_buckets = collections.defaultdict(list)
    single_mask = (gx0[valid_idx] == gx1[valid_idx]) & (gz0[valid_idx] == gz1[valid_idx])
    single_idx = valid_idx[single_mask]
    multi_idx = valid_idx[~single_mask]

    # Group single-chunk triangles fast via NumPy sort
    if len(single_idx) > 0:
        packed_key = (gx0[single_idx].astype(np.int64) << 32) | (gz0[single_idx].astype(np.int64) & 0xFFFFFFFF)
        order = np.argsort(packed_key, kind="mergesort")
        sorted_idx = single_idx[order]
        sorted_keys = packed_key[order]
        splits = np.nonzero(np.diff(sorted_keys))[0] + 1
        starts = np.concatenate(([0], splits))
        ends = np.concatenate((splits, [len(sorted_keys)]))
        for s, e_i in zip(starts, ends):
            idx0 = sorted_idx[s]
            key = f"{int(gx0[idx0])}_{int(gz0[idx0])}"
            if key in existing_chunks:
                chunk_buckets[key].append(all_tris[sorted_idx[s:e_i]])

    # Add multi-chunk boundary-spanning triangles to each overlapped chunk
    if len(multi_idx) > 0:
        for i in multi_idx:
            x0, x1 = int(gx0[i]), int(gx1[i])
            z0, z1 = int(gz0[i]), int(gz1[i])
            if (x1 - x0) > 12 or (z1 - z0) > 12:
                continue  # Ignore degenerate full-world outlier triangles
            tri_slice = all_tris[i : i + 1]
            for gx in range(x0, x1 + 1):
                for gz in range(z0, z1 + 1):
                    key = f"{gx}_{gz}"
                    if key in existing_chunks:
                        chunk_buckets[key].append(tri_slice)

    chunks_out = os.path.join(out_dir, "chunks")
    tiles_out = os.path.join(out_dir, "tiles")
    tmp_dir = os.path.join(out_dir, "_tmp_col")
    os.makedirs(chunks_out, exist_ok=True)
    os.makedirs(tmp_dir, exist_ok=True)

    tasks = []
    skipped_count = 0
    chunk_tri_counts = {}
    for key in sorted(existing_chunks):
        parts = chunk_buckets.get(key)
        if not parts:
            continue
        merged = np.concatenate(parts, axis=0) if len(parts) > 1 else parts[0]
        tri_cnt = int(len(merged))
        chunk_tri_counts[key] = tri_cnt
        out_glb = os.path.join(chunks_out, f"{key}_col.glb")

        meta = world_index["chunks"].get(key, {})
        prev_cnt = meta.get("colTris")
        cnt_matches = prev_cnt is not None and prev_cnt == tri_cnt

        if cnt_matches and _is_valid_glb(out_glb):
            tasks.append((key, b"", out_glb, "", gltfpack_exe, True))
            skipped_count += 1
            continue
        tmp_glb = os.path.join(tmp_dir, f"{key}_col_raw.glb")
        tasks.append((key, merged.astype(np.float32).tobytes(), out_glb, tmp_glb, gltfpack_exe, False))

    # Free memory before starting workers
    del chunk_buckets, all_tris
    if "ent_tris" in locals():
        del ent_tris

    print(f"[build_col] Compressing {len(tasks)} collision chunks across {workers} workers (cached: {skipped_count})...", flush=True)
    col_ready = set()
    done = 0
    cached_done = 0
    baked_done = 0
    t_col = time.time()
    t_first_bake = None
    with ProcessPoolExecutor(max_workers=min(workers, max(1, len(tasks)))) as pool:
        futs = [pool.submit(_bake_col_chunk_worker, t) for t in tasks]
        for fut in as_completed(futs):
            done += 1
            key, ok, is_cached = fut.result()
            if ok:
                col_ready.add(key)
            if is_cached:
                cached_done += 1
            else:
                baked_done += 1
                if t_first_bake is None:
                    t_first_bake = time.time()

            pct = (100.0 * done) / max(1, len(tasks))
            bar_len = 24
            filled = int(round(bar_len * done / max(1, len(tasks))))
            bar = "#" * filled + "-" * (bar_len - filled)
            el = time.time() - t_col

            if baked_done > 0 and t_first_bake is not None:
                el_bake = time.time() - t_first_bake
                rate = el_bake / max(1, baked_done)
                rem_tasks = len(tasks) - done
                eta_s = rate * rem_tasks
                eta_str = f"{int(eta_s // 60)}m {int(eta_s % 60):02d}s" if eta_s >= 60 else f"{eta_s:4.1f}s"
            else:
                eta_str = "--"

            tag = "CACHED" if is_cached else "BAKED"
            if not is_cached or done % 25 == 0 or done == len(tasks):
                print(f"  [{bar}] {done}/{len(tasks)} ({pct:5.1f}%) | col={key:<7} [{tag:6}] | baked={baked_done} | el={el:5.1f}s | ETA={eta_str}", flush=True)

    shutil.rmtree(tmp_dir, ignore_errors=True)

    # 4. Patch tiles/*.json and world_index.json incrementally
    for key, meta in world_index["chunks"].items():
        has_col = key in col_ready
        meta["hasCol"] = has_col
        meta["colTris"] = chunk_tri_counts.get(key, 0) if has_col else 0
        tile_path = os.path.join(tiles_out, f"{key}.json")
        if os.path.exists(tile_path):
            with open(tile_path, "r", encoding="utf-8") as tf:
                td = json.load(tf)
            td["colUrl"] = f"chunks/{key}_col.glb" if has_col else None
            with open(tile_path, "w", encoding="utf-8") as tf:
                json.dump(td, tf, ensure_ascii=False)

    with open(world_index_path, "w", encoding="utf-8") as f:
        json.dump(world_index, f, indent=2, ensure_ascii=False)

    print(f"[build_col] DONE in {time.time() - t0:.1f}s! Chunks with native collision: {len(col_ready)}/{len(existing_chunks)}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build compressed native GTA5 YBN/Bound collision chunks")
    parser.add_argument("--raw", default=os.path.join(ROOT_DIR, "pipeline", "raw_export"))
    parser.add_argument("--out", default=os.path.join(ROOT_DIR, "output"))
    parser.add_argument("--gltfpack", default=None, help="Path to gltfpack binary (auto-detected if omitted)")
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()
    build_collision_chunks(args.raw, args.out, args.gltfpack, args.workers)
