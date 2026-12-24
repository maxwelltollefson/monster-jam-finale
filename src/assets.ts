import * as THREE from 'three';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';

export interface Materials {
  dirt: THREE.MeshStandardMaterial;
  dirtRough: THREE.MeshStandardMaterial;
  steel: THREE.MeshStandardMaterial;
  concrete: THREE.MeshStandardMaterial;
  paint: THREE.MeshPhysicalMaterial;
  paintDark: THREE.MeshPhysicalMaterial;
  accent: THREE.MeshPhysicalMaterial;
  chrome: THREE.MeshStandardMaterial;
  rubber: THREE.MeshStandardMaterial;
  glass: THREE.MeshPhysicalMaterial;
  rampDirt: THREE.MeshStandardMaterial;
  carBody: THREE.MeshStandardMaterial;
  carGlass: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  frame: THREE.MeshStandardMaterial;
  spring: THREE.MeshStandardMaterial;
  livery: THREE.MeshStandardMaterial;
  mudDecal: THREE.MeshStandardMaterial;
  crowd: THREE.MeshBasicMaterial;
  crowd3d: THREE.MeshStandardMaterial;
  seatDeck: THREE.MeshStandardMaterial;
  riserConcrete: THREE.MeshStandardMaterial;
  aisleMat: THREE.MeshStandardMaterial;
  suiteGlow: THREE.MeshBasicMaterial;
  roofMat: THREE.MeshStandardMaterial;
  trussMat: THREE.MeshStandardMaterial;
  lampFace: THREE.MeshBasicMaterial;
  haze: THREE.MeshBasicMaterial;
  wallConcrete: THREE.MeshStandardMaterial;
  canopyLed: THREE.MeshBasicMaterial;
  canopyGlow: THREE.MeshBasicMaterial;
  ledRibbon: THREE.MeshBasicMaterial;
  videoboard: THREE.MeshBasicMaterial;
  dustSprite: THREE.Texture;
  contactShadow: THREE.MeshBasicMaterial;
}

const TEX_BASE = './assets/tex/';

/**
 * The arena's shared PBR texture sets (dirt, concrete, steel, rubber) are the SURFACES of the
 * stadium and the dirt the player is standing on, so they are part of the boot and not a
 * fire-and-forget decoration.
 *
 * They are still STARTED here, before the arena exists (the downloads overlap the whole boot),
 * but each one is tracked so the boot can AWAIT them before it declares itself ready:
 * `awaitMaterialTextures()` below. The two reasons are the same reason:
 *   - before, the first render drew the stadium / dirt with whatever had not landed yet, so the
 *     surfaces swapped texture a second or two into play (and on a cold phone link, later);
 *   - a texture that is `needsUpdate = true` while its image is still null makes three warn
 *     `Texture marked for update but no image data found` on EVERY render, which is what the
 *     eight-per-load console warnings were (src/trackTerrain.ts `ownTexture` clones these before
 *     they are in).
 */
interface TrackedSet { map: THREE.Texture; nor: THREE.Texture; arm: THREE.Texture }
const materialJobs: Promise<unknown>[] = [];
const materialTextures: THREE.Texture[] = [];
let materialJobsPending = 0;

/**
 * One texture plus the promise that settles when its image is in. `loader.load` hands the
 * texture back synchronously (the materials below are built in the same tick), and its onLoad
 * fires AFTER three has set `image` and `needsUpdate` — so resolving there is exactly "this
 * texture is ready to upload". A 404 resolves too: a missing map is a rougher stadium, not a
 * dead boot.
 */
function loadTrackedTexture(
  loader: THREE.TextureLoader, url: string, label: string,
): THREE.Texture {
  let tex: THREE.Texture | null = null;
  materialJobsPending++;
  materialJobs.push(new Promise<void>((resolve) => {
    const done = (): void => { materialJobsPending = Math.max(0, materialJobsPending - 1); resolve(); };
    tex = loader.load(url, done, undefined, () => {
      console.warn('[assets] texture failed, keeping the fallback', { url, label });
      done();
    });
  }));
  if (tex) materialTextures.push(tex);
  return tex as unknown as THREE.Texture;
}

function loadSet(
  loader: THREE.TextureLoader, name: string, repeat: [number, number], aniso: number,
): TrackedSet {
  const b = `${TEX_BASE}${name}/${name}`;
  const map = loadTrackedTexture(loader, `${b}_diff_2k.jpg`, name);
  map.colorSpace = THREE.SRGBColorSpace;
  const nor = loadTrackedTexture(loader, `${b}_nor_gl_2k.jpg`, name);
  const arm = loadTrackedTexture(loader, `${b}_arm_2k.jpg`, name);
  for (const t of [map, nor, arm]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeat[0], repeat[1]);
    t.anisotropy = aniso;
  }
  return { map, nor, arm };
}

/** How many of the arena's shared texture sets are still on the wire (for the boot label). */
export function materialTextureProgress(): { pending: number; total: number } {
  return { pending: materialJobsPending, total: materialTextures.length };
}

/**
 * Await every shared arena texture set. Never rejects: a texture that 404s leaves its material on
 * the fallback colour, which is a rougher stadium, not a dead boot.
 */
export async function awaitMaterialTextures(): Promise<void> {
  if (!materialJobs.length) return;
  await Promise.allSettled(materialJobs.slice());
}

/** Every shared texture the arena's materials sample — main.ts pushes these to the GPU. */
export function materialTextureList(): THREE.Texture[] {
  return materialTextures.slice();
}

/** Son-uva Digger flank livery: purple/electric-blue slashes + orange flame licks + white logotype. */
function makeLiveryTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 1024; cv.height = 288;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, cv.width, cv.height);

  const field = g.createLinearGradient(1024, 0, 0, 288);
  field.addColorStop(0.0, 'rgba(96,32,190,0.95)');
  field.addColorStop(0.45, 'rgba(40,72,220,0.95)');
  field.addColorStop(1.0, 'rgba(12,14,28,0.0)');
  g.fillStyle = field;
  g.beginPath();
  g.moveTo(1024, 96);
  g.bezierCurveTo(760, 60, 620, 210, 300, 250);
  g.bezierCurveTo(180, 265, 90, 250, 0, 232);
  g.lineTo(0, 288);
  g.lineTo(1024, 288);
  g.closePath();
  g.fill();

  const flame = (x0: number, len: number, h: number, hue: number) => {
    g.beginPath();
    g.moveTo(x0, 288);
    g.bezierCurveTo(x0 - len * 0.25, 288 - h * 0.4, x0 - len * 0.5, 288 - h * 0.55, x0 - len, 288 - h);
    g.bezierCurveTo(x0 - len * 0.62, 288 - h * 0.35, x0 - len * 0.42, 288 - h * 0.2, x0 - len * 0.5, 288);
    g.closePath();
    g.fillStyle = `hsl(${hue}, 100%, 58%)`;
    g.fill();
  };
  flame(360, 320, 132, 22);
  flame(250, 250, 104, 34);
  flame(170, 190, 82, 46);
  flame(100, 130, 58, 16);

  g.strokeStyle = 'rgba(255,255,255,0.85)';
  g.lineWidth = 5;
  g.beginPath();
  g.moveTo(1000, 58);
  g.bezierCurveTo(700, 34, 420, 76, 60, 40);
  g.stroke();

  g.font = 'italic 900 96px Impact, "Arial Black", sans-serif';
  g.textBaseline = 'middle';
  g.lineWidth = 10;
  g.strokeStyle = 'rgba(6,6,10,0.95)';
  g.fillStyle = '#ffffff';
  g.strokeText('SON-UVA DIGGER', 300, 128);
  g.fillText('SON-UVA DIGGER', 300, 128);
  g.font = 'italic 700 34px Impact, "Arial Black", sans-serif';
  g.fillStyle = 'rgba(170,110,255,0.95)';
  g.fillText('MONSTER JAM', 760, 210);

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** Mud splatter for the lower body panels (alpha texture used as a decal). */
function makeMudTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 256;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, 512, 256);
  let seed = 4242;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  // heavy band along the bottom edge, thinning upward
  for (let i = 0; i < 1400; i++) {
    const y = 256 - Math.pow(rnd(), 1.7) * 190;
    const x = rnd() * 512;
    const r = 1 + rnd() * 7;
    const a = 0.12 + rnd() * 0.5 * (1 - (256 - y) / 200);
    g.fillStyle = `rgba(${72 + rnd() * 30 | 0}, ${54 + rnd() * 24 | 0}, ${36 + rnd() * 18 | 0}, ${a.toFixed(2)})`;
    g.beginPath();
    g.ellipse(x, y, r * 1.6, r, rnd() * 3, 0, Math.PI * 2);
    g.fill();
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Stadium crowd (upper deck only): rows of blobs, reads as a packed stand from distance. */
function makeCrowdTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 512;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#0a0c11';
  g.fillRect(0, 0, 512, 512);
  const palette = ['#d8d8de', '#2b3f6b', '#8a2230', '#c9b178', '#1d6b46', '#5a3c86', '#b25a1c', '#dcdcdc', '#33383f'];
  let seed = 1337;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let row = 0; row < 26; row++) {
    const y = row * 20 + 8;
    g.fillStyle = 'rgba(20,23,30,0.95)';
    g.fillRect(0, y + 9, 512, 7);
    for (let i = 0; i < 64; i++) {
      const x = i * 8 + 4 + rnd() * 2;
      if (rnd() < 0.14) continue;
      g.fillStyle = palette[Math.floor(rnd() * palette.length)];
      g.globalAlpha = 0.55 + rnd() * 0.45;
      g.beginPath();
      g.arc(x, y + rnd() * 3, 2.4 + rnd() * 1.2, 0, Math.PI * 2);
      g.fill();
    }
  }
  g.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(10, 1.4);
  tex.anisotropy = 4;
  return tex;
}

function makeLedRibbonTexture(text: string): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 2048; cv.height = 128;
  const g = cv.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 2048, 0);
  grad.addColorStop(0, '#12031f');
  grad.addColorStop(0.5, '#2a0b4d');
  grad.addColorStop(1, '#12031f');
  g.fillStyle = grad;
  g.fillRect(0, 0, 2048, 128);
  g.font = '900 78px Impact, "Arial Black", sans-serif';
  g.textBaseline = 'middle';
  g.fillStyle = '#e8ddff';
  for (let i = 0; i < 4; i++) g.fillText(text, 30 + i * 512, 68);
  g.fillStyle = 'rgba(255,170,60,0.85)';
  g.fillRect(0, 0, 2048, 7);
  g.fillRect(0, 121, 2048, 7);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(1, 1);
  return tex;
}

function makeVideoBoardTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 712; cv.height = 320;
  const g = cv.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 0, 320);
  grad.addColorStop(0, '#0b0f1c');
  grad.addColorStop(1, '#1a0a2e');
  g.fillStyle = grad;
  g.fillRect(0, 0, 712, 320);
  g.fillStyle = '#ffd400';
  g.fillRect(0, 0, 712, 12);
  g.fillStyle = '#ffffff';
  g.font = '900 68px Impact, "Arial Black", sans-serif';
  g.textAlign = 'center';
  g.fillText('MONSTER JAM', 356, 110);
  g.font = '700 40px Impact, "Arial Black", sans-serif';
  g.fillStyle = '#b98cff';
  g.fillText('WORLD FINALS · LAS VEGAS', 356, 176);
  g.font = '700 34px Impact, "Arial Black", sans-serif';
  g.fillStyle = '#ffd400';
  g.fillText('FREESTYLE', 356, 246);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Soft elliptical contact shadow blob. */
function makeContactShadowTexture(): THREE.Texture {
  const cv = document.createElement('canvas');
  cv.width = 128; cv.height = 128;
  const g = cv.getContext('2d')!;
  const gr = g.createRadialGradient(64, 64, 4, 64, 64, 62);
  gr.addColorStop(0, 'rgba(0,0,0,0.85)');
  gr.addColorStop(0.55, 'rgba(0,0,0,0.45)');
  gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Radial gradient used for dust puffs. */
function makeDustTexture(): THREE.Texture {
  const cv = document.createElement('canvas');
  cv.width = 64; cv.height = 64;
  const g = cv.getContext('2d')!;
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(198,170,132,0.85)');
  gr.addColorStop(0.45, 'rgba(170,142,106,0.42)');
  gr.addColorStop(1, 'rgba(150,124,92,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Equirect backdrop: dark arena roof fading into warm haze at the horizon. */
function makeBackdropTexture(): THREE.Texture {
  const cv = document.createElement('canvas');
  cv.width = 1024; cv.height = 512;
  const g = cv.getContext('2d')!;
  const gr = g.createLinearGradient(0, 0, 0, 512);
  gr.addColorStop(0.0, '#05060a');
  gr.addColorStop(0.42, '#0a0d16');
  gr.addColorStop(0.62, '#191622');
  gr.addColorStop(0.78, '#2a2030');
  gr.addColorStop(1.0, '#0b0a0e');
  g.fillStyle = gr;
  g.fillRect(0, 0, 1024, 512);
  // faint glow band from the stands
  const gl = g.createRadialGradient(512, 330, 10, 512, 330, 420);
  gl.addColorStop(0, 'rgba(96,70,120,0.35)');
  gl.addColorStop(1, 'rgba(20,16,30,0)');
  g.fillStyle = gl;
  g.fillRect(0, 0, 1024, 512);
  const tex = new THREE.CanvasTexture(cv);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export async function loadMaterials(renderer: THREE.WebGLRenderer, scene: THREE.Scene): Promise<Materials> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const aniso = Math.min(16, maxAniso);
  const loader = new THREE.TextureLoader();

  // ---- HDRI: image-based lighting / reflections ----
  try {
    const hdr = await new HDRLoader().loadAsync('./assets/hdri/stadium_01_1k.hdr');
    hdr.mapping = THREE.EquirectangularReflectionMapping;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const env = pmrem.fromEquirectangular(hdr).texture;
    scene.environment = env;
    scene.environmentIntensity = 0.55;
    hdr.dispose();
    pmrem.dispose();
  } catch (e) {
    console.warn('[assets] HDRI failed, continuing without IBL', e);
  }
  scene.background = makeBackdropTexture();
  scene.backgroundIntensity = 0.9;

  const mud = loadSet(loader, 'brown_mud', [9, 6], aniso);
  const mud2 = loadSet(loader, 'muddy_tracks', [7, 5], aniso);
  const steel = loadSet(loader, 'metal_plate', [3, 3], aniso);
  const rubberTex = loadSet(loader, 'rubber_tiles', [3, 3], aniso);
  const concrete = loadSet(loader, 'concrete_floor_01', [6, 6], aniso);

  const dirt = new THREE.MeshStandardMaterial({
    map: mud.map, normalMap: mud.nor, roughnessMap: mud.arm, metalnessMap: mud.arm, aoMap: mud.arm,
    roughness: 1, metalness: 0, color: 0x8e7c64, normalScale: new THREE.Vector2(2.3, 2.3),
    vertexColors: true,
  });

  const dirtRough = new THREE.MeshStandardMaterial({
    map: mud2.map, normalMap: mud2.nor, roughnessMap: mud2.arm, aoMap: mud2.arm,
    roughness: 1, metalness: 0, color: 0x9c8a74, normalScale: new THREE.Vector2(1.6, 1.6),
    vertexColors: true,
  });
  const rampDirt = dirtRough.clone();

  const steelMat = new THREE.MeshStandardMaterial({
    map: steel.map, normalMap: steel.nor, roughnessMap: steel.arm, metalnessMap: steel.arm, aoMap: steel.arm,
    roughness: 0.72, metalness: 0.9, color: 0x7f868e,
  });

  const chrome = new THREE.MeshStandardMaterial({
    color: 0xf4f6fa, metalness: 1.0, roughness: 0.07, envMapIntensity: 3.0,
    normalMap: steel.nor, normalScale: new THREE.Vector2(0.2, 0.2),
  });

  const rim = new THREE.MeshStandardMaterial({
    color: 0xa8adb6, metalness: 1.0, roughness: 0.30, envMapIntensity: 2.0,
    normalMap: steel.nor, normalScale: new THREE.Vector2(0.5, 0.5),
  });

  const frame = new THREE.MeshStandardMaterial({
    color: 0x1c1f25, metalness: 0.85, roughness: 0.42, envMapIntensity: 1.3,
    normalMap: steel.nor, normalScale: new THREE.Vector2(0.6, 0.6),
  });

  const spring = new THREE.MeshStandardMaterial({
    color: 0xd7dbe2, metalness: 1.0, roughness: 0.18, envMapIntensity: 2.4,
  });

  const concreteMat = new THREE.MeshStandardMaterial({
    map: concrete.map, normalMap: concrete.nor, roughnessMap: concrete.arm, aoMap: concrete.arm,
    roughness: 1, metalness: 0, color: 0x4e535b,
  });

  const rubber = new THREE.MeshStandardMaterial({
    color: 0x0a0b0d, roughness: 0.94, metalness: 0.0,
    normalMap: rubberTex.nor, normalScale: new THREE.Vector2(1.8, 1.8),
    roughnessMap: rubberTex.arm, aoMap: rubberTex.arm,
  });

  const paint = new THREE.MeshPhysicalMaterial({
    color: 0x07090f, metalness: 0.6, roughness: 0.22,
    clearcoat: 1.0, clearcoatRoughness: 0.05, envMapIntensity: 3.0,
  });

  const paintDark = new THREE.MeshPhysicalMaterial({
    color: 0x0a0a0c, metalness: 0.5, roughness: 0.34,
    clearcoat: 0.85, clearcoatRoughness: 0.12, envMapIntensity: 1.2,
  });

  const accent = new THREE.MeshPhysicalMaterial({
    color: 0x8a3cff, metalness: 0.5, roughness: 0.28,
    clearcoat: 1.0, clearcoatRoughness: 0.08, envMapIntensity: 1.8,
  });

  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x0a0f14, metalness: 0.0, roughness: 0.06, transmission: 0.0,
    opacity: 0.82, transparent: true, envMapIntensity: 2.2,
  });

  const livery = new THREE.MeshStandardMaterial({
    map: makeLiveryTexture(), transparent: true, alphaTest: 0.35,
    metalness: 0.35, roughness: 0.32, envMapIntensity: 1.6,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });

  const mudDecal = new THREE.MeshStandardMaterial({
    map: makeMudTexture(), transparent: true, alphaTest: 0.08, roughness: 0.95, metalness: 0.0,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3, depthWrite: false,
  });

  // ---- stadium ----
  const crowdMat = new THREE.MeshBasicMaterial({ map: makeCrowdTexture(), color: 0x6e7688, side: THREE.DoubleSide });
  const crowd3d = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.94, metalness: 0.0, vertexColors: true });

  const seatDeck = new THREE.MeshStandardMaterial({
    color: 0x1b2330, roughness: 0.95, metalness: 0.05, map: concrete.map, roughnessMap: concrete.arm,
    side: THREE.DoubleSide,
  });
  const riserConcrete = new THREE.MeshStandardMaterial({
    map: concrete.map, normalMap: concrete.nor, roughnessMap: concrete.arm, roughness: 1, metalness: 0,
    color: 0x3d424b, side: THREE.DoubleSide,
  });
  const aisleMat = new THREE.MeshStandardMaterial({ color: 0x2b3038, roughness: 0.9, metalness: 0.08, side: THREE.DoubleSide });
  const suiteGlow = new THREE.MeshBasicMaterial({ color: 0xd8a869, side: THREE.DoubleSide });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x232b36, roughness: 0.78, metalness: 0.45, emissive: 0x121822, emissiveIntensity: 0.9, side: THREE.DoubleSide });
  const trussMat = new THREE.MeshStandardMaterial({ color: 0x2a3038, roughness: 0.55, metalness: 0.7, side: THREE.DoubleSide });
  const lampFace = new THREE.MeshBasicMaterial({ color: 0xffd9a6, side: THREE.DoubleSide });
  const haze = new THREE.MeshBasicMaterial({
    color: 0xffe6c0, transparent: true, opacity: 0.035, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const wallConcrete = new THREE.MeshStandardMaterial({
    color: 0x2a2f37, roughness: 0.92, metalness: 0.05, map: concrete.map, roughnessMap: concrete.arm,
    side: THREE.DoubleSide,
  });

  const ledRibbon = new THREE.MeshBasicMaterial({ map: makeLedRibbonTexture('MONSTER JAM WORLD FINALS'), color: 0xcfd0ff, side: THREE.DoubleSide });
  const canopyLed = new THREE.MeshBasicMaterial({ color: 0xffcf8a, side: THREE.DoubleSide });
  const canopyGlow = new THREE.MeshBasicMaterial({ color: 0x5b6a82, side: THREE.DoubleSide });
  const videoboard = new THREE.MeshBasicMaterial({ map: makeVideoBoardTexture() });

  const carBody = new THREE.MeshStandardMaterial({
    color: 0x8f9299, metalness: 0.55, roughness: 0.55, envMapIntensity: 0.9,
  });
  const carGlass = new THREE.MeshStandardMaterial({ color: 0x0b1016, metalness: 0.2, roughness: 0.25 });

  return {
    dirt, dirtRough, steel: steelMat, concrete: concreteMat, paint, paintDark, accent,
    chrome, rubber, glass, rampDirt, carBody, carGlass,
    rim, frame, spring, livery, mudDecal, crowd: crowdMat, crowd3d,
    seatDeck, riserConcrete, aisleMat, suiteGlow, roofMat, trussMat, lampFace, haze, wallConcrete,
    ledRibbon, videoboard, canopyLed, canopyGlow, dustSprite: makeDustTexture(),
    contactShadow: new THREE.MeshBasicMaterial({
      map: makeContactShadowTexture(), transparent: true, opacity: 0.34, depthWrite: false,
      color: 0x000000, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    }),
  };
}
