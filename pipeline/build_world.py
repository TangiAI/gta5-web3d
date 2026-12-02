import os
import sys
import json
import math
import time
import shutil
import hashlib
import subprocess
import collections
import threading
import argparse
from concurrent.futures import ThreadPoolExecutor, ProcessPoolExecutor, as_completed
import numpy as np
import trimesh
from scipy.spatial.transform import Rotation as R

from atlas_baker import export_atlas_glb
from build_col import build_collision_chunks, resolve_gltfpack

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_WORKER_STATE = {}


def make_transform_matrix(pos, quat, scale):
    """Build 4x4 TRS matrix in Web3D Y-up coordinates."""
    mat = np.eye(4, dtype=np.float64)
    rot_mat = R.from_quat(quat).as_matrix()
    s_mat = np.diag([scale[0], scale[1], scale[2]])
    mat[:3, :3] = rot_mat @ s_mat
    mat[:3, 3] = pos
    return mat


def run_gltfpack(gltfpack_exe, in_glb, out_glb, max_tex=512, tex_quality=6, simplify_ratio=1.0, keep_atlas_attrs=False):
    """Compress GLB with Meshopt geometry compression + WebP textures."""
    os.makedirs(os.path.dirname(out_glb), exist_ok=True)
    cmd = [
        gltfpack_exe,
        "-i", in_glb,
        "-o", out_glb,
        "-c",
        "-vpf",
        "-tw",
        "-tq", str(tex_quality),
    ]
    if max_tex > 0:
        cmd.extend(["-tl", str(max_tex)])
    if keep_atlas_attrs:
        cmd.extend(["-vtf", "-kv", "-km"])
    else:
        cmd.append("-mm")
    if simplify_ratio < 0.99:
        cmd.extend(["-si", f"{simplify_ratio:.2f}"])

    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0 or not os.path.exists(out_glb):
        shutil.copy2(in_glb, out_glb)
        return False
    return True


def _extract_tex_info(geom):
    """Extract (tex_key, pil_img_or_None, alpha_mode, double_sided, base_col) from a trimesh geometry."""
    vis = getattr(geom, "visual", None)
    mat = getattr(vis, "material", None)
    if mat is None:
        return ("solid_default", None, "OPAQUE", False, (192, 192, 198, 255))

    img = getattr(mat, "baseColorTexture", None)
    alpha_mode = getattr(mat, "alphaMode", "OPAQUE") or "OPAQUE"
    double_sided = bool(getattr(mat, "doubleSided", False))
    raw_col = getattr(mat, "baseColorFactor", None)
    base_col = tuple(int(c) for c in raw_col) if raw_col is not None else (255, 255, 255, 255)

    if img is not None:
        try:
            digest = hashlib.md5(img.tobytes()).hexdigest()[:16]
            tkey = f"tex_{img.size[0]}x{img.size[1]}_{digest}"
        except Exception:
            tkey = f"tex_{id(img)}"
    else:
        tkey = f"solid_{base_col[0]}_{base_col[1]}_{base_col[2]}_{base_col[3]}"

    return (tkey, img, alpha_mode, double_sided, base_col)


class TieredArchetypeCache:
    """In-memory cache of High/Med/Low archetype GLBs."""
    def __init__(self, arch_base_dir):
        self.arch_base_dir = arch_base_dir
        self._cache = {}
        self._lock = threading.Lock()

    def get(self, arch, tier="high"):
        if tier == "low":
            candidates = ("low", "med", "high")
        elif tier == "med":
            candidates = ("med", "high")
        else:
            candidates = ("high",)

        for t in candidates:
            path = os.path.join(self.arch_base_dir, t, f"{arch}.glb")
            if not os.path.exists(path):
                legacy = os.path.join(self.arch_base_dir, f"{arch}.glb")
                if t == "high" and os.path.exists(legacy):
                    path = legacy
                else:
                    continue

            key = (arch, t)
            with self._lock:
                if key in self._cache:
                    return self._cache[key], (t == tier)

            loaded = None
            try:
                loaded = trimesh.load(path, force="scene")
                for g in loaded.geometry.values():
                    mat = getattr(getattr(g, "visual", None), "material", None)
                    img = getattr(mat, "baseColorTexture", None)
                    if img is not None:
                        try:
                            img.load()
                        except Exception:
                            mat.baseColorTexture = None
            except Exception:
                loaded = None
            with self._lock:
                if len(self._cache) > 4096:
                    self._cache.clear()
                self._cache[key] = loaded
            return loaded, (t == tier)

        return None, False


def bake_atlas_chunk_glb(chunk_entities, arch_cache, tier, tmp_dir, out_glb, gltfpack_exe, origin_offset,
                         grid_n=8, cell_size=256, pad=8, tex_quality=6, simplify_ratio=1.0):
    """Merge all static entities in a chunk into a Texture-Atlas GLB with minimal Draw Calls."""
    buckets = collections.defaultdict(list)
    ox, oy, oz = origin_offset
    geom_count = 0
    all_native_tier = True

    for ent in chunk_entities:
        arch = ent["archetype"]
        loaded, exact_tier = arch_cache.get(arch, tier=tier)
        if loaded is None:
            continue
        if not exact_tier:
            all_native_tier = False

        px, py, pz = ent["posWeb"]
        pos = [px - ox, py - oy, pz - oz]
        rot = ent["rotWeb"]
        scale = ent.get("scaleWeb", [1.0, 1.0, 1.0])
        xform = make_transform_matrix(pos, rot, scale)

        for node_name in loaded.graph.nodes_geometry:
            node_xform, geom_name = loaded.graph[node_name]
            geom = loaded.geometry[geom_name]
            if geom is None or len(geom.vertices) == 0:
                continue
            try:
                g_copy = geom.copy()
                g_copy.apply_transform(xform @ node_xform)
            except Exception:
                continue
            tkey, img, alpha_mode, double_sided, base_col = _extract_tex_info(g_copy)
            buckets[(alpha_mode, double_sided)].append((g_copy, tkey, img, base_col))
            geom_count += 1

    if geom_count == 0:
        return False

    eff_simplify = 1.0 if all_native_tier else simplify_ratio
    if eff_simplify < 0.99:
        pre_scene = trimesh.Scene()
        by_tkey = collections.defaultdict(list)
        for (am, ds), items in buckets.items():
            for g_copy, tkey, img, base_col in items:
                by_tkey[(am, ds, tkey)].append(g_copy)

        for gi, (_gid, glist) in enumerate(by_tkey.items()):
            merged = glist[0] if len(glist) == 1 else trimesh.util.concatenate(glist)
            pre_scene.add_geometry(merged, node_name=f"pre_{gi}", geom_name=f"pre_{gi}")

        pre_glb = os.path.join(tmp_dir, f"pre_{os.getpid()}_{os.path.basename(out_glb)}")
        sim_glb = os.path.join(tmp_dir, f"sim_{os.getpid()}_{os.path.basename(out_glb)}")
        os.makedirs(tmp_dir, exist_ok=True)
        pre_scene.export(pre_glb, file_type="glb")
        sim_cmd = [gltfpack_exe, "-i", pre_glb, "-o", sim_glb, "-si", f"{eff_simplify:.2f}", "-slb", "-noq", "-km"]
        sres = subprocess.run(sim_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if sres.returncode == 0 and os.path.exists(sim_glb):
            try:
                sim_scene = trimesh.load(sim_glb, force="scene")
                new_buckets = collections.defaultdict(list)
                for node_name in sim_scene.graph.nodes_geometry:
                    _, gname = sim_scene.graph[node_name]
                    sg = sim_scene.geometry[gname]
                    if sg is None or len(sg.vertices) == 0:
                        continue
                    tkey2, img2, am2, ds2, col2 = _extract_tex_info(sg)
                    if img2 is not None:
                        try:
                            img2.load()
                        except Exception:
                            img2 = None
                    new_buckets[(am2, ds2)].append((sg, tkey2, img2, col2))
                if new_buckets:
                    buckets = new_buckets
            except Exception:
                pass
        for p_clean in (pre_glb, sim_glb):
            try:
                if os.path.exists(p_clean):
                    os.remove(p_clean)
            except OSError:
                pass

    batches = [
        {"alpha_mode": am, "double_sided": ds, "geoms": items}
        for (am, ds), items in buckets.items()
    ]

    tmp_glb = os.path.join(tmp_dir, f"atl_{os.getpid()}_{os.path.basename(out_glb)}")
    os.makedirs(tmp_dir, exist_ok=True)
    if not export_atlas_glb(batches, tmp_glb, grid_n=grid_n, cell_size=cell_size, pad=pad):
        return False

    run_gltfpack(
        gltfpack_exe, tmp_glb, out_glb,
        max_tex=0, tex_quality=tex_quality,
        simplify_ratio=1.0, keep_atlas_attrs=True
    )
    try:
        os.remove(tmp_glb)
    except OSError:
        pass
    return os.path.exists(out_glb)


def _init_chunk_worker(arch_dir, chunks_out, tiles_out, tmp_dir, gltfpack_exe, origin_offset):
    _WORKER_STATE["arch_cache"] = TieredArchetypeCache(arch_dir)
    _WORKER_STATE["chunks_out"] = chunks_out
    _WORKER_STATE["tiles_out"] = tiles_out
    _WORKER_STATE["tmp_dir"] = tmp_dir
    _WORKER_STATE["gltfpack_exe"] = gltfpack_exe
    _WORKER_STATE["origin_offset"] = origin_offset


def _is_valid_glb(path):
    """Verify GLB file exists on disk and its 12-byte glTF 2.0 header matches exact file length."""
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


def _worker_process_chunk(task):
    gx, gz, key, static0, static1, inst_list, meta_list, skip_existing = task
    chunks_out = _WORKER_STATE["chunks_out"]
    tiles_out = _WORKER_STATE["tiles_out"]
    tmp_dir = _WORKER_STATE["tmp_dir"]
    gltfpack_exe = _WORKER_STATE["gltfpack_exe"]
    origin_offset = _WORKER_STATE["origin_offset"]
    arch_cache = _WORKER_STATE["arch_cache"]

    tile_json_path = os.path.join(tiles_out, f"{key}.json")
    if skip_existing and os.path.exists(tile_json_path):
        try:
            with open(tile_json_path, "r", encoding="utf-8") as tf:
                td = json.load(tf)
            if "lod0Tiers" in td:
                inst_ok = len(td.get("instanced", [])) == len(inst_list)
                if "staticCount" in td and "lod1Count" in td:
                    counts_ok = inst_ok and td["staticCount"] == len(static0) and td["lod1Count"] == len(static1)
                else:
                    ent_list = td.get("entities", [])
                    counts_ok = (
                        inst_ok
                        and len(ent_list) == min(500, len(meta_list))
                        and (bool(static1) == (td.get("lod1Url") is not None))
                    )

                glbs_ok = True
                for rel_url in td.get("lod0Tiers", {}).values():
                    if not _is_valid_glb(os.path.join(chunks_out, os.path.basename(rel_url))):
                        glbs_ok = False
                        break
                if glbs_ok and td.get("lod1Url"):
                    if not _is_valid_glb(os.path.join(chunks_out, os.path.basename(td["lod1Url"]))):
                        glbs_ok = False

                if counts_ok and glbs_ok:
                    return key, {
                        "gx": gx,
                        "gz": gz,
                        "hasLod0": bool(td.get("lod0Tiers")),
                        "hasLod1": td.get("lod1Url") is not None,
                        "instancedCount": len(td.get("instanced", [])),
                        "staticCount": len(static0),
                    }, True
        except Exception:
            pass

    lod0_tiers = {}
    lod1_url = None

    if static0:
        p_high = os.path.join(chunks_out, f"{key}_lod0_high.glb")
        if bake_atlas_chunk_glb(static0, arch_cache, "high", tmp_dir, p_high, gltfpack_exe, origin_offset,
                                grid_n=8, cell_size=256, pad=8, tex_quality=6, simplify_ratio=1.0):
            lod0_tiers["high"] = f"chunks/{key}_lod0_high.glb"

        p_med = os.path.join(chunks_out, f"{key}_lod0_med.glb")
        if bake_atlas_chunk_glb(static0, arch_cache, "med", tmp_dir, p_med, gltfpack_exe, origin_offset,
                                grid_n=8, cell_size=192, pad=6, tex_quality=6, simplify_ratio=0.55):
            lod0_tiers["med"] = f"chunks/{key}_lod0_med.glb"

        p_low = os.path.join(chunks_out, f"{key}_lod0_low.glb")
        if bake_atlas_chunk_glb(static0, arch_cache, "low", tmp_dir, p_low, gltfpack_exe, origin_offset,
                                grid_n=12, cell_size=128, pad=4, tex_quality=6, simplify_ratio=0.35):
            lod0_tiers["low"] = f"chunks/{key}_lod0_low.glb"

    if static1:
        p_lod1 = os.path.join(chunks_out, f"{key}_lod1.glb")
        if bake_atlas_chunk_glb(static1, arch_cache, "low", tmp_dir, p_lod1, gltfpack_exe, origin_offset,
                                grid_n=16, cell_size=64, pad=2, tex_quality=6, simplify_ratio=0.45):
            lod1_url = f"chunks/{key}_lod1.glb"

    if not lod0_tiers and not lod1_url and not inst_list:
        return key, None, False

    tile_data = {
        "gx": gx,
        "gz": gz,
        "staticCount": len(static0),
        "lod1Count": len(static1),
        "lod0Url": lod0_tiers.get("high"),
        "lod0Tiers": lod0_tiers,
        "lod1Url": lod1_url,
        "instanced": inst_list,
        "entities": meta_list[:500],
    }
    tmp_json_path = f"{tile_json_path}.{os.getpid()}.tmp"
    with open(tmp_json_path, "w", encoding="utf-8") as f:
        json.dump(tile_data, f, ensure_ascii=False)
    os.replace(tmp_json_path, tile_json_path)

    return key, {
        "gx": gx,
        "gz": gz,
        "hasLod0": bool(lod0_tiers),
        "hasLod1": lod1_url is not None,
        "instancedCount": len(inst_list),
        "staticCount": len(static0),
    }, False


def build_landmarks(entities, origin_offset):
    """Generate preset teleport landmarks inside the extracted map bounds."""
    ox, oy, oz = origin_offset
    xs = [e["posWeb"][0] - ox for e in entities]
    zs = [e["posWeb"][2] - oz for e in entities]
    min_x, max_x = min(xs), max(xs)
    min_z, max_z = min(zs), max(zs)

    candidates = [
        ("洛圣都国际机场 (LSIA)", [-1050.0, 55.0, 2850.0], [-1050.0, 14.0, 3100.0]),
        ("洛圣都南港巨型码头", [150.0, 70.0, 2680.0], [150.0, 14.0, 2550.0]),
        ("圣莫尼卡码头", [-1840.0, 88.0, 1270.0], [-1675.0, 12.0, 1100.0]),
        ("威尼斯海滩", [-1350.0, 65.0, 1360.0], [-1200.0, 10.0, 1200.0]),
        ("小首尔广场", [-820.0, 75.0, 1100.0], [-680.0, 20.0, 950.0]),
        ("中心高架高速", [-580.0, 95.0, 1320.0], [-420.0, 20.0, 1180.0]),
        ("Maze Bank 市中心", [-260.0, 170.0, 950.0], [-75.0, 70.0, 780.0]),
        ("东洛圣都立交", [480.0, 110.0, 900.0], [640.0, 25.0, 760.0]),
        ("伽利略天文台", [-430.0, 360.0, -1120.0], [-430.0, 325.0, -1120.0]),
        ("好麦坞标志 (Vinewood)", [710.0, 380.0, -1180.0], [710.0, 345.0, -1180.0]),
        ("风力发电场峡谷", [2050.0, 240.0, -1950.0], [2050.0, 160.0, -1950.0]),
        ("塞诺拉大沙漠机场", [1750.0, 120.0, -3250.0], [1750.0, 42.0, -3250.0]),
        ("桑库多军事基地", [-2150.0, 95.0, -3120.0], [-2150.0, 32.0, -3250.0]),
        ("阿拉莫海与葡萄籽镇", [1680.0, 95.0, -4750.0], [1680.0, 40.0, -4900.0]),
        ("乞力耶德山顶峰", [450.0, 825.0, -5520.0], [495.0, 795.0, -5590.0]),
        ("佩立托湾海滨小镇", [-260.0, 85.0, -6180.0], [-260.0, 32.0, -6320.0]),
        ("全岛高空全景", [ox, 1100.0, oz + 1200.0], [ox, 45.0, oz]),
    ]

    landmarks = []
    for name, (wx, wy, wz), (tx, ty, tz) in candidates:
        lx = round(wx - ox, 1)
        ly = round(wy - oy, 1)
        lz = round(wz - oz, 1)
        if (min_x - 350) <= lx <= (max_x + 350) and (min_z - 350) <= lz <= (max_z + 350):
            landmarks.append({
                "name": name,
                "pos": [lx, ly, lz],
                "target": [round(tx - ox, 1), round(ty - oy, 1), round(tz - oz, 1)],
            })
    if not landmarks:
        landmarks.append({"name": "区域中心", "pos": [0, 110, 160], "target": [0, 12, 0]})
    return landmarks


def build_world(raw_dir, out_dir, gltfpack_exe, chunk_size=150.0, instanced_threshold=4, max_prop_kb=180, workers=16, resume=False, only_chunk=None):
    t0 = time.time()
    entities_json = os.path.join(raw_dir, "entities.json")
    arch_dir = os.path.join(raw_dir, "archetypes")
    if not os.path.exists(entities_json):
        raise FileNotFoundError(f"Missing {entities_json}")

    with open(entities_json, "r", encoding="utf-8") as f:
        raw_data = json.load(f)

    entities = raw_data.get("entities", [])
    print(f"[build_world] Loaded {len(entities)} entities from {entities_json}", flush=True)
    if not entities:
        print("[build_world] No entities to process.")
        return

    xs = [e["posWeb"][0] for e in entities]
    zs = [e["posWeb"][2] for e in entities]
    ox = round((min(xs) + max(xs)) * 0.5, 3)
    oy = 0.0
    oz = round((min(zs) + max(zs)) * 0.5, 3)
    origin_offset = (ox, oy, oz)

    if resume and os.path.exists(os.path.join(out_dir, "world_index.json")):
        try:
            with open(os.path.join(out_dir, "world_index.json"), "r", encoding="utf-8") as wf:
                old_wi = json.load(wf)
            if "originWeb" in old_wi:
                old_ox, old_oy, old_oz = [float(v) for v in old_wi["originWeb"]]
                origin_offset = (old_ox, old_oy, old_oz)
                ox, oy, oz = old_ox, old_oy, old_oz
                print(f"[build_world] Preserved existing originWeb from world_index.json: {origin_offset}", flush=True)
        except Exception as ex:
            print(f"[build_world] Warning reading existing originWeb: {ex}", flush=True)

    print(f"[build_world] Origin offset (Web3D): {origin_offset}", flush=True)

    skip_tokens = (
        "blocker", "_proxy", "occl", "_uw_",
        "lod_emissive", "_em_slod", "_emissive_slod", "emissive_slod",
        "_dummy", "_shd", "_shdw", "_shadow", "reflpr",
        "slod2", "slod3", "slod4",
    )
    lod0_entities = []
    lod1_entities = []
    skipped_proxies = 0
    for e in entities:
        arch = e["archetype"]
        if any(tok in arch for tok in skip_tokens):
            skipped_proxies += 1
            continue
        lvl = e.get("lodLevel", "")
        if lvl in ("LODTYPES_DEPTH_SLOD2", "LODTYPES_DEPTH_SLOD3", "LODTYPES_DEPTH_SLOD4"):
            skipped_proxies += 1
            continue
        if lvl in ("LODTYPES_DEPTH_LOD", "LODTYPES_DEPTH_SLOD1"):
            lod1_entities.append(e)
        else:
            lod0_entities.append(e)

    print(f"[build_world] LOD0: {len(lod0_entities)}, LOD1: {len(lod1_entities)}, Skipped proxies/SLOD2+: {skipped_proxies}", flush=True)

    arch_counts = collections.Counter(e["archetype"] for e in lod0_entities)
    instanced_archs = set()
    for arch, count in arch_counts.items():
        if count >= instanced_threshold:
            glb_path = os.path.join(arch_dir, "high", f"{arch}.glb")
            if not os.path.exists(glb_path):
                glb_path = os.path.join(arch_dir, f"{arch}.glb")
            if os.path.exists(glb_path) and (os.path.getsize(glb_path) / 1024.0) <= max_prop_kb:
                instanced_archs.add(arch)

    print(f"[build_world] Identified {len(instanced_archs)} instanced prop archetypes.", flush=True)

    chunks_out = os.path.join(out_dir, "chunks")
    props_out = os.path.join(out_dir, "props")
    tiles_out = os.path.join(out_dir, "tiles")
    tmp_dir = os.path.join(out_dir, "_tmp")
    for d in (chunks_out, props_out, tiles_out, tmp_dir):
        if not resume and os.path.exists(d):
            shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d, exist_ok=True)

    props_manifest = {}
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {}
        for arch in sorted(instanced_archs):
            src = os.path.join(arch_dir, "high", f"{arch}.glb")
            if not os.path.exists(src):
                src = os.path.join(arch_dir, f"{arch}.glb")
            dst = os.path.join(props_out, f"{arch}.glb")
            if resume and os.path.exists(dst):
                props_manifest[arch] = {
                    "url": f"props/{arch}.glb",
                    "count": arch_counts[arch],
                }
                continue
            futs[pool.submit(run_gltfpack, gltfpack_exe, src, dst, 256, 6, 1.0, False)] = arch
        for fut in as_completed(futs):
            arch = futs[fut]
            fut.result()
            props_manifest[arch] = {
                "url": f"props/{arch}.glb",
                "count": arch_counts[arch],
            }

    chunk_lod0_static = collections.defaultdict(list)
    chunk_lod0_instanced = collections.defaultdict(list)
    chunk_lod1_static = collections.defaultdict(list)
    chunk_meta = collections.defaultdict(list)
    all_chunk_keys = set()

    for e in lod0_entities:
        wx = e["posWeb"][0] - ox
        wy = e["posWeb"][1] - oy
        wz = e["posWeb"][2] - oz
        gx = int(math.floor(wx / chunk_size))
        gz = int(math.floor(wz / chunk_size))
        key = f"{gx}_{gz}"
        all_chunk_keys.add((gx, gz, key))

        chunk_meta[key].append({
            "arch": e["archetype"],
            "ymap": e["ymap"],
            "lod": e["lodLevel"],
            "pos": [round(wx, 2), round(wy, 2), round(wz, 2)],
            "posGta": e["posGta"],
        })

        if e["archetype"] in instanced_archs:
            chunk_lod0_instanced[key].append({
                "arch": e["archetype"],
                "pos": [round(wx, 4), round(wy, 4), round(wz, 4)],
                "rot": e["rotWeb"],
                "scale": e.get("scaleWeb", [1.0, 1.0, 1.0]),
            })
        else:
            chunk_lod0_static[key].append(e)

    for e in lod1_entities:
        wx = e["posWeb"][0] - ox
        wz = e["posWeb"][2] - oz
        gx = int(math.floor(wx / chunk_size))
        gz = int(math.floor(wz / chunk_size))
        key = f"{gx}_{gz}"
        all_chunk_keys.add((gx, gz, key))
        chunk_lod1_static[key].append(e)

    sorted_keys = sorted(all_chunk_keys, key=lambda x: (x[0], x[1]))
    total_chunks = len(sorted_keys)
    world_chunks = {}

    tasks = []
    for gx, gz, key in sorted_keys:
        skip_existing = (key != only_chunk) if only_chunk else resume
        tasks.append((
            gx, gz, key,
            chunk_lod0_static.get(key, []),
            chunk_lod1_static.get(key, []),
            chunk_lod0_instanced.get(key, []),
            chunk_meta.get(key, []),
            skip_existing,
        ))

    # Multi-process execution eliminates Python GIL bottleneck across all CPU cores
    done = 0
    cached_count = 0
    baked_count = 0
    t_pool = time.time()
    t_first_bake = None
    eff_workers = min(workers, max(1, len(tasks)))
    print(f"[build_world] Processing {total_chunks} spatial chunks with {eff_workers} workers (resume={resume})...", flush=True)
    with ProcessPoolExecutor(
        max_workers=eff_workers,
        initializer=_init_chunk_worker,
        initargs=(arch_dir, chunks_out, tiles_out, tmp_dir, gltfpack_exe, origin_offset),
    ) as pool:
        futs = [pool.submit(_worker_process_chunk, t) for t in tasks]
        for fut in as_completed(futs):
            done += 1
            res = fut.result()
            cur_key = "empty"
            is_cached = False
            if res is not None:
                key, meta, is_cached = res
                cur_key = key
                if meta is not None:
                    world_chunks[key] = meta

            if is_cached:
                cached_count += 1
            else:
                baked_count += 1
                if t_first_bake is None:
                    t_first_bake = time.time()

            pct = (100.0 * done) / max(1, total_chunks)
            bar_len = 24
            filled = int(round(bar_len * done / max(1, total_chunks)))
            bar = "#" * filled + "-" * (bar_len - filled)
            el = time.time() - t_pool

            if baked_count > 0 and t_first_bake is not None:
                el_bake = time.time() - t_first_bake
                rate = el_bake / max(1, baked_count)
                rem_tasks = total_chunks - done
                eta_s = rate * rem_tasks
                eta_str = f"{int(eta_s // 60)}m {int(eta_s % 60):02d}s" if eta_s >= 60 else f"{eta_s:4.1f}s"
            else:
                eta_str = "--"

            tag = "CACHED" if is_cached else "BAKED"
            if not is_cached or done % 25 == 0 or done == total_chunks:
                print(f"  [{bar}] {done}/{total_chunks} ({pct:5.1f}%) | chunk={cur_key:<7} [{tag:6}] | baked={baked_count} | el={el:5.1f}s | ETA={eta_str}", flush=True)

    shutil.rmtree(tmp_dir, ignore_errors=True)

    gxs = [v["gx"] for v in world_chunks.values()]
    gzs = [v["gz"] for v in world_chunks.values()]
    world_index = {
        "version": 3,
        "chunkSize": chunk_size,
        "originWeb": [ox, oy, oz],
        "bounds": {
            "minGx": min(gxs) if gxs else 0,
            "maxGx": max(gxs) if gxs else 0,
            "minGz": min(gzs) if gzs else 0,
            "maxGz": max(gzs) if gzs else 0,
        },
        "totalChunks": len(world_chunks),
        "totalEntities": len(entities),
        "tiers": ["high", "med", "low"],
        "landmarks": build_landmarks(entities, origin_offset),
        "props": props_manifest,
        "chunks": world_chunks,
    }
    with open(os.path.join(out_dir, "world_index.json"), "w", encoding="utf-8") as f:
        json.dump(world_index, f, indent=2, ensure_ascii=False)

    print(f"[build_world] DONE in {time.time() - t0:.1f}s! Chunks: {len(world_chunks)}, Props: {len(props_manifest)}", flush=True)

    if os.path.exists(os.path.join(raw_dir, "col_manifest.json")):
        build_collision_chunks(raw_dir=raw_dir, out_dir=out_dir, gltfpack_exe=gltfpack_exe, workers=workers)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="GTA5 Web3D Atlas Chunk Baker & Multi-Tier Indexer")
    parser.add_argument("--raw", default=os.path.join(ROOT_DIR, "pipeline", "raw_export"))
    parser.add_argument("--out", default=os.path.join(ROOT_DIR, "output"))
    parser.add_argument("--gltfpack", default=None, help="Path to gltfpack binary (auto-detected if omitted)")
    parser.add_argument("--chunk-size", type=float, default=150.0)
    parser.add_argument("--instanced-threshold", type=int, default=4)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--only-chunk", default=None)
    parser.add_argument("--col-only", action="store_true")
    args = parser.parse_args()

    gltfpack_bin = resolve_gltfpack(args.gltfpack)

    if args.col_only:
        build_collision_chunks(
            raw_dir=args.raw,
            out_dir=args.out,
            gltfpack_exe=gltfpack_bin,
            workers=args.workers,
        )
    else:
        build_world(
            raw_dir=args.raw,
            out_dir=args.out,
            gltfpack_exe=gltfpack_bin,
            chunk_size=args.chunk_size,
            instanced_threshold=args.instanced_threshold,
            workers=args.workers,
            resume=args.resume or bool(args.only_chunk),
            only_chunk=args.only_chunk,
        )
