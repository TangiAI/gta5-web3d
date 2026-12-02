#!/usr/bin/env python3
"""
GTA5 Web3D End-to-End Map Pipeline Orchestrator (Resumable & Monitored)
------------------------------------------------------------------------
Stages:
  [1/3] Extract GTA V exterior visuals & Layer-0/Entity native collisions (Gta5Extractor)
  [2/3] Bake Texture-Atlas spatial chunks (LOD0 High/Med/Low + LOD1), InstancedMesh props,
        and compressed native collision chunks (*_col.glb) via gltfpack
  [3/3] Export native GTA V timecycle, weather curves & water quads (gta5_env_native.json)

Features:
  - Defaults to 100% Full Exterior Map of San Andreas (--all, excluding MLO interiors)
  - Optional --bbox "minX,minY,maxX,maxY" for fast regional builds (e.g., Downtown LS)
  - Automatic checkpoint resume (--resume) with 12-byte glTF header integrity validation
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
EXE_SUFFIX = ".exe" if os.name == "nt" else ""
EXTRACTOR_EXE = os.path.join(
    ROOT_DIR, "extractor", "bin", "Release", "net10.0", f"Gta5Extractor{EXE_SUFFIX}"
)
CODEWALKER_CSPROJ = os.path.join(
    ROOT_DIR, "third_party", "CodeWalker", "CodeWalker.Core", "CodeWalker.Core.csproj"
)
RAW_EXPORT_DIR = os.path.join(ROOT_DIR, "pipeline", "raw_export")
OUTPUT_DIR = os.path.join(ROOT_DIR, "output")
CONFIG_TEMPLATE_DIR = os.path.join(ROOT_DIR, "config")
PYTHON_EXE = sys.executable


def print_banner(text, level=1):
    border = "=" * 74 if level == 1 else "-" * 74
    print(f"\n{border}\n  {text}\n{border}", flush=True)


def count_files(directory, suffix):
    if not os.path.exists(directory):
        return 0
    try:
        return sum(1 for f in os.listdir(directory) if f.endswith(suffix))
    except OSError:
        return 0


def resolve_gltfpack(explicit_path=None):
    if explicit_path and os.path.isfile(explicit_path):
        return explicit_path
    local_bin = os.path.join(ROOT_DIR, "tools", f"gltfpack{EXE_SUFFIX}")
    if os.path.isfile(local_bin):
        return local_bin
    in_path = shutil.which("gltfpack")
    if in_path:
        return in_path
    return None


def seed_config_templates(out_dir):
    """Copy editable plain-text config templates into output/config/ if missing."""
    dst_cfg = os.path.join(out_dir, "config")
    os.makedirs(dst_cfg, exist_ok=True)
    for name in ("weather_schedule.txt", "map_landmarks.txt"):
        src = os.path.join(CONFIG_TEMPLATE_DIR, name)
        dst = os.path.join(dst_cfg, name)
        if os.path.isfile(src) and not os.path.exists(dst):
            shutil.copy2(src, dst)


def is_stage1_complete(raw_dir, target_scope):
    """Check if Stage 1 (Visuals + Static/Entity Collisions) already finished for target_scope."""
    ent_path = os.path.join(raw_dir, "entities.json")
    col_bin = os.path.join(raw_dir, "col_static.bin")
    col_man = os.path.join(raw_dir, "col_manifest.json")
    if not (os.path.exists(ent_path) and os.path.exists(col_bin) and os.path.exists(col_man)):
        return False
    if os.path.getsize(col_bin) < 1024:
        return False
    try:
        with open(col_man, "r", encoding="utf-8") as f:
            cm = json.load(f)
        return cm.get("scope") == target_scope
    except Exception:
        return False


def run_step(cmd_args, step_name):
    t0 = time.time()
    print_banner(f"Running: {step_name}", level=2)
    print(f"Command: {' '.join(str(c) for c in cmd_args)}\n", flush=True)

    proc = subprocess.Popen(cmd_args, cwd=ROOT_DIR)
    rc = proc.wait()
    if rc != 0:
        print(f"\n[ERROR] Step '{step_name}' exited with code {rc}!", file=sys.stderr, flush=True)
        print("Tip: Re-run the script with --resume to continue from the last saved checkpoint.", flush=True)
        sys.exit(rc)
    el = time.time() - t0
    print(f"  -> {step_name} completed in {el:.1f}s ({el/60:.1f} mins)\n", flush=True)
    return el


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    parser = argparse.ArgumentParser(description="GTA5 Web3D Map & Environment Resumable Pipeline Runner")
    parser.add_argument(
        "--gtav",
        default=os.environ.get("GTAV_DIR", ""),
        help="Path to legal GTA V installation directory (or set GTAV_DIR env var)",
    )
    parser.add_argument(
        "--bbox",
        default=None,
        help="Optional GTA V BBox (minX,minY,maxX,maxY), e.g. '-2100,-1800,800,-300'; omit for 100%% Full Map",
    )
    parser.add_argument("--all", action="store_true", default=True, help="Extract 100%% Full Exterior Map (default)")
    parser.add_argument("--skip-extract", action="store_true", help="Force skip Stage 1 extraction")
    parser.add_argument("--force-extract", action="store_true", help="Force re-run Stage 1 even if checkpoint exists")
    parser.add_argument("--skip-env", action="store_true", help="Skip Stage 3 native environment/weather export")
    parser.add_argument("--resume", action="store_true", default=True, help="Resume from disk checkpoints (default)")
    parser.add_argument("--no-resume", dest="resume", action="store_false", help="Clean rebuild without resume")
    parser.add_argument("--workers", type=int, default=None, help="Worker processes for Stage 2 baking (default: 4)")
    parser.add_argument("--interactive", action="store_true", help="Prompt interactively for GTA V path / workers")
    parser.add_argument("--gltfpack", default=None, help="Optional path to gltfpack executable")
    parser.add_argument("--max-tex", type=int, default=512, help="Max texture resolution during extraction (default: 512)")
    parser.add_argument("--chunk-size", type=float, default=150.0, help="Spatial chunk size in meters (default: 150.0)")
    parser.add_argument("--instanced-threshold", type=int, default=4, help="Min repetitions for InstancedMesh (default: 4)")
    args = parser.parse_args()

    full_map = False if args.bbox else True
    target_scope = "ALL" if full_map else args.bbox

    # Ensure gltfpack is available
    gltfpack_bin = resolve_gltfpack(args.gltfpack)
    if not gltfpack_bin:
        print("[ERROR] gltfpack executable not found in tools/ or PATH.", file=sys.stderr, flush=True)
        print("Run the setup script first to download official gltfpack v1.3:", file=sys.stderr, flush=True)
        print("  python scripts/setup_tools.py", file=sys.stderr, flush=True)
        sys.exit(1)

    cached_archs = count_files(os.path.join(RAW_EXPORT_DIR, "archetypes", "high"), ".glb")
    cached_tex = count_files(os.path.join(RAW_EXPORT_DIR, "textures"), ".png")
    cached_tiles = count_files(os.path.join(OUTPUT_DIR, "tiles"), ".json")
    cached_cols = count_files(os.path.join(OUTPUT_DIR, "chunks"), "_col.glb")

    print_banner("GTA 5 Web3D 地图自动化构建管线 (支持全岛 / 区域裁剪 · 断点续传)")
    print(f"  当前磁盘已缓存进度 : {cached_archs:,} 个建筑原型 | {cached_tex:,} 张贴图 | {cached_tiles:,} 个已烘焙切块 | {cached_cols:,} 个碰撞切块")
    print(f"  目标构建范围       : {'100% 圣安地列斯全岛室外地图 (--all)' if full_map else f'BBox ({args.bbox})'}")
    print(f"  断点续传模式       : {'已开启 (自动继承已有资产与切块)' if args.resume else '已关闭 (全量重烘)'}")
    print(f"  gltfpack 压缩工具  : {gltfpack_bin}\n", flush=True)

    stage1_done = args.resume and not args.force_extract and is_stage1_complete(RAW_EXPORT_DIR, target_scope)
    need_gtav = (not args.skip_extract and not stage1_done) or (not args.skip_env)

    if need_gtav and not args.gtav:
        if args.interactive or sys.stdin.isatty():
            try:
                args.gtav = input("👉 请输入本地正版 GTA 5 安装目录 (例如 D:\\GTAV): ").strip().strip('"')
            except EOFError:
                args.gtav = ""
        if not args.gtav:
            print("[ERROR] Missing GTA V directory. Pass --gtav <path> or set GTAV_DIR.", file=sys.stderr, flush=True)
            sys.exit(1)

    if need_gtav and not os.path.isdir(args.gtav):
        print(f"[ERROR] GTA V directory not found: {args.gtav}", file=sys.stderr, flush=True)
        sys.exit(1)

    if args.workers is None:
        if args.interactive or sys.stdin.isatty():
            try:
                raw_w = input("👉 请输入并发 Worker 数量 [直接回车默认 4 | 稳妥推荐 2~4 | 高配可输 6~12]: ").strip()
                args.workers = int(raw_w) if raw_w else 4
            except ValueError:
                print("  [提示] 输入非数字，自动使用默认值 4。", flush=True)
                args.workers = 4
            except EOFError:
                args.workers = 4
        else:
            args.workers = 4

    args.workers = max(1, args.workers)
    t_total = time.time()
    print_banner(f"启动全自动构建: Workers = {args.workers} | Scope = {target_scope} | Resume = {args.resume}", level=2)

    # 0. Ensure CodeWalker submodule & C# Extractor are ready
    if need_gtav and not os.path.exists(EXTRACTOR_EXE):
        if not os.path.exists(CODEWALKER_CSPROJ):
            print("[ERROR] Missing third_party/CodeWalker submodule.", file=sys.stderr, flush=True)
            print("Run: git submodule update --init --recursive", file=sys.stderr, flush=True)
            sys.exit(1)
        csproj = os.path.join(ROOT_DIR, "extractor", "Gta5Extractor.csproj")
        run_step(["dotnet", "build", csproj, "-c", "Release"], "[0/3] Building Gta5Extractor (.NET 10)")

    # 1. Stage 1: Visuals & Layer-0 Collisions Extraction
    if args.skip_extract or stage1_done:
        reason = "--skip-extract flag" if args.skip_extract else f"Stage 1 checkpoint for '{target_scope}' already complete on disk"
        print(f"\n>>> [1/3] Skipping Stage 1 Extraction ({reason})\n", flush=True)
    else:
        ext_cmd = [
            EXTRACTOR_EXE,
            "--gtav", args.gtav,
            "--out", RAW_EXPORT_DIR,
            "--max-tex", str(args.max_tex),
            "--with-col",
        ]
        if full_map:
            ext_cmd.append("--all")
        else:
            ext_cmd.extend(["--bbox", args.bbox])
        run_step(ext_cmd, f"[1/3] Extracting GTA5 Visuals & Collisions ({target_scope})")

    # 2. Stage 2: Spatial Atlas Chunks & Native Collisions Baking
    bw_cmd = [
        PYTHON_EXE, "-u", os.path.join(ROOT_DIR, "pipeline", "build_world.py"),
        "--raw", RAW_EXPORT_DIR,
        "--out", OUTPUT_DIR,
        "--gltfpack", gltfpack_bin,
        "--chunk-size", str(args.chunk_size),
        "--instanced-threshold", str(args.instanced_threshold),
        "--workers", str(args.workers),
    ]
    if args.resume:
        bw_cmd.append("--resume")
    run_step(bw_cmd, f"[2/3] Baking Spatial Atlas Chunks & Collisions (workers={args.workers}, resume={args.resume})")

    # Seed editable plain-text configs into output/config/
    seed_config_templates(OUTPUT_DIR)

    # 3. Stage 3: Native Weather, Timecycle & Water Quads
    if args.skip_env:
        print("\n>>> [3/3] Skipping Stage 3 Environment Export (--skip-env)\n", flush=True)
    else:
        env_out = os.path.join(OUTPUT_DIR, "config", "gta5_env_native.json")
        world_idx = os.path.join(OUTPUT_DIR, "world_index.json")
        env_cmd = [
            EXTRACTOR_EXE,
            "--gtav", args.gtav,
            "--env-only",
            "--world-index", world_idx,
            "--env-out", env_out,
        ]
        if full_map:
            env_cmd.append("--all")
        else:
            env_cmd.extend(["--bbox", args.bbox])
        run_step(env_cmd, "[3/3] Exporting Native Weather, Timecycle & Water Config")

    total_el = time.time() - t_total
    final_tiles = count_files(os.path.join(OUTPUT_DIR, "tiles"), ".json")
    final_cols = count_files(os.path.join(OUTPUT_DIR, "chunks"), "_col.glb")
    print_banner(
        f"ALL 3 STAGES COMPLETE in {total_el:.1f}s ({total_el/60:.1f} mins)!\n"
        f"  Total Baked Spatial Chunks : {final_tiles:,}\n"
        f"  Total Collision Chunks     : {final_cols:,}\n"
        f"  Start Web3D Viewer         : python server.py -> http://localhost:8085/"
    )

    if args.interactive and sys.stdin.isatty():
        try:
            ans = input("\n👉 是否立即启动 Web3D 地图阅读器 (http://localhost:8085/)? [Y/n, 直接回车启动]: ").strip().lower()
            if ans not in ("n", "no"):
                subprocess.call([PYTHON_EXE, os.path.join(ROOT_DIR, "server.py")], cwd=ROOT_DIR)
        except (EOFError, KeyboardInterrupt):
            pass


if __name__ == "__main__":
    main()
