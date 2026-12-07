import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { view } from '@forge/bridge';
import { MantineProvider, createTheme, type CSSVariablesResolver } from '@mantine/core';
// The ".layer" build puts every Mantine rule inside `@layer mantine`.
// Our own unlayered rules in styles.css therefore always win without !important.
import '@mantine/core/styles.layer.css';
import App from './App';
import ErrorBoundary from './ErrorBoundary';
import './styles.css';

/**
 * Studio theme tuned to Jira Dark Mode surfaces.
 * `dark` is Mantine's neutral scale: [7] = page body, [6] = default controls, [0] = text.
 * `jira` is the Atlassian blue scale; shade 3 (#579DFF) is the dark-mode primary.
 */
const theme = createTheme({
  primaryColor: 'jira',
  primaryShade: { light: 6, dark: 3 },
  autoContrast: true,
  defaultRadius: 'md',
  fontFamily:
    '"Atlassian Sans", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  fontFamilyMonospace: '"Atlassian Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  radius: { xs: '3px', sm: '4px', md: '6px', lg: '8px', xl: '12px' },
  colors: {
    jira: [
      '#E9F2FF', '#CCE0FF', '#85B8FF', '#579DFF', '#388BFF',
      '#1D7AFC', '#0C66E4', '#0055CC', '#09326C', '#082145'
    ],
    dark: [
      '#C7D1DB', '#B6C2CF', '#9FADBC', '#8C9BAB', '#454F59',
      '#38414A', '#2C333A', '#1D2125', '#161A1D', '#101214'
    ]
  }
});

/** Override a few semantic Mantine tokens so borders stay hairline-thin and calm. */
const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {},
  // Jira Cloud Light Mode surfaces, text, and hairlines.
  light: {
    '--mantine-color-body': '#FFFFFF',
    '--mantine-color-text': '#172B4D',
    '--mantine-color-default': '#FFFFFF',
    '--mantine-color-default-hover': '#F7F8F9',
    '--mantine-color-default-border': '#DFE1E6',
    '--mantine-color-dimmed': '#44546F'
  },
  dark: {
    '--mantine-color-body': '#1D2125',
    '--mantine-color-text': '#C7D1DB',
    '--mantine-color-default': '#2C333A',
    '--mantine-color-default-hover': '#333B43',
    '--mantine-color-default-border': 'rgba(255, 255, 255, 0.09)',
    '--mantine-color-dimmed': '#8C9BAB'
  }
});

type ColorMode = 'light' | 'dark';

/**
 * Jira reports 'light', 'dark', or 'auto'. Anything except an explicit 'light' maps to 'dark',
 * because the studio was designed dark-first and that is the safest fallback.
 */
function toColorMode(value: unknown): ColorMode {
  return value === 'light' ? 'light' : 'dark';
}

/** Writes our palette switch. styles.css swaps its tokens under [data-theme="light"]. */
function applyDocumentTheme(mode: ColorMode) {
  if (document.documentElement.dataset.theme !== mode) {
    document.documentElement.dataset.theme = mode;
  }
}

/** Reads Jira's active color mode once at boot. If the host call fails or returns no theme, we stay dark. */
async function readJiraColorMode(): Promise<ColorMode> {
  try {
    const context = await view.getContext();
    return toColorMode(context.theme?.colorMode);
  } catch {
    return 'dark';
  }
}

/**
 * Keeps Mantine and our CSS tokens in sync with Jira's theme, including live switches.
 *
 * `view.theme.enable()` asks Forge to mirror the Jira theme into this iframe. Forge then sets
 * `data-color-mode` on <html> and updates it whenever the user changes theme in Jira.
 * Forge also writes its own `data-theme` value (e.g. "dark:dark light:light"), which would clobber
 * our `data-theme`, so the observer re-asserts ours after every change.
 */
function ThemedRoot({ initialMode }: { initialMode: ColorMode }) {
  const [colorMode, setColorMode] = useState<ColorMode>(initialMode);
  // The observer callback is created once, so it reads the latest mode through a ref.
  const colorModeRef = useRef<ColorMode>(initialMode);

  useEffect(() => {
    colorModeRef.current = colorMode;
    applyDocumentTheme(colorMode);
  }, [colorMode]);

  useEffect(() => {
    const html = document.documentElement;
    const observer = new MutationObserver(() => {
      const live = html.getAttribute('data-color-mode');
      const next = live ? toColorMode(live) : colorModeRef.current;
      applyDocumentTheme(next); // no-op unless Forge overwrote our data-theme
      setColorMode(next);
    });
    observer.observe(html, { attributes: true, attributeFilter: ['data-color-mode', 'data-theme'] });
    view.theme.enable().catch(() => {
      // Theming is optional: if the host refuses, we keep the boot-time mode.
    });
    return () => observer.disconnect();
  }, []);

  return (
    <MantineProvider theme={theme} forceColorScheme={colorMode} cssVariablesResolver={cssVariablesResolver}>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </MantineProvider>
  );
}

// Resolve the theme before the first paint so Light Mode users never see a dark flash.
readJiraColorMode().then((initialMode) => {
  applyDocumentTheme(initialMode);
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ThemedRoot initialMode={initialMode} />
    </React.StrictMode>
  );
});
