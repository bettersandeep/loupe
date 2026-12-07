import React, { useEffect, useRef, useState, useCallback, type ReactNode } from 'react';
import { invoke } from '@forge/bridge';
import {
  ActionIcon,
  Button,
  Kbd,
  Loader,
  Menu,
  Modal,
  NativeSelect,
  SegmentedControl,
  Slider,
  Textarea,
  TextInput,
  Tooltip
} from '@mantine/core';
import {
  ArrowLeft,
  Award,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeftRight,
  CircleCheck,
  Download,
  Columns2,
  Diff,
  FileText,
  Image as ImageIcon,
  Info,
  Layers,
  Lock,
  MapPin,
  Maximize,
  Minus,
  MousePointer2,
  Paperclip,
  Plug,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  SquareDashed,
  Trash2,
  TriangleAlert,
  Upload,
  X
} from 'lucide-react';
import type {
  FreezeZone,
  JiraTransition,
  LinkedIssueInfo,
  ProofAttachment,
  ProofPin,
  ProofStateResponse
} from './types';
import {
  loadImage,
  evaluateFreezeZones,
  buildDiffHeatmapDataUri,
  renderCertificatePng
} from './pixelDiff';
// Type-only import: the PDF engine (and its large pdfjs-dist dependency) is loaded lazily
// with a dynamic import() the first time a PDF attachment is rendered.
import type { PdfRenderResult } from './pdfEngine';
import ConnectToolsModal from './ConnectToolsModal';

type ToolMode = 'pan' | 'pin' | 'lockbox';
type CompareMode = 'split' | 'onion' | 'diff';
type ToastTone = 'info' | 'success' | 'error';
type PinSeverity = 'info' | 'change' | 'blocker';
type ViewState = { zoom: number; pan: { x: number; y: number } };
type BoxGeometry = { xPct: number; yPct: number; wPct: number; hPct: number };
/** A rendered certificate waiting in the preview modal for Attach or Download. */
type CertificatePreview = {
  dataUri: string;
  issueKey: string;
  timestamp: string;
  verifiedCount: number;
};

/** Smallest Lock Box side (in % of the proof). Matches the draw-a-new-box minimum. */
const MIN_BOX_PCT = 2;

/** Canvas zoom limits (Ctrl/Cmd + wheel, toolbar buttons). */
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const FIT_VIEW: ViewState = { zoom: 1, pan: { x: 0, y: 0 } };

/** Shared props for every lucide icon so stroke weight and size stay uniform. */
const ICON = { size: 14, strokeWidth: 1.75 } as const;

const SEVERITY_LABEL: Record<PinSeverity, string> = {
  info: 'Info',
  change: 'Change',
  blocker: 'Blocker'
};

function clampZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(z.toFixed(3))));
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** Rounds a % coordinate to 2 decimals so stored geometry stays clean. */
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Signature of everything the automatic pixel-diff depends on. The auto-evaluation effect skips
 * work when the signature did not change; a Lock Box edit sets it up front to avoid a second run.
 */
function freezeEvalSig(
  issueKey: string,
  baselineId: string,
  activeId: string,
  pdfPage: number,
  baseUri: string,
  activeUri: string,
  zones: FreezeZone[]
): string {
  return `${issueKey}:${baselineId}:${activeId}:p${pdfPage}:${baseUri.length}:${activeUri.length}:${zones
    .map((z) => `${z.id}@${z.xPct},${z.yPct},${z.wPct},${z.hPct}`)
    .join('|')}`;
}

function isPdfAttachment(att?: ProofAttachment | null): boolean {
  if (!att) return false;
  return (
    att.kind === 'pdf' ||
    (att.mimeType || '').toLowerCase() === 'application/pdf' ||
    /\.pdf$/i.test(att.filename || '')
  );
}

function getStatusTone(status?: string, statusCategory?: string): 'done' | 'progress' | 'todo' {
  const cat = (statusCategory || '').toLowerCase();
  const s = (status || '').toLowerCase();
  if (cat === 'done' || /done|approved|published|closed|resolved|complete/.test(s)) {
    return 'done';
  }
  if (cat === 'indeterminate' || /progress|review|qa|active|working/.test(s)) {
    return 'progress';
  }
  return 'todo';
}

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/** Jira-style status lozenge (gray = to do, blue = in progress, green = done). */
function Lozenge({ status, category }: { status: string; category?: string }) {
  return <span className={`lozenge tone-${getStatusTone(status, category)}`}>{status}</span>;
}

/** Publish Gate badge. Green only when the gate is really clear; red only when it is blocked. */
function GateBadge({ allowed, children }: { allowed: boolean; children: ReactNode }) {
  return (
    <span className={`gate-badge ${allowed ? 'ok' : 'blocked'}`}>
      {allowed ? <ShieldCheck size={13} strokeWidth={2} /> : <ShieldAlert size={13} strokeWidth={2} />}
      {children}
    </span>
  );
}

/** Bespoke ProofLock mark: two interlocking crop-frame clamps locking a center registration pixel. */
function BrandMark({ compact = false }: { compact?: boolean }) {
  const px = compact ? 18 : 20;
  return (
    <span className="brand">
      <span className="brand-mark" aria-hidden>
        <svg width={px} height={px} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M3 13V4.5A1.5 1.5 0 0 1 4.5 3H15v3.5H6.5V13H3Z" fill="currentColor" />
          <path d="M21 11v8.5a1.5 1.5 0 0 1-1.5 1.5H9v-3.5h8.5V11H21Z" fill="currentColor" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="0.75" className="brand-mark-seal" />
        </svg>
      </span>
      <span className="brand-name">ProofLock</span>
    </span>
  );
}

/** Centered empty / loading state used by several views. */
function EmptyState({
  icon,
  title,
  children,
  action
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">{icon}</span>
      <h2 className="empty-title">{title}</h2>
      {children && <p className="empty-body">{children}</p>}
      {action}
    </div>
  );
}

function Toast({ msg, tone }: { msg: string; tone: ToastTone }) {
  const icon =
    tone === 'success' ? (
      <CircleCheck {...ICON} />
    ) : tone === 'error' ? (
      <TriangleAlert {...ICON} />
    ) : (
      <Info {...ICON} />
    );
  return (
    <div className={`toast ${tone}`} role="status">
      {icon}
      <span>{msg}</span>
    </div>
  );
}

export default function App() {
  const [contextInfo, setContextInfo] = useState<{
    moduleType: string;
    issueKey: string | null;
    projectKey: string | null;
  } | null>(null);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [projectItems, setProjectItems] = useState<any[]>([]);
  const [state, setState] = useState<ProofStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: ToastTone } | null>(null);

  // Live Jira transitions & publish gate block banner
  const [transitions, setTransitions] = useState<JiraTransition[]>([]);
  const [transitioning, setTransitioning] = useState(false);
  const [gateBlockBanner, setGateBlockBanner] = useState<string | null>(null);

  // Image & PDF caches (attachmentId -> rendered PNG dataUri)
  const [imgCache, setImgCache] = useState<Record<string, string>>({});
  const [diffUri, setDiffUri] = useState<string | null>(null);
  const [pdfPage, setPdfPage] = useState<number>(1);
  const [pdfPageCounts, setPdfPageCounts] = useState<Record<string, number>>({});
  const rawPdfCacheRef = useRef<Record<string, string>>({});
  const pdfRenderedCacheRef = useRef<Record<string, PdfRenderResult>>({});
  const inFlightRef = useRef<Set<string>>(new Set());
  const savedCopyLayerRef = useRef<Set<string>>(new Set());
  const pdfPageChangedRef = useRef<boolean>(false);

  // Studio interaction state
  const [tool, setTool] = useState<ToolMode>('pan');
  const [compareMode, setCompareMode] = useState<CompareMode>('split');
  const [splitPct, setSplitPct] = useState(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [onionOpacity, setOnionOpacity] = useState(55);

  // Canvas camera. Zoom and pan live in ONE state object so a zoom-at-cursor step can update
  // both atomically. The proof frame is drawn with `translate(pan) scale(zoom)` around its
  // top-center point, so pins and Lock Boxes (children of the frame) follow automatically.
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
  const [pendingBox, setPendingBox] = useState<{
    xPct: number;
    yPct: number;
    wPct: number;
    hPct: number;
  } | null>(null);
  const [boxLabel, setBoxLabel] = useState('');

  // Moving / resizing an existing Lock Box. While the pointer is down we only render the live
  // geometry (no network, no pixel-diff). Evaluation and persistence run once on pointer up.
  const [liveBox, setLiveBox] = useState<({ id: string } & BoxGeometry) | null>(null);

  // Approved Proof Certificate preview modal
  const [certPreview, setCertPreview] = useState<CertificatePreview | null>(null);
  const [attachingCert, setAttachingCert] = useState(false);

  // Adding a new Pin
  const [pendingPin, setPendingPin] = useState<{ xPct: number; yPct: number } | null>(null);
  const [pinTitle, setPinTitle] = useState('');
  const [pinText, setPinText] = useState('');
  const [pinSeverity, setPinSeverity] = useState<PinSeverity>('change');

  const showToast = useCallback((msg: string, tone: ToastTone = 'info') => {
    setToast({ msg, tone });
    setTimeout(() => setToast((curr) => (curr?.msg === msg ? null : curr)), 4000);
  }, []);

  const loadTransitions = useCallback(async (issueKey: string) => {
    try {
      const res = (await invoke('getIssueTransitions', { issueKey })) as {
        transitions?: JiraTransition[];
      };
      setTransitions(Array.isArray(res?.transitions) ? res.transitions : []);
    } catch {
      setTransitions([]);
    }
  }, []);

  const loadIssueState = useCallback(
    async (issueKey: string) => {
      setLoading(true);
      setGateBlockBanner(null);
      setPdfPage(1);
      setView(FIT_VIEW);
      pdfPageChangedRef.current = false;
      try {
        const res = (await invoke('getProofState', { issueKey })) as ProofStateResponse;
        setState(res);
        void loadTransitions(issueKey);
      } catch (err: any) {
        showToast(`Load error: ${err?.message || err}`, 'error');
      } finally {
        setLoading(false);
      }
    },
    [showToast, loadTransitions]
  );

  const [resolvedProjectKey, setResolvedProjectKey] = useState<string | null>(null);

  const loadProjectQueue = useCallback(
    async (projectKey?: string | null) => {
      setLoading(true);
      try {
        const res = (await invoke('listProjectProofs', {
          projectKey: projectKey || undefined
        })) as any;
        setProjectItems(res?.items || []);
        if (res?.projectKey) setResolvedProjectKey(res.projectKey);
      } catch (err: any) {
        showToast(`Queue error: ${err?.message || err}`, 'error');
      } finally {
        setLoading(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    (async () => {
      try {
        const ctx = (await invoke('getContextInfo')) as any;
        setContextInfo(ctx);
        if (ctx?.projectKey) setResolvedProjectKey(ctx.projectKey);
        if (ctx?.issueKey) {
          setSelectedIssueKey(ctx.issueKey);
          await loadIssueState(ctx.issueKey);
        } else {
          await loadProjectQueue(ctx?.projectKey || null);
        }
      } catch (err: any) {
        setLoading(false);
        showToast(`Init failed: ${err?.message || err}`, 'error');
      }
    })();
  }, [loadIssueState, loadProjectQueue, showToast]);

  // Automatically clear gate block banner once the Publish Gate clears
  useEffect(() => {
    if (state?.record?.gate?.allowed) {
      setGateBlockBanner(null);
    }
  }, [state?.record?.gate?.allowed]);

  // Direct draggable Split Curtain window listeners.
  // frameRef's bounding rect already includes the zoom/pan transform, so the math holds at any zoom.
  useEffect(() => {
    if (!isDraggingSplit) return;
    const onMove = (ev: MouseEvent) => {
      const rect = frameRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const pct = Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100));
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

  /**
   * Zoom the canvas so the point under `anchor` (client coordinates) stays still.
   *
   * We work from the frame's *layout* box (offsetLeft/offsetTop/offsetWidth), which ignores CSS
   * transforms. That keeps the math stable even while the CSS transform transition is running.
   * With transform-origin at the frame's top-center (ox, oy), a client point c maps to
   *   c = origin + pan + (local - origin) * zoom
   * Solving for the new pan that keeps `local` under `c` after the zoom changes gives:
   *   pan' = d - (d - pan) * next / prev,   where d = c - origin.
   */
  const zoomTo = useCallback((getNext: (prev: number) => number, anchor?: { x: number; y: number }) => {
    setView((prev) => {
      const next = clampZoom(getNext(prev.zoom));
      if (next === prev.zoom) return prev;
      // At or below 100% the proof is centered and fully visible, so panning is not needed.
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

  // Smooth Ctrl/Cmd + scroll wheel zoom (also catches trackpad pinch, which browsers report as
  // ctrl+wheel). The listener must be non-passive so preventDefault() stops the browser's own
  // page zoom. Plain scrolling (no modifier) is left alone so the Jira page still scrolls.
  const hasCanvas = Boolean(!loading && selectedIssueKey && (state?.attachments?.length || 0) > 0);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // Exponential scaling feels uniform at every zoom level. Clamping the delta keeps a
      // single mouse-wheel notch (~100px) at ~12% while trackpads (tiny deltas) stay fluid.
      const delta = Math.max(-50, Math.min(50, e.deltaY));
      const factor = Math.exp(-delta * 0.0025);
      zoomTo((z) => z * factor, { x: e.clientX, y: e.clientY });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [hasCanvas, zoomTo]);

  // Drag-to-pan window listeners (armed by onViewportMouseDown in Inspect mode when zoom > 1).
  // A 3px dead-zone means simple clicks and double-click-to-pin never turn into a pan.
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
        // Mantine modals close themselves on Escape; just make sure we do nothing else.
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
  const activeId = state?.record?.activeAttachmentId || null;

  // Fetch baseline & active attachment binaries via Forge backend resolver (zero CORS taint!)
  // For PDFs, render the target page locally via pdfjs-dist and persist extracted text blocks once for Rovo Auditing.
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
        if (imgCache[att.id] || inFlightRef.current.has(att.id)) return;
        inFlightRef.current.add(att.id);
        try {
          const res = (await invoke('getAttachmentData', {
            attachmentId: att.id,
            mimeType: att.mimeType
          })) as { attachmentId: string; dataUri: string };
          setImgCache((prev) => ({ ...prev, [res.attachmentId]: res.dataUri }));
        } catch (err: any) {
          showToast(`Image stream error: ${err?.message || err}`, 'error');
        } finally {
          inFlightRef.current.delete(att.id);
        }
        return;
      }

      const knownCount = pdfPageCounts[att.id];
      const clampedPage = knownCount
        ? Math.max(1, Math.min(knownCount, targetPageNum))
        : Math.max(1, targetPageNum);
      const pageKey = `${att.id}:p${clampedPage}`;

      const persistPdfBlocks = async (rendered: PdfRenderResult, actualPage: number) => {
        if (!isActiveAttachment || rendered.blocks.length === 0) return;
        const copySig = `${issueKey}:${att.id}:p${actualPage}`;
        if (savedCopyLayerRef.current.has(copySig)) return;

        // Avoid redundant KVS writes when page 1 was already saved on an earlier load
        if (actualPage === 1 && hasSavedCopyLayer && !pdfPageChangedRef.current) {
          savedCopyLayerRef.current.add(copySig);
          return;
        }

        savedCopyLayerRef.current.add(copySig);
        try {
          const saved = (await invoke('saveCopyLayers', {
            issueKey,
            attachmentId: att.id,
            blocks: rendered.blocks,
            force: pdfPageChangedRef.current
          })) as { ok: boolean; skipped?: boolean; record?: any };
          if (saved?.record && !saved.skipped) {
            setState((prev) =>
              prev && prev.issueKey === issueKey ? { ...prev, record: saved.record } : prev
            );
          }
        } catch (err: any) {
          savedCopyLayerRef.current.delete(copySig);
          console.warn('saveCopyLayers failed:', err?.message || err);
        }
      };

      const cachedRender = pdfRenderedCacheRef.current[pageKey];
      if (cachedRender) {
        setImgCache((prev) =>
          prev[att.id] === cachedRender.imageDataUri
            ? prev
            : { ...prev, [att.id]: cachedRender.imageDataUri }
        );
        void persistPdfBlocks(cachedRender, clampedPage);
        return;
      }

      if (inFlightRef.current.has(pageKey)) return;
      inFlightRef.current.add(pageKey);

      try {
        let rawDataUri = rawPdfCacheRef.current[att.id];
        if (!rawDataUri) {
          const res = (await invoke('getAttachmentData', {
            attachmentId: att.id,
            mimeType: att.mimeType || 'application/pdf'
          })) as { attachmentId: string; dataUri: string };
          rawDataUri = res.dataUri;
          rawPdfCacheRef.current[att.id] = rawDataUri;
        }

        // Lazy-load pdfjs only when a PDF is actually on screen (keeps the main bundle small).
        const { renderPdfAttachment } = await import('./pdfEngine');
        const rendered = await renderPdfAttachment(rawDataUri, clampedPage);
        const actualPage = Math.max(1, Math.min(rendered.pageCount, clampedPage));
        pdfRenderedCacheRef.current[`${att.id}:p${actualPage}`] = rendered;

        setPdfPageCounts((prev) =>
          prev[att.id] === rendered.pageCount
            ? prev
            : { ...prev, [att.id]: rendered.pageCount }
        );
        setImgCache((prev) => ({ ...prev, [att.id]: rendered.imageDataUri }));
        await persistPdfBlocks(rendered, actualPage);
      } catch (err: any) {
        showToast(`PDF render error: ${err?.message || err}`, 'error');
      } finally {
        inFlightRef.current.delete(pageKey);
      }
    },
    [imgCache, pdfPageCounts, showToast]
  );

  useEffect(() => {
    if (!state) return;
    const baseAtt = state.attachments.find((a) => a.id === baselineId);
    const activeAtt = state.attachments.find((a) => a.id === activeId);
    const copyLayers = state.record?.copyLayers || {};

    if (baseAtt) {
      const hasSaved = Boolean(copyLayers[baseAtt.id]?.blocks?.length);
      void ensureAttachmentLoaded(
        baseAtt,
        pdfPage,
        state.issueKey,
        hasSaved,
        baseAtt.id === activeId
      );
    }
    if (activeAtt && activeAtt.id !== baseAtt?.id) {
      const hasSaved = Boolean(copyLayers[activeAtt.id]?.blocks?.length);
      void ensureAttachmentLoaded(activeAtt, pdfPage, state.issueKey, hasSaved, true);
    }
  }, [state, baselineId, activeId, pdfPage, ensureAttachmentLoaded]);

  // Clamp pdfPage if switching to a PDF with fewer pages
  useEffect(() => {
    const activePages = activeId ? pdfPageCounts[activeId] || 0 : 0;
    const basePages = baselineId ? pdfPageCounts[baselineId] || 0 : 0;
    const maxPages = Math.max(activePages, basePages);
    if (maxPages > 0 && pdfPage > maxPages) {
      setPdfPage(maxPages);
    }
  }, [activeId, baselineId, pdfPageCounts, pdfPage]);

  const handlePdfPageChange = (nextPage: number) => {
    const activePages = activeId ? pdfPageCounts[activeId] || 0 : 0;
    const basePages = baselineId ? pdfPageCounts[baselineId] || 0 : 0;
    const maxPages = Math.max(1, activePages, basePages);
    const clamped = Math.max(1, Math.min(maxPages, nextPage));
    if (clamped === pdfPage) return;
    pdfPageChangedRef.current = true;
    lastEvalSig.current = '';
    setPdfPage(clamped);
  };

  // Automatically run deterministic pixel-diff across every Legal Freeze-Magnet when images load
  const lastEvalSig = useRef<string>('');
  useEffect(() => {
    if (!state || !baselineId || !activeId) return;
    const baseUri = imgCache[baselineId];
    const activeUri = imgCache[activeId];
    if (!baseUri || !activeUri) return;

    const zones = state.record.freezeZones || [];
    const evalSig = freezeEvalSig(state.issueKey, baselineId, activeId, pdfPage, baseUri, activeUri, zones);
    if (lastEvalSig.current === evalSig) return;
    lastEvalSig.current = evalSig;

    (async () => {
      try {
        const [baseImg, activeImg] = await Promise.all([
          loadImage(baseUri),
          loadImage(activeUri)
        ]);
        const same = baselineId === activeId;
        const evaluated = evaluateFreezeZones(baseImg, activeImg, zones, same);
        setDiffUri(same ? null : buildDiffHeatmapDataUri(baseImg, activeImg));

        const changed = evaluated.some(
          (ez, idx) =>
            ez.violated !== zones[idx]?.violated ||
            Math.abs((ez.driftPct || 0) - (zones[idx]?.driftPct || 0)) > 0.05
        );

        if (changed || state.record.pendingVerification) {
          const saved = (await invoke('saveProofMutations', {
            issueKey: state.issueKey,
            freezeZones: evaluated
          })) as { ok: boolean; record: any };
          if (saved?.record) {
            setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
          }
        }
      } catch (err: any) {
        console.error('Freeze evaluation error:', err);
      }
    })();
  }, [state, baselineId, activeId, imgCache, pdfPage]);

  const handleSeedDemo = async () => {
    setBusyMsg('Seeding NovaCard Pro v1 + v2 and Legal Freeze-Magnets…');
    try {
      const res = (await invoke('seedGoldenDemo', {
        issueKey: selectedIssueKey || contextInfo?.issueKey || undefined,
        projectKey: contextInfo?.projectKey || resolvedProjectKey || undefined
      })) as any;
      if (res?.issueKey) {
        setSelectedIssueKey(res.issueKey);
        lastEvalSig.current = '';
        setState(res);
        setGateBlockBanner(null);
        void loadTransitions(res.issueKey);
        showToast(`Seeded the golden demo on ${res.issueKey}.`, 'success');
      }
    } catch (err: any) {
      showToast(`Seed failed: ${err?.message || err}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleUploadV3Fix = async () => {
    if (!state) return;
    setBusyMsg('Uploading compliant novacard_banner_v3_fixed.png…');
    try {
      const res = (await invoke('uploadFixedV3', { issueKey: state.issueKey })) as any;
      lastEvalSig.current = '';
      setState((prev) => ({
        ...res,
        linkedIssues: res.linkedIssues || prev?.linkedIssues
      }));
      showToast('Uploaded v3 fix. Verifying Freeze-Magnets…', 'success');
    } catch (err: any) {
      showToast(`Upload v3 failed: ${err?.message || err}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleRunBrandAudit = async () => {
    if (!state) return;
    setBusyMsg('Rovo is checking the Confluence brand guidelines…');
    try {
      const res = (await invoke('runBrandAudit', { issueKey: state.issueKey })) as any;
      if (res?.record) {
        setState((prev) => (prev ? { ...prev, record: res.record } : prev));
      }
      const count = res?.result?.findingCount ?? 0;
      // No copy layers yet: nothing was audited, so do not report a false "passed".
      if (res?.result?.audited === false) {
        showToast(res.result.message, 'info');
        return;
      }
      showToast(
        count > 0
          ? `Rovo audit pinned ${count} brand or compliance finding(s).`
          : `Rovo audit passed with 0 findings (${res?.result?.guidelineSource}).`,
        count > 0 ? 'error' : 'success'
      );
    } catch (err: any) {
      showToast(`Audit failed: ${err?.message || err}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  // Step 1: render the stamped certificate locally and open the preview modal.
  // Nothing is uploaded yet; the reviewer chooses Attach or Download in the modal.
  const handleExportCertificate = async () => {
    if (!state || !activeId || !imgCache[activeId]) return;
    setBusyMsg('Rendering the proof certificate…');
    try {
      const activeImg = await loadImage(imgCache[activeId]);
      const activeAtt = state.attachments.find((a) => a.id === activeId);
      const zones = state.record.freezeZones || [];
      const timestamp = new Date().toISOString();
      const dataUri = renderCertificatePng(
        activeImg,
        state.issueKey,
        activeAtt?.filename || 'proof.png',
        zones,
        timestamp
      );
      setCertPreview({
        dataUri,
        issueKey: state.issueKey,
        timestamp,
        verifiedCount: zones.filter((z) => !z.violated).length
      });
    } catch (err: any) {
      showToast(`Certificate render failed: ${err?.message || err}`, 'error');
    } finally {
      setBusyMsg(null);
    }
  };

  // Step 2a: upload the previewed PNG to the Jira work item through the attachCertificate resolver.
  const handleAttachCertificate = async () => {
    if (!certPreview) return;
    setAttachingCert(true);
    try {
      const res = (await invoke('attachCertificate', {
        issueKey: certPreview.issueKey,
        dataUri: certPreview.dataUri
      })) as any;
      if (res?.record) {
        setState((prev) =>
          prev && prev.issueKey === certPreview.issueKey ? { ...prev, record: res.record } : prev
        );
      }
      showToast(`Attached the ProofLock certificate to ${certPreview.issueKey}.`, 'success');
      setCertPreview(null);
    } catch (err: any) {
      showToast(`Attach failed: ${err?.message || err}`, 'error');
    } finally {
      setAttachingCert(false);
    }
  };

  // Step 2b: save the previewed PNG locally. A temporary <a download> is the standard way to
  // trigger a browser download for a data URI without opening a new tab.
  const handleDownloadCertificate = () => {
    if (!certPreview) return;
    const link = document.createElement('a');
    link.href = certPreview.dataUri;
    link.download = `PROOFLOCK_CERTIFICATE_${certPreview.issueKey}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleRunTransition = async (tr: JiraTransition) => {
    if (!state) return;
    setTransitioning(true);
    setGateBlockBanner(null);
    try {
      const res = (await invoke('runIssueTransition', {
        issueKey: state.issueKey,
        transitionId: tr.id,
        transitionName: tr.name
      })) as { ok: boolean; blocked?: boolean; error?: string; newStatus?: string };

      if (res?.ok) {
        const nextStatus = res.newStatus || tr.toName || tr.name;
        setState((prev) => (prev ? { ...prev, status: nextStatus } : prev));
        setGateBlockBanner(null);
        showToast(`Moved ${state.issueKey} to ${nextStatus}.`, 'success');
        await loadTransitions(state.issueKey);
      } else {
        const errMsg =
          res?.error ||
          state.record?.gate?.summary ||
          `Transition to "${tr.toName || tr.name}" blocked by the ProofLock Publish Gate.`;
        setGateBlockBanner(errMsg);
        showToast(errMsg, 'error');
      }
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      setGateBlockBanner(errMsg);
      showToast(`Transition failed: ${errMsg}`, 'error');
    } finally {
      setTransitioning(false);
    }
  };

  const selectVersion = async (attId: string) => {
    if (!state) return;
    lastEvalSig.current = '';
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      activeAttachmentId: attId
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
    }
  };

  const setAsBaseline = async (attId: string) => {
    if (!state) return;
    lastEvalSig.current = '';
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      baselineAttachmentId: attId
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
      showToast('Updated the baseline version.');
    }
  };

  // Converts a mouse position to % coordinates inside the proof. getBoundingClientRect() includes
  // the zoom/pan transform, so pins and Lock Boxes land in the right place at any zoom.
  const getRelativePct = (e: React.MouseEvent) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const xPct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
    const yPct = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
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
      setDragStart({ x: pt.xPct, y: pt.yPct });
      setDragCurr({ x: pt.xPct, y: pt.yPct });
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

  const onCanvasMouseMove = (e: React.MouseEvent) => {
    if (tool !== 'lockbox' || !dragStart) return;
    const pt = getRelativePct(e);
    if (pt) setDragCurr({ x: pt.xPct, y: pt.yPct });
  };

  const onCanvasMouseUp = () => {
    if (tool !== 'lockbox' || !dragStart || !dragCurr) return;
    const xPct = Math.min(dragStart.x, dragCurr.x);
    const yPct = Math.min(dragStart.y, dragCurr.y);
    const wPct = Math.abs(dragCurr.x - dragStart.x);
    const hPct = Math.abs(dragCurr.y - dragStart.y);
    setDragStart(null);
    setDragCurr(null);
    if (wPct >= 2 && hPct >= 2) {
      setPendingBox({ xPct, yPct, wPct, hPct });
      setBoxLabel('');
    }
  };

  // Arms drag-to-pan. Pins, Lock Boxes and the split divider call stopPropagation() on
  // mousedown, so dragging those never starts a pan. Only Inspect mode at zoom > 1 pans.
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
    setTimeout(() => {
      pinCardRefs.current[pinId]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
  };

  const focusZone = (zoneId: string) => {
    setSelectedPinId(null);
    setSelectedZoneId(zoneId);
    setTimeout(() => {
      zoneCardRefs.current[zoneId]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
  };

  const confirmNewLockBox = async () => {
    if (!state || !pendingBox || !baselineId) return;
    const newZone: FreezeZone = {
      id: `fz-${Date.now()}`,
      label: boxLabel.trim() || 'Locked Legal Element',
      owner: 'Reviewer',
      ...pendingBox,
      tolerancePct: 1.5,
      driftPct: 0,
      violated: false,
      baselineAttachmentId: baselineId
    };
    const nextZones = [...(state.record.freezeZones || []), newZone];
    setPendingBox(null);
    setTool('pan');
    lastEvalSig.current = '';
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      freezeZones: nextZones,
      auditEntry: {
        actor: 'Reviewer',
        action: 'LOCK_BOX_CREATED',
        detail: `Locked "${newZone.label}".`
      }
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
      focusZone(newZone.id);
      showToast(`Locked "${newZone.label}" as a Freeze-Magnet.`, 'success');
    }
  };

  const deleteLockBox = async (zoneId: string) => {
    if (!state) return;
    const nextZones = (state.record.freezeZones || []).filter((z) => z.id !== zoneId);
    if (selectedZoneId === zoneId) setSelectedZoneId(null);
    lastEvalSig.current = '';
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      freezeZones: nextZones
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
    }
  };

  /**
   * Persist a moved or resized Lock Box. Runs once on pointer up:
   *  1. Show the new geometry right away (optimistic update).
   *  2. Re-run the deterministic pixel-diff for every zone against the new rectangle.
   *  3. Save the evaluated zones (and an audit entry) through saveProofMutations.
   * If the save fails, the previous zones come back and the user sees an error toast.
   */
  const commitZoneGeometry = async (zoneId: string, geom: BoxGeometry, mode: 'move' | 'resize') => {
    if (!state) return;
    const issueKey = state.issueKey;
    const prevZones = state.record.freezeZones || [];
    let nextZones = prevZones.map((z) => (z.id === zoneId ? { ...z, ...geom } : z));
    const label = nextZones.find((z) => z.id === zoneId)?.label || 'Lock box';
    const baseUri = baselineId ? imgCache[baselineId] : undefined;
    const activeUri = activeId ? imgCache[activeId] : undefined;

    // Tell the auto-evaluation effect that these coordinates are handled here, so the
    // optimistic update below does not start a second, racing evaluation + save.
    if (baselineId && activeId && baseUri && activeUri) {
      lastEvalSig.current = freezeEvalSig(issueKey, baselineId, activeId, pdfPage, baseUri, activeUri, nextZones);
    }
    setState((prev) =>
      prev && prev.issueKey === issueKey
        ? { ...prev, record: { ...prev.record, freezeZones: nextZones } }
        : prev
    );
    setLiveBox(null);

    try {
      if (baseUri && activeUri) {
        const [baseImg, activeImg] = await Promise.all([loadImage(baseUri), loadImage(activeUri)]);
        nextZones = evaluateFreezeZones(baseImg, activeImg, nextZones, baselineId === activeId);
      }
      const saved = (await invoke('saveProofMutations', {
        issueKey,
        freezeZones: nextZones,
        auditEntry: {
          actor: 'Reviewer',
          action: mode === 'move' ? 'LOCK_BOX_MOVED' : 'LOCK_BOX_RESIZED',
          detail: `${mode === 'move' ? 'Moved' : 'Resized'} "${label}".`
        }
      })) as any;
      if (saved?.record) {
        setState((prev) => (prev && prev.issueKey === issueKey ? { ...prev, record: saved.record } : prev));
      }
    } catch (err: any) {
      lastEvalSig.current = '';
      setState((prev) =>
        prev && prev.issueKey === issueKey
          ? { ...prev, record: { ...prev.record, freezeZones: prevZones } }
          : prev
      );
      showToast(`Could not save the Lock Box: ${err?.message || err}`, 'error');
    }
  };

  /**
   * Starts a move (drag the box body) or a resize (drag the bottom-right handle) in Inspect mode.
   * Window-level listeners keep tracking even if the pointer leaves the box. A 3px dead zone keeps
   * a plain click as "select only", so nothing is saved unless the box really changed.
   * stopPropagation() stops the viewport from starting a canvas pan at the same time.
   */
  const startBoxEdit = (e: React.MouseEvent, zone: FreezeZone, mode: 'move' | 'resize') => {
    if (e.button !== 0 || tool !== 'pan') return;
    e.preventDefault();
    e.stopPropagation();
    if (selectedZoneId !== zone.id) focusZone(zone.id);

    // The frame rect already includes zoom/pan, so pixel deltas convert straight to % deltas.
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
              // Keep the whole box inside the proof (0..100%).
              xPct: round2(clamp(orig.xPct + dx, 0, 100 - orig.wPct)),
              yPct: round2(clamp(orig.yPct + dy, 0, 100 - orig.hPct))
            }
          : {
              ...orig,
              // The top-left corner stays fixed; the bottom-right corner follows the pointer.
              wPct: round2(clamp(orig.wPct + dx, MIN_BOX_PCT, 100 - orig.xPct)),
              hPct: round2(clamp(orig.hPct + dy, MIN_BOX_PCT, 100 - orig.yPct))
            };
      setLiveBox({ id: zone.id, ...next });
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      const changed =
        next.xPct !== orig.xPct || next.yPct !== orig.yPct || next.wPct !== orig.wPct || next.hPct !== orig.hPct;
      if (!moved || !changed) {
        setLiveBox(null);
        return;
      }
      void commitZoneGeometry(zone.id, next, mode);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const confirmNewPin = async () => {
    if (!state || !pendingPin) return;
    const newPin: ProofPin = {
      id: `pin-${Date.now()}`,
      attachmentId: activeId,
      xPct: pendingPin.xPct,
      yPct: pendingPin.yPct,
      severity: pinSeverity,
      author: 'Reviewer',
      authorType: 'human',
      title: pinTitle.trim() || 'Review Note',
      text: pinText.trim() || 'Please check this region.',
      resolved: false,
      createdAt: new Date().toISOString(),
      replies: []
    };
    const nextPins = [...(state.record.pins || []), newPin];
    setPendingPin(null);
    setTool('pan');
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      pins: nextPins
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
      focusPin(newPin.id);
      showToast('Pin added to the proof.', 'success');
    }
  };

  const togglePinResolved = async (pinId: string) => {
    if (!state) return;
    const nextPins = (state.record.pins || []).map((p) =>
      p.id === pinId ? { ...p, resolved: !p.resolved } : p
    );
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      pins: nextPins
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
    }
  };

  const deletePin = async (pinId: string) => {
    if (!state) return;
    const nextPins = (state.record.pins || []).filter((p) => p.id !== pinId);
    if (selectedPinId === pinId) setSelectedPinId(null);
    const saved = (await invoke('saveProofMutations', {
      issueKey: state.issueKey,
      pins: nextPins
    })) as any;
    if (saved?.record) {
      setState((prev) => (prev ? { ...prev, record: saved.record } : prev));
    }
  };

  const handleAddPinReply = async (pinId: string) => {
    if (!state) return;
    const text = (replyDrafts[pinId] || '').trim();
    if (!text) return;
    setSubmittingReplyFor(pinId);
    try {
      const res = (await invoke('addPinReply', {
        issueKey: state.issueKey,
        pinId,
        text
      })) as { ok: boolean; record?: any };
      if (res?.record) {
        setState((prev) => (prev ? { ...prev, record: res.record } : prev));
        setReplyDrafts((prev) => ({ ...prev, [pinId]: '' }));
        showToast('Reply added.', 'success');
      }
    } catch (err: any) {
      showToast(`Reply failed: ${err?.message || err}`, 'error');
    } finally {
      setSubmittingReplyFor(null);
    }
  };

  const handleCreateLinkedTaskForPin = async (pin: ProofPin) => {
    if (!state) return;
    const keyTag = `pin:${pin.id}`;
    setCreatingTaskFor(keyTag);
    const summary = `Fix proof feedback: ${pin.title}`;
    const description = `Spawned from PROOFLOCK spatial pin on ${state.issueKey}.\n\nSeverity: ${pin.severity.toUpperCase()}\nAuthor: ${pin.author}\nNotes: ${pin.text}`;
    try {
      const res = (await invoke('createLinkedJiraTask', {
        issueKey: state.issueKey,
        pinId: pin.id,
        summary,
        description
      })) as {
        ok: boolean;
        linkedIssueKey: string;
        linkedIssueStatus?: string;
        record?: any;
      };
      if (res?.ok && res.linkedIssueKey) {
        const linkedInfo: LinkedIssueInfo = {
          key: res.linkedIssueKey,
          summary,
          status: res.linkedIssueStatus || 'To Do'
        };
        setState((prev) =>
          prev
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
        showToast(`Created linked task ${res.linkedIssueKey}.`, 'success');
      }
    } catch (err: any) {
      showToast(`Create task failed: ${err?.message || err}`, 'error');
    } finally {
      setCreatingTaskFor(null);
    }
  };

  const handleCreateLinkedTaskForZone = async (zone: FreezeZone) => {
    if (!state) return;
    const keyTag = `zone:${zone.id}`;
    setCreatingTaskFor(keyTag);
    const summary = `Fix Freeze-Magnet violation: ${zone.label}`;
    const description = `PROOFLOCK detected ${zone.driftPct.toFixed(2)}% pixel drift (max tolerance ${zone.tolerancePct}%) inside Legal Freeze-Magnet "${zone.label}" (Owner: ${zone.owner}) on ${state.issueKey}.\n\nRestore approved baseline pixels and upload a compliant version to clear the Publish Gate.`;
    try {
      const res = (await invoke('createLinkedJiraTask', {
        issueKey: state.issueKey,
        freezeZoneId: zone.id,
        summary,
        description
      })) as {
        ok: boolean;
        linkedIssueKey: string;
        linkedIssueStatus?: string;
        record?: any;
      };
      if (res?.ok && res.linkedIssueKey) {
        const linkedInfo: LinkedIssueInfo = {
          key: res.linkedIssueKey,
          summary,
          status: res.linkedIssueStatus || 'To Do'
        };
        setState((prev) =>
          prev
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
        showToast(`Created linked fix ticket ${res.linkedIssueKey}.`, 'success');
      }
    } catch (err: any) {
      showToast(`Create fix ticket failed: ${err?.message || err}`, 'error');
    } finally {
      setCreatingTaskFor(null);
    }
  };

  /** Linked Jira issue chip: monospace key + status lozenge, Jira-style. */
  const renderLinkedBadge = (linkedKey?: string | null) => {
    if (!linkedKey) return null;
    const info = state?.linkedIssues?.[linkedKey];
    const statusText = info?.status || 'To Do';
    return (
      <span
        className="linked-chip"
        title={info?.summary ? `${linkedKey}: ${info.summary} (${statusText})` : `${linkedKey} · ${statusText}`}
      >
        <span className="linked-key">{linkedKey}</span>
        <Lozenge status={statusText} category={info?.statusCategory} />
      </span>
    );
  };

  const isFullPage =
    contextInfo?.moduleType === 'jira:globalPage' ||
    contextInfo?.moduleType === 'jira:projectPage';
  const shellClass = `studio-shell ${isFullPage ? 'full-page' : 'panel-mode'}`;
  const toastNode = toast && <Toast msg={toast.msg} tone={toast.tone} />;

  // ---------------------------------------------------------------------------
  // View 1: compact always-visible sidebar (jira:issueContext)
  // ---------------------------------------------------------------------------
  if (contextInfo?.moduleType === 'jira:issueContext' && state) {
    const rec = state.record;
    const g = rec?.gate;
    const atts = state.attachments || [];
    const hasV2 = atts.some((a) => a.filename === 'novacard_banner_v2_agency.png');
    const hasV3 = atts.some((a) => a.filename === 'novacard_banner_v3_fixed.png');
    const openPins = (rec?.pins || []).filter((p) => !p.resolved).length;
    return (
      <div className="sidebar">
        <div className="sidebar-head">
          <BrandMark compact />
          {g && <GateBadge allowed={g.allowed}>{g.allowed ? 'Cleared' : 'Blocked'}</GateBadge>}
        </div>

        <div className={`card ${g && !g.allowed ? 'is-danger' : ''}`}>
          <div className="card-title">{g?.summary || 'No proofs on this work item yet.'}</div>
          <div className="meta">
            {atts.length} proof{atts.length === 1 ? '' : 's'} · {rec?.freezeZones?.length || 0} Freeze-Magnet
            {(rec?.freezeZones?.length || 0) === 1 ? '' : 's'} · {openPins} open pin{openPins === 1 ? '' : 's'}
          </div>
        </div>

        {(rec?.freezeZones || []).length > 0 && (
          <div className="sidebar-list">
            {(rec?.freezeZones || []).map((z) => (
              <div key={z.id} className="sidebar-row">
                <span className={`zone-icon ${z.violated ? 'danger' : 'ok'}`}>
                  {z.violated ? <TriangleAlert size={13} strokeWidth={2} /> : <Lock size={13} strokeWidth={2} />}
                </span>
                <span className="sidebar-row-label">{z.label}</span>
                <span className={`drift ${z.violated ? 'danger' : ''}`}>{z.driftPct.toFixed(1)}%</span>
                {z.linkedIssueKey && <div className="sidebar-row-link">{renderLinkedBadge(z.linkedIssueKey)}</div>}
              </div>
            ))}
          </div>
        )}

        <div className="sidebar-actions">
          {atts.length === 0 ? (
            <Button fullWidth size="xs" onClick={handleSeedDemo} loading={Boolean(busyMsg)}>
              Seed golden demo
            </Button>
          ) : (
            <>
              <Button
                size="xs"
                variant="light"
                color="violet"
                leftSection={<Sparkles {...ICON} />}
                onClick={handleRunBrandAudit}
                disabled={Boolean(busyMsg)}
                style={{ flex: 1 }}
              >
                Rovo audit
              </Button>
              {hasV2 && !hasV3 && (
                <Button
                  size="xs"
                  variant="default"
                  leftSection={<Upload {...ICON} />}
                  onClick={handleUploadV3Fix}
                  disabled={Boolean(busyMsg)}
                  style={{ flex: 1 }}
                >
                  Upload v3 fix
                </Button>
              )}
            </>
          )}
        </div>
        {busyMsg && (
          <div className="meta busy-line">
            <Loader size={12} /> {busyMsg}
          </div>
        )}

        <p className="meta sidebar-help">
          Open the full canvas from <strong>Apps</strong> next to the issue title → <strong>PROOFLOCK Light-Table</strong>,
          or from <strong>Apps → PROOFLOCK Studio</strong> in the sidebar.
        </p>
        {toastNode}
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // View 2: Global / Project page campaign queue (opened outside an issue)
  // ---------------------------------------------------------------------------
  if (!selectedIssueKey) {
    return (
      <div className={shellClass}>
        <header className="topbar">
          <div className="topbar-left">
            <BrandMark />
            {resolvedProjectKey && (
              <>
                <span className="crumb-sep">/</span>
                <span className="issue-key">{resolvedProjectKey}</span>
              </>
            )}
          </div>
          <div className="topbar-right">
            <Button size="xs" onClick={handleSeedDemo} loading={Boolean(busyMsg)} leftSection={<Plus {...ICON} />}>
              Create demo proof
            </Button>
          </div>
        </header>

        {loading ? (
          <EmptyState icon={<Loader size="sm" />} title="Loading the proof queue…" />
        ) : projectItems.length > 0 ? (
          <main className="queue">
            <div className="queue-head">
              <h1 className="queue-title">Creative proof queue</h1>
              <p className="queue-sub">
                Open a work item to compare versions, inspect Legal Freeze-Magnets, and run a Rovo brand audit.
              </p>
            </div>
            <div className="queue-list" role="list">
              {projectItems.map((item) => {
                const open = () => {
                  setSelectedIssueKey(item.issueKey);
                  void loadIssueState(item.issueKey);
                };
                return (
                  <div key={item.issueKey} className="queue-row" role="listitem">
                    <div className="queue-main">
                      <div className="queue-line">
                        <span className="issue-key">{item.issueKey}</span>
                        <span className="queue-summary" title={item.summary}>
                          {item.summary}
                        </span>
                      </div>
                      <div className="meta">
                        <ImageIcon size={12} strokeWidth={1.75} /> {item.imageCount ?? 0} proof
                        {(item.imageCount ?? 0) === 1 ? '' : 's'}
                        {item.gate?.summary ? ` · ${item.gate.summary}` : ' · No proofs yet'}
                      </div>
                    </div>
                    <div className="queue-aside">
                      {item.status && <Lozenge status={item.status} />}
                      {item.gate && typeof item.gate.allowed === 'boolean' && (
                        <GateBadge allowed={item.gate.allowed}>{item.gate.allowed ? 'Cleared' : 'Blocked'}</GateBadge>
                      )}
                      <Button
                        size="xs"
                        variant="default"
                        rightSection={<ChevronRight {...ICON} />}
                        onClick={open}
                      >
                        Open
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </main>
        ) : (
          <EmptyState
            icon={<Layers size={20} strokeWidth={1.5} />}
            title="No creative proofs yet"
            action={
              <Button onClick={handleSeedDemo} loading={Boolean(busyMsg)}>
                Launch the NovaCard Pro demo
              </Button>
            }
          >
            Create a demo work item with a baseline banner, an agency edit, and two Legal Freeze-Magnets.
          </EmptyState>
        )}
        {toastNode}
      </div>
    );
  }

  if (loading) {
    return (
      <div className={shellClass}>
        <EmptyState icon={<Loader size="sm" />} title="Loading the Light-Table…" />
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // View 3: the Light-Table (issue panel / full page)
  // ---------------------------------------------------------------------------
  const attachments = state?.attachments || [];
  const record = state?.record;
  const gate = record?.gate;
  const baseUri = baselineId ? imgCache[baselineId] : null;
  const activeUri = activeId ? imgCache[activeId] : null;
  const activePdfPages = activeId ? pdfPageCounts[activeId] || 0 : 0;
  const basePdfPages = baselineId ? pdfPageCounts[baselineId] || 0 : 0;
  const totalPdfPages = Math.max(activePdfPages, basePdfPages);
  const hasDemoV2 = attachments.some((a) => a.filename === 'novacard_banner_v2_agency.png');
  const hasDemoV3 = attachments.some((a) => a.filename === 'novacard_banner_v3_fixed.png');
  const zoomed = zoom > 1;

  // The frame keeps its "fit" layout size; zoom and pan are a pure CSS transform.
  // --inv-zoom lets pins and tags counter-scale so they stay a constant on-screen size.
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

  const toolData = [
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
        <span className="seg-label" title="Draw a Legal Freeze-Magnet (L)">
          <SquareDashed {...ICON} />
          Lock box
        </span>
      )
    }
  ];

  const compareData = [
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

  return (
    <div className={shellClass}>
      {/* Top studio bar */}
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

          {/* Live Jira status + workflow transition menu */}
          {state?.status && (
            <span className="status-control">
              <Lozenge status={state.status} />
              {transitions.length > 0 && (
                <Menu position="bottom-start" shadow="md" width={220}>
                  <Menu.Target>
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="gray"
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
              data={toolData}
              aria-label="Canvas tool"
            />
          )}
          {attachments.length > 0 && <span className="vsep" />}
          {attachments.length > 0 && (
            <Button
              size="xs"
              variant="light"
              color="violet"
              leftSection={<Sparkles {...ICON} />}
              onClick={handleRunBrandAudit}
              disabled={Boolean(busyMsg)}
            >
              Rovo audit
            </Button>
          )}
          {hasDemoV2 && !hasDemoV3 && (
            <Button
              size="xs"
              variant="default"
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
                gate?.allowed
                  ? 'Preview the stamped certificate, then attach or download it'
                  : 'Clear all Freeze-Magnets and blocker pins first'
              }
              withArrow
            >
              {/* Wrapper span keeps the tooltip working while the button is disabled. */}
              <span>
                <Button
                  size="xs"
                  variant={gate?.allowed ? 'filled' : 'default'}
                  leftSection={<Award {...ICON} />}
                  onClick={handleExportCertificate}
                  disabled={Boolean(busyMsg) || !gate?.allowed}
                >
                  Export certificate
                </Button>
              </span>
            </Tooltip>
          )}
          <Button
            size="xs"
            variant="default"
            leftSection={<Plug {...ICON} />}
            onClick={() => setConnectOpen(true)}
            disabled={!state?.issueKey}
          >
            Connect tools
          </Button>
        </div>
      </header>

      {/* Publish Gate block banner after a refused Jira transition */}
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
              <Button onClick={handleSeedDemo} loading={Boolean(busyMsg)}>
                Seed the NovaCard Pro demo
              </Button>
              <Button variant="default" leftSection={<Plug {...ICON} />} onClick={() => setConnectOpen(true)}>
                Connect tools
              </Button>
            </div>
          }
        >
          Supports PNG, JPG, WebP, multi-page PDF (Google Docs / Word / Canva exports), and live Figma frames. Attach a
          proof to this work item, push a frame from Figma, or seed the demo: a v1 baseline, a v2 agency edit with a
          shrunken disclaimer, and two Legal Freeze-Magnets.
        </EmptyState>
      ) : (
        <div className="workspace">
          {/* Center Light-Table canvas */}
          <section className="stage">
            <div className="compare-bar">
              <div className="compare-left">
                <SegmentedControl
                  size="xs"
                  value={compareMode}
                  onChange={(v) => setCompareMode(v as CompareMode)}
                  data={compareData}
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

            {/* Mode strip: active tool explanation, or quiet shortcut hints in Inspect mode */}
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
                <span>Select a lock box to move or resize it</span>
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
                  <Kbd size="xs">P</Kbd> Pin <Kbd size="xs">L</Kbd> Lock box <Kbd size="xs">Esc</Kbd> Inspect
                </span>
              </div>
            ) : (
              <div className="mode-bar">
                {tool === 'pin' ? <MapPin {...ICON} /> : <SquareDashed {...ICON} />}
                <span className="mode-bar-text">
                  <strong>{tool === 'pin' ? 'Pin mode.' : 'Lock box mode.'}</strong>{' '}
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
                  onMouseMove={onCanvasMouseMove}
                  onMouseUp={onCanvasMouseUp}
                  onDoubleClick={onCanvasDoubleClick}
                >
                  {/* Base layer */}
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

                  {/* Legal Freeze-Magnets & spatial pins layer */}
                  <div className="overlay-layer">
                    {(record?.freezeZones || []).map((z) => {
                      const isSelected = selectedZoneId === z.id;
                      const isEditing = liveBox?.id === z.id;
                      // While dragging, draw the live geometry; otherwise the saved one.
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
                              : `${z.label}: ${z.driftPct.toFixed(1)}% drift (max ${z.tolerancePct}%)`
                          }
                          onMouseDown={(e) => startBoxEdit(e, z, 'move')}
                          onClick={(e) => {
                            if (tool === 'pan') e.stopPropagation();
                          }}
                          onDoubleClick={(e) => {
                            // A double-click on a Lock Box selects it; it must not drop a pin.
                            if (tool === 'pan') e.stopPropagation();
                          }}
                        >
                          <div className="freeze-tag">
                            {z.violated ? <TriangleAlert size={11} strokeWidth={2.25} /> : <Lock size={11} strokeWidth={2.25} />}
                            <span className="freeze-tag-label">{z.label}</span>
                            <span className="freeze-tag-num">{z.driftPct.toFixed(1)}%</span>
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

                    {/* Draft Lock Box while dragging */}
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

            {/* Version filmstrip */}
            <div className="filmstrip">
              <span className="filmstrip-label">Versions</span>
              {attachments.map((att) => {
                const isActive = att.id === activeId;
                const isBase = att.id === baselineId;
                const attIsPdf = isPdfAttachment(att);
                const attPages = pdfPageCounts[att.id];
                return (
                  <div
                    key={att.id}
                    className={`version ${isActive ? 'active' : ''}`}
                    onClick={() => selectVersion(att.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void selectVersion(att.id);
                      }
                    }}
                  >
                    <span className="version-num">v{att.versionNumber}</span>
                    <div className="version-text">
                      <span className="version-name" title={att.filename}>
                        {att.filename}
                      </span>
                      <span className="version-meta">
                        {isBase ? 'Baseline' : isActive ? 'Viewing' : attIsPdf ? 'PDF' : 'Image'}
                        {attIsPdf && attPages ? ` · ${attPages} pages` : ''}
                      </span>
                    </div>
                    {isBase ? (
                      <span className="tag-neutral">Base</span>
                    ) : (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="gray"
                        onClick={(e) => {
                          e.stopPropagation();
                          void setAsBaseline(att.id);
                        }}
                      >
                        Set base
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Inspector */}
          <aside className="inspector">
            <section className="inspector-section">
              <h3 className="section-title">Publish gate</h3>
              <div className={`card gate-card ${gate?.allowed ? 'is-ok' : 'is-danger'}`}>
                <span className={`zone-icon ${gate?.allowed ? 'ok' : 'danger'}`}>
                  {gate?.allowed ? <ShieldCheck size={15} strokeWidth={1.75} /> : <ShieldAlert size={15} strokeWidth={1.75} />}
                </span>
                <div>
                  <div className="card-title">{gate?.allowed ? 'Ready to publish' : 'Transition blocked'}</div>
                  <div className="meta">{gate?.summary}</div>
                </div>
              </div>
            </section>

            <section className="inspector-section">
              <h3 className="section-title">
                <span>
                  Freeze-Magnets <span className="count">{record?.freezeZones?.length || 0}</span>
                </span>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<Plus size={12} strokeWidth={2} />}
                  onClick={() => setTool('lockbox')}
                >
                  Draw
                </Button>
              </h3>
              {(record?.freezeZones || []).length === 0 ? (
                <p className="meta">
                  Choose <strong>Lock box</strong> (or press <Kbd size="xs">L</Kbd>) and drag over a disclaimer, price,
                  or logo to lock its pixels.
                </p>
              ) : (
                (record?.freezeZones || []).map((z) => {
                  const isSelected = selectedZoneId === z.id;
                  const isCreating = creatingTaskFor === `zone:${z.id}`;
                  return (
                    <div
                      key={z.id}
                      ref={(el) => {
                        zoneCardRefs.current[z.id] = el;
                      }}
                      className={`card clickable ${z.violated ? 'is-danger' : ''} ${isSelected ? 'selected' : ''}`}
                      onClick={() => focusZone(z.id)}
                    >
                      <div className="card-row">
                        <span className={`zone-icon ${z.violated ? 'danger' : 'ok'}`}>
                          {z.violated ? <TriangleAlert size={13} strokeWidth={2} /> : <Lock size={13} strokeWidth={2} />}
                        </span>
                        <span className="card-title grow">{z.label}</span>
                        <Tooltip label="Remove lock box" withArrow>
                          <ActionIcon
                            variant="subtle"
                            color="gray"
                            size="sm"
                            aria-label="Remove lock box"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteLockBox(z.id);
                            }}
                          >
                            <Trash2 size={13} strokeWidth={1.75} />
                          </ActionIcon>
                        </Tooltip>
                      </div>
                      <div className="meta">
                        Drift <span className={`num ${z.violated ? 'danger' : ''}`}>{z.driftPct.toFixed(2)}%</span> of{' '}
                        {z.tolerancePct}% allowed · {z.owner}
                      </div>
                      {z.linkedIssueKey && <div className="card-foot">{renderLinkedBadge(z.linkedIssueKey)}</div>}
                      {z.violated && !z.linkedIssueKey && (
                        <div className="card-foot">
                          <Button
                            size="compact-xs"
                            variant="light"
                            color="red"
                            loading={isCreating}
                            leftSection={<Plus size={12} strokeWidth={2} />}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCreateLinkedTaskForZone(z);
                            }}
                          >
                            Create fix ticket
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </section>

            <section className="inspector-section">
              <h3 className="section-title">
                <span>
                  Pins <span className="count">{record?.pins?.length || 0}</span>
                </span>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<Plus size={12} strokeWidth={2} />}
                  onClick={() => setTool('pin')}
                >
                  Pin
                </Button>
              </h3>
              {(record?.pins || []).length === 0 ? (
                <p className="meta">
                  Press <Kbd size="xs">P</Kbd>, double-click the proof, or run a Rovo audit to add findings.
                </p>
              ) : (
                (record?.pins || []).map((p, idx) => {
                  const isSelected = selectedPinId === p.id;
                  const replies = p.replies || [];
                  const draft = replyDrafts[p.id] || '';
                  const isReplying = submittingReplyFor === p.id;
                  const isCreating = creatingTaskFor === `pin:${p.id}`;
                  const isRovo = p.authorType === 'rovo';
                  return (
                    <div
                      key={p.id}
                      ref={(el) => {
                        pinCardRefs.current[p.id] = el;
                      }}
                      className={`card clickable ${isRovo ? 'is-rovo' : ''} ${
                        !p.resolved && p.severity === 'blocker' ? 'is-danger' : ''
                      } ${isSelected ? 'selected' : ''} ${p.resolved ? 'is-resolved' : ''}`}
                      onClick={() => focusPin(p.id)}
                    >
                      <div className="card-row">
                        <span className={`pin-dot ${isRovo ? 'rovo' : p.severity}`}>
                          {isRovo ? <Sparkles size={10} strokeWidth={2.25} /> : idx + 1}
                        </span>
                        <span className="card-title grow">{p.title}</span>
                        <Tooltip label={p.resolved ? 'Reopen' : 'Resolve'} withArrow>
                          <ActionIcon
                            variant="subtle"
                            color={p.resolved ? 'teal' : 'gray'}
                            size="sm"
                            aria-label={p.resolved ? 'Reopen pin' : 'Resolve pin'}
                            onClick={(e) => {
                              e.stopPropagation();
                              void togglePinResolved(p.id);
                            }}
                          >
                            <CircleCheck size={14} strokeWidth={1.75} />
                          </ActionIcon>
                        </Tooltip>
                        <Tooltip label="Delete pin" withArrow>
                          <ActionIcon
                            variant="subtle"
                            color="gray"
                            size="sm"
                            aria-label="Delete pin"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deletePin(p.id);
                            }}
                          >
                            <Trash2 size={13} strokeWidth={1.75} />
                          </ActionIcon>
                        </Tooltip>
                      </div>
                      <div className="card-text">{p.text}</div>
                      <div className="meta card-tags">
                        {isRovo ? (
                          <span className="sev rovo">Rovo</span>
                        ) : (
                          <span className={`sev ${p.severity}`}>{SEVERITY_LABEL[p.severity]}</span>
                        )}
                        <span>{p.author}</span>
                        {replies.length > 0 && (
                          <span>
                            · {replies.length} repl{replies.length === 1 ? 'y' : 'ies'}
                          </span>
                        )}
                        {p.resolved && <span>· Resolved</span>}
                      </div>

                      {p.linkedIssueKey && <div className="card-foot">{renderLinkedBadge(p.linkedIssueKey)}</div>}

                      {/* Thread drawer (opens when the pin is selected) */}
                      {isSelected ? (
                        <div className="thread" onClick={(e) => e.stopPropagation()}>
                          {!p.linkedIssueKey && (
                            <div>
                              <Button
                                size="compact-xs"
                                variant="default"
                                loading={isCreating}
                                leftSection={<Plus size={12} strokeWidth={2} />}
                                onClick={() => void handleCreateLinkedTaskForPin(p)}
                              >
                                Create Jira task
                              </Button>
                            </div>
                          )}

                          {replies.length > 0 ? (
                            replies.map((r) => (
                              <div key={r.id} className="reply">
                                <div className="reply-meta">
                                  <strong>{r.author}</strong>
                                  <span>{formatShortTime(r.createdAt)}</span>
                                </div>
                                <div>{r.text}</div>
                              </div>
                            ))
                          ) : (
                            <div className="meta">No replies yet.</div>
                          )}

                          <form
                            className="reply-form"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleAddPinReply(p.id);
                            }}
                          >
                            <TextInput
                              size="xs"
                              placeholder="Write a reply…"
                              value={draft}
                              disabled={isReplying}
                              onChange={(e) => {
                                const value = e.currentTarget.value;
                                setReplyDrafts((prev) => ({ ...prev, [p.id]: value }));
                              }}
                              style={{ flex: 1, minWidth: 0 }}
                            />
                            <Button type="submit" size="xs" loading={isReplying} disabled={!draft.trim()}>
                              Reply
                            </Button>
                          </form>
                        </div>
                      ) : (
                        <div className="card-foot">
                          {!p.linkedIssueKey && (
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              color="gray"
                              loading={isCreating}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleCreateLinkedTaskForPin(p);
                              }}
                            >
                              Create Jira task
                            </Button>
                          )}
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            color="gray"
                            onClick={(e) => {
                              e.stopPropagation();
                              focusPin(p.id);
                            }}
                          >
                            {replies.length > 0 ? `Thread (${replies.length})` : 'Reply'}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </section>

            {(record?.auditLog || []).length > 0 && (
              <section className="inspector-section">
                <h3 className="section-title">Audit trail</h3>
                <ol className="audit">
                  {(record?.auditLog || []).slice(0, 6).map((a, i) => (
                    <li key={i}>
                      <span className="audit-action">{a.action}</span>
                      <span className="meta">
                        {a.actor} · {a.detail}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            )}
          </aside>
        </div>
      )}

      {/* Modal: name a new Lock Box */}
      <Modal
        opened={Boolean(pendingBox)}
        onClose={() => setPendingBox(null)}
        title={
          <span className="modal-title">
            <SquareDashed size={16} strokeWidth={1.75} />
            New Legal Freeze-Magnet
          </span>
        }
        size={400}
        centered
        radius="lg"
        classNames={{ content: 'studio-modal', header: 'studio-modal-header', body: 'studio-modal-body' }}
      >
        <div className="modal-stack">
          <p className="meta">A pixel change above 1.5% inside this box on any later version blocks publishing.</p>
          <TextInput
            data-autofocus
            label="Label"
            placeholder="e.g. FDIC disclaimer or $59/mo price badge"
            value={boxLabel}
            onChange={(e) => setBoxLabel(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void confirmNewLockBox();
              }
            }}
          />
          <div className="modal-actions">
            <Button variant="default" onClick={() => setPendingBox(null)}>
              Cancel
            </Button>
            <Button leftSection={<Lock {...ICON} />} onClick={confirmNewLockBox}>
              Lock region
            </Button>
          </div>
        </div>
      </Modal>

      {/* Modal: new spatial pin */}
      <Modal
        opened={Boolean(pendingPin)}
        onClose={() => setPendingPin(null)}
        title={
          <span className="modal-title">
            <MapPin size={16} strokeWidth={1.75} />
            New pin
          </span>
        }
        size={420}
        centered
        radius="lg"
        classNames={{ content: 'studio-modal', header: 'studio-modal-header', body: 'studio-modal-body' }}
      >
        <div className="modal-stack">
          <TextInput
            data-autofocus
            label="Title"
            placeholder="e.g. Fix CTA contrast"
            value={pinTitle}
            onChange={(e) => setPinTitle(e.currentTarget.value)}
          />
          <Textarea
            label="Comment"
            placeholder="What needs to change?"
            autosize
            minRows={3}
            value={pinText}
            onChange={(e) => setPinText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void confirmNewPin();
              }
            }}
          />
          <div>
            <span className="field-label">Severity</span>
            <SegmentedControl
              fullWidth
              size="xs"
              value={pinSeverity}
              onChange={(v) => setPinSeverity(v as PinSeverity)}
              data={[
                { value: 'info', label: 'Info' },
                { value: 'change', label: 'Change' },
                { value: 'blocker', label: 'Blocker' }
              ]}
            />
            <p className="meta">
              {pinSeverity === 'blocker'
                ? 'Blocker pins block the Publish Gate until resolved.'
                : pinSeverity === 'change'
                  ? 'Requests a change. Does not block publishing.'
                  : 'A note for the team. Does not block publishing.'}
            </p>
          </div>
          <div className="modal-actions">
            <Button variant="default" onClick={() => setPendingPin(null)}>
              Cancel
            </Button>
            <Button onClick={confirmNewPin}>Save pin</Button>
          </div>
        </div>
      </Modal>

      {/* Modal: Approved Proof Certificate preview with Attach / Download */}
      <Modal
        opened={Boolean(certPreview)}
        onClose={() => {
          if (!attachingCert) setCertPreview(null);
        }}
        title={
          <span className="modal-title">
            <Award size={16} strokeWidth={1.75} />
            Approved proof certificate
            {certPreview && <span className="modal-title-meta">{certPreview.issueKey}</span>}
          </span>
        }
        size={720}
        centered
        radius="lg"
        classNames={{ content: 'studio-modal', header: 'studio-modal-header', body: 'studio-modal-body' }}
      >
        {certPreview && (
          <div className="modal-stack">
            <img src={certPreview.dataUri} alt={`ProofLock certificate for ${certPreview.issueKey}`} className="cert-preview" />
            <dl className="cert-meta">
              <div>
                <dt>Work item</dt>
                <dd>{certPreview.issueKey}</dd>
              </div>
              <div>
                <dt>Verified Freeze-Magnets</dt>
                <dd>{certPreview.verifiedCount}</dd>
              </div>
              <div>
                <dt>Timestamp</dt>
                <dd>{certPreview.timestamp}</dd>
              </div>
            </dl>
            <div className="modal-actions">
              <Button
                variant="default"
                leftSection={<Download {...ICON} />}
                onClick={handleDownloadCertificate}
                disabled={attachingCert}
              >
                Download PNG
              </Button>
              <Button
                data-autofocus
                leftSection={<Paperclip {...ICON} />}
                loading={attachingCert}
                onClick={handleAttachCertificate}
              >
                Attach to Jira issue
              </Button>
            </div>
            {/*
              Jira hosts this UI in a sandboxed iframe, and some browsers block <a download>
              there with no visible error. This note tells users how to get the file anyway,
              so a blocked download never looks like a silent failure.
            */}
            <p className="panel-note" style={{ textAlign: 'right' }}>
              If Jira's iframe blocks direct downloads, right-click the preview image to save or use Attach to Jira issue.
            </p>
          </div>
        )}
      </Modal>

      {/* Connect Tools modal. Keyed by issue so credentials never leak across work items. */}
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
