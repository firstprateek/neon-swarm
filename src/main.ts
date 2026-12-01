import * as THREE from 'three/webgpu';
import { pass, uniform, mix, vec3, screenUV, luminance, clamp, oneMinus,
  Fn, positionWorld, color, smoothstep, mx_fractal_noise_float, mx_noise_float,
  float, sin, atan, length } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { createState, grantXp, rollUpgrades, registerKill, tickCombo, UPGRADES, ammoDropFor,
  MISSILE_BASE, MISSILE_MAX, NUKE_MAX, MISSILE_REFILL, MISSILE_DMG, MISSILE_AOE, NUKE_DMG } from './state';
import { getMove, getAim, isAimActive, setTouchMove, clearTouchMove, setMouseAim, clearMouseAim, tickMouseAim, setKeyMap, heldKeys } from './input';
import { resolveAction, isDown, defaultKeys, isBindable, keyLabel, KEY_ACTIONS, ACTION_LABELS, type KeyAction } from './keybind';
import { type Difficulty, DIFFICULTIES, flagsToPreset, coerceDifficulty } from './modes';
import { createTouch } from './touch';
import { submitFeedback, flushFeedback, beaconFlush, deviceClass, APP_VERSION, type FeedbackCtx } from './feedback';
import { SpatialGrid } from './spatial';
import { Swarm, ENEMY_TYPES, BOSS_TYPE, HIT_FLASH, PLAYER_RADIUS, phaseStrike } from './swarm';
import { generateCity, disposeCity, resolveMove, cellBlocked, type City, type BlockGrid } from './city';
import { Bullets, Gems, Particles, Missiles, Drops } from './combat';
import { Blast } from './fx';
import { AmbientMotes } from './ambient';
import { Orbitals, Tesla, Drones } from './weapons';
import { Minimap } from './minimap';
import { spawnRate, rollEnemyType, bossHp, hordeSize, BOSS_INTERVAL } from './director';
import { createQuality, governQuality, calibrateDisplay, gradeAmount, moteBudget, QUALITY_TIERS, MAX_TIER } from './perf';
import { loadSettings, saveSettings, qualityTier, applyPreset, clampZoom, ZOOM_MAX, ZOOM_DEFAULT, type Settings, type QualityMode } from './settings';
import { AVATARS, makeSurvivor } from './avatars';
import { setSeed, getSeed, randomSeed, spawnRand, combatRand } from './rng';
import { TELEMETRY_ENDPOINT } from './config';
import { track, initTelemetry, wireTelemetryLifecycle } from './telemetry';
import { submitScore, flushScores, beaconFlushScores, fetchBoard } from './leaderboard';
import { normNote, dprBucket, screenTier, refAllow, hostOnly, rotShareToken } from './telemetry-helpers';
import { dailySeed, dailyNumber, getDailyBest, recordDailyScore, recordDailyPlayed, getStreak } from './daily';
import { recordRun, unlockedIds, applyStartingSecondaries, UNLOCKS } from './meta';
import * as sfx from './sfx';
import * as hud from './hud';

const MAX_ENEMIES = 20000;

// --- WebGL2 + WebGPU instancing fix (three r172) ----------------------------
// three's InstanceNode packs an InstancedMesh's transforms into ONE uniform
// buffer when the instance count is <= 1000, sizing the block to the mesh's
// capacity (count * mat4 = count * 64 bytes). three's threshold assumes a 64KB
// UBO limit, but WebGL2's guaranteed GL_MAX_UNIFORM_BLOCK_SIZE is only 16384
// bytes (256 mat4s). So on the WebGL2 fallback every InstancedMesh with a
// capacity in 257..1000 fails to validate its VERTEX program and floods the
// console (the 260-mote ambient field, the city's road/trail layers, ...).
// Fix: on the WebGL2 backend, force three down its instanced-ATTRIBUTE
// path (what it already uses for >1000 instances, correct for any draw count)
// for any mesh whose matrix UBO would overflow.
// WebGPU: the same hazard at a larger size. three picks the path from the LIVE
// `count` when the render object is (re)built, but sizes the UBO from the full
// capacity. The big pools (20k swarm, 4096 bullets/gems, 8192 particles) are
// normally first built at full count (attribute path), but any later rebuild
// — e.g. a change to the scene's light set — while only a few hundred are alive
// selected the UBO path and blew WebGPU's 64KB maxUniformBufferBindingSize
// (Invalid BindGroup → the pools stopped drawing). So on WebGPU, capacity > 1000
// (three's own threshold) always takes the attribute path, whatever the count.
const UBO_MAT4_CAPACITY = 256; // 256 * 64 = 16384 = GL_MAX_UNIFORM_BLOCK_SIZE
const UBO_MAT4_CAPACITY_WEBGPU = 1000; // three's threshold; 1000 * 64 < 65536
{
  type In = { count: number; instanceMatrix: { count: number } | null; instanceMatrixNode: unknown };
  type Bld = { renderer?: { backend?: { isWebGPUBackend?: boolean } } };
  const proto = (THREE.InstanceNode as unknown as { prototype: { setup(b: Bld): unknown } }).prototype;
  const origSetup = proto.setup;
  proto.setup = function (this: In, builder: Bld) {
    const isWebGL = builder?.renderer?.backend?.isWebGPUBackend !== true;
    const capacity = this.instanceMatrix ? this.instanceMatrix.count : 0;
    const limit = isWebGL ? UBO_MAT4_CAPACITY : UBO_MAT4_CAPACITY_WEBGPU;
    if (this.instanceMatrixNode === null && capacity > limit) {
      const saved = this.count;
      this.count = 1001; // > 1000 makes three choose the instanced-attribute path
      try { return origSetup.call(this, builder); }
      finally { this.count = saved; }
    }
    return origSetup.call(this, builder);
  };
}

async function makeRenderer(forceWebGL: boolean): Promise<THREE.WebGPURenderer> {
  const renderer = new THREE.WebGPURenderer({ antialias: true, alpha: false, forceWebGL });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  await renderer.init();
  return renderer;
}

/**
 * Draw a bright probe frame and read the canvas back; true means the pixels
 * stayed fully black — i.e. this render path never reaches the screen in the
 * current environment (seen with WebGPU canvases in some headless/embedded
 * browsers). Readback failures count as "fine" so we never downgrade on
 * inconclusive evidence.
 */
async function presentsBlack(
  canvas: HTMLCanvasElement,
  scene: THREE.Scene,
  draw: () => Promise<unknown> | unknown
): Promise<boolean> {
  const prevBg = scene.background;
  const prevFog = scene.fog;
  const sNode = scene as unknown as { backgroundNode: unknown };
  const prevBgNode = sNode.backgroundNode;
  sNode.backgroundNode = null; // the magenta probe must own the clear, not the gradient node
  scene.background = new THREE.Color(0xff00ff);
  scene.fog = null;
  const sample = (): number => {
    try {
      const c = document.createElement('canvas');
      c.width = 8;
      c.height = 8;
      const ctx = c.getContext('2d');
      if (!ctx) return -1;
      ctx.drawImage(canvas, 0, 0, 8, 8);
      const d = ctx.getImageData(0, 0, 8, 8).data;
      let sum = 0;
      for (let i = 0; i < d.length; i++) sum += d[i];
      return sum;
    } catch {
      return -1;
    }
  };
  let sum: number;
  try {
    await draw();
    sum = sample();
    if (sum === 0) {
      await new Promise(r => setTimeout(r, 150));
      await draw();
      sum = sample();
    }
  } catch {
    sum = -1;
  }
  scene.background = prevBg;
  scene.fog = prevFog;
  sNode.backgroundNode = prevBgNode;
  return sum === 0;
}

// §0 telemetry module state (consumed only when the backend flag is on; inert otherwise)
const pageLoadT = performance.now(); // for ttfr_ms; must be before any await
let runsThisSession = 0;             // run_index
let runTainted = false;             // flipped by any cheat / debug poke
// start()'s single keydown dispatcher; module-scoped so a re-entrant start() (future in-app
// reset) removes the old listener instead of stacking a duplicate
let prevKeydown: ((e: KeyboardEvent) => void) | null = null;

async function start() {
  const params = new URLSearchParams(location.search);
  const forceGL = params.has('webgl'); // force the WebGL2 backend
  const pinGPU = params.has('webgpu'); // trust WebGPU, skip the watchdog probe
  const noBloom = params.has('nobloom');

  // backend telemetry boot (all no-ops when the flag is off)
  initTelemetry();
  wireTelemetryLifecycle();
  track('page_view', { referrer_host: refAllow(hostOnly(document.referrer)), utm: params.get('utm_source'), has_seed: params.has('seed') });

  // persisted player settings; URL params still override below
  const settings = loadSettings();
  setKeyMap(settings.keybinds); // wire remappable bindings into the input layer
  let dailyMode: Difficulty = settings.dailyMode; // the locked control tier for a daily run
  let targetFps = settings.fps;
  let targetFrameMs = 1000 / targetFps;
  // pinnedTier >= 0 pins a quality tier and disables the adaptive governor; -1 = auto
  let pinnedTier = qualityTier(settings.quality);
  let bloomAllowed = settings.bloom; // user bloom toggle (separate from the per-tier flag)
  if (params.has('fps')) { targetFps = Math.max(30, Number(params.get('fps')) || 120); targetFrameMs = 1000 / targetFps; }
  if (params.has('quality')) pinnedTier = Math.max(-1, Math.min(MAX_TIER, Number(params.get('quality')) | 0));
  if (noBloom) bloomAllowed = false;

  // seed the gameplay sim. ?seed=N => a challenge link replaying that exact run.
  // Otherwise the seed is chosen when the player picks a mode (daily/free) at the
  // title screen; we set a provisional random seed now so any pre-start use is sane.
  const challengeSeed = params.has('seed') ? (Number(params.get('seed')) >>> 0) : null;
  setSeed(challengeSeed != null ? challengeSeed : randomSeed());
  // a challenge link can carry the control tier so it replays the same assist mode
  if (challengeSeed != null && params.has('mode')) applyPreset(settings, coerceDifficulty(params.get('mode')));
  if (challengeSeed != null) track('challenge_open', { referrer_host: refAllow(hostOnly(document.referrer)), share_token: rotShareToken() });
  let isDaily = false; // current run is today's Daily Challenge
  let dailyNum = 0;

  let renderer = await makeRenderer(forceGL);
  const app = document.getElementById('app')!;
  app.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  // post-apocalyptic sky: ashen warm horizon -> toxic dark zenith, fog tinted to the
  // horizon so the far ground dissolves into the haze (no seam). Cheap GPU gradient
  // (only a thin top band shows under the steep top-down cam — a dome would be wasted).
  const SKY_HORIZON = 0x1a1410, SKY_ZENITH = 0x0a0c08;
  (scene as unknown as { backgroundNode: unknown }).backgroundNode = mix(
    vec3(...new THREE.Color(SKY_HORIZON).toArray()),
    vec3(...new THREE.Color(SKY_ZENITH).toArray()),
    screenUV.y.smoothstep(0.35, 1.0),
  );
  scene.background = null;
  // fog now lives ONLY in the national park — 25%-strength haze there, none elsewhere.
  // density cross-fades per-frame toward PARK_FOG/0 based on the player's current zone.
  const PARK_FOG = 0.0065; // ~25% of the original 0.026 mood-fog
  scene.fog = new THREE.FogExp2(SKY_HORIZON, 0);

  const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.1, 300);
  camera.position.set(0, 26, 15);
  camera.lookAt(0, 0, 0);

  // neutral lights so instance colors read true (tinted lights wash the palette
  // out). Ambient kept high so the muted apocalypse horde stays readable against
  // the dark ground even away from the player's glow.
  scene.add(new THREE.AmbientLight(0xffffff, 0.95));
  const dir = new THREE.DirectionalLight(0xffffff, 1.0);
  dir.position.set(20, 40, 10);
  scene.add(dir);

  // procedural wasteland ground (TSL): low-freq dust/scorch mottle, Worley "ruined
  // pavement" crack seams (replaces the GridHelper), and detail blood/scorch splotches
  // gated by uDetail so they tier off cheaply. All luminance < 0.13 -> never blooms.
  const uDetail = uniform(1.0); // 1 full · 0.5 cracks-only · 0 base (set in applyQuality)
  let groundMat: THREE.Material;
  type V3Uniform = { value: THREE.Vector3 };
  let groundWarp: { loA: V3Uniform; loP: V3Uniform; hiA: V3Uniform; hiP: V3Uniform } | null = null;
  // zone-ring warp uniforms — set per-seed in buildWorld so the ground zones match the buildings
  const wLoA = uniform(new THREE.Vector3()), wLoP = uniform(new THREE.Vector3());
  const wHiA = uniform(new THREE.Vector3()), wHiP = uniform(new THREE.Vector3());
  groundWarp = { loA: wLoA, loP: wLoP, hiA: wHiA, hiP: wHiP };
  try {
    const groundColor = Fn(() => {
      const p = positionWorld.xz;
      const d = length(p), th = atan(p.y, p.x);
      // warped zone radii — must mirror city.zoneAt (R0_BASE 200 ±34, R1_BASE 400 ±52)
      const warpLo = wLoA.x.mul(sin(th.add(wLoP.x))).add(wLoA.y.mul(sin(th.mul(2).add(wLoP.y)))).add(wLoA.z.mul(sin(th.mul(3).add(wLoP.z))));
      const warpHi = wHiA.x.mul(sin(th.add(wHiP.x))).add(wHiA.y.mul(sin(th.mul(2).add(wHiP.y)))).add(wHiA.z.mul(sin(th.mul(3).add(wHiP.z))));
      const r0 = float(200).add(warpLo.mul(34)), r1 = float(400).add(warpHi.mul(52)), W = float(2); // tight band ≈ hard zoneAt() boundary (was 18 → 36u blend mismatched the gameplay zone)
      const sInner = smoothstep(r0.sub(W), r0.add(W), d), sOuter = smoothstep(r1.sub(W), r1.add(W), d);
      const fDown = oneMinus(sInner), fSub = sInner.sub(sOuter), fPark = sOuter;
      // shared mottle + crack network (mx_noise_float — identical on WebGPU + WebGL2, unlike worley)
      const mott = mx_fractal_noise_float(p.mul(0.05), 4, 2.0, 0.5).mul(0.5).add(0.5);
      const crack = smoothstep(0.09, 0.0, mx_noise_float(p.mul(0.3)).abs());
      // DOWNTOWN — cool blue-grey concrete, hard cracks
      const downC = mix(mix(color(0x1b2230), color(0x394454), mott), color(0x080a0e), crack);
      // SUBURB — warm dusty tan
      const subC = mix(mix(color(0x241a0e), color(0x4d3a1f), mott), color(0x0c0703), crack.mul(0.7));
      // PARK — vivid green grass: grassy tuft mottle, few cracks
      const grass = mx_fractal_noise_float(p.mul(0.12), 3, 2.0, 0.5).mul(0.5).add(0.5);
      const parkC = mix(mix(color(0x123512), color(0x32601f), grass), color(0x1d3d12), smoothstep(0.55, 0.85, grass).mul(0.5));
      const zoned = downC.mul(fDown).add(subC.mul(fSub)).add(parkC.mul(fPark));
      // dried-blood + scorch splotches only in the built-up zones (not the park)
      const builtUp = oneMinus(fPark);
      const splotch = mx_fractal_noise_float(p.mul(0.013), 3, 2.0, 0.5).mul(0.5).add(0.5);
      const blood = smoothstep(0.66, 0.82, splotch).mul(uDetail).mul(builtUp);
      const bloodied = mix(zoned, color(0x3a140f), blood.mul(0.7));     // dried maroon
      const scorch = smoothstep(0.22, 0.04, splotch).mul(uDetail).mul(builtUp);
      return mix(bloodied, color(0x0a0604), scorch.mul(0.6));            // char / burn
    });
    // MeshBasic (not Standard) NodeMaterial: a flat top-down ground needs no PBR, and the full
    // PBR uniform block + our custom warp/zone uniforms overflowed GL_MAX_UNIFORM_BLOCK_SIZE (16384)
    // on WebGL2 (console spam + a latent black ground on stricter GPUs). Basic keeps us well under.
    const m = new THREE.MeshBasicNodeMaterial();
    m.colorNode = groundColor();
    groundMat = m;
  } catch (err) {
    console.warn('[neon-swarm] procedural ground unavailable, using flat:', err);
    groundMat = new THREE.MeshBasicMaterial({ color: 0x14110c });
  }
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1200, 1200), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.03;
  // the rotated 1200×1200 plane's bounding sphere clips the frustum from the low gameplay camera,
  // culling the whole ground (blank grey world) — every other world mesh opts out of culling too.
  ground.frustumCulled = false;
  scene.add(ground);

  // --- player: a procedural human survivor (swappable avatar) ---
  const player = new THREE.Group();
  const ringMat = new THREE.MeshBasicMaterial({ color: AVATARS[settings.avatar].accent });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1.05, 0.05, 8, 40), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.1;
  player.add(ring);
  const glow = new THREE.PointLight(AVATARS[settings.avatar].accent, 70, 26, 1.8);
  glow.position.y = 3;
  player.add(glow);
  let survivor: THREE.Group | null = null;
  let rig: { legL: THREE.Mesh; legR: THREE.Mesh; armL: THREE.Mesh; armR: THREE.Mesh } | null = null;
  let walkPhase = 0, walkAmt = 0; // gait cycle phase + eased blend (0 idle … 1 walking)
  function setAvatar(idx: number): void {
    if (survivor) {
      player.remove(survivor);
      survivor.traverse(o => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) (Array.isArray(m.material) ? m.material : [m.material]).forEach(mat => mat.dispose());
      });
    }
    const a = AVATARS[idx];
    survivor = makeSurvivor(a);
    rig = (survivor.userData as { rig?: typeof rig }).rig ?? null;
    player.add(survivor);
    ringMat.color.setHex(a.accent);
    glow.color.setHex(a.accent);
  }
  setAvatar(settings.avatar);
  scene.add(player);

  // --- presentation watchdog: never leave the player on a black screen ---
  const onWebGPU = () => (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend === true;
  let backendNote = forceGL ? ' (forced)' : '';
  if (!forceGL && !pinGPU && onWebGPU()) {
    const black = await presentsBlack(renderer.domElement, scene, () => renderer.renderAsync(scene, camera));
    if (black) {
      console.warn('[neon-swarm] WebGPU presents black frames in this environment — auto-falling back to WebGL2 (pin with ?webgpu to override).');
      renderer.dispose();
      renderer.domElement.remove();
      renderer = await makeRenderer(true);
      app.appendChild(renderer.domElement);
      backendNote = ' (auto-fallback)';
    }
  }

  // --- systems ---
  const state = createState();
  const swarm = new Swarm(MAX_ENEMIES, scene);
  // the collidable city (generated at deploy from the FINAL seed; null until then)
  let city: City | null = null;
  let blockGrid: BlockGrid | null = null;
  function buildWorld(): void {
    if (city) disposeCity(scene, city);
    city = generateCity(getSeed(), isTouch);
    blockGrid = city.blockGrid;
    swarm.setBlockGrid(blockGrid); // relocate any spawn that lands in a building
    swarm.setClimb(city.climb.x, city.climb.z, city.climb.r, city.climb.h); // enemies climb the mountain too
    for (const m of city.meshes) scene.add(m);
    city.setVisualTier(quality.tier);
    drops.load(city.drops.x, city.drops.z, city.drops.type, city.drops.count); // supply caches
    if (groundWarp) { // match the ground-shader zone rings to this seed's warp
      const w = city.warp;
      groundWarp.loA.value.set(w.lo.a1, w.lo.a2, w.lo.a3); groundWarp.loP.value.set(w.lo.p1, w.lo.p2, w.lo.p3);
      groundWarp.hiA.value.set(w.hi.a1, w.hi.a2, w.hi.a3); groundWarp.hiP.value.set(w.hi.p1, w.hi.p2, w.hi.p3);
    }
    minimap.rebuild(city); // pre-render the static map for this seed
  }
  const bullets = new Bullets(4096, scene);
  const gems = new Gems(4096, scene);
  const particles = new Particles(8192, scene);
  const missiles = new Missiles(24, scene);
  const drops = new Drops(256, scene); // supply caches inside hollow buildings
  const blast = new Blast(scene); // cinematic nuke detonation FX
  const ambient = new AmbientMotes(260, scene); // drifting ash + embers (tiered in applyQuality)
  const orbitals = new Orbitals(6, scene);
  const tesla = new Tesla(64, scene);
  const drones = new Drones(3, scene);
  const grid = new SpatialGrid(2.5, 96, MAX_ENEMIES);
  const minimap = new Minimap(
    document.getElementById('minimap') as HTMLCanvasElement,
    document.getElementById('minimap-wrap') as HTMLElement, BOSS_TYPE);

  // --- post-processing bloom + post-apoc color grade, validated before use ---
  const gradeAmt = uniform(1.0); // tiered in applyQuality(): 1 ultra/high · 0.6 med · 0 low
  let post: { render: () => void } | null = null;
  if (!noBloom) {
    try {
      const postProcessing = new THREE.PostProcessing(renderer);
      const scenePass = pass(scene, camera);
      const color = scenePass.getTextureNode('output');
      // threshold 0.75: only emissive/bright-basic surfaces bloom (player,
      // bullets, gems) — lower thresholds wash the whole horde out
      const lit = color.add(bloom(color, 0.55, 0.35, 0.75)); // BLOOM FIRST — keep neon glows hot
      // grade AFTER bloom: sickly split-tone (cold-teal shadows, sodium-ash highlights)
      // + mild desaturation + a gentle vignette. Luminance-preserving so the horde still pops.
      const lum = luminance(lit.rgb);
      const split = lit.rgb.add(mix(vec3(0.035, 0.065, 0.055), vec3(0.17, 0.115, 0.05), lum.smoothstep(0.15, 0.85)));
      const desat = mix(vec3(lum), split, 0.82);
      const vUV = screenUV.sub(0.5);
      const vig = clamp(oneMinus(vUV.dot(vUV).mul(0.9)), 0.55, 1.0);
      postProcessing.outputNode = mix(lit.rgb, desat.mul(vig), gradeAmt);
      const pp = postProcessing as unknown as { render: () => void; renderAsync?: () => Promise<void> };
      const black = await presentsBlack(renderer.domElement, scene, () => (pp.renderAsync ? pp.renderAsync() : pp.render()));
      if (black) {
        console.warn('[neon-swarm] bloom renders black on this backend — disabling post-processing.');
      } else {
        post = postProcessing;
      }
    } catch (err) {
      console.warn('[neon-swarm] bloom unavailable, rendering without post-processing:', err);
    }
  }

  // --- adaptive quality governor (holds the target frame rate) ---
  const quality = createQuality(targetFrameMs);
  let bloomEnabled = !!post;

  // touch device? enables on-screen controls, a tighter DPR ceiling, and visualViewport sizing
  const isTouch = matchMedia('(pointer: coarse)').matches || params.has('touch');
  if (isTouch) document.body.classList.add('touch'); // hides the keyboard-hint ability HUD
  // small screens want the widest field of view — default touch devices to max zoom-out
  // (only when the player hasn't picked a zoom of their own; their choice still persists)
  if (isTouch && settings.zoom === ZOOM_DEFAULT) settings.zoom = ZOOM_MAX;
  // a 3x-DPR phone renders far too many pixels before the governor reacts — cap it
  const dprCap = (cap: number) => (isTouch ? Math.min(cap, 1.5) : cap);
  const viewportWH = (): [number, number] => {
    const vv = window.visualViewport;
    return [vv?.width ?? window.innerWidth, vv?.height ?? window.innerHeight];
  };

  function applyQuality(): void {
    const tq = QUALITY_TIERS[quality.tier];
    const [w, h] = viewportWH();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, dprCap(tq.pixelRatioCap)));
    renderer.setSize(w, h);
    bloomEnabled = bloomAllowed && tq.bloom && !!post;
    // atmosphere tiers DOWN with the governor so the 120fps target always wins;
    // the grade + ash/embers are part of the optional ATMOSPHERE (off by default → clean
    // screen) — gating lives in perf.ts (gradeAmount/moteBudget) so the selftest can pin it
    gradeAmt.value = gradeAmount(quality.tier, settings.atmosphere);
    uDetail.value = quality.tier <= 1 ? 1.0 : quality.tier === 2 ? 0.5 : 0.0;
    ambient.setBudget(moteBudget(quality.tier, settings.atmosphere));
    city?.setVisualTier(quality.tier); // cosmetic city LOD only — collidable rects never change
    const gov = pinnedTier >= 0 ? 'fixed' : `${targetFps}fps target`;
    hud.setBackend(`${onWebGPU() ? 'WebGPU' : 'WebGL2'}${backendNote} · ${gov} · quality: ${tq.label}${bloomEnabled ? '' : ' (no bloom)'}`);
  }
  if (pinnedTier >= 0) quality.tier = pinnedTier;
  applyQuality();

  track('tech_profile', {
    backend: onWebGPU() ? 'webgpu' : 'webgl2', backend_forced: normNote(backendNote), bloom_ok: !!post,
    dpr_bucket: dprBucket(devicePixelRatio), screen_tier: screenTier(screen.width, screen.height), target_fps: targetFps,
  });

  // size from visualViewport (handles the iOS dynamic toolbar) + the mobile DPR cap
  function applySize(): void {
    const [w, h] = viewportWH();
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, dprCap(QUALITY_TIERS[quality.tier].pixelRatioCap)));
    renderer.setSize(w, h);
  }
  window.addEventListener('resize', applySize);
  window.addEventListener('orientationchange', () => requestAnimationFrame(() => requestAnimationFrame(applySize)));
  window.visualViewport?.addEventListener('resize', applySize);

  // --- game flow ---
  let started = false;
  let over = false;
  let leveling = false;
  let paused = false;
  // one source of truth for "input should act": shared by keys and touch buttons
  const canAct = (): boolean => started && !over && !leveling && !paused;
  let godMode = false; // cheat: invincibility
  let shake = 0; // screen-shake magnitude, decays each frame
  const addShake = (a: number) => { shake = Math.min(2.2, shake + a); };
  let hitStop = 0; // brief slow-mo (seconds of real time) for impact on big events
  // active abilities
  let missileRefillTimer = MISSILE_REFILL;
  let dashCd = 0;     // dash cooldown remaining
  let musicTimer = 0; // throttles music-intensity updates
  let runMaxZone = 0; // furthest zone reached this run (for meta-progression milestones)
  let dashTime = 0;   // dash burst remaining
  let infinite = false; // 'padirules' cheat: infinite dash + missiles + nukes (topped up each tick)
  let dashDirX = 0, dashDirZ = 1;
  let iframes = 0;    // invulnerability window (during/after dash)
  const DASH_COOLDOWN = 2.2, DASH_TIME = 0.16, DASH_SPEED = 70, DASH_IFRAMES = 0.3;
  const DASH_STRIKE_DPS = 600, DASH_KNOCK = 18; // phase-strike: shred chaff + shove enemies you dash through (bosses immune)
  const SPAWN_GRACE = 0.8; // spawn protection: i-frames at deploy + auto-engage auto-fire after this delay

  // apply persisted audio settings (URL ?mute still wins)
  sfx.setVolume(settings.volume / 100);
  sfx.setMuted(!settings.sound);
  if (params.has('mute')) sfx.setMuted(true);

  const deploy = (idx: number) => {
    settings.avatar = idx;
    saveSettings(settings);
    setAvatar(idx);
    started = true;
    runMaxZone = 0;
    if (isDaily) recordDailyPlayed(Date.now()); // advance the local daily streak the moment a daily run starts
    // FREEPLAY: apply earned capability unlocks (start with the secondaries you've unlocked).
    // DAILY: explicitly clears them instead, so a prior freeplay run in the same session
    // can't leak unlocks into the equal-footing competition. (Pinned by the selftest.)
    applyStartingSecondaries(state, isDaily);
    iframes = SPAWN_GRACE; // brief invulnerability so the first-frame spawn swarm can't instantly CONSUME you
    buildWorld(); // generate the collidable city from the now-final seed
    touch?.setFireVisible(!settings.autoFire); // mobile FIRE button only when auto-fire is off
    applyAimMode(); // reticle cursor (desktop) / aim stick (mobile) for manual modes
    sfx.initAudio();
    sfx.setMusicVolume(settings.music / 100);
    sfx.startMusic(); // procedural neon drone for the run
    runsThisSession++;
    track('run_start', {
      mode: isDaily ? dailyMode : 'free', survivor: AVATARS[idx].name,
      daily_num: isDaily ? dailyNum : null, ttfr_ms: Math.round(performance.now() - pageLoadT),
      backend: onWebGPU() ? 'webgpu' : 'webgl2',
    });
  };
  // challenge link drops straight into the run; otherwise pick a survivor first
  const startRun = () => {
    if (challengeSeed != null) deploy(settings.avatar);
    else hud.showAvatarSelect(AVATARS, settings.avatar, deploy);
  };
  // title screen — also the landing spot for in-app restarts, so the daily
  // num/best are recomputed on every show (a rerun can cross midnight)
  function showTitle(): void {
    hud.showStart({
      challengeSeed,
      daily: { num: dailyNumber(Date.now()), best: Math.max(...DIFFICULTIES.map(m => getDailyBest(dailyNumber(Date.now()), m))) },
      onDaily: () => {
        isDaily = true;
        dailyNum = dailyNumber(Date.now());
        setSeed(dailySeed(Date.now())); // global same-seed run for everyone today (mode never touches the seed)
        const cards = DIFFICULTIES.map(m => ({
          mode: m,
          label: m.toUpperCase(),
          tag: { easy: 'auto-fire · auto-aim', medium: 'auto-fire · manual aim', hard: 'fully manual' }[m],
          best: getDailyBest(dailyNum, m),
        }));
        hud.showDailyModeSelect(dailyNum, cards, settings.dailyMode, (m) => {
          dailyMode = m;
          settings.dailyMode = m;
          applyPreset(settings, m); // lock the assist flags for this run
          saveSettings(settings);
          startRun();
        });
      },
      onFreePlay: () => {
        // plain free play rolls a fresh seed; a challenge link re-seeds its exact
        // run (matters after an in-app restart, where the first run advanced the stream)
        setSeed(challengeSeed == null ? randomSeed() : challengeSeed);
        startRun();
      },
    });
  }
  track('title_shown', {
    challenge: challengeSeed != null, daily_num: dailyNumber(Date.now()),
    daily_best_local: Math.max(...DIFFICULTIES.map(m => getDailyBest(dailyNumber(Date.now()), m))),
  });
  showTitle();

  function togglePause(): void {
    if (!started || over || leveling) return; // can't pause pre-start, dead, or mid-level-up
    paused = !paused;
    if (paused) hud.showPause();
    else { hud.hidePause(); closeSettings(); }
  }

  // --- cheat codes: type the sequence anytime ---
  const cheats: { code: string; effect: () => string }[] = [
    { code: 'god', effect: () => { godMode = !godMode; return godMode ? 'GOD MODE ON' : 'GOD MODE OFF'; } },
    { code: 'guns', effect: () => { state.dmg = 80; state.fireRate = 14; state.projectiles = 8; state.pierce = 6; state.bulletSpeed = 48; state.orbitalLevel = 5; state.teslaLevel = 5; state.droneLevel = 6; UPGRADES[8].count = 5; UPGRADES[9].count = 5; UPGRADES[10].count = 6; return 'MAX WEAPONS'; } }, // mark secondaries maxed so they're not re-offered past cap
    { code: 'tank', effect: () => { state.maxHp += 200; state.hp = state.maxHp; return '+200 MAX HP'; } },
    { code: 'boss', effect: () => { spawnBoss(); return 'BOSS SUMMONED'; } },
    { code: 'horde', effect: () => { for (let i = 0; i < 400; i++) { const a = spawnRand() * Math.PI * 2, r = 18 + spawnRand() * 40; swarm.spawn((spawnRand() * BOSS_TYPE) | 0, player.position.x + Math.cos(a) * r, player.position.z + Math.sin(a) * r); } return 'HORDE SUMMONED'; } }, // seeded spawn stream (not Math.random) so it stays deterministic
    { code: 'rich', effect: () => { state.score += 10000; return '+10000 SCORE'; } },
    { code: 'levelup', effect: () => { state.pendingLevels++; return 'LEVEL UP'; } },
    // the everything cheat: god mode, max level + every attribute maxed, whole map revealed,
    // infinite dash + missiles + nukes
    { code: 'padirules', effect: () => {
      godMode = true; infinite = true;
      state.dmg = 120; state.fireRate = 16; state.projectiles = 9; state.pierce = 8; state.bulletSpeed = 52;
      state.moveSpeed = 22; state.magnet = 40; state.regen = 15;
      state.maxHp = 100000; state.hp = state.maxHp;
      state.orbitalLevel = 5; state.teslaLevel = 5; state.droneLevel = 6;
      UPGRADES[8].count = 5; UPGRADES[9].count = 5; UPGRADES[10].count = 6; // secondaries maxed → not re-offered past cap
      state.level = 99; state.xp = 0; state.xpNeed = Number.MAX_SAFE_INTEGER; state.pendingLevels = 0; // max level, no more level-ups
      state.missiles = MISSILE_MAX; state.nukes = NUKE_MAX;
      minimap.revealAll();
      return 'PADI RULES 👑 GODLIKE';
    } },
  ];
  let cheatBuf = '';
  function applyCheat(name: string): string | null {
    runTainted = true; // any cheat taints the run (excluded from the leaderboard)
    const c = cheats.find(x => x.code === name);
    if (!c) return null;
    const msg = c.effect();
    hud.toast('✓ ' + msg);
    return msg;
  }
  // --- single keydown dispatcher ---
  // One window listener for mute/pause, cheat typing, and bound game actions (formerly three).
  // The sections are independent — no early return between them — so e.g. KeyM both toggles
  // mute and feeds the cheat buffer, exactly as the separate listeners did. (input.ts keeps
  // its own held-key tracking; the remap capture in captureKey stopImmediatePropagation()s
  // in the capture phase, so a capture press never reaches this dispatcher.)
  function onKeydown(e: KeyboardEvent): void {
    // global toggles
    if (e.code === 'KeyM') sfx.toggleMute();
    else if (e.code === 'Escape') { if (settingsOpen()) closeSettings(); else togglePause(); }

    // cheat sequence buffer
    if (e.key.length === 1 && /[a-z]/i.test(e.key)) {
      cheatBuf = (cheatBuf + e.key.toLowerCase()).slice(-16);
      for (const c of cheats) {
        if (cheatBuf.endsWith(c.code)) { applyCheat(c.code); cheatBuf = ''; break; }
      }
    }

    // bound game actions (remappable) — only during active play
    if (!canAct()) return;
    const a = resolveAction(settings.keybinds, e.code);
    if (a === 'fire') e.preventDefault();              // polled (held) — the volley loop reads it
    else if (a === 'missile') { if (!e.repeat) fireMissile(); }
    else if (a === 'nuke') { if (!e.repeat) fireNuke(); }
    else if (a === 'dash' || e.code === 'ShiftRight') { if (!e.repeat) doDash(); } // ShiftRight = fixed dash alias
  }
  if (prevKeydown) window.removeEventListener('keydown', prevKeydown); // reset symmetry: never stack dispatchers
  prevKeydown = onKeydown;
  window.addEventListener('keydown', onKeydown);

  // --- pause-menu settings controls ---
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const qSel = byId<HTMLSelectElement>('set-quality');
  const fpsSel = byId<HTMLSelectElement>('set-fps');
  const bloomChk = byId<HTMLInputElement>('set-bloom');
  const atmosChk = byId<HTMLInputElement>('set-atmosphere');
  const soundChk = byId<HTMLInputElement>('set-sound');
  const volRange = byId<HTMLInputElement>('set-volume');
  const musicRange = byId<HTMLInputElement>('set-music');
  const zoomRange = byId<HTMLInputElement>('set-zoom');
  const autofireChk = byId<HTMLInputElement>('set-autofire');
  const gunlockChk = byId<HTMLInputElement>('set-gunlock');
  const misslockChk = byId<HTMLInputElement>('set-misslock');
  const presetBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('#set-presets .preset-btn'));
  const keysList = byId('set-keys');
  const settingsOverlay = byId('settings-overlay');
  const controlsLocked = () => isDaily; // daily locks controls for the run; free play stays editable

  // --- keybind remap rows (desktop) ---
  const keyRows = new Map<KeyAction, HTMLButtonElement>();
  function buildKeyRows(): void {
    if (keyRows.size) return;
    for (const a of KEY_ACTIONS) {
      const row = document.createElement('button');
      row.className = 'kb-row';
      row.dataset.action = a;
      row.innerHTML = `<span>${ACTION_LABELS[a]}</span><kbd></kbd>`;
      row.addEventListener('click', () => captureKey(a, row));
      keysList.appendChild(row);
      keyRows.set(a, row);
    }
  }
  function syncKeyControls(): void {
    buildKeyRows();
    for (const a of KEY_ACTIONS) (keyRows.get(a)!.querySelector('kbd') as HTMLElement).textContent = keyLabel(settings.keybinds[a]);
    updateKeyHints();
  }
  // keep the in-game ability HUD's key hints in sync with the (remappable) bindings
  function updateKeyHints(): void {
    byId('ab-missile-key').textContent = `[${keyLabel(settings.keybinds.missile)}]`;
    byId('ab-nuke-key').textContent = `[${keyLabel(settings.keybinds.nuke)}]`;
    byId('ab-dash-key').textContent = `[${keyLabel(settings.keybinds.dash)}]`;
  }
  updateKeyHints(); // initial paint (before any settings open)
  let capturing = false;
  function captureKey(action: KeyAction, row: HTMLButtonElement): void {
    if (controlsLocked() || capturing) return;
    capturing = true;
    row.classList.add('capturing');
    (row.querySelector('kbd') as HTMLElement).textContent = 'PRESS…';
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopImmediatePropagation(); // never reach game/cheat/pause handlers
      window.removeEventListener('keydown', onKey, true);
      capturing = false;
      row.classList.remove('capturing', 'bad');
      if (e.code === 'Escape') { syncKeyControls(); return; } // cancel
      if (!isBindable(e.code)) { row.classList.add('bad'); syncKeyControls(); return; }
      const old = settings.keybinds[action];
      const other = KEY_ACTIONS.find(k => k !== action && settings.keybinds[k] === e.code);
      settings.keybinds[action] = e.code;
      if (other) settings.keybinds[other] = old; // swap displaced action onto the freed key
      setKeyMap(settings.keybinds); saveSettings(settings); syncKeyControls();
    };
    window.addEventListener('keydown', onKey, true); // capture phase
  }
  byId<HTMLButtonElement>('kb-reset').addEventListener('click', () => {
    if (controlsLocked()) return;
    settings.keybinds = defaultKeys();
    setKeyMap(settings.keybinds); saveSettings(settings); syncKeyControls();
  });

  function syncSettings(): void {
    qSel.value = settings.quality;
    fpsSel.value = String(settings.fps);
    bloomChk.checked = settings.bloom;
    atmosChk.checked = settings.atmosphere;
    zoomRange.value = String(Math.round(settings.zoom * 100));
    soundChk.checked = settings.sound;
    volRange.value = String(settings.volume);
    musicRange.value = String(settings.music);
    autofireChk.checked = settings.autoFire;
    gunlockChk.checked = settings.gunLock;
    misslockChk.checked = settings.missileLock;
    const p = flagsToPreset(settings); // highlight derived from booleans — never lies
    presetBtns.forEach(b => b.classList.toggle('active', b.dataset.diff === p));
    byId('set-fire-hint').textContent =
      (settings.autoFire ? 'GUN auto-fires' : 'GUN: hold FIRE to shoot') +
      ' · aim ' + (settings.gunLock ? 'auto-locks nearest' : 'follows facing') +
      ' · missile ' + (settings.missileLock ? 'homes' : 'dumb-fires');
    const locked = controlsLocked();
    byId('set-controls').dataset.locked = String(locked);
    byId('set-locked-note').classList.toggle('hidden', !locked);
    if (locked) byId('set-locked-mode').textContent = dailyMode.toUpperCase();
    syncKeyControls();
  }

  function applySettings(): void {
    targetFps = settings.fps;
    targetFrameMs = 1000 / targetFps;
    pinnedTier = qualityTier(settings.quality);
    if (pinnedTier >= 0) quality.tier = pinnedTier;
    bloomAllowed = settings.bloom;
    sfx.setMuted(!settings.sound);
    sfx.setVolume(settings.volume / 100);
    sfx.setMusicVolume(settings.music / 100); // wire the (previously dead) Music slider
    applyQuality();
    saveSettings(settings);
  }

  // manual aim (gunLock off) → desktop reticle cursor + mobile right-thumb aim stick
  function applyAimMode(): void {
    const manual = !settings.gunLock;
    if (!isTouch) document.body.classList.toggle('manual-aim', manual);
    touch?.setAimMode(manual);
  }

  // control mutations are blocked while a daily run locks the tier
  const onCtl = (mut: () => void) => { if (controlsLocked()) return; mut(); applySettings(); applyAimMode(); syncSettings(); };
  autofireChk.addEventListener('change', () => onCtl(() => { settings.autoFire = autofireChk.checked; touch?.setFireVisible(!settings.autoFire); }));
  gunlockChk.addEventListener('change', () => onCtl(() => { settings.gunLock = gunlockChk.checked; }));
  misslockChk.addEventListener('change', () => onCtl(() => { settings.missileLock = misslockChk.checked; }));
  presetBtns.forEach(b => b.addEventListener('click', () => onCtl(() => applyPreset(settings, b.dataset.diff as Difficulty))));

  qSel.addEventListener('change', () => { settings.quality = qSel.value as QualityMode; applySettings(); });
  fpsSel.addEventListener('change', () => { settings.fps = Number(fpsSel.value); applySettings(); });
  bloomChk.addEventListener('change', () => { settings.bloom = bloomChk.checked; applySettings(); });
  atmosChk.addEventListener('change', () => { settings.atmosphere = atmosChk.checked; applySettings(); });
  soundChk.addEventListener('change', () => { settings.sound = soundChk.checked; applySettings(); });
  volRange.addEventListener('input', () => { settings.volume = Number(volRange.value); applySettings(); });
  musicRange.addEventListener('input', () => { settings.music = Number(musicRange.value); applySettings(); });
  zoomRange.addEventListener('input', () => { settings.zoom = clampZoom(Number(zoomRange.value) / 100); saveSettings(settings); });

  // settings overlay (shared by title gear + pause)
  function settingsOpen(): boolean { return !settingsOverlay.classList.contains('hidden'); }
  function openSettings(): void { syncSettings(); settingsOverlay.classList.remove('hidden'); }
  function closeSettings(): void { settingsOverlay.classList.add('hidden'); }
  byId<HTMLButtonElement>('settings-done').addEventListener('click', closeSettings);
  byId<HTMLButtonElement>('title-gear').addEventListener('click', openSettings);
  byId<HTMLButtonElement>('hud-gear').addEventListener('click', () => togglePause());
  byId<HTMLButtonElement>('pause-settings-btn').addEventListener('click', openSettings);
  byId<HTMLButtonElement>('resume-btn').addEventListener('click', () => togglePause());
  byId<HTMLButtonElement>('pause-restart-btn').addEventListener('click', () => quitRun());

  // tap the backdrop (outside the content) to close — mobile has no Esc key
  const pauseOverlayEl = byId('pause-overlay');
  pauseOverlayEl.addEventListener('click', e => { if (e.target === pauseOverlayEl) togglePause(); });
  settingsOverlay.addEventListener('click', e => { if (e.target === settingsOverlay) closeSettings(); });

  // mobile zoom buttons (top-right) — desktop uses the wheel + / - keys
  const stepZoom = (d: number) => { settings.zoom = clampZoom(settings.zoom + d); saveSettings(settings); };
  byId<HTMLButtonElement>('zoom-in').addEventListener('pointerdown', e => { e.preventDefault(); stepZoom(-0.15); });
  byId<HTMLButtonElement>('zoom-out').addEventListener('pointerdown', e => { e.preventDefault(); stepZoom(0.15); });

  function openLevelUp(): void {
    const choices = rollUpgrades(3);
    if (choices.length === 0) {
      // every upgrade maxed — don't softlock on an empty card list
      state.pendingLevels = 0;
      leveling = false;
      return;
    }
    leveling = true;
    sfx.sfxLevelUp();
    hud.showLevelUp(choices, u => {
      u.count++;
      u.apply(state);
      state.pendingLevels--;
      hud.update(state, swarm.count);
      if (state.pendingLevels > 0) openLevelUp();
      else leveling = false;
    });
  }

  // --- spawn director ---
  let spawnAcc = 0;
  let hordeTimer = 40;
  let bossTimer = BOSS_INTERVAL;
  let bossesSpawned = 0;
  let activeBosses = 0;

  function spawnBoss(): void {
    // bosses are sequential (one at a time) and never spawn into a full pool — guard BOTH the timer
    // path and the 'boss' cheat so counters/warning/sfx don't fire on a spawn that silently no-ops.
    if (activeBosses > 0 || swarm.count >= MAX_ENEMIES) return;
    bossesSpawned++;
    const a = spawnRand() * Math.PI * 2;
    const rad = 50;
    swarm.spawn(BOSS_TYPE, player.position.x + Math.cos(a) * rad, player.position.z + Math.sin(a) * rad, bossHp(bossesSpawned));
    activeBosses++;
    hud.bossWarning();
    sfx.sfxBossWarn();
    addShake(0.7);
  }

  function director(dt: number): void {
    const t = state.time;
    // boss timer runs even at the pool cap so bosses are never starved out
    bossTimer -= dt;
    if (bossTimer <= 0) {
      bossTimer = BOSS_INTERVAL;
      if (swarm.count < MAX_ENEMIES) spawnBoss();
    }

    if (swarm.count > MAX_ENEMIES - 64) return;

    // ZONE PRESSURE: the city itself drives difficulty — downtown is the calm core, the suburb steps
    // it up, the national park is the danger frontier. Pushing outward = more enemies (+ better loot below).
    const zonePressure = city ? ([1.0, 1.35, 1.8][city.zoneAt(player.position.x, player.position.z)] ?? 1.0) : 1.0;
    spawnAcc += dt * spawnRate(t) * zonePressure;
    while (spawnAcc >= 1) {
      spawnAcc -= 1;
      const a = spawnRand() * Math.PI * 2;
      const rad = 52 + spawnRand() * 18;
      swarm.spawn(rollEnemyType(t), player.position.x + Math.cos(a) * rad, player.position.z + Math.sin(a) * rad);
    }

    hordeTimer -= dt;
    if (hordeTimer <= 0) {
      hordeTimer = 40;
      const n = hordeSize(t);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const rad = 58 + spawnRand() * 8;
        swarm.spawn(rollEnemyType(t + 30), player.position.x + Math.cos(a) * rad, player.position.z + Math.sin(a) * rad);
      }
    }
  }

  // project a world point to screen pixels (null if behind the camera)
  const _proj = new THREE.Vector3();
  function projectToScreen(x: number, y: number, z: number): { sx: number; sy: number } | null {
    _proj.set(x, y, z).project(camera);
    if (_proj.z > 1) return null;
    return { sx: (_proj.x * 0.5 + 0.5) * window.innerWidth, sy: (-_proj.y * 0.5 + 0.5) * window.innerHeight };
  }
  let prevBossHp = -1, bossDmgAccum = 0, bossDmgTimer = 0;

  // combo-milestone celebrations: each fires once per run (never re-fires on a
  // combo reset+reclimb), and a single-frame mass kill celebrates only the
  // highest milestone crossed — no toast/audio/shake spam
  const COMBO_MILESTONES = [10, 25, 50, 100, 200];
  let comboMilestoneIdx = 0;
  function checkComboMilestones(): void {
    if (comboMilestoneIdx >= COMBO_MILESTONES.length || state.combo < COMBO_MILESTONES[comboMilestoneIdx]) return;
    while (comboMilestoneIdx < COMBO_MILESTONES.length && state.combo >= COMBO_MILESTONES[comboMilestoneIdx]) comboMilestoneIdx++;
    const milestone = COMBO_MILESTONES[comboMilestoneIdx - 1];
    const mult = (1 + Math.min(state.combo, 40) * 0.1).toFixed(1);
    const sp = projectToScreen(player.position.x, 3, player.position.z);
    if (sp) hud.floatText(sp.sx, sp.sy - 40, `✦ ${milestone} COMBO  ×${mult} ✦`, '#ff8af0');
    sfx.sfxLevelUp();
    addShake(0.3);
  }

  /** Track the toughest living boss for the HUD bar + floating damage numbers. */
  function updateBossBar(dt: number): void {
    if (activeBosses <= 0) { hud.hideBoss(); prevBossHp = -1; return; }
    let bestHp = -1, bestMax = 1, bx = 0, bz = 0;
    for (let i = 0; i < swarm.count; i++) {
      if (swarm.type[i] === BOSS_TYPE && swarm.hp[i] > bestHp) {
        bestHp = swarm.hp[i];
        bestMax = swarm.maxHp[i];
        bx = swarm.posX[i];
        bz = swarm.posZ[i];
      }
    }
    if (bestHp < 0) { hud.hideBoss(); prevBossHp = -1; return; }
    hud.setBoss(bestHp, bestMax);

    // accumulate damage to the lead boss; pop a floating number periodically
    if (prevBossHp >= 0) {
      const d = prevBossHp - bestHp;
      if (d > 0 && d < prevBossHp) bossDmgAccum += d; // skip spawn/death/new-boss jumps
    }
    prevBossHp = bestHp;
    bossDmgTimer -= dt;
    if (bossDmgTimer <= 0 && bossDmgAccum >= 1) {
      const sp = projectToScreen(bx, ENEMY_TYPES[BOSS_TYPE].radius + 2.5, bz);
      if (sp) hud.floatText(sp.sx, sp.sy, '-' + Math.round(bossDmgAccum), '#ff77ff');
      bossDmgAccum = 0;
      bossDmgTimer = 0.2;
    }
  }

  // --- firing ---
  let fireAcc = 0;
  const CRIT_CHANCE = 0.15, CRIT_MULT = 2.2; // gun crit: a seeded chance per volley for ×dmg + a "CRIT" pop
  let lastCritShown = 0; // throttles the crit floater so it can't spam at high fire rate
  let fireHeld = false; // desktop FIRE key/mouse held (manual auto-fire-off mode)
  const setFireHeld = (v: boolean): void => { fireHeld = v; };
  let engaged = false;  // suppress auto-fire until the player first moves/aims (no stray spawn bullet)
  let facing = Math.PI; // face "forward" (−z, the camera's view dir) so a dash before the first update goes forward, not backward
  let muzzle = 0; // muzzle-flash glow pulse, decays each frame
  const baseGlow = glow.intensity;
  // Hide/show the survivor WITHOUT toggling player.visible: that would drop the child `glow`
  // PointLight from the scene's light set, which changes the lights cache key and forces every
  // render object to be rebuilt (on WebGPU this rebuilt the big pools at a tiny live count — see
  // the InstanceNode patch at the top). The light stays in the scene; only its intensity goes dark.
  function showPlayer(v: boolean): void {
    ring.visible = v;
    if (survivor) survivor.visible = v;
    glow.intensity = v ? baseGlow : 0;
  }

  function fireVolley(): void {
    const px = player.position.x, pz = player.position.z;
    let dirX = Math.sin(facing), dirZ = Math.cos(facing); // default: where we FACE
    if (settings.gunLock) {                                // ON => auto-aim nearest
      const target = swarm.nearest(px, pz);
      if (target < 0) return; // nothing to lock onto → don't fire into empty space (no stray bullet)
      const dx = swarm.posX[target] - px, dz = swarm.posZ[target] - pz;
      const d = Math.sqrt(dx * dx + dz * dz) + 1e-6;
      dirX = dx / d;
      dirZ = dz / d;
    } // OFF => keep facing dir, no nearest scan
    const n = state.projectiles;
    const spread = 0.14;
    const base = Math.atan2(dirX, dirZ) - ((n - 1) / 2) * spread;
    const crit = combatRand() < CRIT_CHANCE;     // seeded combat stream → same seed+inputs reproduce the same crits
    const dmg = crit ? state.dmg * CRIT_MULT : state.dmg;
    const pierce = state.pierce + (city && city.groundHeight(px, pz) > 6 ? 2 : 0); // HIGH GROUND: +pierce up the mountain
    for (let k = 0; k < n; k++) {
      const a = base + k * spread;
      bullets.fire(px, pz, Math.sin(a), Math.cos(a), state.bulletSpeed, dmg, pierce);
    }
    muzzle = 1;
    if (crit) {
      sfx.sfxCrit();
      if (state.time - lastCritShown > 0.25) { // throttle the pop
        lastCritShown = state.time;
        const sp = projectToScreen(px + dirX * 4, 1.6, pz + dirZ * 4);
        if (sp) hud.floatText(sp.sx, sp.sy, '✦ CRIT', '#ffe45e');
      }
    } else {
      sfx.sfxFire(); // throttled internally
    }
  }

  // --- active abilities ---
  function fireMissile(): void {
    if (state.missiles <= 0) { hud.toast('NO MISSILES'); return; }
    const px = player.position.x, pz = player.position.z;
    let dirX = Math.sin(facing), dirZ = Math.cos(facing);
    const homing = settings.missileLock; // ON => aim+seek nearest; OFF => dumb-fire straight along facing
    if (homing) {
      const t = swarm.nearest(px, pz);
      if (t >= 0) { const dx = swarm.posX[t] - px, dz = swarm.posZ[t] - pz; const d = Math.sqrt(dx * dx + dz * dz) + 1e-6; dirX = dx / d; dirZ = dz / d; }
    }
    // launch just ahead of the survivor so it doesn't pop out of their chest
    missiles.fire(px + dirX * 0.9, pz + dirZ * 0.9, dirX, dirZ, MISSILE_DMG, MISSILE_AOE, homing);
    state.missiles--;
    // muzzle flash so the launch reads as a real "fire"
    particles.burst(px + dirX * 1.1, 0.7, pz + dirZ * 1.1, new THREE.Color(0xffe6b0), 22, 18);
    addShake(0.35);
    sfx.sfxFire();
  }

  function fireNuke(): void {
    if (state.nukes <= 0) { hud.toast('NO NUKES'); return; }
    state.nukes--;
    const px = player.position.x, pz = player.position.z;
    // clear the visible field; bosses only take a heavy dent
    for (let i = 0; i < swarm.count; i++) {
      const dx = swarm.posX[i] - px, dz = swarm.posZ[i] - pz;
      if (dx * dx + dz * dz < 62 * 62) {
        swarm.hp[i] -= swarm.type[i] === BOSS_TYPE ? 450 : NUKE_DMG;
        swarm.flash[i] = HIT_FLASH;
      }
    }
    // EPIC detonation: shockwave rings + ground flash + light pillar, plus
    // layered debris — a white-hot core, a fast cyan energy ring, falling embers.
    blast.detonate(px, pz);
    particles.burst(px, 1.4, pz, new THREE.Color(0xffffff), 140, 30); // white-hot core
    particles.burst(px, 0.9, pz, new THREE.Color(0x9ff0ff), 110, 46); // fast energy ring
    particles.burst(px, 0.6, pz, new THREE.Color(0xffb83a), 130, 16); // fire / falling embers (nudged above the 0.75 bloom-luma threshold so they glow)
    hud.flash('#e6fcff', 1);
    addShake(2.6); // clamps to the shake cap, but spends it all
    hitStop = 0.22; // a heavier freeze for weight
    sfx.sfxBossDie();
    hud.toast('☢ NUCLEAR STRIKE');
  }

  // dash phase-strike: while dashing, damage + knock back every (non-boss) enemy you overlap, so the
  // panic button becomes an offensive repositioning tool. The grid is last frame's build, but its center
  // matches (dashStrike runs before this frame's player move) and phaseStrike's +1 cell pad swallows a
  // frame of enemy drift. Logic lives in swarm.ts (phaseStrike) so the selftest can pin it.
  function dashStrike(dt: number): void {
    phaseStrike(swarm, grid, player.position.x, player.position.z, PLAYER_RADIUS + 0.7, DASH_STRIKE_DPS * dt, DASH_KNOCK * dt);
  }
  function doDash(): void {
    if (dashCd > 0) return;
    const mv = getMove();
    if (mv.x !== 0 || mv.z !== 0) { dashDirX = mv.x; dashDirZ = mv.z; }
    else { dashDirX = Math.sin(facing); dashDirZ = Math.cos(facing); }
    dashTime = DASH_TIME;
    dashCd = DASH_COOLDOWN;
    iframes = DASH_IFRAMES;
    addShake(0.15);
    sfx.sfxPickup();
  }

  // on-screen touch controls (joystick + ability buttons), only on coarse-pointer devices
  const touch = isTouch ? createTouch({ fireMissile, fireNuke, doDash, canAct }) : null;
  if (touch) {
    // a resize/rotation/keyboard-close invalidates a held stick's base position — drop the
    // sticks rather than let a stale clamp drift the player (re-press re-centers instantly)
    const resetSticks = (): void => { touch.resetMove(); touch.resetAim(); };
    window.addEventListener('resize', resetSticks);
    window.addEventListener('orientationchange', resetSticks);
    window.visualViewport?.addEventListener('resize', resetSticks);
  }

  // desktop camera zoom — mouse wheel (during play) + persist held-key zoom on release
  const ZOOM_KEYS = new Set(['Equal', 'Minus', 'NumpadAdd', 'NumpadSubtract']);
  window.addEventListener('wheel', e => {
    if (isTouch || !canAct()) return; // only during active play; never steals scroll from menus
    e.preventDefault();
    settings.zoom = clampZoom(settings.zoom + Math.sign(e.deltaY) * 0.1); // wheel down = zoom out (more field)
    saveSettings(settings);
  }, { passive: false });
  window.addEventListener('keyup', e => { if (ZOOM_KEYS.has(e.code)) saveSettings(settings); });

  // desktop MOUSE AIM: unproject the cursor onto the ground (y=0) through the LIVE
  // camera each move, so aim is correct at every zoom; LMB hold-fires, RMB launches a missile.
  if (!isTouch) {
    const _ray = new THREE.Raycaster();
    const _ndc = new THREE.Vector2();
    const _ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const _hit = new THREE.Vector3();
    window.addEventListener('pointermove', e => {
      _ndc.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
      _ray.setFromCamera(_ndc, camera);
      if (_ray.ray.intersectPlane(_ground, _hit)) setMouseAim(_hit.x - player.position.x, _hit.z - player.position.z);
      else clearMouseAim(); // cursor above the horizon / off-plane → drop the aim instead of firing a stale dir
    });
    const canvas = renderer.domElement;
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    // mousedown (NOT pointerdown): pointerdown only fires on the first button down, so RMB pressed
    // while LMB is already held never registered — mousedown fires for every button independently,
    // letting you fire a missile/nuke WHILE holding the gun.
    canvas.addEventListener('mousedown', e => {
      if (e.button === 1) e.preventDefault(); // no middle-click autoscroll
      if (!canAct()) return;
      if (e.button === 0) setFireHeld(true);                          // LMB = fire the gun (hold)
      else if (e.button === 2) { e.preventDefault(); fireMissile(); } // RMB = missile
      else if (e.button === 1) fireNuke();                            // MMB = nuke
    });
    window.addEventListener('mouseup', e => { if (e.button === 0) setFireHeld(false); });
    window.addEventListener('blur', () => setFireHeld(false));
  }

  // wall-clock ability cooldown + missile refill (unaffected by hit-stop slow-mo)
  function tickRealtime(rdt: number): void {
    if (infinite) { dashCd = 0; state.missiles = MISSILE_MAX; state.nukes = NUKE_MAX; return; } // 'padirules' top-up
    if (dashCd > 0) dashCd -= rdt;
    if (state.missiles < MISSILE_BASE) {
      missileRefillTimer -= rdt;
      if (missileRefillTimer <= 0) { state.missiles++; missileRefillTimer = MISSILE_REFILL; }
    } else {
      missileRefillTimer = MISSILE_REFILL; // primed; kill-drops can stockpile past the base
    }
  }

  /** Bank a finished run — daily best, lifetime meta (unlock milestones), run_end telemetry and
   *  the Daily leaderboard submit — whether it ended by death or was abandoned from the pause menu. */
  function bankRun(reason: 'death' | 'quit') {
    const newDailyBest = isDaily ? recordDailyScore(dailyNum, dailyMode, state.score) : false;
    // META: fold this run into lifetime totals + surface any newly-crossed capability milestone
    const beforeUnlocks = unlockedIds();
    const meta = recordRun(state.kills, runMaxZone);
    const newUnlock = UNLOCKS.find(u => u.has(meta) && !beforeUnlocks.includes(u.id)) ?? null;
    const seed = getSeed();
    // telemetry + global-leaderboard submit (both no-op when the backend flag is off)
    track('run_end', {
      mode: isDaily ? dailyMode : 'free', survivor: AVATARS[settings.avatar].name,
      score: state.score, kills: state.kills, level: state.level, time_s: state.time, combo_peak: state.comboPeak,
      is_daily: isDaily, daily_num: isDaily ? dailyNum : null, new_daily_best: newDailyBest,
      run_index: runsThisSession, tainted: runTainted, end_reason: reason,
    });
    if (isDaily && !runTainted) {
      submitScore({
        score: state.score, kills: state.kills, level: state.level, time: state.time, combo_peak: state.comboPeak,
        survivor: AVATARS[settings.avatar].name, mode: dailyMode, seed, daily_num: dailyNum,
        backend: onWebGPU() ? 'webgpu' : 'webgl2',
      });
    }
    return { newDailyBest, newUnlock, seed };
  }

  /** pause-menu RESTART: a started, still-live run is banked (reason 'quit') before it's wiped */
  function quitRun(): void {
    if (started && !over) bankRun('quit');
    resetRun();
  }

  function gameOver(): void {
    over = true;
    particles.burst(player.position.x, 1, player.position.z, new THREE.Color(0x44ffee), 160, 16);
    showPlayer(false);
    addShake(2.0);
    sfx.sfxDeath();
    sfx.stopMusic(); // silence the drone on death (the next deploy restarts it)
    hud.hideBoss();
    const { newDailyBest, newUnlock, seed } = bankRun('death');
    // anonymous run context for feedback — no UA, no id, no geo (privacy ceiling)
    const fbCtx: FeedbackCtx = {
      appVersion: APP_VERSION,
      backend: onWebGPU() ? 'webgpu' : 'webgl2',
      deviceClass: deviceClass(),
      viewport: `${innerWidth}x${innerHeight}`,
      dpr: Math.round((devicePixelRatio || 1) * 10) / 10,
      locale: navigator.language,
      mode: isDaily ? 'daily' : 'free',
      dailyNum: isDaily ? dailyNum : null,
      dailyMode: isDaily ? dailyMode : null,
      seed, survivor: AVATARS[settings.avatar].name,
      score: state.score, timeS: state.time | 0,
      level: state.level, kills: state.kills, comboPeak: state.comboPeak,
    };
    hud.showGameOver(state, {
      survivor: AVATARS[settings.avatar].name,
      seed,
      // UTM is appended ONLY when the backend is on, so shared links are unchanged while off
      shareUrl: `${location.origin}${location.pathname}?seed=${seed}${isDaily ? `&mode=${dailyMode}` : ''}${TELEMETRY_ENDPOINT ? `&utm_source=${isDaily ? 'challenge' : 'share'}` : ''}`,
      daily: isDaily ? { num: dailyNum, mode: dailyMode, best: getDailyBest(dailyNum, dailyMode), isBest: newDailyBest, streak: getStreak(Date.now()) } : null,
      newUnlock: newUnlock ? `${newUnlock.name} — ${newUnlock.desc}` : null,
      onFeedback: (input) => submitFeedback(input, fbCtx),
      onShare: (method) => track('share_click', { is_daily: isDaily, method, score: state.score }),
      onBoard: isDaily ? () => fetchBoard(dailyNum, dailyMode) : undefined,
      onRestart: resetRun,
    });
  }

  /** In-app restart: rewind everything a page reload used to reset by brute
   *  force, then land back on the title screen — the next deploy() rebuilds
   *  the world from whatever seed/mode the player picks there. */
  function resetRun(): void {
    // flow flags — the render loop idles like a fresh boot until the next deploy()
    started = false; over = false; leveling = false; paused = false;
    godMode = false; infinite = false; cheatBuf = '';
    runTainted = false; // a fresh run is clean until a cheat taints it again
    isDaily = false;    // re-armed by picking DAILY at the title screen
    // run state: same object (the __dbg handle keeps its reference), fresh values
    Object.assign(state, createState());
    for (const u of UPGRADES) u.count = 0; // owned-counts live on the module, not GameState
    // empty every pool + hide its instanced mesh (nothing redraws them while idle)
    for (const p of [swarm, bullets, gems, particles, missiles]) {
      p.count = 0; p.mesh.count = 0; p.mesh.visible = false;
    }
    drops.clear();
    orbitals.mesh.visible = false; // level re-syncs from the fresh state on the next update
    tesla.mesh.visible = false;    // stray bolt segments (≤0.18s life) fade out on the next run
    drones.body.visible = false; drones.tracer.visible = false;
    // spawn director + boss trackers
    spawnAcc = 0; hordeTimer = 40; bossTimer = BOSS_INTERVAL; bossesSpawned = 0; activeBosses = 0;
    prevBossHp = -1; bossDmgAccum = 0; bossDmgTimer = 0; comboMilestoneIdx = 0;
    // abilities + combat feel
    missileRefillTimer = MISSILE_REFILL; dashCd = 0; dashTime = 0; dashDirX = 0; dashDirZ = 1; iframes = 0;
    shake = 0; hitStop = 0; muzzle = 0; glow.intensity = baseGlow;
    fireAcc = 0; setFireHeld(false); engaged = false; lastCritShown = 0;
    musicTimer = 0; runMaxZone = 0;
    touch?.resetMove(); touch?.resetAim();
    // player + camera back to the boot pose
    facing = Math.PI; walkPhase = 0; walkAmt = 0;
    if (rig) rig.legL.rotation.x = rig.legR.rotation.x = rig.armL.rotation.x = rig.armR.rotation.x = 0;
    showPlayer(true);
    player.position.set(0, 0, 0);
    player.rotation.set(0, 0, 0);
    camera.position.set(0, 26, 15);
    camera.lookAt(0, 0, 0);
    (scene.fog as THREE.FogExp2).density = 0;
    // tear the city down — the next deploy() generates a fresh one from the final seed
    if (city) { disposeCity(scene, city); city = null; }
    blockGrid = null;
    swarm.setBlockGrid(null);
    sfx.stopMusic(); // a pause-menu restart arrives with the run's music still playing
    hud.hideBoss();
    hud.hidePause();
    closeSettings();
    showTitle();
  }

  // debug/benchmark hook: spawn a ring of n enemies around the player
  // (grants effectively infinite HP — it's a stress test, not a fair fight)
  (window as unknown as Record<string, unknown>).__spawnTest = (n: number) => {
    state.maxHp = state.hp = 1e9;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const rad = 15 + Math.random() * 45;
      // ambient types only (0..BOSS_TYPE-1) — bosses come from spawnBoss so
      // the activeBosses counter and boss bar stay consistent
      swarm.spawn((Math.random() * BOSS_TYPE) | 0, player.position.x + Math.cos(a) * rad, player.position.z + Math.sin(a) * rad);
    }
    return swarm.count;
  };

  // structured debug handle for E2E tests and console poking;
  // step() drives the real update/render path with a fixed dt so tests
  // stay deterministic even where rAF is throttled (hidden/headless tabs)
  (window as unknown as Record<string, unknown>).__dbg = {
    state, swarm, bullets, gems, particles, orbitals, tesla, drones, player, camera, upgrades: UPGRADES,
    spawnBoss,
    bosses: () => ({ active: activeBosses, spawned: bossesSpawned }),
    flags: () => ({ started, over, leveling, paused }),
    togglePause,
    resetRun,
    quitRun,
    applyCheat,
    godMode: () => godMode,
    quality: () => ({ tier: quality.tier, label: QUALITY_TIERS[quality.tier].label, emaMs: +quality.emaMs.toFixed(2), displayMs: +quality.displayMs.toFixed(2), bloom: bloomEnabled, pixelRatio: renderer.getPixelRatio() }),
    shake: () => shake,
    addShake,
    hitStop: () => hitStop,
    missiles, fireMissile, fireNuke, doDash,
    blast, blastActive: () => blast.active,
    touch, canAct, setTouchMove, clearTouchMove, getMove,
    fireVolley, setFireHeld, getAim, setMouseAim,
    facing: () => facing,
    city: () => city,
    regenCity: () => { buildWorld(); return city?.obstacles.count ?? 0; },
    collideAt: (x: number, z: number) => (blockGrid ? cellBlocked(blockGrid, x, z) === 1 : false),
    controls: () => ({ autoFire: settings.autoFire, gunLock: settings.gunLock, missileLock: settings.missileLock }),
    setControls: (p: Partial<Pick<Settings, 'autoFire' | 'gunLock' | 'missileLock'>>) => Object.assign(settings, p),
    isFiring: () => touch?.isFiring() ?? false,
    setFireVisible: (b: boolean) => touch?.setFireVisible(b),
    dashReady: () => dashCd <= 0,
    iframes: () => iframes,
    seed: () => getSeed(),
    setSeed,
    daily: () => ({ isDaily, num: dailyNum, mode: dailyMode }),
    audio: () => ({ ready: sfx.audioReady(), muted: sfx.isMuted() }),
    // test hook: feed a synthetic frame time to the governor and apply any tier change
    feedFrame: (frameMs: number) => {
      if (governQuality(quality, frameMs, targetFrameMs, 1 / 60)) applyQuality();
      return quality.tier;
    },
    backend: () => (onWebGPU() ? 'webgpu' : 'webgl2'),
    bloom: () => !!post,
    step: (dt = 1 / 60, frames = 1) => {
      for (let i = 0; i < frames; i++) {
        if (started && !over && !leveling && !paused) { tickRealtime(dt); update(dt); }
        else if (over) particles.update(dt);
        blast.update(dt);
        ambient.update(dt, camera.position.x, camera.position.z, performance.now() / 1000); // wall-clock flicker, consistent with the live loop
        city?.updateTunnels(player.position.x, player.position.z, dt); // mirror the rAF loop (tunnel + roof fades)
        hud.tick(dt);
        if (touch) { if (canAct()) touch.show(); else touch.hide(); }
      }
      if (started && !over) { minimap.update(player.position.x, player.position.z, facing, swarm); minimap.show(); }
      if (post && bloomEnabled) post.render();
      else renderer.render(scene, camera);
      prev = performance.now();
    },
  };

  // --- main loop ---
  let prev = performance.now();
  let fpsFrames = 0;
  let fpsTime = 0;

  function update(dt: number): void {
    state.time += dt;
    tickCombo(state, dt);

    // muzzle flash: brief glow brighten on fire, decays fast
    if (muzzle > 0.001) {
      muzzle *= Math.pow(0.0005, dt);
      glow.intensity = baseGlow * (1 + muzzle * 0.8);
    }

    // i-frames decay with the (possibly hit-stop-scaled) sim — fine, they're
    // part of the dash action; the wall-clock cooldown/refill are in tickRealtime
    if (iframes > 0) iframes -= dt;
    tickMouseAim(dt); // release a stale mouse aim after the cursor has been idle past the timeout
    musicTimer += dt; // ramp the music's brightness with the on-screen threat (throttled)
    if (musicTimer >= 0.4) { musicTimer = 0; sfx.setMusicIntensity(Math.min(1, swarm.count / 250), activeBosses > 0); }
    if (city) { const pz0 = city.zoneAt(player.position.x, player.position.z); if (pz0 > runMaxZone) runMaxZone = pz0; } // meta milestone tracking

    const mv = getMove();
    // engage on first move/aim, OR automatically once the spawn grace passes so an IDLE player still
    // auto-fires and defends itself (it was previously drained to 0 HP at ~12s having never fired)
    if (!engaged && (mv.x !== 0 || mv.z !== 0 || isAimActive() || state.time >= SPAWN_GRACE)) engaged = true;
    let tgtX = player.position.x + mv.x * state.moveSpeed * dt;
    let tgtZ = player.position.z + mv.z * state.moveSpeed * dt;
    // dash burst (fast, brief)
    if (dashTime > 0) {
      dashTime -= dt;
      tgtX += dashDirX * DASH_SPEED * dt;
      tgtZ += dashDirZ * DASH_SPEED * dt;
      dashStrike(dt); // shred + knock back enemies in the dash path
    }
    if (blockGrid) {
      // city collision: axis-slide along walls; substepped so a dash can't tunnel
      const rp = resolveMove(blockGrid, player.position.x, player.position.z, tgtX, tgtZ, PLAYER_RADIUS);
      player.position.x = rp.x; player.position.z = rp.z;
    } else {
      player.position.x = tgtX; player.position.z = tgtZ;
    }
    // WALK CYCLE: swing the hip/shoulder-pivoted legs + arms while moving (eased in/out), settle to neutral when idle
    if (rig) {
      const moving = Math.hypot(mv.x, mv.z) > 0.05 || dashTime > 0;
      walkAmt += ((moving ? 1 : 0) - walkAmt) * Math.min(1, dt * 12);
      walkPhase += dt * 10; // gait cadence
      const swing = Math.sin(walkPhase) * 0.7 * walkAmt;
      rig.legR.rotation.x = swing; rig.legL.rotation.x = -swing;
      rig.armR.rotation.x = -swing * 0.7; rig.armL.rotation.x = swing * 0.7; // arms counter-swing
    }
    // facing: in MANUAL aim modes (gunLock off) the body faces the AIM input
    // (mouse / aim-stick) — true twin-stick; otherwise it follows movement.
    const am = settings.gunLock ? null : getAim();
    if (am) {
      facing = Math.atan2(am.x, am.z); // mouse/stick is already smooth → snap
      player.rotation.y = facing;
      player.rotation.z = -mv.x * 0.12; // lean still follows movement
    } else if (mv.x !== 0 || mv.z !== 0) {
      const target = Math.atan2(mv.x, mv.z);
      let delta = target - facing;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      facing += delta * Math.min(1, dt * 12);
      player.rotation.y = facing;
      player.rotation.z = -mv.x * 0.12;
    }

    // keyboard zoom (held +/-), desktop only — '+' zooms IN (closer), '-' zooms OUT
    if (!isTouch) {
      const held = heldKeys();
      const zr = 0.9 * dt;
      if (held.has('Equal') || held.has('NumpadAdd')) settings.zoom = clampZoom(settings.zoom - zr);
      if (held.has('Minus') || held.has('NumpadSubtract')) settings.zoom = clampZoom(settings.zoom + zr);
    }
    // climbable-mountain elevation: the player + camera rise with the terrain (0 on flat ground)
    const gh = city ? city.groundHeight(player.position.x, player.position.z) : 0;
    player.position.y = gh;
    // zoom = dolly the follow-cam along its angle (height 26 + back 15 scaled together)
    const zlerp = Math.min(1, dt * 5);
    camera.position.x += (player.position.x - camera.position.x) * zlerp;
    camera.position.y += (26 * settings.zoom + gh - camera.position.y) * zlerp;
    camera.position.z += (player.position.z + 15 * settings.zoom - camera.position.z) * zlerp;
    // fog: an optional ATMOSPHERE effect (off by default). When on, it lives only in the national park
    // (Zone.Park === 2) and cross-fades as you enter/leave; when off it stays fully cleared.
    const inPark = settings.atmosphere && city ? city.zoneAt(player.position.x, player.position.z) === 2 : false;
    const fog = scene.fog as THREE.FogExp2;
    fog.density += ((inPark ? PARK_FOG : 0) - fog.density) * Math.min(1, dt * 2.5);
    // transient, zero-mean screen-shake offset (re-centered by the lerp next frame)
    if (shake > 0.001) {
      camera.position.x += (Math.random() * 2 - 1) * shake;
      camera.position.z += (Math.random() * 2 - 1) * shake;
      shake *= Math.pow(0.012, dt); // fast decay
    }
    camera.lookAt(player.position.x, gh, player.position.z); // track the player up the climbable mountain

    grid.build(swarm.posX, swarm.posZ, swarm.count, player.position.x, player.position.z);
    const damage = swarm.update(dt, state.time, player.position.x, player.position.z, grid, blockGrid);
    if (damage > 0 && !godMode && iframes <= 0) {
      state.hp -= damage;
      hud.damageFlash();
      addShake(Math.min(0.6, damage * 0.04));
      sfx.sfxHurt();
    }
    state.hp = Math.min(state.maxHp, state.hp + state.regen * dt);

    director(dt);

    // explicit fire (held key / mobile FIRE / aim stick / LMB) always works; auto-fire
    // waits until the player has engaged so it never looses a stray bullet at spawn
    const explicitFire = isDown(settings.keybinds, heldKeys(), 'fire')
      || (touch?.isFiring() ?? false)
      || fireHeld;
    // gunLock auto-aims the nearest enemy and fireVolley() returns when there's none, so it never
    // looses a stray spawn bullet — let it fire from t=0; only the manual-facing modes wait for engage.
    const wantFire = explicitFire || (settings.autoFire && (engaged || settings.gunLock));
    if (wantFire) {
      fireAcc += dt * state.fireRate;
      if (fireAcc > 4) fireAcc = 4;
      while (fireAcc >= 1) {
        fireAcc -= 1;
        fireVolley();
      }
    } else {
      fireAcc = 0; // no bank-up: a tap fires exactly one volley
    }

    bullets.update(dt, swarm, grid);
    missiles.update(dt, swarm, grid, particles, () => addShake(0.3));

    // secondary weapons read their level from game state each frame
    orbitals.level = state.orbitalLevel;
    orbitals.update(dt, state.time, player.position.x, player.position.z, swarm, grid);
    tesla.level = state.teslaLevel;
    tesla.update(dt, player.position.x, player.position.z, swarm, grid, particles);
    drones.level = state.droneLevel;
    drones.update(dt, state.time, player.position.x, player.position.z, swarm, grid, particles);

    swarm.sweepDead((x, z, xp, type) => {
      state.kills++;
      registerKill(state, type); // combo + score
      const t = ENEMY_TYPES[type];
      // ZONE LOOT: gems are worth more the further out you fight — risk/reward for the danger frontier
      const lootMult = city ? ([1.0, 1.15, 1.4][city.zoneAt(x, z)] ?? 1.0) : 1.0;
      // ammo DROPS from the tough enemies: brute +1 missile, heavy +2, boss +10 + a nuke
      const drop = ammoDropFor(type);
      if (drop.missiles || drop.nukes) {
        const gm = Math.min(MISSILE_MAX - state.missiles, drop.missiles); state.missiles += gm;
        const gn = Math.min(NUKE_MAX - state.nukes, drop.nukes); state.nukes += gn;
        const sp = projectToScreen(x, t.radius + 1.5, z);
        if (sp && (gm || gn)) hud.floatText(sp.sx, sp.sy, gn ? `+${gm} 🚀  +${gn} ☢` : `+${gm} 🚀`, '#7af3ff');
      }
      if (type === BOSS_TYPE) {
        activeBosses--;
        // bosses pay out a cluster of gems and a big explosion
        for (let g = 0; g < 6; g++) {
          gems.spawn(x + (combatRand() - 0.5) * 3, z + (combatRand() - 0.5) * 3, Math.ceil(xp * lootMult / 6));
        }
        particles.burst(x, t.radius, z, t.color, 90, 18);
        addShake(1.4);
        hitStop = 0.12; // punchy micro-freeze on the kill
        sfx.sfxBossDie();
        hud.toast('BOSS DOWN — +10 🚀  +1 ☢');
      } else {
        gems.spawn(x, z, Math.max(1, Math.round(xp * lootMult)));
        particles.burst(x, t.radius, z, t.color, type >= 2 ? 26 : 10);
        sfx.sfxKill(); // throttled internally
      }
    });

    checkComboMilestones();
    gems.update(dt, state.time, player.position.x, player.position.z, state.magnet, v => { grantXp(state, v); sfx.sfxPickup(); });
    // supply caches inside hollow buildings: walk over one to collect it
    drops.update(state.time, player.position.x, player.position.z, type => {
      let label: string;
      if (type === 0) { const g = Math.min(state.maxHp - state.hp, 100); state.hp += g; label = `+${Math.round(g)} ❤`; }
      else if (type === 1) { const g = Math.min(MISSILE_MAX - state.missiles, 10); state.missiles += g; label = `+${g} 🚀`; }
      else { const g = Math.min(NUKE_MAX - state.nukes, 1); state.nukes += g; label = `+${g} ☢`; }
      const sp = projectToScreen(player.position.x, 1.4, player.position.z);
      if (sp) hud.floatText(sp.sx, sp.sy, label, '#9bff52');
      sfx.sfxPickup();
      addShake(0.2);
    });
    particles.update(dt);

    if (state.hp <= 0) {
      // death ends the frame — never open a level-up under the game-over screen
      gameOver();
      hud.update(state, swarm.count);
      return;
    }
    if (state.pendingLevels > 0 && !leveling) openLevelUp();

    updateBossBar(dt);
    hud.setAbilities(state.missiles, state.nukes, dashCd <= 0);
    touch?.setAbilityState(state.missiles, state.nukes, dashCd <= 0);
    hud.update(state, swarm.count);
  }

  renderer.setAnimationLoop(() => {
    const now = performance.now();
    const rawDt = (now - prev) / 1000;
    const dt = Math.min(0.05, rawDt);
    prev = now;

    fpsFrames++;
    fpsTime += rawDt; // wall clock, so the readout stays honest below 20 FPS
    if (fpsTime >= 0.5) {
      hud.setFps(fpsFrames / fpsTime);
      fpsFrames = 0;
      fpsTime = 0;
    }

    // measure the display's real frame interval first (median rAF delta), then hold the
    // target frame rate — judged against max(target, display interval) — by flexing quality
    if (quality.displayMs === 0) calibrateDisplay(quality, rawDt * 1000);
    else if (pinnedTier < 0 && governQuality(quality, rawDt * 1000, targetFrameMs, rawDt)) {
      applyQuality();
    }

    // hit-stop: briefly slow the simulation for impact (UI/FPS use real time)
    let simDt = dt;
    if (hitStop > 0) {
      hitStop -= rawDt;
      simDt = dt * 0.18;
    }

    if (started && !over && !leveling && !paused) { tickRealtime(dt); update(simDt); }
    else if (over) particles.update(simDt); // let the death explosion play out
    blast.update(dt); // real-time so the nuke FX plays out through hit-stop / level-up
    ambient.update(dt, camera.position.x, camera.position.z, now / 1000); // the dead world keeps breathing
    city?.updateTunnels(player.position.x, player.position.z, dt); // fade a tunnel roof while you're inside it (real dt)
    hud.tick(dt);
    if (touch) { if (canAct()) touch.show(); else touch.hide(); } // show only during active play
    if (started && !over) { minimap.update(player.position.x, player.position.z, facing, swarm); minimap.show(); }
    else minimap.hide();

    if (post && bloomEnabled) post.render();
    else renderer.render(scene, camera);
  });

  // feedback + leaderboard: flush any queued items (all no-op until the backend flag
  // is set), and try a last-ditch beacon when the tab closes (covers RESTART's reload)
  flushFeedback();
  flushScores();
  window.addEventListener('pagehide', () => { beaconFlush(); beaconFlushScores(); });
  window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void flushScores(); });
}

start().catch(err => {
  console.error('Failed to start:', err);
  const box = document.createElement('div');
  box.style.cssText = 'color:#ff3355;font-family:monospace;padding:40px';
  box.append(
    'Failed to initialize renderer. This game needs WebGPU or WebGL2.',
    document.createElement('br'),
    document.createElement('br'),
    String(err), // text node: never parsed as HTML
  );
  document.body.replaceChildren(box);
});
