import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import type { Department, Employee, OfficeState } from '../shared/types';
import { themeFromState, type OfficeTheme } from '../shared/theme';
import { officeWorldSignature } from '../shared/officeSignature';
import {
  deriveScreenContent,
  nearestSeat,
  resolveSeatCollision,
  walkStep,
  WALK_EYE_HEIGHT,
  type ScreenContent,
  type WalkLocale,
} from '../shared/walk';

export interface WalkLabels {
  exit: string;
  hint: string;
  hintTouch: string;
  near: (name: string) => string;
  nearTouch: (name: string) => string;
}

interface Props {
  state: OfficeState;
  floor: number | 'all';
  selectedId: string | null;
  onSelect: (employeeId: string) => void;
  /** First-person walk-inside mode (single floor, eye height). */
  walk?: boolean;
  locale?: WalkLocale;
  walkLabels?: WalkLabels;
  floors?: number[];
  onWalkFloor?: (floor: number) => void;
  onExitWalk?: () => void;
  /** App chrome is in dark mode: a day-lit office reads as noon
   *  against it, so the scene renders its night mood instead. An
   *  explicitly chosen sunset/night theme is left as designed. */
  dark?: boolean;
}

const STATUS_COLOR: Record<Employee['status'], string> = {
  idle: '#9db08f',
  working: '#58a05c',
  waiting: '#e0a526',
  error: '#d64541',
};

const FLOOR_HEIGHT = 4.55;

/* ------------------------------------------------------------------ */
/* Shell geometry that must fit the building (#90), as pure numbers    */
/* so tests can check every floor count and shell scale.               */
/* ------------------------------------------------------------------ */

/** Roof height for a building of `floors` floors (ground slab top = 0). */
export function buildingHeightForFloors(floors: number): number {
  return (Math.max(1, floors) - 1) * FLOOR_HEIGHT + 3.62;
}

/**
 * Planet base: a flattened ellipsoid (radius 11.6·scale, squashed to
 * 0.36 vertically and 0.72 in depth, centred at z=0.4). Its centre
 * must drop with scale so the top stays just under the ground slab
 * (bottom at y=-0.3) for every scale — a fixed centre put the solid
 * surface 0.63 above the ground floor, 1.25 at scale 1.15, covering
 * desks, chairs, and people in the middle of the office.
 */
export const PLANET_RADIUS = 11.6;
export const PLANET_SQUASH_Y = 0.36;
export const PLANET_SQUASH_Z = 0.72;
export const PLANET_TOP_Y = -0.35;
export function planetCenterY(scale: number): number {
  return PLANET_TOP_Y - PLANET_RADIUS * scale * PLANET_SQUASH_Y;
}
/** Height of the planet surface above a point, for sitting continents/craters on it. */
export function planetSurfaceY(scale: number, x: number, z: number): number {
  const rx = PLANET_RADIUS * scale;
  const ry = PLANET_RADIUS * scale * PLANET_SQUASH_Y;
  const rz = PLANET_RADIUS * scale * PLANET_SQUASH_Z;
  const q = (x / rx) ** 2 + ((z - 0.4) / rz) ** 2;
  return planetCenterY(scale) + ry * Math.sqrt(Math.max(0, 1 - q));
}

/**
 * Glass dome over the whole building. A single ellipsoid cannot do
 * this: at the old radii the top-floor corners (±8.25, ±5.2) fall
 * outside the ellipse at small scales, and its height
 * (0.62·height + 2.6) left every floor above the first sticking out
 * through the glass. So the dome is a glass wall that rises past
 * the roof — radii always wide enough to contain the corners, wall
 * top following the building height — with a domed cap and the
 * golden ball on top of that.
 */
export interface DomeGeometry {
  radiusX: number;
  radiusZ: number;
  baseY: number;
  wallTopY: number;
  capHeight: number;
  topY: number;
  /** (cornerX/radiusX)² + (cornerZ/radiusZ)²; must stay below 1. */
  cornerQ: number;
}
export function domeGeometry(buildingHeight: number, scale: number): DomeGeometry {
  const radiusX = Math.max(10.4 * scale, 11.2);
  const radiusZ = Math.max(7.6 * scale, 8.2);
  const baseY = -0.3;
  const wallTopY = buildingHeight + 0.3;
  const capHeight = 2.4 * scale;
  return {
    radiusX,
    radiusZ,
    baseY,
    wallTopY,
    capHeight,
    topY: wallTopY + capHeight,
    cornerQ: (8.25 / radiusX) ** 2 + (5.2 / radiusZ) ** 2,
  };
}
const SKIN_TONES = ['#f2c9a4', '#e8b48c', '#d99e73', '#b97a56', '#8c5a3c', '#f6d7b8'];
const HAIR_COLORS = [
  '#2e2622',
  '#4a3428',
  '#6b4a2f',
  '#8a5a33',
  '#b07d4f',
  '#d9b380',
  '#3c3c44',
  '#7a4a56',
  '#4f6b8a',
  '#5a7d4f',
  '#a26769',
  '#c9c9c9',
];
const PANTS_COLORS = ['#4a5568', '#5b6b5a', '#6b5a4a', '#3c4650', '#7d6a8a', '#8a6f4d'];
const CHAIR_COLORS = ['#5b7a6b', '#7d8f74', '#6b7f9e', '#a26769', '#8a7a5c', '#5f6b7a'];
const BOOK_COLORS = [
  '#c0392b',
  '#2e6f8e',
  '#4f772d',
  '#e0a526',
  '#7d5ba6',
  '#d08c9e',
  '#3a7ca5',
  '#e07a3f',
  '#5a9367',
  '#b56576',
];
const LEAF_COLORS = ['#4f772d', '#5a8a3f', '#6b9e4f', '#3e6b34', '#7fb069', '#588157'];

/** Active scenery theme, set from state before each world rebuild. */
let THEME: OfficeTheme = themeFromState(undefined);
const leafColor = (i: number) =>
  THEME.treeColor === '#4f772d' ? LEAF_COLORS[i % LEAF_COLORS.length] : mixLeaf(i);
function mixLeaf(i: number): string {
  const c = new THREE.Color(THEME.treeColor);
  c.offsetHSL(((i % 5) - 2) * 0.012, 0, ((i % 3) - 1) * 0.045);
  return `#${c.getHexString()}`;
}
const LIGHTING = {
  day: { hemi: 0.95, sun: 2.0, sunColor: '#ffedd0', fill: 0.4, fog: '#f6e8d2', exposure: 1.12, lamp: 7 },
  sunset: {
    hemi: 0.62,
    sun: 1.35,
    sunColor: '#ffb37a',
    fill: 0.22,
    fog: '#f2c9a4',
    exposure: 1.05,
    lamp: 11,
  },
  night: { hemi: 0.3, sun: 0.45, sunColor: '#8fb4e8', fill: 0.14, fog: '#1d2440', exposure: 1.0, lamp: 16 },
} as const;

/* ------------------------------------------------------------------ */
/* Deterministic hashing + colour helpers                              */
/* ------------------------------------------------------------------ */

function hashOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function mixColor(a: string, b: string, t: number): string {
  return `#${new THREE.Color(a).lerp(new THREE.Color(b), t).getHexString()}`;
}

/* ------------------------------------------------------------------ */
/* Shared geometries / materials / textures (never disposed)           */
/* ------------------------------------------------------------------ */

const geoCache = new Map<string, THREE.BufferGeometry>();
function sharedGeo(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let geo = geoCache.get(key);
  if (!geo) {
    geo = make();
    geo.userData.shared = true;
    geoCache.set(key, geo);
  }
  return geo;
}
const unitBox = () => sharedGeo('box', () => new THREE.BoxGeometry(1, 1, 1));
const unitSphere = () => sharedGeo('sphere', () => new THREE.SphereGeometry(1, 20, 16));
const unitCylinder = () => sharedGeo('cyl', () => new THREE.CylinderGeometry(1, 1, 1, 18));
const unitCone = () => sharedGeo('cone', () => new THREE.ConeGeometry(1, 1, 18));

interface MatOpts {
  roughness?: number;
  emissive?: string;
  emissiveIntensity?: number;
  opacity?: number;
  flat?: boolean;
  metalness?: number;
}
const matCache = new Map<string, THREE.MeshStandardMaterial>();
function mat(color: string, opts: MatOpts = {}): THREE.MeshStandardMaterial {
  const key = [
    color,
    opts.roughness ?? 0.85,
    opts.emissive ?? '',
    opts.emissiveIntensity ?? 1,
    opts.opacity ?? 1,
    opts.flat ? 1 : 0,
    opts.metalness ?? 0,
  ].join('|');
  let material = matCache.get(key);
  if (!material) {
    material = new THREE.MeshStandardMaterial({
      color,
      roughness: opts.roughness ?? 0.85,
      metalness: opts.metalness ?? 0,
      emissive: opts.emissive ?? '#000000',
      emissiveIntensity: opts.emissiveIntensity ?? 1,
      transparent: (opts.opacity ?? 1) < 1,
      opacity: opts.opacity ?? 1,
      flatShading: opts.flat ?? false,
    });
    material.userData.shared = true;
    matCache.set(key, material);
  }
  return material;
}

const textureCache = new Map<string, THREE.CanvasTexture>();
function canvasTexture(
  key: string,
  w: number,
  h: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
): THREE.CanvasTexture {
  let texture = textureCache.get(key);
  if (!texture) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    draw(canvas.getContext('2d')!, w, h);
    texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    texture.userData.shared = true;
    textureCache.set(key, texture);
  }
  return texture;
}

function woodTexture(base = '#cfa878', material: OfficeTheme['floorMaterial'] = 'wood'): THREE.CanvasTexture {
  return canvasTexture(`floor-${material}-${base}`, 512, 512, (ctx, w, h) => {
    if (material !== 'wood') {
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, w, h);
      // concrete: large soft slabs; carpet: fine speckle weave
      if (material === 'concrete') {
        ctx.strokeStyle = 'rgba(0,0,0,0.14)';
        ctx.lineWidth = 3;
        for (let i = 0; i <= 2; i++) {
          ctx.beginPath();
          ctx.moveTo((w / 2) * i, 0);
          ctx.lineTo((w / 2) * i, h);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(0, (h / 2) * i);
          ctx.lineTo(w, (h / 2) * i);
          ctx.stroke();
        }
        for (let i = 0; i < 500; i++) {
          ctx.fillStyle = `rgba(${i % 2 ? '255,255,255' : '0,0,0'},0.045)`;
          ctx.fillRect((i * 173) % w, (i * 311) % h, 22, 14);
        }
      } else {
        for (let i = 0; i < 2600; i++) {
          ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.09)';
          ctx.fillRect((i * 137) % w, (i * 271) % h, 3, 3);
        }
      }
      return;
    }
    const tones = [
      base,
      mixColor(base, '#8a5a33', 0.16),
      mixColor(base, '#ffffff', 0.14),
      mixColor(base, '#6b4a2f', 0.2),
      mixColor(base, '#ffffff', 0.06),
    ];
    const rows = 8;
    const rowH = h / rows;
    for (let r = 0; r < rows; r++) {
      let x = -((r * 173) % 180);
      let seg = 0;
      while (x < w) {
        const segW = 170 + ((r * 71 + seg * 97) % 120);
        ctx.fillStyle = tones[(r + seg) % tones.length];
        ctx.fillRect(x, r * rowH, segW, rowH);
        // grain strokes
        ctx.strokeStyle = 'rgba(140,100,60,0.18)';
        ctx.lineWidth = 1.4;
        for (let g = 0; g < 5; g++) {
          const gy = r * rowH + 6 + ((g * 37 + r * 13) % (rowH - 12));
          ctx.beginPath();
          ctx.moveTo(Math.max(0, x), gy);
          ctx.bezierCurveTo(x + segW * 0.3, gy + 2, x + segW * 0.6, gy - 2, x + segW, gy + 1);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(120,84,48,0.55)';
        ctx.fillRect(x + segW - 2, r * rowH, 2, rowH);
        x += segW;
        seg++;
      }
      ctx.fillStyle = 'rgba(120,84,48,0.6)';
      ctx.fillRect(0, r * rowH, w, 2);
    }
  });
}

function rugTexture(color: string): THREE.CanvasTexture {
  return canvasTexture(`rug-${color}`, 384, 384, (ctx, w, h) => {
    ctx.fillStyle = mixColor(color, '#f3ead8', 0.58);
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = mixColor(color, '#2f3a2e', 0.15);
    ctx.lineWidth = 26;
    ctx.strokeRect(13, 13, w - 26, h - 26);
    ctx.strokeStyle = 'rgba(255,252,244,0.9)';
    ctx.lineWidth = 5;
    ctx.strokeRect(34, 34, w - 68, h - 68);
    ctx.strokeStyle = mixColor(color, '#ffffff', 0.25);
    ctx.lineWidth = 3;
    ctx.strokeRect(48, 48, w - 96, h - 96);
    // subtle diamond weave
    ctx.fillStyle = mixColor(color, '#ffffff', 0.35);
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 6; x++) {
        const cx = 78 + x * 46;
        const cy = 78 + y * 46;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(Math.PI / 4);
        ctx.globalAlpha = 0.35;
        ctx.fillRect(-7, -7, 14, 14);
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
  });
}

function windowTexture(mood: OfficeTheme['lighting'] = 'day'): THREE.CanvasTexture {
  return canvasTexture(`window-sky-${mood}`, 1024, 256, (ctx, w, h) => {
    const stops: Record<string, [string, string, string, string]> = {
      day: ['#a8d4ee', '#cfe8f4', '#fdf0d2', '#fbe3bb'],
      sunset: ['#7a6bb5', '#e88ca0', '#ffb37a', '#ffd9a0'],
      night: ['#101736', '#1d2440', '#2a3560', '#3a4470'],
    };
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    const [s0, s1, s2, s3] = stops[mood];
    grad.addColorStop(0, s0);
    grad.addColorStop(0.45, s1);
    grad.addColorStop(0.78, s2);
    grad.addColorStop(1, s3);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    // sun glow
    const sun = ctx.createRadialGradient(w * 0.78, h * 0.3, 4, w * 0.78, h * 0.3, 150);
    sun.addColorStop(0, 'rgba(255,244,200,0.95)');
    sun.addColorStop(0.25, 'rgba(255,236,180,0.55)');
    sun.addColorStop(1, 'rgba(255,236,180,0)');
    ctx.fillStyle = sun;
    ctx.fillRect(0, 0, w, h);
    // soft clouds
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    const cloud = (cx: number, cy: number, s: number) => {
      for (const [dx, dy, r] of [
        [0, 0, 26],
        [30, 4, 20],
        [-30, 5, 18],
        [8, -10, 20],
      ] as const) {
        ctx.beginPath();
        ctx.ellipse(cx + dx * s, cy + dy * s, r * s * 1.5, r * s * 0.62, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    cloud(150, 52, 1);
    cloud(470, 36, 0.8);
    cloud(860, 66, 1.1);
    cloud(660, 92, 0.65);
    // distant pastel skyline silhouettes
    const silhouettes = ['rgba(150,180,205,0.4)', 'rgba(170,195,215,0.45)', 'rgba(140,170,198,0.35)'];
    let x = 6;
    let i = 0;
    while (x < w) {
      const bw = 42 + ((i * 53) % 56);
      const bh = 52 + ((i * 37) % 74);
      ctx.fillStyle = silhouettes[i % silhouettes.length];
      ctx.beginPath();
      ctx.roundRect(x, h - 46 - bh, bw, bh, 7);
      ctx.fill();
      x += bw + 14;
      i++;
    }
    // rolling hills
    ctx.fillStyle = 'rgba(151,186,138,0.75)';
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.bezierCurveTo(w * 0.2, h - 62, w * 0.38, h - 18, w * 0.55, h - 44);
    ctx.bezierCurveTo(w * 0.72, h - 68, w * 0.86, h - 24, w, h - 40);
    ctx.lineTo(w, h);
    ctx.fill();
    ctx.fillStyle = 'rgba(120,168,108,0.8)';
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.bezierCurveTo(w * 0.3, h - 30, w * 0.6, h - 8, w, h - 26);
    ctx.lineTo(w, h);
    ctx.fill();
  });
}

function whiteboardTexture(color: string, seed: number): THREE.CanvasTexture {
  return canvasTexture(`board-${color}-${seed % 3}`, 384, 256, (ctx, w, h) => {
    ctx.fillStyle = '#fdfefb';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = mixColor(color, '#2f3a2e', 0.1);
    ctx.beginPath();
    ctx.roundRect(22, 18, 128 + (seed % 3) * 26, 17, 8);
    ctx.fill();
    // scribble lines
    for (let line = 0; line < 5; line++) {
      const y = 62 + line * 30;
      let x = 24;
      ctx.strokeStyle = line === 2 ? mixColor(color, '#ffffff', 0.15) : 'rgba(90,105,120,0.75)';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      while (x < 190 - ((line * 47 + seed * 13) % 70)) {
        const seg = 22 + ((x * 7 + line * 31) % 30);
        ctx.beginPath();
        ctx.moveTo(x, y + Math.sin(x * 0.2) * 1.6);
        ctx.lineTo(x + seg, y + Math.cos(x * 0.17) * 1.6);
        ctx.stroke();
        x += seg + 12;
      }
      // checkbox
      ctx.strokeStyle = 'rgba(90,105,120,0.8)';
      ctx.lineWidth = 3;
      ctx.strokeRect(206, y - 8, 15, 15);
      if ((line + seed) % 2 === 0) {
        ctx.strokeStyle = '#58a05c';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(208, y);
        ctx.lineTo(212, y + 5);
        ctx.lineTo(220, y - 7);
        ctx.stroke();
      }
    }
    // little chart
    ctx.strokeStyle = 'rgba(90,105,120,0.6)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(258, 196);
    ctx.lineTo(258, 84);
    ctx.moveTo(258, 196);
    ctx.lineTo(356, 196);
    ctx.stroke();
    const bars = [42, 66, 54, 88];
    bars.forEach((bh, i) => {
      ctx.fillStyle = [mixColor(color, '#ffffff', 0.2), '#e0a526', '#7fb069', '#d08c9e'][i];
      ctx.beginPath();
      ctx.roundRect(268 + i * 24, 196 - bh, 16, bh, 3);
      ctx.fill();
    });
    // sticky notes
    const stickies: [number, number, string][] = [
      [318, 22, '#ffe29a'],
      [348, 40, '#f6c6d3'],
      [292, 44, '#bfe3c0'],
    ];
    for (const [sx, sy, sc] of stickies) {
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(((sx % 7) - 3) * 0.03);
      ctx.fillStyle = sc;
      ctx.fillRect(-15, -15, 30, 30);
      ctx.strokeStyle = 'rgba(90,80,60,0.55)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(-9, -4);
      ctx.lineTo(9, -4);
      ctx.moveTo(-9, 4);
      ctx.lineTo(4, 4);
      ctx.stroke();
      ctx.restore();
    }
  });
}

function screenTexture(variant: number, status: Employee['status']): THREE.CanvasTexture {
  return canvasTexture(`screen-${variant % 4}-${status}`, 256, 160, (ctx, w, h) => {
    if (status === 'error') {
      ctx.fillStyle = '#4a2326';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#ff8a80';
      ctx.font = '700 54px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('!', w / 2, h / 2 + 4);
      ctx.fillStyle = 'rgba(255,205,200,0.85)';
      ctx.beginPath();
      ctx.roundRect(w / 2 - 52, h / 2 + 22, 104, 10, 5);
      ctx.fill();
      ctx.beginPath();
      ctx.roundRect(w / 2 - 34, h / 2 + 42, 68, 10, 5);
      ctx.fill();
      return;
    }
    const dim = status === 'idle' || status === 'waiting';
    const v = variant % 4;
    if (v === 0) {
      // code editor
      ctx.fillStyle = dim ? '#2c3a44' : '#22303c';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = 'rgba(255,255,255,0.09)';
      ctx.fillRect(0, 0, w, 20);
      ['#e07a6b', '#e8c26a', '#7fb069'].forEach((c, i) => {
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.arc(14 + i * 16, 10, 4.5, 0, Math.PI * 2);
        ctx.fill();
      });
      const codeColors = ['#9fd8a8', '#8ec8e8', '#e8d29a', '#d8a8c8', '#c8d4dc'];
      for (let line = 0; line < 9; line++) {
        let x = 16 + (line % 3) * 18;
        const y = 36 + line * 13.5;
        for (let seg = 0; seg < 3; seg++) {
          const segW = 26 + ((line * 41 + seg * 67) % 52);
          ctx.fillStyle = codeColors[(line + seg) % codeColors.length];
          ctx.globalAlpha = dim ? 0.45 : 0.9;
          ctx.beginPath();
          ctx.roundRect(x, y, segW, 6.5, 3);
          ctx.fill();
          x += segW + 10;
          if (x > w - 30) break;
        }
      }
      ctx.globalAlpha = 1;
    } else if (v === 1) {
      // analytics dashboard
      ctx.fillStyle = dim ? '#dfe6e2' : '#f4f8f4';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#31572c';
      ctx.beginPath();
      ctx.roundRect(14, 12, 96, 13, 6);
      ctx.fill();
      const bars = [38, 62, 48, 84, 70, 96];
      bars.forEach((bh, i) => {
        ctx.fillStyle = ['#7fb069', '#4f772d', '#e0a526', '#3a7ca5', '#d08c9e', '#588157'][i];
        ctx.globalAlpha = dim ? 0.5 : 0.95;
        ctx.beginPath();
        ctx.roundRect(20 + i * 38, 138 - bh, 24, bh, 4);
        ctx.fill();
      });
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#c0392b';
      ctx.lineWidth = 3.4;
      ctx.beginPath();
      bars.forEach((bh, i) => {
        const px = 32 + i * 38;
        const py = 130 - bh;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    } else if (v === 2) {
      // document / writing
      ctx.fillStyle = dim ? '#e8e2d4' : '#fdf8ec';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#8a6f4d';
      ctx.beginPath();
      ctx.roundRect(18, 14, 130, 15, 7);
      ctx.fill();
      for (let line = 0; line < 7; line++) {
        ctx.fillStyle = line === 3 ? 'rgba(224,165,38,0.55)' : 'rgba(110,100,84,0.55)';
        ctx.beginPath();
        ctx.roundRect(18, 44 + line * 15, 218 - ((line * 53) % 80), 7, 3.5);
        ctx.fill();
      }
    } else {
      // chat thread
      ctx.fillStyle = dim ? '#dde5ea' : '#eef4f8';
      ctx.fillRect(0, 0, w, h);
      const bubbles: [number, number, number, string][] = [
        [14, 14, 128, '#ffffff'],
        [104, 48, 138, '#cfe6c8'],
        [14, 82, 104, '#ffffff'],
        [126, 114, 116, '#cfe6c8'],
      ];
      for (const [bx, by, bw, bc] of bubbles) {
        ctx.fillStyle = bc;
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, 26, 12);
        ctx.fill();
        ctx.fillStyle = 'rgba(80,95,105,0.6)';
        ctx.beginPath();
        ctx.roundRect(bx + 12, by + 10, bw - 34, 6, 3);
        ctx.fill();
      }
    }
  });
}

/**
 * Live desk-monitor face. Drawn per employee on its own canvas and
 * refreshed at most twice a second (typing lines / shimmer) — the
 * content itself comes from shared/walk.ts, which masks confidential
 * work and never includes prompt text.
 */
export interface LiveScreen {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  content: ScreenContent;
  employeeName: string;
}

function wrapScreenText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  const push = () => {
    if (line) lines.push(line);
    line = '';
  };
  for (const word of words.length ? words : [text]) {
    // CJK titles have no spaces: break long words by character.
    const chunks = ctx.measureText(word).width > maxWidth ? [...word] : [word];
    for (const chunk of chunks) {
      const next = line ? (chunks.length > 1 ? line + chunk : `${line} ${chunk}`) : chunk;
      if (ctx.measureText(next).width > maxWidth && line) {
        push();
        line = chunk;
        if (lines.length >= maxLines) break;
      } else {
        line = next;
      }
    }
    if (lines.length >= maxLines) break;
  }
  push();
  if (lines.length > maxLines) lines.length = maxLines;
  if (lines.length === maxLines && ctx.measureText(lines[maxLines - 1]).width > maxWidth - 18) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, -1)}…`;
  }
  return lines;
}

function drawLiveScreen(screen: LiveScreen, tick: number): void {
  const { ctx, content } = screen;
  const w = screen.canvas.width;
  const h = screen.canvas.height;
  const palette = {
    idle: { bg: '#22303c', bar: '#31485a', head: '#d7e6ee', sub: '#93a9b8', accent: '#7fb069' },
    working: { bg: '#1d2b26', bar: '#2c463a', head: '#eaf6ec', sub: '#a8c8ae', accent: '#58a05c' },
    waiting: { bg: '#3a2f18', bar: '#57451f', head: '#fff3d6', sub: '#e8cf96', accent: '#e0a526' },
    error: { bg: '#3d2124', bar: '#5a2d31', head: '#ffe3df', sub: '#e0a49c', accent: '#d64541' },
    confidential: { bg: '#262636', bar: '#383850', head: '#e6e6f4', sub: '#a9a9c4', accent: '#8a8ac0' },
  }[content.kind];
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = palette.bar;
  ctx.fillRect(0, 0, w, 44);
  ['#e07a6b', '#e8c26a', '#7fb069'].forEach((c, i) => {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(24 + i * 26, 22, 7, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.fillStyle = palette.sub;
  ctx.font = '600 21px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(screen.employeeName, 112, 30, w - 130);
  // status dot, pulsing while animated
  const pulse = content.animated ? 0.65 + 0.35 * Math.sin(tick * 1.7) : 1;
  ctx.globalAlpha = pulse;
  ctx.fillStyle = palette.accent;
  ctx.beginPath();
  ctx.arc(w - 28, 22, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.fillStyle = palette.head;
  ctx.font = '700 37px sans-serif';
  const lines = wrapScreenText(ctx, content.headline, w - 52, 3);
  lines.forEach((line, i) => ctx.fillText(line, 26, 102 + i * 44, w - 52));
  const subY = 102 + lines.length * 44 + 8;
  ctx.fillStyle = palette.sub;
  ctx.font = '500 24px sans-serif';
  wrapScreenText(ctx, content.subline, w - 52, 2).forEach((line, i) =>
    ctx.fillText(line, 26, subY + i * 32, w - 52),
  );

  if (content.kind === 'confidential') {
    // padlock glyph, drawn (no emoji): shackle + body
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(w - 62, h - 74, 20, Math.PI, 0);
    ctx.stroke();
    ctx.fillStyle = palette.accent;
    ctx.beginPath();
    ctx.roundRect(w - 92, h - 74, 60, 46, 8);
    ctx.fill();
  }
  if (content.animated) {
    // typing lines appearing in a loop + caret
    const shown = 1 + (tick % 4);
    for (let i = 0; i < shown; i++) {
      const lineW = 120 + ((i * 97 + tick * 13) % 220);
      ctx.fillStyle = palette.accent;
      ctx.globalAlpha = 0.28 + i * 0.14;
      ctx.beginPath();
      ctx.roundRect(26, h - 96 + i * 24, Math.min(lineW, w - 90), 11, 5);
      ctx.fill();
    }
    ctx.globalAlpha = tick % 2 === 0 ? 0.95 : 0.25;
    ctx.fillStyle = palette.head;
    ctx.fillRect(30 + ((tick * 37) % 200), h - 30, 13, 18);
    ctx.globalAlpha = 1;
  } else if (content.kind === 'idle') {
    // calm desktop: a few soft app tiles
    for (let i = 0; i < 4; i++) {
      ctx.fillStyle = palette.bar;
      ctx.beginPath();
      ctx.roundRect(26 + i * 76, h - 78, 58, 58, 12);
      ctx.fill();
      ctx.fillStyle = palette.accent;
      ctx.globalAlpha = 0.75;
      ctx.beginPath();
      ctx.arc(55 + i * 76, h - 49, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }
  screen.texture.needsUpdate = true;
}

function makeLiveScreen(content: ScreenContent, employeeName: string): LiveScreen {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 320;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  const screen: LiveScreen = { canvas, ctx: canvas.getContext('2d')!, texture, content, employeeName };
  drawLiveScreen(screen, 0);
  return screen;
}

function keyboardTexture(): THREE.CanvasTexture {
  return canvasTexture('keyboard', 256, 96, (ctx, w, h) => {
    ctx.fillStyle = '#e9e2d2';
    ctx.fillRect(0, 0, w, h);
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 13; col++) {
        ctx.fillStyle = (row + col) % 7 === 0 ? '#cfe0c8' : '#fdfbf4';
        ctx.beginPath();
        ctx.roundRect(7 + col * 19, 7 + row * 17, 15.5, 13, 3);
        ctx.fill();
      }
    }
    ctx.fillStyle = '#fdfbf4';
    ctx.beginPath();
    ctx.roundRect(66, 76, 124, 13, 4);
    ctx.fill();
  });
}

function glowTexture(): THREE.CanvasTexture {
  return canvasTexture('glow', 128, 128, (ctx, w, h) => {
    const grad = ctx.createRadialGradient(w / 2, h / 2, 2, w / 2, h / 2, w / 2);
    grad.addColorStop(0, 'rgba(255,255,255,0.9)');
    grad.addColorStop(0.4, 'rgba(255,255,255,0.35)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  });
}

/* ------------------------------------------------------------------ */
/* Primitive builders (shared geometry, scaled)                        */
/* ------------------------------------------------------------------ */

interface PlaceOpts extends MatOpts {
  cast?: boolean;
  receive?: boolean;
  rx?: number;
  ry?: number;
  rz?: number;
}

function place(mesh: THREE.Mesh, x: number, y: number, z: number, opts: PlaceOpts): THREE.Mesh {
  mesh.position.set(x, y, z);
  mesh.rotation.set(opts.rx ?? 0, opts.ry ?? 0, opts.rz ?? 0);
  mesh.castShadow = opts.cast ?? true;
  mesh.receiveShadow = opts.receive ?? true;
  return mesh;
}

function box(
  w: number,
  h: number,
  d: number,
  color: string,
  x = 0,
  y = 0,
  z = 0,
  opts: PlaceOpts = {},
): THREE.Mesh {
  const mesh = new THREE.Mesh(unitBox(), mat(color, opts));
  mesh.scale.set(w, h, d);
  return place(mesh, x, y, z, opts);
}

function sphere(
  r: number,
  color: string,
  x = 0,
  y = 0,
  z = 0,
  opts: PlaceOpts & { sx?: number; sy?: number; sz?: number } = {},
): THREE.Mesh {
  const mesh = new THREE.Mesh(unitSphere(), mat(color, opts));
  mesh.scale.set(r * (opts.sx ?? 1), r * (opts.sy ?? 1), r * (opts.sz ?? 1));
  return place(mesh, x, y, z, opts);
}

function cylinder(
  rTop: number,
  rBottom: number,
  h: number,
  color: string,
  x = 0,
  y = 0,
  z = 0,
  opts: PlaceOpts = {},
): THREE.Mesh {
  const geo =
    rTop === rBottom
      ? unitCylinder()
      : sharedGeo(`cyl-${rTop}-${rBottom}`, () => new THREE.CylinderGeometry(rTop, rBottom, 1, 18));
  const mesh = new THREE.Mesh(geo, mat(color, opts));
  if (rTop === rBottom) mesh.scale.set(rTop, h, rTop);
  else mesh.scale.set(1, h, 1);
  return place(mesh, x, y, z, opts);
}

function cone(r: number, h: number, color: string, x = 0, y = 0, z = 0, opts: PlaceOpts = {}): THREE.Mesh {
  const mesh = new THREE.Mesh(unitCone(), mat(color, opts));
  mesh.scale.set(r, h, r);
  return place(mesh, x, y, z, opts);
}

function capsule(
  r: number,
  length: number,
  color: string,
  x = 0,
  y = 0,
  z = 0,
  opts: PlaceOpts = {},
): THREE.Mesh {
  const geo = sharedGeo(`cap-${r}-${length}`, () => new THREE.CapsuleGeometry(r, length, 6, 14));
  const mesh = new THREE.Mesh(geo, mat(color, opts));
  return place(mesh, x, y, z, opts);
}

function texturedPlane(
  w: number,
  h: number,
  texture: THREE.Texture,
  x = 0,
  y = 0,
  z = 0,
  opts: PlaceOpts & { basic?: boolean } = {},
): THREE.Mesh {
  const material = opts.basic
    ? new THREE.MeshBasicMaterial({ map: texture })
    : new THREE.MeshStandardMaterial({ map: texture, roughness: 0.9 });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), material);
  return place(mesh, x, y, z, { cast: false, ...opts });
}

function glowSprite(color: string, scale: number, opacity: number): THREE.Sprite {
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glowTexture(),
      color,
      transparent: true,
      opacity,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  sprite.scale.set(scale, scale, 1);
  sprite.renderOrder = 5;
  return sprite;
}

/* ------------------------------------------------------------------ */
/* Labels + speech bubbles                                             */
/* ------------------------------------------------------------------ */

/**
 * Label textures are cached by their full appearance: a world rebuild
 * reuses the same nameplates instead of repainting a canvas per label.
 * Cached textures are marked shared so disposeGroup leaves them alone;
 * the cache is capped and evicts oldest-first.
 */
const labelTextureCache = new Map<string, { texture: THREE.CanvasTexture; w: number; h: number }>();
const LABEL_CACHE_MAX = 400;

function labelSprite(
  text: string,
  scale = 1,
  bg = 'rgba(255,253,247,0.96)',
  fg = '#2f3a2e',
  dotColor?: string,
): THREE.Sprite {
  const cacheKey = `${text}|${bg}|${fg}|${dotColor ?? ''}`;
  const cached = labelTextureCache.get(cacheKey);
  if (cached) {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: cached.texture,
        transparent: true,
        depthWrite: false,
        depthTest: false,
      }),
    );
    const height = 0.37 * scale;
    const width = Math.min(height * (cached.w / cached.h), 3.6 * scale);
    sprite.scale.set(width, width * (cached.h / cached.w), 1);
    sprite.renderOrder = 30;
    sprite.userData.isLabel = true;
    sprite.userData.labelBase = { x: sprite.scale.x, y: sprite.scale.y };
    return sprite;
  }
  const fontPx = 46;
  const measure = document.createElement('canvas').getContext('2d')!;
  measure.font = `700 ${fontPx}px "Noto Sans TC", "PingFang TC", sans-serif`;
  const textW = measure.measureText(text).width;
  const dotSpace = dotColor ? 34 : 0;
  const padX = 30;
  const canvasW = Math.ceil(textW + padX * 2 + dotSpace);
  const canvasH = 92;
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d')!;
  // soft shadow pill
  ctx.fillStyle = 'rgba(74,60,38,0.22)';
  ctx.beginPath();
  ctx.roundRect(3, 9, canvasW - 6, canvasH - 14, 34);
  ctx.fill();
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(3, 5, canvasW - 6, canvasH - 14, 34);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.65)';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  let textX = canvasW / 2;
  if (dotColor) {
    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(padX + 4, canvasH / 2 - 2, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 3;
    ctx.stroke();
    textX += dotSpace / 2;
  }
  ctx.font = `700 ${fontPx}px "Noto Sans TC", "PingFang TC", sans-serif`;
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, textX, canvasH / 2 - 1);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.userData.shared = true;
  if (labelTextureCache.size >= LABEL_CACHE_MAX) {
    const oldest = labelTextureCache.keys().next().value;
    if (oldest !== undefined) {
      labelTextureCache.get(oldest)?.texture.dispose();
      labelTextureCache.delete(oldest);
    }
  }
  labelTextureCache.set(cacheKey, { texture, w: canvasW, h: canvasH });
  const sprite = new THREE.Sprite(
    // depthTest off: signs/labels must never be clipped by glass frames or
    // partitions in front of them (renderOrder keeps them on top).
    new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    }),
  );
  const height = 0.37 * scale;
  const width = Math.min(height * (canvasW / canvasH), 3.6 * scale);
  sprite.scale.set(width, width * (canvasH / canvasW), 1);
  sprite.renderOrder = 30;
  sprite.userData.isLabel = true;
  sprite.userData.labelBase = { x: sprite.scale.x, y: sprite.scale.y };
  return sprite;
}

/**
 * Overview labels are billboards that draw through glass (readable
 * from outside). Inside the office that becomes x-ray nameplates
 * blocking the view, so walk mode shrinks them and restores depth
 * testing — signs hide behind walls like real signs.
 */
function applyLabelMode(world: THREE.Group, walk: boolean): void {
  world.traverse((obj) => {
    if (!obj.userData.isLabel) return;
    const sprite = obj as THREE.Sprite;
    const base = sprite.userData.labelBase as { x: number; y: number } | undefined;
    if (base) {
      const k = walk ? 0.52 : 1;
      sprite.scale.set(base.x * k, base.y * k, 1);
    }
    const material = sprite.material as THREE.SpriteMaterial;
    material.depthTest = walk;
    material.needsUpdate = true;
  });
}

function speechBubble(kind: 'working' | 'waiting' | 'error'): THREE.Group {
  const group = new THREE.Group();
  const bg = kind === 'error' ? '#d64541' : kind === 'waiting' ? '#e8a83e' : '#fffdf7';
  const canvas = document.createElement('canvas');
  canvas.width = 168;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgba(74,60,38,0.2)';
  ctx.beginPath();
  ctx.roundRect(8, 12, 152, 88, 40);
  ctx.fill();
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(8, 6, 152, 88, 40);
  ctx.fill();
  // tail
  ctx.beginPath();
  ctx.moveTo(46, 88);
  ctx.lineTo(30, 120);
  ctx.lineTo(78, 92);
  ctx.closePath();
  ctx.fill();
  if (kind !== 'working') {
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 58px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(kind === 'error' ? '!' : '?', 84, 52);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }),
  );
  sprite.scale.set(0.66, 0.5, 1);
  sprite.renderOrder = 31;
  group.add(sprite);
  if (kind === 'working') {
    const dots: THREE.Mesh[] = [];
    for (let i = 0; i < 3; i++) {
      const dot = sphere(0.045, '#4f772d', -0.14 + i * 0.14, 0.045, 0, { cast: false });
      dot.renderOrder = 32;
      dots.push(dot);
      group.add(dot);
    }
    group.userData.dots = dots;
  }
  return group;
}

/* ------------------------------------------------------------------ */
/* Plants, trees, furniture                                            */
/* ------------------------------------------------------------------ */

function makePlant(scale = 1, rawSeed = 0, potColor = '#b5654d'): THREE.Group {
  const seed = Math.abs(rawSeed);
  const plant = new THREE.Group();
  plant.add(cylinder(0.21, 0.155, 0.34, potColor, 0, 0.17, 0, { roughness: 0.7 }));
  plant.add(cylinder(0.225, 0.225, 0.07, mixColor(potColor, '#ffffff', 0.18), 0, 0.35, 0));
  plant.add(cylinder(0.19, 0.19, 0.03, '#4a3826', 0, 0.39, 0, { cast: false }));
  const leafCount = scale < 0.6 ? 6 : 8;
  for (let i = 0; i < leafCount; i++) {
    const angle = (i / leafCount) * Math.PI * 2 + seed * 0.7;
    const tilt = 0.45 + ((i * 37 + seed * 11) % 40) / 100;
    const len = 0.42 + ((i * 53 + seed * 7) % 30) / 100;
    const stem = cylinder(
      0.016,
      0.016,
      len,
      '#4a6b3a',
      Math.cos(angle) * len * 0.22,
      0.39 + len * 0.42,
      Math.sin(angle) * len * 0.22,
      { cast: false, rx: Math.sin(angle) * tilt, rz: -Math.cos(angle) * tilt },
    );
    plant.add(stem);
    const leaf = sphere(
      0.17,
      leafColor(i + seed),
      Math.cos(angle) * len * 0.48,
      0.42 + len * 0.88,
      Math.sin(angle) * len * 0.48,
      {
        sx: 0.72,
        sy: 0.3,
        sz: 1.45,
        flat: true,
        roughness: 0.95,
        cast: scale >= 0.9,
        rx: Math.sin(angle) * (tilt + 0.5),
        ry: -angle + Math.PI / 2,
        rz: -Math.cos(angle) * (tilt + 0.5),
      },
    );
    plant.add(leaf);
  }
  // upright centre leaves
  for (let i = 0; i < 2; i++) {
    const angle = seed + i * 2.1;
    plant.add(
      sphere(0.16, leafColor(i + 2 + seed), Math.cos(angle) * 0.07, 0.92 + i * 0.07, Math.sin(angle) * 0.07, {
        sx: 0.66,
        sy: 1.5,
        sz: 0.3,
        flat: true,
        rx: Math.sin(angle) * 0.35,
        rz: -Math.cos(angle) * 0.35,
      }),
    );
  }
  plant.scale.setScalar(scale);
  return plant;
}

function makeTree(scale = 1, rawSeed = 0): THREE.Group {
  const seed = Math.abs(rawSeed);
  const tree = new THREE.Group();
  tree.add(cylinder(0.09, 0.15, 0.95, '#7a5a3e', 0, 0.47, 0, { roughness: 1 }));
  for (const side of [-1, 1]) {
    tree.add(
      cylinder(0.045, 0.07, 0.62, '#7a5a3e', side * 0.22, 1.05, 0, {
        rz: side * -0.65,
        cast: false,
      }),
    );
  }
  const blobs: [number, number, number, number][] = [
    [0, 1.62, 0, 0.62],
    [-0.44, 1.34, 0.1, 0.44],
    [0.46, 1.4, -0.06, 0.47],
    [-0.2, 1.86, -0.22, 0.42],
    [0.26, 1.9, 0.2, 0.4],
    [0.02, 1.3, 0.42, 0.38],
  ];
  blobs.forEach(([x, y, z, r], i) => {
    tree.add(
      sphere(r, leafColor(i + seed), x, y, z, {
        sy: 0.88,
        flat: true,
        roughness: 1,
      }),
    );
  });
  // a few blossom / fruit dots
  for (let i = 0; i < 7; i++) {
    const angle = seed * 1.3 + i * 0.95;
    tree.add(
      sphere(
        0.05,
        i % 2 ? '#f2b8c6' : '#e8a83e',
        Math.cos(angle) * 0.58,
        1.45 + ((i * 29) % 50) / 100,
        Math.sin(angle) * 0.58,
        { cast: false },
      ),
    );
  }
  tree.scale.setScalar(scale);
  return tree;
}

function makeBush(scale = 1, rawSeed = 0): THREE.Group {
  const seed = Math.abs(rawSeed);
  const bush = new THREE.Group();
  const blobs: [number, number, number, number][] = [
    [0, 0.26, 0, 0.34],
    [-0.3, 0.2, 0.08, 0.25],
    [0.3, 0.22, -0.05, 0.27],
    [0.05, 0.42, 0.12, 0.24],
  ];
  blobs.forEach(([x, y, z, r], i) => {
    bush.add(
      sphere(r, leafColor(i + seed + 1), x, y, z, {
        sy: 0.82,
        flat: true,
        roughness: 1,
      }),
    );
  });
  for (let i = 0; i < 5; i++) {
    bush.add(
      sphere(
        0.04,
        ['#f2b8c6', '#ffe29a', '#ffffff'][i % 3],
        -0.35 + ((i * 41 + seed * 17) % 70) / 100,
        0.42 + ((i * 23) % 18) / 100,
        0.24 - ((i * 31) % 40) / 100,
        { cast: false },
      ),
    );
  }
  bush.scale.setScalar(scale);
  return bush;
}

function makeBookshelf(seed: number): THREE.Group {
  const shelf = new THREE.Group();
  const wood = '#9a7648';
  const darkWood = '#7d5f38';
  shelf.add(box(0.06, 1.42, 0.34, wood, -0.47, 0.71, 0));
  shelf.add(box(0.06, 1.42, 0.34, wood, 0.47, 0.71, 0));
  shelf.add(box(1.0, 0.06, 0.36, darkWood, 0, 1.44, 0));
  shelf.add(box(1.0, 0.08, 0.36, darkWood, 0, 0.04, 0));
  shelf.add(box(0.94, 1.4, 0.04, mixColor(wood, '#f3ead8', 0.35), 0, 0.72, -0.15, { cast: false }));
  for (let level = 0; level < 3; level++) {
    const baseY = 0.08 + level * 0.45;
    if (level > 0) shelf.add(box(0.9, 0.045, 0.32, wood, 0, baseY - 0.02, 0));
    let x = -0.4;
    let b = 0;
    while (x < 0.34) {
      const bw = 0.075 + ((seed * 13 + level * 29 + b * 37) % 45) / 1000;
      const bh = 0.27 + ((seed * 7 + level * 17 + b * 43) % 11) / 100;
      if (level === 1 && b === 4) {
        // horizontal stack instead of upright books
        for (let s = 0; s < 3; s++) {
          shelf.add(
            box(
              0.26,
              0.05,
              0.2,
              BOOK_COLORS[(seed + s * 3) % BOOK_COLORS.length],
              x + 0.13,
              baseY + 0.03 + s * 0.055,
              0.01,
              { cast: false, ry: (s - 1) * 0.08 },
            ),
          );
        }
        x += 0.3;
        b++;
        continue;
      }
      const lean = b === 6 ? 0.16 : 0;
      shelf.add(
        box(
          bw,
          bh,
          0.21,
          BOOK_COLORS[(seed + level * 4 + b) % BOOK_COLORS.length],
          x + bw / 2,
          baseY + bh / 2,
          0.01,
          { cast: false, rz: lean, roughness: 0.75 },
        ),
      );
      x += bw + 0.014;
      b++;
    }
  }
  const topPlant = makePlant(0.42, seed + 3, '#7d8f74');
  topPlant.position.set(-0.28, 1.47, 0);
  shelf.add(topPlant);
  shelf.add(box(0.3, 0.2, 0.24, '#c9a86a', 0.24, 1.57, 0, { roughness: 0.7 }));
  return shelf;
}

function makeWhiteboard(color: string, seed: number): THREE.Group {
  const board = new THREE.Group();
  board.add(box(1.3, 0.92, 0.05, '#b9c4bd', 0, 0, 0, { roughness: 0.4, metalness: 0.25 }));
  board.add(texturedPlane(1.2, 0.82, whiteboardTexture(color, seed), 0, 0, 0.032));
  board.add(box(1.1, 0.045, 0.09, '#9db2a4', 0, -0.5, 0.05));
  const markerColors = ['#c0392b', '#2e6f8e', '#31572c'];
  markerColors.forEach((c, i) => {
    board.add(
      cylinder(0.018, 0.018, 0.14, c, -0.3 + i * 0.22, -0.465, 0.06, {
        rz: Math.PI / 2,
        cast: false,
      }),
    );
  });
  for (const side of [-1, 1]) {
    board.add(box(0.05, 0.62, 0.05, '#8a968e', side * 0.52, -0.8, -0.02, { metalness: 0.3 }));
    board.add(box(0.3, 0.04, 0.34, '#8a968e', side * 0.52, -1.1, 0.02));
  }
  return board;
}

function makeSofa(width: number, color: string): THREE.Group {
  const sofa = new THREE.Group();
  const cushion = mixColor(color, '#ffffff', 0.16);
  sofa.add(box(width, 0.34, 0.58, color, 0, 0.3, 0, { roughness: 1 }));
  sofa.add(box(width, 0.55, 0.16, color, 0, 0.62, 0.24, { roughness: 1, rx: 0.1 }));
  for (const side of [-1, 1]) {
    sofa.add(
      box(0.16, 0.3, 0.58, mixColor(color, '#2f3a2e', 0.12), side * (width / 2 - 0.08), 0.56, 0, {
        roughness: 1,
      }),
    );
    sofa.add(cylinder(0.03, 0.03, 0.14, '#6b4f35', side * (width / 2 - 0.14), 0.07, 0.2));
    sofa.add(cylinder(0.03, 0.03, 0.14, '#6b4f35', side * (width / 2 - 0.14), 0.07, -0.2));
  }
  const seats = Math.max(1, Math.round(width / 0.62));
  for (let i = 0; i < seats; i++) {
    const x = seats === 1 ? 0 : -width / 2 + 0.42 + i * ((width - 0.84) / (seats - 1));
    sofa.add(box(0.56, 0.13, 0.48, cushion, x, 0.5, -0.02, { roughness: 1 }));
    sofa.add(box(0.5, 0.42, 0.11, cushion, x, 0.72, 0.17, { roughness: 1, rx: 0.16 }));
  }
  // throw pillow
  sofa.add(box(0.3, 0.3, 0.1, '#e8c26a', -width / 2 + 0.34, 0.66, 0.08, { rz: 0.28, roughness: 1 }));
  return sofa;
}

function makePendant(ceilingY: number, shadeColor: string): THREE.Group {
  const pendant = new THREE.Group();
  const shadeY = 2.32;
  const cordH = Math.max(0.3, ceilingY - shadeY);
  pendant.add(cylinder(0.014, 0.014, cordH, '#3c4650', 0, shadeY + cordH / 2 + 0.08, 0, { cast: false }));
  pendant.add(cylinder(0.07, 0.09, 0.05, '#3c4650', 0, ceilingY + 0.02, 0, { cast: false }));
  // dome shade: squashed hemisphere + rim
  const dome = sphere(0.27, shadeColor, 0, shadeY + 0.05, 0, {
    sy: 0.72,
    roughness: 0.45,
    emissive: mixColor(shadeColor, '#000000', 0.55),
  });
  pendant.add(dome);
  pendant.add(cylinder(0.27, 0.285, 0.05, mixColor(shadeColor, '#e8c26a', 0.35), 0, shadeY - 0.06, 0));
  pendant.add(
    sphere(0.075, '#ffe9a8', 0, shadeY - 0.13, 0, {
      cast: false,
      emissive: '#ffca6a',
      emissiveIntensity: 1.6,
      roughness: 0.3,
    }),
  );
  const glow = glowSprite('#ffd98a', 1.25, 0.34);
  glow.position.set(0, shadeY - 0.16, 0);
  pendant.add(glow);
  return pendant;
}

/* ------------------------------------------------------------------ */
/* Employee character + desk                                           */
/* ------------------------------------------------------------------ */

function buildHair(style: number, color: string): THREE.Group {
  const hair = new THREE.Group();
  const cap = sphere(0.265, color, 0, 0.045, 0.028, { sy: 0.92, sz: 1.02, roughness: 0.95 });
  hair.add(cap);
  if (style === 1) {
    // bun
    hair.add(sphere(0.13, color, 0, 0.24, 0.17, { roughness: 0.95 }));
    hair.add(sphere(0.05, '#e8c26a', 0, 0.3, 0.22, { cast: false }));
  } else if (style === 2) {
    // long hair down the back
    hair.add(capsule(0.2, 0.34, color, 0, -0.3, 0.17, { roughness: 0.95 }));
    hair.add(box(0.1, 0.42, 0.09, color, -0.23, -0.24, 0.05, { roughness: 0.95 }));
    hair.add(box(0.1, 0.42, 0.09, color, 0.23, -0.24, 0.05, { roughness: 0.95 }));
  } else if (style === 3) {
    // spiky tufts
    for (let i = 0; i < 5; i++) {
      const angle = (i / 5) * Math.PI * 1.5 - Math.PI * 0.75;
      hair.add(
        cone(0.085, 0.24, color, Math.sin(angle) * 0.15, 0.27, Math.cos(angle) * 0.1 + 0.03, {
          rz: -Math.sin(angle) * 0.55,
          rx: Math.cos(angle) * 0.3,
          flat: true,
        }),
      );
    }
  } else if (style === 4) {
    // bob with fringe
    hair.add(sphere(0.28, color, 0, -0.06, 0.07, { sy: 1.05, roughness: 0.95 }));
    hair.add(box(0.4, 0.13, 0.08, color, 0, 0.13, -0.21, { roughness: 0.95 }));
  } else if (style === 5) {
    // side sweep + headband
    const band = new THREE.Mesh(
      sharedGeo('torus-band', () => new THREE.TorusGeometry(0.255, 0.032, 10, 28)),
      mat('#d08c9e', { roughness: 0.7 }),
    );
    band.rotation.x = Math.PI / 2 - 0.35;
    band.position.y = 0.07;
    band.castShadow = true;
    hair.add(band);
    hair.add(sphere(0.16, color, 0.13, 0.16, -0.1, { sy: 0.6, roughness: 0.95 }));
  }
  // style 0: plain cap with a little cowlick
  if (style === 0) {
    hair.add(cone(0.06, 0.17, color, 0.07, 0.3, 0.02, { rz: -0.5, flat: true }));
  }
  return hair;
}

function buildArm(side: -1 | 1, shirt: string, skin: string): THREE.Group {
  const arm = new THREE.Group();
  arm.position.set(side * 0.27, 1.13, 0.0);
  // sleeve / upper arm pointing down the group's -Y
  arm.add(capsule(0.095, 0.2, shirt, side * 0.015, -0.15, 0));
  const forearm = new THREE.Group();
  forearm.position.set(0, -0.31, 0);
  forearm.rotation.x = 0.62;
  forearm.add(cylinder(0.082, 0.082, 0.09, mixColor(shirt, '#ffffff', 0.25), 0, -0.03, 0));
  forearm.add(capsule(0.068, 0.17, skin, 0, -0.16, 0));
  forearm.add(sphere(0.075, skin, 0, -0.33, 0, { sy: 0.72, sz: 1.25 }));
  arm.add(forearm);
  arm.rotation.x = 0.72;
  arm.rotation.z = side * 0.14;
  arm.userData.baseX = 0.72;
  return arm;
}

function buildWalker(shirt: string, seed: number): THREE.Group {
  const skin = SKIN_TONES[seed % SKIN_TONES.length];
  const pants = PANTS_COLORS[(seed >> 2) % PANTS_COLORS.length];
  const g = new THREE.Group();
  for (const side of [-1, 1] as const) {
    const leg = new THREE.Group();
    leg.position.set(side * 0.13, 0.82, 0);
    leg.add(capsule(0.09, 0.5, pants, 0, -0.36, 0));
    leg.add(box(0.13, 0.08, 0.27, '#f2ede2', 0, -0.78, -0.05));
    g.add(leg);
    g.userData[side < 0 ? 'legL' : 'legR'] = leg;
  }
  g.add(sphere(0.22, pants, 0, 0.88, 0, { sy: 0.78 }));
  const torso = capsule(0.225, 0.32, shirt, 0, 1.24, 0, { roughness: 0.9 });
  g.add(torso);
  g.add(sphere(0.24, shirt, 0, 1.45, 0, { sx: 1.18, sy: 0.72, roughness: 0.9 }));
  for (const side of [-1, 1] as const) {
    const arm = buildArm(side, shirt, skin);
    arm.position.y = 1.45;
    arm.rotation.x = 0;
    const forearm = arm.children[1] as THREE.Group;
    forearm.rotation.x = 0.25;
    g.add(arm);
    g.userData[side < 0 ? 'armL' : 'armR'] = arm;
  }
  const head = new THREE.Group();
  head.position.set(0, 1.79, 0);
  head.add(cylinder(0.075, 0.085, 0.14, skin, 0, -0.24, 0));
  head.add(sphere(0.255, skin, 0, 0, 0, { sy: 0.96, roughness: 0.65 }));
  head.add(buildHair(seed % 6, HAIR_COLORS[(seed >> 3) % HAIR_COLORS.length]));
  g.add(head);
  // coffee cup in hand
  g.add(cylinder(0.05, 0.042, 0.11, '#ffffff', 0.34, 0.82, -0.12, { cast: false }));
  return g;
}

function buildMonitor(
  variant: number,
  status: Employee['status'],
  x: number,
  ry: number,
  live?: LiveScreen,
): THREE.Group {
  const monitor = new THREE.Group();
  monitor.position.set(x, 0, -0.26);
  monitor.rotation.y = ry;
  monitor.add(box(0.3, 0.035, 0.22, '#3c4650', 0, 0.675, 0.02));
  monitor.add(box(0.07, 0.3, 0.05, '#3c4650', 0, 0.83, -0.03));
  const frame = box(0.72, 0.47, 0.045, '#26313b', 0, 1.08, 0, { roughness: 0.4 });
  frame.rotation.x = -0.05;
  monitor.add(frame);
  const screen = texturedPlane(
    0.65,
    0.4,
    live ? live.texture : screenTexture(variant, status),
    0,
    1.08,
    0.026,
    {
      basic: true,
    },
  );
  screen.rotation.x = -0.05;
  monitor.add(screen);
  // webcam dot
  monitor.add(sphere(0.016, '#7fa8c9', 0, 1.335, 0.02, { cast: false }));
  return monitor;
}

function buildEmployee(
  employee: Employee,
  selected: boolean,
  opts: { detail?: boolean; screen?: ScreenContent } = {},
): THREE.Group {
  const group = new THREE.Group();
  const seed = hashOf(employee.id + employee.name);
  const skin = SKIN_TONES[seed % SKIN_TONES.length];
  const hairColor = HAIR_COLORS[(seed >> 3) % HAIR_COLORS.length];
  const hairStyle = (seed >> 5) % 6;
  const shirt = employee.color;
  const pants = PANTS_COLORS[(seed >> 7) % PANTS_COLORS.length];
  const chairColor =
    THEME.furniture === 'minimal'
      ? '#d8d8d2'
      : THEME.furniture === 'modern'
        ? ['#3c4650', '#5f6b7a', '#2e6f8e', '#7c5cff'][(seed >> 9) % 4]
        : CHAIR_COLORS[(seed >> 9) % CHAIR_COLORS.length];
  const deskTop =
    THEME.furniture === 'minimal' ? '#f2f0ea' : THEME.furniture === 'modern' ? '#4a5568' : '#c49a68';
  const deskSide =
    THEME.furniture === 'minimal' ? '#d8d4c8' : THEME.furniture === 'modern' ? '#2f3742' : '#8a6f4d';
  const mugColor = BOOK_COLORS[(seed >> 11) % BOOK_COLORS.length];

  /* Desk */
  group.add(box(1.74, 0.09, 0.8, deskTop, 0, 0.645, 0, { roughness: 0.65 }));
  group.add(box(1.74, 0.035, 0.8, '#a87f52', 0, 0.585, 0));
  for (const side of [-1, 1]) {
    group.add(box(0.07, 0.58, 0.68, deskSide, side * 0.8, 0.29, 0));
  }
  group.add(box(1.5, 0.16, 0.04, '#9a7a54', 0, 0.46, -0.34, { cast: false }));
  // drawer unit on one side
  const drawerSide = seed % 2 === 0 ? 1 : -1;
  group.add(box(0.42, 0.5, 0.62, '#e8dfca', drawerSide * 0.55, 0.3, 0.02));
  for (let i = 0; i < 2; i++) {
    group.add(box(0.36, 0.03, 0.03, '#8a6f4d', drawerSide * 0.55, 0.42 - i * 0.22, 0.345, { cast: false }));
  }

  const liveScreen = opts.screen ? makeLiveScreen(opts.screen, employee.name) : undefined;
  group.add(buildMonitor(seed, employee.status, -0.36, 0.3, liveScreen));
  group.add(buildMonitor(seed + 1, employee.status, 0.37, -0.3, liveScreen));
  if (liveScreen) group.userData.liveScreen = liveScreen;

  /* Desktop props */
  const keyboard = box(0.68, 0.035, 0.25, '#ddd3bc', 0, 0.71, 0.16, { ry: ((seed % 5) - 2) * 0.02 });
  group.add(keyboard);
  group.add(
    texturedPlane(0.66, 0.23, keyboardTexture(), 0, 0.732, 0.16, {
      rx: -Math.PI / 2,
      ry: 0,
      cast: false,
      receive: false,
    }),
  );
  group.add(sphere(0.055, '#4a5568', 0.48, 0.72, 0.18, { sy: 0.55, sz: 1.5, roughness: 0.4 }));
  // mug with handle + coffee
  const mug = new THREE.Group();
  mug.position.set(-0.62, 0.69, 0.14);
  mug.add(cylinder(0.06, 0.052, 0.12, mugColor, 0, 0.06, 0, { roughness: 0.45 }));
  mug.add(cylinder(0.052, 0.052, 0.012, '#5a3a26', 0, 0.118, 0, { cast: false }));
  const handle = new THREE.Mesh(
    sharedGeo('torus-handle', () => new THREE.TorusGeometry(0.042, 0.013, 8, 18)),
    mat(mugColor, { roughness: 0.45 }),
  );
  handle.position.set(-0.065, 0.06, 0);
  mug.add(handle);
  group.add(mug);
  // notebook + pencil
  group.add(
    box(0.3, 0.025, 0.4, mixColor(shirt, '#ffffff', 0.55), -0.58, 0.705, -0.08, {
      ry: 0.22,
      cast: false,
    }),
  );
  group.add(
    cylinder(0.012, 0.012, 0.24, '#e0a526', -0.5, 0.73, -0.02, {
      rz: Math.PI / 2,
      ry: 0.5,
      cast: false,
    }),
  );
  // desk lamp on most desks, tiny plant on the rest
  if (seed % 3 !== 0) {
    const lampX = drawerSide * -0.72;
    group.add(cylinder(0.09, 0.11, 0.035, '#3c4650', lampX, 0.71, -0.24));
    group.add(
      cylinder(0.02, 0.02, 0.52, '#3c4650', lampX * 0.96, 0.96, -0.2, {
        rz: drawerSide * 0.28,
        rx: -0.18,
      }),
    );
    group.add(
      cone(0.13, 0.17, '#e8a83e', lampX * 0.82, 1.24, -0.13, {
        rx: 0.5,
        roughness: 0.45,
        emissive: '#8a5c14',
        emissiveIntensity: 0.7,
      }),
    );
    const lampGlow = glowSprite('#ffd98a', 0.55, 0.4);
    lampGlow.position.set(lampX * 0.82, 1.18, -0.08);
    group.add(lampGlow);
  } else {
    const deskPlant = makePlant(0.34, seed, '#7d8f74');
    deskPlant.position.set(0.7, 0.69, -0.22);
    group.add(deskPlant);
  }

  /* Chair */
  const chair = new THREE.Group();
  chair.position.set(0, 0, 0.82);
  chair.add(box(0.6, 0.1, 0.57, chairColor, 0, 0.47, 0, { roughness: 1 }));
  chair.add(box(0.58, 0.74, 0.1, chairColor, 0, 0.94, 0.3, { roughness: 1, rx: 0.1 }));
  chair.add(
    box(0.34, 0.16, 0.09, mixColor(chairColor, '#ffffff', 0.18), 0, 1.36, 0.34, {
      roughness: 1,
      rx: 0.1,
    }),
  );
  for (const side of [-1, 1]) {
    chair.add(box(0.07, 0.05, 0.4, '#4a5568', side * 0.35, 0.72, 0.02));
    chair.add(box(0.05, 0.22, 0.05, '#4a5568', side * 0.35, 0.59, 0.16));
  }
  chair.add(cylinder(0.045, 0.045, 0.4, '#6b7684', 0, 0.24, 0.04, { metalness: 0.5, roughness: 0.35 }));
  chair.add(cylinder(0.36, 0.4, 0.05, '#4a5568', 0, 0.045, 0.04));
  for (let i = 0; i < 5; i++) {
    const angle = (i / 5) * Math.PI * 2 + 0.4;
    chair.add(
      sphere(0.045, '#333c46', Math.cos(angle) * 0.37, 0.045, 0.04 + Math.sin(angle) * 0.37, { cast: false }),
    );
  }
  group.add(chair);

  /* Person (seated, facing the monitors at -Z) */
  const person = new THREE.Group();
  person.position.set(0, 0, 0.78);
  // legs: thighs forward, shins down, shoes
  for (const side of [-1, 1]) {
    person.add(capsule(0.105, 0.26, pants, side * 0.15, 0.52, -0.2, { rx: Math.PI / 2 - 0.12 }));
    person.add(capsule(0.085, 0.26, pants, side * 0.15, 0.27, -0.4));
    person.add(box(0.13, 0.08, 0.27, '#f2ede2', side * 0.15, 0.045, -0.47, { roughness: 0.6 }));
    person.add(box(0.135, 0.035, 0.28, mugColor, side * 0.15, 0.018, -0.47, { cast: false }));
  }
  // torso: hips + shirt capsule + shoulders
  person.add(sphere(0.23, pants, 0, 0.56, 0.02, { sy: 0.78 }));
  const torso = capsule(0.225, 0.3, shirt, 0, 0.92, 0.01, { roughness: 0.9 });
  torso.rotation.x = 0.07;
  person.add(torso);
  person.add(sphere(0.24, shirt, 0, 1.13, 0, { sx: 1.18, sy: 0.72, roughness: 0.9 }));
  // collar
  person.add(cylinder(0.11, 0.13, 0.07, mixColor(shirt, '#ffffff', 0.35), 0, 1.24, -0.01));
  const armL = buildArm(-1, shirt, skin);
  const armR = buildArm(1, shirt, skin);
  person.add(armL);
  person.add(armR);
  // head group (animated nod / shake)
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 1.47, -0.01);
  headGroup.add(cylinder(0.075, 0.085, 0.14, skin, 0, -0.24, 0));
  headGroup.add(sphere(0.255, skin, 0, 0, 0, { sy: 0.96, roughness: 0.65 }));
  for (const side of [-1, 1]) {
    headGroup.add(sphere(0.055, skin, side * 0.25, -0.02, 0, { cast: false }));
    // eyes + blush on the monitor-facing side (visible when orbiting round)
    headGroup.add(sphere(0.028, '#2e2622', side * 0.09, 0.015, -0.238, { cast: false, sz: 0.5 }));
    headGroup.add(
      sphere(0.045, '#f0a8a0', side * 0.155, -0.07, -0.2, {
        cast: false,
        sy: 0.6,
        sz: 0.35,
        opacity: 0.75,
      }),
    );
  }
  const smile = new THREE.Mesh(
    sharedGeo('torus-smile', () => new THREE.TorusGeometry(0.062, 0.013, 8, 20, Math.PI)),
    mat('#9a5a48', { roughness: 0.6 }),
  );
  smile.position.set(0, -0.075, -0.235);
  smile.rotation.z = Math.PI;
  headGroup.add(smile);
  headGroup.add(buildHair(hairStyle, hairColor));
  // headset for some employees
  if (seed % 4 === 1) {
    const band = new THREE.Mesh(
      sharedGeo('torus-headset', () => new THREE.TorusGeometry(0.27, 0.022, 8, 28, Math.PI)),
      mat('#3c4650', { roughness: 0.5 }),
    );
    band.position.y = 0.03;
    band.rotation.z = 0;
    headGroup.add(band);
    headGroup.add(cylinder(0.075, 0.075, 0.05, '#3c4650', -0.26, -0.02, 0, { rz: Math.PI / 2 }));
    headGroup.add(cylinder(0.075, 0.075, 0.05, '#3c4650', 0.26, -0.02, 0, { rz: Math.PI / 2 }));
    headGroup.add(
      cylinder(0.014, 0.014, 0.24, '#3c4650', 0.24, -0.14, -0.1, {
        rx: 0.9,
        cast: false,
      }),
    );
    headGroup.add(sphere(0.032, '#e0a526', 0.24, -0.19, -0.21, { cast: false }));
  }
  person.add(headGroup);
  group.add(person);

  /* Status rings, bubble, name label */
  const ringY = 0.035;
  if (employee.status === 'working' || employee.status === 'error') {
    const ringColor = STATUS_COLOR[employee.status];
    const glowDisc = new THREE.Mesh(
      sharedGeo('disc', () => new THREE.CircleGeometry(0.85, 40)),
      new THREE.MeshBasicMaterial({
        color: ringColor,
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    glowDisc.rotation.x = -Math.PI / 2;
    glowDisc.position.set(0, ringY, 0.55);
    glowDisc.renderOrder = 2;
    group.add(glowDisc);
    const ring = new THREE.Mesh(
      sharedGeo('ring-status', () => new THREE.RingGeometry(0.78, 0.88, 48)),
      new THREE.MeshBasicMaterial({
        color: ringColor,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, ringY + 0.005, 0.55);
    ring.renderOrder = 3;
    group.add(ring);
    group.userData.statusRing = ring;
    group.userData.statusGlow = glowDisc;
  }
  if (employee.status === 'waiting') {
    for (let i = 0; i < 3; i++) {
      const arc = new THREE.Mesh(
        sharedGeo('ring-arc', () => new THREE.RingGeometry(0.78, 0.87, 24, 1, 0, Math.PI * 0.45)),
        new THREE.MeshBasicMaterial({
          color: STATUS_COLOR.waiting,
          transparent: true,
          opacity: 0.8,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      arc.rotation.x = -Math.PI / 2;
      arc.rotation.z = (i / 3) * Math.PI * 2;
      arc.position.set(0, ringY, 0.55);
      arc.renderOrder = 3;
      group.add(arc);
    }
  }
  if (selected || employee.isLead) {
    const ring = new THREE.Mesh(
      sharedGeo('ring-selected', () => new THREE.RingGeometry(0.96, 1.06, 48)),
      new THREE.MeshBasicMaterial({
        color: selected ? '#e8a83e' : '#c9a86a',
        transparent: true,
        opacity: selected ? 0.95 : 0.5,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, ringY + 0.01, 0.5);
    ring.renderOrder = 4;
    group.add(ring);
    if (selected) group.userData.selectedRing = ring;
  }

  const showTask =
    opts.detail &&
    opts.screen &&
    (opts.screen.kind === 'working' || opts.screen.kind === 'confidential' || opts.screen.kind === 'waiting');
  if (employee.status !== 'idle' && !showTask) {
    const bubble = speechBubble(employee.status);
    bubble.position.set(0.58, 1.86, 0.62);
    group.add(bubble);
    group.userData.bubble = bubble;
  }
  const label = labelSprite(
    employee.isLead ? `★ ${employee.name}` : employee.name,
    opts.detail ? 1.42 : 1.04,
    'rgba(255,253,247,0.96)',
    '#2f3a2e',
    STATUS_COLOR[employee.status],
  );
  label.position.set(0, opts.detail ? 2.3 : 2.2, 0.72);
  group.add(label);
  if (showTask) {
    const rawTitle = opts.screen!.headline;
    const title = rawTitle.length > 16 ? `${rawTitle.slice(0, 16)}…` : rawTitle;
    const pill = labelSprite(title, 0.98, 'rgba(63,107,79,0.96)', '#ffffff');
    pill.position.set(0, 2.78, 0.72);
    group.add(pill);
    group.userData.bubble = pill;
    group.userData.bubbleBaseY = 2.78;
  }

  group.userData.employeeId = employee.id;
  group.userData.person = person;
  group.userData.head = headGroup;
  group.userData.armL = armL;
  group.userData.armR = armR;
  group.userData.status = employee.status;
  group.userData.phase = (seed % 628) / 100;
  group.userData.variant = seed % 4;
  return group;
}

/* ------------------------------------------------------------------ */
/* Department pod                                                      */
/* ------------------------------------------------------------------ */

function buildPod(
  department: Department,
  employees: Employee[],
  selectedId: string | null,
  ceilingY: number,
  detail = false,
  screens: Map<string, ScreenContent> = new Map(),
): THREE.Group {
  const pod = new THREE.Group();
  const seed = hashOf(department.id);
  const n = Math.max(1, employees.length);
  const cols = n <= 2 ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const w = cols * 2.08 + 1.0;
  const d = rows * 2.18 + 1.85;

  /* Rug with woven border */
  pod.add(
    box(w, 0.05, d, mixColor(department.color, '#2f3a2e', 0.25), 0, 0.025, 0, {
      cast: false,
    }),
  );
  const rug = texturedPlane(w - 0.04, d - 0.04, rugTexture(department.color), 0, 0.056, 0, {
    rx: -Math.PI / 2,
  });
  rug.receiveShadow = true;
  pod.add(rug);

  /* Glass partitions with frames (back + partial sides, front open) */
  const glassMat = new THREE.MeshStandardMaterial({
    color: THEME.glassTint,
    transparent: true,
    opacity: 0.17,
    roughness: 0.12,
    metalness: 0.05,
    depthWrite: false,
  });
  glassMat.userData.shared = false;
  const frameColor = THEME.furniture === 'modern' ? '#3c4650' : '#f4efe2';
  const railColor = mixColor(department.color, '#2f3a2e', 0.2);
  const glassH = 1.78;
  const addGlassWall = (length: number, x: number, z: number, ry: number) => {
    const wall = new THREE.Group();
    wall.position.set(x, 0, z);
    wall.rotation.y = ry;
    const pane = new THREE.Mesh(new THREE.BoxGeometry(length, glassH, 0.035), glassMat);
    pane.position.y = glassH / 2 + 0.06;
    pane.renderOrder = 6;
    wall.add(pane);
    // frosted stripe
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(length, 0.3, 0.04),
      mat('#ffffff', { opacity: 0.32, roughness: 0.6 }),
    );
    stripe.castShadow = false;
    stripe.position.y = 1.02;
    stripe.renderOrder = 7;
    wall.add(stripe);
    wall.add(box(length, 0.09, 0.09, railColor, 0, glassH + 0.1, 0));
    wall.add(box(length, 0.09, 0.09, frameColor, 0, 0.07, 0));
    const posts = Math.max(2, Math.round(length / 1.7));
    for (let i = 0; i <= posts; i++) {
      wall.add(
        box(
          0.07,
          glassH + 0.12,
          0.08,
          frameColor,
          -length / 2 + (i / posts) * length,
          (glassH + 0.12) / 2,
          0,
        ),
      );
    }
    pod.add(wall);
  };
  addGlassWall(w, 0, -d / 2 + 0.05, 0);
  addGlassWall(d * 0.72, -w / 2 + 0.05, -d / 2 + d * 0.36, Math.PI / 2);
  addGlassWall(d * 0.72, w / 2 - 0.05, -d / 2 + d * 0.36, Math.PI / 2);

  /* Bookshelf + whiteboard along the back */
  const shelf = makeBookshelf(seed);
  shelf.position.set(w / 2 - 0.68, 0.05, -d / 2 + 0.34);
  pod.add(shelf);
  const board = makeWhiteboard(department.color, seed);
  board.position.set(-w / 2 + 0.88, 1.18, -d / 2 + 0.3);
  board.rotation.y = 0.05;
  pod.add(board);

  /* Pendant lights */
  const pendantXs = w > 3.6 ? [-w / 4, w / 4] : [0];
  for (const lx of pendantXs) {
    const pendant = makePendant(ceilingY, mixColor(department.color, '#31572c', 0.45));
    pendant.position.set(lx, 0, 0.1);
    pod.add(pendant);
  }

  /* Plants + sofa */
  if (THEME.plantDensity > 0) {
    const plant = makePlant(1.05, seed, '#b5654d');
    plant.position.set(w / 2 - 0.42, 0.05, d / 2 - 0.45);
    pod.add(plant);
  }
  if (THEME.plantDensity > 1) {
    const plant2 = makePlant(0.8, seed + 5, '#7d8f74');
    plant2.position.set(-w / 2 + 0.4, 0.05, d / 2 - 0.42);
    pod.add(plant2);
    const plant3 = makePlant(0.65, seed + 9, '#c9a86a');
    plant3.position.set(w / 2 - 0.45, 0.05, -d / 2 + 0.5);
    pod.add(plant3);
  }
  if (rows === 1 && employees.length >= 2) {
    const sofa = makeSofa(1.55, mixColor(department.color, '#8a9a7d', 0.45));
    sofa.position.set(-w / 2 + 1.25, 0.05, d / 2 - 0.48);
    sofa.rotation.y = Math.PI;
    pod.add(sofa);
  }

  /* Department sign */
  const signBg = `#${new THREE.Color(department.color).multiplyScalar(0.62).getHexString()}`;
  const sign = labelSprite(department.name, 1.62, signBg, '#ffffff');
  sign.position.set(0, 2.86, -d / 2 + 0.55);
  pod.add(sign);

  employees.forEach((employee, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const desk = buildEmployee(employee, employee.id === selectedId, {
      detail,
      screen: screens.get(employee.id),
    });
    desk.position.set(-((cols - 1) * 2.08) / 2 + col * 2.08, 0.05, -d / 2 + 1.72 + row * 2.18);
    pod.add(desk);
  });
  pod.userData.size = { w, d };
  return pod;
}

/* ------------------------------------------------------------------ */
/* Scene component                                                     */
/* ------------------------------------------------------------------ */

interface Orbit {
  azimuth: number;
  polar: number;
  distance: number;
  targetX: number;
  targetY: number;
}
interface SceneRefs {
  world: THREE.Group;
  people: THREE.Group[];
  /** #105: world-space seat circles, computed once per world build. */
  seats: Array<{ id: string; x: number; z: number; radius: number }>;
  orbit: Orbit;
  placeCamera: () => void;
  framedFloor: number | 'all' | null;
  /** Signature of the world currently built; unchanged = skip rebuild. */
  builtSignature: string | null;
  aspect: number;
  elevatorCabin: THREE.Object3D | null;
  elevatorGlow: THREE.Object3D | null;
  walkers: THREE.Group[];
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  hemi: THREE.HemisphereLight;
  sun: THREE.DirectionalLight;
  fill: THREE.DirectionalLight;
  elevatorTop: number;
  clouds: THREE.Object3D[];
  /** Cinematic camera goal; animate loop eases orbit toward it. */
  camGoal: { distance: number; polar: number; targetY: number } | null;
  reducedMotion: boolean;
  /** Wake the render loop (set by the mount effect). Needed because the
   * loop pauses off-screen / in a hidden tab and renders on demand only
   * under prefers-reduced-motion. */
  requestRender: () => void;
  camera: THREE.PerspectiveCamera;
  /** Live desk monitors in the built world, refreshed ≤2fps. */
  screens: LiveScreen[];
  /** First-person walk state; active only in walk-inside mode. */
  walk: {
    active: boolean;
    x: number;
    z: number;
    yaw: number;
    pitch: number;
    keys: Set<string>;
    joy: { x: number; y: number };
    nearId: string | null;
  };
}

function disposeGroup(group: THREE.Object3D) {
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && !mesh.geometry.userData.shared) mesh.geometry.dispose();
    const material = mesh.material as
      (THREE.Material & { map?: THREE.Texture }) | THREE.Material[] | undefined;
    const disposeMat = (m: THREE.Material & { map?: THREE.Texture }) => {
      if (m.userData.shared) return;
      if (m.map && !m.map.userData.shared) m.map.dispose();
      m.dispose();
    };
    if (Array.isArray(material)) material.forEach(disposeMat);
    else if (material) disposeMat(material);
  });
}

/**
 * The renderer/scene/camera are created once. State pushes (WebSocket or
 * fallback poll) only rebuild the world group, so the user's camera orbit
 * survives every refresh. Switching floors reframes intentionally.
 */
export default function Office3D({
  state,
  floor,
  selectedId,
  onSelect,
  walk = false,
  locale = 'en',
  walkLabels,
  floors = [],
  onWalkFloor,
  onExitWalk,
  dark = false,
}: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef(onSelect);
  useEffect(() => {
    selectRef.current = onSelect;
  }, [onSelect]);
  const exitWalkRef = useRef(onExitWalk);
  useEffect(() => {
    exitWalkRef.current = onExitWalk;
  }, [onExitWalk]);
  const sceneRef = useRef<SceneRefs | null>(null);
  // #106: walk effect must re-run once the scene exists (it is declared
  // before the scene-creation effect).
  const [sceneReady, setSceneReady] = useState(false);
  const [nearId, setNearId] = useState<string | null>(null);
  const nearIdRef = useRef<string | null>(null);
  const [joyKnob, setJoyKnob] = useState({ x: 0, y: 0 });
  const coarsePointer = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

  // Enter/leave walk mode: reset to the front of the floor at eye
  // height, widen the lens a little, restore the orbit camera after.
  const wasWalkRef = useRef(false);
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;
    refs.walk.active = walk;
    if (walk && !wasWalkRef.current) {
      refs.walk.x = 3.4;
      refs.walk.z = 4.55;
      refs.walk.yaw = 0.45;
      refs.walk.pitch = -0.12;
      refs.walk.keys.clear();
      refs.walk.joy = { x: 0, y: 0 };
      refs.camGoal = null;
      refs.camera.fov = 64;
      refs.camera.updateProjectionMatrix();
      mountRef.current?.scrollIntoView({ behavior: refs.reducedMotion ? 'auto' : 'smooth', block: 'center' });
    }
    if (!walk && wasWalkRef.current) {
      refs.walk.keys.clear();
      refs.walk.joy = { x: 0, y: 0 };
      refs.camera.fov = 42;
      refs.camera.updateProjectionMatrix();
      refs.placeCamera();
    }
    wasWalkRef.current = walk;
    applyLabelMode(refs.world, walk);
    refs.requestRender();
  }, [walk, sceneReady]);

  // Keyboard walking. Ignored while typing in a form; Esc leaves.
  useEffect(() => {
    if (!walk) return;
    const typing = () => {
      const el = document.activeElement as HTMLElement | null;
      return Boolean(
        el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'SELECT' ||
          el.isContentEditable),
      );
    };
    const down = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        exitWalkRef.current?.();
        return;
      }
      if (typing()) return;
      const refs = sceneRef.current;
      if (!refs) return;
      const key = e.key.toLowerCase();
      if (key === 'e' && refs.walk.nearId) {
        selectRef.current(refs.walk.nearId);
        return;
      }
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'shift'].includes(key)) {
        e.preventDefault();
        refs.walk.keys.add(key);
        refs.requestRender();
      }
    };
    const up = (e: KeyboardEvent) => {
      sceneRef.current?.walk.keys.delete(e.key.toLowerCase());
    };
    const blur = () => sceneRef.current?.walk.keys.clear();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      blur();
    };
  }, [walk]);

  // Create renderer/scene/camera/listeners exactly once.
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog('#f6e8d2', 48, 115);
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 220);
    const hemi = new THREE.HemisphereLight('#fff6e6', '#b7a284', 0.95);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight('#ffedd0', 2.0);
    sun.position.set(13, 21, 10);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -16;
    sun.shadow.camera.right = 16;
    sun.shadow.camera.top = 16;
    sun.shadow.camera.bottom = -16;
    sun.shadow.camera.far = 60;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    scene.add(sun);
    const fill = new THREE.DirectionalLight('#cfe4f2', 0.4);
    fill.position.set(-11, 9, -7);
    scene.add(fill);

    const world = new THREE.Group();
    scene.add(world);
    // Drifting golden dust motes — cinematic air, near-zero cost.
    const moteCount = 260;
    const motePos = new Float32Array(moteCount * 3);
    for (let i = 0; i < moteCount; i++) {
      motePos[i * 3] = (Math.sin(i * 127.1) * 0.5 + 0.5) * 19 - 9.5;
      motePos[i * 3 + 1] = (Math.sin(i * 311.7) * 0.5 + 0.5) * 13;
      motePos[i * 3 + 2] = (Math.sin(i * 74.7) * 0.5 + 0.5) * 11 - 5.5;
    }
    const moteGeo = new THREE.BufferGeometry();
    moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3));
    const motes = new THREE.Points(
      moteGeo,
      new THREE.PointsMaterial({
        color: '#ffe9b8',
        size: 0.055,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
      }),
    );
    scene.add(motes);
    const orbit: Orbit = { azimuth: 0.55, polar: 1.06, distance: 26, targetX: 0.95, targetY: 5.6 };
    const placeCamera = () => {
      if (refs.walk.active) return; // walk mode owns the camera
      camera.position.set(
        orbit.targetX + orbit.distance * Math.sin(orbit.polar) * Math.sin(orbit.azimuth),
        orbit.targetY + orbit.distance * Math.cos(orbit.polar),
        orbit.distance * Math.sin(orbit.polar) * Math.cos(orbit.azimuth),
      );
      camera.lookAt(orbit.targetX, orbit.targetY, 0);
    };
    const refs: SceneRefs = {
      world,
      people: [],
      seats: [],
      orbit,
      placeCamera,
      framedFloor: null,
      builtSignature: null,
      aspect: 1.8,
      elevatorCabin: null,
      elevatorGlow: null,
      walkers: [],
      scene,
      renderer,
      hemi,
      sun,
      fill,
      elevatorTop: 0,
      clouds: [],
      camGoal: null,
      reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
      requestRender: () => {},
      camera,
      screens: [],
      walk: {
        active: false,
        x: 0,
        z: 4.55,
        yaw: 0,
        pitch: -0.04,
        keys: new Set(),
        joy: { x: 0, y: 0 },
        nearId: null,
      },
    };
    sceneRef.current = refs;
    setSceneReady(true);

    // Render-loop wake-up, assigned once the loop exists below. Handlers
    // defined earlier (resize, drag, wheel) call through this indirection.
    let wake = () => {};
    refs.requestRender = () => wake();

    const resize = () => {
      const w = mount.clientWidth || 800;
      const h = mount.clientHeight || 520;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      refs.aspect = camera.aspect;
      camera.updateProjectionMatrix();
      wake();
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
      lastX = e.clientX;
      lastY = e.clientY;
      if (refs.walk.active) {
        refs.walk.yaw -= dx * 0.0042;
        refs.walk.pitch = Math.min(0.85, Math.max(-0.85, refs.walk.pitch - dy * 0.0038));
        wake();
        return;
      }
      refs.camGoal = null;
      orbit.azimuth -= dx * 0.005;
      orbit.polar = Math.min(1.32, Math.max(0.42, orbit.polar - dy * 0.004));
      placeCamera();
      wake();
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
      if (refs.walk.active) return;
      e.preventDefault();
      refs.camGoal = null;
      orbit.distance = Math.min(42, Math.max(8, orbit.distance + e.deltaY * 0.028));
      placeCamera();
      wake();
    };
    el.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    el.addEventListener('wheel', onWheel, { passive: false });

    // Render gating: the office used to render at full frame rate forever,
    // including behind the setup wizard, below the fold, and as a static
    // scene under prefers-reduced-motion. Now the loop stops entirely
    // while off-screen or in a hidden tab (woken by the observers below),
    // renders on demand only under reduced motion, and caps at 30fps
    // while nobody is working and the camera is still. Dragging, camera
    // moves, and working/waiting employees get the full rate.
    let raf = 0;
    let scheduled = false;
    let onScreen = true;
    let elapsed = 0;
    let lastRenderTs = 0;
    let frameMsEma = 0;
    let lastWalkTs = 0;
    let lastNearTs = 0;
    let lastScreenTs = 0;
    let screenTick = 0;
    let framesSinceQualityCheck = 0;
    wake = () => {
      if (scheduled) return;
      scheduled = true;
      raf = requestAnimationFrame(animate);
    };
    const animate = (ts: number) => {
      scheduled = false;
      if (document.hidden || !onScreen) return; // observers wake us back up
      if (!refs.reducedMotion) {
        const busy =
          dragging ||
          (refs.walk.active && (refs.walk.keys.size > 0 || refs.walk.joy.x !== 0 || refs.walk.joy.y !== 0)) ||
          refs.camGoal !== null ||
          refs.people.some((p) => p.userData.status === 'working' || p.userData.status === 'waiting');
        if (!busy && ts - lastRenderTs < 1000 / 30 - 2) {
          wake();
          return;
        }
        elapsed += lastRenderTs ? Math.min(0.1, (ts - lastRenderTs) / 1000) : 0;
        wake(); // continuous while visible
      }
      lastRenderTs = ts;
      const t = refs.reducedMotion ? 0 : elapsed;
      if (refs.camGoal) {
        const goal = refs.camGoal;
        const k = refs.reducedMotion ? 1 : 0.045;
        orbit.distance += (goal.distance - orbit.distance) * k;
        orbit.polar += (goal.polar - orbit.polar) * k;
        orbit.targetY += (goal.targetY - orbit.targetY) * k;
        if (
          Math.abs(goal.distance - orbit.distance) < 0.01 &&
          Math.abs(goal.polar - orbit.polar) < 0.001 &&
          Math.abs(goal.targetY - orbit.targetY) < 0.01
        ) {
          refs.camGoal = null;
        }
        placeCamera();
      }
      motes.rotation.y = t * 0.008;
      motes.position.y = Math.sin(t * 0.22) * 0.14;
      for (const person of refs.people) {
        const figure = person.userData.person as THREE.Group | undefined;
        const head = person.userData.head as THREE.Group | undefined;
        const armL = person.userData.armL as THREE.Group | undefined;
        const armR = person.userData.armR as THREE.Group | undefined;
        const status = person.userData.status as Employee['status'];
        const phase = (person.userData.phase as number) ?? 0;
        if (figure) {
          figure.position.y =
            status === 'working'
              ? Math.abs(Math.sin(t * 6.5 + phase)) * 0.028
              : Math.sin(t * 1.7 + phase) * 0.014;
        }
        if (head) {
          if (status === 'working') {
            head.rotation.x = 0.1 + Math.sin(t * 3.2 + phase) * 0.045;
            head.rotation.z = Math.sin(t * 1.6 + phase) * 0.03;
          } else if (status === 'error') {
            head.rotation.x = 0.16;
            head.rotation.z = Math.sin(t * 7 + phase) * 0.07;
          } else if (status === 'waiting') {
            head.rotation.x = -0.14 + Math.sin(t * 1.1 + phase) * 0.04;
            head.rotation.y = Math.sin(t * 0.7 + phase) * 0.22;
          } else {
            head.rotation.x = Math.sin(t * 1.3 + phase) * 0.035;
            head.rotation.z = Math.sin(t * 0.9 + phase) * 0.025;
            head.rotation.y = Math.sin(t * 0.5 + phase) * 0.1;
          }
        }
        if (armL && armR) {
          const variant = (person.userData.variant as number) ?? 0;
          armL.rotation.z = 0;
          armR.rotation.z = 0;
          if (status === 'working') {
            const speed = 9 + variant * 1.6;
            armL.rotation.x = 0.72 + Math.sin(t * speed + phase) * 0.13;
            armR.rotation.x = 0.72 + Math.sin(t * speed + phase + Math.PI) * 0.13;
            // Occasional mouse reach with the right hand.
            if (variant === 2) armR.rotation.z = -0.18 + Math.sin(t * 0.9 + phase) * 0.12;
          } else if (status === 'error') {
            armL.rotation.x = 0.35;
            armR.rotation.x = 0.35 + Math.sin(t * 2.4 + phase) * 0.05;
          } else if (status === 'waiting') {
            // Raised hand wave: "boss, I need you".
            armL.rotation.x = 0.68;
            armR.rotation.x = 2.65 + Math.sin(t * 6 + phase) * 0.16;
            armR.rotation.z = -0.35 + Math.sin(t * 6 + phase) * 0.22;
          } else if (variant === 1) {
            // Periodic stretch, both arms up.
            const stretch = Math.max(0, Math.sin(t * 0.45 + phase)) ** 6;
            armL.rotation.x = 0.68 + stretch * 1.9;
            armR.rotation.x = 0.68 + stretch * 1.9;
            armL.rotation.z = stretch * 0.4;
            armR.rotation.z = -stretch * 0.4;
          } else if (variant === 3) {
            // Coffee sip rhythm.
            const sip = Math.max(0, Math.sin(t * 0.6 + phase)) ** 4;
            armL.rotation.x = 0.68;
            armR.rotation.x = 0.68 + sip * 0.85;
            armR.rotation.z = -sip * 0.3;
          } else {
            armL.rotation.x = 0.68 + Math.sin(t * 1.7 + phase) * 0.03;
            armR.rotation.x = 0.68 + Math.cos(t * 1.5 + phase) * 0.03;
          }
        }
        const bubble = person.userData.bubble as THREE.Group | undefined;
        if (bubble) {
          bubble.position.y =
            ((person.userData.bubbleBaseY as number) ?? 1.86) + Math.sin(t * 2.2 + phase) * 0.035;
          const dots = bubble.userData.dots as THREE.Mesh[] | undefined;
          dots?.forEach((dot, i) => {
            const bounce = Math.max(0, Math.sin(t * 5 - i * 0.9 + phase));
            dot.position.y = 0.045 + bounce * 0.055;
            const s = 1 + bounce * 0.35;
            dot.scale.set(0.045 * s, 0.045 * s, 0.045 * s);
          });
        }
        const statusRing = person.userData.statusRing as THREE.Mesh | undefined;
        if (statusRing) {
          const pulse = 1 + Math.sin(t * 3.4 + phase) * 0.045;
          statusRing.scale.set(pulse, pulse, 1);
          (statusRing.material as THREE.MeshBasicMaterial).opacity = 0.68 + Math.sin(t * 3.4 + phase) * 0.22;
        }
        const ring = person.userData.selectedRing as THREE.Object3D | undefined;
        if (ring) {
          const pulse = 1 + Math.sin(t * 4) * 0.07;
          ring.scale.set(pulse, pulse, 1);
        }
      }
      if (refs.elevatorCabin) {
        const p = (t * 0.055) % 1;
        const tri = p < 0.5 ? p * 2 : 2 - p * 2;
        const clamped = Math.min(1, Math.max(0, (tri - 0.1) / 0.8));
        const eased = clamped * clamped * (3 - 2 * clamped);
        refs.elevatorCabin.position.y = 1.15 + eased * Math.max(0, refs.elevatorTop - 1.15);
        if (refs.elevatorGlow) refs.elevatorGlow.position.y = refs.elevatorCabin.position.y;
      }
      for (const walker of refs.walkers) {
        const speed = (walker.userData.speed as number) ?? 0.55;
        const offset = (walker.userData.offset as number) ?? 0;
        const cycle = (((t * speed + offset) % 2) + 2) % 2;
        const going = cycle < 1;
        const u = going ? cycle : 2 - cycle;
        walker.position.x = -7.4 + u * 14.8;
        walker.position.y = -0.24 + Math.abs(Math.sin(t * 7 + offset * 9)) * 0.045;
        walker.rotation.y = going ? Math.PI / 2 : -Math.PI / 2;
        const legL = walker.userData.legL as THREE.Group | undefined;
        const legR = walker.userData.legR as THREE.Group | undefined;
        const wArmL = walker.userData.armL as THREE.Group | undefined;
        const wArmR = walker.userData.armR as THREE.Group | undefined;
        const swing = Math.sin(t * 7 + offset * 9) * 0.55;
        if (legL) legL.rotation.x = swing;
        if (legR) legR.rotation.x = -swing;
        if (wArmL) wArmL.rotation.x = -swing * 0.7;
        if (wArmR) wArmR.rotation.x = swing * 0.7;
      }
      for (const cloud of refs.clouds) {
        cloud.position.x =
          (cloud.userData.baseX as number) + Math.sin(t * 0.05 + (cloud.userData.phase as number)) * 1.6;
      }
      // Walk-inside: move at eye height, look with yaw/pitch, track
      // the nearest employee for the inspect prompt. Bounds are the
      // floor slab interior — no falling, no leaving the building.
      if (refs.walk.active) {
        const dt = lastWalkTs ? Math.min(0.25, (ts - lastWalkTs) / 1000) : 0;
        const keys = refs.walk.keys;
        const forward =
          (keys.has('w') || keys.has('arrowup') ? 1 : 0) -
          (keys.has('s') || keys.has('arrowdown') ? 1 : 0) -
          refs.walk.joy.y;
        const strafe =
          (keys.has('d') || keys.has('arrowright') ? 1 : 0) -
          (keys.has('a') || keys.has('arrowleft') ? 1 : 0) +
          refs.walk.joy.x;
        if ((forward !== 0 || strafe !== 0) && dt > 0) {
          const stepped = walkStep(
            { x: refs.walk.x, z: refs.walk.z },
            refs.walk.yaw,
            forward,
            strafe,
            dt,
            keys.has('shift'),
          );
          const next = resolveSeatCollision(stepped, refs.seats);
          refs.walk.x = next.x;
          refs.walk.z = next.z;
        }
        const bob = refs.reducedMotion || (forward === 0 && strafe === 0) ? 0 : Math.sin(t * 9) * 0.018;
        camera.position.set(refs.walk.x, WALK_EYE_HEIGHT + bob, refs.walk.z);
        const look = new THREE.Vector3(
          refs.walk.x - Math.sin(refs.walk.yaw) * Math.cos(refs.walk.pitch),
          WALK_EYE_HEIGHT + Math.sin(refs.walk.pitch),
          refs.walk.z - Math.cos(refs.walk.yaw) * Math.cos(refs.walk.pitch),
        );
        camera.lookAt(look);
        if (ts - lastNearTs > 180) {
          lastNearTs = ts;
          const near = nearestSeat({ x: refs.walk.x, z: refs.walk.z }, refs.seats);
          refs.walk.nearId = near?.id ?? null;
          if (nearIdRef.current !== refs.walk.nearId) {
            nearIdRef.current = refs.walk.nearId;
            setNearId(refs.walk.nearId);
          }
        }
      }
      lastWalkTs = ts;
      // Live monitors refresh at most twice a second, animated ones
      // only; static screens were drawn once at build time.
      if (ts - lastScreenTs > 500) {
        lastScreenTs = ts;
        screenTick += 1;
        for (const screen of refs.screens) {
          if (screen.content.animated) drawLiveScreen(screen, screenTick);
        }
      }
      const renderStart = performance.now();
      renderer.render(scene, camera);
      // Adaptive quality: a weak GPU (or software GL) should not be pinned
      // at 2x pixel ratio forever. If frames stay slow, step the ratio
      // down; never step back up within a session (avoids oscillation).
      frameMsEma =
        frameMsEma === 0
          ? performance.now() - renderStart
          : frameMsEma * 0.92 + (performance.now() - renderStart) * 0.08;
      if (++framesSinceQualityCheck >= 90) {
        framesSinceQualityCheck = 0;
        const ratio = renderer.getPixelRatio();
        if (frameMsEma > 26 && ratio > 1) {
          renderer.setPixelRatio(Math.max(1, ratio - 0.5));
          resize();
        }
      }
    };
    const intersection = new IntersectionObserver(
      (entries) => {
        onScreen = entries.some((entry) => entry.isIntersecting);
        if (onScreen) wake();
      },
      { threshold: 0.01 },
    );
    intersection.observe(mount);
    const onVisibility = () => {
      if (!document.hidden) wake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    wake();

    // One-click share snapshot: render one fresh frame, download PNG.
    const onSnapshot = () => {
      renderer.render(scene, camera);
      renderer.domElement.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'agent-quarter-office.png';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      }, 'image/png');
    };
    window.addEventListener('aq-snapshot', onSnapshot);

    return () => {
      window.removeEventListener('aq-snapshot', onSnapshot);
      cancelAnimationFrame(raf);
      observer.disconnect();
      intersection.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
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
    const designed = themeFromState(state.theme);
    THEME = dark && designed.lighting === 'day' ? { ...designed, lighting: 'night' } : designed;
    const mood = LIGHTING[THEME.lighting];
    refs.hemi.intensity = mood.hemi;
    refs.sun.intensity = mood.sun;
    refs.sun.color.set(mood.sunColor);
    refs.fill.intensity = mood.fill;
    refs.renderer.toneMappingExposure = mood.exposure;
    if (refs.scene.fog) refs.scene.fog.color.set(mood.fog);
    const floors = [...new Set(state.departments.map((d) => d.floor))].sort((a, b) => a - b);
    const shownFloors = floor === 'all' ? floors : floors.filter((f) => f === floor);
    if (refs.framedFloor !== floor) {
      const wasFirstFrame = refs.framedFloor === null;
      refs.framedFloor = floor;
      const floorCount = Math.max(1, floors.length);
      const narrowBoost = refs.aspect < 1.9 ? Math.min(1.5, 1.9 / Math.max(0.6, refs.aspect)) : 1;
      const firstFrame = wasFirstFrame;
      // Shell extras (ring, towers, spire, sails) widen/tall-en the
      // building; frame the whole composition, not just the floors.
      const shapeNow = THEME.shape;
      const shapeBoost =
        floor === 'all'
          ? 1 +
            (shapeNow.ring ? 0.22 * shapeNow.ringSize : 0) +
            (shapeNow.towers > 0 ? 0.16 : 0) +
            (shapeNow.roof === 'sail'
              ? 0.34
              : shapeNow.roof === 'spire'
                ? 0.22
                : shapeNow.roof === 'antenna'
                  ? 0.14
                  : 0) +
            (shapeNow.base === 'planet' || shapeNow.base === 'island' || shapeNow.base === 'hull'
              ? 0.14
              : shapeNow.base === 'platform'
                ? 0.06
                : 0)
          : 1;
      const goal =
        floor === 'all'
          ? {
              distance: (floorCount <= 1 ? 14 : floorCount === 2 ? 17.2 : 20.2) * narrowBoost * shapeBoost,
              polar: 1.09,
              targetY:
                ((floorCount - 1) * FLOOR_HEIGHT + 3.6) / 2 +
                0.1 +
                (shapeNow.roof === 'sail' ? 1.6 : shapeNow.roof === 'spire' ? 1.0 : 0),
            }
          : { distance: 10.6 * Math.min(narrowBoost, 1.08), polar: 0.94, targetY: 1.05 };
      if (refs.walk.active) {
        refs.camGoal = null;
      } else if (firstFrame || refs.reducedMotion) {
        Object.assign(refs.orbit, goal);
        refs.camGoal = null;
        refs.placeCamera();
      } else {
        // Cinematic dolly between floors instead of a hard cut.
        refs.camGoal = goal;
      }
    }
    // Skip the rebuild when nothing the office can show has changed
    // (audit entries, finished-task text, routine edits…). Lighting
    // and framing above already ran; the built world is still exact.
    // Effective lighting (dark chrome turns a day theme to night) is
    // baked into window textures and lamp glows at build time, so it
    // belongs in the signature or toggling dark leaves day windows.
    const signature = `${officeWorldSignature(state, floor, selectedId, locale)}|${THEME.lighting}`;
    if (refs.builtSignature === signature) return;
    refs.builtSignature = signature;
    const { world } = refs;
    for (const child of [...world.children]) {
      world.remove(child);
      disposeGroup(child);
    }
    const people: THREE.Group[] = [];
    const clouds: THREE.Object3D[] = [];
    // Live monitor content per employee. Brain shown is the one on
    // the active task when known, else the employee's usual brain
    // (+ specific model). Confidential masking lives in walk.ts.
    const screens = new Map<string, ScreenContent>();
    for (const employee of state.employees) {
      const task =
        state.tasks.find((x) => x.id === employee.currentTaskId) ??
        state.tasks.find(
          (x) =>
            x.employeeId === employee.id &&
            (x.status === 'running' ||
              x.status === 'awaiting_approval' ||
              x.status === 'queued' ||
              x.status === 'needs_verification'),
        );
      const brainId = task?.modelUsedId ?? task?.modelOverrideId ?? employee.defaultModelId;
      const brain = state.models.find((m) => m.id === brainId);
      const brainName = brain
        ? employee.modelName && brainId === employee.defaultModelId
          ? `${brain.name} · ${employee.modelName}`
          : brain.name
        : undefined;
      screens.set(
        employee.id,
        deriveScreenContent({
          employee,
          task,
          department: state.departments.find((d) => d.id === employee.departmentId),
          brainName,
          locale,
        }),
      );
    }

    shownFloors.forEach((floorNo, floorIndex) => {
      const floorGroup = new THREE.Group();
      floorGroup.position.y = floor === 'all' ? floorIndex * FLOOR_HEIGHT : 0;

      /* Slab + wood floor */
      floorGroup.add(box(16.6, 0.3, 10.6, mixColor(THEME.floorColor, '#5a4632', 0.35), 0, -0.15, 0));
      const woodTex = woodTexture(
        THEME.floorOverrides[String(floorNo)] ?? THEME.floorColor,
        THEME.floorMaterial,
      ).clone();
      woodTex.wrapS = THREE.RepeatWrapping;
      woodTex.wrapT = THREE.RepeatWrapping;
      woodTex.repeat.set(5, 4.2);
      woodTex.needsUpdate = true;
      const floorTop = texturedPlane(16.34, 10.34, woodTex, 0, 0.012, 0, { rx: -Math.PI / 2 });
      floorTop.receiveShadow = true;
      floorGroup.add(floorTop);
      floorGroup.add(box(16.7, 0.13, 0.16, THEME.frameColor, 0, -0.04, 5.32));
      floorGroup.add(box(0.16, 0.13, 10.7, THEME.frameColor, -8.32, -0.04, 0));
      floorGroup.add(box(0.16, 0.13, 10.7, THEME.frameColor, 8.32, -0.04, 0));

      /* Back window wall: daylight gradient + mullions */
      const windowWall = texturedPlane(16.34, 3.24, windowTexture(THEME.lighting), 0, 1.74, -5.18, {
        basic: true,
      });
      floorGroup.add(windowWall);
      const mullion = THEME.frameColor;
      for (let m = -4; m <= 4; m++) {
        floorGroup.add(box(0.1, 3.3, 0.12, mullion, m * 2.04, 1.74, -5.1));
      }
      floorGroup.add(box(16.4, 0.12, 0.14, mullion, 0, 3.38, -5.1));
      floorGroup.add(box(16.4, 0.09, 0.12, mullion, 0, 1.78, -5.1, { cast: false }));
      floorGroup.add(box(16.4, 0.16, 0.3, '#e8dfca', 0, 0.1, -5.05));
      // windowsill plants
      for (const px of [-6.4, -2.1, 2.6, 6.6]) {
        const sillPlant = makePlant(0.5, Math.round(px * 10), '#c9a86a');
        sillPlant.position.set(px, 0.18, -5.0);
        floorGroup.add(sillPlant);
      }
      /* Side glass returns (back half only, dollhouse front stays open) */
      for (const side of [-1, 1]) {
        const sideGlass = new THREE.Mesh(
          new THREE.BoxGeometry(0.04, 3.1, 5.4),
          new THREE.MeshStandardMaterial({
            color: THEME.glassTint,
            transparent: true,
            opacity: 0.15,
            roughness: 0.12,
            depthWrite: false,
          }),
        );
        sideGlass.position.set(side * 8.2, 1.68, -2.5);
        sideGlass.renderOrder = 6;
        floorGroup.add(sideGlass);
        floorGroup.add(box(0.12, 3.24, 0.12, mullion, side * 8.2, 1.68, -5.15));
        floorGroup.add(box(0.12, 3.24, 0.12, mullion, side * 8.2, 1.68, 0.18));
        floorGroup.add(box(0.12, 0.12, 5.45, mullion, side * 8.2, 3.32, -2.5));
      }

      /* Warm interior light */
      for (const lx of [-4.2, 4.2]) {
        const warm = new THREE.PointLight('#ffd9a0', LIGHTING[THEME.lighting].lamp, 11, 2);
        warm.position.set(lx, 2.7, 0.4);
        floorGroup.add(warm);
      }

      /* Floor sign + pending approvals badge */
      const floorSign = labelSprite(`${floorNo}F`, 1.3, 'rgba(49,72,46,0.96)', '#ffffff');
      floorSign.position.set(-7.45, 0.82, 4.9);
      floorGroup.add(floorSign);
      const floorEmployeeIds = new Set(
        state.employees
          .filter((e) => state.departments.some((d) => d.id === e.departmentId && d.floor === floorNo))
          .map((e) => e.id),
      );
      const pendingTaskIds = new Set(
        state.tasks.filter((t) => floorEmployeeIds.has(t.employeeId)).map((t) => t.id),
      );
      const pending = state.approvals.filter(
        (a) => a.status === 'pending' && pendingTaskIds.has(a.taskId),
      ).length;
      if (pending > 0) {
        const badge = labelSprite(`⏳ ${pending}`, 0.95, 'rgba(214,69,65,0.96)', '#ffffff');
        badge.position.set(-6.15, 0.82, 4.9);
        floorGroup.add(badge);
      }

      /* Department pods (max 8 per floor), scaled to their cell */
      const departments = state.departments.filter((d) => d.floor === floorNo);
      const deptCount = Math.min(departments.length, 8);
      let cells: { x: number; z: number; w: number; d: number }[];
      if (deptCount <= 3) {
        const xs = deptCount === 1 ? [0] : deptCount === 2 ? [-2.75, 2.75] : [-5.35, 0, 5.35];
        cells = xs.map((x) => ({ x, z: -1.78, w: 5.25, d: 6.55 }));
      } else if (deptCount <= 6) {
        cells = [-2.62, 2.18].flatMap((z) => [-5.35, 0, 5.35].map((x) => ({ x, z, w: 5.25, d: 4.55 })));
      } else {
        cells = [-2.62, 2.18].flatMap((z) =>
          [-6.15, -2.05, 2.05, 6.15].map((x) => ({ x, z, w: 4.0, d: 4.55 })),
        );
      }
      const ceilingY = floor === 'all' ? FLOOR_HEIGHT - 0.34 : 3.42;
      departments.slice(0, 8).forEach((department, i) => {
        const employees = state.employees.filter((e) => e.departmentId === department.id);
        const accent = THEME.accentPalette.length
          ? THEME.accentPalette[state.departments.indexOf(department) % THEME.accentPalette.length]
          : department.color;
        const pod = buildPod(
          { ...department, color: accent },
          employees,
          selectedId,
          ceilingY,
          floor !== 'all',
          screens,
        );
        const cell = cells[i] ?? { x: 0, z: 0, w: 5.25, d: 6.55 };
        const size = pod.userData.size as { w: number; d: number };
        const fit = Math.min(cell.w / size.w, cell.d / size.d, 1.16);
        pod.scale.setScalar(fit);
        pod.position.set(cell.x, 0, cell.z);
        floorGroup.add(pod);
        pod.traverse((obj) => {
          if (obj.userData.employeeId) people.push(obj as THREE.Group);
        });
      });

      /* Shared hub + lounge filling the front of sparse floors */
      if (deptCount <= 3) {
        const hubRug = new THREE.Mesh(
          sharedGeo('disc', () => new THREE.CircleGeometry(2.05, 44)),
          mat('#a8bf97', { roughness: 1 }),
        );
        hubRug.rotation.x = -Math.PI / 2;
        hubRug.position.set(0, 0.025, 3.15);
        hubRug.receiveShadow = true;
        floorGroup.add(hubRug);
        const hubRing = new THREE.Mesh(
          sharedGeo('ring-hub', () => new THREE.RingGeometry(1.86, 2.02, 44)),
          mat('#7d9a68', { roughness: 1 }),
        );
        hubRing.rotation.x = -Math.PI / 2;
        hubRing.position.set(0, 0.03, 3.15);
        floorGroup.add(hubRing);
        floorGroup.add(cylinder(1.02, 1.02, 0.09, '#b98a5e', 0, 0.66, 3.15, { roughness: 0.6 }));
        floorGroup.add(cylinder(0.16, 0.3, 0.62, '#7d5f38', 0, 0.32, 3.15));
        const centre = makePlant(0.55, floorNo * 3, '#e8dfca');
        centre.position.set(0, 0.71, 3.15);
        floorGroup.add(centre);
        for (let i = 0; i < 3; i++) {
          const angle = i * 2.2 + floorNo;
          floorGroup.add(
            cylinder(
              0.055,
              0.048,
              0.11,
              BOOK_COLORS[(i * 3 + floorNo) % BOOK_COLORS.length],
              Math.cos(angle) * 0.68,
              0.765,
              3.15 + Math.sin(angle) * 0.68,
              { cast: false },
            ),
          );
        }
        for (let i = 0; i < 6; i++) {
          const angle = (i / 6) * Math.PI * 2 + 0.35;
          const chairG = new THREE.Group();
          chairG.position.set(Math.cos(angle) * 1.62, 0, 3.15 + Math.sin(angle) * 1.62);
          chairG.rotation.y = -angle - Math.PI / 2;
          chairG.add(
            box(0.52, 0.09, 0.5, CHAIR_COLORS[i % CHAIR_COLORS.length], 0, 0.46, 0, { roughness: 1 }),
          );
          chairG.add(
            box(0.52, 0.58, 0.09, CHAIR_COLORS[i % CHAIR_COLORS.length], 0, 0.82, 0.26, {
              roughness: 1,
              rx: 0.09,
            }),
          );
          chairG.add(cylinder(0.04, 0.04, 0.44, '#6b7684', 0, 0.22, 0.02));
          chairG.add(cylinder(0.28, 0.32, 0.045, '#4a5568', 0, 0.025, 0.02));
          floorGroup.add(chairG);
        }
        for (let i = 0; i < 3; i++) {
          const angle = i * 2.2 + floorNo + 0.9;
          const lx = Math.cos(angle) * 0.72;
          const lz = 3.15 + Math.sin(angle) * 0.72;
          const laptop = new THREE.Group();
          laptop.position.set(lx, 0.715, lz);
          laptop.rotation.y = -angle - Math.PI / 2;
          laptop.add(box(0.34, 0.025, 0.24, '#3c4650', 0, 0.012, 0));
          const lid = box(0.34, 0.24, 0.02, '#26313b', 0, 0.12, 0.12);
          lid.rotation.x = -0.28;
          laptop.add(lid);
          const scr = texturedPlane(0.3, 0.2, screenTexture(i + floorNo, 'working'), 0, 0.125, 0.105, {
            basic: true,
          });
          scr.rotation.x = -0.28;
          scr.rotation.y = Math.PI;
          laptop.add(scr);
          floorGroup.add(laptop);
          floorGroup.add(
            box(
              0.3,
              0.012,
              0.42,
              '#fffdf7',
              Math.cos(angle + 0.7) * 0.62,
              0.715,
              3.15 + Math.sin(angle + 0.7) * 0.62,
              {
                ry: angle,
                cast: false,
              },
            ),
          );
        }
        const easel = makeWhiteboard('#7d9a68', floorNo * 7 + 3);
        easel.position.set(-2.85, 0, 2.35);
        easel.rotation.y = 0.65;
        easel.scale.setScalar(0.82);
        floorGroup.add(easel);
        const hubLabel = labelSprite('Hub', 1.0, 'rgba(49,87,44,0.94)', '#ffffff');
        hubLabel.position.set(0, 1.62, 3.15);
        floorGroup.add(hubLabel);
        // lounge sofa front-left, reading corner front-right
        const lounge = makeSofa(2.15, '#7d9a8a');
        lounge.position.set(-5.6, 0, 3.85);
        lounge.rotation.y = Math.PI + 0.12;
        floorGroup.add(lounge);
        floorGroup.add(box(1.15, 0.07, 0.55, '#b98a5e', -5.55, 0.34, 2.85));
        floorGroup.add(box(1.0, 0.3, 0.42, '#9a7648', -5.55, 0.15, 2.85));
        floorGroup.add(box(0.34, 0.05, 0.26, '#c0392b', -5.8, 0.4, 2.85, { ry: 0.3, cast: false }));
        floorGroup.add(box(0.3, 0.05, 0.24, '#2e6f8e', -5.35, 0.4, 2.8, { ry: -0.2, cast: false }));
        const armchair = makeSofa(0.95, '#c49a7a');
        armchair.position.set(5.9, 0, 3.7);
        armchair.rotation.y = Math.PI - 0.5;
        floorGroup.add(armchair);
        floorGroup.add(cylinder(0.34, 0.34, 0.05, '#b98a5e', 4.75, 0.56, 3.35));
        floorGroup.add(cylinder(0.05, 0.09, 0.54, '#7d5f38', 4.75, 0.27, 3.35));
        const cornerPlant = makePlant(1.25, floorNo + 8, '#a26769');
        cornerPlant.position.set(7.45, 0, 4.35);
        floorGroup.add(cornerPlant);
        const cornerPlant2 = makePlant(0.95, floorNo + 2, '#7d8f74');
        cornerPlant2.position.set(-7.55, 0, 2.2);
        floorGroup.add(cornerPlant2);
        // arc floor lamp by the armchair
        floorGroup.add(cylinder(0.2, 0.24, 0.05, '#4a5568', 6.85, 0.03, 2.9));
        floorGroup.add(cylinder(0.025, 0.025, 1.75, '#4a5568', 6.85, 0.9, 2.9));
        floorGroup.add(
          cone(0.24, 0.3, '#e8c26a', 6.85, 1.88, 2.9, {
            roughness: 0.5,
            emissive: '#8a6414',
            emissiveIntensity: 0.65,
          }),
        );
        const lampGlow = glowSprite('#ffd98a', 0.95, 0.36);
        lampGlow.position.set(6.85, 1.78, 2.9);
        floorGroup.add(lampGlow);
      }
      world.add(floorGroup);
    });

    /* Building shell: plinth island, pillars, elevator, roof */
    const buildingHeight = floor === 'all' ? (shownFloors.length - 1) * FLOOR_HEIGHT + 3.62 : 3.62;

    /* Parametric shell: base / pillars / roof / towers / ring are
       composable blocks around the functional floors. The floors,
       pods and seats above never move, so every form stays usable. */
    const SHAPE = THEME.shape;
    const shellScale = SHAPE.scale;
    const plinth = new THREE.Group();
    if (SHAPE.base === 'planet') {
      // Flattened planet surface the office sits on, with continent
      // blobs and craters; a small moon hangs off the back corner.
      // The centre follows the scale (#90) so the surface top stays
      // just under the ground slab instead of cutting through the
      // ground floor; continents and craters sit on the computed
      // surface so they neither float nor sink when it moves.
      const planet = sphere(PLANET_RADIUS * shellScale, SHAPE.baseColor, 0, planetCenterY(shellScale), 0.4, {
        sy: PLANET_SQUASH_Y,
        sz: PLANET_SQUASH_Z,
        roughness: 0.95,
      });
      plinth.add(planet);
      const continent = mixColor(SHAPE.baseColor, '#3e7d4e', 0.55);
      for (const [cx, cz, cr] of [
        [-6.8, 4.6, 1.7],
        [6.4, 5.2, 1.35],
        [-8.6, -1.5, 1.15],
        [8.8, -2.2, 1.5],
        [2.8, 6.6, 0.95],
      ] as [number, number, number][]) {
        plinth.add(
          sphere(cr, continent, cx, planetSurfaceY(shellScale, cx, cz) - cr * 0.22 * 0.45, cz, {
            sy: 0.22,
            cast: false,
            roughness: 1,
          }),
        );
      }
      for (const [cx, cz, cr] of [
        [-4.2, 6.3, 0.55],
        [5.1, 6.9, 0.42],
        [9.4, 2.4, 0.5],
      ] as [number, number, number][]) {
        plinth.add(
          cylinder(
            cr,
            cr * 0.8,
            0.1,
            mixColor(SHAPE.baseColor, '#4a4a55', 0.4),
            cx,
            planetSurfaceY(shellScale, cx, cz) + 0.02,
            cz,
            {
              cast: false,
              roughness: 1,
            },
          ),
        );
      }
      const moon = sphere(0.85, '#e8e4d8', -10.6, buildingHeight + 1.9, -7.5, {
        cast: false,
        roughness: 1,
      });
      plinth.add(moon);
      plinth.add(sphere(0.18, '#c9c2b2', -10.95, buildingHeight + 2.15, -6.85, { cast: false }));
      plinth.add(sphere(0.12, '#c9c2b2', -10.3, buildingHeight + 1.6, -6.8, { cast: false }));
    } else if (SHAPE.base === 'island') {
      // Floating island: grassy top, tapered rock underneath.
      plinth.add(box(22.4, 0.55, 14.2, mixColor(THEME.groundColor, '#8a7648', 0.35), 0, -0.62, 0.4));
      plinth.add(box(22.0, 0.12, 13.8, THEME.groundColor, 0, -0.3, 0.4, { cast: false }));
      const rock = new THREE.Mesh(
        sharedGeo('island-rock', () => new THREE.CylinderGeometry(1, 0.12, 1, 9)),
        mat(SHAPE.baseColor, { roughness: 1, flat: true }),
      );
      rock.scale.set(10.6 * shellScale, 5.4, 6.6 * shellScale);
      rock.position.set(0, -3.55, 0.4);
      rock.castShadow = true;
      plinth.add(rock);
      for (const [rx, rz, rs] of [
        [-6.5, 3.4, 1.1],
        [5.8, -3.2, 0.85],
        [2.5, 4.6, 0.65],
      ] as [number, number, number][]) {
        const shard = cone(rs, rs * 2.6, mixColor(SHAPE.baseColor, '#5a4a3a', 0.35), rx, -2.6, rz, {
          rx: Math.PI,
          flat: true,
          roughness: 1,
        });
        plinth.add(shard);
      }
    } else if (SHAPE.base === 'hull') {
      // Ship hull: tapered bow/stern boxes under a deck.
      plinth.add(box(21.6, 0.35, 13.6, mixColor(SHAPE.baseColor, '#c9a86a', 0.45), 0, -0.42, 0.4));
      const hullColor = SHAPE.baseColor;
      plinth.add(box(19.5, 1.7, 11.4, hullColor, 0, -1.45, 0.4, { roughness: 0.8 }));
      plinth.add(box(19.9, 0.34, 11.8, mixColor(hullColor, '#2e2622', 0.35), 0, -0.72, 0.4));
      for (const side of [-1, 1]) {
        const bow = box(3.4, 1.55, 8.6, hullColor, side * 10.9, -1.38, 0.4, { ry: side * 0.62 });
        plinth.add(bow);
        plinth.add(cylinder(0.09, 0.09, 3.6, '#8a6f4d', side * 11.6, 0.35, 0.4, { rz: side * -0.5 }));
      }
      // portholes along the front
      for (let i = 0; i < 9; i++) {
        plinth.add(
          cylinder(0.21, 0.21, 0.08, '#ffe2a8', -7.6 + i * 1.9, -1.35, 6.14, {
            rx: Math.PI / 2,
            cast: false,
            emissive: '#c98f2e',
            emissiveIntensity: 0.8,
          }),
        );
      }
      // gentle waves
      for (let i = 0; i < 7; i++) {
        plinth.add(
          sphere(0.6, '#7fb8cc', -9 + i * 3, -2.35, 6.6, {
            sy: 0.32,
            cast: false,
            opacity: 0.75,
            roughness: 0.3,
          }),
        );
      }
    } else if (SHAPE.base === 'platform') {
      // Space-station deck: metal disc, struts, edge lights.
      const deck = cylinder(11.8 * shellScale, 10.9 * shellScale, 0.5, SHAPE.baseColor, 0, -0.62, 0.4, {
        roughness: 0.45,
        metalness: 0.55,
      });
      deck.scale.z = 0.68;
      plinth.add(deck);
      const deckTop = cylinder(
        11.3 * shellScale,
        11.3 * shellScale,
        0.1,
        mixColor(SHAPE.baseColor, '#ffffff', 0.18),
        0,
        -0.34,
        0.4,
        {
          cast: false,
          roughness: 0.5,
          metalness: 0.4,
        },
      );
      deckTop.scale.z = 0.68;
      plinth.add(deckTop);
      for (const [sx, sz] of [
        [-7.5, 3.6],
        [7.5, 3.6],
        [-7.5, -2.8],
        [7.5, -2.8],
        [0, 4.6],
      ] as [number, number][]) {
        plinth.add(
          cylinder(0.16, 0.3, 2.6, mixColor(SHAPE.baseColor, '#2e3440', 0.45), sx, -2.1, sz, {
            metalness: 0.6,
            roughness: 0.4,
          }),
        );
      }
      for (let i = 0; i < 14; i++) {
        const angle = (i / 14) * Math.PI * 2;
        plinth.add(
          sphere(
            0.11,
            i % 2 ? '#5cff8a' : '#ff5c5c',
            Math.cos(angle) * 11.5 * shellScale,
            -0.42,
            0.4 + Math.sin(angle) * 7.8 * shellScale,
            { cast: false, emissive: i % 2 ? '#1d7a3a' : '#8a1d1d', emissiveIntensity: 1.6 },
          ),
        );
      }
    } else {
      plinth.add(box(22.4, 0.55, 14.2, mixColor(THEME.groundColor, '#8a7648', 0.35), 0, -0.62, 0.4));
      plinth.add(box(22.0, 0.12, 13.8, THEME.groundColor, 0, -0.3, 0.4, { cast: false }));
      // garden path to the front door
      plinth.add(box(1.7, 0.05, 2.6, '#e8dcc2', 0, -0.22, 6.1, { cast: false }));
      for (let i = 0; i < 3; i++) {
        plinth.add(box(1.5, 0.04, 0.5, '#dcc9a4', 0, -0.2, 5.35 + i * 0.78, { cast: false }));
      }
    }
    world.add(plinth);

    // drifting clouds behind the roofline (distant hills live in the window texture)
    const cloudSpots: [number, number, number, number][] = [
      [-13, buildingHeight + 3.4, -15, 1.15],
      [9, buildingHeight + 4.6, -18, 1.4],
      [17, buildingHeight + 2.6, -12, 0.9],
    ];
    (floor === 'all' ? cloudSpots : []).forEach(([cx, cy, cz, cs], ci) => {
      const cloud = new THREE.Group();
      cloud.position.set(cx, cy, cz);
      cloud.userData.baseX = cx;
      cloud.userData.phase = ci * 2.1;
      const blobs: [number, number, number][] = [
        [0, 0, 1.15],
        [1.15, -0.12, 0.85],
        [-1.1, -0.15, 0.8],
        [0.4, 0.34, 0.8],
      ];
      for (const [bx, by, br] of blobs) {
        cloud.add(
          sphere(br, '#ffffff', bx, by, 0, {
            sy: 0.55,
            cast: false,
            receive: false,
            opacity: 0.88,
            roughness: 1,
          }),
        );
      }
      cloud.scale.setScalar(cs);
      clouds.push(cloud);
      world.add(cloud);
    });

    // corner pillars with capitals (material from the shape blocks)
    if (SHAPE.pillars !== 'none') {
      const pillarColor =
        SHAPE.pillars === 'stone'
          ? '#9a958c'
          : SHAPE.pillars === 'metal'
            ? '#6b7684'
            : mixColor(THEME.frameColor, '#9a7648', 0.35);
      const capitalColor =
        SHAPE.pillars === 'stone' ? '#7d786e' : SHAPE.pillars === 'metal' ? '#4a5568' : '#7d5f38';
      for (const [px, pz] of [
        [-8.25, -5.2],
        [8.25, -5.2],
        [-8.25, 5.2],
        [8.25, 5.2],
      ] as [number, number][]) {
        world.add(
          box(0.3, buildingHeight, 0.3, pillarColor, px, buildingHeight / 2 - 0.3, pz, {
            metalness: SHAPE.pillars === 'metal' ? 0.65 : 0,
            roughness: SHAPE.pillars === 'stone' ? 1 : 0.7,
          }),
        );
        world.add(box(0.46, 0.18, 0.46, capitalColor, px, buildingHeight - 0.36, pz));
        world.add(box(0.46, 0.22, 0.46, capitalColor, px, -0.2, pz));
      }
    }

    /* Corner towers: castle turrets, station pylons, lighthouse… */
    const towerSpots: [number, number][] = [
      [-9.7, -6.3],
      [9.7, -6.3],
      [-9.7, 6.3],
      [9.7, 6.3],
    ];
    towerSpots.slice(0, SHAPE.towers).forEach(([tx, tz], ti) => {
      // Front towers stay shorter so they frame the office instead of hiding it.
      const towerH = buildingHeight * SHAPE.towerHeight * shellScale * (tz > 0 ? 0.78 : 1);
      const tower = new THREE.Group();
      tower.position.set(tx, 0, tz);
      const bodyColor =
        SHAPE.pillars === 'metal' ? mixColor(SHAPE.roofColor, '#8a94a4', 0.4) : SHAPE.roofColor;
      tower.add(
        cylinder(0.72, 0.86, towerH, bodyColor, 0, towerH / 2 - 0.3, 0, {
          roughness: SHAPE.pillars === 'metal' ? 0.4 : 0.95,
          metalness: SHAPE.pillars === 'metal' ? 0.55 : 0,
        }),
      );
      // lit windows spiralling up
      const windowRows = Math.max(2, Math.round(towerH / 2.4));
      for (let w = 0; w < windowRows; w++) {
        const angle = w * 1.15 + ti * 0.7;
        tower.add(
          box(
            0.3,
            0.44,
            0.08,
            '#ffe2a8',
            Math.sin(angle) * 0.78,
            0.9 + w * ((towerH - 1.6) / Math.max(1, windowRows - 1 || 1)),
            Math.cos(angle) * 0.78,
            {
              ry: angle,
              cast: false,
              emissive: '#c98f2e',
              emissiveIntensity: THEME.lighting === 'day' ? 0.35 : 1.1,
            },
          ),
        );
      }
      if (SHAPE.roof === 'castle' || SHAPE.base === 'planet') {
        // crenellated crown
        tower.add(cylinder(0.92, 0.82, 0.42, mixColor(bodyColor, '#4a4038', 0.25), 0, towerH - 0.1, 0));
        for (let c = 0; c < 8; c++) {
          const angle = (c / 8) * Math.PI * 2;
          tower.add(
            box(
              0.34,
              0.4,
              0.2,
              mixColor(bodyColor, '#4a4038', 0.25),
              Math.sin(angle) * 0.84,
              towerH + 0.28,
              Math.cos(angle) * 0.84,
              { ry: angle },
            ),
          );
        }
      } else {
        tower.add(
          cone(1.02, 1.5, mixColor(SHAPE.roofColor, '#7a3b2e', 0.45), 0, towerH + 0.55, 0, {
            roughness: 0.9,
          }),
        );
        tower.add(
          sphere(0.13, '#e8c26a', 0, towerH + 1.48, 0, {
            cast: false,
            emissive: '#8a6414',
            emissiveIntensity: 0.9,
          }),
        );
      }
      world.add(tower);
    });

    /* Saturn ring around the whole building */
    if (SHAPE.ring) {
      const ringGroup = new THREE.Group();
      ringGroup.position.set(0, buildingHeight * 0.42, 0);
      ringGroup.rotation.z = (SHAPE.ringTilt * Math.PI) / 180;
      ringGroup.rotation.x = 0.32;
      const ringRadius = 11.6 * SHAPE.ringSize * shellScale;
      const ringMesh = new THREE.Mesh(
        sharedGeo('saturn-ring', () => new THREE.RingGeometry(0.76, 1, 72)),
        new THREE.MeshStandardMaterial({
          color: SHAPE.ringColor,
          transparent: true,
          opacity: 0.72,
          roughness: 0.6,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      ringMesh.scale.set(ringRadius, ringRadius * 0.78, 1);
      ringMesh.rotation.x = -Math.PI / 2;
      ringMesh.renderOrder = 4;
      ringGroup.add(ringMesh);
      const ringBand = new THREE.Mesh(
        sharedGeo('saturn-band', () => new THREE.RingGeometry(0.9, 0.94, 72)),
        new THREE.MeshStandardMaterial({
          color: mixColor(SHAPE.ringColor, '#ffffff', 0.45),
          transparent: true,
          opacity: 0.8,
          roughness: 0.5,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      ringBand.scale.copy(ringMesh.scale);
      ringBand.rotation.x = -Math.PI / 2;
      ringBand.position.y = 0.015;
      ringBand.renderOrder = 4;
      ringGroup.add(ringBand);
      // a few rocks riding the ring
      for (let i = 0; i < 7; i++) {
        const angle = i * 0.94 + 0.4;
        ringGroup.add(
          sphere(
            0.13 + (i % 3) * 0.06,
            mixColor(SHAPE.ringColor, '#8a7a5c', 0.4),
            Math.cos(angle) * ringRadius * 0.91,
            0.05,
            Math.sin(angle) * ringRadius * 0.71,
            { cast: false, flat: true, roughness: 1 },
          ),
        );
      }
      world.add(ringGroup);
    }

    /* Glass elevator tower with animated cabin */
    const elevator = new THREE.Group();
    elevator.position.set(9.75, 0, 0);
    const shaftGlass = new THREE.Mesh(
      new THREE.BoxGeometry(1.75, buildingHeight, 1.75),
      new THREE.MeshStandardMaterial({
        color: '#bcd8e6',
        transparent: true,
        opacity: 0.24,
        roughness: 0.1,
        depthWrite: false,
      }),
    );
    shaftGlass.position.y = buildingHeight / 2 - 0.3;
    shaftGlass.renderOrder = 6;
    elevator.add(shaftGlass);
    for (const [fx, fz] of [
      [-0.88, -0.88],
      [0.88, -0.88],
      [-0.88, 0.88],
      [0.88, 0.88],
    ] as [number, number][]) {
      elevator.add(box(0.13, buildingHeight, 0.13, '#4f6152', fx, buildingHeight / 2 - 0.3, fz));
    }
    for (let f = 0; f < shownFloors.length; f++) {
      const y = floor === 'all' ? f * FLOOR_HEIGHT : 0;
      elevator.add(box(1.9, 0.14, 1.9, '#4f6152', 0, y - 0.24, 0));
      const floorDot = labelSprite(`${shownFloors[f]}F`, 0.72, 'rgba(49,87,44,0.94)', '#ffffff');
      floorDot.position.set(0, y + 2.6, 1.02);
      elevator.add(floorDot);
    }
    elevator.add(box(2.05, 0.26, 2.05, THEME.frameColor, 0, buildingHeight - 0.18, 0));
    elevator.add(box(1.7, 0.1, 1.7, '#c9a86a', 0, buildingHeight - 0.36, 0));
    const cabin = new THREE.Group();
    cabin.add(box(1.42, 2.05, 1.42, '#f6ecd4', 0, 0, 0, { roughness: 0.55 }));
    cabin.add(box(1.46, 0.14, 1.46, '#c9a86a', 0, 1.09, 0));
    cabin.add(box(1.46, 0.12, 1.46, '#8a6f4d', 0, -1.06, 0));
    // doors + warm interior window
    cabin.add(box(0.58, 1.7, 0.04, '#d9c9a4', -0.31, -0.08, 0.72, { cast: false }));
    cabin.add(box(0.58, 1.7, 0.04, '#d9c9a4', 0.31, -0.08, 0.72, { cast: false }));
    cabin.add(
      box(0.9, 0.62, 0.04, '#ffe2a8', 0, 0.52, 0.73, {
        cast: false,
        emissive: '#c98f2e',
        emissiveIntensity: 0.85,
      }),
    );
    cabin.add(
      sphere(0.05, '#58a05c', 0, 0.92, 0.74, {
        cast: false,
        emissive: '#2e6b34',
        emissiveIntensity: 1.2,
      }),
    );
    cabin.add(sphere(0.17, '#f2c9a4', 0.28, 0.28, 0.45, { cast: false }));
    cabin.add(capsule(0.16, 0.3, '#5b8dd9', 0.28, -0.18, 0.45, { cast: false }));
    cabin.position.set(0, 1.15, 0);
    const elevatorGlow = glowSprite('#ffd98a', 2.6, THEME.lighting === 'day' ? 0.1 : 0.34);
    elevatorGlow.position.set(0, 1.15, 1.15);
    elevator.add(elevatorGlow);
    elevator.add(cabin);
    const elevatorSign = labelSprite('Elevator', 0.92, 'rgba(49,87,44,0.94)', '#ffffff');
    elevatorSign.position.set(0, buildingHeight + 0.5, 0);
    elevator.add(elevatorSign);
    world.add(elevator);
    refs.elevatorCabin = cabin;
    refs.elevatorGlow = elevatorGlow;
    refs.elevatorTop = buildingHeight - 1.45;

    /* Roof frame + pergola + string lights (whole building) */
    if (floor === 'all') {
      const beamY = buildingHeight - 0.12;
      world.add(box(16.9, 0.24, 0.32, THEME.frameColor, 0, beamY, -5.2));
      world.add(box(16.9, 0.24, 0.32, THEME.frameColor, 0, beamY, 5.2));
      world.add(box(0.32, 0.24, 10.7, THEME.frameColor, -8.25, beamY, 0));
      world.add(box(0.32, 0.24, 10.7, THEME.frameColor, 8.25, beamY, 0));
      if (SHAPE.roof === 'pergola') {
        for (let i = 0; i < 7; i++) {
          world.add(box(0.18, 0.12, 3.4, '#9a7648', -6.6 + i * 2.2, beamY + 0.16, -3.6));
        }
      }
      /* Roof form blocks */
      if (SHAPE.roof === 'dome') {
        // Glass dome over the whole building (#90): a glass wall
        // rising past the roof plus a domed cap, sized by
        // domeGeometry so every floor — corners included — stays
        // inside at any floor count or shell scale. Transparent +
        // no depth write so employees and nameplates stay readable.
        const domeGeo = domeGeometry(buildingHeight, shellScale);
        const glass = new THREE.MeshStandardMaterial({
          color: SHAPE.roofColor,
          transparent: true,
          opacity: 0.22,
          roughness: 0.08,
          metalness: 0.1,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const wallHeight = domeGeo.wallTopY - domeGeo.baseY;
        const wall = new THREE.Mesh(
          sharedGeo('glass-dome-wall', () => new THREE.CylinderGeometry(1, 1, 1, 36, 1, true)),
          glass,
        );
        wall.scale.set(domeGeo.radiusX, wallHeight, domeGeo.radiusZ);
        wall.position.set(0, domeGeo.baseY + wallHeight / 2, 0);
        wall.renderOrder = 7;
        world.add(wall);
        const cap = new THREE.Mesh(
          sharedGeo('glass-dome', () => new THREE.SphereGeometry(1, 36, 18, 0, Math.PI * 2, 0, Math.PI / 2)),
          glass,
        );
        cap.scale.set(domeGeo.radiusX, domeGeo.capHeight, domeGeo.radiusZ);
        cap.position.set(0, domeGeo.wallTopY, 0);
        cap.renderOrder = 7;
        world.add(cap);
        // Rim where wall meets cap, and vertical ribs up the wall.
        const rim = new THREE.Mesh(
          sharedGeo('glass-dome-rim', () => new THREE.TorusGeometry(1, 0.012, 8, 48)),
          mat(mixColor(SHAPE.roofColor, '#ffffff', 0.35), { opacity: 0.85 }),
        );
        rim.scale.set(domeGeo.radiusX, domeGeo.radiusZ, 1);
        rim.rotation.x = Math.PI / 2;
        rim.position.set(0, domeGeo.wallTopY, 0);
        rim.castShadow = false;
        world.add(rim);
        for (let i = 0; i < 8; i++) {
          const angle = (i / 8) * Math.PI * 2;
          world.add(
            box(
              0.09,
              wallHeight,
              0.09,
              mixColor(SHAPE.roofColor, '#ffffff', 0.35),
              Math.cos(angle) * domeGeo.radiusX * 0.995,
              domeGeo.baseY + wallHeight / 2,
              Math.sin(angle) * domeGeo.radiusZ * 0.995,
              { cast: false, opacity: 0.85 },
            ),
          );
        }
        world.add(
          sphere(0.22, '#e8c26a', 0, domeGeo.topY + 0.15, 0, {
            cast: false,
            emissive: '#8a6414',
            emissiveIntensity: 1.1,
          }),
        );
      } else if (SHAPE.roof === 'castle') {
        // Crenellated parapet + banners along the front beam.
        for (const bz of [-5.2, 5.2]) {
          for (let i = 0; i < 13; i++) {
            world.add(
              box(0.62, 0.55, 0.34, SHAPE.roofColor, -7.8 + i * 1.3, beamY + 0.38, bz, {
                roughness: 1,
              }),
            );
          }
        }
        for (const bx of [-8.25, 8.25]) {
          for (let i = 0; i < 8; i++) {
            world.add(
              box(0.34, 0.55, 0.62, SHAPE.roofColor, bx, beamY + 0.38, -4.55 + i * 1.3, {
                roughness: 1,
              }),
            );
          }
        }
        for (const bx of [-4.6, 0, 4.6]) {
          world.add(box(0.85, 1.5, 0.06, THEME.roofSignColor, bx, beamY - 0.85, 5.42, { cast: false }));
          world.add(
            cone(0.42, 0.7, THEME.roofSignColor, bx, beamY - 1.95, 5.42, { rx: Math.PI, cast: false }),
          );
        }
      } else if (SHAPE.roof === 'spire') {
        // One grand spire rising from the back-center roof.
        world.add(cylinder(1.5, 1.9, 1.1, SHAPE.roofColor, 0, beamY + 0.55, -3.4, { roughness: 0.9 }));
        world.add(
          cone(1.75, 4.6 * shellScale, mixColor(SHAPE.roofColor, '#7a3b2e', 0.4), 0, beamY + 3.35, -3.4),
        );
        world.add(cylinder(0.035, 0.035, 1.3, '#4a5568', 0, beamY + 4.85, -3.4, { cast: false }));
        world.add(box(0.95, 0.55, 0.05, THEME.roofSignColor, 0.5, beamY + 6.55, -3.4, { cast: false }));
        world.add(
          sphere(0.14, '#e8c26a', 0, beamY + 4.45, -3.4, {
            cast: false,
            emissive: '#8a6414',
            emissiveIntensity: 1,
          }),
        );
      } else if (SHAPE.roof === 'sail') {
        // Pirate-ship masts and sails above the roof.
        for (const [mx, mh] of [
          [-3.6, 6.6],
          [2.8, 7.8],
        ] as [number, number][]) {
          world.add(cylinder(0.09, 0.13, mh, '#8a6f4d', mx, beamY + mh / 2, -1.6));
          world.add(cylinder(0.05, 0.05, 3.4, '#8a6f4d', mx, beamY + mh - 0.7, -1.6, { rz: Math.PI / 2 }));
          world.add(cylinder(0.05, 0.05, 2.7, '#8a6f4d', mx, beamY + mh - 2.3, -1.6, { rz: Math.PI / 2 }));
          const sail = box(3.7, 1.85, 0.05, SHAPE.roofColor, mx, beamY + mh - 1.5, -1.52, {
            cast: false,
            roughness: 1,
          });
          sail.rotation.y = 0.06;
          world.add(sail);
          world.add(box(3.7, 0.5, 0.06, THEME.roofSignColor, mx, beamY + mh - 1.5, -1.5, { cast: false }));
          world.add(
            box(2.9, 1.55, 0.05, mixColor(SHAPE.roofColor, '#d9c9a4', 0.4), mx, beamY + mh - 3.05, -1.52, {
              cast: false,
              roughness: 1,
            }),
          );
          world.add(box(1.15, 0.65, 0.05, '#2e2622', mx + 0.6, beamY + mh + 0.18, -1.6, { cast: false }));
        }
        world.add(cylinder(0.07, 0.07, 2.6, '#8a6f4d', 7.6, beamY + 1.3, 2.6, { rz: 0.35 }));
        world.add(box(1.1, 0.62, 0.05, THEME.roofSignColor, 7.95, beamY + 2.35, 2.6, { cast: false }));
      } else if (SHAPE.roof === 'antenna') {
        // Station mast, dish and blinking beacon.
        world.add(
          cylinder(0.09, 0.2, 4.4, '#6b7684', -5.4, beamY + 2.2, -3.6, { metalness: 0.65, roughness: 0.4 }),
        );
        world.add(
          cylinder(0.04, 0.04, 2.2, '#6b7684', -5.4, beamY + 3.4, -3.6, { rz: Math.PI / 2, cast: false }),
        );
        world.add(
          sphere(0.17, '#ff5c5c', -5.4, beamY + 4.55, -3.6, {
            cast: false,
            emissive: '#a81d1d',
            emissiveIntensity: 2,
          }),
        );
        const dish = new THREE.Mesh(
          sharedGeo('dish', () => new THREE.SphereGeometry(1, 24, 12, 0, Math.PI * 2, 0, Math.PI / 3.2)),
          mat(SHAPE.roofColor, { roughness: 0.35, metalness: 0.5 }),
        );
        dish.scale.setScalar(1.55 * shellScale);
        dish.position.set(5.2, beamY + 0.5, -3.4);
        dish.rotation.x = Math.PI + 0.7;
        dish.castShadow = true;
        world.add(dish);
        world.add(cylinder(0.12, 0.2, 1.3, '#6b7684', 5.2, beamY + 0.4, -3.4, { metalness: 0.6 }));
        for (const px of [-1.8, 1.8]) {
          const panel = box(2.6, 0.08, 1.5, '#2a4a7a', px * 2.2, beamY + 1.15, -4.3, {
            rx: -0.5,
            metalness: 0.4,
            roughness: 0.3,
          });
          world.add(panel);
          world.add(cylinder(0.06, 0.06, 1.15, '#6b7684', px * 2.2, beamY + 0.55, -4.3));
        }
      }
      /* Roofline spires/flags */
      for (let i = 0; i < SHAPE.spires; i++) {
        const sx = SHAPE.spires === 1 ? 0 : -7.2 + (i / (SHAPE.spires - 1)) * 14.4;
        world.add(cone(0.34, 1.5, mixColor(SHAPE.roofColor, '#7a3b2e', 0.35), sx, beamY + 0.85, -5.2));
        world.add(
          sphere(0.09, '#e8c26a', sx, beamY + 1.68, -5.2, {
            cast: false,
            emissive: '#8a6414',
            emissiveIntensity: 0.9,
          }),
        );
      }
      // string lights along the front beam
      for (let i = 0; i <= 14; i++) {
        const x = -7.7 + i * 1.1;
        const sag = Math.sin((i / 14) * Math.PI * 4) * 0.09;
        world.add(
          sphere(0.055, '#ffe2a8', x, beamY - 0.24 - Math.abs(sag), 5.2, {
            cast: false,
            emissive: '#d99a2e',
            emissiveIntensity: 1.4,
          }),
        );
      }
      const roofSign = labelSprite(
        THEME.roofSignText || 'Agent Quarter',
        2.0,
        THEME.roofSignColor,
        '#ffffff',
      );
      roofSign.position.set(0, buildingHeight + 0.52, -4.7);
      world.add(roofSign);
      const signGlow = glowSprite(
        THEME.roofSignColor,
        7.5,
        THEME.lighting === 'night' ? 0.5 : THEME.lighting === 'sunset' ? 0.28 : 0.07,
      );
      signGlow.position.set(0, buildingHeight + 0.52, -4.4);
      world.add(signGlow);
      // rooftop planters
      for (const px of [-6.8, 6.8]) {
        world.add(box(1.7, 0.42, 0.6, '#a26769', px, beamY + 0.1, 4.6));
        const bush = makeBush(0.95, Math.round(px));
        bush.position.set(px, beamY + 0.28, 4.6);
        world.add(bush);
      }
    }

    /* Garden: trees, bushes, flowers (land bases only — a planet
       gets craters, a hull gets waves, a deck gets edge lights) */
    if (SHAPE.base === 'plinth' || SHAPE.base === 'island') {
      const treeSpots: [number, number, number, number][] = [
        [-9.9, 4.9, 1.15, 1],
        [-10.1, -4.4, 1.3, 4],
        [10.2, 5.1, 1.05, 7],
        [-6.4, 6.35, 0.8, 2],
        [6.6, 6.4, 0.85, 5],
        [10.3, -4.8, 1.2, 9],
      ];
      for (const [tx, tz, ts, tSeed] of treeSpots.slice(
        0,
        THEME.plantDensity === 0 ? 2 : THEME.plantDensity === 2 ? 6 : 4,
      )) {
        const tree = makeTree(ts, tSeed);
        tree.position.set(tx, -0.24, tz);
        world.add(tree);
      }
      const bushSpots: [number, number, number][] = [
        [-8.6, 6.2, 1],
        [-3.4, 6.45, 3],
        [3.6, 6.45, 5],
        [8.7, 6.15, 2],
        [-10.2, 0.6, 6],
        [10.45, 2.6, 8],
        [-10.2, -1.8, 4],
      ];
      for (const [bx, bz, bSeed] of bushSpots.slice(
        0,
        THEME.plantDensity === 0 ? 0 : THEME.plantDensity === 2 ? 7 : 4,
      )) {
        const bush = makeBush(1, bSeed);
        bush.position.set(bx, -0.24, bz);
        world.add(bush);
      }
      // flower dots along the path
      for (let i = 0; i < 16; i++) {
        const side = i % 2 === 0 ? -1 : 1;
        world.add(
          sphere(
            0.055,
            ['#f2b8c6', '#ffe29a', '#d08c9e', '#ffffff'][i % 4],
            side * (1.25 + ((i * 37) % 40) / 100),
            -0.12,
            4.9 + ((i * 53) % 190) / 100,
            { cast: false },
          ),
        );
      }
    }
    /* Plaza: paving rings, lamps, benches, fountain, strolling people */
    const walkers: THREE.Group[] = [];
    if (floor === 'all' && (SHAPE.base === 'plinth' || SHAPE.base === 'island')) {
      for (const [rx, rz, rr, rc] of [
        [0, 6.35, 1.55, THEME.lighting === 'night' ? '#39406b' : '#e3d3ae'],
        [0, 6.35, 1.18, THEME.lighting === 'night' ? '#454d7d' : '#d8c49a'],
        [-5.6, 6.15, 0.85, THEME.lighting === 'night' ? '#39406b' : '#e3d3ae'],
        [5.6, 6.15, 0.85, THEME.lighting === 'night' ? '#39406b' : '#e3d3ae'],
      ] as [number, number, number, string][]) {
        const disc = new THREE.Mesh(
          sharedGeo('disc', () => new THREE.CircleGeometry(1, 40)),
          mat(rc, { roughness: 1 }),
        );
        disc.rotation.x = -Math.PI / 2;
        disc.scale.setScalar(rr);
        disc.position.set(rx, -0.225, rz);
        disc.receiveShadow = true;
        world.add(disc);
      }
      // fountain
      world.add(cylinder(0.78, 0.88, 0.3, '#b9c4bb', 5.6, -0.1, 6.15));
      world.add(cylinder(0.66, 0.66, 0.06, '#8fc7dd', 5.6, 0.06, 6.15, { cast: false, roughness: 0.15 }));
      world.add(cylinder(0.09, 0.14, 0.5, '#9fb0a2', 5.6, 0.22, 6.15));
      world.add(sphere(0.16, '#cfeaf5', 5.6, 0.55, 6.15, { cast: false, opacity: 0.85 }));
      for (const lx of [-3.4, 3.4, -8.6, 8.6]) {
        world.add(cylinder(0.035, 0.05, 1.7, '#3c4a3e', lx, 0.6, 6.55));
        world.add(
          sphere(0.13, '#ffe2a8', lx, 1.52, 6.55, {
            cast: false,
            emissive: '#d99a2e',
            emissiveIntensity: THEME.lighting === 'day' ? 0.5 : 1.6,
          }),
        );
        const lampGlow = glowSprite('#ffd98a', 1.15, THEME.lighting === 'day' ? 0.12 : 0.45);
        lampGlow.position.set(lx, 1.52, 6.55);
        world.add(lampGlow);
      }
      for (const bx of [-5.6, -1.9, 1.9]) {
        const bench = new THREE.Group();
        bench.position.set(bx, -0.24, 6.95);
        bench.add(box(1.5, 0.08, 0.42, '#b98a5e', 0, 0.42, 0));
        bench.add(box(1.5, 0.34, 0.07, '#a87f52', 0, 0.68, 0.22, { rx: 0.12 }));
        for (const side of [-1, 1]) bench.add(box(0.08, 0.42, 0.4, '#4a5568', side * 0.62, 0.21, 0));
        world.add(bench);
      }
      const walkerA = buildWalker('#e07856', 5);
      walkerA.userData.speed = 0.045;
      walkerA.userData.offset = 0.15;
      walkerA.position.z = 6.35;
      world.add(walkerA);
      walkers.push(walkerA);
      const walkerB = buildWalker('#5b8dd9', 11);
      walkerB.userData.speed = 0.036;
      walkerB.userData.offset = 1.25;
      walkerB.position.z = 5.72;
      walkerB.scale.setScalar(0.94);
      world.add(walkerB);
      walkers.push(walkerB);
    }
    refs.walkers = walkers;
    refs.people = people;
    // #105: person.position is local to its department pod; collision
    // and the near prompt need world positions, radius scaled by pod.
    world.updateMatrixWorld(true);
    refs.seats = people.map((person) => {
      const pos = new THREE.Vector3();
      person.getWorldPosition(pos);
      const scale = new THREE.Vector3();
      person.getWorldScale(scale);
      return {
        id: person.userData.employeeId as string,
        x: pos.x,
        z: pos.z,
        radius: 0.85 * Math.max(scale.x, scale.z),
      };
    });
    refs.screens = people
      .map((person) => person.userData.liveScreen as LiveScreen | undefined)
      .filter((screen): screen is LiveScreen => Boolean(screen));
    refs.clouds = clouds;
    applyLabelMode(world, refs.walk.active);
    refs.requestRender();
  }, [state, floor, selectedId, locale, dark]);

  const nearEmployee = nearId ? state.employees.find((e) => e.id === nearId) : undefined;
  const joystick = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const dx = (e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    const dy = (e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    const len = Math.hypot(dx, dy);
    const scale = len > 1 ? 1 / len : 1;
    const x = dx * scale;
    const y = dy * scale;
    setJoyKnob({ x, y });
    const refs = sceneRef.current;
    if (refs) {
      refs.walk.joy = { x, y };
      refs.requestRender();
    }
  };
  const joystickEnd = () => {
    setJoyKnob({ x: 0, y: 0 });
    const refs = sceneRef.current;
    if (refs) refs.walk.joy = { x: 0, y: 0 };
  };

  return (
    <div
      ref={mountRef}
      className={`office3d${walk ? ' walking' : ''}`}
      aria-label="3D office"
      style={{
        background:
          (dark && themeFromState(state.theme).lighting === 'day'
            ? 'night'
            : themeFromState(state.theme).lighting) === 'night'
            ? 'linear-gradient(180deg, #101736 0%, #1d2440 45%, #2a3560 75%, #3a4470 100%)'
            : themeFromState(state.theme).lighting === 'sunset'
              ? 'linear-gradient(180deg, #7a6bb5 0%, #e88ca0 40%, #ffb37a 72%, #ffd9a0 100%)'
              : 'linear-gradient(180deg, #bfe0f0 0%, #e8f2ec 38%, #fdf3dc 72%, #f6e3c2 100%)',
      }}
    >
      {walk && walkLabels && (
        <div className="walk-overlay">
          <div className="walk-floors" role="group" aria-label="Floor">
            {floors.map((f) => (
              <button
                key={f}
                type="button"
                className={floor === f ? 'active' : ''}
                onClick={() => onWalkFloor?.(f)}
              >
                {f}F
              </button>
            ))}
          </div>
          <button type="button" className="walk-exit" onClick={() => onExitWalk?.()}>
            {walkLabels.exit}
          </button>
          {nearEmployee && (
            <button type="button" className="walk-near" onClick={() => selectRef.current(nearEmployee.id)}>
              {coarsePointer ? walkLabels.nearTouch(nearEmployee.name) : walkLabels.near(nearEmployee.name)}
            </button>
          )}
          <p className="walk-hint">{coarsePointer ? walkLabels.hintTouch : walkLabels.hint}</p>
          <div
            className="walk-joystick"
            role="application"
            aria-label="Walk joystick"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              joystick(e);
            }}
            onPointerMove={(e) => {
              if (e.buttons > 0) joystick(e);
            }}
            onPointerUp={joystickEnd}
            onPointerCancel={joystickEnd}
          >
            <span
              className="walk-joystick-knob"
              style={{ transform: `translate(${joyKnob.x * 30}px, ${joyKnob.y * 30}px)` }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
