/**
 * Office scenery themes: everyone designs their own building.
 * A theme is plain JSON (no secrets), saved in local state, exportable
 * to share. Invalid values are rejected field by field so a hand-edited
 * or imported theme can never break the office.
 */

export type LightingMood = 'day' | 'sunset' | 'night';
export type FurnitureStyle = 'modern' | 'cozy' | 'minimal';
export type FloorMaterial = 'wood' | 'concrete' | 'carpet';

export interface OfficeTheme {
  presetId: string;
  frameColor: string;
  floorMaterial: FloorMaterial;
  floorColor: string;
  glassTint: string;
  /** Department accent palette; departments take colors in order. Empty = keep department colors. */
  accentPalette: string[];
  furniture: FurnitureStyle;
  /** 0 = no plants, 1 = normal, 2 = lush. */
  plantDensity: 0 | 1 | 2;
  lighting: LightingMood;
  roofSignText: string;
  roofSignColor: string;
  groundColor: string;
  treeColor: string;
  /** Optional per-floor floor-color overrides, keyed by floor number. */
  floorOverrides: Record<string, string>;
}

export const DEFAULT_THEME: OfficeTheme = {
  presetId: 'warm-wood',
  frameColor: '#31572c',
  floorMaterial: 'wood',
  floorColor: '#cfa878',
  glassTint: '#c4dde8',
  accentPalette: [],
  furniture: 'cozy',
  plantDensity: 1,
  lighting: 'day',
  roofSignText: 'Agent Quarter',
  roofSignColor: '#31572c',
  groundColor: '#b9cfa4',
  treeColor: '#4f772d',
  floorOverrides: {},
};

export interface ThemePreset {
  id: string;
  nameEn: string;
  nameZh: string;
  theme: OfficeTheme;
}

const preset = (id: string, nameEn: string, nameZh: string, patch: Partial<OfficeTheme>): ThemePreset => ({
  id,
  nameEn,
  nameZh,
  theme: { ...DEFAULT_THEME, ...patch, presetId: id, floorOverrides: {} },
});

export const THEME_PRESETS: ThemePreset[] = [
  preset('warm-wood', 'Warm Wood', '暖木小屋', {}),
  preset('minimal-white', 'Minimal White', '極簡白', {
    frameColor: '#e8e8e4',
    floorMaterial: 'concrete',
    floorColor: '#e3e1da',
    glassTint: '#e6f0f2',
    accentPalette: ['#8a9a8b', '#a8b5a0', '#c2c9bb', '#7d8f96', '#b5a99a', '#98a8a0'],
    furniture: 'minimal',
    plantDensity: 1,
    lighting: 'day',
    roofSignColor: '#5a6b5d',
    groundColor: '#dfe5d8',
    treeColor: '#7d9a68',
  }),
  preset('night-neon', 'Night Neon', '霓虹夜城', {
    frameColor: '#1d2440',
    floorMaterial: 'carpet',
    floorColor: '#2a2f4a',
    glassTint: '#3a4a7a',
    accentPalette: ['#ff5da2', '#00d4ff', '#ffe14d', '#7c5cff', '#2effa8', '#ff8a3d'],
    furniture: 'modern',
    plantDensity: 1,
    lighting: 'night',
    roofSignColor: '#ff5da2',
    groundColor: '#232946',
    treeColor: '#2e6b5e',
  }),
  preset('sakura', 'Sakura', '櫻花季', {
    frameColor: '#a26769',
    floorMaterial: 'wood',
    floorColor: '#e8cdb4',
    glassTint: '#f6dce4',
    accentPalette: ['#e8a0b4', '#d98ca6', '#f2c6d3', '#b56576', '#eac4b8', '#c98a9a'],
    furniture: 'cozy',
    plantDensity: 2,
    lighting: 'sunset',
    roofSignColor: '#b56576',
    groundColor: '#f2dcd8',
    treeColor: '#e8a0b4',
  }),
  preset('ocean', 'Ocean', '海洋藍', {
    frameColor: '#1d5c73',
    floorMaterial: 'wood',
    floorColor: '#d9c29a',
    glassTint: '#a8d8ea',
    accentPalette: ['#2e86ab', '#48b8c9', '#7fd1c0', '#3a7ca5', '#5aa9c9', '#2a9d8f'],
    furniture: 'modern',
    plantDensity: 1,
    lighting: 'day',
    roofSignColor: '#1d5c73',
    groundColor: '#bfe3d8',
    treeColor: '#2a9d8f',
  }),
  preset('industrial', 'Industrial Loft', '工業風', {
    frameColor: '#3c3c44',
    floorMaterial: 'concrete',
    floorColor: '#9a9a94',
    glassTint: '#c9d4d8',
    accentPalette: ['#c96f2e', '#8a8d91', '#b5651d', '#5f6b73', '#a26769', '#7d7461'],
    furniture: 'modern',
    plantDensity: 0,
    lighting: 'sunset',
    roofSignColor: '#c96f2e',
    groundColor: '#a8a49a',
    treeColor: '#5a6b4f',
  }),
];

const HEX = /^#[0-9a-fA-F]{6}$/;
const isHex = (v: unknown): v is string => typeof v === 'string' && HEX.test(v);

/**
 * Validate/normalize an unknown theme value. Returns the theme, or an
 * error string naming the first invalid field (for import/API rejection).
 */
const THEME_FIELDS = new Set([
  'presetId',
  'frameColor',
  'floorMaterial',
  'floorColor',
  'glassTint',
  'accentPalette',
  'furniture',
  'plantDensity',
  'lighting',
  'roofSignText',
  'roofSignColor',
  'groundColor',
  'treeColor',
  'floorOverrides',
]);

export function validateTheme(
  input: unknown,
  opts: { base?: OfficeTheme; strict?: boolean } = {},
): { theme: OfficeTheme } | { error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return { error: 'Theme must be an object.' };
  const raw = input as Record<string, unknown>;
  if (opts.strict) {
    // PATCH semantics: unknown fields and empty patches are errors, never
    // a silent reset to defaults.
    const unknown = Object.keys(raw).filter((k) => !THEME_FIELDS.has(k));
    if (unknown.length > 0) return { error: `Unknown theme field: ${unknown[0]}` };
    if (Object.keys(raw).length === 0) return { error: 'Theme patch is empty.' };
  }
  const base = opts.base ?? DEFAULT_THEME;
  const theme: OfficeTheme = {
    ...base,
    floorOverrides: { ...base.floorOverrides },
    accentPalette: [...base.accentPalette],
  };
  const colorFields = [
    'frameColor',
    'floorColor',
    'glassTint',
    'roofSignColor',
    'groundColor',
    'treeColor',
  ] as const;
  for (const field of colorFields) {
    if (raw[field] === undefined) continue;
    if (!isHex(raw[field])) return { error: `Theme field ${field} must be a #rrggbb color.` };
    theme[field] = raw[field];
  }
  if (raw.presetId !== undefined) {
    if (typeof raw.presetId !== 'string' || raw.presetId.length > 40)
      return { error: 'Theme presetId is invalid.' };
    theme.presetId = raw.presetId;
  }
  if (raw.floorMaterial !== undefined) {
    if (!['wood', 'concrete', 'carpet'].includes(raw.floorMaterial as string))
      return { error: 'Theme floorMaterial must be wood, concrete, or carpet.' };
    theme.floorMaterial = raw.floorMaterial as FloorMaterial;
  }
  if (raw.furniture !== undefined) {
    if (!['modern', 'cozy', 'minimal'].includes(raw.furniture as string))
      return { error: 'Theme furniture must be modern, cozy, or minimal.' };
    theme.furniture = raw.furniture as FurnitureStyle;
  }
  if (raw.lighting !== undefined) {
    if (!['day', 'sunset', 'night'].includes(raw.lighting as string))
      return { error: 'Theme lighting must be day, sunset, or night.' };
    theme.lighting = raw.lighting as LightingMood;
  }
  if (raw.plantDensity !== undefined) {
    if (![0, 1, 2].includes(raw.plantDensity as number))
      return { error: 'Theme plantDensity must be 0, 1, or 2.' };
    theme.plantDensity = raw.plantDensity as 0 | 1 | 2;
  }
  if (raw.roofSignText !== undefined) {
    if (typeof raw.roofSignText !== 'string' || raw.roofSignText.length > 40)
      return { error: 'Roof sign text must be at most 40 characters.' };
    theme.roofSignText = raw.roofSignText;
  }
  if (raw.accentPalette !== undefined) {
    if (!Array.isArray(raw.accentPalette) || raw.accentPalette.length > 12 || !raw.accentPalette.every(isHex))
      return { error: 'Theme accentPalette must be up to 12 #rrggbb colors.' };
    theme.accentPalette = [...raw.accentPalette];
  }
  if (raw.floorOverrides !== undefined) {
    if (
      typeof raw.floorOverrides !== 'object' ||
      raw.floorOverrides === null ||
      Array.isArray(raw.floorOverrides) ||
      Object.keys(raw.floorOverrides).length > 50
    )
      return { error: 'Theme floorOverrides must be an object mapping floors to colors.' };
    // A patch carrying floorOverrides replaces the whole map (#63):
    // merging key-by-key made per-floor colors impossible to clear,
    // because presets and the floor-color picker send {} to clear them.
    const next: Record<string, string> = {};
    for (const [floor, color] of Object.entries(raw.floorOverrides as Record<string, unknown>)) {
      if (!/^\d{1,2}$/.test(floor) || !isHex(color))
        return { error: 'Theme floorOverrides must map floor numbers to #rrggbb colors.' };
      next[floor] = color;
    }
    theme.floorOverrides = next;
  }
  return { theme };
}

/** Theme from persisted state, falling back to the default when absent/invalid. */
export function themeFromState(raw: unknown): OfficeTheme {
  const result = validateTheme(raw ?? {});
  return 'theme' in result ? result.theme : { ...DEFAULT_THEME };
}
