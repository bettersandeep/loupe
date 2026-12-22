import React, { useEffect, useRef, useState, useCallback } from 'react';
// `forgeView` because App already has a `view` state for the canvas camera.
import { invoke, view as forgeView } from '@forge/bridge';
import {
  ActionIcon,
  Button,
  Kbd,
  Loader,
  Menu,
  NativeSelect,
  SegmentedControl,
  Slider,
  Tooltip
} from '@mantine/core';
import {
  ArrowLeft,
  Award,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeftRight,
  Columns2,
  Diff,
  Download,
  FileText,
  Image as ImageIcon,
  Layers,
  Lock,
  MapPin,
  Maximize,
  Minus,
  MousePointer2,
  Plug,
  Plus,
  ScanText,
  ShieldAlert,
  Sparkles,
  SquareDashed,
  TriangleAlert,
  Upload,
  X
} from 'lucide-react';
import type {
  AuditChainStatus,
  AuditEntry,
  CampaignContext,
  CopyBlock,
  FreezeZone,
  JiraTransition,
  LinkedIssueInfo,
  LockBoxTemplate,
  ProjectProofItem,
  ProofAttachment,
  ProofPin,
  ProofRecord,
  ProofStateResponse,
  TeamworkGraphStatus
} from './types';
import {
  analyzeImageVisualPreflight,
  loadImage,
  evaluateFreezeZones,
  compareProofImages,
  buildDiffHeatmapDataUri,
  computeDataUriSha256,
  renderCertificatePng,
  type VisualPreflightResult
} from './pixelDiff';
// Type-only import: the PDF engine (and its large pdfjs-dist dependency) is loaded lazily
// with a dynamic import() the first time a PDF attachment is rendered.
import type { PdfRenderResult } from './pdfEngine';
// ocrEngine is small. It loads the large tesseract.js package lazily, only when OCR runs.
import { isRasterAttachment, runLocalRasterOcr } from './ocrEngine';
import ComplianceRadarGadget from './ComplianceRadarGadget';
import ConfluenceProofCard from './ConfluenceProofCard';
import ConnectToolsModal from './ConnectToolsModal';
import IssueContextSidebar from './IssueContextSidebar';
import ProjectQueue from './ProjectQueue';
import InspectorPanel from './InspectorPanel';
import ProofModals from './ProofModals';
import {
  BrandMark,
  downloadDataUri,
  downloadJsonFile,
  EmptyState,
  formatError,
  GateBadge,
  ICON,
  Lozenge,
  summarizeAuditSources,
  Toast,
  VERIFY_COMMAND,
  type AuditFindingLike,
  type BoxGeometry,
  type CertificatePreview,
  type CompareMode,
  type PinSeverity,
  type ToastTone,
  type ToolMode
} from './shared';

type ViewState = { zoom: number; pan: { x: number; y: number } };

interface ProofMutationPayload {
  activeAttachmentId?: string;
  baselineAttachmentId?: string;
  evaluatedAttachmentId?: string;
  freezeZones?: FreezeZone[];
  pins?: ProofPin[];
  auditEntry?: AuditEntry;
}

/** Smallest Lock Box side (in % of the proof). Matches the draw-a-new-box minimum. */
const MIN_BOX_PCT = 2;

/** Canvas zoom limits (Ctrl/Cmd + wheel, toolbar buttons). */
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const FIT_VIEW: ViewState = { zoom: 1, pan: { x: 0, y: 0 } };

/** Upper bound on cached images / PDFs / rendered pages to prevent unbounded memory growth. */
const MAX_CACHE_ENTRIES = 10;

/** Maximum direct upload file size enforced client-side (3 MB). */
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;

const TOOL_DATA = [
  {
    value: 'pan',
    label: (
      <span className="seg-label" title="Inspect (Esc)">
        <MousePointer2 {...ICON} />
        Inspect
      </span>
    )
  },
  {
    value: 'pin',
    label: (
      <span className="seg-label" title="Add a comment pin (P)">
        <MapPin {...ICON} />
        Pin
      </span>
    )
  },
  {
    value: 'lockbox',
    label: (
      <span className="seg-label" title="Draw a Lock Box (L)">
        <SquareDashed {...ICON} />
        Lock Box
      </span>
    )
  }
];

const COMPARE_DATA = [
  {
    value: 'split',
    label: (
      <span className="seg-label">
        <Columns2 {...ICON} />
        Split
      </span>
    )
  },
  {
    value: 'onion',
    label: (
      <span className="seg-label">
        <Layers {...ICON} />
        Onion
      </span>
    )
  },
  {
    value: 'diff',
    label: (
      <span className="seg-label">
        <Diff {...ICON} />
        Diff
      </span>
    )
  }
];

/**
 * Class hooks for both SegmentedControls (canvas tool and compare mode).
 * styles.css gives them the same 28px height, 4px radius, and 12px/500 text as the toolbar buttons.
 */
const SEGMENTED_CLASSNAMES = {
  root: 'tb-seg',
  label: 'tb-seg-label',
  indicator: 'tb-seg-indicator'
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function clampZoom(z: number): number {
  return clamp(Number(z.toFixed(3)), MIN_ZOOM, MAX_ZOOM);
}

/** Rounds a % coordinate to 2 decimals so stored geometry stays clean. */
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function isPdfAttachment(att?: ProofAttachment | null): boolean {
  if (!att) return false;
  return (
    att.kind === 'pdf' ||
    (att.mimeType || '').toLowerCase() === 'application/pdf' ||
    /\.pdf$/i.test(att.filename || '')
  );
}

/** Keys PDFs by `${id}:p${page}` and raster images by `id` so page switches never diff mismatched pages. */
function imageCacheKey(att: ProofAttachment | undefined | null, page: number): string | null {
  if (!att) return null;
  return isPdfAttachment(att) ? `${att.id}:p${page}` : att.id;
}

/** Inserts into a plain object map while capping total entries (LRU eviction, never evicting protected keys). */
function putBounded<V>(
  map: Record<string, V>,
  key: string,
  value: V,
  max = MAX_CACHE_ENTRIES,
  protectedKeys: string[] = []
): Record<string, V> {
  const next: Record<string, V> = {};
  for (const k of Object.keys(map)) {
    if (k !== key) next[k] = map[k];
  }
  next[key] = value;
  const keys = Object.keys(next);
  if (keys.length > max) {
    const protectedSet = new Set(protectedKeys.filter(Boolean));
    protectedSet.add(key);
    let excess = keys.length - max;
    for (const k of keys) {
      if (excess <= 0) break;
      if (protectedSet.has(k)) continue;
      delete next[k];
      excess -= 1;
    }
  }
  return next;
}

function getGatedActiveId(res: ProofStateResponse | null): string | null {
  if (!res) return null;
  return (
    res.latestAttachmentId ||
    res.record?.activeAttachmentId ||
    res.attachments?.[res.attachments.length - 1]?.id ||
    null
  );
}

const SELF_APPROVAL_BLOCKED_MSG =
  'Strict separation of duties is on. You uploaded this proof, so another reviewer must export the certificate.';

/** Mirrors the backend rule: under strict SoD (default true), the uploader cannot export (approve) their own proof. */
function isSelfApprovalBlocked(res: ProofStateResponse): boolean {
  const strictSod = (res.strictSod ?? res.record?.strictSod) !== false;
  return strictSod && Boolean(res.selfApprovalWarning);
}

/**
 * Stages large base64/data-URI payloads in 180k-char chunks via `stageUploadChunk`
 * to stay safely under Forge KVS 240 KiB value limits and bridge payload limits.
 */
async function stagePayloadIfLarge(
  issueKey: string,
  payloadStr: string
): Promise<{ direct: string } | { uploadId: string; totalChunks: number }> {
  if (payloadStr.length <= 180_000) {
    return { direct: payloadStr };
  }
  const chunkSize = 180_000;
  const totalChunks = Math.ceil(payloadStr.length / chunkSize);
  const uploadId = `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const data = payloadStr.slice(chunkIndex * chunkSize, (chunkIndex + 1) * chunkSize);
    const res = (await invoke('stageUploadChunk', {
      issueKey,
      uploadId,
      chunkIndex,
      totalChunks,
      data
    })) as { ok?: boolean; error?: string } | undefined;
    if (res?.ok === false) {
      throw new Error(res.error || `Failed to upload chunk ${chunkIndex + 1} of ${totalChunks}.`);
    }
  }
  return { uploadId, totalChunks };
}

/**
 * Signature of everything the automatic pixel-diff depends on. Includes image identity keys,
 * content length/tail fingerprints, and every zone's geometry and tolerance.
 */
function freezeEvalSig(
  issueKey: string,
  baselineId: string,
  activeId: string,
  pdfPage: number,
  baseKey: string,
  activeKey: string,
  baseUri: string,
  activeUri: string,
  zones: FreezeZone[]
): string {
  const baseFp = `${baseKey}#${baseUri.length}:${baseUri.slice(-24)}`;
  const activeFp = `${activeKey}#${activeUri.length}:${activeUri.slice(-24)}`;
  return `${issueKey}:${baselineId}:${activeId}:p${pdfPage}:${baseFp}:${activeFp}:${zones
    .map((z) => `${z.id}@p${z.page || 1}:${z.xPct},${z.yPct},${z.wPct},${z.hPct}:${z.tolerancePct}`)
    .join('|')}`;
}

interface ContextInfo {
  moduleType: string | null;
  moduleKey?: string | null;
  extension?: { type?: string | null } | null;
  issueKey: string | null;
  projectKey: string | null;
}

function isConfluenceMacroContext(ctx: ContextInfo | null | undefined): boolean {
  return Boolean(
    ctx &&
      (ctx.moduleType === 'macro' ||
        ctx.extension?.type === 'macro' ||
        ctx.moduleKey === 'prooflock-proof-card')
  );
}

/** Module key of the jira:dashboardGadget in manifest.yml. */
const COMPLIANCE_RADAR_MODULE_KEY = 'prooflock-compliance-radar';
const FORGE_CONTEXT_TIMEOUT_MS = 3000;

function isComplianceRadarContext(ctx: ContextInfo | null | undefined): boolean {
  return Boolean(
    ctx &&
      (ctx.moduleKey === COMPLIANCE_RADAR_MODULE_KEY ||
        ctx.moduleType === 'jira:dashboardGadget' ||
        ctx.extension?.type === 'jira:dashboardGadget')
  );
}

/** Reads the Forge module key from the host with a 3-second timeout so boot never hangs. */
async function readForgeModuleKey(): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const context = await Promise.race([
      forgeView.getContext(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), FORGE_CONTEXT_TIMEOUT_MS);
      })
    ]);
    return typeof context?.moduleKey === 'string' ? context.moduleKey : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export default function App() {
  const [contextInfo, setContextInfo] = useState<ContextInfo | null>(null);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [projectItems, setProjectItems] = useState<ProjectProofItem[]>([]);
  const [state, setState] = useState<ProofStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmSeedOverwrite, setConfirmSeedOverwrite] = useState(false);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: ToastTone } | null>(null);

  // Live Jira transitions & publish gate block banner
  const [transitions, setTransitions] = useState<JiraTransition[]>([]);
  const [transitioning, setTransitioning] = useState(false);
  const [gateBlockBanner, setGateBlockBanner] = useState<string | null>(null);

  // Image & PDF caches (keyed by `${att.id}:p${page}` for PDFs, `att.id` for images)
  const [imgCache, setImgCache] = useState<Record<string, string>>({});
  const [diffUri, setDiffUri] = useState<string | null>(null);
  const [viewingAttachmentId, setViewingAttachmentId] = useState<string | null>(null);
  const [pdfPage, setPdfPage] = useState<number>(1);
  const [pdfPageCounts, setPdfPageCounts] = useState<Record<string, number>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const viewingAttachmentIdRef = useRef<string | null>(null);
  viewingAttachmentIdRef.current = viewingAttachmentId;
  const imgCacheRef = useRef<Record<string, string>>({});
  const pdfPageCountsRef = useRef<Record<string, number>>({});
  const rawPdfCacheRef = useRef<Record<string, string>>({});
  const pdfRenderedCacheRef = useRef<Record<string, PdfRenderResult>>({});
  const inFlightRef = useRef<Set<string>>(new Set());
  const savedCopyLayerPageRef = useRef<Map<string, number>>(new Map());
  const pdfPageChangedRef = useRef<boolean>(false);

  // Concurrency & cancellation refs
  const stateRef = useRef<ProofStateResponse | null>(null);
  stateRef.current = state;
  const activeIssueKeyRef = useRef<string | null>(null);
  activeIssueKeyRef.current = selectedIssueKey;
  const activePdfPageRef = useRef<number>(1);
  activePdfPageRef.current = pdfPage;
  const activeLoadIdRef = useRef<number>(0);
  const activeQueueLoadIdRef = useRef<number>(0);
  const activeTransitionLoadIdRef = useRef<number>(0);
  const activeCampaignLoadIdRef = useRef<number>(0);
  const evalSeqRef = useRef<number>(0);
  const mutationQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const lastEvalSig = useRef<string>('');

  // Timers & active window listener cleanup refs
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seedConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusPinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusZoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boxEditCleanupRef = useRef<(() => void) | null>(null);

  // Studio interaction state
  const [tool, setTool] = useState<ToolMode>('pan');
  const [compareMode, setCompareMode] = useState<CompareMode>('split');
  const [splitPct, setSplitPct] = useState(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [onionOpacity, setOnionOpacity] = useState(55);

  // Canvas camera
  const [view, setView] = useState<ViewState>(FIT_VIEW);
  const { zoom, pan } = view;
  const [isPanning, setIsPanning] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  // Connect Tools modal
  const [connectOpen, setConnectOpen] = useState(false);

  // Selection & Thread / Linked Task states
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [submittingReplyFor, setSubmittingReplyFor] = useState<string | null>(null);
  const [creatingTaskFor, setCreatingTaskFor] = useState<string | null>(null);

  const pinCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const zoneCardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Drawing a new Lock Box
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurr, setDragCurr] = useState<{ x: number; y: number } | null>(null);
  const dragCurrRef = useRef<{ x: number; y: number } | null>(null);
  const [pendingBox, setPendingBox] = useState<BoxGeometry | null>(null);
  const [boxLabel, setBoxLabel] = useState('');
  const [savingBox, setSavingBox] = useState(false);

  // Moving / resizing an existing Lock Box
  const [liveBox, setLiveBox] = useState<({ id: string } & BoxGeometry) | null>(null);

  // Approved Proof Certificate preview modal
  const [certPreview, setCertPreview] = useState<CertificatePreview | null>(null);
  const [attachingCert, setAttachingCert] = useState(false);

  // Deterministic visual preflight, pasted-copy audit, audit chain verification, and SoD toggle
  const [visualPreflight, setVisualPreflight] = useState<VisualPreflightResult | null>(null);
  const [auditingPastedCopy, setAuditingPastedCopy] = useState(false);
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [runningTamperDrill, setRunningTamperDrill] = useState(false);
  const [savingSod, setSavingSod] = useState(false);

  // Reusable Lock Box templates. null means "not loaded yet".
  const [lockBoxTemplates, setLockBoxTemplates] = useState<LockBoxTemplate[] | null>(null);
  const [lockBoxTemplatesError, setLockBoxTemplatesError] = useState<string | null>(null);
  const [templateBusy, setTemplateBusy] = useState(false);

  // Adding a new Pin
  const [pendingPin, setPendingPin] = useState<{ xPct: number; yPct: number } | null>(null);
  const [pinTitle, setPinTitle] = useState('');
  const [pinText, setPinText] = useState('');
  const [pinSeverity, setPinSeverity] = useState<PinSeverity>('change');
  const [savingPin, setSavingPin] = useState(false);

  const [resolvedProjectKey, setResolvedProjectKey] = useState<string | null>(null);

  // Cleanup all timers and active window drag listeners on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (seedConfirmTimerRef.current) clearTimeout(seedConfirmTimerRef.current);
      if (focusPinTimerRef.current) clearTimeout(focusPinTimerRef.current);
      if (focusZoneTimerRef.current) clearTimeout(focusZoneTimerRef.current);
      boxEditCleanupRef.current?.();
      boxEditCleanupRef.current = null;
    };
  }, []);

  const showToast = useCallback((msg: string, tone: ToastTone = 'info') => {
    setToast({ msg, tone });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast((curr) => (curr?.msg === msg ? null : curr));
    }, 4000);
  }, []);

  // Reset all issue-scoped UI state and caches whenever the active issue changes
  const prevIssueKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevIssueKeyRef.current === selectedIssueKey) return;
    prevIssueKeyRef.current = selectedIssueKey;

    boxEditCleanupRef.current?.();
    boxEditCleanupRef.current = null;
    evalSeqRef.current += 1;
    lastEvalSig.current = '';
    pdfPageChangedRef.current = false;

    imgCacheRef.current = {};
    pdfPageCountsRef.current = {};
    rawPdfCacheRef.current = {};
    pdfRenderedCacheRef.current = {};
    inFlightRef.current.clear();
    savedCopyLayerPageRef.current.clear();
    if (seedConfirmTimerRef.current) {
      clearTimeout(seedConfirmTimerRef.current);
      seedConfirmTimerRef.current = null;
    }

    setImgCache({});
    setPdfPageCounts({});
    setViewingAttachmentId(null);
    setPdfPage(1);
    setView(FIT_VIEW);
    setTool('pan');
    setTransitions([]);
    setGateBlockBanner(null);
    setLoadError(null);
    setConfirmSeedOverwrite(false);
    setSelectedPinId(null);
    setSelectedZoneId(null);
    setReplyDrafts({});
    setPendingPin(null);
    setPendingBox(null);
    setLiveBox(null);
    setCertPreview(null);
    setVisualPreflight(null);
    setDiffUri(null);
    setDragStart(null);
    setDragCurr(null);
    dragCurrRef.current = null;
    setConnectOpen(false);
    setLockBoxTemplates(null);
    setLockBoxTemplatesError(null);
  }, [selectedIssueKey]);

  /**
   * Serializes any record-mutating resolver call per issue through a single FIFO barrier
   * so rapid edits never race or overwrite each other on the backend.
   */
  const enqueueIssueAction = useCallback(
    <T,>(issueKey: string, action: () => Promise<T>): Promise<T> => {
      const prevTail = mutationQueueRef.current.get(issueKey) ?? Promise.resolve();
      const task = prevTail.catch(() => undefined).then(action);
      mutationQueueRef.current.set(issueKey, task);
      void task.finally(() => {
        if (mutationQueueRef.current.get(issueKey) === task) {
          mutationQueueRef.current.delete(issueKey);
        }
      });
      return task;
    },
    []
  );

  /**
   * Serializes all `saveProofMutations` calls per issue so rapid edits never clobber each other
   * via stale render closures, with centralized error handling and issue-key state guards.
   */
  const enqueueProofMutation = useCallback(
    (
      issueKey: string,
      buildPayload: (current: ProofStateResponse) => ProofMutationPayload | null | Promise<ProofMutationPayload | null>,
      options?: {
        errorPrefix?: string;
        onError?: (err: unknown) => void;
      }
    ): Promise<ProofRecord | null> => {
      return enqueueIssueAction(issueKey, async (): Promise<ProofRecord | null> => {
        try {
          const current = stateRef.current?.issueKey === issueKey ? stateRef.current : null;
          if (!current) return null;
          const payload = await buildPayload(current);
          if (!payload) return null;

          const saved = (await invoke('saveProofMutations', {
            issueKey,
            ...payload
          })) as { ok?: boolean; error?: string; record?: ProofRecord };

          if (saved?.ok === false) {
            throw new Error(saved.error || 'Could not save proof changes.');
          }
          if (saved?.record) {
            const nextCert = saved.record.approvedAt ? stateRef.current?.certificate : null;
            if (stateRef.current && stateRef.current.issueKey === issueKey) {
              stateRef.current = { ...stateRef.current, record: saved.record, certificate: nextCert };
            }
            setState((prev) =>
              prev && prev.issueKey === issueKey
                ? { ...prev, record: saved.record!, certificate: saved.record!.approvedAt ? prev.certificate : null }
                : prev
            );
            return saved.record;
          }
          return null;
        } catch (err: unknown) {
          options?.onError?.(err);
          const prefix = options?.errorPrefix || 'Save failed';
          showToast(`${prefix}: ${formatError(err)}`, 'error');
          return null;
        }
      });
    },
    [enqueueIssueAction, showToast]
  );

  const loadTransitions = useCallback(async (issueKey: string) => {
    const reqId = ++activeTransitionLoadIdRef.current;
    try {
      const res = (await invoke('getIssueTransitions', { issueKey })) as {
        transitions?: JiraTransition[];
      };
      if (reqId !== activeTransitionLoadIdRef.current || activeIssueKeyRef.current !== issueKey) return;
      setTransitions(Array.isArray(res?.transitions) ? res.transitions : []);
    } catch {
      if (reqId !== activeTransitionLoadIdRef.current || activeIssueKeyRef.current !== issueKey) return;
      setTransitions([]);
    }
  }, []);

  const loadCampaignContext = useCallback(async (issueKey: string) => {
    const reqId = ++activeCampaignLoadIdRef.current;
    try {
      const res = (await invoke('getCampaignContext', { issueKey })) as CampaignContext & {
        status?: 'live' | 'degraded';
        twgStatus?: TeamworkGraphStatus;
        reason?: string | null;
      };
      if (reqId !== activeCampaignLoadIdRef.current || activeIssueKeyRef.current !== issueKey) return;
      if (!res || typeof res !== 'object') return;
      const derivedTwgStatus: TeamworkGraphStatus =
        res.twgStatus === 'ok' || res.twgStatus === 'degraded'
          ? res.twgStatus
          : res.status === 'live'
            ? 'ok'
            : 'degraded';
      const normalizedContext: CampaignContext = {
        epic: res.epic ?? null,
        reviewers: Array.isArray(res.reviewers) ? res.reviewers : [],
        brandGuide: res.brandGuide ?? null,
        twgStatus: derivedTwgStatus,
        status: res.status,
        reason: res.reason ?? null
      };
      if (stateRef.current && stateRef.current.issueKey === issueKey) {
        stateRef.current = {
          ...stateRef.current,
          campaignContext: normalizedContext,
          twgStatus: derivedTwgStatus
        };
      }
      setState((prev) =>
        prev && prev.issueKey === issueKey
          ? {
              ...prev,
              campaignContext: normalizedContext,
              twgStatus: derivedTwgStatus
            }
          : prev
      );
    } catch {
      if (reqId !== activeCampaignLoadIdRef.current || activeIssueKeyRef.current !== issueKey) return;
      // Preserve an existing campaignContext (such as the web playground shim) if getCampaignContext fails.
      if (stateRef.current && stateRef.current.issueKey === issueKey && !stateRef.current.campaignContext) {
        stateRef.current = { ...stateRef.current, twgStatus: 'degraded' };
        setState((prev) =>
          prev && prev.issueKey === issueKey && !prev.campaignContext
            ? { ...prev, twgStatus: 'degraded' }
            : prev
        );
      }
    }
  }, []);

  const loadIssueState = useCallback(
    async (issueKey: string) => {
      const loadId = ++activeLoadIdRef.current;
      activeIssueKeyRef.current = issueKey;
      setLoading(true);
      setLoadError(null);
      setGateBlockBanner(null);
      setViewingAttachmentId(null);
      setPdfPage(1);
      setView(FIT_VIEW);
      pdfPageChangedRef.current = false;
      try {
        const res = (await invoke('getProofState', { issueKey })) as ProofStateResponse;
        if (loadId !== activeLoadIdRef.current) return;
        stateRef.current = res;
        setState(res);
        void loadTransitions(issueKey);
        void loadCampaignContext(issueKey);
      } catch (err: unknown) {
        if (loadId !== activeLoadIdRef.current) return;
        const msg = formatError(err);
        setLoadError(msg);
        showToast(`Load error: ${msg}`, 'error');
      } finally {
        if (loadId === activeLoadIdRef.current) {
          setLoading(false);
        }
      }
    },
    [showToast, loadTransitions, loadCampaignContext]
  );

  const loadProjectQueue = useCallback(
    async (projectKey?: string | null) => {
      const reqId = ++activeQueueLoadIdRef.current;
      setLoading(true);
      try {
        const res = (await invoke('listProjectProofs', {
          projectKey: projectKey || undefined
        })) as { items?: ProjectProofItem[]; projectKey?: string };
        if (reqId !== activeQueueLoadIdRef.current) return;
        setProjectItems(res?.items || []);
        if (res?.projectKey) setResolvedProjectKey(res.projectKey);
      } catch (err: unknown) {
        if (reqId !== activeQueueLoadIdRef.current) return;
        showToast(`Queue error: ${formatError(err)}`, 'error');
      } finally {
        if (reqId === activeQueueLoadIdRef.current) {
          setLoading(false);
        }
      }
    },
    [showToast]
  );

  useEffect(() => {
    (async () => {
      try {
        // The dashboard gadget has no issue or project, so detect it before asking the backend for context.
        const moduleKey = await readForgeModuleKey();
        if (moduleKey === COMPLIANCE_RADAR_MODULE_KEY) {
          setContextInfo({
            moduleType: 'jira:dashboardGadget',
            moduleKey,
            issueKey: null,
            projectKey: null
          });
          setLoading(false);
          return;
        }
        const rawCtx = (await invoke('getContextInfo')) as ContextInfo;
        const ctx: ContextInfo = {
          ...rawCtx,
          moduleKey: rawCtx?.moduleKey ?? moduleKey
        };
        setContextInfo(ctx);
        if (isConfluenceMacroContext(ctx) || isComplianceRadarContext(ctx)) {
          setLoading(false);
          return;
        }
        if (ctx?.projectKey) setResolvedProjectKey(ctx.projectKey);
        if (ctx?.issueKey) {
          setSelectedIssueKey(ctx.issueKey);
          await loadIssueState(ctx.issueKey);
        } else {
          await loadProjectQueue(ctx?.projectKey || null);
        }
      } catch (err: unknown) {
        const msg = formatError(err);
        setLoadError(msg);
        setLoading(false);
        showToast(`Init failed: ${msg}`, 'error');
      }
    })();
  }, [loadIssueState, loadProjectQueue, showToast]);

  // Automatically clear gate block banner once the Publish Gate clears
  useEffect(() => {
    if (state?.record?.gate?.allowed) {
      setGateBlockBanner(null);
    }
  }, [state?.record?.gate?.allowed]);

  // Direct draggable Split Curtain window listeners
  useEffect(() => {
    if (!isDraggingSplit) return;
    const onMove = (ev: MouseEvent) => {
      const rect = frameRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const pct = clamp(((ev.clientX - rect.left) / rect.width) * 100, 0, 100);
      setSplitPct(Math.round(pct));
    };
    const onUp = () => setIsDraggingSplit(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isDraggingSplit]);

  // Drawing a new Lock Box: attach window listeners while dragStart is active so releasing outside canvas cleans up
  useEffect(() => {
    if (!dragStart) return;
    const onMove = (ev: MouseEvent) => {
      const rect = frameRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const x = clamp(((ev.clientX - rect.left) / rect.width) * 100, 0, 100);
      const y = clamp(((ev.clientY - rect.top) / rect.height) * 100, 0, 100);
      dragCurrRef.current = { x, y };
      setDragCurr({ x, y });
    };
    const onUp = () => {
      const end = dragCurrRef.current;
      setDragStart(null);
      setDragCurr(null);
      dragCurrRef.current = null;
      if (!end) return;
      const xPct = Math.min(dragStart.x, end.x);
      const yPct = Math.min(dragStart.y, end.y);
      const wPct = Math.abs(end.x - dragStart.x);
      const hPct = Math.abs(end.y - dragStart.y);
      if (wPct >= MIN_BOX_PCT && hPct >= MIN_BOX_PCT) {
        setPendingBox({ xPct, yPct, wPct, hPct });
        setBoxLabel('');
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [dragStart]);

  const zoomTo = useCallback((getNext: (prev: number) => number, anchor?: { x: number; y: number }) => {
    setView((prev) => {
      const next = clampZoom(getNext(prev.zoom));
      if (next === prev.zoom) return prev;
      if (next <= 1) return { zoom: next, pan: { x: 0, y: 0 } };

      const vp = viewportRef.current;
      const frame = frameRef.current;
      if (!vp || !frame) return { ...prev, zoom: next };
      const vpRect = vp.getBoundingClientRect();
      const ax = anchor?.x ?? vpRect.left + vpRect.width / 2;
      const ay = anchor?.y ?? vpRect.top + vpRect.height / 2;
      const originX = vpRect.left + vp.clientLeft + frame.offsetLeft - vp.scrollLeft + frame.offsetWidth / 2;
      const originY = vpRect.top + vp.clientTop + frame.offsetTop - vp.scrollTop;
      const dx = ax - originX;
      const dy = ay - originY;
      const ratio = next / prev.zoom;
      return {
        zoom: next,
        pan: { x: dx - (dx - prev.pan.x) * ratio, y: dy - (dy - prev.pan.y) * ratio }
      };
    });
  }, []);

  // Smooth Ctrl/Cmd + scroll wheel zoom
  const hasCanvas = Boolean(!loading && selectedIssueKey && (state?.attachments?.length || 0) > 0);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = clamp(e.deltaY, -50, 50);
      const factor = Math.exp(-delta * 0.0025);
      zoomTo((z) => z * factor, { x: e.clientX, y: e.clientY });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [hasCanvas, zoomTo]);

  // Drag-to-pan window listeners
  useEffect(() => {
    const onMove = (ev: MouseEvent) => {
      const drag = panDragRef.current;
      if (!drag) return;
      const dx = ev.clientX - drag.startX;
      const dy = ev.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 3) {
        drag.moved = true;
        setIsPanning(true);
      }
      if (drag.moved) {
        setView((prev) => ({ ...prev, pan: { x: drag.originX + dx, y: drag.originY + dy } }));
      }
    };
    const onUp = () => {
      if (panDragRef.current) {
        panDragRef.current = null;
        setIsPanning(false);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Keyboard shortcuts: Escape -> Inspect / close modal, P -> Pin, L -> Lock Box
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() || '';
      const isTyping =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (e.key === 'Escape') {
        if (connectOpen || pendingPin || pendingBox || certPreview) return;
        if (tool !== 'pan') {
          setTool('pan');
          setDragStart(null);
          setDragCurr(null);
          return;
        }
        if (!isTyping) {
          setSelectedPinId(null);
          setSelectedZoneId(null);
        }
        return;
      }

      if (
        isTyping ||
        connectOpen ||
        pendingPin ||
        pendingBox ||
        certPreview ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey
      ) {
        return;
      }

      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        setTool('pin');
      } else if (e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        setTool('lockbox');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tool, pendingPin, pendingBox, connectOpen, certPreview]);

  const baselineId = state?.record?.baselineAttachmentId || null;
  const gatedActiveId = getGatedActiveId(state);
  const activeId =
    (viewingAttachmentId && state?.attachments?.some((a) => a.id === viewingAttachmentId)
      ? viewingAttachmentId
      : gatedActiveId) || null;
  const isViewingOlderVersion = Boolean(activeId && gatedActiveId && activeId !== gatedActiveId);

  const getProtectedImageKeys = useCallback((): string[] => {
    const cur = stateRef.current;
    if (!cur) return [];
    const curGatedId = getGatedActiveId(cur);
    const curViewingId = viewingAttachmentIdRef.current;
    const baseAtt = cur.attachments.find((a) => a.id === cur.record.baselineAttachmentId);
    const gatedAtt = cur.attachments.find((a) => a.id === curGatedId);
    const viewingAtt = curViewingId ? cur.attachments.find((a) => a.id === curViewingId) : undefined;
    const keys: string[] = [];
    const bk = imageCacheKey(baseAtt, activePdfPageRef.current);
    const gk = imageCacheKey(gatedAtt, activePdfPageRef.current);
    const vk = imageCacheKey(viewingAtt, activePdfPageRef.current);
    if (bk) keys.push(bk);
    if (gk) keys.push(gk);
    if (vk) keys.push(vk);
    return keys;
  }, []);

  const setCachedImage = useCallback(
    (cacheKey: string, dataUri: string) => {
      const unchanged = imgCacheRef.current[cacheKey] === dataUri;
      imgCacheRef.current = putBounded(
        imgCacheRef.current,
        cacheKey,
        dataUri,
        MAX_CACHE_ENTRIES,
        getProtectedImageKeys()
      );
      if (!unchanged) {
        setImgCache(imgCacheRef.current);
      }
    },
    [getProtectedImageKeys]
  );

  // Fetch baseline & active attachment binaries via Forge backend resolver.
  // Reads caches via refs so writing to cache does not re-trigger the loader effect.
  const ensureAttachmentLoaded = useCallback(
    async (
      att: ProofAttachment,
      targetPageNum: number,
      issueKey: string,
      hasSavedCopyLayer: boolean,
      isActiveAttachment: boolean
    ) => {
      const pdfMode = isPdfAttachment(att);

      if (!pdfMode) {
        const cachedUri = imgCacheRef.current[att.id];
        if (cachedUri) {
          // Refresh LRU recency on cache hit without triggering a redundant React state update.
          imgCacheRef.current = putBounded(
            imgCacheRef.current,
            att.id,
            cachedUri,
            MAX_CACHE_ENTRIES,
            getProtectedImageKeys()
          );
          return;
        }
        if (inFlightRef.current.has(att.id)) return;
        inFlightRef.current.add(att.id);
        try {
          const res = (await invoke('getAttachmentData', {
            attachmentId: att.id,
            mimeType: att.mimeType
          })) as { attachmentId: string; dataUri: string };
          if (activeIssueKeyRef.current !== issueKey) return;
          setCachedImage(res.attachmentId, res.dataUri);
        } catch (err: unknown) {
          if (activeIssueKeyRef.current === issueKey) {
            showToast(`Image stream error: ${formatError(err)}`, 'error');
          }
        } finally {
          inFlightRef.current.delete(att.id);
        }
        return;
      }

      const knownCount = pdfPageCountsRef.current[att.id];
      const clampedPage = knownCount ? clamp(targetPageNum, 1, knownCount) : Math.max(1, targetPageNum);
      const pageKey = `${att.id}:p${clampedPage}`;

      const persistPdfBlocks = async (rendered: PdfRenderResult, actualPage: number) => {
        if (!isActiveAttachment || rendered.blocks.length === 0) return;
        if (activeIssueKeyRef.current !== issueKey || activePdfPageRef.current !== targetPageNum) return;
        const copyKey = `${issueKey}:${att.id}`;
        if (savedCopyLayerPageRef.current.get(copyKey) === actualPage) return;

        if (actualPage === 1 && hasSavedCopyLayer && !pdfPageChangedRef.current) {
          savedCopyLayerPageRef.current.set(copyKey, actualPage);
          return;
        }

        const prevSavedPage = savedCopyLayerPageRef.current.get(copyKey);
        savedCopyLayerPageRef.current.set(copyKey, actualPage);
        try {
          const saved = (await invoke('saveCopyLayers', {
            issueKey,
            attachmentId: att.id,
            blocks: rendered.blocks,
            force: pdfPageChangedRef.current
          })) as { ok: boolean; skipped?: boolean; record?: ProofRecord };
          if (saved?.record && !saved.skipped) {
            if (stateRef.current && stateRef.current.issueKey === issueKey) {
              stateRef.current = { ...stateRef.current, record: saved.record };
            }
            setState((prev) =>
              prev && prev.issueKey === issueKey ? { ...prev, record: saved.record! } : prev
            );
          }
        } catch (err: unknown) {
          if (prevSavedPage === undefined) {
            savedCopyLayerPageRef.current.delete(copyKey);
          } else {
            savedCopyLayerPageRef.current.set(copyKey, prevSavedPage);
          }
          console.warn('saveCopyLayers failed:', formatError(err));
        }
      };

      const cachedRender = pdfRenderedCacheRef.current[pageKey];
      if (cachedRender) {
        if (activeIssueKeyRef.current !== issueKey || activePdfPageRef.current !== targetPageNum) return;
        pdfRenderedCacheRef.current = putBounded(
          pdfRenderedCacheRef.current,
          pageKey,
          cachedRender,
          MAX_CACHE_ENTRIES,
          getProtectedImageKeys()
        );
        setCachedImage(pageKey, cachedRender.imageDataUri);
        void persistPdfBlocks(cachedRender, clampedPage);
        return;
      }

      if (inFlightRef.current.has(pageKey)) return;
      inFlightRef.current.add(pageKey);

      try {
        let rawDataUri = rawPdfCacheRef.current[att.id];
        if (rawDataUri) {
          rawPdfCacheRef.current = putBounded(rawPdfCacheRef.current, att.id, rawDataUri, MAX_CACHE_ENTRIES);
        } else {
          const res = (await invoke('getAttachmentData', {
            attachmentId: att.id,
            mimeType: att.mimeType || 'application/pdf'
          })) as { attachmentId: string; dataUri: string };
          if (activeIssueKeyRef.current !== issueKey) return;
          rawDataUri = res.dataUri;
          rawPdfCacheRef.current = putBounded(rawPdfCacheRef.current, att.id, rawDataUri, MAX_CACHE_ENTRIES);
        }

        // Lazy-load pdfjs only when a PDF is actually on screen (keeps the main bundle small).
        const { renderPdfAttachment } = await import('./pdfEngine');
        const rendered = await renderPdfAttachment(rawDataUri, clampedPage);

        // Cancel out-of-order renders if the user switched issues or navigated to another page.
        if (activeIssueKeyRef.current !== issueKey) return;

        const actualPage = clamp(clampedPage, 1, rendered.pageCount);
        const actualPageKey = `${att.id}:p${actualPage}`;
        pdfRenderedCacheRef.current = putBounded(
          pdfRenderedCacheRef.current,
          actualPageKey,
          rendered,
          MAX_CACHE_ENTRIES,
          getProtectedImageKeys()
        );

        if (pdfPageCountsRef.current[att.id] !== rendered.pageCount) {
          pdfPageCountsRef.current = { ...pdfPageCountsRef.current, [att.id]: rendered.pageCount };
          setPdfPageCounts(pdfPageCountsRef.current);
        }

        if (activePdfPageRef.current !== targetPageNum) return;
        setCachedImage(actualPageKey, rendered.imageDataUri);
        await persistPdfBlocks(rendered, actualPage);
      } catch (err: unknown) {
        if (activeIssueKeyRef.current === issueKey) {
          showToast(`PDF render error: ${formatError(err)}`, 'error');
        }
      } finally {
        inFlightRef.current.delete(pageKey);
      }
    },
    [getProtectedImageKeys, setCachedImage, showToast]
  );

  useEffect(() => {
    if (!state) return;
    const baseAtt = state.attachments.find((a) => a.id === baselineId);
    const gatedAtt = state.attachments.find((a) => a.id === gatedActiveId);
    const viewingAtt = state.attachments.find((a) => a.id === activeId);
    const copyLayers = state.record?.copyLayers || {};

    if (baseAtt) {
      const hasSaved = Boolean(copyLayers[baseAtt.id]?.blocks?.length);
      void ensureAttachmentLoaded(
        baseAtt,
        pdfPage,
        state.issueKey,
        hasSaved,
        baseAtt.id === gatedActiveId
      );
    }
    if (gatedAtt && gatedAtt.id !== baseAtt?.id) {
      const hasSaved = Boolean(copyLayers[gatedAtt.id]?.blocks?.length);
      void ensureAttachmentLoaded(gatedAtt, pdfPage, state.issueKey, hasSaved, true);
    }
    if (viewingAtt && viewingAtt.id !== baseAtt?.id && viewingAtt.id !== gatedAtt?.id) {
      const hasSaved = Boolean(copyLayers[viewingAtt.id]?.blocks?.length);
      void ensureAttachmentLoaded(viewingAtt, pdfPage, state.issueKey, hasSaved, false);
    }
  }, [state, baselineId, gatedActiveId, activeId, pdfPage, ensureAttachmentLoaded]);

  // Clamp pdfPage if switching to a PDF with fewer pages
  useEffect(() => {
    const activePages = activeId ? pdfPageCounts[activeId] || 0 : 0;
    const gatedPages = gatedActiveId ? pdfPageCounts[gatedActiveId] || 0 : 0;
    const basePages = baselineId ? pdfPageCounts[baselineId] || 0 : 0;
    const maxPages = Math.max(activePages, gatedPages, basePages);
    if (maxPages > 0 && pdfPage > maxPages) {
      setPdfPage(maxPages);
    }
  }, [activeId, gatedActiveId, baselineId, pdfPageCounts, pdfPage]);

  const handlePdfPageChange = (nextPage: number) => {
    const activePages = activeId ? pdfPageCounts[activeId] || 0 : 0;
    const gatedPages = gatedActiveId ? pdfPageCounts[gatedActiveId] || 0 : 0;
    const basePages = baselineId ? pdfPageCounts[baselineId] || 0 : 0;
    const maxPages = Math.max(1, activePages, gatedPages, basePages);
    const clamped = clamp(nextPage, 1, maxPages);
    if (clamped === pdfPage) return;
    pdfPageChangedRef.current = true;
    lastEvalSig.current = '';
    setDiffUri(null);
    setPdfPage(clamped);
  };

  // Automatically run deterministic pixel-diff across every Lock Box when images load.
  // Always evaluates baselineAttachmentId vs gatedActiveId (never cleared by viewing older versions).
  // Evaluates ONLY Lock Boxes on the current page, preserving other pages' driftPct and violated.
  useEffect(() => {
    if (!state || !baselineId || !gatedActiveId) return;
    const baseAtt = state.attachments.find((a) => a.id === baselineId);
    const gatedAtt = state.attachments.find((a) => a.id === gatedActiveId);
    const baseKey = imageCacheKey(baseAtt, pdfPage);
    const gatedKey = imageCacheKey(gatedAtt, pdfPage);
    if (!baseKey || !gatedKey) return;

    const baseUri = imgCache[baseKey];
    const gatedUri = imgCache[gatedKey];
    if (!baseUri || !gatedUri) return;

    const issueKey = state.issueKey;
    const currentPage = isPdfAttachment(gatedAtt) ? pdfPage : 1;
    const allZones = state.record.freezeZones || [];
    const pageZones = allZones.filter((z) => (z.page || 1) === currentPage);
    const evalSig = freezeEvalSig(
      issueKey,
      baselineId,
      gatedActiveId,
      currentPage,
      baseKey,
      gatedKey,
      baseUri,
      gatedUri,
      pageZones
    );
    if (lastEvalSig.current === evalSig) return;
    lastEvalSig.current = evalSig;

    const seq = ++evalSeqRef.current;
    const pendingVerification = state.record.pendingVerification;

    (async () => {
      try {
        const [baseImg, gatedImg] = await Promise.all([loadImage(baseUri), loadImage(gatedUri)]);
        if (seq !== evalSeqRef.current || activeIssueKeyRef.current !== issueKey) return;

        const same = baselineId === gatedActiveId;
        const { evaluated, diffUri: nextDiffUri } = compareProofImages(baseImg, gatedImg, pageZones, same);
        if (seq !== evalSeqRef.current || activeIssueKeyRef.current !== issueKey) return;
        if (!viewingAttachmentIdRef.current || viewingAttachmentIdRef.current === gatedActiveId) {
          setDiffUri(nextDiffUri);
        }

        const changed = evaluated.some(
          (ez, idx) =>
            ez.violated !== pageZones[idx]?.violated ||
            Math.abs((ez.driftPct || 0) - (pageZones[idx]?.driftPct || 0)) > 0.05 ||
            pageZones[idx]?.evaluatedAttachmentId !== gatedActiveId
        );

        if (changed || pendingVerification) {
          const evaluatedById = new Map(evaluated.map((z) => [z.id, z]));
          await enqueueProofMutation(
            issueKey,
            (current) => {
              const currentGatedId = getGatedActiveId(current);
              if (
                seq !== evalSeqRef.current ||
                currentGatedId !== gatedActiveId ||
                current.record.baselineAttachmentId !== baselineId
              ) {
                return null;
              }
              const latestZones = current.record.freezeZones || [];
              // Merge drift/violated/evaluatedAttachmentId only onto zones on currentPage whose geometry did not change.
              // Zones on other PDF pages keep their existing driftPct, violated, and evaluatedAttachmentId untouched.
              const merged = latestZones.map((lz) => {
                if ((lz.page || 1) !== currentPage) return lz;
                const ez = evaluatedById.get(lz.id);
                if (
                  !ez ||
                  ez.xPct !== lz.xPct ||
                  ez.yPct !== lz.yPct ||
                  ez.wPct !== lz.wPct ||
                  ez.hPct !== lz.hPct ||
                  ez.tolerancePct !== lz.tolerancePct
                ) {
                  return lz;
                }
                return {
                  ...lz,
                  driftPct: ez.driftPct,
                  violated: ez.violated,
                  evaluatedAttachmentId: gatedActiveId
                };
              });
              return {
                freezeZones: merged,
                evaluatedAttachmentId: gatedActiveId
              };
            },
            { errorPrefix: 'Freeze evaluation save failed' }
          );
        }
      } catch (err: unknown) {
        console.error('Freeze evaluation error:', err);
      }
    })();
  }, [state, baselineId, gatedActiveId, imgCache, pdfPage, enqueueProofMutation]);

  // Generate visual diff heatmap when inspecting an older version without mutating gate state.
  useEffect(() => {
    if (!isViewingOlderVersion || !state || !baselineId || !activeId) return;
    const baseAtt = state.attachments.find((a) => a.id === baselineId);
    const activeAtt = state.attachments.find((a) => a.id === activeId);
    const baseKey = imageCacheKey(baseAtt, pdfPage);
    const activeKey = imageCacheKey(activeAtt, pdfPage);
    if (!baseKey || !activeKey) return;
    if (baselineId === activeId) {
      setDiffUri(null);
      return;
    }
    const baseUri = imgCache[baseKey];
    const activeUri = imgCache[activeKey];
    if (!baseUri || !activeUri) return;

    let cancelled = false;
    (async () => {
      try {
        const [baseImg, activeImg] = await Promise.all([loadImage(baseUri), loadImage(activeUri)]);
        if (cancelled) return;
        setDiffUri(buildDiffHeatmapDataUri(baseImg, activeImg) || null);
      } catch {
        // Ignore preview heatmap errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state, baselineId, activeId, imgCache, pdfPage]);

  // Run deterministic visual preflight automatically whenever the active proof image loads.
  useEffect(() => {
    if (!state || !activeId) {
      setVisualPreflight(null);
      return;
    }
    const activeAtt = state.attachments.find((a) => a.id === activeId);
    const activeKey = imageCacheKey(activeAtt, pdfPage);
    const uri = activeKey ? imgCache[activeKey] : undefined;
    if (!uri) {
      setVisualPreflight(null);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const img = await loadImage(uri);
        if (cancelled) return;
        setVisualPreflight(analyzeImageVisualPreflight(img));
      } catch {
        if (!cancelled) setVisualPreflight(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state, activeId, imgCache, pdfPage]);

  const armSeedOverwriteConfirm = (msg: string) => {
    setConfirmSeedOverwrite(true);
    if (seedConfirmTimerRef.current) clearTimeout(seedConfirmTimerRef.current);
    seedConfirmTimerRef.current = setTimeout(() => {
      seedConfirmTimerRef.current = null;
      setConfirmSeedOverwrite(false);
    }, 6000);
    showToast(msg, 'info');
  };

  const handleSeedDemo = async () => {
    const hasExistingAnnotations = Boolean(
      state?.record?.freezeZones?.length || state?.record?.pins?.length
    );
    if (hasExistingAnnotations && !confirmSeedOverwrite) {
      armSeedOverwriteConfirm(
        'This work item already has Lock Boxes or Pins. Click Seed again to confirm overwrite.'
      );
      return;
    }

    const shouldConfirmOverwrite = confirmSeedOverwrite;
    if (seedConfirmTimerRef.current) {
      clearTimeout(seedConfirmTimerRef.current);
      seedConfirmTimerRef.current = null;
    }
    setConfirmSeedOverwrite(false);

    setBusyMsg('Seeding NovaCard Pro v1 + v2 and legal Lock Boxes…');
    try {
      const res = (await invoke('seedGoldenDemo', {
        issueKey: selectedIssueKey || contextInfo?.issueKey || undefined,
        projectKey: contextInfo?.projectKey || resolvedProjectKey || undefined,
        ...(shouldConfirmOverwrite ? { confirmOverwrite: true } : {})
      })) as ProofStateResponse & { requiresOverwriteConfirmation?: boolean };
      if (res?.requiresOverwriteConfirmation) {
        armSeedOverwriteConfirm(
          res.error || 'Existing proof data will be overwritten. Click Seed again to confirm.'
        );
        return;
      }
      if (res?.issueKey) {
        const isSameIssue = stateRef.current?.issueKey === res.issueKey;
        const mergeSeeded = (prev: ProofStateResponse | null): ProofStateResponse => {
          const base = prev && prev.issueKey === res.issueKey ? prev : null;
          return {
            ...(base || {}),
            ...res,
            latestAttachmentId:
              res.latestAttachmentId ?? res.record?.activeAttachmentId ?? base?.latestAttachmentId ?? null,
            currentUserName: res.currentUserName ?? base?.currentUserName,
            strictSod: res.strictSod ?? base?.strictSod ?? true,
            selfApprovalWarning: res.selfApprovalWarning ?? base?.selfApprovalWarning,
            auditChain: res.auditChain ?? base?.auditChain,
            certificate: res.certificate ?? null,
            tamperFrozen: Boolean(res.tamperFrozen ?? res.record?.tamperFrozen),
            linkedIssues: res.linkedIssues ?? (isSameIssue ? base?.linkedIssues : undefined),
            campaignContext: res.campaignContext ?? base?.campaignContext ?? null,
            twgStatus: res.twgStatus ?? base?.twgStatus
          };
        };
        activeIssueKeyRef.current = res.issueKey;
        const nextState = mergeSeeded(stateRef.current);
        setSelectedIssueKey(res.issueKey);
        setViewingAttachmentId(null);
        lastEvalSig.current = '';
        stateRef.current = nextState;
        setState(mergeSeeded);
        setLoadError(null);
        setGateBlockBanner(null);
        void loadTransitions(res.issueKey);
        void loadCampaignContext(res.issueKey);
        showToast(`Seeded the golden demo on ${res.issueKey}.`, 'success');
      }
    } catch (err: unknown) {
      const msg = formatError(err);
      if (!shouldConfirmOverwrite && /overwrite|confirmOverwrite/i.test(msg)) {
        armSeedOverwriteConfirm(
          'Existing Lock Boxes or Pins will be overwritten. Click Seed again to confirm.'
        );
      } else {
        showToast(`Seed failed: ${msg}`, 'error');
      }
    } finally {
      setBusyMsg(null);
    }
  };

  const handleSeedSuite = async () => {
    const projectKey = contextInfo?.projectKey || resolvedProjectKey || undefined;
    setBusyMsg('Creating 3 multi-version campaign tickets (v1, v2, v3)…');
    try {
      const res = (await invoke('seedCampaignSuite', { projectKey })) as {
        ok?: boolean;
        createdKeys?: string[];
      };
      const keys = res?.createdKeys || [];
      const queueRes = (await invoke('listProjectProofs', { projectKey })) as {
        items?: ProjectProofItem[];
      };
      setProjectItems(queueRes?.items || []);
      showToast(
        keys.length > 0
          ? `Created ${keys.length} multi-version tickets: ${keys.join(', ')}.`
          : 'Created 3 multi-version demo tickets.',
        'success'
      );
    } catch (err: unknown) {
      showToast(`Seed suite failed: ${formatError(err)}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleUploadV3Fix = async () => {
    if (!state) return;
    const issueKey = state.issueKey;
    setBusyMsg('Uploading compliant novacard_banner_v3_fixed.png…');
    try {
      await enqueueIssueAction(issueKey, async () => {
        const res = (await invoke('uploadFixedV3', { issueKey })) as ProofStateResponse;
        setViewingAttachmentId(null);
        lastEvalSig.current = '';
        setDiffUri(null);
        const mergeV3 = (prev: ProofStateResponse): ProofStateResponse => ({
          ...prev,
          ...res,
          latestAttachmentId: res.latestAttachmentId ?? res.record?.activeAttachmentId ?? prev.latestAttachmentId,
          currentUserName: res.currentUserName ?? prev.currentUserName,
          strictSod: res.strictSod ?? prev.strictSod ?? true,
          selfApprovalWarning: res.selfApprovalWarning ?? prev.selfApprovalWarning,
          auditChain: res.auditChain ?? prev.auditChain,
          certificate: res.certificate ?? null,
          tamperFrozen: Boolean(res.tamperFrozen ?? res.record?.tamperFrozen),
          linkedIssues: res.linkedIssues ?? prev.linkedIssues,
          campaignContext: res.campaignContext ?? prev.campaignContext,
          twgStatus: res.twgStatus ?? prev.twgStatus
        });
        if (stateRef.current && stateRef.current.issueKey === issueKey) {
          stateRef.current = mergeV3(stateRef.current);
        }
        setState((prev) => (prev && prev.issueKey === issueKey ? mergeV3(prev) : prev));
        showToast('Uploaded v3 fix. Verifying Lock Boxes…', 'success');
      });
    } catch (err: unknown) {
      showToast(`Upload v3 failed: ${formatError(err)}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleRunBrandAudit = async () => {
    if (!state) return;
    const issueKey = state.issueKey;

    // A flat raster image (no Figma, Photoshop, or PDF text layer) has no copy to audit.
    // Read its text in the browser first, so the backend audit and Rovo/MCP tools can inspect it.
    const ocrAttachment = state.attachments.find((a) => a.id === activeId);
    const ocrImageUri = ocrAttachment ? imgCacheRef.current[ocrAttachment.id] : undefined;
    const needsOcr = Boolean(
      ocrAttachment &&
        ocrImageUri &&
        isRasterAttachment(ocrAttachment) &&
        !state.record?.copyLayers?.[ocrAttachment.id]?.blocks?.length
    );

    try {
      let ocrBlocks: CopyBlock[] = [];
      if (needsOcr && ocrAttachment && ocrImageUri) {
        setBusyMsg('Running zero-egress WASM OCR... 0%');
        let lastPct = 0;
        const ocr = await runLocalRasterOcr(ocrImageUri, {
          onProgress: (pct) => {
            if (pct === lastPct) return;
            lastPct = pct;
            setBusyMsg(`Running zero-egress WASM OCR... ${pct}%`);
          }
        });
        if (activeIssueKeyRef.current !== issueKey) return;
        if (ocr.blocks.length === 0) {
          showToast('Zero-egress OCR found no readable text on this image.', 'info');
          return;
        }
        ocrBlocks = ocr.blocks;
      }

      setBusyMsg('Checking brand rules...');
      await enqueueIssueAction(issueKey, async () => {
        if (ocrAttachment && ocrBlocks.length > 0) {
          const saved = (await invoke('saveCopyLayers', {
            issueKey,
            attachmentId: ocrAttachment.id,
            blocks: ocrBlocks,
            force: true
          })) as { ok?: boolean; error?: string; record?: ProofRecord };
          if (saved?.ok === false) {
            throw new Error(saved.error || 'Could not save the OCR copy layer.');
          }
          if (saved?.record) {
            if (stateRef.current && stateRef.current.issueKey === issueKey) {
              stateRef.current = { ...stateRef.current, record: saved.record };
            }
            setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, record: saved.record! } : prev));
          }
        }

        const res = (await invoke('runBrandAudit', { issueKey })) as {
          record?: ProofRecord;
          result?: {
            findingCount?: number;
            findings?: AuditFindingLike[];
            audited?: boolean;
            message?: string;
            guidelineSource?: string;
          };
        };
        if (res?.record) {
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = { ...stateRef.current, record: res.record };
          }
          setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, record: res.record! } : prev));
        }
        const count = res?.result?.findingCount ?? 0;
        if (res?.result?.audited === false) {
          showToast(res.result.message || 'No copy layers available to audit yet.', 'info');
          return;
        }
        const sourceSummary = summarizeAuditSources(res?.result?.findings || []);
        showToast(
          count > 0
            ? `Brand audit pinned ${count} finding(s)${sourceSummary ? `: ${sourceSummary}` : ''}.`
            : `Brand audit passed with 0 findings (${res?.result?.guidelineSource}).`,
          count > 0 ? 'error' : 'success'
        );
      });
    } catch (err: unknown) {
      showToast(`Audit failed: ${formatError(err)}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleAuditPastedCopy = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || !state || !activeId || auditingPastedCopy) return;
    const issueKey = state.issueKey;
    const targetAttachmentId = activeId;
    setAuditingPastedCopy(true);
    setBusyMsg('Checking brand rules...');
    try {
      await enqueueIssueAction(issueKey, async () => {
        const saved = (await invoke('saveCopyLayers', {
          issueKey,
          attachmentId: targetAttachmentId,
          blocks: [{ text: trimmed, xPct: 50, yPct: 50 }],
          force: true
        })) as { ok?: boolean; error?: string; record?: ProofRecord };
        if (saved?.ok === false) {
          throw new Error(saved.error || 'Could not save pasted copy.');
        }
        if (saved?.record) {
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = { ...stateRef.current, record: saved.record };
          }
          setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, record: saved.record! } : prev));
        }

        const res = (await invoke('runBrandAudit', { issueKey })) as {
          record?: ProofRecord;
          result?: {
            findingCount?: number;
            findings?: AuditFindingLike[];
            audited?: boolean;
            message?: string;
            guidelineSource?: string;
          };
        };
        if (res?.record) {
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = { ...stateRef.current, record: res.record };
          }
          setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, record: res.record! } : prev));
        }
        const count = res?.result?.findingCount ?? 0;
        if (res?.result?.audited === false) {
          showToast(res.result.message || 'No copy layers available to audit yet.', 'info');
          return;
        }
        const sourceSummary = summarizeAuditSources(res?.result?.findings || []);
        showToast(
          count > 0
            ? `Brand audit pinned ${count} finding(s)${sourceSummary ? `: ${sourceSummary}` : ''}.`
            : `Brand audit passed with 0 findings (${res?.result?.guidelineSource || 'built-in'}).`,
          count > 0 ? 'error' : 'success'
        );
      });
    } catch (err: unknown) {
      showToast(`Pasted copy audit failed: ${formatError(err)}`, 'error');
    } finally {
      setAuditingPastedCopy(false);
      setBusyMsg(null);
    }
  };

  const handleVerifyAuditChain = async () => {
    if (!state || verifyingChain) return;
    const issueKey = state.issueKey;
    setVerifyingChain(true);
    try {
      const res = (await invoke('verifyAuditLedger', { issueKey })) as {
        ok?: boolean;
        valid?: boolean;
        count?: number;
        brokenIndex?: number | null;
        auditChain?: AuditChainStatus;
        error?: string;
      };
      if (res?.ok === false && !res.auditChain && typeof res.valid !== 'boolean') {
        throw new Error(res.error || 'Could not verify audit ledger.');
      }
      const chain: AuditChainStatus = res?.auditChain || {
        valid: Boolean(res?.valid),
        count: typeof res?.count === 'number' ? res.count : state.record?.auditLog?.length || 0,
        brokenIndex: typeof res?.brokenIndex === 'number' ? res.brokenIndex : null
      };
      if (stateRef.current && stateRef.current.issueKey === issueKey) {
        stateRef.current = { ...stateRef.current, auditChain: chain };
      }
      setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, auditChain: chain } : prev));
      if (chain.valid) {
        showToast(`Audit chain verified (${chain.count} entries).`, 'success');
      } else {
        showToast(`Audit chain tampered at entry #${(chain.brokenIndex ?? 0) + 1}.`, 'error');
      }
    } catch (err: unknown) {
      showToast(`Verify chain failed: ${formatError(err)}`, 'error');
    } finally {
      setVerifyingChain(false);
    }
  };

  /**
   * Runs or clears the live tamper drill. The backend corrupts (or restores) one audit entry,
   * re-verifies the SHA-256 chain, and freezes (or unfreezes) the Publish Gate.
   * The response carries the new chain status, the frozen flag, and optionally the new record.
   */
  const handleTamperDrill = async (action: 'runTamperDrill' | 'clearTamperDrill') => {
    if (!state || runningTamperDrill) return;
    const issueKey = state.issueKey;
    setRunningTamperDrill(true);
    try {
      // Serialize with every other record mutation on this issue so the drill never races a save.
      await enqueueIssueAction(issueKey, async () => {
        const res = (await invoke(action, { issueKey })) as {
          ok?: boolean;
          tamperFrozen?: boolean;
          valid?: boolean;
          count?: number;
          brokenIndex?: number | null;
          auditChain?: AuditChainStatus;
          record?: ProofRecord;
          error?: string;
        };
        if (res?.ok === false) {
          throw new Error(res.error || 'The tamper drill did not run.');
        }
        const chain: AuditChainStatus = res?.auditChain || {
          valid: typeof res?.valid === 'boolean' ? res.valid : action === 'clearTamperDrill',
          count: typeof res?.count === 'number' ? res.count : stateRef.current?.record?.auditLog?.length || 0,
          brokenIndex: typeof res?.brokenIndex === 'number' ? res.brokenIndex : null
        };
        const tamperFrozen =
          typeof res?.tamperFrozen === 'boolean' ? res.tamperFrozen : action === 'runTamperDrill';
        const applyDrill = (prev: ProofStateResponse): ProofStateResponse => ({
          ...prev,
          record: res?.record || prev.record,
          auditChain: chain,
          tamperFrozen
        });
        if (stateRef.current && stateRef.current.issueKey === issueKey) {
          stateRef.current = applyDrill(stateRef.current);
        }
        setState((prev) => (prev && prev.issueKey === issueKey ? applyDrill(prev) : prev));
        if (tamperFrozen) {
          showToast(`Tamper detected at chain index ${chain.brokenIndex ?? 0}. Publish Gate frozen.`, 'error');
        } else {
          showToast(`Verified chain restored (${chain.count} entries). Publish Gate unfrozen.`, 'success');
        }
      });
    } catch (err: unknown) {
      showToast(`Tamper drill failed: ${formatError(err)}`, 'error');
    } finally {
      setRunningTamperDrill(false);
    }
  };

  const handleToggleStrictSod = async (strict: boolean) => {
    if (!state || savingSod) return;
    const issueKey = state.issueKey;
    setSavingSod(true);
    try {
      const res = (await invoke('saveSodPolicy', { issueKey, strict })) as {
        ok?: boolean;
        strict?: boolean;
        strictSod?: boolean;
        record?: ProofRecord;
        error?: string;
      };
      if (res?.ok === false) {
        throw new Error(res.error || 'Could not update separation of duties policy.');
      }
      // The backend returns `strict`; older builds and the playground also send `strictSod`.
      const savedStrict = res?.strict ?? res?.strictSod;
      const nextStrict = typeof savedStrict === 'boolean' ? savedStrict : strict;
      if (stateRef.current && stateRef.current.issueKey === issueKey) {
        stateRef.current = {
          ...stateRef.current,
          strictSod: nextStrict,
          record: res?.record || stateRef.current.record
        };
      }
      setState((prev) =>
        prev && prev.issueKey === issueKey
          ? {
              ...prev,
              strictSod: nextStrict,
              record: res?.record || prev.record
            }
          : prev
      );
      showToast(
        nextStrict
          ? 'Strict separation of duties enabled. Uploader self-approval is now blocked.'
          : 'Strict separation of duties disabled.',
        'info'
      );
    } catch (err: unknown) {
      showToast(`Policy update failed: ${formatError(err)}`, 'error');
    } finally {
      setSavingSod(false);
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !state?.issueKey) return;

    if (file.size > MAX_UPLOAD_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
      showToast(`File is too large (${sizeMb} MB). Maximum upload size is 3 MB.`, 'error');
      return;
    }

    const issueKey = state.issueKey;
    setBusyMsg(`Uploading ${file.name}…`);
    try {
      const base64Data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            resolve(reader.result);
          } else {
            reject(new Error('Could not read file as base64 data URI.'));
          }
        };
        reader.onerror = () => reject(reader.error || new Error('File read failed.'));
        reader.readAsDataURL(file);
      });

      const staged = await stagePayloadIfLarge(issueKey, base64Data);
      const res = (await invoke(
        'uploadProofFile',
        'direct' in staged
          ? {
              issueKey,
              filename: file.name,
              mimeType: file.type || 'application/octet-stream',
              base64Data: staged.direct
            }
          : {
              issueKey,
              filename: file.name,
              mimeType: file.type || 'application/octet-stream',
              uploadId: staged.uploadId,
              totalChunks: staged.totalChunks
            }
      )) as { ok?: boolean; error?: string };

      if (res?.ok === false) {
        throw new Error(res.error || 'Upload failed.');
      }

      setViewingAttachmentId(null);
      lastEvalSig.current = '';
      setDiffUri(null);
      await loadIssueState(issueKey);
      showToast(`Uploaded ${file.name}. Verifying Lock Boxes…`, 'success');
    } catch (err: unknown) {
      showToast(`Upload failed: ${formatError(err)}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleExportCertificate = async () => {
    if (!state || !gatedActiveId) return;
    if (isSelfApprovalBlocked(state)) {
      showToast(SELF_APPROVAL_BLOCKED_MSG, 'error');
      return;
    }
    // Always stamp the gated latest version. The Publish Gate verified that one, not an older version on screen.
    const activeAtt = state.attachments.find((a) => a.id === gatedActiveId);
    const activeKey = imageCacheKey(activeAtt, pdfPage);
    const uri = activeKey ? imgCache[activeKey] : undefined;
    if (!uri) {
      showToast('The gated proof image is still loading. Try again in a moment.', 'info');
      return;
    }

    setBusyMsg('Rendering the proof certificate…');
    try {
      const [activeImg, sha256] = await Promise.all([loadImage(uri), computeDataUriSha256(uri)]);
      const allZones = state.record.freezeZones || [];
      const currentPage = isPdfAttachment(activeAtt) ? pdfPage : 1;
      const pageZones = allZones.filter((z) => (z.page || 1) === currentPage);
      const approverName = state.currentUserName || 'Jira User';
      const timestamp = new Date().toISOString();
      const dataUri = renderCertificatePng(
        activeImg,
        state.issueKey,
        activeAtt?.filename || 'proof.png',
        pageZones,
        timestamp,
        { approverName, sha256 }
      );
      setCertPreview({
        dataUri,
        issueKey: state.issueKey,
        timestamp,
        verifiedCount: allZones.filter((z) => !z.violated).length,
        approverName,
        sha256
      });
    } catch (err: unknown) {
      showToast(`Certificate render failed: ${formatError(err)}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleAttachCertificate = async () => {
    if (!certPreview) return;
    const targetIssueKey = certPreview.issueKey;
    setAttachingCert(true);
    try {
      const staged = await stagePayloadIfLarge(targetIssueKey, certPreview.dataUri);
      const res = (await invoke(
        'attachCertificate',
        'direct' in staged
          ? {
              issueKey: targetIssueKey,
              dataUri: staged.direct,
              sha256: certPreview.sha256
            }
          : {
              issueKey: targetIssueKey,
              uploadId: staged.uploadId,
              totalChunks: staged.totalChunks,
              sha256: certPreview.sha256
            }
      )) as { ok?: boolean; error?: string; record?: ProofRecord; certificate?: any };
      if (res?.ok === false) {
        throw new Error(res.error || 'Could not attach certificate.');
      }
      if (res?.record || res?.certificate !== undefined) {
        if (stateRef.current && stateRef.current.issueKey === targetIssueKey) {
          stateRef.current = {
            ...stateRef.current,
            record: res.record || stateRef.current.record,
            certificate: res.certificate ?? stateRef.current.certificate
          };
        }
        setState((prev) =>
          prev && prev.issueKey === targetIssueKey
            ? {
                ...prev,
                record: res.record || prev.record,
                certificate: res.certificate ?? prev.certificate
              }
            : prev
        );
      }
      showToast(`Attached the Loupe certificate to ${targetIssueKey}.`, 'success');
      setCertPreview(null);
    } catch (err: unknown) {
      showToast(`Attach failed: ${formatError(err)}`, 'error');
    } finally {
      setAttachingCert(false);
    }
  };

  const handleDownloadCertificate = () => {
    if (!certPreview) return;
    downloadDataUri(`PROOFLOCK_CERTIFICATE_${certPreview.issueKey}.png`, certPreview.dataUri);
  };

  /**
   * Saves the gated proof exactly as it was hashed for the certificate (the rendered page for a PDF),
   * so `node scripts/verify-certificate.mjs` recomputes the same SHA-256 outside Jira.
   */
  const handleDownloadProofImage = () => {
    if (!state) return;
    const gatedAtt = state.attachments.find((a) => a.id === gatedActiveId);
    const gatedKey = imageCacheKey(gatedAtt, pdfPage);
    const uri = gatedKey ? imgCache[gatedKey] : undefined;
    if (!uri) {
      showToast('The gated proof image is still loading. Try again in a moment.', 'info');
      return;
    }
    downloadDataUri('proof.png', uri);
  };

  /** Saves proof-cert.json: the exact Ed25519-signed { payload, signature, auditTrail } bundle from the backend. */
  const handleDownloadVerificationBundle = () => {
    if (!state) return;
    if (!state.certificate || !state.certificate.payload || !state.certificate.signature) {
      showToast(
        'No signed verification certificate is available yet. Attach the certificate to Jira first to generate the Ed25519-signed bundle.',
        'error'
      );
      return;
    }
    downloadJsonFile('proof-cert.json', state.certificate);
  };

  const handleLoadLockBoxTemplates = async () => {
    if (!state) return;
    const issueKey = state.issueKey;
    try {
      const res = (await invoke('listLockBoxTemplates', { issueKey })) as {
        ok?: boolean;
        error?: string;
        templates?: LockBoxTemplate[];
      };
      if (res?.ok === false) {
        throw new Error(res.error || 'Could not load Lock Box templates.');
      }
      if (activeIssueKeyRef.current !== issueKey) return;
      setLockBoxTemplates(Array.isArray(res?.templates) ? res.templates : []);
      setLockBoxTemplatesError(null);
    } catch (err: unknown) {
      // An older backend has no template resolvers. Show that honestly instead of an empty list.
      if (activeIssueKeyRef.current !== issueKey) return;
      setLockBoxTemplates([]);
      setLockBoxTemplatesError(formatError(err));
    }
  };

  const handleSaveLockBoxTemplate = async (name: string): Promise<boolean> => {
    const trimmed = name.trim();
    if (!state || !trimmed || templateBusy) return false;
    setTemplateBusy(true);
    try {
      // The backend reads the Lock Boxes from the stored record, not from this payload.
      const res = (await invoke('saveLockBoxTemplate', { issueKey: state.issueKey, name: trimmed })) as {
        ok?: boolean;
        error?: string;
        template?: LockBoxTemplate;
      };
      if (res?.ok === false) {
        throw new Error(res.error || 'Could not save the Lock Box template.');
      }
      // Force a fresh list the next time the Templates menu opens.
      setLockBoxTemplates(null);
      showToast(`Saved "${trimmed}" as a Lock Box template.`, 'success');
      return true;
    } catch (err: unknown) {
      showToast(`Template save failed: ${formatError(err)}`, 'error');
      return false;
    } finally {
      setTemplateBusy(false);
    }
  };

  const handleApplyLockBoxTemplate = async (template: LockBoxTemplate) => {
    if (!state || templateBusy) return;
    const issueKey = state.issueKey;
    setTemplateBusy(true);
    try {
      await enqueueIssueAction(issueKey, async () => {
        const res = (await invoke('applyLockBoxTemplate', { issueKey, templateId: template.id })) as {
          ok?: boolean;
          error?: string;
          record?: ProofRecord;
        };
        if (res?.ok === false) {
          throw new Error(res.error || 'Could not apply the Lock Box template.');
        }
        if (res?.record) {
          // New Lock Boxes must be diffed against the latest version before the gate can clear.
          lastEvalSig.current = '';
          const nextCert = res.record.approvedAt ? stateRef.current?.certificate : null;
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = { ...stateRef.current, record: res.record, certificate: nextCert };
          }
          setState((prev) =>
            prev && prev.issueKey === issueKey
              ? { ...prev, record: res.record!, certificate: res.record!.approvedAt ? prev.certificate : null }
              : prev
          );
        }
        showToast(`Applied the "${template.name}" Lock Box template.`, 'success');
      });
    } catch (err: unknown) {
      showToast(`Template apply failed: ${formatError(err)}`, 'error');
    } finally {
      setTemplateBusy(false);
    }
  };

  const handleRunTransition = async (tr: JiraTransition) => {
    if (!state) return;
    const issueKey = state.issueKey;
    setTransitioning(true);
    setGateBlockBanner(null);
    try {
      const res = (await invoke('runIssueTransition', {
        issueKey,
        transitionId: tr.id,
        transitionName: tr.name
      })) as { ok: boolean; blocked?: boolean; error?: string; newStatus?: string };

      if (res?.ok) {
        const nextStatus = res.newStatus || tr.toName || tr.name;
        setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, status: nextStatus } : prev));
        setGateBlockBanner(null);
        showToast(`Moved ${issueKey} to ${nextStatus}.`, 'success');
        await loadTransitions(issueKey);
      } else {
        const errMsg =
          res?.error ||
          state.record?.gate?.summary ||
          `Transition to "${tr.toName || tr.name}" blocked by the Loupe Publish Gate.`;
        setGateBlockBanner(errMsg);
        showToast(errMsg, 'error');
      }
    } catch (err: unknown) {
      const errMsg = formatError(err);
      setGateBlockBanner(errMsg);
      showToast(`Transition failed: ${errMsg}`, 'error');
    } finally {
      setTransitioning(false);
    }
  };

  const selectVersion = (attId: string) => {
    if (!state) return;
    setDiffUri(null);
    setViewingAttachmentId(attId === gatedActiveId ? null : attId);
  };

  const setAsBaseline = async (attId: string) => {
    if (!state) return;
    const hasViolated = (state.record.freezeZones || []).some((z) => z.violated);
    if (attId === gatedActiveId && hasViolated) {
      showToast('Cannot reset baseline to a violated version.', 'error');
      return;
    }
    lastEvalSig.current = '';
    setDiffUri(null);
    const saved = await enqueueProofMutation(
      state.issueKey,
      () => ({ baselineAttachmentId: attId }),
      { errorPrefix: 'Could not update baseline' }
    );
    if (saved) showToast('Updated the baseline version.');
  };

  const getRelativePct = (e: React.MouseEvent) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const xPct = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
    const yPct = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);
    return { xPct, yPct };
  };

  const onCanvasMouseDown = (e: React.MouseEvent) => {
    if (!state || !activeId) return;
    const pt = getRelativePct(e);
    if (!pt) return;
    if (tool === 'pin') {
      setPendingPin(pt);
      setPinTitle('');
      setPinText('');
      setPinSeverity('change');
    } else if (tool === 'lockbox') {
      const startPt = { x: pt.xPct, y: pt.yPct };
      dragCurrRef.current = startPt;
      setDragStart(startPt);
      setDragCurr(startPt);
    }
  };

  const onCanvasDoubleClick = (e: React.MouseEvent) => {
    if (!state || !activeId || tool !== 'pan') return;
    const pt = getRelativePct(e);
    if (!pt) return;
    setPendingPin(pt);
    setPinTitle('');
    setPinText('');
    setPinSeverity('change');
  };

  const onViewportMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || tool !== 'pan' || zoom <= 1) return;
    e.preventDefault();
    panDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
      moved: false
    };
  };

  const focusPin = (pinId: string) => {
    setSelectedZoneId(null);
    setSelectedPinId(pinId);
    if (focusPinTimerRef.current) clearTimeout(focusPinTimerRef.current);
    focusPinTimerRef.current = setTimeout(() => {
      focusPinTimerRef.current = null;
      pinCardRefs.current[pinId]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
  };

  const focusZone = (zoneId: string) => {
    setSelectedPinId(null);
    setSelectedZoneId(zoneId);
    const zone = stateRef.current?.record?.freezeZones?.find((z) => z.id === zoneId);
    const targetPage = zone?.page || 1;
    if (zone && targetPage !== activePdfPageRef.current) {
      handlePdfPageChange(targetPage);
    }
    if (focusZoneTimerRef.current) clearTimeout(focusZoneTimerRef.current);
    focusZoneTimerRef.current = setTimeout(() => {
      focusZoneTimerRef.current = null;
      zoneCardRefs.current[zoneId]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
  };

  const confirmNewLockBox = async () => {
    if (!state || !pendingBox || !baselineId || savingBox) return;
    const issueKey = state.issueKey;
    const currentUser = state.currentUserName || 'Jira User';
    const activeAtt = state.attachments.find((a) => a.id === activeId);
    const activeIsPdf = isPdfAttachment(activeAtt);
    const newZone: FreezeZone = {
      id: `fz-${Date.now()}`,
      label: boxLabel.trim() || 'Locked Legal Element',
      owner: currentUser,
      ...pendingBox,
      tolerancePct: 1.5,
      driftPct: 0,
      violated: false,
      baselineAttachmentId: baselineId,
      page: activeIsPdf ? pdfPage : 1
    };
    setSavingBox(true);
    try {
      lastEvalSig.current = '';
      const saved = await enqueueProofMutation(
        issueKey,
        (current) => ({
          freezeZones: [...(current?.record.freezeZones || []), newZone],
          auditEntry: {
            actor: current?.currentUserName || 'Jira User',
            action: 'LOCK_BOX_CREATED',
            detail: `Locked "${newZone.label}".`
          }
        }),
        { errorPrefix: 'Could not create Lock Box' }
      );
      if (saved) {
        setPendingBox(null);
        setTool('pan');
        focusZone(newZone.id);
        showToast(`Locked "${newZone.label}" as a Lock Box.`, 'success');
      }
    } finally {
      setSavingBox(false);
    }
  };

  const deleteLockBox = async (zoneId: string) => {
    if (!state) return;
    if (selectedZoneId === zoneId) setSelectedZoneId(null);
    lastEvalSig.current = '';
    await enqueueProofMutation(
      state.issueKey,
      (current) => ({
        freezeZones: (current?.record.freezeZones || []).filter((z) => z.id !== zoneId)
      }),
      { errorPrefix: 'Could not remove Lock Box' }
    );
  };

  /**
   * Persist a moved or resized Lock Box via the sequential per-issue queue.
   * On failure, reverts ONLY the edited `zoneId` geometry without clobbering concurrent edits.
   */
  const commitZoneGeometry = async (
    zoneId: string,
    geom: BoxGeometry,
    prevGeom: BoxGeometry,
    mode: 'move' | 'resize'
  ) => {
    const currentState = stateRef.current;
    if (!currentState) return;
    const issueKey = currentState.issueKey;
    const currentGatedId = getGatedActiveId(currentState);
    const baseAtt = currentState.attachments.find((a) => a.id === currentState.record.baselineAttachmentId);
    const gatedAtt = currentState.attachments.find((a) => a.id === currentGatedId);
    const currentPage = isPdfAttachment(gatedAtt) ? activePdfPageRef.current : 1;
    const baseKey = imageCacheKey(baseAtt, activePdfPageRef.current);
    const gatedKey = imageCacheKey(gatedAtt, activePdfPageRef.current);
    const baseUri = baseKey ? imgCacheRef.current[baseKey] : undefined;
    const gatedUri = gatedKey ? imgCacheRef.current[gatedKey] : undefined;

    const optimisticZones = (currentState.record.freezeZones || []).map((z) =>
      z.id === zoneId ? { ...z, ...geom } : z
    );
    const optimisticPageZones = optimisticZones.filter((z) => (z.page || 1) === currentPage);
    if (
      currentState.record.baselineAttachmentId &&
      currentGatedId &&
      baseKey &&
      gatedKey &&
      baseUri &&
      gatedUri
    ) {
      lastEvalSig.current = freezeEvalSig(
        issueKey,
        currentState.record.baselineAttachmentId,
        currentGatedId,
        currentPage,
        baseKey,
        gatedKey,
        baseUri,
        gatedUri,
        optimisticPageZones
      );
    }

    setState((prev) =>
      prev && prev.issueKey === issueKey
        ? {
            ...prev,
            record: {
              ...prev.record,
              freezeZones: (prev.record.freezeZones || []).map((z) =>
                z.id === zoneId ? { ...z, ...geom } : z
              )
            }
          }
        : prev
    );
    setLiveBox(null);

    await enqueueProofMutation(
      issueKey,
      async (latest) => {
        const latestGatedId = getGatedActiveId(latest);
        const latestBaseAtt = latest.attachments.find(
          (a) => a.id === latest.record.baselineAttachmentId
        );
        const latestGatedAtt = latest.attachments.find((a) => a.id === latestGatedId);
        const latestPage = isPdfAttachment(latestGatedAtt) ? activePdfPageRef.current : 1;
        const latestBaseKey = imageCacheKey(latestBaseAtt, activePdfPageRef.current);
        const latestGatedKey = imageCacheKey(latestGatedAtt, activePdfPageRef.current);
        const latestBaseUri = latestBaseKey ? imgCacheRef.current[latestBaseKey] : undefined;
        const latestGatedUri = latestGatedKey ? imgCacheRef.current[latestGatedKey] : undefined;

        let nextZones = (latest.record.freezeZones || []).map((z) =>
          z.id === zoneId ? { ...z, ...geom } : z
        );
        const label = nextZones.find((z) => z.id === zoneId)?.label || 'Lock box';
        let evaluatedActiveId: string | undefined;
        if (latestBaseUri && latestGatedUri && latestGatedId) {
          const [baseImg, gatedImg] = await Promise.all([
            loadImage(latestBaseUri),
            loadImage(latestGatedUri)
          ]);
          const pageZones = nextZones.filter((z) => (z.page || 1) === latestPage);
          const evaluatedPageZones = evaluateFreezeZones(
            baseImg,
            gatedImg,
            pageZones,
            latest.record.baselineAttachmentId === latestGatedId
          );
          const evaluatedById = new Map(evaluatedPageZones.map((z) => [z.id, z]));
          // Preserve other pages' driftPct, violated, and evaluatedAttachmentId untouched.
          nextZones = nextZones.map((z) => {
            if ((z.page || 1) !== latestPage) return z;
            const ez = evaluatedById.get(z.id);
            return ez
              ? {
                  ...z,
                  driftPct: ez.driftPct,
                  violated: ez.violated,
                  evaluatedAttachmentId: latestGatedId
                }
              : z;
          });
          evaluatedActiveId = latestGatedId;
        }
        return {
          freezeZones: nextZones,
          ...(evaluatedActiveId ? { evaluatedAttachmentId: evaluatedActiveId } : {}),
          auditEntry: {
            actor: latest.currentUserName || 'Jira User',
            action: mode === 'move' ? 'LOCK_BOX_MOVED' : 'LOCK_BOX_RESIZED',
            detail: `${mode === 'move' ? 'Moved' : 'Resized'} "${label}".`
          }
        };
      },
      {
        errorPrefix: 'Could not save the Lock Box',
        onError: () => {
          lastEvalSig.current = '';
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = {
              ...stateRef.current,
              record: {
                ...stateRef.current.record,
                freezeZones: (stateRef.current.record.freezeZones || []).map((z) =>
                  z.id === zoneId ? { ...z, ...prevGeom } : z
                )
              }
            };
          }
          setState((prev) =>
            prev && prev.issueKey === issueKey
              ? {
                  ...prev,
                  record: {
                    ...prev.record,
                    freezeZones: (prev.record.freezeZones || []).map((z) =>
                      z.id === zoneId ? { ...z, ...prevGeom } : z
                    )
                  }
                }
              : prev
          );
        }
      }
    );
  };

  /**
   * Starts a move (drag the box body) or a resize (drag the bottom-right handle) in Inspect mode.
   * Tracks active listeners in `boxEditCleanupRef` so they are cleaned up on re-trigger,
   * issue switch, or unmount.
   */
  const startBoxEdit = (e: React.MouseEvent, zone: FreezeZone, mode: 'move' | 'resize') => {
    if (e.button !== 0 || tool !== 'pan') return;
    e.preventDefault();
    e.stopPropagation();
    if (selectedZoneId !== zone.id) focusZone(zone.id);

    boxEditCleanupRef.current?.();
    boxEditCleanupRef.current = null;

    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const orig: BoxGeometry = { xPct: zone.xPct, yPct: zone.yPct, wPct: zone.wPct, hPct: zone.hPct };
    let next = orig;
    let moved = false;

    const onMove = (ev: MouseEvent) => {
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) <= 3) return;
      moved = true;
      const dx = ((ev.clientX - startX) / rect.width) * 100;
      const dy = ((ev.clientY - startY) / rect.height) * 100;
      next =
        mode === 'move'
          ? {
              ...orig,
              xPct: round2(clamp(orig.xPct + dx, 0, 100 - orig.wPct)),
              yPct: round2(clamp(orig.yPct + dy, 0, 100 - orig.hPct))
            }
          : {
              ...orig,
              wPct: round2(clamp(orig.wPct + dx, MIN_BOX_PCT, 100 - orig.xPct)),
              hPct: round2(clamp(orig.hPct + dy, MIN_BOX_PCT, 100 - orig.yPct))
            };
      setLiveBox({ id: zone.id, ...next });
    };

    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (boxEditCleanupRef.current === cleanup) {
        boxEditCleanupRef.current = null;
      }
    };

    const onUp = () => {
      cleanup();
      const changed =
        next.xPct !== orig.xPct || next.yPct !== orig.yPct || next.wPct !== orig.wPct || next.hPct !== orig.hPct;
      if (!moved || !changed) {
        setLiveBox(null);
        return;
      }
      void commitZoneGeometry(zone.id, next, orig, mode);
    };

    boxEditCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const confirmNewPin = async () => {
    if (!state || !pendingPin || savingPin) return;
    const issueKey = state.issueKey;
    const newPin: ProofPin = {
      id: `pin-${Date.now()}`,
      attachmentId: activeId,
      xPct: pendingPin.xPct,
      yPct: pendingPin.yPct,
      severity: pinSeverity,
      author: state.currentUserName || 'Jira User',
      authorType: 'human',
      title: pinTitle.trim() || 'Review Note',
      text: pinText.trim() || 'Please check this region.',
      resolved: false,
      createdAt: new Date().toISOString(),
      replies: []
    };
    setSavingPin(true);
    try {
      const saved = await enqueueProofMutation(
        issueKey,
        (current) => ({
          pins: [...(current?.record.pins || []), newPin]
        }),
        { errorPrefix: 'Could not save pin' }
      );
      if (saved) {
        setPendingPin(null);
        setTool('pan');
        focusPin(newPin.id);
        showToast('Pin added to the proof.', 'success');
      }
    } finally {
      setSavingPin(false);
    }
  };

  const togglePinResolved = async (pinId: string) => {
    if (!state) return;
    await enqueueProofMutation(
      state.issueKey,
      (current) => ({
        pins: (current?.record.pins || []).map((p) =>
          p.id === pinId ? { ...p, resolved: !p.resolved } : p
        )
      }),
      { errorPrefix: 'Could not update pin' }
    );
  };

  const deletePin = async (pinId: string) => {
    if (!state) return;
    if (selectedPinId === pinId) setSelectedPinId(null);
    await enqueueProofMutation(
      state.issueKey,
      (current) => ({
        pins: (current?.record.pins || []).filter((p) => p.id !== pinId)
      }),
      { errorPrefix: 'Could not delete pin' }
    );
  };

  const handleAddPinReply = async (pinId: string) => {
    if (!state) return;
    const issueKey = state.issueKey;
    const text = (replyDrafts[pinId] || '').trim();
    if (!text) return;
    setSubmittingReplyFor(pinId);
    try {
      await enqueueIssueAction(issueKey, async () => {
        const res = (await invoke('addPinReply', {
          issueKey,
          pinId,
          text
        })) as { ok: boolean; record?: ProofRecord };
        if (res?.record) {
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = { ...stateRef.current, record: res.record };
          }
          setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, record: res.record! } : prev));
          setReplyDrafts((prev) => ({ ...prev, [pinId]: '' }));
          showToast('Reply added.', 'success');
        }
      });
    } catch (err: unknown) {
      showToast(`Reply failed: ${formatError(err)}`, 'error');
    } finally {
      setSubmittingReplyFor(null);
    }
  };

  const createLinkedTask = async (params: {
    keyTag: string;
    payload: { pinId?: string; freezeZoneId?: string };
    summary: string;
    description: string;
    successNoun: string;
    errorPrefix: string;
  }) => {
    if (!state || creatingTaskFor !== null) return;
    const issueKey = state.issueKey;
    setCreatingTaskFor(params.keyTag);
    try {
      await enqueueIssueAction(issueKey, async () => {
        const res = (await invoke('createLinkedJiraTask', {
          issueKey,
          ...params.payload,
          summary: params.summary,
          description: params.description
        })) as {
          ok: boolean;
          linkedIssueKey: string;
          linkedIssueStatus?: string;
          record?: ProofRecord;
        };
        if (res?.ok && res.linkedIssueKey) {
          const linkedInfo: LinkedIssueInfo = {
            key: res.linkedIssueKey,
            summary: params.summary,
            status: res.linkedIssueStatus || 'To Do'
          };
          if (stateRef.current && stateRef.current.issueKey === issueKey) {
            stateRef.current = {
              ...stateRef.current,
              record: res.record || stateRef.current.record,
              linkedIssues: {
                ...(stateRef.current.linkedIssues || {}),
                [res.linkedIssueKey]: linkedInfo
              }
            };
          }
          setState((prev) =>
            prev && prev.issueKey === issueKey
              ? {
                  ...prev,
                  record: res.record || prev.record,
                  linkedIssues: {
                    ...(prev.linkedIssues || {}),
                    [res.linkedIssueKey]: linkedInfo
                  }
                }
              : prev
          );
          showToast(`Created ${params.successNoun} ${res.linkedIssueKey}.`, 'success');
        }
      });
    } catch (err: unknown) {
      showToast(`${params.errorPrefix}: ${formatError(err)}`, 'error');
    } finally {
      setCreatingTaskFor(null);
    }
  };

  const handleCreateLinkedTaskForPin = (pin: ProofPin) => {
    if (!state) return;
    void createLinkedTask({
      keyTag: `pin:${pin.id}`,
      payload: { pinId: pin.id },
      summary: `Fix proof feedback: ${pin.title}`,
      description: `Created from a Loupe review pin on ${state.issueKey}.\n\nSeverity: ${pin.severity.toUpperCase()}\nAuthor: ${pin.author}\nNotes: ${pin.text}`,
      successNoun: 'linked task',
      errorPrefix: 'Create task failed'
    });
  };

  const handleCreateLinkedTaskForZone = (zone: FreezeZone) => {
    if (!state) return;
    void createLinkedTask({
      keyTag: `zone:${zone.id}`,
      payload: { freezeZoneId: zone.id },
      summary: `Fix Lock Box violation: ${zone.label}`,
      description: `Loupe detected ${Number(zone.driftPct ?? 0).toFixed(2)}% pixel drift (max tolerance ${zone.tolerancePct}%) inside Lock Box "${zone.label}" (Owner: ${zone.owner}) on ${state.issueKey}.\n\nRestore approved baseline pixels and upload a compliant version to clear the Publish Gate.`,
      successNoun: 'linked fix ticket',
      errorPrefix: 'Create fix ticket failed'
    });
  };

  const isFullPage =
    contextInfo?.moduleType === 'jira:globalPage' ||
    contextInfo?.moduleType === 'jira:projectPage';
  const shellClass = isFullPage ? 'studio-shell full-page' : 'studio-shell';
  const toastNode = toast && <Toast msg={toast.msg} tone={toast.tone} />;

  // View 0a: executive Compliance Radar (jira:dashboardGadget)
  if (isComplianceRadarContext(contextInfo)) {
    return <ComplianceRadarGadget />;
  }

  // View 0b: Confluence macro proof card
  if (isConfluenceMacroContext(contextInfo)) {
    return <ConfluenceProofCard initialIssueKey={contextInfo?.issueKey || null} />;
  }

  // View 1: compact always-visible sidebar (jira:issueContext)
  if (contextInfo?.moduleType === 'jira:issueContext') {
    if (state) {
      return (
        <IssueContextSidebar
          state={state}
          busyMsg={busyMsg}
          confirmSeedOverwrite={confirmSeedOverwrite}
          onSeedDemo={() => void handleSeedDemo()}
          onRunBrandAudit={() => void handleRunBrandAudit()}
          onUploadV3Fix={() => void handleUploadV3Fix()}
          toastNode={toastNode}
        />
      );
    }
    if (loading) {
      return (
        <div className="sidebar">
          <div className="sidebar-head">
            <BrandMark compact />
          </div>
          <div className="meta busy-line">
            <Loader size={12} /> Loading proof status…
          </div>
          {toastNode}
        </div>
      );
    }
    const retryKey = selectedIssueKey || contextInfo.issueKey;
    return (
      <div className="sidebar">
        <div className="sidebar-head">
          <BrandMark compact />
        </div>
        <div className="card is-danger">
          <div className="card-title">Could not load proof status</div>
          <div className="meta">{loadError || 'Unable to reach Jira proof storage.'}</div>
        </div>
        {retryKey && (
          <Button fullWidth size="xs" variant="default" onClick={() => void loadIssueState(retryKey)}>
            Retry
          </Button>
        )}
        {toastNode}
      </div>
    );
  }

  // View 2: Global / Project page campaign queue (opened outside an issue)
  if (!selectedIssueKey) {
    return (
      <ProjectQueue
        shellClass={shellClass}
        resolvedProjectKey={resolvedProjectKey}
        loading={loading}
        busyMsg={busyMsg}
        projectItems={projectItems}
        onSeedDemo={() => void handleSeedDemo()}
        onSeedSuite={() => void handleSeedSuite()}
        onOpenIssue={(issueKey) => {
          setSelectedIssueKey(issueKey);
          void loadIssueState(issueKey);
        }}
        toastNode={toastNode}
      />
    );
  }

  if (loading) {
    return (
      <div className={shellClass}>
        <EmptyState icon={<Loader size="sm" />} title="Loading the Light-Table…" />
      </div>
    );
  }

  if (!state) {
    return (
      <div className={shellClass}>
        <EmptyState
          icon={<TriangleAlert size={20} strokeWidth={1.5} />}
          title="Could not load proof state"
          action={
            <Button onClick={() => void loadIssueState(selectedIssueKey)}>
              Retry
            </Button>
          }
        >
          {loadError || `Unable to load Loupe data for ${selectedIssueKey}.`}
        </EmptyState>
        {toastNode}
      </div>
    );
  }

  // View 3: the Light-Table (issue panel / full page)
  const attachments = state?.attachments || [];
  const record = state?.record;
  const gate = record?.gate;
  const selfApprovalBlocked = isSelfApprovalBlocked(state);
  const baseAtt = attachments.find((a) => a.id === baselineId);
  const activeAtt = attachments.find((a) => a.id === activeId);
  const gatedAtt = attachments.find((a) => a.id === gatedActiveId);
  const activeIsPdf = isPdfAttachment(activeAtt);
  const currentCanvasPage = activeIsPdf ? pdfPage : 1;
  const visibleFreezeZones = (record?.freezeZones || []).filter(
    (z) => (z.page || 1) === currentCanvasPage
  );
  const hasViolatedZone = (record?.freezeZones || []).some((z) => z.violated);
  const baseKey = imageCacheKey(baseAtt, pdfPage);
  const activeKey = imageCacheKey(activeAtt, pdfPage);
  const baseUri = baseKey ? imgCache[baseKey] : null;
  const activeUri = activeKey ? imgCache[activeKey] : null;
  const activePdfPages = activeId ? pdfPageCounts[activeId] || 0 : 0;
  const gatedPdfPages = gatedActiveId ? pdfPageCounts[gatedActiveId] || 0 : 0;
  const basePdfPages = baselineId ? pdfPageCounts[baselineId] || 0 : 0;
  const totalPdfPages = Math.max(activePdfPages, gatedPdfPages, basePdfPages);
  const hasDemoV2 = attachments.some((a) => a.filename === 'novacard_banner_v2_agency.png');
  const hasDemoV3 = attachments.some((a) => a.filename === 'novacard_banner_v3_fixed.png');
  const zoomed = zoom > 1;

  const frameStyle = {
    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
    '--inv-zoom': String(1 / zoom)
  } as React.CSSProperties;

  const viewportCursor = isDraggingSplit
    ? 'ew-resize'
    : tool === 'lockbox'
      ? 'crosshair'
      : tool === 'pin'
        ? 'copy'
        : isPanning
          ? 'grabbing'
          : zoomed
            ? 'grab'
            : 'default';

  return (
    <div className={shellClass}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,application/pdf"
        style={{ display: 'none' }}
        onChange={(e) => void handleFileSelected(e)}
      />
      <header className="topbar">
        <div className="topbar-left">
          {!contextInfo?.issueKey && (
            <Tooltip label="Back to queue" withArrow>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label="Back to queue"
                onClick={() => {
                  setSelectedIssueKey(null);
                  void loadProjectQueue(contextInfo?.projectKey || resolvedProjectKey);
                }}
              >
                <ArrowLeft {...ICON} />
              </ActionIcon>
            </Tooltip>
          )}
          <BrandMark />
          {state?.issueKey && (
            <>
              <span className="crumb-sep">/</span>
              <span className="issue-key">{state.issueKey}</span>
            </>
          )}

          {state?.status && (
            <span className="status-control">
              <Lozenge status={state.status} />
              {transitions.length > 0 && (
                <Menu position="bottom-start" shadow="md" width={220}>
                  <Menu.Target>
                    <Button
                      size="xs"
                      variant="subtle"
                      color="gray"
                      className="tb-btn"
                      loading={transitioning}
                      disabled={Boolean(busyMsg)}
                      rightSection={<ChevronDown size={12} strokeWidth={2} />}
                    >
                      Move
                    </Button>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Label>Transition to</Menu.Label>
                    {transitions.map((t) => (
                      <Menu.Item key={t.id} onClick={() => void handleRunTransition(t)}>
                        {t.name}
                        {t.toName && t.toName !== t.name ? (
                          <span className="menu-meta"> → {t.toName}</span>
                        ) : null}
                      </Menu.Item>
                    ))}
                  </Menu.Dropdown>
                </Menu>
              )}
            </span>
          )}

          {gate && (
            <GateBadge allowed={gate.allowed}>
              {gate.allowed
                ? 'Publish gate cleared'
                : `Blocked · ${gate.violationCount} lock${gate.violationCount === 1 ? '' : 's'}, ${gate.blockerPinCount} blocker${gate.blockerPinCount === 1 ? '' : 's'}`}
            </GateBadge>
          )}
        </div>

        <div className="topbar-right">
          {attachments.length > 0 && (
            <SegmentedControl
              size="xs"
              value={tool}
              onChange={(v) => setTool(v as ToolMode)}
              data={TOOL_DATA}
              classNames={SEGMENTED_CLASSNAMES}
              aria-label="Canvas tool"
            />
          )}
          {attachments.length > 0 && <span className="vsep" />}
          {attachments.length > 0 && (
            <Button
              size="xs"
              variant="default"
              className="tb-btn"
              leftSection={<ScanText {...ICON} />}
              onClick={handleRunBrandAudit}
              disabled={Boolean(busyMsg)}
            >
              {busyMsg === 'Checking brand rules...' || busyMsg?.startsWith('Running zero-egress WASM OCR')
                ? busyMsg
                : 'Brand audit'}
            </Button>
          )}
          {hasDemoV2 && !hasDemoV3 && (
            <Button
              size="xs"
              variant="default"
              className="tb-btn"
              leftSection={<Upload {...ICON} />}
              onClick={handleUploadV3Fix}
              disabled={Boolean(busyMsg)}
            >
              Upload v3 fix
            </Button>
          )}
          {attachments.length > 0 && (
            <Tooltip
              label={
                selfApprovalBlocked
                  ? SELF_APPROVAL_BLOCKED_MSG
                  : gate?.allowed
                    ? 'Preview the stamped certificate, then attach or download it'
                    : 'Clear all Lock Boxes and blocker pins first'
              }
              withArrow
            >
              <span>
                <Button
                  size="xs"
                  variant={gate?.allowed && !selfApprovalBlocked ? 'filled' : 'default'}
                  className="tb-btn"
                  leftSection={<Award {...ICON} />}
                  onClick={handleExportCertificate}
                  disabled={Boolean(busyMsg) || !gate?.allowed || selfApprovalBlocked}
                >
                  Export certificate
                </Button>
              </span>
            </Tooltip>
          )}
          {attachments.length > 0 && (record?.approvedSha256 || state?.certificate) && (
            <Tooltip label={`Verify offline with: ${VERIFY_COMMAND}`} withArrow>
              <Button
                size="xs"
                variant="default"
                className="tb-btn"
                leftSection={<Download {...ICON} />}
                onClick={handleDownloadVerificationBundle}
              >
                Download verification bundle (.json)
              </Button>
            </Tooltip>
          )}
          {attachments.length > 0 && (
            <Button
              size="xs"
              variant="default"
              className="tb-btn"
              leftSection={<Upload {...ICON} />}
              onClick={() => fileInputRef.current?.click()}
              disabled={Boolean(busyMsg) || !state?.issueKey}
            >
              Upload proof
            </Button>
          )}
          <Button
            size="xs"
            variant="default"
            className="tb-btn"
            leftSection={<Plug {...ICON} />}
            onClick={() => setConnectOpen(true)}
            disabled={!state?.issueKey}
          >
            Connect tools
          </Button>
        </div>
      </header>

      {gateBlockBanner && (
        <div className="gate-banner" role="alert">
          <ShieldAlert size={16} strokeWidth={1.75} />
          <span className="gate-banner-text">
            <strong>Transition blocked by the Publish Gate.</strong> {gateBlockBanner}
          </span>
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label="Dismiss"
            onClick={() => setGateBlockBanner(null)}
          >
            <X {...ICON} />
          </ActionIcon>
        </div>
      )}

      {attachments.length === 0 ? (
        <EmptyState
          icon={<ImageIcon size={20} strokeWidth={1.5} />}
          title={`No creative proofs on ${state?.issueKey || 'this work item'} yet`}
          action={
            <div className="empty-actions">
              <Button
                variant="filled"
                leftSection={<Upload {...ICON} />}
                onClick={() => fileInputRef.current?.click()}
                disabled={Boolean(busyMsg) || !state?.issueKey}
              >
                Upload proof
              </Button>
              <Button
                onClick={handleSeedDemo}
                loading={Boolean(busyMsg)}
                color={confirmSeedOverwrite ? 'red' : undefined}
                variant={confirmSeedOverwrite ? 'light' : 'default'}
              >
                {confirmSeedOverwrite ? 'Confirm overwrite & seed' : 'Seed the NovaCard Pro demo'}
              </Button>
              <Button variant="default" leftSection={<Plug {...ICON} />} onClick={() => setConnectOpen(true)}>
                Connect tools
              </Button>
            </div>
          }
        >
          Supports PNG, JPG, WebP, multi-page PDF (Google Docs / Word / Canva exports), and live Figma frames. Attach a
          proof to this work item, push a frame from Figma, or seed the demo: a v1 baseline, a v2 agency edit with a
          shrunken disclaimer, and two legal Lock Boxes.
        </EmptyState>
      ) : (
        <div className="workspace">
          <section className="stage">
            <div className="compare-bar">
              <div className="compare-left">
                <SegmentedControl
                  size="xs"
                  value={compareMode}
                  onChange={(v) => setCompareMode(v as CompareMode)}
                  data={COMPARE_DATA}
                  classNames={SEGMENTED_CLASSNAMES}
                  aria-label="Compare mode"
                />
                {compareMode === 'split' && (
                  <div className="slider-wrap">
                    <span>Baseline</span>
                    <Slider
                      size="xs"
                      w={120}
                      value={splitPct}
                      onChange={setSplitPct}
                      label={null}
                      aria-label="Split position"
                    />
                    <span>Active</span>
                  </div>
                )}
                {compareMode === 'onion' && (
                  <div className="slider-wrap">
                    <span>Baseline</span>
                    <Slider
                      size="xs"
                      w={120}
                      value={onionOpacity}
                      onChange={setOnionOpacity}
                      label={null}
                      aria-label="Active layer opacity"
                    />
                    <span className="num">{onionOpacity}%</span>
                  </div>
                )}
              </div>

              <div className="compare-right">
                {totalPdfPages > 1 && (
                  <div className="pager">
                    <FileText size={13} strokeWidth={1.75} className="dim" />
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      disabled={pdfPage <= 1}
                      onClick={() => handlePdfPageChange(pdfPage - 1)}
                      aria-label="Previous PDF page"
                    >
                      <ChevronLeft {...ICON} />
                    </ActionIcon>
                    <NativeSelect
                      size="xs"
                      value={String(Math.min(pdfPage, totalPdfPages))}
                      onChange={(e) => handlePdfPageChange(Number(e.currentTarget.value))}
                      aria-label="Select PDF page"
                      data={Array.from({ length: totalPdfPages }, (_, i) => ({
                        value: String(i + 1),
                        label: `Page ${i + 1} of ${totalPdfPages}`
                      }))}
                    />
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      disabled={pdfPage >= totalPdfPages}
                      onClick={() => handlePdfPageChange(pdfPage + 1)}
                      aria-label="Next PDF page"
                    >
                      <ChevronRight {...ICON} />
                    </ActionIcon>
                  </div>
                )}

                <div className="zoom-group">
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size="sm"
                    onClick={() => zoomTo((z) => z / 1.2)}
                    disabled={zoom <= MIN_ZOOM}
                    aria-label="Zoom out"
                  >
                    <Minus {...ICON} />
                  </ActionIcon>
                  <span className="zoom-value">{Math.round(zoom * 100)}%</span>
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size="sm"
                    onClick={() => zoomTo((z) => z * 1.2)}
                    disabled={zoom >= MAX_ZOOM}
                    aria-label="Zoom in"
                  >
                    <Plus {...ICON} />
                  </ActionIcon>
                  <Tooltip label="Fit to view" withArrow>
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      onClick={() => setView(FIT_VIEW)}
                      aria-label="Fit to view"
                    >
                      <Maximize {...ICON} />
                    </ActionIcon>
                  </Tooltip>
                </div>
              </div>
            </div>

            {tool === 'pan' ? (
              <div className="hint-bar">
                <span>Double-click to pin</span>
                <span className="dot" />
                <span>
                  {compareMode === 'split'
                    ? 'Drag the divider to compare'
                    : compareMode === 'onion'
                      ? 'Adjust opacity slider to inspect shifts'
                      : 'Changed pixels highlight in crimson'}
                </span>
                <span className="dot" />
                <span>Select a Lock Box to move or resize it</span>
                <span className="dot" />
                <span>
                  <Kbd size="xs">Ctrl</Kbd> / <Kbd size="xs">⌘</Kbd> + scroll to zoom
                </span>
                {zoomed && (
                  <>
                    <span className="dot" />
                    <span>Drag to pan</span>
                  </>
                )}
                <span className="hint-keys">
                  <Kbd size="xs">P</Kbd> Pin <Kbd size="xs">L</Kbd> Lock Box <Kbd size="xs">Esc</Kbd> Inspect
                </span>
              </div>
            ) : (
              <div className="mode-bar">
                {tool === 'pin' ? <MapPin {...ICON} /> : <SquareDashed {...ICON} />}
                <span className="mode-bar-text">
                  <strong>{tool === 'pin' ? 'Pin mode.' : 'Lock Box mode.'}</strong>{' '}
                  {tool === 'pin'
                    ? 'Click the proof to place a comment.'
                    : 'Drag a rectangle over legal text, a price, or a logo to freeze its pixels.'}
                </span>
                <Button size="compact-xs" variant="subtle" color="gray" onClick={() => setTool('pan')}>
                  Done
                </Button>
              </div>
            )}

            <div
              ref={viewportRef}
              className={`viewport ${zoomed ? 'zoomed' : ''}`}
              style={{ cursor: viewportCursor }}
              onMouseDown={onViewportMouseDown}
            >
              {busyMsg && (
                <div className="busy-pill">
                  <Loader size={12} />
                  <span>{busyMsg}</span>
                </div>
              )}

              {activeUri ? (
                <div
                  ref={frameRef}
                  className={`proof-frame ${isPanning ? 'is-panning' : ''}`}
                  style={frameStyle}
                  onMouseDown={onCanvasMouseDown}
                  onDoubleClick={onCanvasDoubleClick}
                >
                  {compareMode === 'diff' && diffUri ? (
                    <img src={diffUri} alt="Pixel diff heatmap" className="proof-img" />
                  ) : compareMode === 'split' && baseUri && baselineId !== activeId ? (
                    <>
                      <img src={activeUri} alt="Active proof" className="proof-img" />
                      <div className="overlay-layer" style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}>
                        <img src={baseUri} alt="Baseline proof" className="proof-img" />
                      </div>
                      <div
                        className={`split-track ${isDraggingSplit ? 'dragging' : ''}`}
                        style={{
                          left: `${splitPct}%`,
                          pointerEvents: tool === 'pan' ? 'auto' : 'none'
                        }}
                        title="Drag to compare baseline and active. Double-click to reset."
                        onMouseDown={(e) => {
                          if (tool !== 'pan') return;
                          e.preventDefault();
                          e.stopPropagation();
                          setIsDraggingSplit(true);
                        }}
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          setSplitPct(50);
                        }}
                      >
                        <div className="split-line" />
                        <div className="split-knob">
                          <ChevronsLeftRight size={14} strokeWidth={2} />
                        </div>
                      </div>
                      <div className="layer-tag left">Baseline</div>
                      <div className="layer-tag right">Active</div>
                    </>
                  ) : compareMode === 'onion' && baseUri && baselineId !== activeId ? (
                    <>
                      <img src={baseUri} alt="Baseline proof" className="proof-img" />
                      <div className="overlay-layer" style={{ opacity: onionOpacity / 100 }}>
                        <img src={activeUri} alt="Active proof" className="proof-img" />
                      </div>
                    </>
                  ) : (
                    <img src={activeUri} alt="Active proof" className="proof-img" />
                  )}

                  <div className="overlay-layer">
                    {visibleFreezeZones.map((z) => {
                      const isSelected = selectedZoneId === z.id;
                      const isEditing = liveBox?.id === z.id;
                      const g = liveBox && isEditing ? liveBox : z;
                      const canEdit = tool === 'pan' && isSelected;
                      return (
                        <div
                          key={z.id}
                          className={`freeze-box ${z.violated ? 'violated' : ''} ${isSelected ? 'selected' : ''} ${
                            isEditing ? 'editing' : ''
                          }`}
                          style={{
                            left: `${g.xPct}%`,
                            top: `${g.yPct}%`,
                            width: `${g.wPct}%`,
                            height: `${g.hPct}%`,
                            pointerEvents: tool === 'pan' ? 'auto' : 'none'
                          }}
                          title={
                            canEdit
                              ? 'Drag to move. Drag the corner handle to resize.'
                              : `${z.label}: ${Number(z.driftPct ?? 0).toFixed(1)}% drift (max ${z.tolerancePct}%)`
                          }
                          onMouseDown={(e) => startBoxEdit(e, z, 'move')}
                          onClick={(e) => {
                            if (tool === 'pan') e.stopPropagation();
                          }}
                          onDoubleClick={(e) => {
                            if (tool === 'pan') e.stopPropagation();
                          }}
                        >
                          <div className="freeze-tag">
                            {z.violated ? <TriangleAlert size={11} strokeWidth={2.25} /> : <Lock size={11} strokeWidth={2.25} />}
                            <span className="freeze-tag-label">{z.label}</span>
                            <span className="freeze-tag-num">{Number(z.driftPct ?? 0).toFixed(1)}%</span>
                            {z.linkedIssueKey && <span className="freeze-tag-num">{z.linkedIssueKey}</span>}
                          </div>
                          {canEdit && (
                            <div
                              className="freeze-handle"
                              role="presentation"
                              onMouseDown={(e) => startBoxEdit(e, z, 'resize')}
                            />
                          )}
                        </div>
                      );
                    })}

                    {(record?.pins || []).map((pin, idx) => {
                      const isSelected = selectedPinId === pin.id;
                      const isRovo = pin.authorType === 'rovo';
                      return (
                        <div
                          key={pin.id}
                          className={`pin ${isRovo ? 'rovo' : pin.severity} ${pin.resolved ? 'resolved' : ''} ${
                            isSelected ? 'selected' : ''
                          }`}
                          style={{
                            left: `${pin.xPct}%`,
                            top: `${pin.yPct}%`,
                            pointerEvents: tool === 'pan' ? 'auto' : 'none'
                          }}
                          title={`${pin.title}${pin.linkedIssueKey ? ` (${pin.linkedIssueKey})` : ''}: ${pin.text}`}
                          onMouseDown={(e) => {
                            if (tool === 'pan') e.stopPropagation();
                          }}
                          onClick={(e) => {
                            if (tool !== 'pan') return;
                            e.stopPropagation();
                            focusPin(pin.id);
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          {isRovo ? <Sparkles size={12} strokeWidth={2} /> : idx + 1}
                        </div>
                      );
                    })}

                    {dragStart && dragCurr && (
                      <div
                        className="draft-rect"
                        style={{
                          left: `${Math.min(dragStart.x, dragCurr.x)}%`,
                          top: `${Math.min(dragStart.y, dragCurr.y)}%`,
                          width: `${Math.abs(dragCurr.x - dragStart.x)}%`,
                          height: `${Math.abs(dragCurr.y - dragStart.y)}%`
                        }}
                      />
                    )}
                  </div>
                </div>
              ) : (
                <div className="viewport-loading">
                  <Loader size="sm" />
                  <span>Loading the proof from Jira…</span>
                </div>
              )}
            </div>

            <div className="filmstrip">
              <span className="filmstrip-label">Versions</span>
              {isViewingOlderVersion && activeAtt && gatedAtt && (
                <span className="tag-neutral">
                  Viewing v{activeAtt.versionNumber} · Gate checks v{gatedAtt.versionNumber}
                </span>
              )}
              {attachments.map((att) => {
                const isViewing = att.id === activeId;
                const isGatedLatest = att.id === gatedActiveId;
                const isBase = att.id === baselineId;
                const attIsPdf = isPdfAttachment(att);
                const attPages = pdfPageCounts[att.id];
                const disableSetBase = isGatedLatest && hasViolatedZone;
                const statusLabel = isBase
                  ? isViewing && !isGatedLatest
                    ? 'Baseline · Viewing older'
                    : 'Baseline'
                  : isGatedLatest
                    ? isViewing
                      ? 'Latest (Gated)'
                      : 'Gated latest'
                    : isViewing
                      ? 'Viewing older'
                      : attIsPdf
                        ? 'PDF'
                        : 'Image';
                return (
                  <div
                    key={att.id}
                    className={`version ${isViewing ? 'active' : ''}`}
                    onClick={() => selectVersion(att.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectVersion(att.id);
                      }
                    }}
                  >
                    <span className="version-num">v{att.versionNumber}</span>
                    <div className="version-text">
                      <span className="version-name" title={att.filename}>
                        {att.filename}
                      </span>
                      <span className="version-meta">
                        {statusLabel}
                        {attIsPdf && attPages ? ` · ${attPages} pages` : ''}
                      </span>
                    </div>
                    {isGatedLatest && !isBase && attachments.length > 1 && (
                      <span className="tag-neutral">Latest</span>
                    )}
                    {isBase ? (
                      <span className="tag-neutral">Base</span>
                    ) : (
                      <Tooltip
                        label="Cannot reset baseline to a violated version"
                        disabled={!disableSetBase}
                        withArrow
                      >
                        <span onClick={(e) => e.stopPropagation()}>
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            color="gray"
                            disabled={disableSetBase}
                            onClick={(e) => {
                              e.stopPropagation();
                              void setAsBaseline(att.id);
                            }}
                          >
                            Set base
                          </Button>
                        </span>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <InspectorPanel
            record={record}
            linkedIssues={state?.linkedIssues}
            gatedActiveId={gatedActiveId}
            isMultiPagePdf={totalPdfPages > 1}
            visualPreflight={visualPreflight}
            hasCopyLayer={Boolean(activeId && (record?.copyLayers?.[activeId]?.blocks?.length || 0) > 0)}
            ocrReady={Boolean(
              activeAtt && isRasterAttachment(activeAtt) && !record?.copyLayers?.[activeAtt.id]?.blocks?.length
            )}
            auditingPastedCopy={auditingPastedCopy}
            auditChain={state?.auditChain ?? null}
            verifyingChain={verifyingChain}
            tamperFrozen={Boolean(state?.tamperFrozen ?? record?.tamperFrozen)}
            runningTamperDrill={runningTamperDrill}
            strictSod={(state?.strictSod ?? record?.strictSod) !== false}
            savingSod={savingSod}
            selectedZoneId={selectedZoneId}
            selectedPinId={selectedPinId}
            replyDrafts={replyDrafts}
            submittingReplyFor={submittingReplyFor}
            creatingTaskFor={creatingTaskFor}
            zoneCardRefs={zoneCardRefs}
            pinCardRefs={pinCardRefs}
            onSetTool={setTool}
            onFocusZone={focusZone}
            onDeleteLockBox={(zoneId) => void deleteLockBox(zoneId)}
            onCreateLinkedTaskForZone={handleCreateLinkedTaskForZone}
            onFocusPin={focusPin}
            onTogglePinResolved={(pinId) => void togglePinResolved(pinId)}
            onDeletePin={(pinId) => void deletePin(pinId)}
            onCreateLinkedTaskForPin={handleCreateLinkedTaskForPin}
            onReplyDraftChange={(pinId, value) => setReplyDrafts((prev) => ({ ...prev, [pinId]: value }))}
            onAddPinReply={(pinId) => void handleAddPinReply(pinId)}
            onAuditPastedCopy={(text) => void handleAuditPastedCopy(text)}
            onVerifyAuditChain={() => void handleVerifyAuditChain()}
            onRunTamperDrill={() => void handleTamperDrill('runTamperDrill')}
            onClearTamperDrill={() => void handleTamperDrill('clearTamperDrill')}
            onToggleStrictSod={(strict) => void handleToggleStrictSod(strict)}
            campaignContext={state?.campaignContext ?? null}
            twgStatus={state?.twgStatus}
            lockBoxTemplates={lockBoxTemplates}
            lockBoxTemplatesError={lockBoxTemplatesError}
            templateBusy={templateBusy}
            onLoadLockBoxTemplates={() => void handleLoadLockBoxTemplates()}
            onSaveLockBoxTemplate={handleSaveLockBoxTemplate}
            onApplyLockBoxTemplate={(template) => void handleApplyLockBoxTemplate(template)}
            onDownloadProofImage={handleDownloadProofImage}
            onDownloadVerificationBundle={handleDownloadVerificationBundle}
          />
        </div>
      )}

      <ProofModals
        pendingBox={Boolean(pendingBox)}
        boxLabel={boxLabel}
        savingBox={savingBox}
        onBoxLabelChange={setBoxLabel}
        onCloseBox={() => setPendingBox(null)}
        onConfirmBox={() => void confirmNewLockBox()}
        pendingPin={Boolean(pendingPin)}
        pinTitle={pinTitle}
        pinText={pinText}
        pinSeverity={pinSeverity}
        savingPin={savingPin}
        onPinTitleChange={setPinTitle}
        onPinTextChange={setPinText}
        onPinSeverityChange={setPinSeverity}
        onClosePin={() => setPendingPin(null)}
        onConfirmPin={() => void confirmNewPin()}
        certPreview={certPreview}
        attachingCert={attachingCert}
        selfApprovalWarning={Boolean(state?.selfApprovalWarning)}
        onCloseCert={() => setCertPreview(null)}
        onDownloadCert={handleDownloadCertificate}
        onAttachCert={() => void handleAttachCertificate()}
      />

      {state?.issueKey && (
        <ConnectToolsModal
          key={state.issueKey}
          opened={connectOpen}
          onClose={() => setConnectOpen(false)}
          issueKey={state.issueKey}
          notify={showToast}
        />
      )}

      {toastNode}
    </div>
  );
}
