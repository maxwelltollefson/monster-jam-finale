import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { TRUCK } from './truck';

/**
 * Optional hero-body override: if ./assets/models/hero/body.glb exists it replaces the
 * procedural shell (Beam-Monsters body meshes converted to GLB land here).
 */
export interface HeroOpts {
  targetLength?: number;   // metres, bumper to tailgate (17 ft on a Monster Jam truck)
  rockerHeight?: number;   // ground height the bottom of the body should sit at
  yaw?: number;            // extra yaw (radians) if the source model faces the wrong way
  yOffset?: number;        // manual nudge after normalisation
}

export async function tryHeroBody(
  root: THREE.Group, shellGroup: THREE.Group, opts: HeroOpts = {},
): Promise<boolean> {
  const url = './assets/models/hero/body.glb';
  try {
    const head = await fetch(url, { method: 'HEAD' });
    if (!head.ok) return false;                       // no override installed — keep the procedural body
  } catch { return false; }

  const targetLength = opts.targetLength ?? 5.18;
  const rocker = opts.rockerHeight ?? TRUCK.bodyBottom;
  const loader = new GLTFLoader();
  return await new Promise<boolean>((resolve) => {
    loader.load(url, (gltf) => {
      const model = gltf.scene;
      model.updateMatrixWorld(true);

      // measure the pristine model once
      let box = new THREE.Box3().setFromObject(model);
      let size = box.getSize(new THREE.Vector3());

      // stand it up if the export arrived on its nose, then put the long axis on +Z
      if (size.y > size.x * 1.35 && size.y > size.z * 1.35) {
        model.rotation.x -= Math.PI / 2;
        model.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(model);
        size = box.getSize(new THREE.Vector3());
      }
      if (size.x > size.z) {
        model.rotation.y += Math.PI / 2;
        if (opts.yaw) model.rotation.y += opts.yaw;
        model.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(model);
        size = box.getSize(new THREE.Vector3());
      } else if (opts.yaw) {
        model.rotation.y += opts.yaw;
        model.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(model);
        size = box.getSize(new THREE.Vector3());
      }

      const scale = targetLength / Math.max(size.z, 1e-3);
      const holder = new THREE.Group();
      holder.name = 'heroBody';
      const centre = box.getCenter(new THREE.Vector3());
      // centre on x/z, drop the rocker onto the frame height (body space: y = rocker - originHeight)
      const bodyTop = rocker - TRUCK.originHeight + (opts.yOffset ?? 0);
      model.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
      model.scale.setScalar(scale);
      model.position.multiplyScalar(scale);
      model.position.y = bodyTop;
      holder.add(model);

      model.traverse((o: any) => {
        if (o.isMesh) {
          o.castShadow = true; o.receiveShadow = true;
          const m = o.material as THREE.MeshStandardMaterial;
          if (m) {
            if (m.map) m.map.anisotropy = 8;
            m.side = THREE.DoubleSide;
          }
        }
      });

      shellGroup.visible = false;                     // procedural body out, converted body in
      root.add(holder);
      console.info('[hero] using converted body model:', url, 'len', size.z.toFixed(2), '→', targetLength);
      resolve(true);
    }, undefined, (e) => { console.warn('[hero] body failed to load', e); resolve(false); });
  });
}
