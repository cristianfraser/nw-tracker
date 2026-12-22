import type { ThemeOverrides } from "@crfrsr/core";

/**
 * Maps nw-tracker's design tokens (see styles/tokens.css) onto the @crfrsr/ui `--crfrsr-*`
 * contract, so design-system components match the app. Every colour, radius, shadow and text size is a `var()` of an
 * app token: the library writes these inline on `<html>`, where no stylesheet can override them,
 * so an app theme (styles/themes/) restyles the library by redefining the app token.
 *
 * The same palette serves both library modes: an app theme is not a library mode.
 */
const palette = {
  primary: "var(--btn-primary-bg)",
  primaryDark: "var(--btn-primary-bg-hover)", // hover
  textOnPrimary: "var(--btn-primary-text)",
  secondary: "var(--muted)",
  background: "var(--bg)",
  surface: "var(--surface)",
  surfaceHover: "var(--surface2)",
  text: "var(--text)",
  textSecondary: "var(--muted)",
  textDisabled: "var(--text-disabled)", // placeholders, disabled text
  border: "var(--border)",
  divider: "var(--border)", // also secondary-button hover
  focusRing: "var(--focus-ring-color, var(--accent))",
  success: "var(--positive)",
  error: "var(--negative)",
  warning: "var(--warning)",
  overlay: "var(--scrim)",
} as const;

export const nwTrackerTheme: ThemeOverrides = {
  colors: { light: palette, dark: palette },
  typography: {
    fontFamily: { base: "var(--font-sans)" },
    fontSize: {
      xs: "var(--control-font-size-xs)",
      sm: "var(--control-font-size-sm)",
      lg: "var(--control-font-size-lg)",
    },
  },
  radius: {
    sm: "var(--control-radius-sm)",
    md: "var(--control-radius-md)",
    lg: "var(--control-radius-lg)",
  },
  shadow: {
    sm: "var(--control-shadow-sm)",
    md: "var(--popover-shadow-lib)",
  },
  // The library's spacing steps on the app's scale, so its controls re-space with everything else.
  spacing: {
    "2xs": "var(--space-1)",
    xs: "var(--space-2)",
    "xs-plus": "var(--space-3)",
    sm: "var(--space-4)",
    "sm-plus": "var(--space-6)",
    md: "var(--space-7)",
    lg: "var(--space-9)",
    xl: "var(--space-10)",
  },
  // Heights are their own tokens, not steps of the spacing scale. Button and input side paddings
  // are left unset: the library takes them from the spacing steps above.
  control: {
    height: {
      sm: "var(--control-h-sm)",
      md: "var(--control-h-md)",
      lg: "var(--control-h-lg)",
    },
  },
};
