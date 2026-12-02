/**
 * main.js - GTA5 Web3D v3 (Texture Atlas + 3-Tier Mesh Quality + Frustum Culling + Grounded Walk)
 */

const container = document.getElementById('canvas-container');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0c162d);
scene.fog = new THREE.FogExp2(0x0c162d, 0.00045);

const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.35, 3500);
camera.position.set(-180, 95, 180);

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
renderer.outputEncoding = THREE.sRGBEncoding;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
container.appendChild(renderer.domElement);

const orbitControls = new THREE.OrbitControls(camera, renderer.domElement);
orbitControls.target.set(0, 12, 0);
orbitControls.enableDamping = true;
orbitControls.dampingFactor = 0.08;
orbitControls.maxDistance = 2400;
orbitControls.minDistance = 1.5;

const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 1.15);
scene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfff7ed, 1.65);
sunLight.position.set(220, 380, 240);
scene.add(sunLight);

const oceanGeo = new THREE.PlaneGeometry(10000, 10000);
oceanGeo.rotateX(-Math.PI / 2);
const oceanMat = new THREE.MeshBasicMaterial({ color: 0x0a2540, transparent: true, opacity: 0.92 });
const oceanMesh = new THREE.Mesh(oceanGeo, oceanMat);
oceanMesh.position.y = 0;
scene.add(oceanMesh);

// HUD elements
const elFps = document.getElementById('stat-fps');
const elDc = document.getElementById('stat-dc');
const elTris = document.getElementById('stat-tris');
const elGpu = document.getElementById('stat-gpu');
const elChunks = document.getElementById('stat-chunks');
const elInst = document.getElementById('stat-inst');
const elPos = document.getElementById('stat-pos');
const elUnloads = document.getElementById('stat-unloads');
const elInspect = document.getElementById('inspect-badge');
const elLoading = document.getElementById('loading-overlay');
const radarCanvas = document.getElementById('radar-canvas');
const radarCtx = radarCanvas.getContext('2d');

const streamer = new TileStreamer(scene, {
  baseUrl: '/output/',
  nearRadius: 1,
  farRadius: 4,
  meshQuality: 'high',
  liteMode: true,
  maxConcurrent: 4,
  onStatsChange: (s) => {
    elChunks.textContent = `LOD0(${streamer.meshQuality.toUpperCase()}): ${s.lod0Count} | LOD1: ${s.lod1Count} / ${s.totalChunks}`;
    elInst.textContent = `${s.instancedProps} 实例 (裁剪 ${s.culledPools}/${s.propPools} 池)`;
    elUnloads.textContent = `缓存 ${s.lruCount} / 释放 ${s.totalUnloads}`;
  },
});

const camCtrl = new CameraController(
  camera,
  renderer.domElement,
  orbitControls,
  (pos) => streamer.getCollisionMeshesNear(pos),
  (pos) => streamer.isCollisionLoadingAt(pos)
);

// Environment, Day/Night, Sky, Water & Schedule System
const elEnvPanel = document.getElementById('env-panel');
const elEnvDate = document.getElementById('env-date');
const elEnvClock = document.getElementById('env-clock');
const elEnvSlider = document.getElementById('env-time-slider');
const elEnvPlay = document.getElementById('env-play-btn');
const elEnvModeSchedule = document.getElementById('env-mode-schedule');
const elEnvReload = document.getElementById('env-reload-btn');
const elEnvStatus = document.getElementById('env-status');
const elEnvFogLevel = document.getElementById('env-fog-level');
const elEnvRainLevel = document.getElementById('env-rain-level');
const elEnvThunderLevel = document.getElementById('env-thunder-level');

if (elEnvPanel) {
  ['pointerdown', 'mousedown', 'touchstart', 'wheel'].forEach((evt) => {
    elEnvPanel.addEventListener(evt, (e) => e.stopPropagation());
  });
}

function formatOverridesBadge(ov) {
  if (!ov) return '';
  const entries = Object.entries(ov);
  if (!entries.length) return '';
  return ' | ' + entries.map(([k, v]) => `${k}=${v}`).join(' ');
}

function syncEnvUi(st, customNote = '') {
  if (!st) return;
  if (elEnvDate.value !== st.dateStr) elEnvDate.value = st.dateStr;
  elEnvClock.textContent = st.hourFormatted;
  if (Math.abs(Number(elEnvSlider.value) - st.timeMinutes) >= 1) {
    elEnvSlider.value = Math.round(st.timeMinutes);
  }
  elEnvPlay.textContent = st.playing ? '⏸ 暂停' : '▶ 播放';
  elEnvPlay.classList.toggle('active', st.playing);

  document.querySelectorAll('.btn-speed').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.speed) === st.timeSpeed);
  });

  elEnvModeSchedule.classList.toggle('active', st.mode === 'schedule');
  document.querySelectorAll('.btn-weather').forEach((b) => {
    b.classList.toggle('active', st.mode === 'manual' && b.dataset.weather === st.activeWeather);
  });

  if (st.uiOverrides) {
    if (elEnvFogLevel && elEnvFogLevel.value !== st.uiOverrides.fogLevel) {
      elEnvFogLevel.value = st.uiOverrides.fogLevel;
    }
    if (elEnvRainLevel && elEnvRainLevel.value !== st.uiOverrides.rainLevel) {
      elEnvRainLevel.value = st.uiOverrides.rainLevel;
    }
    if (elEnvThunderLevel && elEnvThunderLevel.value !== st.uiOverrides.thunderLevel) {
      elEnvThunderLevel.value = st.uiOverrides.thunderLevel;
    }
  }

  if (customNote) {
    elEnvStatus.innerHTML = customNote;
    return;
  }

  if (st.mode === 'schedule') {
    const wLabel = EnvironmentSystem.getWeatherLabel(st.activeWeather);
    if (st.matchedRule) {
      const r = st.matchedRule;
      elEnvStatus.innerHTML = `当前: <strong>${wLabel}</strong> · 日程 #${r.lineNo} [${r.date} ${r.timeRange}]${formatOverridesBadge(st.overrides)} (共 ${st.ruleCount} 条)`;
    } else {
      elEnvStatus.innerHTML = `当前: <strong>${wLabel}</strong> · 日程无匹配项 (使用默认晴朗)`;
    }
  } else {
    elEnvStatus.innerHTML = `当前: <strong>${EnvironmentSystem.getWeatherLabel(st.activeWeather)}</strong> · 手动天气覆盖模式`;
  }
}

const envSys = new EnvironmentSystem({
  scene,
  renderer,
  camera,
  hemiLight,
  sunLight,
  oceanMesh,
  streamer,
  baseUrl: '/output/',
  defaultDate: elEnvDate.value || '2026-11-18',
  defaultMinutes: Number(elEnvSlider.value || 720),
  onStateChange: (st) => syncEnvUi(st),
});

elEnvDate.addEventListener('change', () => {
  envSys.setDate(elEnvDate.value);
});
elEnvSlider.addEventListener('input', () => {
  envSys.setTimeMinutes(Number(elEnvSlider.value));
});
elEnvPlay.addEventListener('click', () => {
  envSys.setPlaying(!envSys.playing);
});
document.querySelectorAll('.btn-speed').forEach((b) => {
  b.addEventListener('click', () => {
    envSys.setTimeSpeed(Number(b.dataset.speed));
  });
});
elEnvModeSchedule.addEventListener('click', () => {
  envSys.setMode('schedule');
});
document.querySelectorAll('.btn-weather').forEach((b) => {
  b.addEventListener('click', () => {
    envSys.setManualWeather(b.dataset.weather);
  });
});
if (elEnvFogLevel) {
  elEnvFogLevel.addEventListener('change', () => {
    envSys.setUiOverrides({ fogLevel: elEnvFogLevel.value });
  });
}
if (elEnvRainLevel) {
  elEnvRainLevel.addEventListener('change', () => {
    envSys.setUiOverrides({ rainLevel: elEnvRainLevel.value });
  });
}
if (elEnvThunderLevel) {
  elEnvThunderLevel.addEventListener('change', () => {
    envSys.setUiOverrides({ thunderLevel: elEnvThunderLevel.value });
  });
}
elEnvReload.addEventListener('click', async () => {
  elEnvReload.disabled = true;
  try {
    const info = await envSys.reloadSchedule();
    const st = envSys.getState();
    const ruleText = info.matchedRule
      ? `#${info.matchedRule.lineNo} [${info.matchedRule.date} ${info.matchedRule.timeRange}]`
      : '无匹配(默认晴朗)';
    syncEnvUi(
      st,
      `✅ 已重载日程表 (${info.ruleCount} 条) · <strong>${EnvironmentSystem.getWeatherLabel(st.activeWeather)}</strong> · 匹配 ${ruleText}${formatOverridesBadge(info.overrides)}`
    );
  } catch (err) {
    elEnvStatus.textContent = `❌ 重载失败: ${err.message}`;
  } finally {
    elEnvReload.disabled = false;
  }
});

function setActiveBtn(groupSelector, activeId) {
  document.querySelectorAll(groupSelector).forEach((b) => b.classList.remove('active'));
  const el = document.getElementById(activeId);
  if (el) el.classList.add('active');
}

document.getElementById('btn-mode-orbit').onclick = () => {
  streamer.setWalkCollisionEnabled(false);
  camCtrl.setMode('orbit');
  setActiveBtn('.btn-mode', 'btn-mode-orbit');
  document.getElementById('touch-joystick').style.display = 'none';
};
document.getElementById('btn-mode-walk').onclick = () => {
  streamer.setWalkCollisionEnabled(true, camera.position);
  camCtrl.setMode('walk');
  setActiveBtn('.btn-mode', 'btn-mode-walk');
  if ('ontouchstart' in window) document.getElementById('touch-joystick').style.display = 'block';
};
document.getElementById('btn-mode-fly').onclick = () => {
  streamer.setWalkCollisionEnabled(false);
  camCtrl.setMode('fly');
  setActiveBtn('.btn-mode', 'btn-mode-fly');
  if ('ontouchstart' in window) document.getElementById('touch-joystick').style.display = 'block';
};

document.getElementById('btn-range-lite').onclick = () => {
  streamer.setRadii(1, 2);
  setActiveBtn('.btn-range', 'btn-range-lite');
};
document.getElementById('btn-range-std').onclick = () => {
  streamer.setRadii(1, 4);
  setActiveBtn('.btn-range', 'btn-range-std');
};
document.getElementById('btn-range-wide').onclick = () => {
  streamer.setRadii(2, 7);
  setActiveBtn('.btn-range', 'btn-range-wide');
};

document.getElementById('btn-tier-high').onclick = () => {
  streamer.setMeshQuality('high');
  setActiveBtn('.btn-tier', 'btn-tier-high');
};
document.getElementById('btn-tier-med').onclick = () => {
  streamer.setMeshQuality('med');
  setActiveBtn('.btn-tier', 'btn-tier-med');
};
document.getElementById('btn-tier-low').onclick = () => {
  streamer.setMeshQuality('low');
  setActiveBtn('.btn-tier', 'btn-tier-low');
};

const btnLite = document.getElementById('btn-toggle-lite');
let liteOn = true;
btnLite.onclick = () => {
  liteOn = !liteOn;
  streamer.setLiteMode(liteOn);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, liteOn ? 1.5 : 2));
  btnLite.classList.toggle('active', liteOn);
};

const btnGrid = document.getElementById('btn-toggle-grid');
let gridOn = true;
btnGrid.onclick = () => {
  gridOn = !gridOn;
  streamer.setDebugGridVisible(gridOn);
  btnGrid.classList.toggle('active', gridOn);
};

// Click to inspect mesh
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
renderer.domElement.addEventListener('click', (e) => {
  if (camCtrl.mode !== 'orbit') return;
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  const targets = [...streamer.rootGroup.children, ...streamer.instancedGroup.children];
  const hits = raycaster.intersectObjects(targets, true);
  if (hits.length > 0) {
    const hit = hits[0];
    let obj = hit.object;
    while (obj && !obj.userData?.chunkKey && !obj.userData?.isInstancedProp) {
      obj = obj.parent;
    }
    if (obj?.userData?.isInstancedProp) {
      elInspect.textContent = `Instanced Prop: ${obj.userData.arch} | Pos: (${hit.point.x.toFixed(1)}, ${hit.point.y.toFixed(1)}, ${hit.point.z.toFixed(1)})`;
      elInspect.style.display = 'block';
    } else if (obj?.userData?.chunkKey) {
      const u = obj.userData;
      elInspect.textContent = `Chunk [${u.chunkKey}] (${u.level.toUpperCase()} / ${u.tier?.toUpperCase() || ''}) | Entities: ${u.entities?.length || 0} | Hit: (${hit.point.x.toFixed(1)}, ${hit.point.y.toFixed(1)}, ${hit.point.z.toFixed(1)})`;
      elInspect.style.display = 'block';
    }
  } else {
    elInspect.style.display = 'none';
  }
});

// Touch virtual joystick
const joy = document.getElementById('touch-joystick');
const knob = document.getElementById('joy-knob');
let joyActive = false;
joy.addEventListener('touchstart', (e) => { joyActive = true; e.stopPropagation(); }, { passive: true });
joy.addEventListener('touchmove', (e) => {
  if (!joyActive) return;
  e.stopPropagation();
  const rect = joy.getBoundingClientRect();
  const t = e.touches[0];
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const maxR = rect.width / 2 - 16;
  let dx = t.clientX - cx;
  let dy = t.clientY - cy;
  const len = Math.hypot(dx, dy);
  if (len > maxR) { dx = (dx / len) * maxR; dy = (dy / len) * maxR; }
  knob.style.transform = `translate(${dx}px, ${dy}px)`;
  camCtrl.touchMove.x = dx / maxR;
  camCtrl.touchMove.y = -dy / maxR;
}, { passive: true });
joy.addEventListener('touchend', () => {
  joyActive = false;
  knob.style.transform = 'translate(0px, 0px)';
  camCtrl.touchMove.x = 0;
  camCtrl.touchMove.y = 0;
});

function drawRadar() {
  const w = radarCanvas.width;
  const h = radarCanvas.height;
  radarCtx.clearRect(0, 0, w, h);
  radarCtx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  radarCtx.fillRect(0, 0, w, h);

  if (!streamer.worldIndex) return;
  const b = streamer.worldIndex.bounds;
  const spanX = Math.max(1, b.maxGx - b.minGx + 1);
  const spanZ = Math.max(1, b.maxGz - b.minGz + 1);
  const cell = Math.min((w - 16) / spanX, (h - 16) / spanZ);
  const offX = (w - spanX * cell) / 2;
  const offY = (h - spanZ * cell) / 2;

  Object.values(streamer.chunksMeta).forEach((c) => {
    const key = `${c.gx}_${c.gz}`;
    const rec = streamer.activeTiles.get(key);
    const x = offX + (c.gx - b.minGx) * cell;
    const y = offY + (c.gz - b.minGz) * cell;

    if (key === `${streamer.currentGx}_${streamer.currentGz}`) {
      radarCtx.fillStyle = '#f59e0b';
    } else if (rec && rec.activeLevel === 'lod0') {
      radarCtx.fillStyle = '#10b981';
    } else if (rec && rec.activeLevel === 'lod1') {
      radarCtx.fillStyle = '#3b82f6';
    } else {
      radarCtx.fillStyle = 'rgba(148, 163, 184, 0.22)';
    }
    radarCtx.fillRect(x + 1, y + 1, Math.max(2, cell - 2), Math.max(2, cell - 2));
  });

  const pgx = camera.position.x / streamer.chunkSize;
  const pgz = camera.position.z / streamer.chunkSize;
  const px = offX + (pgx - b.minGx) * cell;
  const py = offY + (pgz - b.minGz) * cell;
  radarCtx.fillStyle = '#ef4444';
  radarCtx.beginPath();
  radarCtx.arc(px, py, 3.5, 0, Math.PI * 2);
  radarCtx.fill();
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let lastTime = performance.now();
let frames = 0;
let fpsAccum = 0;
const camDir = new THREE.Vector3();

function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.1, (now - lastTime) / 1000);
  lastTime = now;

  camCtrl.update(dt);
  envSys.update(dt);
  camera.getWorldDirection(camDir);
  streamer.update(camera.position, camDir, camera);
  renderer.render(scene, camera);

  frames++;
  fpsAccum += dt;
  if (fpsAccum >= 0.4) {
    const fps = Math.round(frames / fpsAccum);
    elFps.textContent = `${fps} FPS`;
    elDc.textContent = `${renderer.info.render.calls}`;
    elTris.textContent = `${(renderer.info.render.triangles / 1000).toFixed(1)}k`;
    elGpu.textContent = `Geo ${renderer.info.memory.geometries} / Tex ${renderer.info.memory.textures}`;
    elPos.textContent = `${camera.position.x.toFixed(0)}, ${camera.position.y.toFixed(0)}, ${camera.position.z.toFixed(0)}`;
    if (camCtrl.mode === 'walk') {
      const gx = Math.floor(camera.position.x / streamer.chunkSize);
      const gz = Math.floor(camera.position.z / streamer.chunkSize);
      const key = `${gx}_${gz}`;
      const ce = streamer.colCache.get(key);
      let tris = 0;
      if (ce?.group) {
        ce.group.traverse((o) => {
          if (o.isMesh && o.geometry) {
            tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
          }
        });
      }
      elUnloads.textContent = `Col ${key}:${ce?.status || 'none'}(${Math.round(tris)}t) g=${camCtrl.onGround ? 1 : 0}`;
    }
    drawRadar();
    frames = 0;
    fpsAccum = 0;
  }
}

async function setupLandmarks(worldIndex) {
  const row = document.getElementById('landmarks-row');
  let list = [];

  // 优先加载用户可自由编辑的纯文本配置 map_landmarks.txt
  try {
    const res = await fetch(`/output/config/map_landmarks.txt?t=${Date.now()}`);
    if (res.ok) {
      const text = await res.text();
      const lines = text.split('\n');
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split('|').map(s => s.trim());
        if (parts.length >= 4) {
          const name = parts[0];
          const category = parts[1];
          const pos = parts[2].split(',').map(s => parseFloat(s.trim()));
          const target = parts[3].split(',').map(s => parseFloat(s.trim()));
          if (pos.length === 3 && target.length === 3 && !pos.some(isNaN) && !target.some(isNaN)) {
            list.push({ name, category, pos, target });
          }
        }
      }
    }
  } catch (e) {
    console.warn('[main.js] 读取 map_landmarks.txt 失败，回退到索引默认地标:', e);
  }

  if (!list.length) {
    list = worldIndex.landmarks || [];
  }
  if (!list.length) return;

  row.style.display = 'flex';
  row.innerHTML = '<span class="dock-label">地标:</span>';
  list.forEach((lm, idx) => {
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = lm.name;
    if (lm.category) btn.title = `[${lm.category}] 点击传送`;
    btn.onclick = () => {
      camera.position.set(lm.pos[0], lm.pos[1], lm.pos[2]);
      orbitControls.target.set(lm.target[0], lm.target[1], lm.target[2]);
      if (camCtrl.mode === 'orbit') {
        orbitControls.update();
      } else {
        camera.lookAt(orbitControls.target);
        camCtrl.syncRotationFromCamera();
      }
      camera.getWorldDirection(camDir);
      streamer.refresh(camera.position, camDir, true);
      if (camCtrl.mode === 'walk') {
        streamer.ensureCollisionNear(camera.position);
        camCtrl.snapToGroundNow();
      }
    };
    row.appendChild(btn);
    if (idx === 0) {
      camera.position.set(lm.pos[0], lm.pos[1], lm.pos[2]);
      orbitControls.target.set(lm.target[0], lm.target[1], lm.target[2]);
      orbitControls.update();
    }
  });
}

(async () => {
  try {
    const [worldIndex] = await Promise.all([
      streamer.init(),
      envSys.init(),
    ]);
    syncEnvUi(envSys.getState());
    await setupLandmarks(worldIndex);
    camera.getWorldDirection(camDir);
    streamer.update(camera.position, camDir, camera);
    elLoading.style.display = 'none';
    requestAnimationFrame(animate);
  } catch (err) {
    document.getElementById('loading-title').textContent = '未检测到已构建的地图数据';
    document.getElementById('loading-sub').textContent =
      `${err.message} — 请先运行 python run_pipeline.py --gtav "<GTA5安装目录>" 抽取并烘焙本地正版游戏地图。`;
  }
})();
