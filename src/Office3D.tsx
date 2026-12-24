import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { Department, Employee, OfficeState } from '../shared/types';

interface Props {
  state: OfficeState;
  floor: number | 'all';
  selectedId: string | null;
  onSelect: (employeeId: string) => void;
}

const STATUS_COLOR: Record<Employee['status'], string> = {
  idle: '#a8b5a0',
  working: '#4f772d',
  waiting: '#e0a526',
  error: '#c0392b',
};

function labelSprite(text: string, scale = 1, bg = 'rgba(255,255,255,0.92)', fg = '#2f3a2e'): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 384;
  canvas.height = 72;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(22, 10, 340, 52, 14);
  ctx.fill();
  ctx.fillStyle = fg;
  let fontSize = 30;
  ctx.font = `700 ${fontSize}px "Noto Sans TC", sans-serif`;
  while (ctx.measureText(text).width > 316 && fontSize > 15) {
    fontSize -= 2;
    ctx.font = `700 ${fontSize}px "Noto Sans TC", sans-serif`;
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 192, 37);
  const texture = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true }));
  sprite.scale.set(2.9 * scale, 0.545 * scale, 1);
  return sprite;
}

function box(w: number, h: number, d: number, color: string, x = 0, y = 0, z = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshStandardMaterial({ color, roughness: 0.85 }),
  );
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function buildEmployee(employee: Employee, selected: boolean): THREE.Group {
  const group = new THREE.Group();
  // Desk + dual monitors
  group.add(box(1.5, 0.08, 0.7, '#c8a87e', 0, 0.55, 0));
  group.add(box(0.06, 0.55, 0.06, '#8a8f8a', -0.65, 0.27, 0.25));
  group.add(box(0.06, 0.55, 0.06, '#8a8f8a', 0.65, 0.27, 0.25));
  const screen = box(0.62, 0.4, 0.04, '#22303c', -0.3, 0.85, -0.18);
  screen.rotation.y = 0.25;
  group.add(screen);
  const screen2 = box(0.62, 0.4, 0.04, '#2c4256', 0.32, 0.85, -0.18);
  screen2.rotation.y = -0.25;
  group.add(screen2);
  // Keyboard, mug, desk lamp, monitor glow
  group.add(box(0.62, 0.03, 0.22, '#e8e4da', 0, 0.61, 0.12));
  const mug = new THREE.Mesh(
    new THREE.CylinderGeometry(0.055, 0.05, 0.11, 12),
    new THREE.MeshStandardMaterial({ color: '#c0392b', roughness: 0.5 }),
  );
  mug.position.set(0.52, 0.65, 0.08);
  group.add(mug);
  group.add(box(0.04, 0.42, 0.04, '#3c4650', -0.62, 0.8, -0.1));
  const lampShade = new THREE.Mesh(
    new THREE.ConeGeometry(0.13, 0.16, 16),
    new THREE.MeshStandardMaterial({ color: '#e0a526', roughness: 0.5, emissive: '#7a5510' }),
  );
  lampShade.position.set(-0.62, 1.04, -0.1);
  group.add(lampShade);
  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(0.54, 0.33),
    new THREE.MeshBasicMaterial({ color: employee.status === 'working' ? '#9fd8a8' : '#7fa8c9' }),
  );
  glow.position.set(-0.3, 0.85, -0.155);
  glow.rotation.y = 0.25;
  group.add(glow);
  // Chair
  group.add(box(0.45, 0.06, 0.45, '#5b6b5a', 0, 0.38, 0.55));
  group.add(box(0.45, 0.55, 0.06, '#5b6b5a', 0, 0.68, 0.78));
  // Person: small proportioned figure, no cartoon face
  const person = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.17, 0.34, 4, 12),
    new THREE.MeshStandardMaterial({ color: employee.color, roughness: 0.8 }),
  );
  body.position.y = 0.72;
  body.castShadow = true;
  person.add(body);
  const head = new THREE.Mesh(
    new THREE.SphereGeometry(0.16, 20, 16),
    new THREE.MeshStandardMaterial({ color: '#e8c39e', roughness: 0.7 }),
  );
  head.position.y = 1.12;
  head.castShadow = true;
  person.add(head);
  const hair = new THREE.Mesh(
    new THREE.SphereGeometry(0.165, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.55),
    new THREE.MeshStandardMaterial({ color: '#3a2e28', roughness: 0.9 }),
  );
  hair.position.y = 1.14;
  person.add(hair);
  person.position.set(0, 0, 0.5);
  person.name = 'person';
  group.add(person);
  // Status dot + name
  const dot = new THREE.Mesh(
    new THREE.SphereGeometry(0.07, 12, 10),
    new THREE.MeshBasicMaterial({ color: STATUS_COLOR[employee.status] }),
  );
  dot.position.set(0, 1.55, 0.5);
  group.add(dot);
  const label = labelSprite(employee.name, 0.62);
  label.position.set(0, 1.85, 0.5);
  group.add(label);
  if (selected || employee.isLead) {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.55, 0.68, 40),
      new THREE.MeshBasicMaterial({
        color: selected ? '#e0a526' : '#c9a86a',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: selected ? 0.95 : 0.55,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, 0.03, 0.45);
    group.add(ring);
    if (selected) group.userData.selectedRing = ring;
  }
  group.userData.employeeId = employee.id;
  group.userData.person = person;
  group.userData.working = employee.status === 'working';
  return group;
}

function buildPod(
  department: Department,
  employees: Employee[],
  selectedId: string | null,
  detailed: boolean,
): THREE.Group {
  const pod = new THREE.Group();
  const cols = Math.max(1, Math.ceil(Math.sqrt(employees.length)));
  const rows = Math.max(1, Math.ceil(employees.length / cols));
  const w = cols * 2.1 + 0.8;
  const d = rows * 2.0 + 1.2;
  // Carpet + glass partitions
  const carpet = box(w, 0.06, d, department.color, 0, 0.03, 0);
  (carpet.material as THREE.MeshStandardMaterial).roughness = 1;
  pod.add(carpet);
  // Glass partitions, shelf, whiteboard, pendant lamps, plant — in both
  // whole-building and single-floor views (prototype parity).
  void detailed;
  const glass = new THREE.MeshStandardMaterial({
    color: '#bcd4e6',
    transparent: true,
    opacity: 0.26,
    roughness: 0.15,
  });
  const back = new THREE.Mesh(new THREE.BoxGeometry(w, 1.55, 0.05), glass);
  back.position.set(0, 0.78, -d / 2);
  pod.add(back);
  const side = new THREE.Mesh(new THREE.BoxGeometry(0.05, 1.55, d), glass);
  side.position.set(-w / 2, 0.78, 0);
  pod.add(side);
  const side2 = new THREE.Mesh(new THREE.BoxGeometry(0.05, 1.1, d), glass);
  side2.position.set(w / 2, 0.55, 0);
  pod.add(side2);
  // Partition top rails in department color
  pod.add(box(w, 0.07, 0.09, department.color, 0, 1.58, -d / 2));
  pod.add(box(0.09, 0.07, d, department.color, -w / 2, 1.58, 0));
  // Bookshelf with colorful books (back-right corner)
  const shelfX = w / 2 - 0.55;
  pod.add(box(0.9, 1.25, 0.28, '#8a6f4d', shelfX, 0.63, -d / 2 + 0.32));
  const bookColors = ['#c0392b', '#2e6f8e', '#4f772d', '#e0a526', '#7d5ba6', '#d08c9e'];
  for (let shelf = 0; shelf < 3; shelf++) {
    for (let b = 0; b < 5; b++) {
      pod.add(
        box(
          0.11,
          0.3,
          0.2,
          bookColors[(shelf * 5 + b) % bookColors.length],
          shelfX - 0.32 + b * 0.16,
          0.32 + shelf * 0.4,
          -d / 2 + 0.34,
        ),
      );
    }
  }
  // Whiteboard (back-left)
  pod.add(box(1.15, 0.8, 0.05, '#f4f6f4', -w / 2 + 0.85, 0.95, -d / 2 + 0.12));
  pod.add(box(0.7, 0.05, 0.02, department.color, -w / 2 + 0.8, 1.12, -d / 2 + 0.16));
  pod.add(box(0.5, 0.05, 0.02, '#9db2c8', -w / 2 + 0.7, 0.92, -d / 2 + 0.16));
  // Pendant lamps
  for (const lx of [-w / 4, w / 4]) {
    pod.add(box(0.03, 0.7, 0.03, '#3c4650', lx, 2.45, 0));
    const shade = new THREE.Mesh(
      new THREE.ConeGeometry(0.24, 0.26, 18),
      new THREE.MeshStandardMaterial({ color: '#31572c', roughness: 0.45, emissive: '#1d3319' }),
    );
    shade.position.set(lx, 2.05, 0);
    pod.add(shade);
    const bulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.07, 10, 8),
      new THREE.MeshBasicMaterial({ color: '#ffe9a8' }),
    );
    bulb.position.set(lx, 1.93, 0);
    pod.add(bulb);
  }
  // Plant (front-right)
  const pot = box(0.34, 0.4, 0.34, '#a26769', w / 2 - 0.4, 0.2, d / 2 - 0.42);
  pod.add(pot);
  const leaves = new THREE.Mesh(
    new THREE.SphereGeometry(0.36, 12, 10),
    new THREE.MeshStandardMaterial({ color: '#5a7d4f', roughness: 1 }),
  );
  leaves.position.set(w / 2 - 0.4, 0.74, d / 2 - 0.42);
  leaves.castShadow = true;
  pod.add(leaves);
  // Sofa strip along front-left for larger pods
  if (employees.length >= 2) {
    pod.add(box(1.3, 0.32, 0.5, '#7d8f74', -w / 2 + 0.95, 0.24, d / 2 - 0.42));
    pod.add(box(1.3, 0.42, 0.14, '#6b7f63', -w / 2 + 0.95, 0.5, d / 2 - 0.2));
  }
  const sign = labelSprite(department.name, 1.12, department.color, '#ffffff');
  sign.position.set(0, 2.35, -d / 2 + 0.2);
  pod.add(sign);
  employees.forEach((employee, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const desk = buildEmployee(employee, employee.id === selectedId);
    desk.position.set(-w / 2 + 1.25 + col * 2.1, 0, -d / 2 + 1.35 + row * 2.0);
    pod.add(desk);
  });
  pod.userData.size = { w, d };
  return pod;
}

interface Orbit {
  azimuth: number;
  polar: number;
  distance: number;
  targetY: number;
}
interface SceneRefs {
  world: THREE.Group;
  people: THREE.Group[];
  orbit: Orbit;
  placeCamera: () => void;
  floor: number | 'all';
  elevatorCabin: THREE.Object3D | null;
  elevatorTop: number;
}

function disposeGroup(group: THREE.Group) {
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose?.();
    const material = mesh.material as
      (THREE.Material & { map?: THREE.Texture }) | THREE.Material[] | undefined;
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else {
      material?.map?.dispose?.();
      material?.dispose?.();
    }
  });
}

/**
 * The renderer/scene/camera are created once. State pushes (WebSocket or
 * fallback poll) only rebuild the world group, so the user's camera orbit
 * survives every refresh. Switching floors reframes intentionally.
 */
export default function Office3D({ state, floor, selectedId, onSelect }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef(onSelect);
  useEffect(() => {
    selectRef.current = onSelect;
  }, [onSelect]);
  const sceneRef = useRef<SceneRefs | null>(null);

  // Create renderer/scene/camera/listeners exactly once.
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#eef2ea');
    scene.fog = new THREE.Fog('#eef2ea', 42, 90);
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 200);
    scene.add(new THREE.HemisphereLight('#ffffff', '#cbbfa8', 1.05));
    const sun = new THREE.DirectionalLight('#fff4e0', 2.1);
    sun.position.set(14, 22, 10);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -22;
    sun.shadow.camera.right = 22;
    sun.shadow.camera.top = 22;
    sun.shadow.camera.bottom = -22;
    scene.add(sun);

    const world = new THREE.Group();
    scene.add(world);
    const orbit: Orbit = { azimuth: 0.65, polar: 0.92, distance: 34, targetY: 4.2 };
    const placeCamera = () => {
      camera.position.set(
        orbit.distance * Math.sin(orbit.polar) * Math.sin(orbit.azimuth),
        orbit.targetY + orbit.distance * Math.cos(orbit.polar),
        orbit.distance * Math.sin(orbit.polar) * Math.cos(orbit.azimuth),
      );
      camera.lookAt(0, orbit.targetY, 0);
    };
    const refs: SceneRefs = {
      world,
      people: [],
      orbit,
      placeCamera,
      floor: 'all',
      elevatorCabin: null,
      elevatorTop: 0,
    };
    sceneRef.current = refs;

    const resize = () => {
      const w = mount.clientWidth || 800;
      const h = mount.clientHeight || 520;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    placeCamera();
    const observer = new ResizeObserver(resize);
    observer.observe(mount);

    let dragging = false;
    let moved = 0;
    let lastX = 0;
    let lastY = 0;
    const el = renderer.domElement;
    el.style.touchAction = 'none';
    const onDown = (e: PointerEvent) => {
      dragging = true;
      moved = 0;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      moved += Math.abs(dx) + Math.abs(dy);
      orbit.azimuth -= dx * 0.005;
      orbit.polar = Math.min(1.35, Math.max(0.45, orbit.polar - dy * 0.004));
      lastX = e.clientX;
      lastY = e.clientY;
      placeCamera();
    };
    const onUp = (e: PointerEvent) => {
      dragging = false;
      if (moved > 6) return;
      const rect = el.getBoundingClientRect();
      const pointer = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const raycaster = new THREE.Raycaster();
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(refs.people, true);
      for (const hit of hits) {
        let obj: THREE.Object3D | null = hit.object;
        while (obj && !obj.userData.employeeId) obj = obj.parent;
        if (obj?.userData.employeeId) {
          selectRef.current(obj.userData.employeeId as string);
          break;
        }
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      orbit.distance = Math.min(48, Math.max(12, orbit.distance + e.deltaY * 0.03));
      placeCamera();
    };
    el.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    el.addEventListener('wheel', onWheel, { passive: false });

    let raf = 0;
    const clock = new THREE.Clock();
    const animate = () => {
      raf = requestAnimationFrame(animate);
      const t = clock.getElapsedTime();
      for (const person of refs.people) {
        const figure = person.userData.person as THREE.Group | undefined;
        if (figure) {
          figure.position.y = person.userData.working
            ? Math.abs(Math.sin(t * 7 + person.position.x)) * 0.035
            : Math.sin(t * 1.6 + person.position.x) * 0.012;
        }
        const ring = person.userData.selectedRing as THREE.Object3D | undefined;
        if (ring) {
          const pulse = 1 + Math.sin(t * 4) * 0.12;
          ring.scale.set(pulse, pulse, 1);
        }
      }
      if (refs.elevatorCabin) {
        const cycle = (Math.sin(t * 0.35) + 1) / 2;
        refs.elevatorCabin.position.y = 1.1 + cycle * Math.max(0, refs.elevatorTop - 1.1);
      }
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      el.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      el.removeEventListener('wheel', onWheel);
      disposeGroup(world);
      renderer.dispose();
      mount.removeChild(el);
      sceneRef.current = null;
    };
  }, []);

  // Rebuild only the world contents on state/floor/selection changes.
  // Camera orbit is preserved unless the floor itself changed.
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;
    if (refs.floor !== floor) {
      refs.floor = floor;
      refs.orbit.distance = floor === 'all' ? 34 : 25;
      refs.orbit.targetY = floor === 'all' ? 4.2 : 0.4;
      refs.placeCamera();
    }
    const { world } = refs;
    for (const child of [...world.children]) {
      world.remove(child);
      disposeGroup(child as THREE.Group);
    }
    const people: THREE.Group[] = [];
    const floors = [...new Set(state.departments.map((d) => d.floor))].sort((a, b) => a - b);
    const shownFloors = floor === 'all' ? floors : floors.filter((f) => f === floor);
    shownFloors.forEach((floorNo, floorIndex) => {
      const floorGroup = new THREE.Group();
      floorGroup.position.y = floor === 'all' ? floorIndex * 4.6 : 0;
      floorGroup.add(box(19, 0.28, 13.5, '#d9c7a7', 0, -0.14, 0));
      floorGroup.add(box(18.6, 0.05, 13.1, '#e3d3b8', 0, 0.02, 0));
      // Slab edge trim + back window wall with mullions
      floorGroup.add(box(19.1, 0.12, 0.18, '#8a6f4d', 0, -0.05, 6.8));
      const windowGlass = new THREE.Mesh(
        new THREE.BoxGeometry(18.6, 3.1, 0.06),
        new THREE.MeshStandardMaterial({
          color: '#a9c8dd',
          transparent: true,
          opacity: 0.32,
          roughness: 0.12,
        }),
      );
      windowGlass.position.set(0, 1.75, -6.65);
      floorGroup.add(windowGlass);
      for (let m = -4; m <= 4; m++) {
        floorGroup.add(box(0.09, 3.1, 0.1, '#5b6b5a', m * 2.3, 1.75, -6.62));
      }
      floorGroup.add(box(18.6, 0.1, 0.1, '#5b6b5a', 0, 3.32, -6.62));
      const floorSign = labelSprite(`${floorNo}F`, 1.15, 'rgba(47,58,46,0.92)');
      floorSign.position.set(-8.6, 1.5, -6.2);
      floorGroup.add(floorSign);
      const departments = state.departments.filter((d) => d.floor === floorNo);
      const positions: [number, number][] = [
        [-5.6, -3.2],
        [0.4, -3.4],
        [6.0, -3.2],
        [-5.6, 2.8],
        [0.4, 2.8],
        [6.0, 2.8],
        [-5.6, 5.2],
        [6.0, 5.2],
      ];
      departments.slice(0, 8).forEach((department, i) => {
        const employees = state.employees.filter((e) => e.departmentId === department.id);
        const pod = buildPod(department, employees, selectedId, floor !== 'all');
        const [x, z] = positions[i] ?? [0, 0];
        pod.position.set(x, 0, z);
        floorGroup.add(pod);
        pod.traverse((obj) => {
          if (obj.userData.employeeId) people.push(obj as THREE.Group);
        });
      });
      world.add(floorGroup);
    });
    // Building shell: ground, skyline, corner pillars, glass elevator tower,
    // roof sign (whole-building view).
    const buildingHeight = floor === 'all' ? shownFloors.length * 4.6 : 4.6;
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(30, 48),
      new THREE.MeshStandardMaterial({ color: '#cfd8c2', roughness: 1 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = floor === 'all' ? -0.32 : -0.32;
    ground.receiveShadow = true;
    world.add(ground);
    const skylineColors = ['#b8c9d4', '#a9bcc9', '#c4d2da', '#9fb4c2'];
    for (let i = 0; i < 14; i++) {
      const h = 4 + ((i * 37) % 9);
      const tower = box(
        2.2,
        h,
        2.2,
        skylineColors[i % skylineColors.length],
        -24 + i * 3.7,
        h / 2 - 0.3,
        -19 - (i % 3) * 2.5,
      );
      tower.castShadow = false;
      world.add(tower);
    }
    for (const [px, pz] of [
      [-9.4, -6.6],
      [9.4, -6.6],
      [-9.4, 6.6],
      [9.4, 6.6],
    ] as [number, number][]) {
      world.add(box(0.34, buildingHeight, 0.34, '#8a6f4d', px, buildingHeight / 2 - 0.3, pz));
    }
    // Glass elevator shaft on the right side with a moving cabin
    const shaft = new THREE.Mesh(
      new THREE.BoxGeometry(1.7, buildingHeight, 1.7),
      new THREE.MeshStandardMaterial({ color: '#a9c8dd', transparent: true, opacity: 0.3, roughness: 0.12 }),
    );
    shaft.position.set(11.1, buildingHeight / 2 - 0.3, 0);
    world.add(shaft);
    world.add(box(1.9, 0.24, 1.9, '#31572c', 11.1, buildingHeight - 0.18, 0));
    const cabin = new THREE.Group();
    cabin.add(box(1.35, 2.0, 1.35, '#f2e7cf', 0, 0, 0));
    cabin.add(box(1.4, 0.14, 1.4, '#c9a86a', 0, 1.05, 0));
    cabin.position.set(11.1, 1.1, 0);
    world.add(cabin);
    refs.elevatorCabin = cabin;
    refs.elevatorTop = buildingHeight - 1.4;
    const elevatorSign = labelSprite('Elevator', 0.72, 'rgba(49,87,44,0.92)', '#ffffff');
    elevatorSign.position.set(11.1, buildingHeight + 0.55, 0);
    world.add(elevatorSign);
    if (floor === 'all') {
      world.add(box(19.6, 0.3, 14.1, '#31572c', 0, buildingHeight - 0.35, 0));
      const roofSign = labelSprite('Agent Quarter', 1.7, 'rgba(49,87,44,0.95)', '#ffffff');
      roofSign.position.set(0, buildingHeight + 0.75, 0);
      world.add(roofSign);
    }
    // Trees on the ground
    for (const [tx, tz] of [
      [-13, 5],
      [-12, -4],
      [14.5, 6],
      [13.5, -6],
      [-8, 10],
      [8, 10.5],
    ] as [number, number][]) {
      world.add(box(0.22, 0.9, 0.22, '#6b4f35', tx, 0.15, tz));
      const canopy = new THREE.Mesh(
        new THREE.SphereGeometry(0.95, 14, 12),
        new THREE.MeshStandardMaterial({ color: '#5a7d4f', roughness: 1 }),
      );
      canopy.position.set(tx, 1.35, tz);
      canopy.castShadow = true;
      world.add(canopy);
    }

    const hub = new THREE.Mesh(
      new THREE.CylinderGeometry(0.9, 1.05, 0.5, 28),
      new THREE.MeshStandardMaterial({ color: '#8b6f47', roughness: 0.6 }),
    );
    hub.position.set(0.4, 0.25, -0.4);
    hub.castShadow = true;
    world.add(hub);
    const hubLabel = labelSprite('Hub', 0.9, 'rgba(49,87,44,0.92)', '#ffffff');
    hubLabel.position.set(0.4, 1.35, -0.4);
    world.add(hubLabel);
    for (let i = 0; i < 6; i++) {
      const angle = (i / 6) * Math.PI * 2;
      const chair = box(
        0.42,
        0.5,
        0.42,
        '#7d8f74',
        0.4 + Math.cos(angle) * 1.45,
        0.25,
        -0.4 + Math.sin(angle) * 1.45,
      );
      chair.rotation.y = -angle;
      world.add(chair);
    }
    refs.people = people;
  }, [state, floor, selectedId]);

  return <div ref={mountRef} className="office3d" aria-label="3D office" />;
}
