#!/bin/bash
# ==============================================================================
# GTA5 Web3D - 室外大地图启动脚本 (macOS)
# 双击此脚本或在终端运行即可启动服务并在浏览器中打开大地图
# ==============================================================================

# 切换到脚本所在目录
cd "$(dirname "$0")"

echo "=================================================="
echo "  GTA5 Web3D - 正在启动室外大地图 (Outdoor Viewer)"
echo "=================================================="

# 优先查找 Python 3
if command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="python3"
elif command -v python >/dev/null 2>&1; then
    PYTHON_BIN="python"
else
    echo "[错误] 未检测到 Python，请先安装 Python 3 (https://www.python.org/)"
    read -p "按回车键退出..."
    exit 1
fi

PORT=8085
URL="http://localhost:${PORT}/"

echo "本地服务端口: ${PORT}"
echo "网页地址:     ${URL}"
echo "正在自动打开默认浏览器..."

# 延迟 1 秒后自动在系统默认浏览器中打开页面
(sleep 1 && open "${URL}") &

# 启动 Web3D 后端服务
echo "服务已就绪，保持此窗口开启即可正常浏览。"
echo "按 Ctrl+C 可停止服务。"
echo "--------------------------------------------------"
"$PYTHON_BIN" server.py
