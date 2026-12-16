import { Platform, Dimensions } from 'react-native';

/**
 * Exact visual design tokens replicated from GTST-EXAM-TEST-main/src/index.css & App.css.
 * Do not invent a new visual palette — keep exact brand consistency with the website.
 */
export const COLORS = {
  navy: '#0f172a',
  navy2: '#162744',
  examHeader: '#132340',
  blue: '#2e5bdb',
  blueDim: '#446fe5',
  blueDark: '#234dc7',
  blueTint: '#eef4ff',
  blueTintBorder: '#cbdbfb',
  saffron: '#e88a2b',
  green: '#1c8a4c',
  bg: '#f4f6fa',
  examBg: '#eef2f8',
  card: '#ffffff',
  ink: '#132140',
  inkMuted: '#5e6b85',
  inkFaint: '#8996ad',
  border: '#dee5f0',
  borderSoft: '#eaeff7',
  success: '#1c8a4c',
  successTint: '#e9f7ef',
  successBorder: '#bee7ce',
  warning: '#b9690e',
  warningTint: '#fdf1e2',
  warningBorder: '#f3d9b3',
  skipBg: '#fdf3d7',
  skipBorder: '#f2d48a',
  skipText: '#a16207',
  danger: '#c0392e',
  dangerDark: '#8b291f',
  dangerTint: '#fbeae8',
  dangerBorder: '#f0bdb6',
  purple: '#7c3aed',
  white: '#ffffff',
  headerSub: '#c1d1ef',
  headerSubLight: '#b9c6e0',
  footerText: '#9fb0d6',
  footerLink: '#d9e3f2',
  disabledPrimary: '#a7b7dc',
  overlay: 'rgba(11, 31, 58, 0.55)',
  violationOverlay: 'rgba(11, 31, 58, 0.62)',
} as const;

export const RADII = {
  sm: 6,
  md: 8,
  base: 10,
  lg: 16,
  pill: 999,
} as const;

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  base: 16,
  lg: 20,
  xl: 24,
  xxl: 32,
} as const;

export const FONTS = {
  regular: Platform.select({ ios: 'System', android: 'sans-serif', default: 'System' }),
  medium: Platform.select({ ios: 'System', android: 'sans-serif-medium', default: 'System' }),
  bold: Platform.select({ ios: 'System', android: 'sans-serif-bold', default: 'System' }),
  mono: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
} as const;

export const SHADOWS = {
  sm: Platform.select({
    ios: {
      shadowColor: '#0b1f3a',
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.06,
      shadowRadius: 2,
    },
    android: { elevation: 1 },
    default: {},
  }),
  md: Platform.select({
    ios: {
      shadowColor: '#0b1f3a',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.08,
      shadowRadius: 12,
    },
    android: { elevation: 3 },
    default: {},
  }),
  lg: Platform.select({
    ios: {
      shadowColor: '#0b1f3a',
      shadowOffset: { width: 0, height: 12 },
      shadowOpacity: 0.16,
      shadowRadius: 24,
    },
    android: { elevation: 8 },
    default: {},
  }),
  primaryBtn: Platform.select({
    ios: {
      shadowColor: '#2e5bdb',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.25,
      shadowRadius: 12,
    },
    android: { elevation: 4 },
    default: {},
  }),
} as const;

export function isTabletViewport(width?: number): boolean {
  const w = width ?? Dimensions.get('window').width;
  return w >= 720;
}

export function isSmallPhoneViewport(width?: number): boolean {
  const w = width ?? Dimensions.get('window').width;
  return w <= 360;
}

