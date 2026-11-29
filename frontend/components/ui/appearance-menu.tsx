import { useEffect } from 'react';

import {
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
} from '@/components/ui/menu';
import { Contrast, Moon } from '@/lib/icons';
import {
  COLOR_THEMES,
  endColorThemePreview,
  parseColorTheme,
  previewColorTheme,
  setColorTheme,
  useColorTheme,
  type ColorTheme,
} from '@/lib/theme/color-theme';
import { setThemePreference, useThemePreference, type ThemePreference } from '@/lib/theme/theme';
import { cn } from '@/lib/utils';

const MODES = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
] as const satisfies readonly { value: ThemePreference; label: string }[];

const COLOR_THEME_FACES = {
  default: { label: 'Default', swatch: 'bg-theme-default' },
  oled: { label: 'OLED', swatch: 'bg-theme-oled' },
  catppuccin: { label: 'Catppuccin', swatch: 'bg-theme-catppuccin' },
  dracula: { label: 'Dracula', swatch: 'bg-theme-dracula' },
  everforest: { label: 'Everforest', swatch: 'bg-theme-everforest' },
  github: { label: 'GitHub', swatch: 'bg-theme-github' },
  gruvbox: { label: 'Gruvbox', swatch: 'bg-theme-gruvbox' },
  nord: { label: 'Nord', swatch: 'bg-theme-nord' },
  one: { label: 'One', swatch: 'bg-theme-one' },
  'rose-pine': { label: 'Rosé Pine', swatch: 'bg-theme-rose-pine' },
  solarized: { label: 'Solarized', swatch: 'bg-theme-solarized' },
  'tokyo-night': { label: 'Tokyo Night', swatch: 'bg-theme-tokyo-night' },
} satisfies Record<ColorTheme, { label: string; swatch: string }>;

function ThemeSwatch({ theme }: Readonly<{ theme: ColorTheme }>) {
  return (
    <span
      aria-hidden
      className={cn('rounded-mark size-3.5 shrink-0', COLOR_THEME_FACES[theme].swatch)}
    />
  );
}

function ColorThemePreviewScope() {
  useEffect(() => endColorThemePreview, []);
  return null;
}

export function AppearanceMenu() {
  const preference = useThemePreference();
  const colorTheme = useColorTheme();
  const mode = MODES.find((entry) => entry.value === preference) ?? MODES[2];
  return (
    <MenuSub>
      <MenuSubTrigger icon={<Contrast aria-hidden />}>Appearance</MenuSubTrigger>
      <MenuSubContent>
        <MenuSub>
          <MenuSubTrigger icon={<Moon aria-hidden />} value={mode.label}>
            Mode
          </MenuSubTrigger>
          <MenuSubContent>
            <MenuRadioGroup
              value={preference}
              onValueChange={(value) => {
                const next = MODES.find((entry) => entry.value === value);
                if (next) setThemePreference(next.value);
              }}
            >
              {MODES.map((entry) => (
                <MenuRadioItem
                  key={entry.value}
                  value={entry.value}
                  onSelect={(event) => event.preventDefault()}
                >
                  {entry.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubContent>
        </MenuSub>
        <MenuSub>
          <MenuSubTrigger
            icon={<ThemeSwatch theme={colorTheme} />}
            value={COLOR_THEME_FACES[colorTheme].label}
          >
            Color theme
          </MenuSubTrigger>
          <MenuSubContent fitContent onPointerLeave={endColorThemePreview}>
            <ColorThemePreviewScope />
            <MenuRadioGroup
              value={colorTheme}
              onValueChange={(value) => setColorTheme(parseColorTheme(value))}
            >
              {COLOR_THEMES.map((theme) => (
                <MenuRadioItem
                  key={theme}
                  value={theme}
                  onFocus={() => previewColorTheme(theme)}
                  onSelect={(event) => event.preventDefault()}
                >
                  <span className="flex items-center gap-2">
                    <ThemeSwatch theme={theme} />
                    {COLOR_THEME_FACES[theme].label}
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubContent>
        </MenuSub>
      </MenuSubContent>
    </MenuSub>
  );
}
