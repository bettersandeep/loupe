import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { MantineProvider, createTheme, type CSSVariablesResolver } from '@mantine/core';
import '@mantine/core/styles.layer.css';
import App from '../App';
import ErrorBoundary from '../ErrorBoundary';
import '../styles.css';
import './playground.css';
import JudgeTourRail from './JudgeTourRail';
import McpInspectorDrawer from './McpInspectorDrawer';
import { playgroundResetDemo, type PlaygroundEventDetail } from './forgeBridgeShim';

// Same theme as src/main.tsx (the Forge entry). main.tsx renders on import, so the values are repeated here.
// Keep both in sync when the studio theme changes.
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
    jira: ['#E9F2FF', '#CCE0FF', '#85B8FF', '#579DFF', '#388BFF', '#1D7AFC', '#0C66E4', '#0055CC', '#09326C', '#082145'],
    dark: ['#C7D1DB', '#B6C2CF', '#9FADBC', '#8C9BAB', '#454F59', '#38414A', '#2C333A', '#1D2125', '#161A1D', '#101214']
  }
});

const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {},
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

function initialColorMode(): ColorMode {
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function Playground() {
  const [colorMode, setColorMode] = useState<ColorMode>(initialColorMode);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  // App has no external refresh hook, so a new key remounts it and it re-reads the store through invoke().
  const [appKey, setAppKey] = useState(0);
  const [storeChangedByMcp, setStoreChangedByMcp] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.prooflockTheme = colorMode;
  }, [colorMode]);

  useEffect(() => {
    const onPlayground = (e: Event) => {
      if ((e as CustomEvent<PlaygroundEventDetail>).detail.type === 'mcp') setStoreChangedByMcp(true);
    };
    window.addEventListener('prooflock:playground-event', onPlayground);
    return () => window.removeEventListener('prooflock:playground-event', onPlayground);
  }, []);

  const closeMcp = () => {
    setMcpOpen(false);
    if (storeChangedByMcp) {
      setStoreChangedByMcp(false);
      setAppKey((k) => k + 1);
    }
  };

  const reset = async () => {
    setResetting(true);
    try {
      await playgroundResetDemo();
      setStoreChangedByMcp(false);
      setAppKey((k) => k + 1);
    } finally {
      setResetting(false);
    }
  };

  return (
    <MantineProvider theme={theme} forceColorScheme={colorMode} cssVariablesResolver={cssVariablesResolver}>
      <JudgeTourRail
        colorMode={colorMode}
        resetting={resetting}
        onToggleColorMode={() => setColorMode((m) => (m === 'dark' ? 'light' : 'dark'))}
        onOpenMcp={() => setMcpOpen(true)}
        onReset={() => void reset()}
      />
      <main id="root" className="pg-app">
        <ErrorBoundary key={appKey}>
          <App />
        </ErrorBoundary>
      </main>
      <McpInspectorDrawer opened={mcpOpen} onClose={closeMcp} />
    </MantineProvider>
  );
}

const mountEl = document.getElementById('playground');
if (mountEl) {
  ReactDOM.createRoot(mountEl).render(
    <React.StrictMode>
      <Playground />
    </React.StrictMode>
  );
} else {
  console.error('PROOFLOCK playground mount failed: #playground element not found.');
}
