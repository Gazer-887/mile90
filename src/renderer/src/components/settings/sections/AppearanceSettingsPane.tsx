import { DEFAULT_OUTPUT_MOTION, OUTPUT_MOTION_PRESETS, deriveOutputMotionPreset, resolveOutputMotion, type OutputMotionSettings } from '@shared/desktop.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Film,
  ImagePlus,
  Move,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { DEFAULT_APP_SETTINGS, type AppSettings, type WallpaperPaletteVariant } from '@renderer/types/bridge';
import {
  MAX_BACKGROUND_DATA_URL_LENGTH,
  copyTextToClipboard,
  getBridgeOrNull,
  isAllowedBackgroundImageUrl,
} from '@renderer/services/host-bridge';
import {
  THEME_PACKS,
  contrastRatio,
  extractWallpaperPaletteCandidates,
  extractWallpaperVideoPaletteCandidates,
  parseAppearanceConfig,
  resolveAccentColor,
  resolveAppearanceColors,
  serializeAppearanceConfig,
  withAccentColor,
  type DerivedWallpaperPalette,
} from '@renderer/utils/wallpaper';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { REASONING_EFFECT_PALETTE, getReasoningSliderEffects, ReasoningEffortSlider } from '@renderer/components/chat/ReasoningEffortSlider';
import { Button } from '@renderer/components/ui/Button';
import { useToast } from '@renderer/components/ui/Toast';
import { Chip } from '@renderer/components/ui/Chip';
import { DropdownItem, DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { SegmentedControl } from '@renderer/components/ui/SegmentedControl';
import { Slider } from '@renderer/components/ui/Slider';
import { applyAppearanceSettings } from '@renderer/hooks/useThemeAndWindowSync';
import { FieldNote } from '@renderer/components/settings/FieldNote';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { type SettingsSectionId } from './SettingsNavigation';
import { type SettingsUpdater } from '../utils/settings-prefs';
import { setWorkspacePeek } from '../utils/workspace-peek';
import {
  appearanceDraftEqual,
  mergeAppearanceDraft,
  type AppearanceDraftGuard,
} from './appearance-draft';

const THEME_OPTIONS = [
  { id: 'system', label: 'settings.languageAuto', swatch: 'linear-gradient(135deg, #f3efed 50%, #111013 50%)' },
  { id: 'dark', label: 'settings.a.appearance.dark', swatch: 'linear-gradient(135deg, #111013 50%, #b09ba9 50%)' },
  { id: 'light', label: 'settings.a.appearance.light', swatch: 'linear-gradient(135deg, #f3efed 50%, #3f5359 50%)' },
] as const;

type WallpaperMode = 'paper' | 'image' | 'video';

const FONT_SIZES = [12, 13, 14, 15, 16, 17, 18, 19, 20];
const ACCENT_PRESETS = ['#3f5359', '#2f6f58', '#2f5d9f', '#5b529c', '#8c4759', '#955a2c'] as const;

const WALLPAPER_MODES: ReadonlyArray<{
  id: WallpaperMode;
  label: 'settings.a.appearance.mode.paper' | 'settings.a.appearance.mode.image' | 'settings.a.appearance.mode.video';
}> = [
  { id: 'paper', label: 'settings.a.appearance.mode.paper' },
  { id: 'image', label: 'settings.a.appearance.mode.image' },
  { id: 'video', label: 'settings.a.appearance.mode.video' },
];

const WALLPAPER_VARIANTS = [
  { id: 'neutral', label: 'settings.a.appearance.muted' },
  { id: 'balanced', label: 'settings.a.appearance.balanced' },
  { id: 'vibrant', label: 'settings.a.appearance.vibrant' },
] as const;

interface AppearanceSettingsProps {
  visible: boolean;
  open: boolean;
  initialSection: SettingsSectionId;
  settings: AppSettings;
  onClearSettingsError?: () => void;
  updateSettingsLatest: SettingsUpdater;
  onDraftGuardChange?: (guard: AppearanceDraftGuard | null) => void;
}

/** 保留分区切换时的配色草稿、文件选择与复制反馈。 */
export function AppearanceSettingsPane({
  visible, open, initialSection,
  settings, onClearSettingsError, updateSettingsLatest, onDraftGuardChange,
}: AppearanceSettingsProps) {
  const { t } = useI18n();
  const toast = useToast();
  const [draftSettings, setDraftSettings] = useState<AppSettings>(settings);
  const draftSettingsRef = useRef(draftSettings);
  const savedSettingsRef = useRef(settings);
  const updateSettingsLatestRef = useRef(updateSettingsLatest);
  updateSettingsLatestRef.current = updateSettingsLatest;
  const onDraftGuardChangeRef = useRef(onDraftGuardChange);
  onDraftGuardChangeRef.current = onDraftGuardChange;
  const dirtyRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [applying, setApplying] = useState(false);
  const applyingRef = useRef(false);
  const paletteRequestRef = useRef(0);
  const wallpaperSourceRequestRef = useRef(0);
  const [wallpaperCandidates, setWallpaperCandidates] = useState<DerivedWallpaperPalette[]>([]);
  draftSettingsRef.current = draftSettings;
  savedSettingsRef.current = settings;

  const copyFeedbackTimerRef = useRef<number | null>(null);
  const copyFeedbackRequestRef = useRef(0);

  useEffect(() => () => {
    copyFeedbackRequestRef.current += 1;
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout?.(copyFeedbackTimerRef.current);
      copyFeedbackTimerRef.current = null;
    }
  }, [open, initialSection]);

  const bgFileInputRef = useRef<HTMLInputElement | null>(null);
  const accentColorInputRef = useRef<HTMLInputElement | null>(null);
  const surfaceColorInputRef = useRef<HTMLInputElement | null>(null);
  const foregroundColorInputRef = useRef<HTMLInputElement | null>(null);

  const updateDraft = useCallback((updater: (current: AppSettings) => AppSettings) => {
    const current = draftSettingsRef.current;
    const next = updater(current);
    // 换源后即使新图解码失败，也不能继续显示上一张壁纸的取色。
    if (next.customTheme.backgroundImageUrl !== current.customTheme.backgroundImageUrl ||
        next.customTheme.backgroundVideoToken !== current.customTheme.backgroundVideoToken) {
      next.customTheme = { ...next.customTheme, wallpaperAccentColor: null, wallpaperSurfaceColor: null };
    }
    const nextDirty = !appearanceDraftEqual(next, savedSettingsRef.current);
    draftSettingsRef.current = next;
    dirtyRef.current = nextDirty;
    setDraftSettings(next);
    setDirty(nextDirty);
  }, []);

  const cancelPalette = useCallback(() => {
    paletteRequestRef.current += 1;
    setPaletteSampling(false);
    setWallpaperCandidates([]);
  }, []);

  const discardDraft = useCallback(() => {
    wallpaperSourceRequestRef.current += 1;
    cancelPalette();
    const next = savedSettingsRef.current;
    draftSettingsRef.current = next;
    dirtyRef.current = false;
    setDraftSettings(next);
    setDirty(false);
    setSliderDraft({});
    setImageSlot(next.customTheme.backgroundImageUrl);
    setVideoSlot(next.customTheme.backgroundVideoToken);
    setDragFocusPos(null);
    setAccentHexInput(resolveAccentColor(next));
  }, [cancelPalette]);

  const applyDraft = useCallback(async (): Promise<boolean> => {
    if (applyingRef.current) return false;
    applyingRef.current = true;
    setApplying(true);
    const submitted = draftSettingsRef.current;
    try {
      const ok = await updateSettingsLatestRef.current((current) => mergeAppearanceDraft(current, submitted));
      if (ok) {
        const changedWhileSaving = !appearanceDraftEqual(draftSettingsRef.current, submitted);
        dirtyRef.current = changedWhileSaving;
        setDirty(changedWhileSaving);
        toast?.show({ tone: 'success', message: t('settings.a.appearance.applyDraftSuccess') });
        return !changedWhileSaving;
      } else {
        toast?.show({ tone: 'error', message: t('settings.a.appearance.applyDraftFailed') });
      }
      return ok;
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  }, [t, toast]);

  const [bgError, setBgError] = useState<string | null>(null);
  const [accentHexInput, setAccentHexInput] = useState(() => resolveAccentColor(draftSettings));

  const [dragFocusPos, setDragFocusPos] = useState<{ x: number; y: number } | null>(null);
  const draggingCropRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPosX: number;
    startPosY: number;
    rectW: number;
    rectH: number;
  } | null>(null);

  const [paletteSampling, setPaletteSampling] = useState(false);
  const [wallpaperTuneOpen, setWallpaperTuneOpen] = useState(false);
  const [advancedColorsOpen, setAdvancedColorsOpen] = useState(false);
  const [motionOpen, setMotionOpen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<'copied' | 'failed' | null>(null);
  // 滑条拖动草稿：拖动期只改本地值（零 IPC），松手 onValueCommit 才写盘一次（R23/R24）。
  const [sliderDraft, setSliderDraft] = useState<{
    zoom?: number;
    blur?: number;
    dim?: number;
    saturation?: number;
    surfaceOpacity?: number;
  }>({});
  // 图片/视频槽各存一份草稿：切页签不抹掉另一个槽（R24 双源不互抹）。
  const [imageSlot, setImageSlot] = useState<string | null>(null);
  const [videoSlot, setVideoSlot] = useState<string | null>(null);
  const [peeking, setPeeking] = useState(false);
  const [videoDecodeFailed, setVideoDecodeFailed] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);

  const [systemPrefersDark, setSystemPrefersDark] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false,
  );
  const [viewportAspect, setViewportAspect] = useState(() =>
    typeof window !== 'undefined' && window.innerHeight > 0
      ? window.innerWidth / window.innerHeight
      : 16 / 10,
  );

  const restoreSavedAppearance = useCallback(() => {
    const saved = savedSettingsRef.current;
    applyAppearanceSettings(document.documentElement, saved, {
      resolvedBaseTheme: saved.theme === 'dark' || (saved.theme === 'system' && systemPrefersDark) ? 'dark' : 'light',
    });
  }, [systemPrefersDark]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onThemeChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    const onResize = () => {
      if (window.innerHeight > 0) {
        setViewportAspect(window.innerWidth / window.innerHeight);
      }
    };
    mq.addEventListener('change', onThemeChange);
    window.addEventListener('resize', onResize);
    return () => {
      mq.removeEventListener('change', onThemeChange);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  useEffect(() => {
    if (dirtyRef.current) return;
    const next = savedSettingsRef.current;
    draftSettingsRef.current = next;
    setDraftSettings(next);
    setAccentHexInput(resolveAccentColor(next));
  }, [settings]);

  useEffect(() => {
    onDraftGuardChangeRef.current?.({ dirty, apply: applyDraft, discard: discardDraft });
    return () => onDraftGuardChangeRef.current?.(null);
  }, [dirty, applyDraft, discardDraft]);

  // 双槽副本只在「有一个非空值」时更新：切到另一态时存档里那个槽会被置空，
  // 但副本要留住，切回来才能原样恢复。
  useEffect(() => {
    if (draftSettings.customTheme.backgroundImageUrl) setImageSlot(draftSettings.customTheme.backgroundImageUrl);
  }, [draftSettings.customTheme.backgroundImageUrl]);
  useEffect(() => {
    if (draftSettings.customTheme.backgroundVideoToken) setVideoSlot(draftSettings.customTheme.backgroundVideoToken);
  }, [draftSettings.customTheme.backgroundVideoToken]);

  useEffect(() => {
    if (!open) return;
    setBgError(null);
    setCopyFeedback(null);
    setImportError(null);
  }, [open, initialSection]);

  useEffect(() => {
    if (visible) return;
    wallpaperSourceRequestRef.current += 1;
    cancelPalette();
  }, [visible, cancelPalette]);

  useEffect(() => {
    if (!peeking || !visible) return;
    // 浮层退场后按钮收不到 pointerup，由窗口接收松手或失焦。
    const stop = () => {
      setPeeking(false);
      setWorkspacePeek(false);
      restoreSavedAppearance();
    };
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ' || event.key === 'Enter') stop();
    };
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
      window.removeEventListener('keyup', onKeyUp);
      setWorkspacePeek(false);
      restoreSavedAppearance();
    };
  }, [peeking, visible, restoreSavedAppearance]);

  useEffect(() => {
    if (!visible) {
      setPeeking(false);
      setWorkspacePeek(false);
      restoreSavedAppearance();
    }
  }, [visible, restoreSavedAppearance]);

  if (!visible) return null;

  const isDarkBase =
    draftSettings.theme === 'dark' || (draftSettings.theme === 'system' && systemPrefersDark);
  const ct = draftSettings.customTheme;
  const activePackMeta = THEME_PACKS[ct.packId] ?? THEME_PACKS.neutral;
  const activePackSwatches = isDarkBase ? activePackMeta.dark : activePackMeta.light;

  const colors = resolveAppearanceColors(draftSettings, isDarkBase ? 'dark' : 'light');
  const surfaceKey = isDarkBase ? 'darkSurfaceColor' : 'lightSurfaceColor';
  const foregroundKey = isDarkBase ? 'darkForegroundColor' : 'lightForegroundColor';
  const effectivePreviewSurface = colors.surfaceColor ?? activePackSwatches.island;
  const effectivePreviewFg = colors.foregroundColor ?? activePackSwatches.text;

  const previewPosX = dragFocusPos ? dragFocusPos.x : ct.wallpaperPositionX;
  const previewPosY = dragFocusPos ? dragFocusPos.y : ct.wallpaperPositionY;
  const clampedCropAspect = Math.min(2.1, Math.max(1.25, viewportAspect));

  const effectiveAccent = resolveAccentColor(draftSettings);
  const isPresetAccent = ACCENT_PRESETS.some(
    (hex) => hex.toLowerCase() === effectiveAccent.toLowerCase(),
  );

  // 微缩预览与运行态共用同一组生效颜色解析结果；滑条拖动中的数值另由 draft* 优先。
  const activeAccent = colors.accentColor ?? activePackSwatches.accent;
  const activeSurface = effectivePreviewSurface;
  const activeForeground = effectivePreviewFg;
  const draftZoom = sliderDraft.zoom === undefined ? ct.wallpaperZoom : sliderDraft.zoom / 100;
  const draftBlur = sliderDraft.blur ?? ct.blurPx;
  const draftDim = sliderDraft.dim === undefined ? ct.overlayOpacity : sliderDraft.dim / 100;
  const draftSaturation = sliderDraft.saturation ?? ct.saturation;
  const draftSurfaceOpacity =
    sliderDraft.surfaceOpacity === undefined ? ct.surfaceOpacity : sliderDraft.surfaceOpacity / 100;
  const wallpaperMode: WallpaperMode = ct.backgroundVideoToken
    ? 'video'
    : ct.backgroundImageUrl
      ? 'image'
      : 'paper';
  const showWallpaper = ct.enabled && wallpaperMode !== 'paper';

  /**
   * 壁纸三态切换：图片槽与视频槽各留一份本地副本，切页签先把另一个槽收进副本，
   * 再切回来时原样恢复——用户只是切换「现在看哪个」，不是删掉另一个。
   * 存档只能表达一个生效源（`backgroundImageUrl` / `backgroundVideoToken` 二者取一），
   * 所以未生效那个槽由本页会话内保留。
   */
  const curAutoTheme = () => draftSettingsRef.current.customTheme.autoThemeFromWallpaper;

  const switchWallpaperMode = async (next: WallpaperMode) => {
    if (next === wallpaperMode) return;
    const request = ++wallpaperSourceRequestRef.current;
    cancelPalette();
    setBgError(null);
    setVideoDecodeFailed(false);
    if (wallpaperMode === 'video') setVideoSlot(ct.backgroundVideoToken);
    if (wallpaperMode === 'image') setImageSlot(ct.backgroundImageUrl);
    const image = ct.backgroundImageUrl ?? imageSlot;
    const video = ct.backgroundVideoToken ?? videoSlot;
    if (next === 'paper') {
      setWallpaperTuneOpen(false);
      updateDraft((cur) => ({
        ...cur,
        customTheme: {
          ...cur.customTheme,
          enabled: true,
          backgroundImageUrl: null,
          backgroundVideoToken: null,
        },
      }));
      return;
    }
    if (next === 'image') {
      setWallpaperTuneOpen(true);
      updateDraft((cur) => ({
        ...cur,
        customTheme: {
          ...cur.customTheme,
          enabled: true,
          backgroundImageUrl: image ?? null,
          backgroundVideoToken: null,
        },
      }));
      if (image && curAutoTheme()) {
        void applyWallpaperPalette(image, ct.wallpaperVariant, isDarkBase);
      }
      return;
    }
    // video：没有现成令牌就先请用户选一个，选完再落盘。
    if (!video) {
      const host = getBridgeOrNull();
      if (!host?.pickWallpaperVideo) {
        setBgError(t('settings.a.appearance.videoUnsupported'));
        return;
      }
      try {
        const picked = await host.pickWallpaperVideo();
        if (request !== wallpaperSourceRequestRef.current) return;
        if (picked.canceled) return;
        if (picked.error) { setBgError(picked.error); return; }
        if (!picked.token) return;
        setVideoSlot(picked.token);
        updateDraft((cur) => ({
          ...cur,
          customTheme: {
            ...cur.customTheme,
            enabled: true,
            backgroundVideoToken: picked.token,
            backgroundImageUrl: null,
          },
        }));
        if (curAutoTheme()) {
          await applyWallpaperPalette(`jiushililu-wallpaper://video/${picked.token}`, ct.wallpaperVariant, isDarkBase);
        }
      } catch (err) {
        if (request !== wallpaperSourceRequestRef.current) return;
        setBgError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    setVideoSlot(video);
    updateDraft((cur) => ({
      ...cur,
      customTheme: {
        ...cur.customTheme,
        enabled: true,
        backgroundVideoToken: video,
        backgroundImageUrl: null,
      },
    }));
    if (curAutoTheme()) {
      await applyWallpaperPalette(`jiushililu-wallpaper://video/${video}`, ct.wallpaperVariant, isDarkBase);
    }
  };

  /** 滑条松手只提交页面草稿，应用外观时一次批量落盘。 */
  const commitSlider = async (
    key: 'zoom' | 'blur' | 'dim' | 'saturation' | 'surfaceOpacity',
    patch: Partial<AppSettings['customTheme']>,
  ) => {
    setSliderDraft((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    updateDraft((cur) => ({
      ...cur,
      customTheme: { ...cur.customTheme, enabled: true, ...patch },
    }));
  };

  const motion = resolveOutputMotion(draftSettings.outputMotion);
  const changeMotion = (change: Partial<Omit<OutputMotionSettings, 'preset'>>) => {
    updateDraft((cur) => {
      const fields = { ...resolveOutputMotion(cur.outputMotion), ...change };
      return { ...cur, outputMotion: { ...fields, preset: deriveOutputMotionPreset(fields) } };
    });
  };

  const resetAppearance = () => {
    wallpaperSourceRequestRef.current += 1;
    cancelPalette();
    setImageSlot(null);
    setVideoSlot(null);
    setBgError(null);
    setVideoDecodeFailed(false);
    setSliderDraft({});
    setDragFocusPos(null);
    setAccentHexInput(DEFAULT_APP_SETTINGS.customTheme.accentColor);
    updateDraft((cur) => ({
      ...cur,
      accentColor: null,
      outputMotion: { ...DEFAULT_OUTPUT_MOTION },
      customTheme: { ...DEFAULT_APP_SETTINGS.customTheme },
    }));
  };

  const commitColor = (key: 'accent' | 'surface' | 'foreground', value: string) => {
    if (key === 'accent') cancelPalette();
    updateDraft((cur) => key === 'accent'
      ? {
        ...withAccentColor(cur, value),
        customTheme: { ...cur.customTheme, accentColor: value, autoThemeFromWallpaper: false },
      }
      : {
        ...cur,
        customTheme: {
          ...cur.customTheme,
          enabled: true,
          [key === 'surface' ? surfaceKey : foregroundKey]: value,
        },
      });
    if (key === 'accent') {
      setAccentHexInput(value);
    }
  };

  const startPeek = () => {
    applyAppearanceSettings(document.documentElement, draftSettingsRef.current, { resolvedBaseTheme: isDarkBase ? 'dark' : 'light' });
    setPeeking(true);
    setWorkspacePeek(true, draftSettingsRef.current);
  };
  const endPeek = () => {
    setPeeking(false);
    setWorkspacePeek(false);
    restoreSavedAppearance();
  };

  const writeWallpaperPalette = (palette: DerivedWallpaperPalette) => {
    updateDraft((current) => ({
      ...current,
      customTheme: {
        ...current.customTheme,
        wallpaperAccentColor: palette.accentColor,
        wallpaperSurfaceColor: palette.surfaceColor,
      },
    }));
  };

  const chooseWallpaperPalette = (palette: DerivedWallpaperPalette) => {
    updateDraft((current) => ({
      ...current,
      customTheme: {
        ...current.customTheme,
        enabled: true,
        autoThemeFromWallpaper: true,
        wallpaperAccentColor: palette.accentColor,
        wallpaperSurfaceColor: palette.surfaceColor,
      },
    }));
  };

  const applyWallpaperPalette = async (
    source: string,
    variant: WallpaperPaletteVariant,
    darkMode: boolean,
  ) => {
    const request = ++paletteRequestRef.current;
    setPaletteSampling(true);
    try {
      const candidates = source.startsWith('jiushililu-wallpaper://video/')
        ? await extractWallpaperVideoPaletteCandidates(source, variant, darkMode)
        : await extractWallpaperPaletteCandidates(source, variant, darkMode);
      if (request !== paletteRequestRef.current || !candidates?.length) return;
      const derived = candidates[0]!;
      setWallpaperCandidates(candidates);
      if (draftSettingsRef.current.customTheme.autoThemeFromWallpaper) writeWallpaperPalette(derived);
    } catch (err) {
      if (request !== paletteRequestRef.current) return;
      setBgError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === paletteRequestRef.current) setPaletteSampling(false);
    }
  };

  const handleBackgroundFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    setBgError(null);
    onClearSettingsError?.();
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const allowedTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    if (!allowedTypes.includes(file.type)) {
      setBgError(t('settings.a.appearance.imageFormats'));
      return;
    }
    if (file.size > 16 * 1024 * 1024) {
      setBgError(t('settings.a.appearance.imageTooLarge'));
      return;
    }

    const request = ++wallpaperSourceRequestRef.current;
    cancelPalette();
    const reader = new FileReader();
    reader.onload = () => {
      if (request !== wallpaperSourceRequestRef.current) return;
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!isAllowedBackgroundImageUrl(result) || result.length > MAX_BACKGROUND_DATA_URL_LENGTH) {
        setBgError(t('settings.a.appearance.imageEncodingTooLarge'));
        return;
      }
      updateDraft((current) => ({
        ...current,
        customTheme: {
          ...current.customTheme,
          enabled: true,
          backgroundImageUrl: result,
          backgroundVideoToken: null,
        },
      }));
      if (curAutoTheme()) {
        void applyWallpaperPalette(result, draftSettingsRef.current.customTheme.wallpaperVariant, isDarkBase);
      }
    };
    reader.onerror = () => {
      if (request === wallpaperSourceRequestRef.current) setBgError(t('settings.a.appearance.readImageFailed'));
    };
    reader.readAsDataURL(file);
  };

  const commitAccentHex = (rawHex: string) => {
    const normalized = rawHex.trim().startsWith('#') ? rawHex.trim() : `#${rawHex.trim()}`;
    if (/^#[0-9a-fA-F]{6}$/.test(normalized)) {
      const value = normalized.toLowerCase();
      commitColor('accent', value);
    } else {
      setAccentHexInput(effectiveAccent);
    }
  };

  const handleCropPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!ct.backgroundImageUrl) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingCropRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPosX: ct.wallpaperPositionX,
      startPosY: ct.wallpaperPositionY,
      rectW: Math.max(1, rect.width),
      rectH: Math.max(1, rect.height),
    };
    setDragFocusPos({ x: ct.wallpaperPositionX, y: ct.wallpaperPositionY });
  };

  const handleCropPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = draggingCropRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const dxPct = ((e.clientX - state.startClientX) / state.rectW) * 100;
    const dyPct = ((e.clientY - state.startClientY) / state.rectH) * 100;
    const nextX = Math.round(Math.min(100, Math.max(0, state.startPosX - dxPct)));
    const nextY = Math.round(Math.min(100, Math.max(0, state.startPosY - dyPct)));
    setDragFocusPos({ x: nextX, y: nextY });
  };

  const handleCropPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = draggingCropRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    draggingCropRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finalPos = dragFocusPos ?? {
      x: ct.wallpaperPositionX,
      y: ct.wallpaperPositionY,
    };
    setDragFocusPos(null);
    if (finalPos.x !== ct.wallpaperPositionX || finalPos.y !== ct.wallpaperPositionY) {
      updateDraft((current) => ({
        ...current,
        customTheme: {
          ...current.customTheme,
          enabled: true,
          wallpaperPositionX: finalPos.x,
          wallpaperPositionY: finalPos.y,
        },
      }));
    }
  };

  const handleCopyAppearance = async () => {
    const request = ++copyFeedbackRequestRef.current;
    const serialized = serializeAppearanceConfig(ct, draftSettings.theme);
    let ok = await copyTextToClipboard(serialized);
    if (!ok && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(serialized);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (request !== copyFeedbackRequestRef.current) return;
    setCopyFeedback(ok ? 'copied' : 'failed');
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout?.(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      copyFeedbackTimerRef.current = null;
      setCopyFeedback(null);
    }, 2200);
  };

  const handleApplyImport = async () => {
    setImportError(null);
    const parsed = parseAppearanceConfig(importText);
    if (!parsed.ok) {
      setImportError(parsed.error);
      return;
    }
    updateDraft((current) => ({
      ...current,
      ...(parsed.theme ? { theme: parsed.theme } : {}),
      ...(parsed.customTheme.accentColor ? { accentColor: parsed.customTheme.accentColor } : {}),
      customTheme: {
        ...current.customTheme,
        ...parsed.customTheme,
        enabled: true,
      },
    }));
    cancelPalette();
    setAccentHexInput(resolveAccentColor(draftSettingsRef.current));
    setImportOpen(false);
    setImportText('');
  };

  return (
    <section className="space-y-7">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.a.nav.appearance')}</h2>
      </div>

      {/* 界面主题与字号：三态基底与字号先于其它外观项 */}
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 divide-y divide-[var(--border-hairline)]">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.appearance.theme')}</div>
          <SegmentedControl
            ariaLabel={t('settings.a.appearance.theme')}
            value={draftSettings.theme}
            onValueChange={(theme) => {
              const nextDark = theme === 'dark' || (theme === 'system' && systemPrefersDark);
              updateDraft((cur) => ({ ...cur, theme }));
              const current = draftSettingsRef.current.customTheme;
              if (current.enabled && current.autoThemeFromWallpaper) {
                const source = current.backgroundVideoToken
                  ? `jiushililu-wallpaper://video/${current.backgroundVideoToken}`
                  : current.backgroundImageUrl;
                if (source) void applyWallpaperPalette(source, current.wallpaperVariant, nextDark);
              }
            }}
            options={THEME_OPTIONS.map((option) => ({
              value: option.id,
              label: t(option.label),
              icon: (
                <span
                  aria-hidden="true"
                  className="inline-block shrink-0 rounded-full border border-[var(--border-strong)]"
                  style={{ width: 12, height: 12, background: option.swatch }}
                />
              ),
            }))}
          />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.appearance.fontSize')}</div>
          <DropdownMenu
            align="end"
            trigger={
              <button
                type="button"
                aria-label={t('settings.a.appearance.fontSize')}
                className="inline-flex items-center justify-between gap-2 min-w-[92px] px-2.5 py-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] cursor-pointer hover:border-[var(--border-strong)] tabular-nums"
              >
                <span className="font-[family-name:var(--font-mono)]">
                  {draftSettings.fontSize} px
                </span>
                <ChevronDown className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
              </button>
            }
          >
            {FONT_SIZES.map((s) => (
              <DropdownItem
                key={s}
                title={`中文 Aa 123 · ${s} px`}
                titleStyle={{ fontSize: `${s}px`, lineHeight: 1.35 }}
                itemClassName="min-h-[32px]"
                selected={draftSettings.fontSize === s}
                onSelect={() => updateDraft((cur) => ({ ...cur, fontSize: s }))}
              />
            ))}
          </DropdownMenu>
        </div>
      </div>

      {/* 运行态文案（3.0-R1-3）：生动 = 花信书卷轻俏皮话轮换；极简 = 只留阶段名且完全静止。 */}
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.appearance.workingStatusStyle')}</div>
          </div>
          <SegmentedControl
            ariaLabel={t('settings.a.appearance.workingStatusStyle')}
            value={draftSettings.workingStatusStyle ?? 'lively'}
            onValueChange={(workingStatusStyle) => updateDraft((cur) => ({ ...cur, workingStatusStyle }))}
            options={[
              { value: 'lively', label: t('settings.a.appearance.workingStatusLively') },
              { value: 'minimal', label: t('settings.a.appearance.workingStatusMinimal') },
            ]}
          />
        </div>
      </div>

      <div className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-4 text-[length:var(--fs-sm)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="font-medium">{t('settings.motion.outputMotion')}
            {motion.preset === 'custom' && <span className="ml-2 text-[var(--text-muted)]">{t('settings.motion.custom')}</span>}
          </span>
          <div role="group" aria-label={t('settings.motion.outputMotion')} className="flex flex-wrap gap-1">
            {Object.values(OUTPUT_MOTION_PRESETS).map((option) => (
              <Button key={option.preset} size="sm" variant={motion.preset === option.preset ? 'primary' : 'ghost'}
                aria-pressed={motion.preset === option.preset}
                onClick={() => updateDraft((cur) => ({ ...cur, outputMotion: { ...option } }))}>
                {option.preset === 'balanced' ? t('settings.motion.balanced')
                  : option.preset === 'minimal' ? t('settings.motion.minimal') : t('settings.motion.statusOnly')}
              </Button>
            ))}
          </div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={motionOpen}
          leftIcon={motionOpen ? <ChevronDown aria-hidden="true" className="icon-14" /> : <ChevronRight aria-hidden="true" className="icon-14" />}
          onClick={() => setMotionOpen(!motionOpen)}
        >
          {t('settings.motion.detail')}
        </Button>
        {motionOpen && <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('settings.motion.bubbleEnter')}</span>
            <SegmentedControl<OutputMotionSettings['bubbleEnter']>
              size="sm" ariaLabel={t('settings.motion.bubbleEnter')} value={motion.bubbleEnter}
              onValueChange={(bubbleEnter) => changeMotion({ bubbleEnter })}
              options={[
                { value: 'grow', label: t('settings.motion.grow') },
                { value: 'none', label: t('settings.motion.none') },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('settings.motion.waitingIndicator')}</span>
            <SegmentedControl<OutputMotionSettings['waitingIndicator']>
              size="sm" ariaLabel={t('settings.motion.waitingIndicator')} value={motion.waitingIndicator}
              onValueChange={(waitingIndicator) => changeMotion({ waitingIndicator })}
              options={[
                { value: 'shimmer', label: t('settings.motion.shimmer') },
                { value: 'dot', label: t('settings.motion.dot') },
                { value: 'none', label: t('settings.motion.none') },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('settings.motion.streamTextFade')}</span>
            <SegmentedControl<OutputMotionSettings['streamTextFade']>
              size="sm" ariaLabel={t('settings.motion.streamTextFade')} value={motion.streamTextFade}
              onValueChange={(streamTextFade) => changeMotion({ streamTextFade })}
              options={[
                { value: 'soft', label: t('settings.motion.soft') },
                { value: 'none', label: t('settings.motion.none') },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('settings.motion.artifactReady')}</span>
            <SegmentedControl<OutputMotionSettings['artifactReady']>
              size="sm" ariaLabel={t('settings.motion.artifactReady')} value={motion.artifactReady}
              onValueChange={(artifactReady) => changeMotion({ artifactReady })}
              options={[
                { value: 'glow', label: t('settings.motion.glow') },
                { value: 'none', label: t('settings.motion.none') },
              ]}
            />
          </div>
        </div>}
      </div>

      {/* 推理滑条动效：只作用于输入台那一条滑条，选项悬停即见说明 */}
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.appearance.reasoningEffect')}</div>
          </div>
          <SegmentedControl
            ariaLabel={t('settings.a.appearance.reasoningEffect')}
            value={draftSettings.reasoningSliderEffect}
            onValueChange={(reasoningSliderEffect) => updateDraft((cur) => ({ ...cur, reasoningSliderEffect }))}
            options={getReasoningSliderEffects().map((option) => ({
              value: option.value,
              label: option.label,
              icon: <span className="sr-only">{option.hint}</span>,
            }))}
          />
        </div>
        <div className="max-w-[420px] space-y-1.5">
          <div className="flex items-center justify-between text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <span>{t('settings.a.appearance.preview')}</span>
            <span style={{ color: REASONING_EFFECT_PALETTE[draftSettings.reasoningSliderEffect].text }}>
              Max
            </span>
          </div>
          <ReasoningEffortSlider
            levels={[t('settings.a.appearance.reasoningLow'), t('settings.a.appearance.reasoningMedium'), t('settings.a.appearance.reasoningHigh'), 'Max']}
            value="Max"
            effect={draftSettings.reasoningSliderEffect}
            reducedMotion={draftSettings.reducedMotion}
            onChange={() => undefined}
            ariaLabel={t('settings.a.appearance.reasoningPreview')}
            interactive={false}
          />
        </div>
      </div>

      {/* 2. 主题风格与强调色（无多余外框嵌套；恢复默认只保留一个总入口） */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
            {t('settings.a.appearance.colors')}
          </h3>
          <Button size="sm" variant="ghost-danger" onClick={resetAppearance}>
            {t('settings.a.appearance.resetAppearance')}
          </Button>
        </div>

        <div className="space-y-3 pt-1" aria-busy={paletteSampling}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.a.appearance.accent')}
            </span>
            <SegmentedControl
              ariaLabel={t('settings.a.appearance.accent')}
              value={ct.autoThemeFromWallpaper ? 'wallpaper' : isPresetAccent ? 'preset' : 'custom'}
              onValueChange={(mode) => {
                if (mode === 'wallpaper') {
                  const source = ct.backgroundVideoToken
                    ? `jiushililu-wallpaper://video/${ct.backgroundVideoToken}`
                    : ct.backgroundImageUrl;
                  updateDraft((cur) => ({
                    ...cur,
                    customTheme: { ...cur.customTheme, enabled: true, autoThemeFromWallpaper: true },
                  }));
                  if (source) void applyWallpaperPalette(source, ct.wallpaperVariant, isDarkBase);
                } else if (mode === 'preset') {
                  updateDraft((cur) => ({
                    ...withAccentColor(cur, ACCENT_PRESETS[0]),
                    customTheme: { ...cur.customTheme, accentColor: ACCENT_PRESETS[0], autoThemeFromWallpaper: false },
                  }));
                  cancelPalette();
                  setAccentHexInput(ACCENT_PRESETS[0]);
                } else {
                  accentColorInputRef.current?.click();
                }
              }}
              options={[
                { value: 'preset', label: t('settings.a.appearance.accentPreset') },
                { value: 'wallpaper', label: t('settings.a.appearance.accentWallpaper') },
                { value: 'custom', label: t('settings.a.appearance.custom') },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {ACCENT_PRESETS.map((hex) => (
              <Chip
                key={hex}
                selected={!ct.autoThemeFromWallpaper && effectiveAccent.toLowerCase() === hex.toLowerCase()}
                aria-label={t('settings.a.appearance.chooseAccent', { color: hex })}
                onClick={() => {
                  updateDraft((cur) => ({
                    ...withAccentColor(cur, hex),
                    customTheme: { ...cur.customTheme, accentColor: hex, autoThemeFromWallpaper: false },
                  }));
                  cancelPalette();
                  setAccentHexInput(hex);
                }}
                className="!h-7 !min-h-7 !w-7 !p-0"
                style={{ backgroundColor: hex }}
              >
                <span className="sr-only">{hex}</span>
              </Chip>
            ))}
            {wallpaperCandidates.map((candidate) => (
              <Chip
                key={'wallpaper-' + candidate.accentColor}
                selected={ct.enabled && ct.autoThemeFromWallpaper &&
                  ct.wallpaperAccentColor?.toLowerCase() === candidate.accentColor.toLowerCase()}
                aria-label={t('settings.a.appearance.chooseAccent', { color: candidate.accentColor })}
                onClick={() => chooseWallpaperPalette(candidate)}
                className="!h-7 !min-h-7 !w-7 !p-0"
                style={{ backgroundColor: candidate.accentColor }}
              >
                <span className="sr-only">{candidate.accentColor}</span>
              </Chip>
            ))}
            <input
              ref={accentColorInputRef}
              type="color"
              aria-label={t('settings.a.appearance.accentPicker')}
              value={effectiveAccent}
              onChange={(e) => commitColor('accent', e.target.value)}
              className="sr-only"
            />
            <Button size="sm" variant="slate" onClick={() => accentColorInputRef.current?.click()}>
              {t('settings.a.appearance.custom')}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('settings.a.appearance.accentHex')}
            </span>
            <input
              type="text"
              aria-label={t('settings.a.appearance.accentHexValue')}
              value={accentHexInput}
              maxLength={7}
              spellCheck={false}
              onChange={(e) => {
                const value = e.target.value;
                setAccentHexInput(value);
                if (/^#?[0-9a-fA-F]{6}$/.test(value)) commitAccentHex(value);
              }}
              onBlur={() => setAccentHexInput(effectiveAccent)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitAccentHex(accentHexInput);
                }
              }}
              className="w-28 px-2.5 py-1 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] font-[family-name:var(--font-mono)] focus:border-[var(--accent)] focus:outline-2 focus:outline-offset-2 focus:outline-[var(--focus-ring)]"
            />
          </div>
        </div>
      </div>

      {/* 4. 高级外观微调（默认折叠，消减首屏噪点） */}
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 divide-y divide-[var(--border-hairline)]">
        <button
          type="button"
          aria-expanded={advancedColorsOpen}
          onClick={() => setAdvancedColorsOpen((v) => !v)}
          className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {t('settings.a.appearance.surfaces')}
          </span>
          {advancedColorsOpen ? (
            <ChevronDown className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
          ) : (
            <ChevronRight className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
          )}
        </button>

        {advancedColorsOpen ? (
          <div className="p-4 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.appearance.customAppearance')}</span>
              <PaneSwitch
                label={t('settings.a.appearance.customAppearance')}
                checked={ct.enabled}
                onToggle={() => updateDraft((cur) => ({
                  ...cur,
                  customTheme: { ...cur.customTheme, enabled: !cur.customTheme.enabled },
                }))}
              />
            </div>

            {/* 壁纸归自定义外观管辖：随开关启停（口径①）。三态显式切换，双槽互不抹除。 */}
            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 divide-y divide-[var(--border-hairline)]">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  {ct.backgroundImageUrl && wallpaperMode === 'image' ? (
                    <img
                      src={ct.backgroundImageUrl}
                      alt={t('settings.a.appearance.wallpaperThumbnail')}
                      className="w-8 h-8 rounded-[var(--radius-tag)] object-cover border border-[var(--border-hairline)] shrink-0"
                    />
                  ) : null}
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.appearance.wallpaper')}</span>
                    <FieldNote label={t('settings.a.appearance.wallpaperRequirements')}>
                      <div>{t('settings.a.appearance.wallpaperRequirementsHint')}</div>
                    </FieldNote>
                  </div>
                </div>
                <SegmentedControl
                  ariaLabel={t('settings.a.appearance.wallpaperMode')}
                  value={wallpaperMode}
                  onValueChange={(mode) => { void switchWallpaperMode(mode); }}
                  options={WALLPAPER_MODES.map((mode) => ({ value: mode.id, label: t(mode.label) }))}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {wallpaperMode === 'video'
                      ? t('settings.a.appearance.videoSpecHint')
                      : wallpaperMode === 'image'
                        ? t('settings.a.appearance.wallpaperRequirementsHint')
                        : t('settings.a.appearance.paperModeHint')}
                  </div>
                  {videoDecodeFailed ? (
                    <div role="alert" className="mt-1 text-[length:var(--fs-xs)] text-[var(--status-warning)]">
                      {t('settings.a.appearance.videoDecodeFailed')}
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={bgFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    onChange={(e) => {
                      setWallpaperTuneOpen(true);
                      handleBackgroundFilePick(e);
                    }}
                    className="hidden"
                  />
                  <Button
                    size="sm"
                    variant={wallpaperMode === 'image' ? 'primary' : 'secondary'}
                    leftIcon={<ImagePlus className="icon-14" aria-hidden="true" />}
                    onClick={() => bgFileInputRef.current?.click()}
                  >
                    {ct.backgroundImageUrl ? t('settings.a.appearance.replaceImage') : t('settings.a.appearance.chooseImage')}
                  </Button>
                  <Button
                    size="sm"
                    variant={wallpaperMode === 'video' ? 'primary' : 'secondary'}
                    leftIcon={<Film className="icon-14" aria-hidden="true" />}
                    onClick={() => {
                      const host = getBridgeOrNull();
                      if (!host?.pickWallpaperVideo) {
                        setBgError(t('settings.a.appearance.videoUnsupported'));
                        return;
                      }
                      const request = ++wallpaperSourceRequestRef.current;
                      cancelPalette();
                      void host
                        .pickWallpaperVideo()
                        .then(async (res) => {
                          if (request !== wallpaperSourceRequestRef.current) return;
                          if (res.canceled) return;
                          if (res.error) { setBgError(res.error); return; }
                          if (!res.token) return;
                          setBgError('');
                          setVideoDecodeFailed(false);
                          setVideoSlot(res.token);
                          updateDraft((cur) => ({
                            ...cur,
                            customTheme: {
                              ...cur.customTheme,
                              enabled: true,
                              backgroundVideoToken: res.token,
                              // 同一时刻只显示一个壁纸源；图片槽留在这里的会话副本里，随时切回。
                              backgroundImageUrl: null,
                            },
                          }));
                          if (curAutoTheme()) {
                            await applyWallpaperPalette(`jiushililu-wallpaper://video/${res.token}`, ct.wallpaperVariant, isDarkBase);
                          }
                        })
                        .catch((err: unknown) => {
                          if (request !== wallpaperSourceRequestRef.current) return;
                          setBgError(err instanceof Error ? err.message : String(err));
                        });
                    }}
                  >
                    {ct.backgroundVideoToken ? t('settings.a.appearance.replaceVideo') : t('settings.a.appearance.chooseVideo')}
                  </Button>
                  {ct.backgroundImageUrl || ct.backgroundVideoToken ? (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setWallpaperTuneOpen((v) => !v)}
                      >
                        {wallpaperTuneOpen ? t('settings.a.appearance.hideAdjustments') : t('settings.a.appearance.compositionEffects')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('settings.a.appearance.removeWallpaper')}
                        onClick={() => {
                          setWallpaperTuneOpen(false);
                          setVideoDecodeFailed(false);
                          updateDraft((cur) => ({
                            ...cur,
                            customTheme: {
                              ...cur.customTheme,
                              backgroundImageUrl: null,
                              backgroundVideoToken: null,
                              autoThemeFromWallpaper: false,
                            },
                          }));
                          wallpaperSourceRequestRef.current += 1;
                          cancelPalette();
                        }}
                      >
                        <Trash2 className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>

              {/* 16:9 微缩工作区：同步联动壁纸、暗度、模糊、饱和与卡片不透明度（R24）。 */}
              <div className="space-y-2.5 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                    {t('settings.a.appearance.livePreview')}
                  </span>
                  <Button
                    size="sm"
                    variant={peeking ? 'primary' : 'secondary'}
                    aria-label={t('settings.a.appearance.holdToPeek')}
                    aria-pressed={peeking}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      startPeek();
                    }}
                    onPointerUp={endPeek}
                    onPointerCancel={endPeek}
                    onKeyDown={(event) => {
                      if (event.key === ' ' || event.key === 'Enter') {
                        event.preventDefault();
                        startPeek();
                      }
                    }}
                    onKeyUp={endPeek}
                  >
                    {peeking ? t('settings.a.appearance.peeking') : t('settings.a.appearance.holdToPeek')}
                  </Button>
                </div>
                <div
                  aria-label={t('settings.a.appearance.livePreview')}
                  role="img"
                  data-theme={ct.enabled ? 'custom' : isDarkBase ? 'dark' : 'light'}
                  data-base-theme={isDarkBase ? 'dark' : 'light'}
                  data-has-wallpaper={showWallpaper ? 'true' : undefined}
                  className="appearance-workspace-preview relative w-full max-w-[420px] overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)]"
                  style={{
                    aspectRatio: '16 / 9',
                    '--pack-canvas': activePackSwatches.canvas,
                    '--pack-island': activePackSwatches.island,
                    '--pack-fg': activePackSwatches.text,
                    '--custom-overlay-opacity': draftDim,
                    '--custom-surface-alpha': draftSurfaceOpacity,
                    '--custom-surface-base': activeSurface,
                    '--custom-fg': activeForeground,
                  } as React.CSSProperties}
                >
                  {showWallpaper && wallpaperMode === 'video' && ct.backgroundVideoToken ? (
                    <video
                      key={ct.backgroundVideoToken}
                      className="absolute inset-0 h-full w-full object-cover"
                      src={`jiushililu-wallpaper://video/${ct.backgroundVideoToken}`}
                      muted
                      loop
                      autoPlay
                      playsInline
                      preload="auto"
                      disablePictureInPicture
                      style={{
                        transform: `scale(${draftZoom})`,
                        filter: `blur(${draftBlur}px) saturate(${draftSaturation}%)`,
                      }}
                      onError={() => setVideoDecodeFailed(true)}
                    />
                  ) : null}
                  {showWallpaper && wallpaperMode === 'image' && ct.backgroundImageUrl ? (
                    <div
                      className="absolute inset-0 bg-cover bg-no-repeat"
                      style={{
                        backgroundImage: `url("${ct.backgroundImageUrl}")`,
                        backgroundPosition: `${previewPosX}% ${previewPosY}%`,
                        transform: `scale(${draftZoom})`,
                        transformOrigin: `${previewPosX}% ${previewPosY}%`,
                        filter: `blur(${draftBlur}px) saturate(${draftSaturation}%)`,
                      }}
                    />
                  ) : null}
                  {showWallpaper ? (
                    <div className="absolute inset-0" style={{ backgroundColor: 'var(--wallpaper-scrim)' }} />
                  ) : null}
                  {/* 迷你工作区：侧栏、两条对话、输入台，只用来感受配色与材质。 */}
                  <div className="relative flex h-full w-full">
                    <div
                      className="flex h-full w-[22%] flex-col gap-1 p-1.5"
                      style={{ backgroundColor: 'var(--bg-sidebar)' }}
                    >
                      <span className="h-1 w-3/4 rounded-full" style={{ backgroundColor: activeAccent }} />
                      <span className="h-1 w-2/3 rounded-full opacity-40" style={{ backgroundColor: activeForeground }} />
                      <span className="h-1 w-3/4 rounded-full opacity-40" style={{ backgroundColor: activeForeground }} />
                      <span className="h-1 w-1/2 rounded-full opacity-40" style={{ backgroundColor: activeForeground }} />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col justify-end gap-1 p-2">
                      <span
                        className="max-w-[72%] rounded-md px-1.5 py-1 text-[7px]"
                        style={{
                          backgroundColor: 'var(--bg-island)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {t('settings.a.appearance.previewBubbleUser')}
                      </span>
                      <span
                        className="max-w-[86%] rounded-md px-1.5 py-1 text-[7px]"
                        style={{
                          backgroundColor: 'var(--bg-island)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {t('settings.a.appearance.previewBubbleAgent')}
                      </span>
                      <span
                        className="mt-0.5 h-4 rounded-md border"
                        style={{
                          borderColor: `color-mix(in srgb, ${activeForeground} 22%, transparent)`,
                          backgroundColor: 'var(--bg-island)',
                        }}
                      />
                    </div>
                  </div>
                </div>
                <p className="m-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {t('settings.a.appearance.holdToPeekHint')}
                </p>
              </div>

              {bgError ? (
                <div className="p-3">
                  <ErrorBanner error={bgError} onDismiss={() => setBgError(null)} />
                </div>
              ) : null}

              {(ct.backgroundImageUrl || ct.backgroundVideoToken) && wallpaperTuneOpen ? (
                <div className="p-4 space-y-4">
                  <div className="flex flex-col items-center gap-2.5">
                    <div
                      role={ct.backgroundVideoToken ? 'img' : 'application'}
                      data-wallpaper-crop={ct.backgroundVideoToken ? undefined : ''}
                      aria-label={ct.backgroundVideoToken
                        ? t('settings.a.appearance.videoPreview')
                        : t('settings.a.appearance.adjustFocus')}
                      onPointerDown={ct.backgroundVideoToken ? undefined : handleCropPointerDown}
                      onPointerMove={ct.backgroundVideoToken ? undefined : handleCropPointerMove}
                      onPointerUp={ct.backgroundVideoToken ? undefined : handleCropPointerEnd}
                      onPointerCancel={ct.backgroundVideoToken ? undefined : handleCropPointerEnd}
                      style={{ aspectRatio: `${clampedCropAspect}` }}
                      className={[
                        'relative w-full max-w-[440px] rounded-[var(--radius-panel)] border border-[var(--border-strong)] overflow-hidden select-none touch-none',
                        ct.backgroundVideoToken ? '' : 'cursor-grab active:cursor-grabbing',
                      ].join(' ')}
                    >
                      {ct.backgroundVideoToken ? (
                        <video
                          key={ct.backgroundVideoToken}
                          className="absolute inset-0 h-full w-full object-cover"
                          src={`jiushililu-wallpaper://video/${ct.backgroundVideoToken}`}
                          muted
                          loop
                          autoPlay
                          playsInline
                          preload="auto"
                          disablePictureInPicture
                          style={{
                            transform: `scale(${draftZoom + (draftBlur > 0 ? 0.04 : 0)})`,
                            filter: `blur(${draftBlur}px) saturate(${draftSaturation}%)`,
                          }}
                          onError={() => setVideoDecodeFailed(true)}
                        />
                      ) : (
                        <div
                          aria-hidden="true"
                          className="absolute inset-0 bg-cover bg-no-repeat"
                          style={{
                            backgroundImage: `url("${ct.backgroundImageUrl}")`,
                            backgroundPosition: `${previewPosX}% ${previewPosY}%`,
                            transformOrigin: `${previewPosX}% ${previewPosY}%`,
                            transform: `scale(${draftZoom + (draftBlur > 0 ? 0.04 : 0)})`,
                            filter: `blur(${draftBlur}px) saturate(${draftSaturation}%)`,
                          }}
                        />
                      )}
                      <div
                        aria-hidden="true"
                        className="absolute inset-0"
                        style={{
                          backgroundColor: isDarkBase
                            ? `rgba(17, 16, 19, ${draftDim})`
                            : `rgba(243, 239, 237, ${draftDim})`,
                        }}
                      />
                      <div className="relative z-10 h-full w-full flex items-center justify-center pointer-events-none">
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[var(--bg-elevated)] text-[var(--text-primary)] text-[length:var(--fs-count)] tabular-nums">
                          <Move className="icon-14" aria-hidden="true" />
                          <span>
                            {ct.backgroundVideoToken
                              ? t('settings.a.appearance.videoSpecHint')
                              : t('settings.a.appearance.adjustPosition', { x: previewPosX, y: previewPosY })}
                          </span>
                        </span>
                      </div>
                    </div>

                    <div className="w-full max-w-[440px] flex items-center gap-3">
                      <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
                        {t('settings.a.appearance.zoom')}
                      </span>
                      <div className="flex-1 min-w-0">
                        <Slider
                          ariaLabel={t('settings.a.appearance.wallpaperZoom')}
                          min={100}
                          max={1000}
                          step={5}
                          value={Math.round(draftZoom * 100)}
                          onValueChange={(pct) =>
                            setSliderDraft((prev) => ({ ...prev, zoom: pct }))
                          }
                          onValueCommit={(pct) =>
                            void commitSlider('zoom', { wallpaperZoom: Math.round(pct) / 100 })
                          }
                        />
                      </div>
                      <span className="font-[family-name:var(--font-mono)] tabular-nums text-[length:var(--fs-xs)] w-12 text-right shrink-0">
                        {draftZoom.toFixed(2)}x
                      </span>
                      <button
                        type="button"
                        onClick={() => updateDraft((cur) => ({
                          ...cur,
                          customTheme: {
                            ...cur.customTheme,
                            wallpaperPositionX: 50,
                            wallpaperPositionY: 50,
                            wallpaperZoom: 1,
                          },
                        }))}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)] text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                      >
                        <RotateCcw className="icon-14" aria-hidden="true" />
                        <span>{t('settings.a.appearance.reset')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                    <div className="space-y-1">
                      <div className="flex justify-between text-[length:var(--fs-xs)] tabular-nums">
                        <span>{t('settings.a.appearance.blur')}</span>
                        <span className="font-[family-name:var(--font-mono)]">{draftBlur} px</span>
                      </div>
                      <Slider
                        ariaLabel={t('settings.a.appearance.wallpaperBlur')}
                        min={0}
                        max={30}
                        step={1}
                        value={draftBlur}
                        onValueChange={(blurPx) => setSliderDraft((prev) => ({ ...prev, blur: blurPx }))}
                        onValueCommit={(blurPx) => void commitSlider('blur', { blurPx })}
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="flex justify-between text-[length:var(--fs-xs)] tabular-nums">
                        <span>{t('settings.a.appearance.dim')}</span>
                        <span className="font-[family-name:var(--font-mono)]">
                          {Math.round(draftDim * 100)}%
                        </span>
                      </div>
                      <Slider
                        ariaLabel={t('settings.a.appearance.wallpaperDim')}
                        min={0}
                        max={90}
                        step={1}
                        value={Math.round(draftDim * 100)}
                        onValueChange={(pct) => setSliderDraft((prev) => ({ ...prev, dim: pct }))}
                        onValueCommit={(pct) => void commitSlider('dim', { overlayOpacity: pct / 100 })}
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="flex justify-between text-[length:var(--fs-xs)] tabular-nums">
                        <span>{t('settings.a.appearance.saturation')}</span>
                        <span className="font-[family-name:var(--font-mono)]">
                          {draftSaturation}%
                        </span>
                      </div>
                      <Slider
                        ariaLabel={t('settings.a.appearance.wallpaperSaturation')}
                        min={40}
                        max={140}
                        step={1}
                        value={draftSaturation}
                        onValueChange={(saturation) => setSliderDraft((prev) => ({ ...prev, saturation }))}
                        onValueCommit={(saturation) => void commitSlider('saturation', { saturation })}
                      />
                    </div>
                  </div>

                  {ct.autoThemeFromWallpaper ? (
                    <div className="pt-2 border-t border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Sparkles className="icon-14 text-[var(--text-secondary)] shrink-0" aria-hidden="true" />
                        <span className="text-[length:var(--fs-sm)] font-medium">
                          {t('settings.a.appearance.matchWallpaper')}
                        </span>
                      </div>
                      <SegmentedControl
                        ariaLabel={t('settings.a.appearance.matchWallpaper')}
                        value={ct.wallpaperVariant}
                        onValueChange={(wallpaperVariant) => {
                          const source = ct.backgroundVideoToken
                            ? `jiushililu-wallpaper://video/${ct.backgroundVideoToken}`
                            : ct.backgroundImageUrl;
                          updateDraft((cur) => ({ ...cur, customTheme: { ...cur.customTheme, wallpaperVariant } }));
                          if (source) void applyWallpaperPalette(source, wallpaperVariant, isDarkBase);
                        }}
                        options={WALLPAPER_VARIANTS.map((variant) => ({ value: variant.id, label: t(variant.label) }))}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex items-center justify-between gap-2 p-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)]/70">
                <div className="min-w-0">
                  <div className="text-[length:var(--fs-xs)] font-medium">{t('settings.a.appearance.cardColor')}</div>
                  <div className="text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                    {colors.manualSurface ?? t('settings.a.appearance.followTheme')}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={surfaceColorInputRef}
                    type="color"
                    aria-label={t('settings.a.appearance.backgroundPicker')}
                    value={activeSurface}
                    onChange={(e) => commitColor('surface', e.target.value)}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    onClick={() => surfaceColorInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 h-7 px-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)] text-[length:var(--fs-xs)] cursor-pointer"
                  >
                    <span
                      className="w-3.5 h-3.5 rounded-full border border-black/15"
                      style={{ backgroundColor: activeSurface }}
                      aria-hidden="true"
                    />
                    <span>{t('settings.a.appearance.custom')}</span>
                  </button>
                  {colors.manualSurface ? (
                    <button
                      type="button"
                      aria-label={t('settings.a.appearance.resetBackground')}
                      onClick={() => updateDraft((cur) => ({
                        ...cur,
                        customTheme: {
                          ...cur.customTheme,
                          [surfaceKey]: null,
                          surfaceColor: null,
                        },
                      }))}
                      className="px-2 h-7 rounded-[var(--radius-control)] text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      {t('settings.a.appearance.reset')}
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 p-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)]/70">
                <div className="min-w-0">
                  <div className="text-[length:var(--fs-xs)] font-medium">{t('settings.a.appearance.textColor')}</div>
                  <div className="text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                    {colors.manualForeground ?? t('settings.a.appearance.followTheme')}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={foregroundColorInputRef}
                    type="color"
                    aria-label={t('settings.a.appearance.foregroundPicker')}
                    value={activeForeground}
                    onChange={(e) => commitColor('foreground', e.target.value)}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    onClick={() => foregroundColorInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 h-7 px-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)] text-[length:var(--fs-xs)] cursor-pointer"
                  >
                    <span
                      className="w-3.5 h-3.5 rounded-full border border-black/15"
                      style={{ backgroundColor: activeForeground }}
                      aria-hidden="true"
                    />
                    <span>{t('settings.a.appearance.custom')}</span>
                  </button>
                  {colors.manualForeground ? (
                    <button
                      type="button"
                      aria-label={t('settings.a.appearance.resetForeground')}
                      onClick={() => updateDraft((cur) => ({
                        ...cur,
                        customTheme: {
                          ...cur.customTheme,
                          [foregroundKey]: null,
                          foregroundColor: null,
                        },
                      }))}
                      className="px-2 h-7 rounded-[var(--radius-control)] text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      {t('settings.a.appearance.reset')}
                    </button>
                  ) : null}
                </div>
              </div>
            </div>

            {contrastRatio(activeForeground, activeSurface) < 4.5 ? (
              <div className="text-[length:var(--fs-xs)] text-[var(--status-warning)]">
                {t('settings.a.appearance.contrastWarning', { ratio: contrastRatio(activeForeground, activeSurface).toFixed(1) })}
              </div>
            ) : null}

            <div className="space-y-1">
              <div className="flex justify-between text-[length:var(--fs-xs)] tabular-nums">
                <span className="font-medium text-[var(--text-primary)]">{t('settings.a.appearance.cardOpacity')}</span>
                <span className="font-[family-name:var(--font-mono)]">
                  {Math.round(draftSurfaceOpacity * 100)}%
                </span>
              </div>
              <Slider
                ariaLabel={t('settings.a.appearance.cardOpacity')}
                min={45}
                max={100}
                step={1}
                value={Math.round(draftSurfaceOpacity * 100)}
                onValueChange={(pct) => setSliderDraft((prev) => ({ ...prev, surfaceOpacity: pct }))}
                onValueCommit={(pct) =>
                  void commitSlider('surfaceOpacity', {
                    surfaceOpacity: Math.round(pct) / 100,
                    surfaceStyle: pct >= 98 ? 'solid' : 'frosted',
                  })
                }
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[length:var(--fs-sm)]">{t('settings.a.appearance.cardMaterial')}</span>
              <SegmentedControl
                ariaLabel={t('settings.a.appearance.cardMaterial')}
                value={ct.surfaceStyle}
                onValueChange={(surfaceStyle) => updateDraft((cur) => ({
                  ...cur,
                  customTheme: {
                    ...cur.customTheme,
                    enabled: true,
                    surfaceStyle,
                    surfaceOpacity: surfaceStyle === 'solid'
                      ? 1
                      : cur.customTheme.surfaceOpacity > 0.94
                        ? 0.78
                        : cur.customTheme.surfaceOpacity,
                  },
                }))}
                options={[
                  { value: 'frosted', label: t('settings.a.appearance.frosted') },
                  { value: 'solid', label: t('settings.a.appearance.solid') },
                ]}
              />
            </div>

            <div className="pt-2 border-t border-[var(--border-hairline)] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.appearance.shareImport')}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<Copy className="icon-14" aria-hidden="true" />}
                    onClick={() => void handleCopyAppearance()}
                  >
                    {copyFeedback === 'copied'
                      ? t('settings.a.appearance.copied')
                      : copyFeedback === 'failed'
                        ? t('settings.a.appearance.copyFailed')
                        : t('settings.a.appearance.copySettings')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<Upload className="icon-14" aria-hidden="true" />}
                    onClick={() => {
                      setImportOpen((v) => !v);
                      setImportError(null);
                    }}
                  >
                    {t('settings.a.appearance.importSettings')}
                  </Button>
                </div>
              </div>

              {importOpen ? (
                <div className="space-y-2 pt-1">
                  <textarea
                    rows={2}
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                    placeholder={t('settings.a.appearance.importPlaceholder')}
                    aria-label={t('settings.a.appearance.importText')}
                    className="w-full px-2.5 py-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] font-[family-name:var(--font-mono)] resize-none thin-scrollbar focus:border-[var(--border-strong)] focus:outline-2 focus:outline-offset-2 focus:outline-[var(--focus-ring)]"
                  />
                  {importError ? (
                    <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                      {importError}
                    </div>
                  ) : null}
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setImportOpen(false);
                        setImportError(null);
                      }}
                    >
                      {t('settings.a.cancel')}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void handleApplyImport()}
                    >
                      {t('settings.a.appearance.applyImport')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {dirty ? (
        <div className="sticky bottom-0 z-10 -mx-1 mt-2 flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-panel)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-3 shadow-[var(--shadow-popover)]">
          <span role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.appearance.draftPending')}
          </span>
          <div className="grid w-full grid-cols-2 gap-2 sm:ml-auto sm:w-auto sm:min-w-[260px]">
            <Button variant="ghost" disabled={applying} onClick={discardDraft}>
              {t('settings.a.appearance.discardDraft')}
            </Button>
            <Button variant="primary" loading={applying} onClick={() => { void applyDraft(); }}>
              {t('settings.a.appearance.applyDraft')}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
