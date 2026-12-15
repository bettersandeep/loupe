import { useState } from 'react';
import { Button, Drawer, NativeSelect, Tabs, Textarea } from '@mantine/core';
import { Send } from 'lucide-react';
import skillMarkdown from 'prooflock-skills/proof-compliance-audit/SKILL.md?raw';
import { playgroundMcpCall, PLAYGROUND_ISSUE_KEY } from './forgeBridgeShim';
import type { JsonRpcRequest, JsonRpcResponse } from './browserMcpServer';

type MethodChoice =
  | 'tools/list'
  | 'check-freeze-zones'
  | 'audit-brand-guidelines'
  | 'approve-proof-cert'
  | 'list-open-proofs'
  | 'get-guideline-impact'
  | 'verify-audit-chain';

const METHOD_DATA: { value: MethodChoice; label: string }[] = [
  { value: 'check-freeze-zones', label: 'tools/call: check-freeze-zones' },
  { value: 'audit-brand-guidelines', label: 'tools/call: audit-brand-guidelines' },
  { value: 'approve-proof-cert', label: 'tools/call: approve-proof-cert' },
  { value: 'list-open-proofs', label: 'tools/call: list-open-proofs' },
  { value: 'get-guideline-impact', label: 'tools/call: get-guideline-impact' },
  { value: 'verify-audit-chain', label: 'tools/call: verify-audit-chain' },
  { value: 'tools/list', label: 'tools/list' }
];

function buildRequest(choice: MethodChoice, id: number): string {
  const requestId = `prooflock-mcp-${id}`;
  let request: JsonRpcRequest;
  if (choice === 'tools/list') {
    request = { jsonrpc: '2.0', id: requestId, method: 'tools/list' };
  } else if (choice === 'list-open-proofs') {
    // Project-scoped: the only tool that takes a project key instead of an issue key.
    request = { jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name: choice, arguments: { projectKey: 'MKT' } } };
  } else {
    request = {
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params: { name: choice, arguments: { issueKey: PLAYGROUND_ISSUE_KEY } }
    };
  }
  return JSON.stringify(request, null, 2);
}

interface McpInspectorDrawerProps {
  opened: boolean;
  onClose: () => void;
}

export default function McpInspectorDrawer({ opened, onClose }: McpInspectorDrawerProps) {
  const [choice, setChoice] = useState<MethodChoice>('check-freeze-zones');
  const [nextId, setNextId] = useState(1);
  const [requestText, setRequestText] = useState(() => buildRequest('check-freeze-zones', 1));
  const [response, setResponse] = useState<JsonRpcResponse | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [sending, setSending] = useState(false);

  const selectMethod = (value: MethodChoice) => {
    setChoice(value);
    setRequestText(buildRequest(value, nextId));
    setParseError(null);
  };

  const send = async () => {
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(requestText) as JsonRpcRequest;
    } catch (err) {
      setParseError(`Parse error (-32700): ${err instanceof Error ? err.message : String(err)}`);
      setResponse(null);
      return;
    }
    setParseError(null);
    setSending(true);
    const started = performance.now();
    try {
      setResponse(await playgroundMcpCall(request));
      setElapsedMs(Math.round(performance.now() - started));
      const id = nextId + 1;
      setNextId(id);
      setRequestText(buildRequest(choice, id));
    } finally {
      setSending(false);
    }
  };

  const isError = response !== null && ('error' in response || (response.result as { isError?: boolean })?.isError === true);

  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      position="right"
      size={600}
      title={
        <span className="pg-drawer-title">
          prooflock-mcp <span className="pg-drawer-sub">JSON-RPC 2.0 inspector, running in this tab</span>
        </span>
      }
      classNames={{ body: 'pg-drawer-body' }}
    >
      <Tabs defaultValue="request">
        <Tabs.List>
          <Tabs.Tab value="request">Request</Tabs.Tab>
          <Tabs.Tab value="skill">SKILL.md</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="request" pt="md">
          <NativeSelect
            size="xs"
            label="Method"
            value={choice}
            onChange={(e) => selectMethod(e.currentTarget.value as MethodChoice)}
            data={METHOD_DATA}
          />
          <Textarea
            mt="sm"
            autosize
            minRows={9}
            maxRows={14}
            spellCheck={false}
            value={requestText}
            onChange={(e) => setRequestText(e.currentTarget.value)}
            classNames={{ input: 'pg-code' }}
            aria-label="JSON-RPC request"
          />
          <div className="pg-send-row">
            <Button size="xs" leftSection={<Send size={14} />} loading={sending} onClick={() => void send()}>
              Send MCP request
            </Button>
            {response && elapsedMs !== null && (
              <span className={`pg-status ${isError ? 'is-error' : 'is-ok'}`}>
                {isError ? 'isError: true' : 'isError: false'} in {elapsedMs} ms
              </span>
            )}
          </div>
          {parseError && <pre className="pg-code pg-response is-error">{parseError}</pre>}
          {response && <pre className="pg-code pg-response">{JSON.stringify(response, null, 2)}</pre>}
          <p className="pg-footnote">
            Each issue tools/call appends an MCP_TOOL_INVOKED entry to the SHA-256 audit chain of {PLAYGROUND_ISSUE_KEY}.
            list-open-proofs reads the whole project, so it writes no entry. Close the inspector to see new pins and
            audit entries on the canvas.
          </p>
        </Tabs.Panel>

        <Tabs.Panel value="skill" pt="md">
          <pre className="pg-code pg-response">{skillMarkdown}</pre>
        </Tabs.Panel>
      </Tabs>
    </Drawer>
  );
}
