# GTA 5 Web3D — Map Extraction Pipeline & Streaming Viewer

> **Legal Disclaimer / 免责声明**
> This repository contains **only open-source extraction/baking pipeline code and a Web3D map viewer**. It does **NOT** include any Grand Theft Auto V / Rockstar Games models, textures, maps, or copyrighted assets. You must provide your own legally owned PC copy of GTA V locally to run the pipeline.
>
> 本仓库**仅包含地图抽取/烘焙管线源码与前端 Web3D 阅读器**，**不包含任何 GTA V / Rockstar Games 游戏资源与版权内容**。运行管线需使用本地正版 PC 端 GTA V 安装目录。

面向 **全岛 / 任意区域自动化抽取** 与 **浏览器高帧率流畅漫游** 的 GTA 5 室外大地图 Web3D 处理管线与轻量阅读器。

---

## 核心特性与优化

- **零手工补丁的全自动抽取（C# / .NET 10 + `CodeWalker.Core`）**
  - 直接解析本地正版 `.rpf`、`.ymap`、`.ytyp`、`gtxd.ymt` 纹理继承链、`.ydr`、`.ydd`、`.yft` 与 `.ytd`，支持 **100% 圣安地列斯全岛室外地图（`--all`）** 或任意 **`--bbox`** 区域裁剪。
  - 保留原生 `High / Med / Low` 三档几何、准确还原 Z-up → Y-up 坐标/四元数与中性 AO 顶点色。
- **自适应纹理图集 + 低 Draw Call 压缩管线（Python + `gltfpack`）**
  - 按 `150m` 空间分块，将单块内数十至上百张贴图打包为带循环边缘 Padding 的自适应 WebP 纹理图集（完整字节 MD5 去重，绝不误合并），单区块 Draw Calls 由 50~100 次降至 **1~4 次**。
  - 支持分材质预抽稀、Meshopt 几何压缩、高频道具自动提取为 GPU `InstancedMesh` 原型、以及基于 **12 字节 glTF 二进制头校验** 的全阶段断点续传（`--resume`）。
- **原生 Layer-0 `.ybn` + `Drawable.Bound` 物理碰撞与真实行走**
  - 离线按三角形真实覆盖范围（含 `0.5m` 跨块缓冲）切分压缩 `chunks/*_col.glb`。
  - 阅读器切入「真实行走」后按需抢载脚下碰撞块，结合空间桶缓存、三球胶囊体防卡墙与 5 点地面支撑探测实现稳定步行与跳跃。
- **零构建流式 Web3D 阅读器（Three.js r128 + Meshopt）**
  - 双环流式加载（近景 `LOD0 High/Med/Low` + 远景 `LOD1`）与无闪烁原子切换、图集 `fract` + `textureGrad` 防渗色 Shader、`InstancedMesh` 视锥剔除、极速材质 / 标准 PBR 一键切换、LRU 显存回收、2D 雷达与移动端虚拟摇杆。
  - 支持自由编辑纯文本地标表 [config/map_landmarks.txt](config/map_landmarks.txt)（保存后刷新即生效）。
- **原生 GTA V 昼夜循环、天气、HDR 天空与动态水体**
  - 直接读取游戏原生 `time.xml`、`weather/*.xml`、`water.xml`、`clouds.xml`，还原日月轨迹、积云、动态水体、全 GPU 零 GC 雨幕与自动曝光。
  - 支持纯文本天气日程表 [config/weather_schedule.txt](config/weather_schedule.txt) 在网页端一键无缓存热重载。

---

## 目录结构

```text
gta5-web3d/
├── extractor/                  # C# (.NET 10 + CodeWalker.Core) 地图/碰撞/环境抽取 CLI
│   ├── Gta5Extractor.csproj
│   ├── Program.cs              # RPF/YMAP/YTYP/YDR/YDD/YFT 扫描与 CLI 入口
│   ├── GlbExporter.cs          # 几何/材质/AO 转换与 High/Med/Low 分层 GLB 导出
│   ├── CollisionExporter.cs    # 原生 Layer-0 .ybn + Drawable.Bound 物理碰撞提取
│   ├── EnvExporter.cs          # 原生 time.xml / weather/*.xml / water.xml / clouds.xml 提取
│   └── TextureResolver.cs      # .ytd 与 gtxd.ymt 父子继承链贴图解析与降采样
├── pipeline/                   # Python 离线图集烘焙、Meshopt 压缩与碰撞切块管线
│   ├── atlas_baker.py          # 自适应均匀网格纹理图集生成与自定义 GLB 2.0 写入
│   ├── build_world.py          # 多进程切块烘焙、分材质抽稀、InstancedMesh 与索引生成
│   └── build_col.py            # 原生碰撞跨块切分与 gltfpack 压缩 (chunks/*_col.glb)
├── viewer/                     # 零构建 Web3D 流式地图阅读器（Three.js r128）
│   ├── index.html
│   ├── style.css
│   ├── libs/                   # 本地离线依赖 (three.min.js, GLTFLoader, OrbitControls, meshopt_decoder)
│   └── js/
│       ├── TileStreamer.js     # 图集 Shader、双环 LOD、InstancedMesh 裁剪、LRU、Walk 碰撞流式加载
│       ├── CameraController.js # 鸟瞰 / 真实行走(胶囊碰撞+5点探测) / 自由飞行 / 触控摇杆
│       ├── EnvironmentSystem.js# HDR 天空穹顶/日月星云、动态水体、雨幕与纯文本日程表热重载
│       └── main.js             # 场景初始化、控制栏、HUD 遥测、2D 雷达、点击检视与地标传送
├── config/                     # 可直接编辑的纯文本配置模板（不涉及版权资产）
│   ├── map_landmarks.txt       # 25 个常用地标与相机传送点模板
│   └── weather_schedule.txt    # 日期 / 时段 / 天气日程表模板
├── scripts/
│   └── setup_tools.py          # 自动下载官方 gltfpack v1.3 并校验 CodeWalker 子模块
├── docs/
│   └── ARCHITECTURE.md         # 详细架构、坐标系、图集 Shader 协议与避坑指南
├── third_party/CodeWalker/     # Git Submodule (dexyfex/CodeWalker)
├── run_pipeline.py             # 3 阶段断点续传一键编排器
├── run_pipeline.bat            # Windows 双击入口
├── run_pipeline.ps1            # PowerShell 封装入口
├── server.py                   # 本地 HTTP 服务（默认端口 8085）
└── start_world_mac.sh|.command # macOS / Linux 一键启动阅读器脚本
```

---

## 环境准备

- **操作系统**：Windows 10/11（抽取阶段需本地正版 PC 版 GTA V；生成的 `output/` 可复制到 macOS / Linux 直接用阅读器浏览）
- **.NET SDK**：`.NET 10.0 SDK`（编译 `extractor/Gta5Extractor.csproj`）
- **Python**：`Python 3.10+`
- **GTA V**：本地正版 PC 端 GTA V 安装目录（用于离线抽取）

---

## 快速开始

### 1. 克隆仓库（含 `CodeWalker` 子模块）

```bash
git clone --recursive https://github.com/CryptoTanz/gta5-web3d.git
cd gta5-web3d
```

若已普通克隆，可补拉子模块：

```bash
git submodule update --init --recursive
```

### 2. 安装 Python 依赖并拉取 `gltfpack`

```bash
pip install -r requirements.txt
python scripts/setup_tools.py
```

`setup_tools.py` 会自动从 [zeux/meshoptimizer Releases](https://github.com/zeux/meshoptimizer/releases) 下载对应平台的 `gltfpack v1.3` 到 `tools/` 目录。

### 3. 运行地图构建管线

**推荐先用小范围 BBox（例如洛圣都市中心）快速验证（数分钟内完成）：**

```bash
python run_pipeline.py --gtav "D:\GTAV" --bbox "-2100,-1800,800,-300" --workers 4
```

**构建 100% 圣安地列斯全岛室外地图（支持随时中断后 `--resume` 断点续传）：**

```bash
python run_pipeline.py --gtav "D:\GTAV" --all --resume --workers 4
```

> 也可设置环境变量 `GTAV_DIR=D:\GTAV` 后直接双击 `run_pipeline.bat` 或运行 `.\run_pipeline.ps1`。

### 4. 启动本地 Web3D 地图阅读器

```bash
python server.py
```

浏览器打开 [http://127.0.0.1:8085/](http://127.0.0.1:8085/) 即可漫游：

- **鸟瞰**：左键旋转 / 右键平移 / 滚轮缩放，点击建筑或道具显示区块与实体信息
- **真实行走**：`WASD` 移动、`Space` 跳跃、`Shift` 加速，自动抢载脚下原生 `.ybn` 物理碰撞
- **自由飞行**：`WASD + Q/E` 六自由度飞行
- **自定义地标与天气**：编辑 `output/config/map_landmarks.txt`（刷新生效）或 `output/config/weather_schedule.txt`（网页点击「重载文本表」实时生效）

---

## 常用进阶命令

```bash
# 仅重新编译 C# 抽取器
dotnet build extractor/Gta5Extractor.csproj -c Release

# 仅重焙单块切块（调试材质/图集用）
python pipeline/build_world.py --only-chunk 0_0 --workers 1

# 仅重焙原生碰撞切块（不重新烘焙视觉图集）
extractor/bin/Release/net10.0/Gta5Extractor.exe --gtav "D:\GTAV" --col-only --bbox "-2100,-1800,800,-300"
python pipeline/build_world.py --col-only --workers 4

# 仅重新导出原生昼夜天气与水体参数
extractor/bin/Release/net10.0/Gta5Extractor.exe --gtav "D:\GTAV" --env-only --all

# 允许局域网设备访问阅读器
python server.py --host 0.0.0.0 --port 8085
```

---

## 架构文档与致谢

- 深入技术细节（坐标系变换、图集 Shader 协议、Three.js r128 HDR 雾效校准、工程避坑）请阅读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
- 致谢以下优秀开源项目：
  - [CodeWalker](https://github.com/dexyfex/CodeWalker)（GTA V RPF/YMAP/YBN/Timecycle 解析核心）
  - [meshoptimizer / gltfpack](https://github.com/zeux/meshoptimizer)（glTF 网格简化、Meshopt 几何压缩与 WebP 纹理编码）
  - [Three.js](https://github.com/mrdoob/three.js) · [SharpGLTF](https://github.com/vpenades/SharpGLTF) · [SixLabors.ImageSharp](https://github.com/SixLabors/ImageSharp)
- 本项目源码以 [MIT License](LICENSE) 开源。
