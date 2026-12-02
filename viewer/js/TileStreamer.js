/**
 * TileStreamer.js (v3)
 * - Zero-Flicker Seamless LOD + Multi-Tier Mesh Quality (high / med / low)
 * - Texture Atlas Tiling Shader (__ATLAS_NxN__ + TEXCOORD_1 / uv2 + textureGrad)
 * - InstancedMesh World-AABB Frustum Culling
 * - LRU Hidden Cache + Frustum Priority Queue + Time-Slicing Mount
 */

class TileStreamer {
  constructor(scene, options = {}) {
    this.scene = scene;
    this.baseUrl = options.baseUrl || '/output/';
    this.nearRadius = options.nearRadius ?? 1;
    this.farRadius = options.farRadius ?? 4;
    this.meshQuality = options.meshQuality || 'high'; // 'high' | 'med' | 'low'
    this.liteMode = options.liteMode ?? true;
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.maxLruCache = options.maxLruCache ?? 24;
    this.maxMountsPerFrame = options.maxMountsPerFrame ?? 1;

    this.worldIndex = null;
    this.chunkSize = 150.0;
    this.chunksMeta = {};
    this.propsMeta = {};

    this.rootGroup = new THREE.Group();
    this.rootGroup.name = 'TileStreamer_Root';
    this.scene.add(this.rootGroup);

    this.instancedGroup = new THREE.Group();
    this.instancedGroup.name = 'TileStreamer_Instanced';
    this.scene.add(this.instancedGroup);

    this.debugGridGroup = new THREE.Group();
    this.debugGridGroup.name = 'TileStreamer_DebugGrid';
    this.scene.add(this.debugGridGroup);

    // activeTiles: key -> { key, activeLevel, activeTier, activeGroup, activeInstancedRefs, pendingLevel, pendingTier, pendingToken }
    this.activeTiles = new Map();
    this.lruCache = new Map(); // `${key}:${level}:${tier}` -> { key, level, tier, group, tileData }
    this.tileDataCache = new Map();
    this.propPools = new Map();

    // Dedicated native YBN/Bound collision chunk cache (streamed only during Walk mode)
    this.walkCollisionEnabled = false;
    this.colCache = new Map(); // key -> { status: 'queued'|'loading'|'ready'|'missing', group: THREE.Group|null }
    this.maxColCache = 36;
    this.colQueue = [];
    this.colInFlight = 0;
    this.maxColConcurrent = 2;
    this.lastColError = '';

    this.downloadQueue = [];
    this.readyQueue = [];
    this.inFlight = 0;
    this.inFlightTokens = new Set();
    this.readyTokens = new Set();
    this.tokenCounter = 1;

    this.currentGx = null;
    this.currentGz = null;
    this.lastCamPos = new THREE.Vector3();
    this.lastCamDir = new THREE.Vector3(0, 0, -1);
    this.totalUnloads = 0;
    this.culledPoolsCount = 0;

    this._frustum = new THREE.Frustum();
    this._projScreen = new THREE.Matrix4();

    // Shared reactive tint uniform for MeshBasicMaterial (极速材质) day/night/weather lighting
    this.envLightTint = new THREE.Color(1, 1, 1);
    this.sharedEnvTint = { value: this.envLightTint };

    this.gltfLoader = new THREE.GLTFLoader();
    if (typeof MeshoptDecoder !== 'undefined') {
      if (typeof MeshoptDecoder.useWorkers === 'function') {
        MeshoptDecoder.useWorkers(2);
      }
      this.gltfLoader.setMeshoptDecoder(MeshoptDecoder);
    }

    this.onStatsChange = options.onStatsChange || null;
  }

  async init() {
    const resp = await fetch(`${this.baseUrl}world_index.json`);
    if (!resp.ok) throw new Error(`Failed to load world_index.json: ${resp.status}`);
    this.worldIndex = await resp.json();
    this.chunkSize = this.worldIndex.chunkSize || 150.0;
    this.chunksMeta = this.worldIndex.chunks || {};
    this.propsMeta = this.worldIndex.props || {};
    this.buildDebugGrid();
    return this.worldIndex;
  }

  buildDebugGrid() {
    while (this.debugGridGroup.children.length > 0) {
      const c = this.debugGridGroup.children[0];
      this.debugGridGroup.remove(c);
      if (c.geometry) c.geometry.dispose();
      if (c.material) c.material.dispose();
    }
    const s = this.chunkSize;
    Object.values(this.chunksMeta).forEach((c) => {
      const geo = new THREE.BoxGeometry(s - 1, 0.5, s - 1);
      const wire = new THREE.WireframeGeometry(geo);
      geo.dispose();
      const mat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.14 });
      const line = new THREE.LineSegments(wire, mat);
      line.position.set((c.gx + 0.5) * s, 0.25, (c.gz + 0.5) * s);
      line.userData = { key: `${c.gx}_${c.gz}` };
      this.debugGridGroup.add(line);
    });
  }

  setDebugGridVisible(v) {
    this.debugGridGroup.visible = v;
  }

  setRadii(nearR, farR) {
    this.nearRadius = nearR;
    this.farRadius = Math.max(nearR, farR);
    this.refresh(this.lastCamPos, this.lastCamDir, true);
  }

  setMeshQuality(tier) {
    if (this.meshQuality === tier) return;
    this.meshQuality = tier;
    this.refresh(this.lastCamPos, this.lastCamDir, true);
  }

  setLiteMode(lite) {
    this.liteMode = lite;
    this.activeTiles.forEach((rec) => {
      if (rec.activeGroup) this.applyMaterialMode(rec.activeGroup);
    });
    this.propPools.forEach((pool) => {
      if (!pool.loaded) return;
      for (const im of pool.meshes) {
        this.applyMaterialMode(im);
      }
    });
  }

  setEnvLightTint(color) {
    this.envLightTint.copy(color);
  }

  setWalkCollisionEnabled(enabled, pos = null) {
    this.walkCollisionEnabled = !!enabled;
    if (this.walkCollisionEnabled && (pos || this.lastCamPos)) {
      this.ensureCollisionNear(pos || this.lastCamPos);
    }
  }

  ensureCollisionNear(pos) {
    if (!this.worldIndex || !this.walkCollisionEnabled) return;
    const gx = Math.floor(pos.x / this.chunkSize);
    const gz = Math.floor(pos.z / this.chunkSize);

    // Load exact foot chunk first, then 8 immediate neighbors
    const order = [
      [0, 0], [1, 0], [-1, 0], [0, 1], [0, -1],
      [1, 1], [1, -1], [-1, 1], [-1, -1],
    ];
    for (let i = 0; i < order.length; i++) {
      const key = `${gx + order[i][0]}_${gz + order[i][1]}`;
      const meta = this.chunksMeta[key];
      if (!meta || !meta.hasCol) continue;
      if (!this.colCache.has(key)) {
        this.queueCollisionChunk(key, i === 0);
      } else {
        // Refresh LRU order
        const entry = this.colCache.get(key);
        this.colCache.delete(key);
        this.colCache.set(key, entry);
      }
    }
    this.pumpCollisionDownloads();
  }

  queueCollisionChunk(key, highPriority = false) {
    if (this.colCache.has(key)) return;
    this.colCache.set(key, { status: 'queued', group: null });
    if (highPriority) {
      this.colQueue.unshift(key);
    } else {
      this.colQueue.push(key);
    }
    this.pumpCollisionDownloads();
  }

  pumpCollisionDownloads() {
    while (this.colInFlight < this.maxColConcurrent && this.colQueue.length > 0) {
      const key = this.colQueue.shift();
      const entry = this.colCache.get(key);
      if (!entry || entry.status !== 'queued') continue;
      this.fetchCollisionChunk(key, entry);
    }
  }

  async fetchCollisionChunk(key, entry) {
    entry.status = 'loading';
    this.colInFlight++;
    try {
      const gltf = await this.loadGlb(`${this.baseUrl}chunks/${key}_col.glb`);
      if (!this.colCache.has(key)) {
        this.deepDispose(gltf.scene);
        return;
      }
      entry.status = 'ready';
      entry.group = gltf.scene;
      // Evict oldest ready collision chunk when exceeding LRU cap
      while (this.colCache.size > this.maxColCache) {
        const oldestKey = this.colCache.keys().next().value;
        const oldEntry = this.colCache.get(oldestKey);
        if (oldEntry && (oldEntry.status === 'loading' || oldEntry.status === 'queued')) break;
        this.colCache.delete(oldestKey);
        if (oldEntry?.group) this.deepDispose(oldEntry.group);
      }
    } catch (err) {
      entry.status = 'missing';
      this.lastColError = `${key}:${err?.message || err}`;
      console.error(`[TileStreamer] Failed collision chunk ${key}:`, err);
    } finally {
      this.colInFlight = Math.max(0, this.colInFlight - 1);
      this.pumpCollisionDownloads();
    }
  }

  isCollisionLoadingAt(pos) {
    const gx = Math.floor(pos.x / this.chunkSize);
    const gz = Math.floor(pos.z / this.chunkSize);
    const key = `${gx}_${gz}`;
    const meta = this.chunksMeta[key];
    if (!meta || !meta.hasCol) return false;
    const entry = this.colCache.get(key);
    return !entry || entry.status === 'loading' || entry.status === 'queued';
  }

  update(cameraPos, cameraDir, camera) {
    if (!this.worldIndex) return;
    this.lastCamPos.copy(cameraPos);
    if (cameraDir) this.lastCamDir.copy(cameraDir);

    const gx = Math.floor(cameraPos.x / this.chunkSize);
    const gz = Math.floor(cameraPos.z / this.chunkSize);
    if (gx !== this.currentGx || gz !== this.currentGz) {
      this.currentGx = gx;
      this.currentGz = gz;
      this.refresh(cameraPos, this.lastCamDir, false);
      if (this.walkCollisionEnabled) {
        this.ensureCollisionNear(cameraPos);
      }
    }

    this.pumpDownloads();
    this.mountBudgetedTiles();
    if (camera) this.cullInstancedPools(camera);
  }

  cullInstancedPools(camera) {
    this._projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._projScreen);

    let culled = 0;
    this.propPools.forEach((pool) => {
      if (!pool.loaded || pool.activeCount === 0) return;
      if (pool.dirtyBounds) {
        pool.worldBox.makeEmpty();
        pool.instancePositions.forEach((pos) => pool.worldBox.expandByPoint(pos));
        pool.worldBox.expandByScalar(12.0);
        pool.dirtyBounds = false;
      }
      const vis = this._frustum.intersectsBox(pool.worldBox);
      if (!vis) culled++;
      for (const im of pool.meshes) {
        im.visible = vis;
      }
    });
    this.culledPoolsCount = culled;
  }

  getCollisionMeshesNear(pos) {
    const gx = Math.floor(pos.x / this.chunkSize);
    const gz = Math.floor(pos.z / this.chunkSize);
    const out = [];
    const lx = pos.x - gx * this.chunkSize;
    const lz = pos.z - gz * this.chunkSize;
    const margin = 4.0;
    const dxs = lx < margin ? [-1, 0] : (lx > this.chunkSize - margin ? [0, 1] : [0]);
    const dzs = lz < margin ? [-1, 0] : (lz > this.chunkSize - margin ? [0, 1] : [0]);

    for (const dx of dxs) {
      for (const dz of dzs) {
        const key = `${gx + dx}_${gz + dz}`;
        const meta = this.chunksMeta[key];
        if (meta?.hasCol) {
          let entry = this.colCache.get(key);
          if (!entry && this.walkCollisionEnabled) {
            this.queueCollisionChunk(key, true);
            entry = this.colCache.get(key);
          }
          if (entry?.status === 'ready' && entry.group) {
            out.push(entry.group);
          }
        } else if (meta && meta.hasCol === undefined) {
          // Legacy fallback if chunks lack baked native collision
          const rec = this.activeTiles.get(key);
          if (rec?.activeGroup) out.push(rec.activeGroup);
        }
      }
    }
    return out;
  }

  refresh(cameraPos, cameraDir, forceImmediate = false) {
    const camGxFloat = cameraPos.x / this.chunkSize;
    const camGzFloat = cameraPos.z / this.chunkSize;
    const centerGx = Math.floor(camGxFloat);
    const centerGz = Math.floor(camGzFloat);

    const desired = new Map();
    const R = this.farRadius;

    for (let dx = -R; dx <= R; dx++) {
      for (let dz = -R; dz <= R; dz++) {
        const key = `${centerGx + dx}_${centerGz + dz}`;
        const meta = this.chunksMeta[key];
        if (!meta) continue;

        const existing = this.activeTiles.get(key);
        const cx = meta.gx + 0.5;
        const cz = meta.gz + 0.5;
        const chebContinuous = Math.max(Math.abs(cx - camGxFloat), Math.abs(cz - camGzFloat));

        const wasLod0 = existing && (existing.activeLevel === 'lod0' || existing.pendingLevel === 'lod0');
        const lod0Threshold = (!forceImmediate && wasLod0) ? (this.nearRadius + 0.85) : (this.nearRadius + 0.55);

        if (chebContinuous <= lod0Threshold && meta.hasLod0) {
          desired.set(key, { level: 'lod0', tier: this.meshQuality });
        } else if (meta.hasLod1) {
          desired.set(key, { level: 'lod1', tier: 'low' });
        } else if (meta.hasLod0) {
          desired.set(key, { level: 'lod0', tier: 'low' });
        }
      }
    }

    for (const [key, rec] of Array.from(this.activeTiles.entries())) {
      if (!desired.has(key)) {
        rec.pendingToken = -1;
        this.retireTileToLru(rec);
        this.activeTiles.delete(key);
      }
    }

    const dirLen = Math.hypot(cameraDir.x, cameraDir.z) || 1;
    const dirX = cameraDir.x / dirLen;
    const dirZ = cameraDir.z / dirLen;

    const pending = [];
    desired.forEach(({ level: targetLevel, tier: targetTier }, key) => {
      let rec = this.activeTiles.get(key);
      if (!rec) {
        rec = {
          key,
          activeLevel: null,
          activeTier: null,
          activeGroup: null,
          activeInstancedRefs: [],
          pendingLevel: null,
          pendingTier: null,
          pendingToken: 0,
        };
        this.activeTiles.set(key, rec);
      }

      if (rec.activeLevel === targetLevel && rec.activeTier === targetTier && !rec.pendingLevel) return;
      if (
        rec.pendingLevel === targetLevel &&
        rec.pendingTier === targetTier &&
        (this.inFlightTokens.has(rec.pendingToken) || this.readyTokens.has(rec.pendingToken))
      ) {
        return;
      }

      const lruKey = `${key}:${targetLevel}:${targetTier}`;
      if (this.lruCache.has(lruKey)) {
        const cached = this.lruCache.get(lruKey);
        this.lruCache.delete(lruKey);
        rec.pendingLevel = null;
        rec.pendingTier = null;
        rec.pendingToken = ++this.tokenCounter;
        this.swapInTile(rec, targetLevel, targetTier, cached.group, cached.tileData);
        return;
      }

      const token = ++this.tokenCounter;
      rec.pendingLevel = targetLevel;
      rec.pendingTier = targetTier;
      rec.pendingToken = token;

      const meta = this.chunksMeta[key];
      const vx = (meta.gx + 0.5) - camGxFloat;
      const vz = (meta.gz + 0.5) - camGzFloat;
      const dist = Math.hypot(vx, vz) || 0.01;
      const dot = (vx * dirX + vz * dirZ) / dist;
      const frustumWeight = dot > 0.2 ? 0.45 : (dot > -0.2 ? 0.85 : 1.4);

      pending.push({ key, level: targetLevel, tier: targetTier, token, score: dist * frustumWeight });
    });

    pending.sort((a, b) => a.score - b.score);
    this.downloadQueue = pending;

    this.updateDebugGridColors(centerGx, centerGz);
    this.pumpDownloads();
    this.notifyStats();
  }

  pumpDownloads() {
    while (this.inFlight < this.maxConcurrent && this.downloadQueue.length > 0) {
      const item = this.downloadQueue.shift();
      const rec = this.activeTiles.get(item.key);
      if (!rec || rec.pendingToken !== item.token) continue;

      this.inFlight++;
      this.inFlightTokens.add(item.token);
      this.fetchAndDecodeTile(rec, item.level, item.tier, item.token).finally(() => {
        this.inFlight--;
        this.inFlightTokens.delete(item.token);
        this.pumpDownloads();
      });
    }
  }

  async fetchAndDecodeTile(rec, targetLevel, targetTier, token) {
    try {
      let tileData = this.tileDataCache.get(rec.key);
      if (!tileData) {
        const resp = await fetch(`${this.baseUrl}tiles/${rec.key}.json`);
        if (!resp.ok) return;
        tileData = await resp.json();
        if (this.tileDataCache.size > 300) this.tileDataCache.clear();
        this.tileDataCache.set(rec.key, tileData);
      }
      if (rec.pendingToken !== token) return;

      let glbUrl = null;
      if (targetLevel === 'lod0') {
        const tiers = tileData.lod0Tiers || {};
        glbUrl = tiers[targetTier] || tiers.high || tileData.lod0Url || tileData.lod1Url;
      } else {
        glbUrl = tileData.lod1Url;
      }

      let group = null;
      if (glbUrl) {
        const gltf = await this.loadGlb(`${this.baseUrl}${glbUrl}`);
        if (rec.pendingToken !== token) {
          this.deepDispose(gltf.scene);
          return;
        }
        group = gltf.scene;
        group.userData = {
          chunkKey: rec.key,
          level: targetLevel,
          tier: targetTier,
          entities: tileData.entities || [],
        };
      }

      if (rec.pendingToken !== token) {
        if (group) this.deepDispose(group);
        return;
      }
      this.readyTokens.add(token);
      this.readyQueue.push({ rec, targetLevel, targetTier, token, group, tileData });
    } catch (err) {
      console.warn(`[TileStreamer] Failed tile ${rec.key}:`, err);
    }
  }

  mountBudgetedTiles() {
    let mounted = 0;
    while (this.readyQueue.length > 0 && mounted < this.maxMountsPerFrame) {
      const item = this.readyQueue.shift();
      const { rec, targetLevel, targetTier, token, group, tileData } = item;
      this.readyTokens.delete(token);
      if (!this.activeTiles.has(rec.key) || rec.pendingToken !== token) {
        if (group) this.deepDispose(group);
        continue;
      }
      rec.pendingLevel = null;
      rec.pendingTier = null;
      this.swapInTile(rec, targetLevel, targetTier, group, tileData);
      mounted++;
    }
    if (mounted > 0) {
      this.updateDebugGridColors(this.currentGx, this.currentGz);
      this.notifyStats();
    }
  }

  swapInTile(rec, targetLevel, targetTier, newGroup, tileData) {
    if (newGroup) {
      newGroup.visible = true;
      this.applyMaterialMode(newGroup);
      this.rootGroup.add(newGroup);
    }

    if (rec.activeGroup) {
      this.retireGroupToLru(rec.key, rec.activeLevel, rec.activeTier, rec.activeGroup, tileData);
      rec.activeGroup = null;
    }

    // Keep instanced props if staying in lod0 (e.g. only switching high <-> med <-> low)
    const needInstanced = targetLevel === 'lod0' && tileData?.instanced?.length;
    if (!needInstanced && rec.activeInstancedRefs.length > 0) {
      for (const ref of rec.activeInstancedRefs) {
        this.removeInstancedProp(ref.arch, ref.refKey);
      }
      rec.activeInstancedRefs = [];
    }

    rec.activeLevel = targetLevel;
    rec.activeTier = targetTier;
    rec.activeGroup = newGroup;

    if (needInstanced && rec.activeInstancedRefs.length === 0) {
      for (let i = 0; i < tileData.instanced.length; i++) {
        const inst = tileData.instanced[i];
        const refKey = `${rec.key}#${i}`;
        this.addInstancedProp(inst.arch, refKey, inst);
        rec.activeInstancedRefs.push({ arch: inst.arch, refKey });
      }
    }
  }

  retireTileToLru(rec) {
    if (rec.activeGroup) {
      const tileData = this.tileDataCache.get(rec.key) || null;
      this.retireGroupToLru(rec.key, rec.activeLevel, rec.activeTier, rec.activeGroup, tileData);
      rec.activeGroup = null;
    }
    if (rec.activeInstancedRefs.length > 0) {
      for (const ref of rec.activeInstancedRefs) {
        this.removeInstancedProp(ref.arch, ref.refKey);
      }
      rec.activeInstancedRefs = [];
    }
    this.totalUnloads++;
  }

  retireGroupToLru(key, level, tier, group, tileData) {
    this.rootGroup.remove(group);
    group.visible = false;
    const lruKey = `${key}:${level}:${tier}`;
    if (this.lruCache.has(lruKey)) {
      this.deepDispose(this.lruCache.get(lruKey).group);
      this.lruCache.delete(lruKey);
    }
    this.lruCache.set(lruKey, { key, level, tier, group, tileData });

    while (this.lruCache.size > this.maxLruCache) {
      const oldestKey = this.lruCache.keys().next().value;
      const oldest = this.lruCache.get(oldestKey);
      this.lruCache.delete(oldestKey);
      if (oldest?.group) this.deepDispose(oldest.group);
    }
  }

  loadGlb(url) {
    return new Promise((resolve, reject) => {
      this.gltfLoader.load(url, resolve, undefined, reject);
    });
  }

  patchMaterialShader(mat) {
    if (!mat || mat.userData?._shaderPatched) return;
    const atlasMatch = (mat.name || '').match(/^__ATLAS_(\d+)x(\d+)__$/);
    const isBasic = !!mat.isMeshBasicMaterial;
    if (!atlasMatch && !isBasic) return;

    const gridN = atlasMatch ? parseInt(atlasMatch[1], 10) : 0;
    const invGrid = atlasMatch ? (1.0 / gridN).toFixed(8) : '';
    const padUv = '0.03125';
    const gradScale = atlasMatch ? (0.9375 / gridN).toFixed(8) : '';

    mat.customProgramCacheKey = () =>
      atlasMatch
        ? `atlas_grid_${gridN}_${mat.type}${isBasic ? '_env' : ''}`
        : `basic_env_${mat.type}`;

    const sharedTint = this.sharedEnvTint;
    mat.onBeforeCompile = (shader) => {
      if (atlasMatch) {
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            '#include <common>\nattribute vec2 uv2;\nvarying vec2 vAtlasOffset;'
          )
          .replace(
            '#include <uv_vertex>',
            '#include <uv_vertex>\nvAtlasOffset = uv2;'
          );

        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            '#include <common>\nvarying vec2 vAtlasOffset;'
          )
          .replace(
            '#include <map_fragment>',
            `#ifdef USE_MAP
              vec2 cellUv = fract(vUv);
              vec2 localUv = ${padUv} + cellUv * (1.0 - 2.0 * ${padUv});
              vec2 atlasUv = vAtlasOffset + localUv * ${invGrid};
              #if __VERSION__ >= 300
                vec4 texelColor = textureGrad(map, atlasUv, dFdx(vUv) * ${gradScale}, dFdy(vUv) * ${gradScale});
              #else
                vec4 texelColor = texture2D(map, atlasUv);
              #endif
              texelColor = mapTexelToLinear(texelColor);
              diffuseColor *= texelColor;
            #endif`
          );
      }

      if (isBasic) {
        shader.uniforms.uEnvLightTint = sharedTint;
        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            '#include <common>\nuniform vec3 uEnvLightTint;'
          )
          .replace(
            'vec3 outgoingLight = reflectedLight.indirectDiffuse;',
            'vec3 outgoingLight = reflectedLight.indirectDiffuse * uEnvLightTint;'
          );
      }
    };
    mat.userData._shaderPatched = true;
    mat.needsUpdate = true;
  }

  convertMaterialForMode(m) {
    if (m.transparent) {
      m.depthWrite = false;
    }
    if (this.liteMode && m.isMeshStandardMaterial) {
      if (!m.userData._liteMat) {
        const lm = new THREE.MeshBasicMaterial({
          name: m.name,
          color: m.color ? m.color.clone() : new THREE.Color(0xffffff),
          map: m.map || null,
          vertexColors: m.vertexColors,
          skinning: !!m.skinning,
          transparent: m.transparent,
          opacity: m.opacity,
          alphaTest: m.alphaTest,
          side: m.side,
        });
        this.patchMaterialShader(lm);
        lm.userData._origMat = m;
        m.userData._liteMat = lm;
      }
      return m.userData._liteMat;
    } else if (!this.liteMode && m.userData && m.userData._origMat) {
      this.patchMaterialShader(m.userData._origMat);
      return m.userData._origMat;
    }
    this.patchMaterialShader(m);
    return m;
  }

  applyMaterialMode(root) {
    root.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      obj.castShadow = false;
      obj.receiveShadow = false;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      const converted = mats.map((m) => this.convertMaterialForMode(m));
      obj.material = Array.isArray(obj.material) ? converted : converted[0];
    });
  }

  addInstancedProp(arch, refKey, instData) {
    const meta = this.propsMeta[arch];
    if (!meta) return;

    let pool = this.propPools.get(arch);
    if (!pool) {
      pool = {
        arch,
        url: `${this.baseUrl}${meta.url}`,
        maxCount: Math.max(32, meta.count + 32),
        activeCount: 0,
        meshes: [],
        keyToSlot: new Map(),
        slotToKey: new Map(),
        instancePositions: new Map(),
        worldBox: new THREE.Box3(),
        dirtyBounds: true,
        pending: new Map(),
        loaded: false,
        loading: false,
      };
      this.propPools.set(arch, pool);
    }

    if (!pool.loaded) {
      pool.pending.set(refKey, instData);
      if (!pool.loading) {
        pool.loading = true;
        this.loadGlb(pool.url).then((gltf) => {
          const dummy = new THREE.Object3D();
          gltf.scene.updateMatrixWorld(true);
          gltf.scene.traverse((child) => {
            if (!child.isMesh) return;
            const geo = child.geometry.clone();
            geo.applyMatrix4(child.matrixWorld);
            const mat = Array.isArray(child.material)
              ? child.material.map((m) => this.convertMaterialForMode(m))
              : this.convertMaterialForMode(child.material);
            const im = new THREE.InstancedMesh(geo, mat, pool.maxCount);
            im.count = 0;
            im.frustumCulled = false; // Handled cleanly via pool.worldBox in cullInstancedPools()
            im.userData = { isInstancedProp: true, arch };
            this.instancedGroup.add(im);
            pool.meshes.push(im);
          });
          pool.loaded = true;
          pool.loading = false;
          pool.pending.forEach((data, rKey) => this.commitInstancedSlot(pool, rKey, data, dummy));
          pool.pending.clear();
        }).catch(() => {
          pool.loading = false;
        });
      }
      return;
    }

    this.commitInstancedSlot(pool, refKey, instData);
  }

  commitInstancedSlot(pool, refKey, instData, reusableObj) {
    if (pool.keyToSlot.has(refKey) || pool.activeCount >= pool.maxCount) return;
    const slot = pool.activeCount++;
    pool.keyToSlot.set(refKey, slot);
    pool.slotToKey.set(slot, refKey);
    pool.instancePositions.set(refKey, new THREE.Vector3(instData.pos[0], instData.pos[1], instData.pos[2]));
    pool.dirtyBounds = true;

    const obj = reusableObj || new THREE.Object3D();
    obj.position.set(instData.pos[0], instData.pos[1], instData.pos[2]);
    obj.quaternion.set(instData.rot[0], instData.rot[1], instData.rot[2], instData.rot[3]);
    const sc = instData.scale || [1, 1, 1];
    obj.scale.set(sc[0], sc[1], sc[2]);
    obj.updateMatrix();

    for (const im of pool.meshes) {
      im.setMatrixAt(slot, obj.matrix);
      im.count = pool.activeCount;
      im.instanceMatrix.needsUpdate = true;
    }
  }

  removeInstancedProp(arch, refKey) {
    const pool = this.propPools.get(arch);
    if (!pool) return;
    if (!pool.loaded) {
      pool.pending.delete(refKey);
      return;
    }
    if (!pool.keyToSlot.has(refKey)) return;

    const slot = pool.keyToSlot.get(refKey);
    const lastSlot = pool.activeCount - 1;
    if (slot !== lastSlot) {
      const lastKey = pool.slotToKey.get(lastSlot);
      const tmpMat = new THREE.Matrix4();
      for (const im of pool.meshes) {
        im.getMatrixAt(lastSlot, tmpMat);
        im.setMatrixAt(slot, tmpMat);
      }
      pool.keyToSlot.set(lastKey, slot);
      pool.slotToKey.set(slot, lastKey);
    }

    pool.keyToSlot.delete(refKey);
    pool.slotToKey.delete(lastSlot);
    pool.instancePositions.delete(refKey);
    pool.dirtyBounds = true;
    pool.activeCount--;
    for (const im of pool.meshes) {
      im.count = pool.activeCount;
      im.instanceMatrix.needsUpdate = true;
    }
  }

  updateDebugGridColors(centerGx, centerGz) {
    this.debugGridGroup.children.forEach((line) => {
      const key = line.userData.key;
      const rec = this.activeTiles.get(key);
      if (key === `${centerGx}_${centerGz}`) {
        line.material.color.setHex(0xf59e0b);
        line.material.opacity = 0.9;
      } else if (rec && rec.activeLevel === 'lod0') {
        line.material.color.setHex(0x10b981);
        line.material.opacity = 0.5;
      } else if (rec && rec.activeLevel === 'lod1') {
        line.material.color.setHex(0x3b82f6);
        line.material.opacity = 0.32;
      } else {
        line.material.color.setHex(0x38bdf8);
        line.material.opacity = 0.08;
      }
    });
  }

  deepDispose(root) {
    root.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m.map) m.map.dispose();
          if (m.userData?._liteMat) m.userData._liteMat.dispose();
          if (m.userData?._origMat) m.userData._origMat.dispose();
          m.dispose();
        }
      }
    });
  }

  notifyStats() {
    if (!this.onStatsChange) return;
    let lod0 = 0;
    let lod1 = 0;
    this.activeTiles.forEach((r) => {
      if (r.activeLevel === 'lod0') lod0++;
      else if (r.activeLevel === 'lod1') lod1++;
    });
    let activeInstanced = 0;
    this.propPools.forEach((p) => { activeInstanced += p.activeCount; });

    this.onStatsChange({
      grid: [this.currentGx ?? 0, this.currentGz ?? 0],
      lod0Count: lod0,
      lod1Count: lod1,
      totalChunks: Object.keys(this.chunksMeta).length,
      instancedProps: activeInstanced,
      propPools: this.propPools.size,
      culledPools: this.culledPoolsCount,
      lruCount: this.lruCache.size,
      totalUnloads: this.totalUnloads,
    });
  }
}
