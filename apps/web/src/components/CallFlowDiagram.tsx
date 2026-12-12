import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { applyNodeChanges, Background, BaseEdge, Controls, type Edge, getBezierPath, getNodesBounds, getViewportForBounds, Handle, MarkerType, MiniMap, type EdgeProps, type Node, type NodeProps, Panel, Position, ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import dagre from 'dagre';
import { toPng } from 'html-to-image';
import { jsPDF } from 'jspdf';
import { Button, Text, Tooltip, tokens, makeStyles, mergeClasses, shorthands } from '@fluentui/react-components';
import { ArrowDownloadRegular, ArrowDownRegular, ArrowRightRegular } from '@fluentui/react-icons';
import { callFlowSummary, callQueueAgentCount, type DocumentBrandingView, type CallFlowBranch, type CallFlowGraph, type CallFlowNode, type CallFlowNodeKind, type CallFlowSummary } from '@tvmf/shared';
import { api } from '../api';
import { useAuth } from '../auth';
import { useGroupNames } from '../hooks/useGroupNames';
import { MutedText } from './ui';

const useLocalStyles = makeStyles({
  flexColItemsFlexendGap4: { display: "flex", flexDirection: "column", alignItems: "flex-end", ...shorthands.gap('4px') },
  flexGap6: { display: "flex", ...shorthands.gap('6px') },
  flexGap4: { display: "flex", ...shorthands.gap('4px') },
  // contain: a greeting (or a warning, below) wraps to the box's width rather than widening a box that has detail lines
  mt2: { fontSize: '10px', opacity: 0.7, marginTop: '2px', contain: 'inline-size' },
  inlineblockMt4ColoredFilledPad1px7: { display: "inline-block", marginTop: '4px', fontSize: '9px', fontWeight: 600, letterSpacing: '0.3px', textTransform: "uppercase", color: "#166534", backgroundColor: "#DCFCE7", ...shorthands.border("1px", "solid", "#86EFAC"), ...shorthands.borderRadius("999px"), ...shorthands.padding("1px", "7px") },
  agentsTitle: { fontSize: '11px', fontWeight: 700, color: '#047857', marginBottom: '2px' },
  agentGroup: { marginTop: '6px', paddingTop: '4px', borderTop: '1px dashed #86EFAC' },
  agentGroupName: { fontSize: '10px', fontWeight: 700, color: '#047857' },
  warning: { contain: 'inline-size', marginTop: '6px', fontSize: '10px', lineHeight: '13px', textAlign: 'left', color: '#7C2D12', backgroundColor: '#FEF3C7', ...shorthands.border('1px', 'solid', '#F59E0B'), ...shorthands.borderRadius('4px'), ...shorthands.padding('3px', '6px') },
  gridGap8: { display: "grid", ...shorthands.gap('8px') },
  w120H80: { width: '120px', height: '80px' },
  flexWrapItemsCenterGap14: { display: "flex", ...shorthands.gap('14px'), flexWrap: "wrap", alignItems: "center" },
  detail: { fontSize: '10px', color: '#374151', marginTop: '2px', lineHeight: '14px' },
  flexItemsCenterGap4: { display: "flex", alignItems: "center", ...shorthands.gap('4px') },
  plus: {
    marginTop: '6px',
    fontSize: '11px',
    fontWeight: 600,
    fontFamily: 'inherit',
    cursor: 'pointer',
    color: '#4657D2',
    backgroundColor: '#FFFFFF',
    ...shorthands.border('1px', 'dashed', '#4657D2'),
    ...shorthands.borderRadius('999px'),
    ...shorthands.padding('2px', '10px'),
    ':hover': { backgroundColor: '#EEF2FF' },
    ':focus-visible': { outlineStyle: 'solid', outlineWidth: '2px', outlineColor: '#4657D2' },
  },
});


type Direction = 'LR' | 'TB';

const NODE_WIDTH = 200;
/**
 * A box with detail lines (a resource account and its number, opening hours, holiday dates) grows to fit its longest line, up to this width,
 * so "Resource account: …" and "Number: …" each stay on one line. Only past this does a line wrap. The layout and the PDF use measured sizes.
 */
const NODE_MAX_WIDTH = 420;
/** Only until a box has been drawn and measured: the layout uses each box's real size (see FlowCanvas). */
const NODE_HEIGHT = 52;
/** The space between a call queue and the box of its agents (under it in landscape, beside it in portrait). */
const AGENTS_GAP = 26;
/** A call queue that has an agents box: people added one by one, or groups. */
const hasAgentsBox = (n: CallFlowNode) => !!n.agents?.length || !!n.agentGroups?.length;

const KIND_STYLE: Record<CallFlowNodeKind, { bg: string; border: string; icon: string; label: string }> = {
  auto_attendant: { bg: '#EEF2FF', border: '#4657D2', icon: '☎️', label: 'Auto attendant' },
  call_queue: { bg: '#F3E8FF', border: '#7C3AED', icon: '👥', label: 'Call queue' },
  person: { bg: '#ECFDF5', border: '#059669', icon: '🧑', label: 'Person' },
  external_number: { bg: '#F3F4F6', border: '#6B7280', icon: '📞', label: 'External number' },
  voicemail: { bg: '#FFF7ED', border: '#EA580C', icon: '📼', label: 'Voicemail' },
  shared_voicemail: { bg: '#FFF7ED', border: '#EA580C', icon: '📼', label: 'Shared voicemail' },
  operator: { bg: '#ECFEFF', border: '#0891B2', icon: '🎧', label: 'Operator' },
  announcement: { bg: '#F0F9FF', border: '#0284C7', icon: '📢', label: 'Announcement' },
  disconnect: { bg: '#FEF2F2', border: '#DC2626', icon: '⛔', label: 'Disconnect' },
};

const BRANCH_STYLE: Record<CallFlowBranch, { color: string; dash?: string; label: string }> = {
  business_hours: { color: '#4657D2', label: 'Business hours' },
  after_hours: { color: '#EA580C', dash: '5,3', label: 'After hours' },
  holiday: { color: '#7C3AED', dash: '2,3', label: 'Holiday' },
  operator: { color: '#0891B2', label: 'Operator' },
  overflow: { color: '#DC2626', dash: '5,3', label: 'Overflow' },
  timeout: { color: '#DC2626', dash: '5,3', label: 'Timeout' },
  no_agent: { color: '#DC2626', dash: '5,3', label: 'No agents' },
};
/** The arrow from a call queue down to its agents: the queue offers its calls to them. */
const AGENTS_COLOR = '#059669';
const agentsBoxId = (queueId: string) => `${queueId}::agents`;

/** What an edge's label says (kept in one place so layout reserves exactly the room the drawn label needs). */
const edgeLabelText = (e: { label: string; branchLabel?: string }) => (e.branchLabel ? `${e.label} · ${e.branchLabel}` : e.label);

/** Rough size of an edge label as drawn (11px bold text plus its padding), so dagre can keep a clear gap for it between two boxes. */
const edgeLabelSize = (text: string) => ({ width: Math.ceil(text.length * 6.6) + 20, height: 24 });

type Size = { w: number; h: number };
type Point = { x: number; y: number };
type Route = { points: Point[]; label: Point };

/**
 * Where every box goes, from the boxes' MEASURED sizes (dagre only computes positions; xyflow draws). A call queue with agents takes a slot big
 * enough for the queue and its agents' box, so nothing else is placed where the agents are: in landscape the agents are under the queue (its
 * lines leave from its right), in portrait beside it on the left (its lines leave from the bottom, so they don't have to find a way round the
 * agents - a long list of group members made them cross it). The first box (the front door) is then centred across the diagram: vertically in
 * landscape, horizontally in portrait.
 */
function arrange(graph: CallFlowGraph, direction: Direction, size: (id: string) => Size) {
  const g = new dagre.graphlib.Graph();
  // With edge labels dagre puts each label in a rank of its own between the two boxes and halves ranksep, so this is the room either side of it.
  g.setGraph({ rankdir: direction, nodesep: 18, ranksep: 48, edgesep: 12 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) {
    const own = size(n.id);
    const agents = hasAgentsBox(n) ? size(agentsBoxId(n.id)) : null;
    g.setNode(
      n.id,
      !agents
        ? { width: own.w, height: own.h }
        : direction === 'TB'
          ? { width: agents.w + AGENTS_GAP + own.w, height: Math.max(own.h, agents.h) }
          : { width: Math.max(own.w, agents.w), height: own.h + AGENTS_GAP + agents.h },
    );
  }
  // The label's size is passed in so the layout keeps that space free: without it a label is drawn wherever the line's middle falls, often behind a box.
  // An auto attendant's holiday, business hours and after hours boxes are kept on the row straight after it (a heavy line is kept short), not
  // pulled further down towards where their calls end up.
  const scheduleLine = (e: { source: string; branch: CallFlowBranch }) => (e.branch === 'holiday' || e.branch === 'business_hours' || e.branch === 'after_hours') && /^(aa|app):[^:]+$/.test(e.source);
  for (const e of graph.edges) g.setEdge(e.source, e.target, { ...edgeLabelSize(edgeLabelText(e)), labelpos: 'c', weight: scheduleLine(e) ? 20 : 1 });
  dagre.layout(g);

  // dagre centres each box on its row; in portrait a row is then ragged (a queue with its agents is tall), so every box in a row starts at the
  // top of the row's tallest one instead.
  const rowTop = new Map<number, number>();
  if (direction === 'TB') {
    for (const n of graph.nodes) {
      const slot = g.node(n.id);
      const row = Math.round(slot.y);
      rowTop.set(row, Math.min(rowTop.get(row) ?? Infinity, slot.y - slot.height / 2));
    }
  }
  const positions = new Map<string, { x: number; y: number }>();
  /** How far a queue with an agents box is drawn from its slot's middle, which is where dagre planned its lines to: right in portrait, up in landscape. */
  const queueShift = new Map<string, Point>();
  for (const n of graph.nodes) {
    const slot = g.node(n.id);
    const own = size(n.id);
    const top = rowTop.get(Math.round(slot.y)) ?? slot.y - slot.height / 2;
    if (hasAgentsBox(n) && direction === 'TB') {
      const agents = size(agentsBoxId(n.id));
      const left = slot.x - slot.width / 2;
      positions.set(agentsBoxId(n.id), { x: left, y: top });
      positions.set(n.id, { x: left + agents.w + AGENTS_GAP, y: top });
      queueShift.set(n.id, { x: left + agents.w + AGENTS_GAP + own.w / 2 - slot.x, y: 0 });
    } else {
      positions.set(n.id, { x: slot.x - own.w / 2, y: top });
      if (hasAgentsBox(n)) {
        positions.set(agentsBoxId(n.id), { x: slot.x - size(agentsBoxId(n.id)).w / 2, y: top + own.h + AGENTS_GAP });
        queueShift.set(n.id, { x: 0, y: top + own.h / 2 - slot.y });
      }
    }
  }
  // Each line's route as dagre planned it: the bends between the two boxes (round other boxes, through the gap kept for its label) and the label's
  // place on it. The line is drawn through these points, so its label sits on it.
  const routes = new Map<string, Route>();
  for (const e of graph.edges) {
    const r = g.edge({ v: e.source, w: e.target }) as unknown as { x?: number; y?: number; points?: Point[] } | undefined;
    if (r && typeof r.x === 'number' && typeof r.y === 'number') routes.set(e.id, { points: (r.points ?? []).slice(1, -1), label: { x: r.x, y: r.y } });
  }
  // A queue with an agents box is not at its slot's middle (beside its agents in portrait, above them in landscape), but its lines were planned
  // to the middle: the bend next to it moves with it, so a line leaves from (or arrives at) the queue itself and runs clear of the agents, rather
  // than down through a long list of group members.
  for (const e of graph.edges) {
    const route = routes.get(e.id);
    if (!route?.points.length) continue;
    const into = queueShift.get(e.target);
    const last = route.points.length - 1;
    if (into) route.points[last] = { x: route.points[last]!.x + into.x, y: route.points[last]!.y + into.y };
    const from = queueShift.get(e.source);
    if (from) route.points[0] = { x: route.points[0]!.x + from.x, y: route.points[0]!.y + from.y };
  }

  // The front door in the middle of its column (landscape) or row (portrait), rather than level with the first of its branches.
  const root = graph.nodes[0];
  if (root && graph.nodes.length > 1) {
    const rootIds = new Set([root.id, agentsBoxId(root.id)]);
    let min = Infinity;
    let max = -Infinity;
    for (const [id, p] of positions) {
      if (rootIds.has(id)) continue;
      const s = size(id);
      min = Math.min(min, direction === 'LR' ? p.y : p.x);
      max = Math.max(max, direction === 'LR' ? p.y + s.h : p.x + s.w);
    }
    const slot = g.node(root.id);
    const shift = (min + max) / 2 - (direction === 'LR' ? slot.y : slot.x);
    if (Number.isFinite(shift)) {
      for (const id of rootIds) {
        const p = positions.get(id);
        if (p) positions.set(id, direction === 'LR' ? { x: p.x, y: p.y + shift } : { x: p.x + shift, y: p.y });
      }
      // its lines were routed from where it was: they are drawn as plain curves instead, with the label in the middle
      for (const e of graph.edges) if (e.source === root.id || e.target === root.id) routes.delete(e.id);
    }
  }
  return { positions, routes };
}

const HIDDEN_HANDLE = { opacity: 0, width: 1, height: 1, minWidth: 0, minHeight: 0, border: 0, background: 'transparent' } as const;

interface BoxData extends Record<string, unknown> {
  content: ReactNode;
  bg: string;
  border: string;
  inPos?: Position;
  outPos?: Position;
  /** A call queue with agents: the arrow to them leaves from the bottom (landscape) or the left (portrait). */
  down?: boolean;
  side?: boolean;
  /** The agents' box: the arrow from its queue arrives at the top (landscape) or the right (portrait). */
  top?: boolean;
  sideIn?: boolean;
  /** The box has detail lines: as wide as its longest line (NODE_WIDTH to NODE_MAX_WIDTH) rather than fixed at NODE_WIDTH. */
  wide?: boolean;
  /** Call Flows (preview) canvas: the box being edited, and whether a click opens its panel. */
  selected?: boolean;
  clickable?: boolean;
}

/**
 * One box. Its height comes from its text (nothing is cut off or spills out), and the layout is worked out from the measured size afterwards.
 * The handles are invisible: they only say where lines leave and arrive.
 */
function FlowBox({ data }: NodeProps) {
  const d = data as BoxData;
  return (
    <div
      style={{
        ...(d.wide ? { width: 'max-content', minWidth: NODE_WIDTH, maxWidth: NODE_MAX_WIDTH } : { width: NODE_WIDTH }),
        boxSizing: 'border-box',
        background: d.bg,
        border: `2px solid ${d.border}`,
        borderRadius: 8,
        padding: 8,
        fontSize: 12,
        lineHeight: '16px',
        color: '#242424',
        textAlign: 'center',
        whiteSpace: 'normal',
        overflowWrap: 'anywhere',
        cursor: d.clickable ? 'pointer' : undefined,
        boxShadow: d.selected ? `0 0 0 3px #FFFFFF, 0 0 0 6px ${d.border}` : undefined,
      }}
    >
      {d.inPos && <Handle type="target" id="in" position={d.inPos} style={HIDDEN_HANDLE} isConnectable={false} />}
      {d.top && <Handle type="target" id="top" position={Position.Top} style={HIDDEN_HANDLE} isConnectable={false} />}
      {d.sideIn && <Handle type="target" id="sideIn" position={Position.Right} style={HIDDEN_HANDLE} isConnectable={false} />}
      {d.content}
      {d.outPos && <Handle type="source" id="out" position={d.outPos} style={HIDDEN_HANDLE} isConnectable={false} />}
      {d.down && <Handle type="source" id="down" position={Position.Bottom} style={HIDDEN_HANDLE} isConnectable={false} />}
      {d.side && <Handle type="source" id="side" position={Position.Left} style={HIDDEN_HANDLE} isConnectable={false} />}
    </div>
  );
}

const NODE_TYPES = { box: FlowBox };

/** A line through every point: straight runs joined by small rounded corners, so it never bulges past a point (the label's point included). */
function smoothPath(pts: Point[]): string {
  let d = `M ${pts[0]!.x},${pts[0]!.y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!;
    const at = pts[i]!;
    const next = pts[i + 1]!;
    const lenIn = Math.hypot(at.x - prev.x, at.y - prev.y);
    const lenOut = Math.hypot(next.x - at.x, next.y - at.y);
    const r = Math.min(14, lenIn / 2, lenOut / 2);
    if (r < 1) {
      d += ` L ${at.x},${at.y}`;
      continue;
    }
    const a = { x: at.x - ((at.x - prev.x) / lenIn) * r, y: at.y - ((at.y - prev.y) / lenIn) * r };
    const b = { x: at.x + ((next.x - at.x) / lenOut) * r, y: at.y + ((next.y - at.y) / lenOut) * r };
    d += ` L ${a.x},${a.y} Q ${at.x},${at.y} ${b.x},${b.y}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d} L ${last.x},${last.y}`;
}

/** A short step out of (or into) a box in the direction its handle faces, so a line leaves and arrives square to the box. */
const stepFrom = (p: Point, side: Position, by = 14): Point =>
  side === Position.Right ? { x: p.x + by, y: p.y } : side === Position.Left ? { x: p.x - by, y: p.y } : side === Position.Bottom ? { x: p.x, y: p.y + by } : { x: p.x, y: p.y - by };

/**
 * A line with its label ON it. When the layout planned a route (the bends round other boxes and the gap kept for the label), the line is drawn
 * through it and the label sits at its planned place on it; otherwise (the front door's lines, a queue's arrow to its agents) a plain curve, labelled
 * in the middle.
 */
function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style, data }: EdgeProps) {
  const d = (data ?? {}) as { text?: string; color?: string; route?: Route };
  let path: string;
  let labelX: number;
  let labelY: number;
  if (d.route) {
    const source = { x: sourceX, y: sourceY };
    const target = { x: targetX, y: targetY };
    path = smoothPath([source, stepFrom(source, sourcePosition), ...d.route.points, stepFrom(target, targetPosition), target]);
    labelX = d.route.label.x;
    labelY = d.route.label.y;
  } else {
    [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  }
  return (
    <BaseEdge
      id={id}
      path={path}
      markerEnd={markerEnd}
      style={style}
      label={d.text}
      labelX={labelX}
      labelY={labelY}
      labelStyle={{ fontSize: 11, fontWeight: 600, fill: d.color }}
      labelShowBg
      labelBgStyle={{ fill: '#ffffff', fillOpacity: 1, stroke: d.color, strokeWidth: 0.75 }}
      labelBgPadding={[6, 3]}
      labelBgBorderRadius={4}
    />
  );
}

const EDGE_TYPES = { flow: FlowEdge };

function downloadDataUrl(dataUrl: string, filename: string) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/** A browser canvas gets unreliable (or refuses outright) past roughly this many pixels on a side, so the requested pixel ratio is capped to stay under it rather than requested unconditionally. */
const MAX_CAPTURE_DIM = 6000;
const EXPORT_PIXEL_RATIO = 3;

/**
 * Captures the whole diagram (not just what's currently visible/panned-to)
 * as a PNG data URL, sized to fit every node - the same technique xyflow's
 * own "download image" example uses. `pixelRatio` renders at that many
 * device pixels per CSS pixel (html-to-image's own option) - without it,
 * the raster is exactly the on-screen CSS size, which reads fine at a
 * glance but turns to mud the moment a viewer zooms in on the PNG/PDF, since
 * there's no extra pixel data to zoom into.
 *
 * getViewportForBounds's own `padding` argument is a RATIO, not pixels
 * (0.1 means 10% of the frame) - passing a pixel value like 48 there (as an
 * earlier version of this function did) is read as "pad by 4800%", which
 * shrinks the actual content to a sliver in the middle of a mostly-blank
 * frame. The margin here is added once, directly into `width`/`height`
 * before layout, so `getViewportForBounds` gets 0 - no second, mis-scaled
 * padding pass.
 */
type Shot = { dataUrl: string; width: number; height: number; boxes: { x: number; y: number; w: number; h: number }[] };

async function captureDiagramPng(nodes: Node[], root?: HTMLElement | null): Promise<Shot | null> {
  if (nodes.length === 0) return null;
  // `root`: the diagram to capture, when the page may hold more than one
  const viewportEl = (root ?? document).querySelector('.react-flow__viewport') as HTMLElement | null;
  if (!viewportEl) return null;
  const bounds = getNodesBounds(nodes);
  const margin = 48;
  const width = Math.max(400, Math.ceil(bounds.width) + margin * 2);
  const height = Math.max(300, Math.ceil(bounds.height) + margin * 2);
  const viewport = getViewportForBounds(bounds, width, height, 0.1, 2, 0);
  const pixelRatio = Math.max(1, Math.min(EXPORT_PIXEL_RATIO, MAX_CAPTURE_DIM / width, MAX_CAPTURE_DIM / height));
  const capture = toPng(viewportEl, {
    backgroundColor: '#ffffff',
    width,
    height,
    pixelRatio,
    // html-to-image otherwise scans every stylesheet on the page for
    // @font-face rules and fetches each one to embed - with none of this
    // diagram's text actually depending on a custom webfont, that fetch has
    // nothing useful to do and, if any of those requests never settles
    // (blocked by an extension, offline, CORS), the whole export hangs
    // forever with no error - skipping it removes the failure mode entirely.
    skipFonts: true,
    style: { width: `${width}px`, height: `${height}px`, transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})` },
  });
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Rendering the export timed out.')), 20000));
  const dataUrl = await Promise.race([capture, timeout]);
  // width/height here are the diagram's logical (CSS) size, not the PNG's
  // actual raster size (which is pixelRatio times larger) - a PDF page
  // built from these keeps the same physical page size while the image data
  // embedded in it carries the extra resolution, so zooming into the PDF
  // reveals real detail instead of just enlarging blur.
  // Where each box landed in the image (same units as width/height), so a split PDF can cut between boxes rather than through them.
  const boxes = nodes.map((n) => ({
    x: n.position.x * viewport.zoom + viewport.x,
    y: n.position.y * viewport.zoom + viewport.y,
    w: (n.measured?.width ?? NODE_WIDTH) * viewport.zoom,
    h: (n.measured?.height ?? NODE_HEIGHT) * viewport.zoom,
  }));
  return { dataUrl, width, height, boxes };
}

/** A4 in millimetres, the margin left round everything on a page, and the line kept at the top of a diagram page for its part number. */
const A4 = { short: 210, long: 297, margin: 10, header: 6 };
/** The smallest scale a diagram is printed at (mm per screen pixel): its 12px text then prints at about 7pt. Smaller than this, it is split across pages. */
const MIN_MM_PER_PX = 0.2;

/** The standard PDF fonts cannot draw the warning sign or emoji: they are left out of text written on the cover. */
const pdfText = (t: string) => t.replace(/[\u2600-\u27BF\u{1F000}-\u{1FAFF}\uFE0F]/gu, '').replace(/\s+/g, ' ').trim();

/**
 * Page 1: the cover - the numbers callers dial and their resource accounts, the business hours, the holidays with their dates, each queue and how
 * many agents it has (the record Microsoft's call flow design guidance asks for). The review warnings are left out: an export is for the customer.
 */
/** The branding a diagram PDF carries (docs/BRANDING.md): the customer's document branding, with its logo ready to draw. */
interface PdfBrand {
  name: string;
  voxshift: boolean;
  /** [r, g, b] */
  rgb: [number, number, number];
  logo: { dataUrl: string; format: 'PNG' | 'JPEG'; width: number; height: number } | null;
}
const VOXSHIFT_PDF_BRAND: PdfBrand = { name: 'Voxshift', voxshift: true, rgb: [70, 87, 210], logo: null };

/** The customer's document branding for a diagram PDF; Voxshift's when it can't be read. */
async function loadPdfBrand(tenantId: string | null): Promise<PdfBrand> {
  if (!tenantId) return VOXSHIFT_PDF_BRAND;
  try {
    const b = await api<DocumentBrandingView>(`/t/${tenantId}/document-branding`);
    const hex = b.accentColor.replace('#', '');
    const rgb: [number, number, number] = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
    let logo: PdfBrand['logo'] = null;
    if (b.logoUrl && b.logoSize) {
      const blob = await (await fetch(b.logoUrl)).blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(r.error);
        r.readAsDataURL(blob);
      });
      logo = { dataUrl, format: blob.type === 'image/png' ? 'PNG' : 'JPEG', width: b.logoSize.width, height: b.logoSize.height };
    }
    return { name: b.name, voxshift: b.source === 'voxshift', rgb, logo };
  } catch {
    return VOXSHIFT_PDF_BRAND;
  }
}

function addCover(pdf: jsPDF, title: string, summary: CallFlowSummary, brand: PdfBrand = VOXSHIFT_PDF_BRAND): void {
  const left = A4.margin + 2;
  const width = A4.short - 2 * left;
  let y = A4.margin + 8;
  const ensure = (h: number) => {
    if (y + h <= A4.long - A4.margin) return;
    pdf.addPage('a4', 'portrait');
    y = A4.margin + 6;
  };
  const write = (text: string, size: number, bold = false, gap = 1.5) => {
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(size);
    const lines = pdf.splitTextToSize(pdfText(text), width) as string[];
    const h = lines.length * size * 0.42;
    ensure(h);
    pdf.text(lines, left, y);
    y += h + gap;
  };
  const section = (heading: string, rows: string[], empty: string) => {
    y += 3;
    pdf.setTextColor(...brand.rgb);
    write(heading, 12, true, 2);
    pdf.setTextColor(36, 36, 36);
    if (rows.length === 0) write(empty, 9);
    for (const r of rows) write(r, 9, false, 1);
  };
  // The brand's logo (or its name) at the top, unless it is Voxshift's own.
  if (!brand.voxshift) {
    if (brand.logo) {
      const k = Math.min(50 / brand.logo.width, 16 / brand.logo.height);
      try {
        pdf.addImage(brand.logo.dataUrl, brand.logo.format, left, y - 4, brand.logo.width * k, brand.logo.height * k);
        y += brand.logo.height * k + 2;
      } catch {
        write(brand.name, 12, true, 2);
      }
    } else {
      pdf.setTextColor(...brand.rgb);
      write(brand.name, 12, true, 2);
      pdf.setTextColor(36, 36, 36);
    }
  }
  pdf.setTextColor(36, 36, 36);
  write(`Call flow: ${title}`, 16, true, 2);
  write(`${brand.voxshift ? 'Exported from Voxshift' : `Prepared by ${brand.name}`} on ${new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}. The diagram follows on the next page.`, 9);
  section('Phone numbers', summary.numbers.map((n) => `${n.name}: ${n.number || 'no number'}${n.resourceAccount ? `  (resource account ${n.resourceAccount})` : ''}`), 'No resource account with a phone number is recorded for this call flow.');
  section('Business hours', summary.hours.map((h) => `${h.name}: ${h.lines.join('; ')}`), 'No business hours are recorded.');
  section('Holidays', summary.holidays.map((h) => `${h.name} (${h.owner}): ${h.dates.length ? h.dates.join('; ') : 'no dates recorded'}`), 'No holidays.');
  section('Call queues', summary.queues.map((q) => `${q.name}: ${q.agents} agent${q.agents === 1 ? '' : 's'}${q.routing ? `  (${q.routing})` : ''}`), 'No call queues.');
  y += 3;
  write('How to read the diagram: Teams checks an auto attendant\'s holidays first (1), then its business hours (2); any other time is after hours (3). Each call queue offers its calls to the agents listed in the green box under it.', 8);
}

/**
 * Where to cut a diagram `total` long into pieces at most `tile` long: in a gap between boxes when there is one in the second half of the piece,
 * so a box is not split across two pages; otherwise at the full length.
 */
function cutPoints(total: number, tile: number, spans: [number, number][]): number[] {
  const out = [0];
  let start = 0;
  while (total - start > tile) {
    let cut = start + tile;
    for (let guard = 0; guard < spans.length; guard++) {
      const hit = spans.find(([a, b]) => cut > a && cut < b);
      if (!hit) break;
      cut = hit[0] - 6;
    }
    if (cut <= start + tile / 2) cut = start + tile;
    out.push(cut);
    start = cut;
  }
  out.push(total);
  return out;
}

/**
 * The diagram on A4 pages, portrait for the portrait layout and landscape for landscape. It fits on one page when its text can still be read there;
 * a bigger diagram is printed at a readable size and split across pages, each marked with its row and column.
 */
async function addDiagramPages(pdf: jsPDF, shot: Shot, portrait: boolean, title: string, brand: PdfBrand = VOXSHIFT_PDF_BRAND): Promise<void> {
  const pageW = portrait ? A4.short : A4.long;
  const pageH = portrait ? A4.long : A4.short;
  const availW = pageW - 2 * A4.margin;
  const availH = pageH - 2 * A4.margin - A4.header;
  const fit = Math.min(availW / shot.width, availH / shot.height);
  const header = (text: string) => {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(97, 97, 97);
    pdf.text(pdfText(brand.voxshift ? text : `${brand.name}  ·  ${text}`), A4.margin, A4.margin + 3);
    pdf.setTextColor(36, 36, 36);
  };
  if (fit >= MIN_MM_PER_PX) {
    pdf.addPage('a4', portrait ? 'portrait' : 'landscape');
    header(`Call flow: ${title}`);
    const w = shot.width * fit;
    pdf.addImage(shot.dataUrl, 'PNG', (pageW - w) / 2, A4.margin + A4.header, w, shot.height * fit, undefined, 'FAST');
    return;
  }
  // Split: as large as the page allows, but never below the readable scale.
  const scale = Math.max(MIN_MM_PER_PX, Math.min(availW / shot.width, availH / shot.height));
  const xs = cutPoints(shot.width, availW / scale, shot.boxes.map((b) => [b.x, b.x + b.w]));
  const ys = cutPoints(shot.height, availH / scale, shot.boxes.map((b) => [b.y, b.y + b.h]));
  const cols = xs.length - 1;
  const rows = ys.length - 1;
  const img = new Image();
  img.src = shot.dataUrl;
  await img.decode();
  const ratio = img.naturalWidth / shot.width; // the capture's pixel ratio
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const sw = xs[c + 1]! - xs[c]!;
      const sh = ys[r + 1]! - ys[r]!;
      canvas.width = Math.ceil(sw * ratio);
      canvas.height = Math.ceil(sh * ratio);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, xs[c]! * ratio, ys[r]! * ratio, sw * ratio, sh * ratio, 0, 0, canvas.width, canvas.height);
      pdf.addPage('a4', portrait ? 'portrait' : 'landscape');
      header(`Call flow: ${title}  -  part ${r * cols + c + 1} of ${rows * cols} (row ${r + 1} of ${rows}, column ${c + 1} of ${cols})`);
      pdf.addImage(canvas.toDataURL('image/png'), 'PNG', A4.margin, A4.margin + A4.header, sw * scale, sh * scale, undefined, 'FAST');
    }
  }
}

/**
 * Export-to-PNG/PDF buttons - a child of ReactFlow so useReactFlow can read the laid-out node positions/sizes. The PDF is A4: a cover page with
 * the key facts, then the diagram (see addDiagramPages). An export never carries the review warnings: `prepare` lays the diagram out without
 * them first, and the returned function puts them back.
 */
function ExportControls({ filename, title, direction, graph, prepare }: { filename: string; title: string; direction: Direction; graph: CallFlowGraph; prepare: () => Promise<() => void> }) {
  const ls = useLocalStyles();
  const { getNodes } = useReactFlow();
  const { activeTenantId } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runExport = async (kind: 'png' | 'pdf') => {
    setBusy(true);
    setError(null);
    let restore = () => {};
    try {
      restore = await prepare();
      const shot = await captureDiagramPng(getNodes());
      if (!shot) return;
      if (kind === 'png') {
        downloadDataUrl(shot.dataUrl, `${filename}.png`);
      } else {
        const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
        const brand = await loadPdfBrand(activeTenantId);
        addCover(pdf, title, callFlowSummary(graph), brand);
        await addDiagramPages(pdf, shot, direction === 'TB', title, brand);
        pdf.save(`${filename}.pdf`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed.');
    } finally {
      restore();
      setBusy(false);
    }
  };

  return (
    <Panel position="top-right">
      <div className={ls.flexColItemsFlexendGap4}>
        <div className={ls.flexGap6}>
          <Tooltip content="Export this diagram as a PNG image" relationship="label">
            <Button size="small" icon={<ArrowDownloadRegular />} disabled={busy} onClick={() => runExport('png')}>
              PNG
            </Button>
          </Tooltip>
          <Tooltip content={`Export as an A4 PDF: a cover page with the numbers, hours, holidays and queues, then the diagram (${direction === 'TB' ? 'portrait' : 'landscape'})`} relationship="label">
            <Button size="small" icon={<ArrowDownloadRegular />} disabled={busy} onClick={() => runExport('pdf')}>
              PDF
            </Button>
          </Tooltip>
        </div>
        {error && (
          <Text size={200} style={{ color: tokens.colorPaletteRedForeground1, background: tokens.colorPaletteRedBackground1, border: `1px solid ${tokens.colorPaletteRedBorder1}`, borderRadius: 4, padding: '2px 8px' }}>
            {error}
          </Text>
        )}
      </div>
    </Panel>
  );
}

/** Portrait (top to bottom) / landscape (left to right) layout toggle. */
function DirectionControls({ direction, onChange }: { direction: Direction; onChange: (d: Direction) => void }) {
  const ls = useLocalStyles();
  return (
    <Panel position="top-left">
      <div className={ls.flexGap4}>
        <Tooltip content="Portrait: top to bottom (fits an A4 portrait page)" relationship="label">
          <Button size="small" appearance={direction === 'TB' ? 'primary' : 'secondary'} icon={<ArrowDownRegular />} onClick={() => onChange('TB')} />
        </Tooltip>
        <Tooltip content="Landscape: left to right" relationship="label">
          <Button size="small" appearance={direction === 'LR' ? 'primary' : 'secondary'} icon={<ArrowRightRegular />} onClick={() => onChange('LR')} />
        </Tooltip>
      </div>
    </Panel>
  );
}

/** The boxes and lines, not yet placed: each box is drawn (hidden) first so its real size can be measured. */
/** Call Flows (preview): the canvas the flow is edited on. A click on a box opens its panel; a + offers what can follow it. */
export interface CallFlowEditing {
  selectedId?: string | null;
  plus?: Record<string, { label: string }>;
  onSelect: (id: string) => void;
  onPlus: (id: string) => void;
}

function buildElements(
  graph: CallFlowGraph,
  direction: Direction,
  ls: ReturnType<typeof useLocalStyles>,
  withWarnings: boolean,
  editing?: { selectedId?: string | null; plus?: Record<string, { label: string }>; onPlus: (id: string) => void },
): { nodes: Node[]; edges: Edge[] } {
  const inPos = direction === 'LR' ? Position.Left : Position.Top;
  const outPos = direction === 'LR' ? Position.Right : Position.Bottom;
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  for (const n of graph.nodes) {
    const style = KIND_STYLE[n.kind];
    const hasAgents = hasAgentsBox(n);
    const beside = hasAgents && direction === 'TB';
    nodes.push({
      id: n.id,
      type: 'box',
      position: { x: 0, y: 0 },
      style: { visibility: 'hidden' },
      data: {
        bg: style.bg,
        border: style.border,
        wide: !!n.details?.length,
        inPos,
        outPos,
        down: hasAgents && !beside,
        side: beside,
        selected: !!editing && editing.selectedId === n.id,
        clickable: !!editing,
        content: (
          <div>
            <div>
              {style.icon} {n.label}
            </div>
            {n.sublabel && <div className={ls.mt2}>{n.sublabel}</div>}
            {n.details?.map((d, i) => (
              <div key={i} className={ls.detail}>
                {d}
              </div>
            ))}
            {n.badge && <div className={ls.inlineblockMt4ColoredFilledPad1px7}>{n.badge}</div>}
            {withWarnings && n.warnings?.map((w, i) => (
              <div key={`w${i}`} className={ls.warning}>
                {w}
              </div>
            ))}
            {editing?.plus?.[n.id] && (
              <button
                type="button"
                className={mergeClasses('nodrag', 'nopan', ls.plus)}
                onClick={(e) => {
                  e.stopPropagation();
                  editing.onPlus(n.id);
                }}
              >
                + {editing.plus[n.id]!.label}
              </button>
            )}
          </div>
        ),
      } satisfies BoxData,
    });
    if (hasAgents) {
      const agents = n.agents ?? [];
      const groups = n.agentGroups ?? [];
      nodes.push({
        id: agentsBoxId(n.id),
        type: 'box',
        position: { x: 0, y: 0 },
        style: { visibility: 'hidden' },
        data: {
          bg: KIND_STYLE.person.bg,
          border: KIND_STYLE.person.border,
          top: !beside,
          sideIn: beside,
          wide: groups.length > 0,
          clickable: !!editing,
          content: (
            <div>
              <div className={ls.agentsTitle}>
                {KIND_STYLE.person.icon} Agents ({callQueueAgentCount(n)})
              </div>
              {agents.map((a, i) => (
                <div key={i} className={ls.detail}>
                  {a}
                </div>
              ))}
              {groups.map((g, i) => (
                <div key={`g${i}`} className={ls.agentGroup}>
                  <div className={ls.agentGroupName}>
                    Group: {g.name}
                    {g.members ? ` (${g.members.length})` : ''}
                  </div>
                  {g.members ? (
                    g.members.length ? (
                      g.members.map((m, j) => (
                        <div key={j} className={ls.detail}>
                          {m}
                        </div>
                      ))
                    ) : (
                      <div className={ls.detail}>No members</div>
                    )
                  ) : (
                    <div className={ls.mt2}>Members not read yet: connect Microsoft Graph on Discovery and run it again</div>
                  )}
                </div>
              ))}
            </div>
          ),
        } satisfies BoxData,
      });
      edges.push({
        id: `agents:${n.id}`,
        source: n.id,
        sourceHandle: beside ? 'side' : 'down',
        target: agentsBoxId(n.id),
        targetHandle: beside ? 'sideIn' : 'top',
        type: 'flow',
        hidden: true,
        data: { color: AGENTS_COLOR },
        style: { stroke: AGENTS_COLOR, strokeWidth: 1.5 },
        markerEnd: { type: MarkerType.ArrowClosed, color: AGENTS_COLOR },
      });
    }
  }
  for (const e of graph.edges) {
    const bs = BRANCH_STYLE[e.branch];
    edges.push({
      id: e.id,
      source: e.source,
      sourceHandle: 'out',
      target: e.target,
      targetHandle: 'in',
      type: 'flow',
      hidden: true,
      data: { text: edgeLabelText(e), color: bs.color },
      style: { stroke: bs.color, strokeWidth: 1.5, strokeDasharray: bs.dash },
      markerEnd: { type: MarkerType.ArrowClosed, color: bs.color },
    });
  }
  return { nodes, edges };
}

/**
 * Draws the boxes hidden, measures them once xyflow has, then places them (arrange) and shows them. Placing from the real sizes is what keeps
 * every word inside its box and no box on top of another: a size guessed from the length of the text was wrong as often as not.
 */
function FlowCanvas({
  graph,
  direction,
  onDirection,
  filename,
  title,
  showWarnings,
  onCapture,
  editing,
}: {
  graph: CallFlowGraph;
  direction: Direction;
  onDirection: (d: Direction) => void;
  filename: string;
  title: string;
  showWarnings: boolean;
  /** drawn only to be captured (CallFlowCapture): called with the picture once the diagram is placed */
  onCapture?: (shot: Shot | null, error?: string) => void;
  /** Call Flows (preview): the flow is edited on this canvas */
  editing?: CallFlowEditing;
}) {
  const ls = useLocalStyles();
  // While an export is being captured the warnings are left out (exports are for customers); the diagram is laid out again without them.
  const [exporting, setExporting] = useState(false);
  const withWarnings = showWarnings && !exporting;
  // the + handler through a ref, so a new callback each render doesn't redraw every box
  const onPlusRef = useRef(editing?.onPlus);
  onPlusRef.current = editing?.onPlus;
  const isEditing = !!editing;
  const selectedId = editing?.selectedId;
  const plus = editing?.plus;
  const base = useMemo(
    () => buildElements(graph, direction, ls, withWarnings, isEditing ? { selectedId, plus, onPlus: (id) => onPlusRef.current?.(id) } : undefined),
    [graph, direction, ls, withWarnings, isEditing, selectedId, plus],
  );
  const lastFit = useRef<string | null>(null);
  const onPlaced = useRef<(() => void) | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const [nodes, setNodes] = useState<Node[]>(base.nodes);
  const [edges, setEdges] = useState<Edge[]>(base.edges);
  const [placedFor, setPlacedFor] = useState<typeof base | null>(null);
  const initialized = useNodesInitialized();
  const { getInternalNode, fitView, getNodes } = useReactFlow();

  useEffect(() => {
    if (isEditing) {
      // While a flow is edited, a box already on the canvas stays where it is until the new layout is ready: no flicker as each letter is typed.
      setNodes((prev) => {
        const old = new Map(prev.map((n) => [n.id, n]));
        return base.nodes.map((n) => {
          const o = old.get(n.id);
          return o && o.style?.visibility === 'visible' ? { ...n, position: o.position, style: { ...n.style, visibility: 'visible' } } : n;
        });
      });
      setEdges((prev) => {
        const old = new Map(prev.map((e) => [e.id, e]));
        return base.edges.map((e) => {
          const o = old.get(e.id);
          return o && !o.hidden ? { ...e, hidden: false, data: { ...e.data, route: (o.data as { route?: unknown } | undefined)?.route } } : e;
        });
      });
    } else {
      setNodes(base.nodes);
      setEdges(base.edges);
    }
    setPlacedFor(null);
  }, [base, isEditing]);

  useEffect(() => {
    if (!initialized || placedFor === base) return;
    // Measured from the drawn boxes themselves, two frames after they were (re)drawn: xyflow's own record of a box's size can still be the one
    // from before its content changed (the warnings left out for an export, or put back), which would leave gaps or overlaps.
    let cancelled = false;
    const place = () => {
      if (cancelled) return;
      const size = (id: string): Size => {
        const el = paneRef.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
        if (el && el.offsetWidth > 0) return { w: el.offsetWidth, h: el.offsetHeight };
        const m = getInternalNode(id)?.measured;
        return { w: m?.width ?? NODE_WIDTH, h: m?.height ?? NODE_HEIGHT };
      };
      const { positions, routes } = arrange(graph, direction, size);
      setNodes((ns) => ns.map((n) => ({ ...n, position: positions.get(n.id) ?? n.position, style: { ...n.style, visibility: 'visible' } })));
      setEdges((es) => es.map((e) => ({ ...e, hidden: false, data: { ...e.data, route: routes.get(e.id) } })));
      setPlacedFor(base);
      // Editing: the view is fitted again only when boxes come or go, not as each letter is typed.
      // every drawn box, the people box under a group included (it isn't a node of the graph itself)
      const fitKey = base.nodes.map((n) => n.id).join('|');
      if (!isEditing || lastFit.current !== fitKey) {
        lastFit.current = fitKey;
        requestAnimationFrame(() => void fitView({ padding: isEditing ? 0.12 : 0.06, maxZoom: isEditing ? 1 : undefined }));
      }
      // An export waiting for this layout goes once the placed boxes have been drawn.
      const done = onPlaced.current;
      onPlaced.current = null;
      if (done) requestAnimationFrame(() => requestAnimationFrame(done));
    };
    requestAnimationFrame(() => requestAnimationFrame(place));
    return () => {
      cancelled = true;
    };
  }, [initialized, placedFor, base, graph, direction, getInternalNode, fitView, isEditing]);

  // Drawn only to be captured: once the boxes are placed (and have settled, e.g. group names arriving and re-placing them), take the picture.
  const captureRef = useRef(onCapture);
  captureRef.current = onCapture;
  useEffect(() => {
    if (!captureRef.current || placedFor !== base) return;
    const timer = setTimeout(() => {
      captureDiagramPng(getNodes(), paneRef.current)
        .then((shot) => captureRef.current?.(shot))
        .catch((e: unknown) => captureRef.current?.(null, e instanceof Error ? e.message : 'The diagram could not be drawn.'));
    }, 500);
    return () => clearTimeout(timer);
  }, [placedFor, base, getNodes]);

  const prepareExport = (): Promise<() => void> => {
    if (!showWarnings) return Promise.resolve(() => {});
    return new Promise((resolve) => {
      onPlaced.current = () => resolve(() => setExporting(false));
      setExporting(true);
    });
  };

  return (
    <ReactFlow
      ref={paneRef}
      nodes={nodes}
      edges={edges}
      nodeTypes={NODE_TYPES}
      edgeTypes={EDGE_TYPES}
      onNodesChange={(changes) => setNodes((ns) => applyNodeChanges(changes, ns))}
      onNodeClick={editing ? (_, n) => editing.onSelect(n.id.replace(/::agents$/, '')) : undefined}
      fitView
      minZoom={0.05}
      nodesDraggable={false}
      nodesConnectable={false}
      edgesFocusable={false}
      proOptions={{ hideAttribution: true }}
    >
      {editing && (
        <>
          <Background />
          <Controls showInteractive={false} />
        </>
      )}
      {!onCapture && !editing && (
        <>
          <Background />
          <Controls showInteractive={false} />
          <MiniMap pannable zoomable className={ls.w120H80} nodeColor={(n) => String((n.data as BoxData).border ?? '#999')} />
          <DirectionControls direction={direction} onChange={onDirection} />
          <ExportControls filename={filename} title={title} direction={direction} graph={graph} prepare={prepareExport} />
        </>
      )}
    </ReactFlow>
  );
}

/**
 * Renders a CallFlowGraph (packages/shared/src/call-flow-graph.ts) with
 * @xyflow/react - dagre auto-layout since the graph can cycle (a Directory
 * AA's DTMF0 pointing back to the Main Number AA it came from), so a
 * hand-rolled tree layout won't fit every real Auto Attendant/Call Queue
 * chain. Portrait (top to bottom) by default: it fits an A4 page.
 */
export type CapturedDiagram = { blob: Blob; width: number; height: number };

function dataUrlToPngBlob(dataUrl: string): Blob {
  const bytes = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes.charCodeAt(i);
  return new Blob([out], { type: 'image/png' });
}

/**
 * Draws a diagram off-screen and hands back its picture, left to right as in the handover pack: used when a pack is generated
 * (Service Handover), where the server has no browser to draw it with. No review warnings: the picture is for the customer.
 */
export function CallFlowCapture({ graph: drawn, onDone }: { graph: CallFlowGraph; onDone: (shot: CapturedDiagram | null, error?: string) => void }) {
  const { activeTenantId } = useAuth();
  const groupNames = useGroupNames(activeTenantId, drawn.nodes.filter((n) => n.id.startsWith('group:')).map((n) => n.id.slice('group:'.length)));
  const graph = useMemo(
    () => ({ ...drawn, nodes: drawn.nodes.map((n) => (n.id.startsWith('group:') && groupNames[n.id.slice('group:'.length).toLowerCase()] ? { ...n, sublabel: groupNames[n.id.slice('group:'.length).toLowerCase()] } : n)) }),
    [drawn, groupNames],
  );
  return (
    <div aria-hidden style={{ position: 'fixed', left: -30000, top: 0, width: 1600, height: 1000, background: '#ffffff', color: '#242424' }}>
      <ReactFlowProvider>
        <FlowCanvas
          graph={graph}
          direction="LR"
          onDirection={() => {}}
          filename="call-flow"
          title={drawn.nodes[0]?.label ?? 'Call flow'}
          showWarnings={false}
          onCapture={(shot, error) => onDone(shot ? { blob: dataUrlToPngBlob(shot.dataUrl), width: shot.width, height: shot.height } : null, error)}
        />
      </ReactFlowProvider>
    </div>
  );
}

export function CallFlowDiagram({ graph: drawn, exportFilename, title }: { graph: CallFlowGraph; exportFilename?: string; title?: string }) {
  const ls = useLocalStyles();
  const [direction, setDirection] = useState<Direction>('TB');
  // A "Shared voicemail (group)" box carries the group's Object ID; show the group's name when this customer's group list has it.
  const { activeTenantId, me } = useAuth();
  // The review warnings (a long menu, a loop, a queue with its own number) are for the people who design and build: administrators and engineers.
  const showWarnings = me?.role === 'SUPER_ADMIN' || me?.role === 'ENGINEER';
  const groupNames = useGroupNames(activeTenantId, drawn.nodes.filter((n) => n.id.startsWith('group:')).map((n) => n.id.slice('group:'.length)));
  const graph = useMemo(
    () => ({ ...drawn, nodes: drawn.nodes.map((n) => (n.id.startsWith('group:') && groupNames[n.id.slice('group:'.length).toLowerCase()] ? { ...n, sublabel: groupNames[n.id.slice('group:'.length).toLowerCase()] } : n)) }),
    [drawn, groupNames],
  );

  if (graph.nodes.length === 0) {
    return (
      <MutedText size={200}>
        Nothing to draw yet.
      </MutedText>
    );
  }

  return (
    <div className={ls.gridGap8}>
      {/* A diagram is a page of paper: it stays light (and its text dark) in the dark theme, like the PNG and PDF exports. */}
      <div style={{ height: '75vh', minHeight: 480, border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: 8, background: '#ffffff', color: '#242424' }}>
        <ReactFlowProvider>
          <FlowCanvas graph={graph} direction={direction} onDirection={setDirection} filename={exportFilename ?? 'call-flow'} title={title ?? drawn.nodes[0]?.label ?? 'Call flow'} showWarnings={showWarnings} />
        </ReactFlowProvider>
      </div>
      <div className={ls.flexWrapItemsCenterGap14}>
        {Object.entries(BRANCH_STYLE).map(([key, bs]) => (
          <div key={key} className={ls.flexItemsCenterGap4}>
            <span style={{ display: 'inline-block', width: 18, height: 0, borderTop: `2px ${bs.dash ? 'dashed' : 'solid'} ${bs.color}` }} />
            <Text size={200}>{bs.label}</Text>
          </div>
        ))}
        <div className={ls.flexItemsCenterGap4}>
          <span style={{ display: 'inline-block', width: 18, height: 0, borderTop: `2px solid ${AGENTS_COLOR}` }} />
          <Text size={200}>Offered to the queue&apos;s agents</Text>
        </div>
      </div>
    </div>
  );
}

/**
 * Call Flows (preview), docs/CALL-FLOWS-WIZARD.md step 3: the flow drawn exactly as the Call flows tab and the handover pack draw one, to edit it
 * on: a click on a box opens its panel, and a + on a box offers what can follow it. Top to bottom, with no exports.
 */
export function CallFlowEditorCanvas({ graph, editing, height = 480 }: { graph: CallFlowGraph; editing: CallFlowEditing; height?: number }) {
  return (
    <div style={{ height, border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: 8, background: '#ffffff', color: '#242424' }}>
      <ReactFlowProvider>
        <FlowCanvas graph={graph} direction="TB" onDirection={() => {}} filename="call-flow" title={graph.nodes[0]?.label ?? 'Call flow'} showWarnings editing={editing} />
      </ReactFlowProvider>
    </div>
  );
}
