# 系统架构说明 (Architecture)

## 1. 核心设计原则

1. **零手工补丁的全自动抽取管线**：
   - 基于 `CodeWalker.Core` 直接读取本地正版 GTA V `.rpf` 档案，统一处理 `.ymap`、`.ytyp`、`gtxd.ymt` 纹理父子继承链、`.ydr`、`.ydd`、`.yft`（可破坏碎片模型）及 `.ytd`。
   - 完整保留 `position`、`rotation`、`scaleXY / scaleZ`、`lodDist`、`lodLevel`（`HD` / `LOD` / `SLOD1`）以及原生 `High / Med / Low` 模型几何层级，支持 `--all` 全岛室外地图（自动跳过 `_prologue` 序章雪山与 MLO 室内代理壳）或任意 `--bbox` 区域裁剪。
2. **高吞吐、低 Draw Call 的 Web3D 渲染架构**：
   - **均匀网格纹理图集（Texture Atlas + `fract` / `textureGrad` 着色器）**：将单区块内多达 64~256 张贴图打包为自适应尺寸 `WebP` 图集，使单区块 Draw Calls 从 50~100 次降至 **1~4 次**，且完整兼容 GTA V 大量使用的重复平铺 UV。
   - **双环流式加载 + 无闪烁原子替换**：近景（默认 `3×3`）加载 `LOD0`（支持 `High / Med / Low` 三档切换）+ GPU `InstancedMesh` 高频道具池；外围（默认 `9×9`，广域 `15×15`）加载 `LOD1` 远景低模轮廓；切档/切级时保留旧模型直至新模型就绪再同帧替换。
   - **视锥剔除 + 极速材质**：对 `InstancedMesh` 道具池维护实时世界包围盒并每帧做视锥裁剪；默认开启“极速材质”模式（`MeshBasicMaterial` + 共享 `uEnvLightTint` Uniform 响应昼夜天气光色），可一键切换“标准 PBR 光照”。

---

## 2. 端到端数据流（3 阶段断点续传管线）

```text
正版 GTA V (.rpf)
   │
   ├─ [Stage 1] extractor/Gta5Extractor (.NET 10 + CodeWalker.Core)
   │     ├── entities.json + archetypes/{high,med,low}/*.glb + textures/*.png
   │     └── col_static.bin (Layer-0 .ybn) + col_archetypes/*.bin (Drawable.Bound) + col_manifest.json
   │
   ├─ [Stage 2] pipeline/build_world.py + atlas_baker.py + build_col.py + gltfpack
   │     ├── output/chunks/{gx}_{gz}_lod0_{high,med,low}.glb   (图集 + Meshopt + WebP)
   │     ├── output/chunks/{gx}_{gz}_lod1.glb                  (远景低模图集)
   │     ├── output/chunks/{gx}_{gz}_col.glb                   (原生跨块物理碰撞)
   │     ├── output/props/{arch}.glb                           (高频 GPU InstancedMesh 原型)
   │     └── output/world_index.json + output/tiles/{gx}_{gz}.json
   │
   └─ [Stage 3] extractor/Gta5Extractor --env-only
         └── output/config/gta5_env_native.json (time.xml / weather/*.xml / water.xml / clouds.xml)
```

---

## 3. 坐标系与数学变换约定

GTA V 为 **Z-up 坐标系**，Web3D (Three.js / glTF 2.0) 为 **Y-up 右手坐标系**：

- **位置变换**（`originWeb = [ox, 0.0, oz]` 由 `build_world.py` 居中偏移，保持 `Y=0` 对应海平面）：
  - `x_web = x_gta - ox`
  - `y_web = z_gta`
  - `z_web = -(y_gta) - oz`
- **四元数变换**（GTA `[qx, qy, qz, qw]` → Web3D `[qx', qy', qz', qw']`）：
  - `[qx, qz, -qy, qw]`
- **缩放变换**：
  - `scaleWeb = [scaleXY, scaleZ, scaleXY]`
- **顶点色（`Colour0`）映射**：
  - GTA V `Colour0` 在 R/G/B 通道混杂了 AO、人工光照与地形混合权重。`GlbExporter.cs` 将其提取为中性 AO 系数 `ao = clamp((G * 0.65 + R * 0.35) / 255, 0.38, 1.0)`，避免地面与建筑偏紫红或发黑。

---

## 4. 纹理图集与 Shader 协议

### 4.1 打包规格 (`pipeline/atlas_baker.py` & `pipeline/build_world.py`)

| 层级 | 自适应网格上限 | 单格像素 | 循环边缘 Padding | 最大图集尺寸 | 抽稀策略 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `lod0_high` | `2×2` ~ `8×8` (≤64 贴图/页) | `256px` | `8px` (`padUv = 0.03125`) | `2048×2048` | 无抽稀（原生 High） |
| `lod0_med` | `2×2` ~ `8×8` (≤64 贴图/页) | `192px` | `6px` (`padUv = 0.03125`) | `1536×1536` | 原生 Med，缺失则分材质预抽稀 `0.55` |
| `lod0_low` | `2×2` ~ `12×12` (≤144 贴图/页) | `128px` | `4px` (`padUv = 0.03125`) | `1536×1536` | 原生 Low，缺失则分材质预抽稀 `0.35` |
| `lod1` | `2×2` ~ `16×16` | `64px` | `2px` (`padUv = 0.03125`) | `1024×1024` | 分材质预抽稀 `0.45` |

### 4.2 几何与材质属性约定

- 每张贴图通过**完整字节 MD5**（`hashlib.md5(img.tobytes())`）去重，避免顶部颜色相近的贴图错误合并。
- `TEXCOORD_0` 保存原始平铺 UV（因 `trimesh` 加载 glTF 会做 `1 - v`，`atlas_baker.py` 写回前执行反向还原 `1 - v`）。
- `TEXCOORD_1`（Three.js 中为 `attribute vec2 uv2`）保存图元在图集中的槽位起始偏移 `[col / gridN, row / gridN]`。
- 材质命名为 `__ATLAS_{gridN}x{gridN}__`，`gltfpack` 压缩时强制传入 **`-vtf -kv -km`**（保留 Float32 UV、`TEXCOORD_1` 与材质名），且**严禁在图集打包后再执行 `-si` 抽稀**（防止顶点合并插值破坏 `TEXCOORD_1`）；高频道具原型强制传入 `-c -vpf` 避免 14 位整数位置量化爆面。

### 4.3 前端着色器 (`viewer/js/TileStreamer.js`)

- `patchAtlasShader` 识别 `__ATLAS_*__`，读取 `uv2` 传递 `vAtlasOffset`，在片元中使用 `fract(vUv)` 缩放至 `[padUv, 1 - padUv]` 后加偏移并以 `textureGrad(...)` 采样，消除跨格渗色与 Mipmap 接缝。
- 同时注入统一 `uEnvLightTint` Uniform 到图集与道具 `MeshBasicMaterial`，使极速材质在保持最低 GPU 开销的同时实时同步昼夜天气明暗与色温。

---

## 5. 空间索引协议 (`output/world_index.json` v3)

- `world_index.json`：
  - `version`: `3`
  - `chunkSize`: `150.0`
  - `originWeb`: `[ox, 0.0, oz]`
  - `bounds`: `{ minGx, maxGx, minGz, maxGz }`
  - `tiers`: `["high", "med", "low"]`
  - `landmarks`: 自动筛选落入提取边界内的默认传送点数组 `{ name, pos, target }`
  - `props`: 高频道具原型表 `arch -> { url, count }`
  - `chunks`: `"{gx}_{gz}" -> { gx, gz, hasLod0, hasLod1, hasCol, colTris, instancedCount, staticCount }`
- `tiles/{gx}_{gz}.json`：
  - `lod0Tiers`: `{ high, med, low }` 对应 `chunks/*.glb` 路径
  - `lod1Url`: 远景 `chunks/*_lod1.glb` 路径
  - `colUrl`: 原生物理碰撞 `chunks/*_col.glb` 路径
  - `instanced`: 该区块内高频道具实例列表 `{ arch, pos, rot, scale }`
  - `entities`: 实体元数据（供鸟瞰点击检视）

---

## 6. 前端交互与原生碰撞 (`viewer/js/CameraController.js` & `TileStreamer.js`)

- **鸟瞰模式 (`orbit`)**：OrbitControls 自由观测，**不加载任何 `*_col.glb`**，点击建筑/道具触发 Raycast 检视。
- **真实行走 (`walk`)**：
  - **按需优先流式物理层**：切入 `walk` 后 `TileStreamer.js` 最高优抢载脚下 `*_col.glb`（来自 GTA V `Layer 0` `.ybn` + `Drawable.Bound`，按三角形真实覆盖含 `0.5m` 跨界缓冲切片）并预加载周边 `3×3`，下载过渡期自动暂停重力防提前坠落；
  - **胶囊体防卡墙 + 5 点地面探测**：`SpatialCollisionCache`（`12m×12m` 空间桶）配合三球胶囊推离（`r=0.44m`）、`<= 0.16m` 子步进、`camera.near = 0.12`（防贴墙透视内腔）与 `0.24m` 5 点脚底支撑圆盘。
- **自由飞行 (`fly`)**：`WASD + Q/E` 六自由度飞行，`Shift` 加速；移动端支持虚拟摇杆。

---

## 7. 原生昼夜天气、HDR 天空水体与日程表 (`EnvironmentSystem.js` & `EnvExporter.cs`)

- **原生环境抽取 (`extractor/EnvExporter.cs`)**：读取 `time.xml`、`weather.xml`、`weather/*.xml`、`water.xml` 与 `clouds.xml`，导出至 `output/config/gta5_env_native.json`（含时间周期节点、原生天气曲线、日/月轨道角与转换至 Web3D 坐标的 `water.xml` 水体区块）。
- **纯文本日程表 (`config/weather_schedule.txt` → `output/config/weather_schedule.txt`)**：
  - 支持 `YYYY-MM-DD` > `*-MM-DD` > `*` 优先级匹配，支持 `fogScale`、`rainIntensity`、`cloudCover`、`sunIntensity`、`windSpeed`、`lightningRate`、`timeSpeed` 覆盖，网页点击「重载文本表」实时热更新。
- **统一线性 HDR + `ACESFilmic` + `LinearTosRGB` 全场景联动**：
  - 日月轨迹对齐 CodeWalker `Renderer.cs` + `SkydomeVS.hlsl`（`sun_roll=122°`、`moon_roll=-122°`），`sky_sun_disc_size` / `sky_moon_disc_size` 按角半径限幅 `[0.012, 0.045]` rad 防正午白屏；
  - 统一自动曝光与 `_encodeHdrToScreen` 雾效对齐（解决 Three.js r128 `<fog_fragment>` 在色调映射与 sRGB 编码之后执行导致大雾远景纯白轮廓的问题）；
  - `oceanMesh` 与内陆高程水体共用波纹法线 + Fresnel 天空反射 + 日月高光 Shader；雨天启用全 GPU 顶点动画的 `1,600` 道相机局部雨丝（每帧零 JS 堆分配）。

---

## 8. 关键工程约束（避坑备忘）

1. **`GameFileCache` 同步读取**：`extractor/` 中必须使用 `gfc.RpfMan.GetFile<T>(entry)` 同步读取，且 `SpaceBoundsStore.GetItems()` 返回列表必须立刻 `.ToList()` 物化。
2. **多进程稳定性**：Windows `spawn` 模式下禁止给 `ProcessPoolExecutor` 设置 `max_tasks_per_child`（存在上游管道死锁）；密集市中心切块建议 `--workers 2~4` 控制瞬态功耗与内存峰值。
3. **批处理编码**：`.bat` 入口文件保持纯 ASCII + CRLF，避免 `chcp 65001` 与 UTF-8 中文混用导致 `cmd.exe` 解析截断。
