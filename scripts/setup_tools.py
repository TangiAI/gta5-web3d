#!/usr/bin/env python3
"""
Bootstrap external tools & submodules for GTA5 Web3D:
  1. Verifies third_party/CodeWalker git submodule (optional --init-submodule).
  2. Downloads official gltfpack v1.3 binary from zeux/meshoptimizer GitHub Releases
     into ./tools/gltfpack(.exe) so no prebuilt binaries need to live in Git.
"""

import argparse
import io
import os
import platform
import stat
import subprocess
import sys
import urllib.request
import zipfile

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS_DIR = os.path.join(ROOT_DIR, "tools")
CODEWALKER_CSPROJ = os.path.join(
    ROOT_DIR, "third_party", "CodeWalker", "CodeWalker.Core", "CodeWalker.Core.csproj"
)

GLTFPACK_VERSION = "v1.3"
RELEASE_ASSETS = {
    "windows": f"https://github.com/zeux/meshoptimizer/releases/download/{GLTFPACK_VERSION}/gltfpack-windows.zip",
    "darwin": f"https://github.com/zeux/meshoptimizer/releases/download/{GLTFPACK_VERSION}/gltfpack-macos.zip",
    "linux": f"https://github.com/zeux/meshoptimizer/releases/download/{GLTFPACK_VERSION}/gltfpack-ubuntu.zip",
}


def ensure_submodule(auto_init=False):
    if os.path.isfile(CODEWALKER_CSPROJ):
        print(f"[OK] CodeWalker submodule present: {CODEWALKER_CSPROJ}")
        return True
    if auto_init:
        print("[Setup] Initializing CodeWalker git submodule...")
        rc = subprocess.call(["git", "submodule", "update", "--init", "--recursive"], cwd=ROOT_DIR)
        if rc == 0 and os.path.isfile(CODEWALKER_CSPROJ):
            print("[OK] CodeWalker submodule initialized.")
            return True
    print(
        "[WARN] CodeWalker submodule not initialized yet.\n"
        "       Run: git submodule update --init --recursive"
    )
    return False


def download_gltfpack(force=False):
    sys_name = platform.system().lower()
    url = RELEASE_ASSETS.get(sys_name)
    if not url:
        print(f"[ERROR] Unsupported OS '{sys_name}' for prebuilt gltfpack. Build from https://github.com/zeux/meshoptimizer")
        return False

    exe_name = "gltfpack.exe" if sys_name == "windows" else "gltfpack"
    dst_path = os.path.join(TOOLS_DIR, exe_name)
    if os.path.isfile(dst_path) and not force:
        print(f"[OK] gltfpack already exists: {dst_path}")
        return True

    os.makedirs(TOOLS_DIR, exist_ok=True)
    print(f"[Setup] Downloading {url} ...")
    req = urllib.request.Request(url, headers={"User-Agent": "gta5-web3d-setup"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        zip_bytes = resp.read()

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        target_member = None
        for name in zf.namelist():
            if os.path.basename(name).lower() == exe_name:
                target_member = name
                break
        if not target_member:
            print(f"[ERROR] '{exe_name}' not found in archive: {zf.namelist()}")
            return False
        with zf.open(target_member) as src, open(dst_path, "wb") as dst:
            dst.write(src.read())

    if sys_name != "windows":
        mode = os.stat(dst_path).st_mode
        os.chmod(dst_path, mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    print(f"[OK] Installed gltfpack -> {dst_path} ({os.path.getsize(dst_path):,} bytes)")
    return True


def main():
    parser = argparse.ArgumentParser(description="Download gltfpack and verify CodeWalker submodule")
    parser.add_argument("--force", action="store_true", help="Re-download gltfpack even if present")
    parser.add_argument("--init-submodule", action="store_true", help="Automatically run git submodule update --init")
    args = parser.parse_args()

    ensure_submodule(auto_init=args.init_submodule)
    ok = download_gltfpack(force=args.force)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
