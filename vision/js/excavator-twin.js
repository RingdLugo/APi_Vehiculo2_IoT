const THREE_MODULE = "https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.module.js";

/** Modelo proporcional de la excavadora de juguete fotografiada. Sin telemetría ni escala medida. */
export async function createExcavatorTwin(canvas, caption) {
  const THREE = await import(THREE_MODULE);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#f6f2fb");
  scene.fog = new THREE.Fog("#f6f2fb", 11, 23);
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 60);
  camera.position.set(6.5, 5.3, 8.7);
  camera.lookAt(0, 1.45, -0.25);

  scene.add(new THREE.HemisphereLight(0xeaf4ff, 0x574536, 2.15));
  const keyLight = new THREE.DirectionalLight(0xfff4dc, 3.2);
  keyLight.position.set(-4, 8, 5); keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024); scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0xb4cfff, 1.15);
  fillLight.position.set(5, 4, -5); scene.add(fillLight);

  const material = (color, roughness = 0.72, metalness = 0.02) => new THREE.MeshStandardMaterial({ color, roughness, metalness });
  const yellow = material("#eda82e", 0.5);
  const yellowLight = material("#f6c14f", 0.48);
  const cream = material("#e9dfbd", 0.55);
  const glass = new THREE.MeshStandardMaterial({ color: "#263a47", roughness: 0.22, metalness: 0.18, transparent: true, opacity: 0.9 });
  const dark = material("#24272a", 0.78);
  const rubber = material("#202124", 0.92);
  const steel = material("#767c80", 0.42, 0.62);
  const groundMaterial = new THREE.MeshStandardMaterial({ color: "#e9e3ed", roughness: 0.98 });

  const box = (parent, size, position, mat, cast = true) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), mat);
    mesh.position.set(...position); mesh.castShadow = cast; mesh.receiveShadow = true; parent.add(mesh); return mesh;
  };
  const cylinder = (parent, radius, length, position, mat, axis = "x") => {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 20), mat);
    mesh.rotation.z = axis === "x" ? Math.PI / 2 : 0;
    if (axis === "z") mesh.rotation.x = Math.PI / 2;
    mesh.position.set(...position); mesh.castShadow = true; parent.add(mesh); return mesh;
  };
  const beam = (parent, start, end, width, depth, mat) => {
    const a = new THREE.Vector3(...start), b = new THREE.Vector3(...end);
    const delta = b.clone().sub(a);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, delta.length(), depth), mat);
    mesh.position.copy(a.add(b).multiplyScalar(0.5)); mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), delta.normalize());
    mesh.castShadow = true; mesh.receiveShadow = true; parent.add(mesh); return mesh;
  };
  const joint = (parent, radius, position) => cylinder(parent, radius, 0.4, position, steel);

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), groundMaterial);
  floor.rotation.x = -Math.PI / 2; floor.position.y = 0.035; floor.receiveShadow = true; scene.add(floor);
  const grid = new THREE.GridHelper(18, 36, 0xcbb6db, 0xe1d7e9); grid.position.y = 0.04; scene.add(grid);

  const chassis = new THREE.Group(); scene.add(chassis);
  box(chassis, [1.2, 0.42, 2.25], [0, 0.72, 0.05], dark);
  // Bandas negras y rodillos visibles para conservar la silueta de orugas del carrito.
  for (const x of [-0.78, 0.78]) {
    const band = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.72, 2.45), rubber);
    band.position.set(x, 0.43, 0.08); band.castShadow = true; band.receiveShadow = true; chassis.add(band);
    for (const z of [-0.82, -0.36, 0.1, 0.56, 1.02]) {
      cylinder(chassis, 0.22, 0.31, [x, 0.42, z], dark);
      cylinder(chassis, 0.095, 0.325, [x, 0.42, z], steel);
    }
    cylinder(chassis, 0.31, 0.32, [x, 0.42, -1.03], dark);
    cylinder(chassis, 0.31, 0.32, [x, 0.42, 1.18], dark);
    // Bloques de la banda, con relieve discreto.
    for (let i = 0; i < 18; i++) {
      const z = -1.12 + i * 0.14;
      box(chassis, [0.30, 0.075, 0.07], [x, 0.82, z], dark, false);
    }
  }

  const turret = new THREE.Group(); turret.position.set(0, 0.94, -0.02); chassis.add(turret);
  cylinder(turret, 0.68, 0.18, [0, 0.08, 0], steel);
  box(turret, [1.22, 0.54, 1.9], [0, 0.48, 0.19], yellow);
  box(turret, [1.16, 0.13, 0.64], [0, 0.79, 0.68], yellowLight);
  // Motor trasero con rejilla y detalles sobrios; no se simulan letras pequeñas que no se leen en fotos.
  box(turret, [0.08, 0.31, 0.58], [0.62, 0.44, 0.28], dark);
  for (let i = 0; i < 5; i++) box(turret, [0.025, 0.24, 0.045], [0.668, 0.44, 0.08 + i * 0.1], steel, false);
  box(turret, [0.74, 0.12, 0.62], [0.12, 0.83, -0.18], steel);

  const cab = new THREE.Group(); cab.position.set(-0.34, 0.45, -0.58); turret.add(cab);
  box(cab, [0.72, 0.98, 0.92], [0, 0.5, 0], cream);
  box(cab, [0.66, 0.72, 0.035], [0, 0.55, -0.47], glass);
  box(cab, [0.035, 0.68, 0.62], [-0.36, 0.55, -0.1], glass);
  box(cab, [0.035, 0.68, 0.62], [0.36, 0.55, -0.1], glass);
  box(cab, [0.78, 0.09, 1.0], [0, 1.02, 0], dark);
  box(cab, [0.75, 0.1, 0.98], [0, -0.02, 0], yellow);
  box(cab, [0.035, 0.84, 0.035], [0, 0.5, -0.49], dark);

  // Brazo articulado y cucharón como jerarquía independiente.
  const boomPivot = new THREE.Group(); boomPivot.position.set(0, 1.34, -0.55); turret.add(boomPivot);
  joint(boomPivot, 0.22, [0, 0, 0]);
  beam(boomPivot, [0, 0.02, 0], [0, 0.08, -1.48], 0.34, 0.42, yellow);
  beam(boomPivot, [0.18, 0.03, -0.08], [0.18, 0.09, -1.39], 0.08, 0.12, yellowLight);
  const boomEnd = new THREE.Vector3(0, 0.08, -1.48);
  const stickPivot = new THREE.Group(); stickPivot.position.copy(boomEnd); boomPivot.add(stickPivot);
  joint(stickPivot, 0.16, [0, 0, 0]);
  beam(stickPivot, [0, 0, 0], [0, -0.02, -1.08], 0.24, 0.31, yellow);
  beam(stickPivot, [0.14, 0.02, -0.06], [0.14, -0.02, -0.98], 0.055, 0.09, yellowLight);
  const bucketPivot = new THREE.Group(); bucketPivot.position.set(0, -0.02, -1.08); stickPivot.add(bucketPivot);
  joint(bucketPivot, 0.13, [0, 0, 0]);
  // Cucharón de juguete: carcasa, laterales y dientes.
  box(bucketPivot, [0.62, 0.34, 0.35], [0, -0.08, -0.16], steel);
  box(bucketPivot, [0.67, 0.08, 0.18], [0, -0.22, -0.3], dark);
  for (const x of [-0.26, 0.26]) {
    const side = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.27, 0.32, 5, 1, false, 0, Math.PI), steel);
    side.rotation.x = Math.PI / 2; side.position.set(x, -0.04, -0.15); side.castShadow = true; bucketPivot.add(side);
    box(bucketPivot, [0.07, 0.05, 0.2], [x, -0.27, -0.37], steel);
  }

  const target = { chassis: 0, travel: 0, turret: 0, boom: -0.16, boomYaw: 0, stick: 0.26, bucket: -0.12 };
  const smooth = { ...target };
  function resize() {
    const width = Math.max(1, canvas.clientWidth), height = Math.max(1, canvas.clientHeight);
    renderer.setSize(width, height, false); camera.aspect = width / height; camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize); observer.observe(canvas.parentElement); resize();
  function render() {
    requestAnimationFrame(render);
    for (const key of Object.keys(target)) smooth[key] += (target[key] - smooth[key]) * 0.09;
    chassis.rotation.y = smooth.chassis;
    chassis.position.z = smooth.travel;
    turret.rotation.y = smooth.turret;
    boomPivot.rotation.x = smooth.boom;
    boomPivot.rotation.y = smooth.boomYaw;
    stickPivot.rotation.x = smooth.stick;
    bucketPivot.rotation.x = smooth.bucket;
    renderer.render(scene, camera);
  }
  render();

  function command(name) {
    const key = String(name ?? "").trim().toUpperCase();
    if (!key) return;
    const changes = {
      AVANZAR: {}, RETROCEDER: {},
      GIRAR_IZQUIERDA: { chassis: -0.2 }, GIRAR_DERECHA: { chassis: 0.2 },
      PALA_IZQUIERDA: { boomYaw: -0.42 }, PALA_DERECHA: { boomYaw: 0.48 },
      SUBIR_PALA: { boom: -0.55 }, BAJAR_PALA: { boom: 0.13 },
      DETENER: {},
    };
    if (changes[key]) Object.assign(target, changes[key]);
    if (key === "AVANZAR") target.travel = Math.max(-0.55, target.travel - 0.14);
    if (key === "RETROCEDER") target.travel = Math.min(0.55, target.travel + 0.14);
    if (caption) caption.textContent = key === "DETENER" ? "DETENER · último comando recibido" : `${key} · comando animado; sin telemetría física`;
  }
  function mode(text) { if (caption) caption.textContent = text; }
  function destroy() { observer.disconnect(); renderer.dispose(); }
  return Object.freeze({ command, mode, destroy });
}
