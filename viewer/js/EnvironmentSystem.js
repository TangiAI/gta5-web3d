/**
 * EnvironmentSystem.js (v3.5)
 * Complete GTA 5 Weather, Day/Night Cycle, Sky Dome, Animated Water, Rain & Schedule Engine.
 * - Driven by native GTA5 time.xml / weather.xml / water.xml (output/config/gta5_env_native.json)
 * - Live-reloadable plain-text schedule (output/config/weather_schedule.txt)
 * - Zero per-frame heap allocations in update()
 */

const WEATHER_LABELS_ZH = {
  EXTRASUNNY: '晴空万里',
  CLEAR: '晴朗',
  CLOUDS: '多云',
  OVERCAST: '阴天',
  FOGGY: '大雾',
  SMOG: '雾霾',
  CLEARING: '雨后初晴',
  RAIN: '下雨',
  THUNDER: '雷暴',
  NEUTRAL: '中性光照',
  SNOW: '下雪',
  BLIZZARD: '暴风雪',
  SNOWLIGHT: '小雪',
  XMAS: '圣诞雪夜',
  HALLOWEEN: '万圣夜',
};

const WEATHER_ALIASES_ZH = {
  晴空万里: 'EXTRASUNNY',
  晴空: 'EXTRASUNNY',
  烈日: 'EXTRASUNNY',
  晴朗: 'CLEAR',
  晴天: 'CLEAR',
  多云: 'CLOUDS',
  阴天: 'OVERCAST',
  大雾: 'FOGGY',
  雾天: 'FOGGY',
  雾霾: 'SMOG',
  雨后初晴: 'CLEARING',
  初晴: 'CLEARING',
  下雨: 'RAIN',
  雨天: 'RAIN',
  大雨: 'RAIN',
  雷暴: 'THUNDER',
  雷雨: 'THUNDER',
  暴雨: 'THUNDER',
  中性光照: 'NEUTRAL',
  下雪: 'SNOW',
  暴风雪: 'BLIZZARD',
  小雪: 'SNOWLIGHT',
  圣诞雪夜: 'XMAS',
  万圣夜: 'HALLOWEEN',
};

// Exact Three.js r128 ACESFilmicToneMapping + LinearTosRGB in GLSL so custom ShaderMaterials
// (sky dome + ocean water) undergo the exact same exposure, tonemapping, and sRGB encoding as world geometry.
const GTA_ACES_TONEMAP_GLSL = `
  vec3 gtaRRTAndODTFit(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }
  vec3 gtaACESFilmic(vec3 color, float exposure) {
    const mat3 ACESInputMat = mat3(
      vec3(0.59719, 0.07600, 0.02840),
      vec3(0.35458, 0.90834, 0.13383),
      vec3(0.04823, 0.01566, 0.83777)
    );
    const mat3 ACESOutputMat = mat3(
      vec3( 1.60475, -0.10208, -0.00327),
      vec3(-0.53108,  1.10813, -0.07276),
      vec3(-0.07367, -0.00605,  1.07602)
    );
    color = max(color, vec3(0.0)) * (exposure / 0.6);
    color = ACESInputMat * color;
    color = gtaRRTAndODTFit(color);
    color = ACESOutputMat * color;
    return clamp(color, 0.0, 1.0);
  }
  vec3 gtaLinearToSRGB(vec3 c) {
    return mix(
      c * 12.92,
      pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) * 1.055 - 0.055,
      step(vec3(0.0031308), c)
    );
  }
  vec3 gtaEncodeScreen(vec3 hdrLinear, float exposure) {
    return gtaLinearToSRGB(gtaACESFilmic(hdrLinear, exposure));
  }
`;

class EnvironmentSystem {
  static getWeatherLabel(name) {
    const key = (name || 'CLEAR').toUpperCase();
    const zh = WEATHER_LABELS_ZH[key];
    return zh ? `${zh} (${key})` : key;
  }

  constructor(options = {}) {
    this.scene = options.scene;
    this.renderer = options.renderer;
    this.camera = options.camera;
    this.hemiLight = options.hemiLight;
    this.sunLight = options.sunLight;
    this.oceanMesh = options.oceanMesh;
    this.streamer = options.streamer;
    this.baseUrl = options.baseUrl || '/output/';

    this.nativeData = null;
    this.scheduleRules = [];
    this.scheduleRawText = '';

    // User-facing state
    this.dateStr = options.defaultDate || '2026-11-18';
    this.timeMinutes = options.defaultMinutes ?? 720; // 12:00
    this.playing = false;
    this.timeSpeed = 60; // 1x = real-time, 60x = 1 game-min/sec, 300x = 5 game-min/sec
    this.mode = 'schedule'; // 'schedule' | 'manual'
    this.manualWeather = 'EXTRASUNNY';

    // Active / smooth-blended weather state
    this.currentWeather = 'EXTRASUNNY';
    this.targetWeather = 'EXTRASUNNY';
    this.weatherBlend = 1.0;
    this.weatherTransitionSec = 1.2;

    this.matchedRule = null;
    this.activeOverrides = {};
    this.uiOverrides = {
      fogLevel: 'auto',     // 'auto' | 'none' | 'light' | 'medium' | 'heavy' | 'extreme'
      rainLevel: 'auto',    // 'auto' | '0' | '0.25' | '0.75' | '1.30' | '1.90'
      thunderLevel: 'auto', // 'auto' | '0' | '0.45' | '1.15' | '2.60'
    };

    // Animation timers
    this.elapsedTime = 0;
    this.lightningFlash = 0;
    this.nextLightningDelay = 3.0;
    this.lightningDoublePending = false;

    // Reusable scratch vectors & colors (zero per-frame GC)
    this._sunDir = new THREE.Vector3(0.3, 0.8, 0.5).normalize();
    this._moonDir = new THREE.Vector3(-0.3, 0.6, -0.5).normalize();
    this._activeLightDir = new THREE.Vector3(0.3, 0.8, 0.5).normalize();
    this._zenithCol = new THREE.Color(0x1e40af);
    this._zenithTransCol = new THREE.Color(0x38bdf8);
    this._eastCol = new THREE.Color(0x60a5fa);
    this._westCol = new THREE.Color(0x93c5fd);
    this._azimuthTransCol = new THREE.Color(0x7dd3fc);
    this._zenithConstants = new THREE.Vector4(0.0, 0.85, 0.75, 0.42);
    this._horizonCol = new THREE.Color(0xbfdbfe);
    this._fogCol = new THREE.Color(0x93c5fd);
    this._fogScreenCol = new THREE.Color(0x93c5fd);
    this._sunCol = new THREE.Color(0xfff7ed);
    this._sunDiscCol = new THREE.Color(0xffffff);
    this._moonCol = new THREE.Color(0xcbd5e1);
    this._cloudCol = new THREE.Color(0xf8fafc);
    this._cloudShadowCol = new THREE.Color(0x64748b);
    this._waterDeepCol = new THREE.Color(0x06233d);
    this._waterShallowCol = new THREE.Color(0x0d4f73);
    this._hemiSkyCol = new THREE.Color(0xdbeafe);
    this._hemiGroundCol = new THREE.Color(0x334155);
    this._dirLightCol = new THREE.Color(0xfff7ed);
    this._envTintCol = new THREE.Color(1, 1, 1);
    this._ambUpCol = new THREE.Color();
    this._ambDownCol = new THREE.Color();
    this._dirAmbCol = new THREE.Color();
    this._tmpColA = new THREE.Color();
    this._tmpColB = new THREE.Color();

    this.skyMesh = null;
    this.skyUniforms = null;
    this.waterUniforms = null;
    this.waterMaterial = null;
    this.waterQuadsGroup = new THREE.Group();
    this.waterQuadsGroup.name = 'Environment_InlandWater';
    this.scene.add(this.waterQuadsGroup);

    this.rainMesh = null;
    this.rainUniforms = null;

    this.onStateChange = options.onStateChange || null;

    this._initSkyDome();
    this._initWaterShader();
    this._initRainParticles();
  }

  async init() {
    await Promise.all([
      this._loadNativeEnv(),
      this.reloadSchedule(),
    ]);
    this._evaluateSchedule(true);
    this.update(0);
    return this.getState();
  }

  async _loadNativeEnv() {
    try {
      const resp = await fetch(`${this.baseUrl}config/gta5_env_native.json`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      this.nativeData = await resp.json();
      this._buildInlandWaterQuads();
    } catch (err) {
      console.warn('[EnvironmentSystem] Failed to load gta5_env_native.json, using fallback curves:', err);
      this.nativeData = null;
    }
  }

  async reloadSchedule() {
    const url = `${this.baseUrl}config/weather_schedule.txt?t=${Date.now()}`;
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) {
      throw new Error(`无法加载日程表 (${resp.status})`);
    }
    this.scheduleRawText = await resp.text();
    this.scheduleRules = this._parseScheduleText(this.scheduleRawText);
    this._evaluateSchedule(true);
    this.update(0);
    if (this.onStateChange) this.onStateChange(this.getState());
    return {
      ruleCount: this.scheduleRules.length,
      matchedRule: this.matchedRule,
      weather: this.targetWeather,
      overrides: { ...this.activeOverrides },
    };
  }

  _parseTimeToMinutes(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!m) return null;
    const hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    if (hh < 0 || hh > 24 || mm < 0 || mm > 59 || (hh === 24 && mm > 0)) return null;
    return hh * 60 + mm;
  }

  _parseScheduleText(text) {
    const rules = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i].trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      // Strip inline comment preceded by whitespace
      const hashIdx = line.search(/\s+#/);
      if (hashIdx >= 0) line = line.slice(0, hashIdx).trim();
      if (!line) continue;

      const tokens = line.split(/\s+/);
      if (tokens.length < 3) continue;

      const dateToken = tokens[0].trim();
      const rangeToken = tokens[1].trim();
      const weatherToken = tokens[2].trim().toUpperCase();

      const rangeParts = rangeToken.split('-');
      if (rangeParts.length !== 2) continue;
      const startMin = this._parseTimeToMinutes(rangeParts[0]);
      const endMin = this._parseTimeToMinutes(rangeParts[1]);
      if (startMin === null || endMin === null) continue;

      let priority = 0;
      if (dateToken === '*') {
        priority = 1;
      } else if (/^\*-\d{2}-\d{2}$/.test(dateToken) || /^\d{2}-\d{2}$/.test(dateToken)) {
        priority = 2;
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(dateToken)) {
        priority = 3;
      } else {
        continue;
      }

      const overrides = {};
      for (let t = 3; t < tokens.length; t++) {
        const tok = tokens[t];
        if (tok === '-') continue;
        const eq = tok.indexOf('=');
        if (eq <= 0) continue;
        const k = tok.slice(0, eq).trim();
        const v = parseFloat(tok.slice(eq + 1).trim());
        if (Number.isFinite(v)) {
          overrides[k] = v;
        }
      }

      rules.push({
        lineNo: i + 1,
        date: dateToken,
        priority,
        timeRange: rangeToken,
        startMin,
        endMin,
        weather: weatherToken,
        overrides,
      });
    }
    return rules;
  }

  _ruleMatchesTime(rule, mins) {
    const m = ((mins % 1440) + 1440) % 1440;
    const s = rule.startMin;
    const e = rule.endMin;
    if (s === e) return true;
    if (s < e) {
      if (mins >= 1439.999 && e === 1440) return true;
      return m >= s && m < e;
    }
    // Overnight range e.g. 22:00-04:00
    return m >= s || m < e;
  }

  _resolveScheduleRule(dateStr, mins) {
    const mmdd = /^\d{4}-(\d{2}-\d{2})$/.exec(dateStr)?.[1] || '';
    let best = null;
    for (let i = 0; i < this.scheduleRules.length; i++) {
      const r = this.scheduleRules[i];
      let dateMatch = false;
      if (r.priority === 3 && r.date === dateStr) dateMatch = true;
      else if (r.priority === 2 && mmdd && (r.date === `*-${mmdd}` || r.date === mmdd)) dateMatch = true;
      else if (r.priority === 1) dateMatch = true;

      if (!dateMatch) continue;
      if (!this._ruleMatchesTime(r, mins)) continue;

      if (!best || r.priority > best.priority || r.priority === best.priority) {
        best = r;
      }
    }
    return best;
  }

  _evaluateSchedule(snapImmediately = false) {
    if (this.mode === 'schedule') {
      const rule = this._resolveScheduleRule(this.dateStr, this.timeMinutes);
      this.matchedRule = rule;
      const nextW = rule ? this._normalizeWeatherName(rule.weather) : 'CLEAR';
      this.activeOverrides = rule ? { ...rule.overrides } : {};
      this._setTargetWeather(nextW, snapImmediately);
    } else {
      this.matchedRule = null;
      this.activeOverrides = {};
      this._setTargetWeather(this._normalizeWeatherName(this.manualWeather), snapImmediately);
    }
  }

  _normalizeWeatherName(name) {
    const raw = (name || 'CLEAR').trim();
    const mapped = WEATHER_ALIASES_ZH[raw] || raw;
    const upper = mapped.toUpperCase();
    if (this.nativeData?.weathers?.[upper]) return upper;
    if (this.nativeData?.weathers?.CLEAR) return 'CLEAR';
    return upper;
  }

  _setTargetWeather(weatherName, snapImmediately = false) {
    if (snapImmediately) {
      this.currentWeather = weatherName;
      this.targetWeather = weatherName;
      this.weatherBlend = 1.0;
      return;
    }
    if (this.targetWeather !== weatherName) {
      if (this.weatherBlend >= 0.5) {
        this.currentWeather = this.targetWeather;
      }
      this.targetWeather = weatherName;
      this.weatherBlend = 0.0;
    }
  }

  setDate(dateStr) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
    this.dateStr = dateStr;
    this._evaluateSchedule(false);
    this.update(0);
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  setTimeMinutes(mins) {
    const clamped = Math.max(0, Math.min(1440, Number(mins) || 0));
    this.timeMinutes = clamped;
    this._evaluateSchedule(false);
    this.update(0);
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  setPlaying(playing) {
    this.playing = !!playing;
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  setTimeSpeed(mult) {
    const v = Number(mult);
    if (Number.isFinite(v) && v > 0) {
      this.timeSpeed = v;
      if (this.onStateChange) this.onStateChange(this.getState());
    }
  }

  setMode(mode) {
    this.mode = mode === 'manual' ? 'manual' : 'schedule';
    if (this.mode === 'schedule') {
      this.uiOverrides.fogLevel = 'auto';
      this.uiOverrides.rainLevel = 'auto';
      this.uiOverrides.thunderLevel = 'auto';
    }
    this._evaluateSchedule(false);
    this.update(0);
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  setUiOverrides(partial = {}) {
    if (partial.fogLevel !== undefined) this.uiOverrides.fogLevel = String(partial.fogLevel);
    if (partial.rainLevel !== undefined) this.uiOverrides.rainLevel = String(partial.rainLevel);
    if (partial.thunderLevel !== undefined) this.uiOverrides.thunderLevel = String(partial.thunderLevel);
    this.update(0);
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  setManualWeather(weatherName) {
    this.manualWeather = this._normalizeWeatherName(weatherName);
    this.mode = 'manual';
    this._evaluateSchedule(false);
    this.update(0);
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  getFormattedTime() {
    const totalMin = Math.round(this.timeMinutes) % 1440;
    const hh = Math.floor(totalMin / 60);
    const mm = totalMin % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  getState() {
    return {
      dateStr: this.dateStr,
      timeMinutes: this.timeMinutes,
      hourFormatted: this.timeMinutes >= 1439.5 ? '24:00' : this.getFormattedTime(),
      playing: this.playing,
      timeSpeed: this.timeSpeed,
      mode: this.mode,
      manualWeather: this.manualWeather,
      activeWeather: this.targetWeather,
      currentWeather: this.currentWeather,
      matchedRule: this.matchedRule,
      overrides: { ...this.activeOverrides },
      uiOverrides: { ...this.uiOverrides },
      ruleCount: this.scheduleRules.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Sky Dome Shader (Official CodeWalker SkydomeVS.hlsl + SkydomePS.hlsl HDR)
  // ---------------------------------------------------------------------------
  _initSkyDome() {
    const skyGeo = new THREE.SphereGeometry(2600, 32, 20);
    this.skyUniforms = {
      uTime: { value: 0 },
      uZenithColor: { value: new THREE.Color(0x1d4ed8) },
      uZenithTransColor: { value: new THREE.Color(0x38bdf8) },
      uEastColor: { value: new THREE.Color(0x93c5fd) },
      uWestColor: { value: new THREE.Color(0x93c5fd) },
      uAzimuthTransColor: { value: new THREE.Color(0x7dd3fc) },
      uAzimuthTransPos: { value: 0.5 },
      uZenithConstants: { value: new THREE.Vector4(0.0, 0.85, 0.75, 0.42) },
      uFogColor: { value: new THREE.Color(0x93c5fd) },
      uSunDir: { value: new THREE.Vector3(0.3, 0.8, 0.5) },
      uSunColor: { value: new THREE.Color(0xfff7ed) },
      uSunDiscSize: { value: 0.025 },
      uSunStrength: { value: 1.0 },
      uMoonDir: { value: new THREE.Vector3(-0.3, 0.6, -0.5) },
      uMoonColor: { value: new THREE.Color(0xe2e8f0) },
      uMoonDiscSize: { value: 0.024 },
      uMoonIntensity: { value: 1.0 },
      uStarIntensity: { value: 0.0 },
      uCloudCover: { value: 0.25 },
      uCloudColor: { value: new THREE.Color(0xffffff) },
      uCloudShadowColor: { value: new THREE.Color(0x64748b) },
      uWindSpeed: { value: 1.0 },
      uLightningFlash: { value: 0.0 },
      uDayFactor: { value: 1.0 },
      uFogStrength: { value: 0.0 },
      uExposure: { value: 0.1 },
    };

    const skyMat = new THREE.ShaderMaterial({
      uniforms: this.skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uZenithColor;
        uniform vec3 uZenithTransColor;
        uniform vec3 uEastColor;
        uniform vec3 uWestColor;
        uniform vec3 uAzimuthTransColor;
        uniform float uAzimuthTransPos;
        uniform vec4 uZenithConstants;
        uniform vec3 uFogColor;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform float uSunDiscSize;
        uniform float uSunStrength;
        uniform vec3 uMoonDir;
        uniform vec3 uMoonColor;
        uniform float uMoonDiscSize;
        uniform float uMoonIntensity;
        uniform float uStarIntensity;
        uniform float uCloudCover;
        uniform vec3 uCloudColor;
        uniform vec3 uCloudShadowColor;
        uniform float uWindSpeed;
        uniform float uLightningFlash;
        uniform float uDayFactor;
        uniform float uFogStrength;
        uniform float uExposure;

        varying vec3 vWorldDir;

        ${GTA_ACES_TONEMAP_GLSL}

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }

        float noise2(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
        }

        float fbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
          for (int i = 0; i < 4; i++) {
            v += a * noise2(p);
            p = rot * p * 2.03 + vec2(17.1, 31.7);
            a *= 0.5;
          }
          return v;
        }

        float starField(vec3 dir) {
          vec2 uv = vec2(atan(dir.z, dir.x) * 3.183, asin(clamp(dir.y, -1.0, 1.0)) * 6.366);
          vec2 cell = floor(uv * 28.0);
          vec2 gv = fract(uv * 28.0) - 0.5;
          float rnd = hash21(cell);
          if (rnd < 0.965) return 0.0;
          vec2 offs = vec2(hash21(cell + 13.7) - 0.5, hash21(cell + 29.1) - 0.5) * 0.65;
          float d = length(gv - offs);
          float twinkle = 0.7 + 0.3 * sin(uTime * (2.0 + rnd * 4.0) + rnd * 40.0);
          float bright = smoothstep(0.14, 0.015, d) * ((rnd - 0.965) / 0.035);
          return bright * twinkle;
        }

        void main() {
          vec3 dir = normalize(vWorldDir);
          float absUp = clamp(abs(dir.y), 0.0, 1.0);

          // CodeWalker SkydomeVS.hlsl (lines 79-106) official HDR sky gradient:
          // inputs (uEastColor, uWestColor, uAzimuthTransColor, uZenithTransColor, uZenithColor)
          // already carry native sky_hdr scaling.
          float zx = clamp((absUp - uZenithConstants.x) / max(0.001, 1.0 - uZenithConstants.x), 0.0, 1.0);
          zx = clamp(zx / max(0.02, uZenithConstants.w), 0.0, 1.0);

          float ewT = sqrt(clamp(dir.x * -0.5 + 0.5, 0.0, 1.0));
          float azPos = clamp(uAzimuthTransPos, 0.02, 0.98);
          vec3 eastToTrans = mix(uEastColor, uAzimuthTransColor, clamp(ewT / azPos, 0.0, 1.0));
          vec3 transToWest = mix(uAzimuthTransColor, uWestColor, clamp((ewT - azPos) / (1.0 - azPos), 0.0, 1.0));
          vec3 horizCol = (ewT < azPos) ? eastToTrans : transToWest;

          float zBlend = mix(uZenithConstants.y, uZenithConstants.z, ewT);
          vec3 transDiff = uZenithTransColor - horizCol;
          vec3 transSky = transDiff * zBlend + horizCol;
          vec3 fullSky = mix(transSky, uZenithColor, zx);
          vec3 lowSky = transDiff * (absUp / max(0.001, uZenithConstants.x)) + horizCol;
          vec3 skyCol = (absUp < uZenithConstants.x && uZenithConstants.x > 0.001) ? lowSky : fullSky;

          // Sun Mie halo & disc in HDR (tightened corona keeps blue sky rich instead of white washout)
          float sunCos = max(dot(dir, normalize(uSunDir)), 0.0);
          float sunVis = smoothstep(-0.08, 0.06, uSunDir.y) * smoothstep(-0.04, 0.08, dir.y);
          float mieHalo = pow(sunCos, 36.0) * 0.08 + pow(sunCos, 160.0) * 0.28;
          float discRadius = max(0.012, uSunDiscSize * 0.82);
          float sunDisc = smoothstep(cos(discRadius * 1.30), cos(discRadius * 0.45), sunCos);
          skyCol += uSunColor * (mieHalo + sunDisc * 3.0) * sunVis * uSunStrength;

          // Moon disc & cool halo in HDR
          float moonCos = max(dot(dir, normalize(uMoonDir)), 0.0);
          float moonVis = smoothstep(-0.06, 0.08, uMoonDir.y) * smoothstep(-0.03, 0.08, dir.y) * uMoonIntensity;
          float moonHalo = pow(moonCos, 18.0) * 0.25 + pow(moonCos, 96.0) * 0.55;
          float moonRadius = max(0.014, uMoonDiscSize * 0.85);
          float moonDisc = smoothstep(cos(moonRadius * 1.15), cos(moonRadius * 0.72), moonCos);
          float moonDetail = 0.85 + 0.15 * noise2(dir.xy * 45.0 + dir.yz * 35.0);
          skyCol += uMoonColor * (moonHalo + moonDisc * 2.2 * moonDetail) * moonVis;

          // Stars at night (visible as sky HDR fades down)
          if (uStarIntensity > 0.01 && dir.y > 0.02) {
            float stars = starField(dir);
            float starFade = smoothstep(0.02, 0.25, dir.y) * (1.0 - clamp(uCloudCover * 0.9, 0.0, 0.92));
            skyCol += vec3(0.75, 0.82, 0.95) * stars * uStarIntensity * starFade;
          }

          // Layered procedural clouds in Linear HDR
          if (dir.y > 0.01 && uCloudCover > 0.02) {
            vec2 cloudUv = dir.xz / (dir.y + 0.18);
            vec2 drift = vec2(uTime * 0.012 * uWindSpeed, uTime * 0.006 * uWindSpeed);
            float n1 = fbm(cloudUv * 0.90 + drift);
            float n2 = fbm(cloudUv * 2.2 - drift * 1.4);
            float density = n1 * 0.70 + n2 * 0.30;
            float thresh = mix(0.66, 0.16, clamp(uCloudCover, 0.0, 1.25));
            float cloudAlpha = smoothstep(thresh - 0.04, thresh + 0.16, density) * smoothstep(0.01, 0.22, dir.y);
            cloudAlpha *= clamp(0.35 + uCloudCover * 0.72, 0.0, 0.96);

            float lightBias = clamp(n2 * 1.05 + pow(sunCos, 6.0) * 0.25 * sunVis, 0.0, 1.0);
            vec3 cloudLit = mix(uCloudShadowColor, uCloudColor, lightBias);
            cloudLit += vec3(1.2, 1.4, 1.8) * uLightningFlash * (0.5 + 0.8 * n2);
            skyCol = mix(skyCol, cloudLit, cloudAlpha);
          }

          // Lightning flash illumination during THUNDER
          skyCol += vec3(0.9, 1.1, 1.6) * uLightningFlash;

          // Horizon & atmospheric fog blend in Linear HDR (widens smoothly into thick coastal fog)
          float fogAmt = clamp(uFogStrength, 0.0, 1.0);
          float horizonBand = 0.10 + clamp(uCloudCover * 0.06, 0.0, 0.08) + (1.0 - uDayFactor) * 0.03 + fogAmt * 0.48;
          float horizonFog = 1.0 - smoothstep(-0.02, horizonBand, dir.y);
          horizonFog = max(horizonFog, fogAmt * 0.38);
          skyCol = mix(skyCol, uFogColor, clamp(horizonFog, 0.0, 1.0));

          gl_FragColor = vec4(gtaEncodeScreen(skyCol, uExposure), 1.0);
        }
      `,
    });

    this.skyMesh = new THREE.Mesh(skyGeo, skyMat);
    this.skyMesh.name = 'Environment_SkyDome';
    this.skyMesh.frustumCulled = false;
    this.skyMesh.renderOrder = -100;
    this.scene.add(this.skyMesh);
  }

  // ---------------------------------------------------------------------------
  // Animated GLSL Ocean & Inland Water Quads (Unified Linear HDR + ACES/sRGB)
  // ---------------------------------------------------------------------------
  _initWaterShader() {
    this.waterUniforms = {
      uTime: { value: 0 },
      uSunDir: { value: new THREE.Vector3(0.3, 0.8, 0.5) },
      uSunColor: { value: new THREE.Color(0xfff7ed) },
      uMoonDir: { value: new THREE.Vector3(-0.3, 0.6, -0.5) },
      uMoonColor: { value: new THREE.Color(0xcbd5e1) },
      uMoonIntensity: { value: 0.0 },
      uSkyZenith: { value: new THREE.Color(0x1d4ed8) },
      uSkyHorizon: { value: new THREE.Color(0x93c5fd) },
      uWaterDeep: { value: new THREE.Color(0x06233d) },
      uWaterShallow: { value: new THREE.Color(0x0d5c78) },
      uFogColor: { value: new THREE.Color(0x93c5fd) },
      uFogDensity: { value: 0.00045 },
      uWaveAmp: { value: 0.25 },
      uWaveSpeed: { value: 1.0 },
      uRippleScale: { value: 1.0 },
      uLightningFlash: { value: 0.0 },
      uExposure: { value: 0.1 },
    };

    this.waterMaterial = new THREE.ShaderMaterial({
      uniforms: this.waterUniforms,
      transparent: true,
      depthWrite: true,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      fog: false,
      vertexShader: `
        uniform float uTime;
        uniform float uWaveAmp;
        uniform float uWaveSpeed;
        varying vec3 vWorldPos;

        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          float t = uTime * uWaveSpeed;
          // Gentle swell clamped small to avoid clipping low beach/canal edges
          float swell = (sin(wp.x * 0.065 + t * 1.3) * 0.6 + cos(wp.z * 0.055 - t * 1.05) * 0.4) * min(0.06, uWaveAmp * 0.05);
          wp.y += swell;
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uMoonDir;
        uniform vec3 uMoonColor;
        uniform float uMoonIntensity;
        uniform vec3 uSkyZenith;
        uniform vec3 uSkyHorizon;
        uniform vec3 uWaterDeep;
        uniform vec3 uWaterShallow;
        uniform vec3 uFogColor;
        uniform float uFogDensity;
        uniform float uWaveAmp;
        uniform float uWaveSpeed;
        uniform float uRippleScale;
        uniform float uLightningFlash;
        uniform float uExposure;

        varying vec3 vWorldPos;

        ${GTA_ACES_TONEMAP_GLSL}

        vec3 waveNormal(vec2 p, float t, float amp) {
          float s1 = 0.22 * uRippleScale;
          float s2 = 0.53 * uRippleScale;
          float s3 = 1.15 * uRippleScale;

          float dx =
            cos(p.x * s1 + p.y * 0.13 + t * 1.4) * 0.45 +
            cos(p.x * s2 - p.y * 0.37 - t * 2.1) * 0.32 +
            cos(p.x * s3 + p.y * 0.71 + t * 3.1) * 0.20;
          float dz =
            sin(p.y * s1 - p.x * 0.17 + t * 1.2) * 0.45 +
            sin(p.y * s2 + p.x * 0.41 - t * 1.9) * 0.32 +
            sin(p.y * s3 - p.x * 0.67 + t * 2.7) * 0.20;

          float strength = clamp(0.07 + amp * 0.12, 0.05, 0.26);
          return normalize(vec3(-dx * strength, 1.0, -dz * strength));
        }

        void main() {
          vec3 toCam = cameraPosition - vWorldPos;
          float dist = length(toCam);
          vec3 V = toCam / max(dist, 0.001);

          // Attenuate high-frequency ripple aliasing at long range
          float detailFade = 1.0 - smoothstep(180.0, 1400.0, dist);
          float t = uTime * uWaveSpeed;
          vec3 N = mix(vec3(0.0, 1.0, 0.0), waveNormal(vWorldPos.xz, t, uWaveAmp), 0.25 + 0.75 * detailFade);

          vec3 R = reflect(-V, N);
          float rUp = clamp(R.y, 0.0, 1.0);
          vec3 skyRefl = mix(uSkyHorizon, uSkyZenith, pow(rUp, 0.65));
          skyRefl += vec3(0.9, 1.1, 1.6) * uLightningFlash;

          float ndv = max(dot(N, V), 0.0);
          float fresnel = 0.04 + 0.92 * pow(1.0 - ndv, 4.0);

          vec3 baseCol = mix(uWaterDeep, uWaterShallow, pow(1.0 - ndv, 1.6) * 0.55);
          vec3 waterCol = mix(baseCol, skyRefl, clamp(fresnel, 0.08, 0.95));

          // Sun specular sparkle (HDR)
          float sunVis = smoothstep(-0.04, 0.12, uSunDir.y);
          vec3 Hsun = normalize(normalize(uSunDir) + V);
          float specSun = pow(max(dot(N, Hsun), 0.0), 140.0) * 1.6 + pow(max(dot(N, Hsun), 0.0), 24.0) * 0.22;
          waterCol += uSunColor * specSun * sunVis;

          // Moon specular shimmer at night (HDR)
          float moonVis = smoothstep(-0.04, 0.12, uMoonDir.y) * uMoonIntensity;
          vec3 Hmoon = normalize(normalize(uMoonDir) + V);
          float specMoon = pow(max(dot(N, Hmoon), 0.0), 96.0) * 0.95;
          waterCol += uMoonColor * specMoon * moonVis;

          // Match Three.js r128 FogExp2 post-tonemap sRGB mix exactly
          float fogFactor = clamp(1.0 - exp(-uFogDensity * uFogDensity * dist * dist), 0.0, 1.0);
          vec3 waterScreen = gtaEncodeScreen(waterCol, uExposure);
          vec3 fogScreen = gtaEncodeScreen(uFogColor, uExposure);
          vec3 finalCol = mix(waterScreen, fogScreen, fogFactor);

          float alpha = mix(0.86, 0.98, clamp(fresnel + fogFactor, 0.0, 1.0));
          gl_FragColor = vec4(finalCol, alpha);
        }
      `,
    });

    if (this.oceanMesh) {
      if (this.oceanMesh.geometry) this.oceanMesh.geometry.dispose();
      if (this.oceanMesh.material) this.oceanMesh.material.dispose();
      const oceanGeo = new THREE.PlaneGeometry(10000, 10000, 64, 64);
      oceanGeo.rotateX(-Math.PI / 2);
      this.oceanMesh.geometry = oceanGeo;
      this.oceanMesh.material = this.waterMaterial;
      this.oceanMesh.position.y = 0;
    }
  }

  _buildInlandWaterQuads() {
    while (this.waterQuadsGroup.children.length > 0) {
      const c = this.waterQuadsGroup.children[0];
      this.waterQuadsGroup.remove(c);
      if (c.geometry) c.geometry.dispose();
    }
    const quads = this.nativeData?.water?.quads;
    if (!Array.isArray(quads)) return;

    for (const q of quads) {
      // Skip sea-level quads (y == 0) since oceanMesh already covers y = 0 without Z-fighting
      if (Math.abs(q.y) <= 0.05) continue;
      const geo = new THREE.PlaneGeometry(q.width, q.depth, 1, 1);
      geo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, this.waterMaterial);
      mesh.position.set(q.centerX, q.y, q.centerZ);
      mesh.userData = { waterQuadIndex: q.index };
      this.waterQuadsGroup.add(mesh);
    }
  }

  // ---------------------------------------------------------------------------
  // GPU-Animated Zero-GC Rain Streaks
  // ---------------------------------------------------------------------------
  _initRainParticles() {
    const count = 2800;
    const positions = new Float32Array(count * 2 * 3); // dummy positions
    const seeds = new Float32Array(count * 2 * 3);
    const ends = new Float32Array(count * 2);

    for (let i = 0; i < count; i++) {
      const rx = Math.random();
      const ry = Math.random();
      const rz = Math.random();
      const i2 = i * 2;
      seeds[i2 * 3 + 0] = rx;
      seeds[i2 * 3 + 1] = ry;
      seeds[i2 * 3 + 2] = rz;
      seeds[(i2 + 1) * 3 + 0] = rx;
      seeds[(i2 + 1) * 3 + 1] = ry;
      seeds[(i2 + 1) * 3 + 2] = rz;

      ends[i2] = 0.0;
      ends[i2 + 1] = 1.0;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));
    geo.setAttribute('aEnd', new THREE.BufferAttribute(ends, 1));

    this.rainUniforms = {
      uTime: { value: 0 },
      uCamPos: { value: new THREE.Vector3() },
      uRainIntensity: { value: 0 },
      uWindX: { value: 1.5 },
      uWindZ: { value: 0.8 },
      uRainColor: { value: new THREE.Color(0xcbd5e1) },
    };

    const mat = new THREE.ShaderMaterial({
      uniforms: this.rainUniforms,
      transparent: true,
      depthWrite: false,
      fog: false,
      vertexShader: `
        attribute vec3 aSeed;
        attribute float aEnd;
        uniform float uTime;
        uniform vec3 uCamPos;
        uniform float uRainIntensity;
        uniform float uWindX;
        uniform float uWindZ;
        varying float vAlpha;

        void main() {
          // Activate a proportional subset of streaks based on rain intensity (drizzle vs downpour)
          float particleGate = fract(aSeed.x * 0.618 + aSeed.z * 0.382);
          float activeFrac = clamp(uRainIntensity / 1.45, 0.08, 1.0);
          if (particleGate > activeFrac || uRainIntensity <= 0.02) {
            vAlpha = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          vec3 box = vec3(58.0, 34.0, 58.0);
          float speedScale = mix(0.68, 1.38, clamp(uRainIntensity / 1.5, 0.0, 1.0));
          float fallSpeed = (22.0 + aSeed.x * 8.0) * speedScale;
          vec3 vel = vec3(uWindX, -fallSpeed, uWindZ);

          // Wrap particle smoothly inside camera-centered box
          vec3 base = aSeed * box + vel * uTime;
          vec3 rel = mod(base - uCamPos, box) - 0.5 * box;
          vec3 worldPos = uCamPos + rel;

          // Stretch streak along velocity for bottom vertex (aEnd = 1.0)
          float streakSec = 0.020 + 0.022 * clamp(uRainIntensity, 0.0, 1.8);
          worldPos += vel * (aEnd * streakSec);

          float horizDist = length(rel.xz);
          float edgeFade = 1.0 - smoothstep(14.0, 29.0, horizDist);
          float vertFade = 1.0 - smoothstep(11.0, 17.0, abs(rel.y));
          vAlpha = edgeFade * vertFade * clamp(0.32 + uRainIntensity * 0.48, 0.0, 0.95) * (0.30 + 0.25 * aEnd);

          gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uRainColor;
        varying float vAlpha;
        void main() {
          if (vAlpha <= 0.01) discard;
          gl_FragColor = vec4(uRainColor, vAlpha);
        }
      `,
    });

    this.rainMesh = new THREE.LineSegments(geo, mat);
    this.rainMesh.name = 'Environment_Rain';
    this.rainMesh.frustumCulled = false;
    this.rainMesh.visible = false;
    this.scene.add(this.rainMesh);
  }

  // ---------------------------------------------------------------------------
  // Native GTA5 Timecycle Curve Sampling
  // ---------------------------------------------------------------------------
  _computeTimeSampleBracket(hour) {
    const samples = this.nativeData?.timecycle?.samples;
    if (!samples || samples.length === 0) return { i0: 0, i1: 0, blend: 0 };

    const h = ((hour % 24) + 24) % 24;
    for (let i = 0; i < samples.length; i++) {
      const last = i >= samples.length - 1;
      const cur = samples[i];
      const nxt = samples[last ? 0 : i + 1];
      const nxth = last ? nxt.hour + 24.0 : nxt.hour;
      if ((h >= cur.hour && h < nxth) || last) {
        const blendRange = Math.max(0.0001, (nxth - cur.hour) - cur.duration);
        const blendStart = cur.hour + cur.duration;
        const blend = Math.max(0, Math.min(1, (h - blendStart) / blendRange));
        return { i0: i, i1: last ? 0 : i + 1, blend };
      }
    }
    return { i0: 0, i1: 0, blend: 0 };
  }

  _sampleWeatherCurve(weatherName, key, bracket, fallback = 0) {
    const w = this.nativeData?.weathers?.[weatherName];
    const arr = w?.curves?.[key];
    if (!arr || arr.length === 0) return fallback;
    const i0 = Math.min(bracket.i0, arr.length - 1);
    const i1 = Math.min(bracket.i1, arr.length - 1);
    return arr[i0] * (1.0 - bracket.blend) + arr[i1] * bracket.blend;
  }

  _sampleBlendedCurve(key, bracket, fallback = 0) {
    const v0 = this._sampleWeatherCurve(this.currentWeather, key, bracket, fallback);
    if (this.weatherBlend >= 0.999 || this.currentWeather === this.targetWeather) {
      return v0;
    }
    const v1 = this._sampleWeatherCurve(this.targetWeather, key, bracket, fallback);
    return v0 * (1.0 - this.weatherBlend) + v1 * this.weatherBlend;
  }

  _cloudSettingToCover(weatherName, bracket) {
    const cs = (this.nativeData?.weathers?.[weatherName]?.cloudSettingsName || '').toUpperCase();
    let baseCover = 0.25;
    if (cs.includes('STORM')) baseCover = 0.92;
    else if (cs.includes('HEAVY')) baseCover = 0.84;
    else if (cs.includes('MEDIUM')) baseCover = 0.60;
    else if (cs.includes('LIGHT')) baseCover = 0.20;
    if (!bracket) return baseCover;
    const genThresh = this._sampleWeatherCurve(weatherName, 'sky_cloud_gen_threshold', bracket, 0.65);
    const curveCover = Math.max(0.15, Math.min(0.95, (0.85 - genThresh) / 0.55));
    return Math.max(baseCover, curveCover);
  }

  _sampleBlendedCloudCover(bracket) {
    const c0 = this._cloudSettingToCover(this.currentWeather, bracket);
    if (this.weatherBlend >= 0.999 || this.currentWeather === this.targetWeather) {
      return c0;
    }
    const c1 = this._cloudSettingToCover(this.targetWeather, bracket);
    return c0 * (1.0 - this.weatherBlend) + c1 * this.weatherBlend;
  }

  _sampleBlendedLightning() {
    const l0 = this._weatherLightningLevel(this.currentWeather);
    if (this.weatherBlend >= 0.999 || this.currentWeather === this.targetWeather) {
      return l0;
    }
    const l1 = this._weatherLightningLevel(this.targetWeather);
    return l0 * (1.0 - this.weatherBlend) + l1 * this.weatherBlend;
  }

  _weatherLightningLevel(weatherName) {
    const w = this.nativeData?.weathers?.[weatherName];
    if (w && w.lightning > 0.05) return w.lightning;
    const cs = (w?.cloudSettingsName || '').toUpperCase();
    if (weatherName === 'THUNDER' || cs.includes('STORM')) return 1.0;
    return 0.0;
  }

  _sampleBlendedProp(prop, fallback = 0) {
    const v0 = this.nativeData?.weathers?.[this.currentWeather]?.[prop] ?? fallback;
    if (this.weatherBlend >= 0.999 || this.currentWeather === this.targetWeather) {
      return v0;
    }
    const v1 = this.nativeData?.weathers?.[this.targetWeather]?.[prop] ?? fallback;
    return v0 * (1.0 - this.weatherBlend) + v1 * this.weatherBlend;
  }

  _getDayOfYear(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    if (!m) return 180;
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10) - 1;
    const d = parseInt(m[3], 10);
    const dt = new Date(Date.UTC(y, mo, d));
    const start = new Date(Date.UTC(y, 0, 0));
    return Math.max(1, Math.min(366, Math.floor((dt - start) / 86400000)));
  }

  _smoothstep(e0, e1, x) {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  }

  // Sample native GTA5 XML RGB curve with optional gamma exponent (1.0 = raw DX11 linear lights, 1.25 = rich sky/fog)
  _sampleLinearRGB(outCol, prefix, bracket, fR = 0.5, fG = 0.5, fB = 0.5, gamma = 1.25) {
    const r = Math.max(0, this._sampleBlendedCurve(`${prefix}_r`, bracket, fR));
    const g = Math.max(0, this._sampleBlendedCurve(`${prefix}_g`, bracket, fG));
    const b = Math.max(0, this._sampleBlendedCurve(`${prefix}_b`, bracket, fB));
    if (gamma === 1.0) {
      outCol.setRGB(r, g, b);
    } else {
      outCol.setRGB(Math.pow(r, gamma), Math.pow(g, gamma), Math.pow(b, gamma));
    }
    return outCol;
  }

  _luma(c) {
    return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  }

  // Matches Three.js r128 ACESFilmicToneMapping + LinearTosRGB (needed for scene.fog.color,
  // because Three.js applies <fog_fragment> AFTER <tonemapping_fragment> and <encodings_fragment>).
  _encodeHdrToScreen(outCol, hdrCol, exposure) {
    const s = exposure / 0.6;
    const r = Math.max(0, hdrCol.r) * s;
    const g = Math.max(0, hdrCol.g) * s;
    const b = Math.max(0, hdrCol.b) * s;

    const c0 = 0.59719 * r + 0.35458 * g + 0.04823 * b;
    const c1 = 0.07600 * r + 0.90834 * g + 0.01566 * b;
    const c2 = 0.02840 * r + 0.13383 * g + 0.83777 * b;

    const rrt = (v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
    const f0 = rrt(c0);
    const f1 = rrt(c1);
    const f2 = rrt(c2);

    const linToSrgb = (v) => {
      const x = Math.max(0, Math.min(1, v));
      return x > 0.0031308 ? Math.pow(x, 1.0 / 2.4) * 1.055 - 0.055 : x * 12.92;
    };
    outCol.setRGB(
      linToSrgb(1.60475 * f0 - 0.53108 * f1 - 0.07367 * f2),
      linToSrgb(-0.10208 * f0 + 1.10813 * f1 - 0.00605 * f2),
      linToSrgb(-0.00327 * f0 - 0.07276 * f1 + 1.07602 * f2)
    );
    return outCol;
  }

  // ---------------------------------------------------------------------------
  // Per-Frame Update
  // ---------------------------------------------------------------------------
  update(dt) {
    const safeDt = Math.max(0, Math.min(0.1, dt || 0));
    this.elapsedTime += safeDt;

    // 1. Advance time-of-day if auto-playing
    if (this.playing && safeDt > 0) {
      const effectiveSpeed = this.activeOverrides.timeSpeed ?? this.timeSpeed;
      const deltaMinutes = (safeDt * effectiveSpeed) / 60.0;
      const prevHour = Math.floor(this.timeMinutes);
      this.timeMinutes = (this.timeMinutes + deltaMinutes) % 1440.0;
      const prevRule = this.matchedRule;
      if (this.mode === 'schedule') {
        this._evaluateSchedule(false);
      }
      if (this.onStateChange && (Math.floor(this.timeMinutes) !== prevHour || prevRule !== this.matchedRule)) {
        this.onStateChange(this.getState());
      }
    }

    // 2. Advance smooth weather transition
    if (this.weatherBlend < 1.0 && safeDt > 0) {
      this.weatherBlend = Math.min(1.0, this.weatherBlend + safeDt / this.weatherTransitionSec);
      if (this.weatherBlend >= 1.0) {
        this.currentWeather = this.targetWeather;
      }
    }

    const hour = this.timeMinutes / 60.0;
    const bracket = this._computeTimeSampleBracket(hour);

    // 3. Official CodeWalker Renderer.cs (lines 503-539) Sun & Moon trajectories
    const tc = this.nativeData?.timecycle;
    const sunRollDeg = tc?.sunRoll ?? 122.0;
    const moonRollDeg = tc?.moonRoll ?? -122.0;
    const doy = this._getDayOfYear(this.dateStr);
    const seasonSin = Math.sin((2.0 * Math.PI * (doy - 81)) / 365.0);
    // Modulate sun tilt subtly around official 122° (±5° seasonal shift from date picker)
    const sunRollRad = ((sunRollDeg - seasonSin * 5.0) * Math.PI) / 180.0;
    const moonPitchRad = -(moonRollDeg * Math.PI) / 180.0;

    // Official daytime arc (06:00 East -> 13:00 Zenith-South -> 20:00 West)
    const dayVal = 0.5 + (hour - 6.0) / 14.0;
    const dayCyc = Math.PI * dayVal;
    const sdx = Math.sin(dayCyc);
    const sdyGta = -Math.cos(dayCyc);
    const sgy = sdyGta * Math.cos(sunRollRad);
    const sgz = sdyGta * Math.sin(sunRollRad);
    // GTA Z-up (x, y, z) -> Web3D Y-up (x, z, -y)
    this._sunDir.set(sdx, sgz, -sgy).normalize();

    // Official lunar arc (Renderer.cs:509-517)
    const nightVal = (hour > 12.0 ? hour - 7.0 : hour + 17.0) / 9.0;
    const nightCyc = Math.PI * nightVal;
    const mdx = -Math.sin(nightCyc);
    const mdzGta = -Math.cos(nightCyc);
    const mgy = -mdzGta * Math.sin(moonPitchRad);
    const mgz = mdzGta * Math.cos(moonPitchRad);
    this._moonDir.set(mdx, mgz, -mgy).normalize();

    const useMoon = hour < 5.0 || hour > 21.0;
    const sunElev = this._sunDir.y;
    const dayFactor = this._smoothstep(-0.06, 0.14, sunElev);
    const twilightFactor = Math.exp(-Math.pow((sunElev - 0.02) / 0.10, 2.0));

    // 4. Sample GTA5 weather attributes + user schedule overrides
    const nativeRain = this._sampleBlendedProp('rain', 0);
    const nativeCloud = this._sampleBlendedCloudCover(bracket);
    const nativeFogProp = this._sampleBlendedProp('fog', 0);
    const nativeLightning = this._sampleBlendedLightning();
    const nativeSunProp = this._sampleBlendedProp('sun', 1.0);
    const nativeWaveAmp = this._sampleBlendedProp('oceanWaveAmplitude', 0.35);
    const nativeRippleSpeed = this._sampleBlendedProp('rippleSpeed', 1.0);
    const nativeRippleScale = this._sampleBlendedProp('rippleScale', 1.0);

    const ov = this.activeOverrides;
    const uio = this.uiOverrides;
    let rainIntensity = ov.rainIntensity !== undefined ? ov.rainIntensity : nativeRain;
    if (uio.rainLevel !== 'auto') {
      const v = parseFloat(uio.rainLevel);
      if (Number.isFinite(v)) rainIntensity = Math.max(0, v);
    }

    let lightningRate = ov.lightningRate !== undefined ? ov.lightningRate : nativeLightning;
    if (uio.thunderLevel !== 'auto') {
      const v = parseFloat(uio.thunderLevel);
      if (Number.isFinite(v)) lightningRate = Math.max(0, v);
    }

    let cloudCover = ov.cloudCover !== undefined ? ov.cloudCover : nativeCloud;
    if (uio.rainLevel !== 'auto' && rainIntensity > 0.02) {
      cloudCover = Math.max(cloudCover, 0.72 + Math.min(0.24, rainIntensity * 0.14));
    }
    if (uio.thunderLevel !== 'auto' && lightningRate > 0.02) {
      cloudCover = Math.max(cloudCover, 0.88);
    }

    // Soften effective sun factor if user explicitly forces rain/thunder over a sunny base weather
    let effSunProp = nativeSunProp;
    if (uio.rainLevel !== 'auto' && rainIntensity > 0.02) {
      effSunProp *= 1.0 - Math.min(0.88, rainIntensity * 0.65);
    }
    if (uio.thunderLevel !== 'auto' && lightningRate > 0.02) {
      effSunProp *= 1.0 - Math.min(0.55, lightningRate * 0.30);
    }

    const fogScale = ov.fogScale !== undefined ? ov.fogScale : 1.0;
    const sunMult = ov.sunIntensity !== undefined ? ov.sunIntensity : 1.0;
    const windSpeed = ov.windSpeed !== undefined ? ov.windSpeed : (1.0 + rainIntensity * 0.75 + lightningRate * 0.6);

    // 5. Thunder lightning flash timer (rate controls frequency: 0=off, 0.4=rare, 1.0=normal, 2.5=frequent)
    if (lightningRate > 0.02 && safeDt > 0) {
      const freq = Math.max(0.15, Math.min(5.0, lightningRate));
      this.nextLightningDelay -= safeDt * freq;
      if (this.nextLightningDelay <= 0) {
        this.lightningFlash = 0.85 + Math.min(0.65, lightningRate * 0.35) + Math.random() * 0.35;
        if (this.lightningDoublePending) {
          this.lightningDoublePending = false;
          this.nextLightningDelay = 2.6 + Math.random() * 5.2;
        } else {
          this.lightningDoublePending = Math.random() < 0.55;
          this.nextLightningDelay = this.lightningDoublePending ? 0.14 * freq : (2.8 + Math.random() * 5.5);
        }
      }
    }
    this.lightningFlash = Math.max(0, this.lightningFlash - safeDt * 3.6);

    // 6. Official GTA5 Linear HDR Sky, Clouds, Fog & GlobalLights Curves
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const skyHdrRaw = this._sampleBlendedCurve('sky_hdr', bracket, 15.0);
    const fogHdr = this._sampleBlendedCurve('fog_hdr', bracket, 10.0);
    const cloudHdrRaw = this._sampleBlendedCurve('sky_cloud_hdr', bracket, 4.0);
    const cloudOverall = this._sampleBlendedCurve('sky_cloud_overall_color', bracket, 0.85);
    const dirMult = this._sampleBlendedCurve('light_dir_mult', bracket, 20.0);
    const ambUpInten =
      this._sampleBlendedCurve('light_natural_amb_up_intensity', bracket, 1.5) *
      this._sampleBlendedCurve('light_natural_amb_up_intensity_mult', bracket, 1.0);
    const ambDownInten = this._sampleBlendedCurve('light_natural_amb_down_intensity', bracket, 1.5);
    const dirAmbInten =
      this._sampleBlendedCurve('light_directional_amb_intensity', bracket, 0.5) *
      this._sampleBlendedCurve('light_directional_amb_intensity_mult', bracket, 1.0);

    const azimuthTransPos = clamp01(this._sampleBlendedCurve('sky_azimuth_transition_position', bracket, 0.5));
    const zBlendStart = this._sampleBlendedCurve('sky_zenith_blend_start', bracket, 0.0);
    const zEastBlend = this._sampleBlendedCurve('sky_zenith_transition_east_blend', bracket, 0.8);
    const zWestBlend = this._sampleBlendedCurve('sky_zenith_transition_west_blend', bracket, 0.8);
    const zTransPos = Math.max(0.05, this._sampleBlendedCurve('sky_zenith_transition_position', bracket, 0.4));
    this._zenithConstants.set(zBlendStart, zEastBlend, zWestBlend, zTransPos);

    // Couple sky_hdr & sunlight smoothly to native GTA5 weather.sun + cloud/rain attenuation,
    // compress native XML ambient spikes (OVERCAST amb=8 vs THUNDER amb=1), and damp 16h CLOUDS outlier.
    const skyHdrCap = skyHdrRaw > 50.0 ? 50.0 + (skyHdrRaw - 50.0) * 0.12 : skyHdrRaw;
    const dirSunScale =
      Math.pow(Math.max(0, effSunProp), 1.35) *
      (1.0 - Math.min(0.93, rainIntensity * 0.85 + Math.max(0, cloudCover - 0.62) * 2.4));

    const effDirMult = dirMult * sunMult * dirSunScale;
    const rawAmbAvg = 0.5 * (ambUpInten + ambDownInten) + dirAmbInten * 0.35;
    const nightAmbFloor = 0.32;
    const dayScatterAmb =
      Math.pow(Math.max(0, rawAmbAvg), 0.42) *
        (0.55 + 0.45 * effSunProp) *
        (1.0 - Math.min(0.20, rainIntensity * 0.12)) +
      dayFactor * (0.85 - 0.15 * (1.0 - effSunProp));
    const effAmbTotal = Math.max(nightAmbFloor, dayScatterAmb);

    const stormHeavy = Math.min(1.0, Math.max(0.0, Math.max(0, cloudCover - 0.62) * 3.1 + rainIntensity * 0.60));
    const skyStormAnchor = Math.max(0.25, fogHdr * 0.42 + effAmbTotal * 0.95, effAmbTotal * 1.90);
    let skyHdr = skyHdrCap * (1.0 - stormHeavy * 0.86) + Math.min(skyHdrCap, skyStormAnchor) * (stormHeavy * 0.86);
    const lowDirFade = 1.0 - this._smoothstep(0.05, 0.60, dirMult);
    const twilightWindow = this._smoothstep(0.4, 1.2, skyHdr) * (1.0 - this._smoothstep(2.4, 4.5, skyHdr));
    skyHdr *= 1.0 - lowDirFade * twilightWindow * 0.68;
    // Scale dome HDR radiance proportionally (~0.44) for ACESFilmic so sunny azure sky stays deep blue instead of washing out white
    const skyDomeScale = skyHdr * 0.44;

    // Sample sky gradient layers (SkydomeVS.hlsl multiplies each by skyDomeScale, gamma 1.50 preserves rich blue)
    this._sampleLinearRGB(this._zenithCol, 'sky_zenith_col', bracket, 0.04, 0.20, 0.40, 1.50);
    this._sampleLinearRGB(this._zenithTransCol, 'sky_zenith_transition_col', bracket, 0.14, 0.32, 0.65, 1.50);
    this._sampleLinearRGB(this._eastCol, 'sky_azimuth_east_col', bracket, 0.30, 0.48, 0.75, 1.50);
    this._sampleLinearRGB(this._westCol, 'sky_azimuth_west_col', bracket, 0.30, 0.48, 0.75, 1.50);
    this._sampleLinearRGB(this._azimuthTransCol, 'sky_azimuth_transition_col', bracket, 0.28, 0.46, 0.72, 1.50);
    this._sampleLinearRGB(this._fogCol, 'fog_col', bracket, 0.45, 0.55, 0.68, 1.25);
    this._sampleLinearRGB(this._cloudCol, 'sky_cloud_mid_col', bracket, 0.85, 0.86, 0.88, 1.25);
    this._sampleLinearRGB(this._cloudShadowCol, 'sky_cloud_shadow_col', bracket, 0.40, 0.44, 0.50, 1.25);

    // Desaturate OVERCAST / RAIN / THUNDER sky dome toward neutral slate gray while keeping CLOUDS sky crisp blue
    const overcastDesat = Math.min(0.90, Math.max(0.0, (cloudCover - 0.64) * 2.5 + Math.min(0.45, rainIntensity * 0.40)));
    const skyNightMinR = 0.004;
    const skyNightMinG = 0.007;
    const skyNightMinB = 0.016;
    const applySkyHdr = (col) => {
      col.multiplyScalar(skyDomeScale);
      if (overcastDesat > 0.005) {
        const lum = this._luma(col);
        this._tmpColA.setRGB(lum * 0.90, lum * 0.94, lum * 1.00);
        col.lerp(this._tmpColA, overcastDesat);
      }
      col.r = Math.max(col.r, skyNightMinR);
      col.g = Math.max(col.g, skyNightMinG);
      col.b = Math.max(col.b, skyNightMinB);
    };
    applySkyHdr(this._zenithCol);
    applySkyHdr(this._zenithTransCol);
    applySkyHdr(this._eastCol);
    applySkyHdr(this._westCol);
    applySkyHdr(this._azimuthTransCol);

    this._horizonCol.copy(this._eastCol).lerp(this._westCol, 0.5);

    // Cloud HDR calibrated to storm & clear sky (bright white cumulus in CLOUDS, cool slate in OVERCAST/RAIN/THUNDER)
    const cloudHdr =
      Math.min(skyDomeScale * (1.55 - stormHeavy * 0.65), cloudHdrRaw * (0.58 - stormHeavy * 0.16) * (0.45 + 0.55 * cloudOverall)) *
      (1.0 - Math.min(0.52, rainIntensity * 0.35 + overcastDesat * 0.22));
    const effCloudHdr = Math.max(0.018, cloudHdr);
    this._cloudCol.multiplyScalar(effCloudHdr);
    this._cloudShadowCol.multiplyScalar(effCloudHdr * (0.78 - stormHeavy * 0.34));
    if (overcastDesat > 0.15) {
      const clum = this._luma(this._cloudCol);
      this._tmpColA.setRGB(clum * 0.92, clum * 0.95, clum * 1.00);
      this._cloudCol.lerp(this._tmpColA, overcastDesat * 0.75);
    }

    // Fog density (UI fogLevel presets override directly; otherwise native curve * schedule fogScale)
    const nativeFogDens = this._sampleBlendedCurve('fog_density', bracket, 8);
    let fogDensity = Math.max(
      0.00012,
      Math.min(
        0.030,
        (0.00018 + (nativeFogDens / 100.0) * 0.0024 + nativeFogProp * 0.0028 + rainIntensity * 0.00045) * fogScale
      )
    );
    const FOG_LEVEL_MAP = {
      none: 0.00014,
      light: 0.0018,
      medium: 0.0042,
      heavy: 0.0085,
      extreme: 0.0160,
    };
    if (uio.fogLevel !== 'auto' && FOG_LEVEL_MAP[uio.fogLevel] !== undefined) {
      fogDensity = FOG_LEVEL_MAP[uio.fogLevel];
    }
    const fogStrength = this._smoothstep(0.0010, 0.0055, fogDensity);

    // Fog HDR anchored tightly to clear sky horizon so yellow-white fog_col*24 never bleaches clear blue skies,
    // while dense fog (FOGGY or heavy UI preset) lifts toward misty fog_col tint.
    const effFogHdr = Math.max(0.018, fogHdr * 0.36 * (1.0 - stormHeavy * 0.25) * (1.0 - lowDirFade * twilightWindow * 0.60));
    this._fogCol.multiplyScalar(effFogHdr);
    const fogTintWeight = Math.min(0.75, 0.25 + fogStrength * 0.45 + (1.0 - dayFactor) * 0.15);
    this._tmpColA.copy(this._horizonCol).lerp(this._fogCol, fogTintWeight);
    this._fogCol.copy(this._tmpColA);
    if (this.lightningFlash > 0.01) {
      this._fogCol.r += 0.35 * this.lightningFlash * Math.max(0.3, skyDomeScale * 0.45);
      this._fogCol.g += 0.45 * this.lightningFlash * Math.max(0.3, skyDomeScale * 0.45);
      this._fogCol.b += 0.72 * this.lightningFlash * Math.max(0.3, skyDomeScale * 0.45);
    }

    // Light colors & HDR intensities (Common.hlsli GlobalLighting + Renderer.cs ShaderGlobalLights — raw gamma 1.0)
    this._sampleLinearRGB(this._dirLightCol, 'light_dir_col', bracket, 1.0, 0.88, 0.68, 1.0);
    this._sampleLinearRGB(this._ambUpCol, 'light_natural_amb_up_col', bracket, 0.90, 0.82, 0.62, 1.0);
    this._sampleLinearRGB(this._ambDownCol, 'light_natural_amb_down_col', bracket, 0.50, 0.65, 0.85, 1.0);
    this._sampleLinearRGB(this._dirAmbCol, 'light_directional_amb_col', bracket, 0.95, 0.85, 0.65, 1.0);

    // Soft neutral moon/city night glow when rawAmb drops near zero (avoids harsh monochromatic blue tint at 00:00)
    const nightGlowBlend = clamp01((nightAmbFloor - rawAmbAvg) / 0.30) * 0.55;
    if (nightGlowBlend > 0.001) {
      this._tmpColA.setRGB(0.42, 0.52, 0.72);
      this._ambDownCol.lerp(this._tmpColA, nightGlowBlend);
      this._tmpColA.setRGB(0.28, 0.34, 0.46);
      this._ambUpCol.lerp(this._tmpColA, nightGlowBlend);
    }

    // Official CodeWalker PPFinalPassPS.hlsl Auto-Exposure: compute combined HDR luminance from
    // sky dome + clouds + directional/ambient scene lighting, bounded so storm & dusk keep mood.
    const clearSkyAvgLum =
      0.28 * this._luma(this._zenithCol) +
      0.42 * this._luma(this._zenithTransCol) +
      0.30 * this._luma(this._horizonCol);
    const cloudMask = clamp01(cloudCover * 0.72);
    const domeHdrLum = clearSkyAvgLum * (1.0 - cloudMask) + this._luma(this._cloudCol) * cloudMask;
    const groundHdrLum = (effDirMult * 0.42 + effAmbTotal) * 0.28;
    const estSceneLum = domeHdrLum * 0.42 + groundHdrLum * 0.58;
    const minLumFloor = 1.65 + dayFactor * (2.6 + Math.min(1.0, effSunProp + 0.25) * 1.4);
    const fLum = Math.max(minLumFloor, Math.min(14.0, estSceneLum));
    const hdrExposure = Math.min(0.28, 0.46 / fLum) * (1.0 + this.lightningFlash * 0.14);

    // Encode Linear HDR fog to post-tonemap sRGB screen space because Three.js r128 applies
    // <fog_fragment> AFTER <tonemapping_fragment> and <encodings_fragment>
    this._encodeHdrToScreen(this._fogScreenCol, this._fogCol, hdrExposure);
    if (this.scene.fog) {
      this.scene.fog.color.copy(this._fogScreenCol);
      this.scene.fog.density = fogDensity;
    }
    if (this.scene.background && this.scene.background.isColor) {
      this.scene.background.copy(this._fogScreenCol);
    }

    // Sun & Moon discs / Mie in HDR
    this._sampleLinearRGB(this._sunCol, 'sky_sun_col', bracket, 1.0, 0.90, 0.75, 1.0);
    this._sampleLinearRGB(this._moonCol, 'sky_moon_col', bracket, 0.72, 0.82, 1.0, 1.0);
    const sunHdrColScale = Math.max(0.25, skyHdr * 0.45) * Math.max(0.05, sunMult * dirSunScale);

    const starsNative = this._sampleBlendedCurve('sky_stars_iten', bracket, 0.7);
    const starVisFactor = 1.0 - this._smoothstep(0.25, 2.2, skyHdr);
    const starIntensity = starsNative * starVisFactor * 0.14;
    const moonItenNative = this._sampleBlendedCurve('sky_moon_iten', bracket, 1.5);
    const moonIntensity = Math.min(1.6, moonItenNative * 0.65) * starVisFactor * (1.0 - Math.min(0.85, cloudCover * 0.7 + rainIntensity * 0.5));

    // 7. Update Sky Dome Uniforms (identical HDR exposure passed as uExposure)
    if (this.skyMesh && this.camera) {
      this.skyMesh.position.copy(this.camera.position);
      const u = this.skyUniforms;
      u.uTime.value = this.elapsedTime;
      u.uZenithColor.value.copy(this._zenithCol);
      u.uZenithTransColor.value.copy(this._zenithTransCol);
      u.uEastColor.value.copy(this._eastCol);
      u.uWestColor.value.copy(this._westCol);
      u.uAzimuthTransColor.value.copy(this._azimuthTransCol);
      u.uAzimuthTransPos.value = azimuthTransPos;
      u.uZenithConstants.value.copy(this._zenithConstants);
      u.uFogColor.value.copy(this._fogCol);
      u.uSunDir.value.copy(this._sunDir);
      u.uSunColor.value.copy(this._sunCol).multiplyScalar(sunHdrColScale);
      const rawSunDisc = this._sampleBlendedCurve('sky_sun_disc_size', bracket, 2.0);
      u.uSunDiscSize.value = Math.max(0.012, Math.min(0.045, rawSunDisc > 0.2 ? rawSunDisc * 0.011 : rawSunDisc));
      u.uSunStrength.value = 1.0;
      u.uMoonDir.value.copy(this._moonDir);
      u.uMoonColor.value.copy(this._moonCol).multiplyScalar(Math.max(0.22, skyHdr * 0.4));
      const rawMoonDisc = this._sampleBlendedCurve('sky_moon_disc_size', bracket, 3.0);
      u.uMoonDiscSize.value = Math.max(0.012, Math.min(0.045, rawMoonDisc > 0.2 ? rawMoonDisc * 0.0085 : rawMoonDisc));
      u.uMoonIntensity.value = moonIntensity;
      u.uStarIntensity.value = starIntensity;
      u.uCloudCover.value = cloudCover;
      u.uCloudColor.value.copy(this._cloudCol);
      u.uCloudShadowColor.value.copy(this._cloudShadowCol);
      u.uWindSpeed.value = windSpeed;
      u.uLightningFlash.value = this.lightningFlash * Math.max(0.4, skyHdr * 0.25);
      u.uDayFactor.value = dayFactor;
      u.uFogStrength.value = fogStrength;
      u.uExposure.value = hdrExposure;
    }

    // 8. Update Scene Lights (PBR mode) + Shared Basic Tint (极速材质 mode)
    // Per Common.hlsli:131-134 (bf = norm.z*0.5 + 0.5): light_natural_amb_down illuminates upward (+Y) surfaces
    // (cool sky fill), while light_natural_amb_up illuminates downward (-Y) surfaces (warm ground bounce).
    const lightningHdr = this.lightningFlash * Math.max(0.8, 0.35 * fLum);
    const ambWeightSum = Math.max(0.01, ambUpInten + ambDownInten + 0.001);
    const upRatio = (ambUpInten + 0.0005) / ambWeightSum;
    const downRatio = (ambDownInten + 0.0005) / ambWeightSum;

    this._hemiSkyCol.copy(this._ambDownCol).lerp(this._dirAmbCol, 0.22);
    this._hemiGroundCol.copy(this._ambUpCol);

    if (this.hemiLight) {
      this.hemiLight.color.copy(this._hemiSkyCol);
      this.hemiLight.groundColor.copy(this._hemiGroundCol);
      this.hemiLight.intensity = effAmbTotal * 1.15 + lightningHdr * 2.5;
    }

    // Official Renderer.cs:530-539 active light source switch (moon when <5:00 or >21:00)
    if (useMoon) {
      this._activeLightDir.copy(this._moonDir);
    } else {
      this._activeLightDir.copy(this._sunDir);
    }
    this._activeLightDir.y = Math.max(0.02, this._activeLightDir.y);
    this._activeLightDir.normalize();

    if (this.sunLight) {
      this.sunLight.position.copy(this._activeLightDir).multiplyScalar(500);
      this.sunLight.color.copy(this._dirLightCol);
      this.sunLight.intensity = effDirMult + lightningHdr * 4.0;
    }

    // Shared HDR irradiance tint for MeshBasicMaterial (极速材质 mode) — balances sunlit faces + cool sky fill
    this._tmpColA.copy(this._ambDownCol).multiplyScalar(effAmbTotal * (0.85 + 0.75 * downRatio));
    this._tmpColB.copy(this._ambUpCol).multiplyScalar(effAmbTotal * (0.20 + 0.30 * upRatio));
    this._envTintCol.copy(this._tmpColA).add(this._tmpColB);
    this._envTintCol.r += this._dirLightCol.r * effDirMult * 0.30 + lightningHdr * 2.2;
    this._envTintCol.g += this._dirLightCol.g * effDirMult * 0.30 + lightningHdr * 2.4;
    this._envTintCol.b += this._dirLightCol.b * effDirMult * 0.30 + lightningHdr * 3.0;
    if (this.streamer && typeof this.streamer.setEnvLightTint === 'function') {
      this.streamer.setEnvLightTint(this._envTintCol);
    }

    if (this.renderer) {
      this.renderer.toneMappingExposure = hdrExposure;
    }

    // 9. Update Water Shader Uniforms (Unified Linear HDR + ACES/sRGB)
    if (this.waterUniforms) {
      const wu = this.waterUniforms;
      const waterScatterLum = Math.max(0.18, effAmbTotal + effDirMult * 0.14);
      wu.uTime.value = this.elapsedTime;
      wu.uSunDir.value.copy(this._sunDir);
      wu.uSunColor.value.copy(this._sunCol).multiplyScalar(sunHdrColScale);
      wu.uMoonDir.value.copy(this._moonDir);
      wu.uMoonColor.value.copy(this._moonCol).multiplyScalar(Math.max(0.25, skyHdr * 0.5));
      wu.uMoonIntensity.value = moonIntensity;
      wu.uSkyZenith.value.copy(this._zenithCol);
      wu.uSkyHorizon.value.copy(this._horizonCol);
      wu.uFogColor.value.copy(this._fogCol);
      wu.uFogDensity.value = fogDensity;
      wu.uWaveAmp.value = Math.min(1.8, nativeWaveAmp * (0.7 + 0.3 * windSpeed));
      wu.uWaveSpeed.value = Math.min(2.4, (0.85 + nativeRippleSpeed * 0.2) * (0.75 + 0.25 * windSpeed));
      wu.uRippleScale.value = Math.max(0.6, Math.min(1.8, nativeRippleScale));
      wu.uLightningFlash.value = this.lightningFlash * Math.max(0.4, skyHdr * 0.25);
      wu.uExposure.value = hdrExposure;

      this._waterDeepCol.setRGB(0.015, 0.085, 0.17).multiplyScalar(waterScatterLum);
      this._waterShallowCol.setRGB(0.035, 0.20, 0.29).multiplyScalar(waterScatterLum);
      wu.uWaterDeep.value.copy(this._waterDeepCol);
      wu.uWaterShallow.value.copy(this._waterShallowCol);
    }

    // 10. Update Rain Particles
    if (this.rainMesh && this.camera) {
      const showRain = rainIntensity > 0.03;
      this.rainMesh.visible = showRain;
      if (showRain) {
        const ru = this.rainUniforms;
        ru.uTime.value = this.elapsedTime;
        ru.uCamPos.value.copy(this.camera.position);
        ru.uRainIntensity.value = rainIntensity;
        ru.uWindX.value = 1.6 * windSpeed;
        ru.uWindZ.value = 0.85 * windSpeed;
        const rainHdrScale = (0.38 + 0.50 * dayFactor + this.lightningFlash * 0.6) * Math.max(1.0, 0.25 / Math.max(0.02, hdrExposure));
        ru.uRainColor.value.setRGB(0.75 * rainHdrScale, 0.83 * rainHdrScale, 0.95 * rainHdrScale);
      }
    }
  }
}
