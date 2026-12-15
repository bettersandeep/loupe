import { useEffect, useState } from 'react';
import { Button, Tooltip } from '@mantine/core';
import { Check, Moon, RotateCcw, Sun, Terminal } from 'lucide-react';
import type { DetailedChainVerdict } from './browserAuditChain';
import type { PlaygroundEventDetail, TourStep } from './forgeBridgeShim';

interface TourStepInfo {
  step: TourStep;
  title: string;
  hint: string;
  actionLabel: string;
}

const STEPS: TourStepInfo[] = [
  {
    step: 1,
    title: 'Split & +/-2px Diff',
    hint: 'Drag the Split curtain over the footer, then pick Diff. The FDIC Lock Box fails, the $59/mo badge stays at 0.00%.',
    actionLabel: 'Show diff'
  },
  {
    step: 2,
    title: 'Brand Audit',
    hint: 'Scan the v2 copy against the Confluence brand guide. Blocker pins drop on the banned claim and the missing disclosure.',
    actionLabel: 'Run brand audit'
  },
  {
    step: 3,
    title: 'SHA-256 Tamper Drill',
    hint: 'Edit one audit entry without re-hashing it. Web Crypto finds the break and the Publish Gate freezes.',
    actionLabel: 'Run tamper drill'
  },
  {
    step: 4,
    title: 'Live prooflock-mcp',
    hint: 'Send real JSON-RPC 2.0 calls to all 6 tools: check-freeze-zones, audit-brand-guidelines, approve-proof-cert, list-open-proofs, get-guideline-impact and verify-audit-chain.',
    actionLabel: 'Open MCP inspector'
  }
];

/** Clicks a control of the real App by its visible label, so the tour never forks App logic. */
function clickAppButton(label: string): boolean {
  for (const button of document.querySelectorAll<HTMLButtonElement>('#root button')) {
    if (button.textContent?.trim() === label && !button.disabled) {
      button.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      button.click();
      return true;
    }
  }
  return false;
}

interface JudgeTourRailProps {
  colorMode: 'light' | 'dark';
  resetting: boolean;
  onToggleColorMode: () => void;
  onOpenMcp: () => void;
  onReset: () => void;
}

export default function JudgeTourRail({ colorMode, resetting, onToggleColorMode, onOpenMcp, onReset }: JudgeTourRailProps) {
  const [done, setDone] = useState<Set<TourStep>>(new Set());
  const [selected, setSelected] = useState<TourStep>(1);
  const [verdict, setVerdict] = useState<DetailedChainVerdict | null>(null);

  useEffect(() => {
    const markDone = (step: TourStep) => {
      setDone((prev) => (prev.has(step) ? prev : new Set(prev).add(step)));
      setSelected((current) => (current === step && step < 4 ? ((step + 1) as TourStep) : current));
    };
    const onTour = (e: Event) => markDone((e as CustomEvent<{ step: TourStep }>).detail.step);
    const onPlayground = (e: Event) => {
      const detail = (e as CustomEvent<PlaygroundEventDetail>).detail;
      if (detail.type === 'tamper' || detail.type === 'restore') setVerdict(detail.verdict ?? null);
    };
    // The compare mode is a Mantine SegmentedControl; its radio input with value "diff" fires a native change.
    const onChange = (e: Event) => {
      const target = e.target;
      if (target instanceof HTMLInputElement && target.type === 'radio' && target.value === 'diff') markDone(1);
    };
    window.addEventListener('prooflock:tour', onTour);
    window.addEventListener('prooflock:playground-event', onPlayground);
    document.addEventListener('change', onChange, true);
    return () => {
      window.removeEventListener('prooflock:tour', onTour);
      window.removeEventListener('prooflock:playground-event', onPlayground);
      document.removeEventListener('change', onChange, true);
    };
  }, []);

  const runStepAction = (step: TourStep) => {
    if (step === 1) {
      document.querySelector<HTMLInputElement>('#root input[type="radio"][value="diff"]')?.click();
    } else if (step === 2) {
      clickAppButton('Brand audit');
    } else if (step === 3) {
      if (!clickAppButton('Run tamper drill')) clickAppButton('Restore verified chain');
    } else {
      onOpenMcp();
    }
  };

  const handleReset = () => {
    setDone(new Set());
    setSelected(1);
    setVerdict(null);
    onReset();
  };

  const current = STEPS[selected - 1];
  const tampered = verdict !== null && !verdict.valid;

  return (
    <header className="pg-rail" role="navigation" aria-label="Judge tour">
      <span className="pg-badge">
        <span className="pg-badge-dot" aria-hidden="true" />
        Live sandbox
      </span>

      <ol className="pg-steps">
        {STEPS.map((s) => {
          const isDone = done.has(s.step);
          return (
            <li key={s.step}>
              <button
                type="button"
                className={`pg-step${selected === s.step ? ' is-selected' : ''}${isDone ? ' is-done' : ''}`}
                aria-current={selected === s.step ? 'step' : undefined}
                onClick={() => setSelected(s.step)}
              >
                <span className="pg-step-num">{isDone ? <Check size={11} strokeWidth={3} /> : s.step}</span>
                {s.title}
              </button>
            </li>
          );
        })}
      </ol>

      <p className="pg-hint" title={current.hint}>
        {current.hint}
      </p>

      {verdict && (tampered || selected === 3) && (
        <span
          className={`pg-chain ${tampered ? 'is-broken' : 'is-valid'}`}
          title={
            tampered
              ? `Entry #${(verdict.brokenIndex ?? 0) + 1}\nstored SHA-256:     ${verdict.actualHash ?? 'none'}\nrecomputed SHA-256: ${verdict.expectedHash ?? 'n/a'}`
              : `All ${verdict.count} entries re-hash to their stored SHA-256 values.`
          }
        >
          {tampered
            ? `Break at #${(verdict.brokenIndex ?? 0) + 1}: stored ${verdict.actualHash?.slice(0, 8)} != ${verdict.expectedHash?.slice(0, 8)}`
            : `Chain verified (${verdict.count})`}
        </span>
      )}

      <div className="pg-actions">
        <Button
          size="compact-sm"
          variant="filled"
          leftSection={selected === 4 ? <Terminal size={14} /> : undefined}
          onClick={() => runStepAction(selected)}
        >
          {selected === 3 && tampered ? 'Restore chain' : current.actionLabel}
        </Button>
        <Tooltip label={colorMode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} withArrow>
          <Button size="compact-sm" variant="default" onClick={onToggleColorMode} aria-label="Toggle color mode">
            {colorMode === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </Button>
        </Tooltip>
        <Tooltip label="Restore MKT-101 to the seeded v1 and v2 state" withArrow>
          <Button
            size="compact-sm"
            variant="default"
            leftSection={<RotateCcw size={14} />}
            loading={resetting}
            onClick={handleReset}
          >
            Reset
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}
