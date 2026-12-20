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
  crowd: THREE.MeshStandardMaterial;
  ledRibbon: THREE.MeshBasicMaterial;
  videoboard: THREE.MeshBasicMaterial;
}

const TEX_BASE = './assets/tex/';

function loadSet(
  loader: THREE.TextureLoader, name: string, repeat: [number, number], aniso: number,
): { map: THREE.Texture; nor: THREE.Texture; arm: THREE.Texture } {
  const b = `${TEX_BASE}${name}/${name}`;
  const map = loader.load(`${b}_diff_2k.jpg`);
  map.colorSpace = THREE.SRGBColorSpace;
  const nor = loader.load(`${b}_nor_gl_2k.jpg`);
  const arm = loader.load(`${b}_arm_2k.jpg`);
  for (const t of [map, nor, arm]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeat[0], repeat[1]);
    t.anisotropy = aniso;
  }
  return { map, nor, arm };
}

/** Son-uva Digger flank livery: purple/electric-blue slashes + orange flame licks + white logotype. */
function makeLiveryTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 1024; cv.height = 288;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, cv.width, cv.height);

  // purple -> electric blue slash field sweeping from the front (right) to the rear (left)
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

  // orange/yellow flame licks along the lower front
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

  // white pinstripe along the beltline
  g.strokeStyle = 'rgba(255,255,255,0.85)';
  g.lineWidth = 5;
  g.beginPath();
  g.moveTo(1000, 58);
  g.bezierCurveTo(700, 34, 420, 76, 60, 40);
  g.stroke();

  // logotype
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

/** Stadium crowd: rows of coloured dots (reads as 60k people from any camera in the arena). */
function makeCrowdTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 512;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#14171f';
  g.fillRect(0, 0, 512, 512);
  const palette = ['#d8d8de', '#2b3f6b', '#8a2230', '#c9b178', '#1d6b46', '#5a3c86', '#b25a1c', '#dcdcdc', '#33383f'];
  let seed = 1337;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  // seat rows
  for (let row = 0; row < 26; row++) {
    const y = row * 20 + 8;
    g.fillStyle = 'rgba(24,27,34,0.95)';
    g.fillRect(0, y + 9, 512, 7);
    for (let i = 0; i < 64; i++) {
      const x = i * 8 + 4 + rnd() * 2;
      if (rnd() < 0.12) continue; // empty seats
      g.fillStyle = palette[Math.floor(rnd() * palette.length)];
      g.globalAlpha = 0.65 + rnd() * 0.35;
      g.beginPath();
      g.arc(x, y + rnd() * 3, 2.4 + rnd() * 1.2, 0, Math.PI * 2);
      g.fill();
    }
  }
  g.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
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
  for (let i = 0; i < 4; i++) {
    g.fillText(text, 30 + i * 512, 68);
  }
  g.fillStyle = 'rgba(255,170,60,0.85)';
  g.fillRect(0, 0, 2048, 7);
  g.fillRect(0, 121, 2048, 7);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(6, 1);
  return tex;
}

function makeVideoBoardTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 256;
  const g = cv.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#0b0f1c');
  grad.addColorStop(1, '#1a0a2e');
  g.fillStyle = grad;
  g.fillRect(0, 0, 512, 256);
  g.fillStyle = '#ffd400';
  g.fillRect(0, 0, 512, 10);
  g.fillStyle = '#ffffff';
  g.font = '900 54px Impact, "Arial Black", sans-serif';
  g.textAlign = 'center';
  g.fillText('MONSTER JAM', 256, 88);
  g.font = '700 34px Impact, "Arial Black", sans-serif';
  g.fillStyle = '#b98cff';
  g.fillText('WORLD FINALS · LAS VEGAS', 256, 140);
  g.font = '700 28px Impact, "Arial Black", sans-serif';
  g.fillStyle = '#ffd400';
  g.fillText('FREESTYLE', 256, 196);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export async function loadMaterials(renderer: THREE.WebGLRenderer, scene: THREE.Scene): Promise<Materials> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const aniso = Math.min(8, maxAniso);
  const loader = new THREE.TextureLoader();

  // ---- HDRI: stadium_01 for image-based lighting / reflections ----
  try {
    const hdr = await new HDRLoader().loadAsync('./assets/hdri/stadium_01_1k.hdr');
    hdr.mapping = THREE.EquirectangularReflectionMapping;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const env = pmrem.fromEquirectangular(hdr).texture;
    scene.environment = env;
    scene.environmentIntensity = 0.42;
    hdr.dispose();
    pmrem.dispose();
  } catch (e) {
    console.warn('[assets] HDRI failed, continuing without IBL', e);
  }

  const mud = loadSet(loader, 'brown_mud', [20, 12], aniso);
  const mud2 = loadSet(loader, 'muddy_tracks', [12, 8], aniso);
  const steel = loadSet(loader, 'metal_plate', [3, 3], aniso);
  const rubberTex = loadSet(loader, 'rubber_tiles', [3, 3], aniso);
  const concrete = loadSet(loader, 'concrete_floor_01', [6, 6], aniso);

  const dirt = new THREE.MeshStandardMaterial({
    map: mud.map, normalMap: mud.nor, roughnessMap: mud.arm, metalnessMap: mud.arm, aoMap: mud.arm,
    roughness: 1, metalness: 0, color: 0x8a7c68, normalScale: new THREE.Vector2(1.5, 1.5),
  });

  const dirtRough = new THREE.MeshStandardMaterial({
    map: mud2.map, normalMap: mud2.nor, roughnessMap: mud2.arm, aoMap: mud2.arm,
    roughness: 1, metalness: 0, color: 0x7d705c, normalScale: new THREE.Vector2(1.3, 1.3),
  });
  const rampDirt = dirtRough.clone();

  const steelMat = new THREE.MeshStandardMaterial({
    map: steel.map, normalMap: steel.nor, roughnessMap: steel.arm, metalnessMap: steel.arm, aoMap: steel.arm,
    roughness: 0.72, metalness: 0.9, color: 0x7f868e,
  });

  const chrome = new THREE.MeshStandardMaterial({
    color: 0xf4f6fa, metalness: 1.0, roughness: 0.07, envMapIntensity: 3.4,
    normalMap: steel.nor, normalScale: new THREE.Vector2(0.2, 0.2),
  });

  const rim = new THREE.MeshStandardMaterial({
    color: 0xa8adb6, metalness: 1.0, roughness: 0.30, envMapIntensity: 1.8,
    normalMap: steel.nor, normalScale: new THREE.Vector2(0.5, 0.5),
  });

  const frame = new THREE.MeshStandardMaterial({
    color: 0x1c1f25, metalness: 0.85, roughness: 0.42, envMapIntensity: 1.2,
    normalMap: steel.nor, normalScale: new THREE.Vector2(0.6, 0.6),
  });

  const spring = new THREE.MeshStandardMaterial({
    color: 0xd7dbe2, metalness: 1.0, roughness: 0.18, envMapIntensity: 2.2,
  });

  const concreteMat = new THREE.MeshStandardMaterial({
    map: concrete.map, normalMap: concrete.nor, roughnessMap: concrete.arm, aoMap: concrete.arm,
    roughness: 1, metalness: 0, color: 0x7c828c,
  });

  const rubber = new THREE.MeshStandardMaterial({
    color: 0x0a0b0d, roughness: 0.94, metalness: 0.0,
    normalMap: rubberTex.nor, normalScale: new THREE.Vector2(1.8, 1.8),
    roughnessMap: rubberTex.arm, aoMap: rubberTex.arm,
  });

  const paint = new THREE.MeshPhysicalMaterial({
    color: 0x07090f, metalness: 0.6, roughness: 0.22,
    clearcoat: 1.0, clearcoatRoughness: 0.05, envMapIntensity: 2.8,
  });

  const paintDark = new THREE.MeshPhysicalMaterial({
    color: 0x0a0a0c, metalness: 0.5, roughness: 0.34,
    clearcoat: 0.85, clearcoatRoughness: 0.12, envMapIntensity: 1.2,
  });

  const accent = new THREE.MeshPhysicalMaterial({
    color: 0x8a3cff, metalness: 0.5, roughness: 0.28,
    clearcoat: 1.0, clearcoatRoughness: 0.08, envMapIntensity: 1.6,
  });

  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x0a0f14, metalness: 0.0, roughness: 0.06, transmission: 0.0,
    opacity: 0.80, transparent: true, envMapIntensity: 2.0,
  });

  const livery = new THREE.MeshStandardMaterial({
    map: makeLiveryTexture(), transparent: true, alphaTest: 0.35,
    metalness: 0.35, roughness: 0.32, envMapIntensity: 1.4,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });

  // self-lit so the stands stay readable in the dark bowl like a real lit stadium
  const crowdMat = new THREE.MeshBasicMaterial({ map: makeCrowdTexture(), color: 0x9aa2b4, side: THREE.DoubleSide });
  crowdMat.toneMapped = true;

  const ledRibbon = new THREE.MeshBasicMaterial({ map: makeLedRibbonTexture('MONSTER JAM WORLD FINALS') });
  const videoboard = new THREE.MeshBasicMaterial({ map: makeVideoBoardTexture() });

  const carBody = new THREE.MeshStandardMaterial({
    color: 0x8f9299, metalness: 0.55, roughness: 0.55, envMapIntensity: 0.8,
  });
  const carGlass = new THREE.MeshStandardMaterial({ color: 0x0b1016, metalness: 0.2, roughness: 0.25 });

  return {
    dirt, dirtRough, steel: steelMat, concrete: concreteMat, paint, paintDark, accent,
    chrome, rubber, glass, rampDirt, carBody, carGlass,
    rim, frame, spring, livery, crowd: crowdMat, ledRibbon, videoboard,
  };
}
