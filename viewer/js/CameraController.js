/**
 * CameraController.js
 * - Orbit (Bird's-eye)
 * - Walk (SpatialCollisionGrid 12x12m capsule push-out + 5-point foot disk + sub-stepping)
 * - Fly (Free 6DoF flight with Q/E + Shift boost)
 */

function closestPointOnTriangle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, out) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    out.x = ax; out.y = ay; out.z = az;
    return;
  }

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    out.x = bx; out.y = by; out.z = bz;
    return;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    out.x = ax + abx * v; out.y = ay + aby * v; out.z = az + abz * v;
    return;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    out.x = cx; out.y = cy; out.z = cz;
    return;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    out.x = ax + acx * w; out.y = ay + acy * w; out.z = az + acz * w;
    return;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    out.x = bx + (cx - bx) * w; out.y = by + (cy - by) * w; out.z = bz + (cz - bz) * w;
    return;
  }

  const denom = 1.0 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  out.x = ax + abx * v + acx * w;
  out.y = ay + aby * v + acy * w;
  out.z = az + abz * v + acz * w;
}

class SpatialCollisionCache {
  constructor(cellSize = 12.0, maxChunks = 16) {
    this.cellSize = cellSize;
    this.maxChunks = maxChunks;
    this.cache = new Map(); // group.uuid -> Map<"cx_cz", number[]>

    // Reusable scratch vectors (zero per-frame GC)
    this._v0 = new THREE.Vector3();
    this._v1 = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._e1 = new THREE.Vector3();
    this._e2 = new THREE.Vector3();
    this._pvec = new THREE.Vector3();
    this._tvec = new THREE.Vector3();
    this._qvec = new THREE.Vector3();
    this._closestPt = new THREE.Vector3();
    this._mat = new THREE.Matrix4();
  }

  getChunkGrid(chunkGroup) {
    const key = chunkGroup.uuid;
    if (this.cache.has(key)) {
      // Refresh LRU order
      const g = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, g);
      return g;
    }

    const cells = new Map();
    const cs = this.cellSize;
    const v0 = this._v0;
    const v1 = this._v1;
    const v2 = this._v2;

    chunkGroup.updateMatrixWorld(true);
    chunkGroup.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry) return;
      if (obj.material && obj.material.transparent) return; // Skip glass/decals for walk collision
      const geo = obj.geometry;
      const posAttr = geo.attributes.position;
      if (!posAttr) return;

      const idx = geo.index;
      const count = idx ? idx.count : posAttr.count;
      const mw = obj.matrixWorld;

      for (let i = 0; i + 2 < count; i += 3) {
        const i0 = idx ? idx.getX(i) : i;
        const i1 = idx ? idx.getX(i + 1) : i + 1;
        const i2 = idx ? idx.getX(i + 2) : i + 2;

        v0.fromBufferAttribute(posAttr, i0).applyMatrix4(mw);
        v1.fromBufferAttribute(posAttr, i1).applyMatrix4(mw);
        v2.fromBufferAttribute(posAttr, i2).applyMatrix4(mw);

        const minX = Math.floor(Math.min(v0.x, v1.x, v2.x) / cs);
        const maxX = Math.floor(Math.max(v0.x, v1.x, v2.x) / cs);
        const minZ = Math.floor(Math.min(v0.z, v1.z, v2.z) / cs);
        const maxZ = Math.floor(Math.max(v0.z, v1.z, v2.z) / cs);

        // Skip giant runaway triangles spanning > 24 cells (288m)
        if ((maxX - minX) > 24 || (maxZ - minZ) > 24) continue;

        for (let cx = minX; cx <= maxX; cx++) {
          for (let cz = minZ; cz <= maxZ; cz++) {
            const ckey = `${cx}_${cz}`;
            let arr = cells.get(ckey);
            if (!arr) {
              arr = [];
              cells.set(ckey, arr);
            }
            arr.push(v0.x, v0.y, v0.z, v1.x, v1.y, v1.z, v2.x, v2.y, v2.z);
          }
        }
      }
    });

    this.cache.set(key, cells);
    while (this.cache.size > this.maxChunks) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
    return cells;
  }

  raycast(origin, dir, maxDist, chunkGroups) {
    let bestT = maxDist + 1;
    let bestNx = 0, bestNy = 1, bestNz = 0;
    let hit = false;

    const cs = this.cellSize;
    const endX = origin.x + dir.x * Math.min(maxDist, cs * 2);
    const endZ = origin.z + dir.z * Math.min(maxDist, cs * 2);
    const minCx = Math.floor(Math.min(origin.x, endX) / cs);
    const maxCx = Math.floor(Math.max(origin.x, endX) / cs);
    const minCz = Math.floor(Math.min(origin.z, endZ) / cs);
    const maxCz = Math.floor(Math.max(origin.z, endZ) / cs);

    const v0 = this._v0, v1 = this._v1, v2 = this._v2;
    const e1 = this._e1, e2 = this._e2;
    const pvec = this._pvec, tvec = this._tvec, qvec = this._qvec;

    for (let gi = 0; gi < chunkGroups.length; gi++) {
      const grid = this.getChunkGrid(chunkGroups[gi]);
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          const tris = grid.get(`${cx}_${cz}`);
          if (!tris) continue;
          for (let i = 0; i < tris.length; i += 9) {
            v0.set(tris[i], tris[i + 1], tris[i + 2]);
            v1.set(tris[i + 3], tris[i + 4], tris[i + 5]);
            v2.set(tris[i + 6], tris[i + 7], tris[i + 8]);

            e1.subVectors(v1, v0);
            e2.subVectors(v2, v0);
            pvec.crossVectors(dir, e2);
            const det = e1.dot(pvec);
            if (Math.abs(det) < 1e-6) continue;
            const invDet = 1.0 / det;

            tvec.subVectors(origin, v0);
            const u = tvec.dot(pvec) * invDet;
            if (u < 0 || u > 1) continue;

            qvec.crossVectors(tvec, e1);
            const v = dir.dot(qvec) * invDet;
            if (v < 0 || u + v > 1) continue;

            const t = e2.dot(qvec) * invDet;
            if (t >= 0 && t < bestT && t <= maxDist) {
              bestT = t;
              hit = true;
              // Compute face normal
              const nx = e1.y * e2.z - e1.z * e2.y;
              const ny = e1.z * e2.x - e1.x * e2.z;
              const nz = e1.x * e2.y - e1.y * e2.x;
              const nlen = Math.hypot(nx, ny, nz) || 1;
              bestNx = nx / nlen;
              bestNy = ny / nlen;
              bestNz = nz / nlen;
            }
          }
        }
      }
    }

    if (!hit) return null;
    return {
      distance: bestT,
      y: origin.y + dir.y * bestT,
      nx: bestNx,
      ny: bestNy,
      nz: bestNz,
    };
  }

  /**
   * Resolves horizontal overlaps for a 3-sphere player capsule against wall/obstacle triangles.
   * Keeps camera frustum clear of walls from all directions and handles acute/right-angle corners.
   */
  resolveCapsuleHorizontal(pos, eyeHeight, radius, stepHeight, chunkGroups) {
    const footY = pos.y - eyeHeight;
    const spheres = [
      { y: footY + 0.58, r: radius * 0.94 },       // shin/knee: catches railings, planters, low walls; skips <=stepHeight stairs
      { y: footY + 1.15, r: radius },              // chest: main body clearance
      { y: pos.y, r: radius * 0.96 },              // eye level: prevents camera near-plane clipping into walls
    ];

    const cs = this.cellSize;
    const cpt = this._closestPt;
    const grids = [];
    for (let gi = 0; gi < chunkGroups.length; gi++) {
      grids.push(this.getChunkGrid(chunkGroups[gi]));
    }

    // 2 solver passes eliminate corner wedging when two walls intersect
    for (let iter = 0; iter < 2; iter++) {
      let anyPush = false;
      const minCx = Math.floor((pos.x - radius) / cs);
      const maxCx = Math.floor((pos.x + radius) / cs);
      const minCz = Math.floor((pos.z - radius) / cs);
      const maxCz = Math.floor((pos.z + radius) / cs);

      for (let s = 0; s < spheres.length; s++) {
        const sy = spheres[s].y;
        const r = spheres[s].r;
        const rSq = r * r;
        const sMinX = pos.x - r, sMaxX = pos.x + r;
        const sMinY = sy - r, sMaxY = sy + r;
        const sMinZ = pos.z - r, sMaxZ = pos.z + r;

        for (let gi = 0; gi < grids.length; gi++) {
          const grid = grids[gi];
          for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cz = minCz; cz <= maxCz; cz++) {
              const tris = grid.get(`${cx}_${cz}`);
              if (!tris) continue;
              for (let i = 0; i < tris.length; i += 9) {
                const ax = tris[i], ay = tris[i + 1], az = tris[i + 2];
                const bx = tris[i + 3], by = tris[i + 4], bz = tris[i + 5];
                const cx0 = tris[i + 6], cy0 = tris[i + 7], cz0 = tris[i + 8];

                if (Math.max(ax, bx, cx0) < sMinX || Math.min(ax, bx, cx0) > sMaxX) continue;
                const triMaxY = Math.max(ay, by, cy0);
                if (triMaxY < sMinY || Math.min(ay, by, cy0) > sMaxY) continue;
                if (Math.max(az, bz, cz0) < sMinZ || Math.min(az, bz, cz0) > sMaxZ) continue;

                // Allow walking smoothly up steps/curbs whose total height is within stepHeight
                if (triMaxY <= footY + stepHeight) continue;

                // Compute face normal y to distinguish walkable slopes/ceilings from walls
                const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
                const e2x = cx0 - ax, e2y = cy0 - ay, e2z = cz0 - az;
                const nx = e1y * e2z - e1z * e2y;
                const ny = e1z * e2x - e1x * e2z;
                const nz = e1x * e2y - e1y * e2x;
                const nlen = Math.hypot(nx, ny, nz) || 1;
                const absNy = Math.abs(ny) / nlen;

                closestPointOnTriangle(pos.x, sy, pos.z, ax, ay, az, bx, by, bz, cx0, cy0, cz0, cpt);

                // Skip flat floors below stepHeight and flat overhead ceilings/lintels
                if (absNy >= 0.65 && (cpt.y <= footY + stepHeight || cpt.y >= pos.y - 0.15)) {
                  continue;
                }

                const dx = pos.x - cpt.x;
                const dy = sy - cpt.y;
                const dz = pos.z - cpt.z;
                const distSq = dx * dx + dy * dy + dz * dz;
                if (distSq >= rSq) continue;

                const reqH = Math.sqrt(Math.max(0, rSq - dy * dy));
                let hlen = Math.hypot(dx, dz);
                let ux = 0, uz = 0;
                if (hlen > 1e-5) {
                  ux = dx / hlen;
                  uz = dz / hlen;
                } else {
                  const hn = Math.hypot(nx, nz);
                  if (hn > 1e-5) {
                    ux = nx / hn;
                    uz = nz / hn;
                  } else {
                    continue;
                  }
                }

                const push = reqH - hlen;
                if (push > 1e-4) {
                  pos.x += ux * push;
                  pos.z += uz * push;
                  anyPush = true;
                }
              }
            }
          }
        }
      }
      if (!anyPush) break;
    }
  }
}

class CameraController {
  constructor(camera, domElement, orbitControls, getCollidersFn = null, isColLoadingFn = null) {
    this.camera = camera;
    this.dom = domElement;
    this.orbit = orbitControls;
    this.getColliders = getCollidersFn;
    this.isColLoading = isColLoadingFn;
    this.mode = 'orbit'; // 'orbit' | 'walk' | 'fly'

    this.keys = new Set();
    this.touchMove = { x: 0, y: 0 };
    this.yaw = 0;
    this.pitch = 0;
    this.isDragging = false;
    this.lastTouch = null;

    this.eyeHeight = 1.75;
    this.capsuleRadius = 0.44;
    this.stepHeight = 0.50;
    this.footRadius = 0.24;
    this.velY = 0;
    this.onGround = false;
    this._awaitingGround = false;
    this._hasSafePos = false;
    this._lastSafePos = new THREE.Vector3();

    this._spatialGrid = new SpatialCollisionCache(12.0, 16);
    this._downOrigin = new THREE.Vector3();
    this._downDir = new THREE.Vector3(0, -1, 0);
    this._upOrigin = new THREE.Vector3();
    this._upDir = new THREE.Vector3(0, 1, 0);
    this._moveDir = new THREE.Vector3();
    this._forward = new THREE.Vector3();
    this._right = new THREE.Vector3();

    this.bindEvents();
  }

  syncRotationFromCamera() {
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.yaw = euler.y;
    this.pitch = euler.x;
  }

  setMode(mode) {
    this.mode = mode;
    this.velY = 0;
    this._awaitingGround = false;
    this._hasSafePos = false;

    const targetNear = (mode === 'walk') ? 0.12 : 0.35;
    if (Math.abs(this.camera.near - targetNear) > 1e-4) {
      this.camera.near = targetNear;
      this.camera.updateProjectionMatrix();
    }

    if (mode === 'orbit') {
      this.orbit.enabled = true;
      const dir = this._forward;
      this.camera.getWorldDirection(dir);
      this.orbit.target.copy(this.camera.position).addScaledVector(dir, 60);
      this.orbit.update();
    } else {
      this.orbit.enabled = false;
      this.syncRotationFromCamera();
      if (mode === 'walk') {
        this.snapToGroundNow();
      }
    }
  }

  snapToGroundNow() {
    this._hasSafePos = false;
    if (!this.getColliders) {
      this._awaitingGround = true;
      return false;
    }
    const meshes = this.getColliders(this.camera.position);
    if (!meshes || meshes.length === 0) {
      this._awaitingGround = true;
      return false;
    }

    // Push out horizontally first so center probe is not inside a wall edge
    this._spatialGrid.resolveCapsuleHorizontal(
      this.camera.position,
      this.eyeHeight,
      this.capsuleRadius,
      this.stepHeight,
      meshes
    );

    const r = this.footRadius;
    const probeOffsets = [0, 0, r, 0, -r, 0, 0, r, 0, -r];
    let bestY = -Infinity;
    for (let i = 0; i < 10; i += 2) {
      this._downOrigin.set(
        this.camera.position.x + probeOffsets[i],
        this.camera.position.y + 40,
        this.camera.position.z + probeOffsets[i + 1]
      );
      const hit = this._spatialGrid.raycast(this._downOrigin, this._downDir, 260, meshes);
      if (hit && hit.y > bestY) {
        bestY = hit.y;
      }
    }

    if (bestY > -Infinity) {
      this.camera.position.y = bestY + this.eyeHeight;
      this.onGround = true;
      this.velY = 0;
      this._awaitingGround = false;
      this._lastSafePos.copy(this.camera.position);
      this._hasSafePos = true;
      return true;
    }

    this._awaitingGround = false;
    return false;
  }

  bindEvents() {
    window.addEventListener('keydown', (e) => {
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/i.test(e.target.tagName)) return;
      this.keys.add(e.code);
      if (this.mode === 'walk' && e.code === 'Space' && this.onGround) {
        this.velY = 7.8;
        this.onGround = false;
      }
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));

    this.dom.addEventListener('mousedown', (e) => {
      if (this.mode !== 'orbit' && e.button === 0) this.isDragging = true;
    });
    window.addEventListener('mouseup', () => { this.isDragging = false; });
    window.addEventListener('mousemove', (e) => {
      if (this.mode === 'orbit' || !this.isDragging) return;
      this.yaw -= e.movementX * 0.0028;
      this.pitch = Math.max(-1.48, Math.min(1.48, this.pitch - e.movementY * 0.0028));
      this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ'));
    });

    this.dom.addEventListener('touchstart', (e) => {
      if (this.mode !== 'orbit' && e.touches.length === 1) {
        this.lastTouch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      }
    }, { passive: true });

    this.dom.addEventListener('touchmove', (e) => {
      if (this.mode === 'orbit' || !this.lastTouch || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - this.lastTouch.x;
      const dy = t.clientY - this.lastTouch.y;
      this.lastTouch = { x: t.clientX, y: t.clientY };
      this.yaw -= dx * 0.004;
      this.pitch = Math.max(-1.48, Math.min(1.48, this.pitch - dy * 0.004));
      this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, 'YXZ'));
    }, { passive: true });
  }

  update(rawDt) {
    if (this.mode === 'orbit') {
      this.orbit.update();
      return;
    }

    const dt = Math.min(rawDt, 0.05);
    const boost = (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')) ? (this.mode === 'walk' ? 2.2 : 3.2) : 1.0;
    const speed = (this.mode === 'fly' ? 95 : 8.5) * boost * dt;

    const forward = this._forward.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    if (this.mode === 'walk') forward.y = 0;
    if (forward.lengthSq() > 1e-6) forward.normalize();

    const right = this._right.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
    if (this.mode === 'walk') right.y = 0;
    if (right.lengthSq() > 1e-6) right.normalize();

    let moveF = 0;
    let moveR = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) moveF += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) moveF -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) moveR += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) moveR -= 1;

    moveF += this.touchMove.y;
    moveR += this.touchMove.x;

    this._moveDir.set(0, 0, 0)
      .addScaledVector(forward, moveF)
      .addScaledVector(right, moveR);

    if (this.mode === 'fly') {
      if (this._moveDir.lengthSq() > 1e-6) {
        this._moveDir.normalize();
        this.camera.position.addScaledVector(this._moveDir, speed);
      }
      if (this.keys.has('KeyE') || this.keys.has('Space')) this.camera.position.y += speed;
      if (this.keys.has('KeyQ') || this.keys.has('ControlLeft')) this.camera.position.y -= speed;
      return;
    }

    // --- WALK MODE ---
    const colliders = this.getColliders ? this.getColliders(this.camera.position) : null;
    const hasColliders = !!(colliders && colliders.length > 0);
    const colLoading = this.isColLoading ? this.isColLoading(this.camera.position) : false;

    if (!hasColliders) {
      if (this._moveDir.lengthSq() > 1e-6) {
        this._moveDir.normalize();
        this.camera.position.addScaledVector(this._moveDir, speed);
      }
      if (colLoading) {
        // Native collision chunk under player is still downloading; pause gravity briefly
        this.velY = 0;
        this._awaitingGround = true;
        return;
      }
      // Over open ocean / outside bounds without collision geometry: fall gently to sea level
      this.velY -= 22.0 * dt;
      this.camera.position.y += this.velY * dt;
      if (this.camera.position.y <= this.eyeHeight) {
        this.camera.position.y = this.eyeHeight;
        this.velY = 0;
        this.onGround = true;
      } else {
        this.onGround = false;
      }
      return;
    }

    if (this._awaitingGround) {
      this.snapToGroundNow();
    }

    // 1. Sub-stepped horizontal movement + 3-sphere capsule push-out
    const hasMove = this._moveDir.lengthSq() > 1e-6;
    if (hasMove) {
      this._moveDir.normalize();
      const subSteps = Math.max(1, Math.min(8, Math.ceil(speed / 0.16)));
      const stepDist = speed / subSteps;
      for (let s = 0; s < subSteps; s++) {
        this.camera.position.addScaledVector(this._moveDir, stepDist);
        this._spatialGrid.resolveCapsuleHorizontal(
          this.camera.position,
          this.eyeHeight,
          this.capsuleRadius,
          this.stepHeight,
          colliders
        );
      }
    } else {
      // Push out even when stationary in case a newly streamed LOD0 mesh overlaps player
      this._spatialGrid.resolveCapsuleHorizontal(
        this.camera.position,
        this.eyeHeight,
        this.capsuleRadius,
        this.stepHeight,
        colliders
      );
    }

    // 2. Vertical movement (jump ceiling guard + gravity + 5-point foot disk)
    const prevOnGround = this.onGround;
    const prevFootY = this.camera.position.y - this.eyeHeight;

    if (this.velY > 0.1) {
      this._upOrigin.set(this.camera.position.x, this.camera.position.y + 0.05, this.camera.position.z);
      const ceilHit = this._spatialGrid.raycast(this._upOrigin, this._upDir, this.velY * dt + 0.25, colliders);
      if (ceilHit) {
        this.velY = 0;
      }
    }

    this.velY -= 22.0 * dt;
    this.camera.position.y += this.velY * dt;

    const footY = this.camera.position.y - this.eyeHeight;
    const probeTopY = Math.max(prevFootY, footY) + this.stepHeight + 0.18;
    const supportMaxDist = probeTopY - (footY - 0.65);
    const fallMaxDist = probeTopY - (footY - 42.0);
    const r = this.footRadius;

    let supportY = -Infinity;
    let supportCount = 0;
    let fallY = -Infinity;

    for (let p = 0; p < 5; p++) {
      const ox = p === 1 ? r : (p === 2 ? -r : 0);
      const oz = p === 3 ? r : (p === 4 ? -r : 0);
      this._downOrigin.set(this.camera.position.x + ox, probeTopY, this.camera.position.z + oz);
      const hit = this._spatialGrid.raycast(this._downOrigin, this._downDir, fallMaxDist, colliders);
      if (!hit) continue;

      if (hit.distance <= supportMaxDist && Math.abs(hit.ny) >= 0.35) {
        supportCount++;
        if (hit.y > supportY) supportY = hit.y;
      } else if (hit.y <= prevFootY + this.stepHeight && hit.y > fallY) {
        fallY = hit.y;
      }
    }

    if (this.velY <= 0.1) {
      if (supportY > -Infinity && (prevOnGround || footY <= supportY + 0.14)) {
        this.camera.position.y = supportY + this.eyeHeight;
        this.velY = 0;
        this.onGround = true;
        if (supportCount >= 3 && supportY > 1.0) {
          this._lastSafePos.copy(this.camera.position);
          this._hasSafePos = true;
        }
      } else if (fallY > -Infinity && footY <= fallY + 0.12) {
        this.camera.position.y = fallY + this.eyeHeight;
        this.velY = 0;
        this.onGround = true;
      } else {
        this.onGround = false;
      }
    } else {
      this.onGround = false;
    }

    // 3. Fall-through safety rescue & sea-level clamp
    if (prevOnGround && !this.onGround && (prevFootY - footY) > 1.2) {
      this._upOrigin.set(this.camera.position.x, this.camera.position.y, this.camera.position.z);
      const overhead = this._spatialGrid.raycast(this._upOrigin, this._upDir, 8.0, colliders);
      if (overhead && Math.abs(overhead.y - prevFootY) < 1.5) {
        this.camera.position.y = overhead.y + this.eyeHeight;
        this.velY = 0;
        this.onGround = true;
      }
    }

    if (this.camera.position.y < -1.5 && this._hasSafePos) {
      this.camera.position.copy(this._lastSafePos);
      this.velY = 0;
      this.onGround = true;
    } else if (this.camera.position.y < this.eyeHeight) {
      this.camera.position.y = this.eyeHeight;
      this.velY = 0;
      this.onGround = true;
    }
  }
}
