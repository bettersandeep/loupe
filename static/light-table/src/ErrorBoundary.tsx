import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button, Card, Code, Group, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { RotateCw, TriangleAlert } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches any render-time error thrown below it (for example a canvas or PDF failure)
 * and shows a recovery card instead of leaving the Forge iframe blank.
 *
 * React only supports error boundaries as class components, so this is the one class in the app.
 * Note: errors inside event handlers and async callbacks are not caught here by design;
 * those paths already surface their own inline error states.
 */
export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    // A thrown value is not always an Error instance, so normalize it for display.
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keeps the full stack in the browser console for support and debugging.
    console.error('PROOFLOCK Light-Table crashed:', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <Stack align="center" justify="center" mih={320} p="lg">
        <Card withBorder radius="lg" padding="lg" maw={480} w="100%" role="alert">
          <Stack gap="sm">
            <Group gap="sm" wrap="nowrap">
              <ThemeIcon color="red" variant="light" size="lg" radius="md">
                <TriangleAlert size={18} />
              </ThemeIcon>
              <Title order={4}>PROOFLOCK could not load the Light-Table</Title>
            </Group>
            <Text size="sm" c="dimmed">
              An unexpected error stopped the view. Your proofs, pins, and Lock Boxes are safe in Jira. Try recovering in place or reload the frame.
            </Text>
            <Code block>{error.message || 'Unknown error'}</Code>
            <Group justify="flex-end">
              <Button variant="default" onClick={() => this.setState({ error: null })}>
                Try again
              </Button>
              <Button leftSection={<RotateCw size={14} />} onClick={() => window.location.reload()}>
                Reload
              </Button>
            </Group>
          </Stack>
        </Card>
      </Stack>
    );
  }
}
