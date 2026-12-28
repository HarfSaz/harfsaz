// Workspace UI state (panel visibility, zoom) — separate from the document model.
import { create } from "zustand";
import { useDoc } from "./store";

interface UiState {
  aiPanelOpen: boolean;
  objectBarOpen: boolean;
  zoom: number; // 0.25 – 2
  /** Editor view mode for the canvas (applies to all frames). */
  viewMode: "edit" | "preview";
  /** Phonetic Roman→Urdu typing. */
  phonetic: boolean;
  /** Print dialog open. */
  printOpen: boolean;
  setPrintOpen: (v: boolean) => void;
  /** Keyboard-reference overlay open. */
  keyboardHelpOpen: boolean;
  setKeyboardHelpOpen: (v: boolean) => void;
  /** Upgrade / paywall modal open. */
  upgradeOpen: boolean;
  setUpgradeOpen: (v: boolean) => void;
  /** Settings (AI provider/key) dialog open. */
  settingsOpen: boolean;
  setSettingsOpen: (v: boolean) => void;
  /** OCR ("scan handwriting") dialog open. */
  ocrOpen: boolean;
  setOcrOpen: (v: boolean) => void;
  toggleAiPanel: () => void;
  setAiPanel: (open: boolean) => void;
  toggleObjectBar: () => void;
  setViewMode: (m: "edit" | "preview") => void;
  togglePhonetic: () => void;
  setZoom: (z: number) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  fitZoom: () => void;
  /** Shrink the page to the window's width when it would not fit (phones,
   *  tablets, narrow windows), until the user picks a zoom of their own. */
  fitNarrowWindow: (pageWidth: number) => void;
}

const clampZoom = (z: number) => Math.max(0.25, Math.min(2, Math.round(z * 100) / 100));

/** The zoom last set automatically. While the zoom still equals it, the user
 *  has not chosen one, so it may keep following the window. */
let autoZoom = 1;

/** Zoom at which a page of this width fits the canvas, capped at 100%. A page
 *  that overflows by a sliver is left alone so opening a side panel does not
 *  rescale the text. `offsetWidth` is used because it does not change when a
 *  scrollbar comes and goes, which would otherwise feed back into the zoom. */
export function narrowWindowZoom(canvasWidth: number, pageWidth: number): number {
  const fit = (canvasWidth - 64 /* stage padding */ - 18 /* scrollbar */) / pageWidth;
  return fit >= 0.95 ? 1 : clampZoom(Math.floor(fit * 100) / 100);
}

export const useUi = create<UiState>((set, get) => ({
  aiPanelOpen: false,
  objectBarOpen: false,
  zoom: 1,
  viewMode: "edit",
  phonetic: true,
  printOpen: false,
  setPrintOpen: (v) => set({ printOpen: v }),
  keyboardHelpOpen: false,
  setKeyboardHelpOpen: (v) => set({ keyboardHelpOpen: v }),
  upgradeOpen: false,
  setUpgradeOpen: (v) => set({ upgradeOpen: v }),
  settingsOpen: false,
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  ocrOpen: false,
  setOcrOpen: (v) => set({ ocrOpen: v }),
  toggleAiPanel: () => set((s) => ({ aiPanelOpen: !s.aiPanelOpen })),
  setAiPanel: (open) => set({ aiPanelOpen: open }),
  toggleObjectBar: () => set((s) => ({ objectBarOpen: !s.objectBarOpen })),
  setViewMode: (m) => set({ viewMode: m }),
  togglePhonetic: () => set((s) => ({ phonetic: !s.phonetic })),
  setZoom: (z) => set({ zoom: clampZoom(z) }),
  zoomIn: () => set((s) => ({ zoom: clampZoom(s.zoom + 0.1) })),
  zoomOut: () => set((s) => ({ zoom: clampZoom(s.zoom - 0.1) })),
  fitZoom: () => {
    const canvas = document.getElementById("document-canvas");
    const doc = useDoc.getState();
    const page = doc.pages.find((p) => p.id === doc.activePageId) ?? doc.pages[0];
    if (!canvas || !page) return;
    const availableWidth = Math.max(1, canvas.clientWidth - 80);
    const availableHeight = Math.max(1, canvas.clientHeight - 100);
    const fitted = Math.min(availableWidth / page.width, availableHeight / page.height);
    set({ zoom: clampZoom(Math.floor(fitted * 100) / 100) });
  },
  fitNarrowWindow: (pageWidth) => {
    const canvas = document.getElementById("document-canvas");
    if (!canvas || canvas.offsetWidth === 0 || pageWidth <= 0) return; // hidden: no width to fit
    if (get().zoom !== autoZoom) return; // the user chose a zoom; keep it
    const next = narrowWindowZoom(canvas.offsetWidth, pageWidth);
    autoZoom = next;
    if (next !== get().zoom) set({ zoom: next });
  },
}));
