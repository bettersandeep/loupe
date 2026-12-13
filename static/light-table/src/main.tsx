import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { view } from '@forge/bridge';
import { MantineProvider, createTheme, type CSSVariablesResolver } from '@mantine/core';
// The ".layer" build puts every Mantine rule inside `@layer mantine`.
// Our own unlayered rules in styles.css therefore always win without !important.
import '@mantine/core/styles.layer.css';
import App from './App';
import ErrorBoundary from './ErrorBoundary';
import './styles.css';

const CONTEXT_TIMEOUT_MS = 500;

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

function prefersLightMedia(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: light)').matches
    : false;
}

/**
 * Jira reports 'light', 'dark', or 'auto'. 'auto' follows the OS prefers-color-scheme media query.
 * Unknown or missing values fall back to 'dark' (our studio-first default).
 */
function toColorMode(value: unknown): ColorMode {
  if (value === 'light') return 'light';
  if (value === 'auto') return prefersLightMedia() ? 'light' : 'dark';
  return 'dark';
}

/** Writes our custom palette attribute. styles.css swaps tokens under [data-prooflock-theme="light"]. */
function applyDocumentTheme(mode: ColorMode) {
  if (document.documentElement.dataset.prooflockTheme !== mode) {
    document.documentElement.dataset.prooflockTheme = mode;
  }
}

/** Reads Jira's active color mode once at boot with a 500ms timeout so mount never stalls. */
async function readJiraColorMode(): Promise<ColorMode> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const context = await Promise.race([
      view.getContext(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CONTEXT_TIMEOUT_MS);
      })
    ]);
    return toColorMode(context?.theme?.colorMode);
  } catch {
    return 'dark';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Keeps Mantine and our CSS tokens in sync with Jira's theme, including live switches.
 * `view.theme.enable()` mirrors Jira's mode onto `data-color-mode` on <html>. Using our own
 * `data-prooflock-theme` attribute avoids contending with Forge's own `data-theme` attribute.
 */
function ThemedRoot({ initialMode }: { initialMode: ColorMode }) {
  const [colorMode, setColorMode] = useState<ColorMode>(initialMode);

  useEffect(() => {
    applyDocumentTheme(colorMode);
  }, [colorMode]);

  useEffect(() => {
    const html = document.documentElement;
    const syncFromHost = () => {
      const live = html.getAttribute('data-color-mode');
      if (!live) return;
      const next = toColorMode(live);
      applyDocumentTheme(next);
      setColorMode(next);
    };

    const observer = new MutationObserver(syncFromHost);
    observer.observe(html, { attributes: true, attributeFilter: ['data-color-mode'] });

    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: light)')
        : null;
    const onMediaChange = () => {
      if (html.getAttribute('data-color-mode') === 'auto') {
        syncFromHost();
      }
    };
    mediaQuery?.addEventListener?.('change', onMediaChange);

    view.theme.enable().catch(() => {
      // Theming is optional: if the host refuses, we keep the boot-time mode.
    });
    return () => {
      observer.disconnect();
      mediaQuery?.removeEventListener?.('change', onMediaChange);
    };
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
  const rootEl = document.getElementById('root');
  if (!rootEl) {
    console.error('PROOFLOCK mount failed: #root element not found.');
    return;
  }
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <ThemedRoot initialMode={initialMode} />
    </React.StrictMode>
  );
});
