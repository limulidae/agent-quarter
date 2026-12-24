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

function labelSprite(text: string, scale = 1, bg = 'rgba(255,255,255,0.92)'): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(28, 10, 200, 44, 12);
  ctx.fill();
  ctx.fillStyle = '#2f3a2e';
  ctx.font = '600 26px "Noto Sans TC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 128, 33);
  const texture = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true }));
  sprite.scale.set(2.4 * scale, 0.6 * scale, 1);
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
  if (detailed) {
    const glass = new THREE.MeshStandardMaterial({
      color: '#bcd4e6',
      transparent: true,
      opacity: 0.28,
      roughness: 0.15,
    });
    const back = new THREE.Mesh(new THREE.BoxGeometry(w, 1.5, 0.05), glass);
    back.position.set(0, 0.75, -d / 2);
    pod.add(back);
    const side = new THREE.Mesh(new THREE.BoxGeometry(0.05, 1.5, d), glass);
    side.position.set(-w / 2, 0.75, 0);
    pod.add(side);
    // Plant + shelf accents
    const pot = box(0.34, 0.4, 0.34, '#a26769', w / 2 - 0.4, 0.2, -d / 2 + 0.4);
    pod.add(pot);
    const leaves = new THREE.Mesh(
      new THREE.SphereGeometry(0.34, 12, 10),
      new THREE.MeshStandardMaterial({ color: '#5a7d4f', roughness: 1 }),
    );
    leaves.position.set(w / 2 - 0.4, 0.72, -d / 2 + 0.4);
    leaves.castShadow = true;
    pod.add(leaves);
  }
  const sign = labelSprite(department.name, 1.05);
  sign.position.set(0, 2.25, -d / 2 + 0.2);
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
    const refs: SceneRefs = { world, people: [], orbit, placeCamera, floor: 'all' };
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
        if (!figure) continue;
        figure.position.y = person.userData.working
          ? Math.abs(Math.sin(t * 7 + person.position.x)) * 0.035
          : Math.sin(t * 1.6 + person.position.x) * 0.012;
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
    const hub = new THREE.Mesh(
      new THREE.CylinderGeometry(0.9, 1.05, 0.5, 28),
      new THREE.MeshStandardMaterial({ color: '#8b6f47', roughness: 0.6 }),
    );
    hub.position.set(0.4, 0.25, -0.4);
    hub.castShadow = true;
    world.add(hub);
    const hubLabel = labelSprite('Hub', 0.9);
    hubLabel.position.set(0.4, 1.15, -0.4);
    world.add(hubLabel);
    refs.people = people;
  }, [state, floor, selectedId]);

  return <div ref={mountRef} className="office3d" aria-label="3D office" />;
}
