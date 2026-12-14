import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { transliterate } from "./phonetic";
import { clipboardToLines, escapeHtml, sanitizeStoredHtml } from "./sanitize";
import { Dir, LangCode } from "../lib/languages";

interface GlyphPath {
    path_d: string;
    x_offset: number;
    y_offset: number;
    x_advance: number;
    y_advance: number;
    cluster: number;
    units_per_em: number;
}

type AlignType = "right" | "center" | "left" | "justify";

interface CharStyle {
    bold: boolean;
    italic: boolean;
    underline: boolean;
    color: string;
    fontSize: number;
}

interface DomTextSegment {
    node: Text;
    globalStart: number;
    globalEnd: number;
    paraIndex: number;
    paraStartOffset: number;
    style: CharStyle;
}

interface DomParagraph {
    index: number;
    text: string;
    dir: Dir;
    align: AlignType;
    globalStart: number;
    globalEnd: number;
    charStyles: CharStyle[];
}

interface PositionedGlyph extends GlyphPath {
    globalPos: number;
    advancePx: number;
    scale: number;
    isSpace: boolean;
    style: CharStyle;
}

interface VisualLine {
    glyphs: PositionedGlyph[];
    totalWidthPx: number;
    startX: number;
    baselineY: number;
    startGlobal: number;
    endGlobal: number;
    dir: Dir;
}

const encoder = new TextEncoder();

function escapeText(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function seedHtml(text: string): string {
    const lines = text.split("\n");
    return lines.map((l) => `<div>${l.length ? escapeText(l) : "<br>"}</div>`).join("");
}

function placeCaretAtEnd(el: HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
}

function utf8ByteToUtf16(paraText: string, targetByte: number): number {
    let bytes = 0;
    let utf16 = 0;
    for (const ch of paraText) {
        if (bytes >= targetByte) break;
        bytes += encoder.encode(ch).length;
        utf16 += ch.length;
    }
    return utf16;
}

function resolveElementStyle(el: Element | null, base: CharStyle): CharStyle {
    if (!el) return base;
    let bold = base.bold;
    let italic = base.italic;
    let underline = base.underline;
    let color = base.color;
    let fontSize = base.fontSize;

    const chain: Element[] = [];
    let cur: Element | null = el;
    while (cur && !cur.classList.contains("text-frame-edit")) {
        chain.push(cur);
        cur = cur.parentElement;
    }
    chain.reverse();

    for (const node of chain) {
        const tag = node.tagName;
        if (tag === "B" || tag === "STRONG") bold = true;
        if (tag === "I" || tag === "EM") italic = true;
        if (tag === "U") underline = true;

        const htmlEl = node as HTMLElement;
        const s = htmlEl.style;
        if (s) {
            if (s.fontWeight === "bold" || Number(s.fontWeight) >= 600) bold = true;
            else if (s.fontWeight === "normal" || s.fontWeight === "400") bold = false;

            if (s.fontStyle === "italic") italic = true;
            else if (s.fontStyle === "normal") italic = false;

            if (s.textDecoration?.includes("underline") || s.textDecorationLine?.includes("underline")) {
                underline = true;
            }
            if (s.color) color = s.color;
            if (s.fontSize) {
                const parsed = parseFloat(s.fontSize);
                if (Number.isFinite(parsed) && parsed > 0) fontSize = parsed;
            }
        }
        if (tag === "FONT" && htmlEl.getAttribute("color")) {
            color = htmlEl.getAttribute("color")!;
        }
    }

    return { bold, italic, underline, color, fontSize };
}

/**
 * Parses the invisible `.text-frame-edit` DOM into paragraphs, per-character styles,
 * and a flat list of `DomTextSegment`s for bidirectional DOM <-> Canvas selection mapping.
 */
function parseEditorDom(
    host: HTMLElement,
    defaultDir: Dir,
        baseStyle: CharStyle,
        defaultAlign: AlignType
): { paragraphs: DomParagraph[]; segments: DomTextSegment[] } {
    const blockSelector = "div,p,li,h1,h2,h3,h4,h5,h6,blockquote";
    const childElements = Array.from(host.children);
    const blocks: HTMLElement[] =
    childElements.length > 0 &&
    childElements.every((c) => c.matches(blockSelector))
    ? (childElements as HTMLElement[])
    : [host];

    const paragraphs: DomParagraph[] = [];
    const segments: DomTextSegment[] = [];
    let globalCursor = 0;

    blocks.forEach((block, paraIndex) => {
        const paraStart = globalCursor;
        const paraDir =
        ((block.getAttribute("dir") as Dir) || defaultDir) === "ltr" ? "ltr" : "rtl";
        const blockAlign = (block.style?.textAlign as AlignType) || defaultAlign;
        const charStyles: CharStyle[] = [];
        let paraText = "";

        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        for (
            let node = walker.nextNode() as Text | null;
        node;
        node = walker.nextNode() as Text | null
        ) {
            const value = node.nodeValue ?? "";
            if (!value.length) continue;

            const style = resolveElementStyle(node.parentElement, baseStyle);
            const segStart = globalCursor;
            const segEnd = segStart + value.length;

            segments.push({
                node,
                globalStart: segStart,
                globalEnd: segEnd,
                paraIndex,
                paraStartOffset: paraText.length,
                style,
            });

            for (let i = 0; i < value.length; i++) {
                charStyles.push(style);
            }
            paraText += value;
            globalCursor = segEnd;
        }

        paragraphs.push({
            index: paraIndex,
            text: paraText,
            dir: paraDir,
            align: blockAlign,
            globalStart: paraStart,
            globalEnd: globalCursor,
            charStyles,
        });

        // Account for newline separator between blocks
        if (paraIndex < blocks.length - 1) {
            globalCursor += 1;
        }
    });

    return { paragraphs, segments };
}

function domPointToGlobalOffset(
    host: HTMLElement,
    container: Node,
    offset: number,
    segments: DomTextSegment[],
    paragraphs: DomParagraph[]
): number {
    if (container.nodeType === Node.TEXT_NODE) {
        const seg = segments.find((s) => s.node === container);
        if (seg) {
            return Math.min(seg.globalEnd, seg.globalStart + offset);
        }
    }

    // Element boundary fallback (e.g., empty line or end of block)
    const block =
    container === host
    ? host.children[Math.min(offset, Math.max(0, host.children.length - 1))]
    : (container as Element).closest?.("div,p,li,h1,h2,h3,h4,h5,h6");

    if (block) {
        const idx = Array.from(host.children).indexOf(block);
        if (idx >= 0 && paragraphs[idx]) {
            return offset === 0 ? paragraphs[idx].globalStart : paragraphs[idx].globalEnd;
        }
    }

    return paragraphs[paragraphs.length - 1]?.globalEnd ?? 0;
}

function globalOffsetToDomPoint(
    host: HTMLElement,
    globalOffset: number,
    segments: DomTextSegment[],
    paragraphs: DomParagraph[]
): { node: Node; offset: number } {
    for (const seg of segments) {
        if (globalOffset >= seg.globalStart && globalOffset <= seg.globalEnd) {
            return { node: seg.node, offset: globalOffset - seg.globalStart };
        }
    }

    // Empty paragraph or empty editor fallback
    for (let i = 0; i < paragraphs.length; i++) {
        const p = paragraphs[i];
        if (globalOffset >= p.globalStart && globalOffset <= p.globalEnd) {
            const block = host.children[i];
            if (block) return { node: block, offset: 0 };
        }
    }

    return { node: host, offset: host.childNodes.length };
}

function computeAlignedStartX(
    align: AlignType,
    dir: Dir,
    paddingX: number,
    maxLineWidth: number,
    rightEdgeX: number,
    totalWidthPx: number
): number {
    switch (align) {
        case "center":
            return paddingX + (maxLineWidth - totalWidthPx) / 2;
        case "left":
            return paddingX;
        case "right":
            return rightEdgeX - totalWidthPx;
        case "justify":
        default:
            return dir === "ltr" ? paddingX : rightEdgeX - totalWidthPx;
    }
}

function wrapParagraphGlyphs(
    para: DomParagraph,
    rawGlyphs: GlyphPath[],
    baseStyle: CharStyle,
    paddingX: number,
    maxLineWidth: number,
    rightEdgeX: number,
    startingBaselineY: number,
    lineHeightPx: number
): VisualLine[] {
    if (!rawGlyphs || rawGlyphs.length === 0) {
        return [
            {
                glyphs: [],
                totalWidthPx: 0,
                startX: computeAlignedStartX(
                    para.align,
                    para.dir,
                    paddingX,
                    maxLineWidth,
                    rightEdgeX,
                    0
                ),
                baselineY: startingBaselineY,
                startGlobal: para.globalStart,
                endGlobal: para.globalEnd,
                dir: para.dir,
            },
        ];
    }

    type Chunk = {
        glyphs: PositionedGlyph[];
        widthPx: number;
        isSpace: boolean;
        minPos: number;
        maxPos: number;
    };

    const paraBytes = encoder.encode(para.text);
    const visualChunks: Chunk[] = [];
    let currentChunk: PositionedGlyph[] = [];

    const flushChunk = (isSpace: boolean) => {
        if (currentChunk.length === 0) return;
        let widthPx = 0;
        let minPos = Infinity;
        let maxPos = 0;
        for (const g of currentChunk) {
            widthPx += g.advancePx;
            if (g.globalPos < minPos) minPos = g.globalPos;
            if (g.globalPos > maxPos) maxPos = g.globalPos;
        }
        visualChunks.push({ glyphs: currentChunk, widthPx, isSpace, minPos, maxPos });
        currentChunk = [];
    };

    for (const g of rawGlyphs) {
        const isSpaceGlyph = g.path_d.length === 0 && paraBytes[g.cluster] === 0x20;
        const utf16Idx = utf8ByteToUtf16(para.text, g.cluster);
        const globalPos = para.globalStart + utf16Idx;
        const style = para.charStyles[utf16Idx] ?? baseStyle;
        const unitsPerEm = g.units_per_em > 0 ? g.units_per_em : 2048;
        const glyphScale = style.fontSize / unitsPerEm;

        const positioned: PositionedGlyph = {
            ...g,
            globalPos,
            scale: glyphScale,
            advancePx: g.x_advance * glyphScale,
            isSpace: isSpaceGlyph,
            style,
        };

        if (isSpaceGlyph) {
            flushChunk(false);
            visualChunks.push({
                glyphs: [positioned],
                widthPx: positioned.advancePx,
                isSpace: true,
                minPos: positioned.globalPos,
                maxPos: positioned.globalPos,
            });
        } else {
            currentChunk.push(positioned);
        }
    }
    flushChunk(false);

    const logicalChunks =
    para.dir === "rtl" ? [...visualChunks].reverse() : visualChunks;

    const wrappedLogicalLines: Chunk[][] = [[]];
    let currentLineWidth = 0;

    for (const chunk of logicalChunks) {
        const line = wrappedLogicalLines[wrappedLogicalLines.length - 1];
        if (
            line.length > 0 &&
            !chunk.isSpace &&
            currentLineWidth + chunk.widthPx > maxLineWidth
        ) {
            wrappedLogicalLines.push([chunk]);
            currentLineWidth = chunk.widthPx;
        } else {
            line.push(chunk);
            currentLineWidth += chunk.widthPx;
        }
    }

    return wrappedLogicalLines.map((logicalLine, idx) => {
        const isLastLine = idx === wrappedLogicalLines.length - 1;
        const visualLineChunks =
        para.dir === "rtl" ? [...logicalLine].reverse() : logicalLine;

        const glyphs: PositionedGlyph[] = visualLineChunks.flatMap((c) =>
        c.glyphs.map((g) => ({ ...g }))
        );
        let totalWidthPx = visualLineChunks.reduce((sum, c) => sum + c.widthPx, 0);

        if (para.align === "justify" && !isLastLine && totalWidthPx < maxLineWidth) {
            const spaceGlyphs = glyphs.filter((g) => g.isSpace);
            if (spaceGlyphs.length > 0) {
                const extraPerSpace = (maxLineWidth - totalWidthPx) / spaceGlyphs.length;
                for (const sg of spaceGlyphs) sg.advancePx += extraPerSpace;
                totalWidthPx = maxLineWidth;
            }
        }

        const startGlobal =
        logicalLine.length > 0
        ? Math.min(...logicalLine.map((c) => c.minPos))
        : para.globalStart;
        const endGlobal = isLastLine
        ? para.globalEnd
        : Math.max(...logicalLine.map((c) => c.maxPos)) + 1;

        return {
            glyphs,
            totalWidthPx,
            startX: computeAlignedStartX(
                para.align,
                para.dir,
                paddingX,
                maxLineWidth,
                rightEdgeX,
                totalWidthPx
            ),
            baselineY: startingBaselineY + idx * lineHeightPx,
            startGlobal,
            endGlobal,
            dir: para.dir,
        };
    });
}

// ============================================================================
// CanvasRichEditor: Drop-in replacement for RichEditor
// ============================================================================

export function CanvasRichEditor({
    frameId,
    readOnly = false,
    html,
    fallbackText,
    phonetic,
    lang,
    dir,
    phoneticMap,
    style,
    onChange,
    revision,
}: {
    frameId: string;
    readOnly?: boolean;
    html: string | undefined;
    fallbackText: string;
    phonetic: boolean;
    lang: LangCode;
    dir: Dir;
    phoneticMap: Record<string, string> | undefined;
    style: React.CSSProperties;
    onChange: (html: string, text: string, checkpoint?: boolean) => void;
    revision: number;
}) {
    const wrapperRef = useRef<HTMLDivElement>(null);
    const hostRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);

    const initialized = useRef(false);
    const lastEmitted = useRef<string | null>(null);
    const lastRevision = useRef(revision);

    const [size, setSize] = useState({ width: 500, height: 240 });
    const [domVersion, setDomVersion] = useState(0);
    const [selectionRange, setSelectionRange] = useState<{
        from: number;
        to: number;
        head: number;
        empty: boolean;
    }>({ from: 0, to: 0, head: 0, empty: true });
    const [isFocused, setIsFocused] = useState(false);
    const [caretVisible, setCaretVisible] = useState(true);

    const [shapedState, setShapedState] = useState<{
        paragraphs: DomParagraph[];
        segments: DomTextSegment[];
        glyphsPerPara: GlyphPath[][];
    }>({ paragraphs: [], segments: [], glyphsPerPara: [] });

    const visualLinesRef = useRef<VisualLine[]>([]);
    const canvasSelectionRectRef = useRef<DOMRect | null>(null);
    const isDraggingRef = useRef(false);
    const dragAnchorGlobalRef = useRef(0);

    const baseFontSize =
    typeof style.fontSize === "number"
    ? style.fontSize
    : parseFloat(String(style.fontSize || 32)) || 32;
    const lineHeightMult =
    typeof style.lineHeight === "number"
    ? style.lineHeight
    : parseFloat(String(style.lineHeight || 1.7)) || 1.7;
    const defaultAlign: AlignType =
    (style.textAlign as AlignType) || (dir === "ltr" ? "left" : "right");

    const baseCharStyle: CharStyle = {
        bold: Number(style.fontWeight) >= 600 || style.fontWeight === "bold",
        italic: style.fontStyle === "italic",
        underline: String(style.textDecoration || "").includes("underline"),
        color: String(style.color || "#1a1714"),
        fontSize: baseFontSize,
    };

    // Track frame container dimensions dynamically
    useEffect(() => {
        const el = wrapperRef.current;
        if (!el) return;
        const ro = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const w = Math.round(entry.contentRect.width);
            const h = Math.round(entry.contentRect.height);
            if (w > 0 && h > 0) setSize({ width: w, height: h });
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    useEffect(() => {
        try {
            document.execCommand("defaultParagraphSeparator", false, "div");
        } catch {
            /* ignore */
        }
    }, []);

    // Expose exact Canvas selection rect to SelectionMenu.tsx
    useEffect(() => {
        const host = hostRef.current as
        | (HTMLDivElement & { __canvasSelectionRect?: () => DOMRect | null })
        | null;
        if (!host) return;
        host.__canvasSelectionRect = () => canvasSelectionRectRef.current;
        return () => {
            delete host.__canvasSelectionRect;
        };
    }, []);

    // Seed invisible DOM from props (mount, external change when unfocused, or revision bump)
    useEffect(() => {
        const el = hostRef.current;
        if (!el) return;
        const focused = document.activeElement === el;
        const revChanged = revision !== lastRevision.current;
        lastRevision.current = revision;

        if (
            !initialized.current ||
            revChanged ||
            (!focused && el.innerHTML !== (html ?? ""))
        ) {
            el.innerHTML =
            html && html.length > 0
            ? sanitizeStoredHtml(html) ?? ""
            : seedHtml(fallbackText);
            initialized.current = true;
            lastEmitted.current = el.innerHTML;
            if (revChanged && focused) placeCaretAtEnd(el);
            setDomVersion((v) => v + 1);
        }
    }, [html, fallbackText, revision]);

    // Always emit BOTH html and plain text to handleRichChange(html, text, checkpoint)
    const emit = useCallback(
        (event?: Event | React.FormEvent) => {
            const el = hostRef.current;
            if (!el || el.dataset.formatting === "true") return;
            const nextHtml = el.innerHTML;
            setDomVersion((v) => v + 1);
            if (nextHtml === lastEmitted.current) return;
            lastEmitted.current = nextHtml;
            onChange(nextHtml, el.innerText, event?.type === "harfsaz-format");
        },
        [onChange]
    );

    // Native beforeinput (phonetic Urdu), paste, and harfsaz-format listeners
    const phoneticRef = useRef(phonetic);
    const mapRef = useRef(phoneticMap);
    phoneticRef.current = phonetic;
    mapRef.current = phoneticMap;

    useEffect(() => {
        const el = hostRef.current;
        if (!el) return;

        function onBeforeInput(e: InputEvent) {
            if (!phoneticRef.current || !mapRef.current) return;
            if (e.inputType !== "insertText" || !e.data || e.data.length !== 1) return;
            if ((e as InputEvent & { isComposing?: boolean }).isComposing) return;
            if (!/[A-Za-z0-9.,?;'~]/.test(e.data)) return;

            e.preventDefault();
            const out = transliterate(e.data, mapRef.current);
            const sel = window.getSelection();
            if (!sel || sel.rangeCount === 0) return;
            const range = sel.getRangeAt(0);
            range.deleteContents();

            const startNode = range.startContainer;
            if (startNode.nodeType === Node.TEXT_NODE) {
                const textNode = startNode as Text;
                const offset = range.startOffset;
                textNode.insertData(offset, out);
                const pos = offset + out.length;
                range.setStart(textNode, pos);
                range.setEnd(textNode, pos);
            } else {
                const node = document.createTextNode(out);
                range.insertNode(node);
                range.setStart(node, out.length);
                range.setEnd(node, out.length);
            }
            sel.removeAllRanges();
            sel.addRange(range);
            emit();
        }

        function onPaste(e: ClipboardEvent) {
            if (!e.clipboardData) return;
            const lines = clipboardToLines(e.clipboardData);
            if (lines.length === 0) return;
            e.preventDefault();
            if (lines.length === 1) {
                document.execCommand("insertText", false, lines[0]);
            } else {
                const pastedHtml = lines
                .map((l) => `<div>${l ? escapeHtml(l) : "<br>"}</div>`)
                .join("");
                document.execCommand("insertHTML", false, pastedHtml);
            }
            emit();
        }

        el.addEventListener("harfsaz-format", emit);
        el.addEventListener("beforeinput", onBeforeInput);
        el.addEventListener("paste", onPaste);
        return () => {
            el.removeEventListener("harfsaz-format", emit);
            el.removeEventListener("beforeinput", onBeforeInput);
            el.removeEventListener("paste", onPaste);
        };
    }, [emit]);

    // Shape all paragraphs via Rust whenever DOM content or style changes
    useEffect(() => {
        const el = hostRef.current;
        if (!el) return;
        let isStale = false;

        const { paragraphs, segments } = parseEditorDom(
            el,
            dir,
            baseCharStyle,
            defaultAlign
        );

        Promise.all(
            paragraphs.map((p) =>
            p.text.length > 0
            ? invoke<GlyphPath[]>("get_shaped_glyph_paths", {
                text: p.text,
                dir: p.dir,
            })
            : Promise.resolve([])
            )
        )
        .then((glyphsPerPara) => {
            if (!isStale) {
                setShapedState({ paragraphs, segments, glyphsPerPara });
            }
        })
        .catch((err) => console.error("Rust shaping error:", err));

        return () => {
            isStale = true;
        };
    }, [
        domVersion,
        dir,
        style.fontSize,
        style.fontWeight,
        style.fontStyle,
        style.textDecoration,
        style.color,
        style.textAlign,
    ]);

    // Sync window.getSelection() -> Canvas selection state
    const syncSelectionFromDom = useCallback(() => {
        const el = hostRef.current;
        const sel = window.getSelection();
        if (!el || !sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
            return;
        }

        const { paragraphs, segments } = parseEditorDom(
            el,
            dir,
            baseCharStyle,
            defaultAlign
        );
        const startOff = domPointToGlobalOffset(
            el,
            range.startContainer,
            range.startOffset,
            segments,
            paragraphs
        );
        const endOff = domPointToGlobalOffset(
            el,
            range.endContainer,
            range.endOffset,
            segments,
            paragraphs
        );
        const headOff = sel.focusNode
        ? domPointToGlobalOffset(
            el,
            sel.focusNode,
            sel.focusOffset,
            segments,
            paragraphs
        )
        : endOff;

        setSelectionRange({
            from: Math.min(startOff, endOff),
                          to: Math.max(startOff, endOff),
                          head: headOff,
                          empty: range.collapsed,
        });
    }, [dir, defaultAlign, baseCharStyle.fontSize]);

    useEffect(() => {
        document.addEventListener("selectionchange", syncSelectionFromDom);
        return () =>
        document.removeEventListener("selectionchange", syncSelectionFromDom);
    }, [syncSelectionFromDom]);

    // Intercept Ctrl+A / Meta+A when this frame's invisible editor is focused
    useEffect(() => {
        if (readOnly) return;
        const onGlobalKeyDown = (e: KeyboardEvent) => {
            if (document.activeElement !== hostRef.current) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
                e.preventDefault();
                e.stopPropagation();
                const el = hostRef.current;
                if (!el) return;
                const range = document.createRange();
                range.selectNodeContents(el);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
                syncSelectionFromDom();
            }
        };
        window.addEventListener("keydown", onGlobalKeyDown, { capture: true });
        return () =>
        window.removeEventListener("keydown", onGlobalKeyDown, { capture: true });
    }, [readOnly, syncSelectionFromDom]);

    useEffect(() => {
        if (!isFocused || readOnly) {
            setCaretVisible(false);
            return;
        }
        setCaretVisible(true);
        const timer = setInterval(() => setCaretVisible((v) => !v), 530);
        return () => clearInterval(timer);
    }, [isFocused, readOnly, selectionRange]);

    // Main Canvas Draw Loop
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || size.width <= 0 || size.height <= 0) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(size.width * dpr);
        canvas.height = Math.round(size.height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.width, size.height);

        const paddingX = 8;
        const paddingTop = 8;
        const maxLineWidth = Math.max(20, size.width - paddingX * 2);
        const rightEdgeX = size.width - paddingX;
        // Ensure Nastaliq lines have enough vertical clearance even if frame.lineHeight is tight
        const effectiveLineHeight = Math.max(lineHeightMult, 1.7) * baseFontSize;

        const allLines: VisualLine[] = [];
        let currentBaselineY = paddingTop + baseFontSize * 1.1;

        shapedState.paragraphs.forEach((para, idx) => {
            const rawGlyphs = shapedState.glyphsPerPara[idx] ?? [];
            const wrapped = wrapParagraphGlyphs(
                para,
                rawGlyphs,
                baseCharStyle,
                paddingX,
                maxLineWidth,
                rightEdgeX,
                currentBaselineY,
                effectiveLineHeight
            );
            allLines.push(...wrapped);
            currentBaselineY += wrapped.length * effectiveLineHeight;
        });

        visualLinesRef.current = allLines;
        const { from, to, head, empty } = selectionRange;

        // Pass A: Selection highlight + compute Canvas DOMRect for SelectionMenu
        let nextDomRect: DOMRect | null = null;
        if (!empty) {
            let minX = Infinity;
            let maxX = -Infinity;
            let minY = Infinity;
            let maxY = -Infinity;

            ctx.fillStyle = isFocused
            ? "rgba(37, 99, 235, 0.25)"
            : "rgba(107, 114, 128, 0.2)";

            for (const line of allLines) {
                let penX = line.startX;
                for (const g of line.glyphs) {
                    if (g.globalPos >= from && g.globalPos < to) {
                        const topY = line.baselineY - g.style.fontSize * 0.9;
                        const boxH = g.style.fontSize * 1.4;
                        ctx.fillRect(penX, topY, g.advancePx, boxH);

                        minX = Math.min(minX, penX);
                        maxX = Math.max(maxX, penX + g.advancePx);
                        minY = Math.min(minY, topY);
                        maxY = Math.max(maxY, topY + boxH);
                    }
                    penX += g.advancePx;
                }
            }

            if (minX < Infinity) {
                const cRect = canvas.getBoundingClientRect();
                nextDomRect = new DOMRect(
                    cRect.left + minX,
                    cRect.top + minY,
                    Math.max(1, maxX - minX),
                                          Math.max(1, maxY - minY)
                );
            }
        }
        canvasSelectionRectRef.current = nextDomRect;

        // Pass B: Draw Rust-shaped glyphs with inline Bold, Italic, Underline, Color
        for (const line of allLines) {
            let penX = line.startX;
            for (const g of line.glyphs) {
                ctx.fillStyle = g.style.color;
                ctx.strokeStyle = g.style.color;

                if (g.path_d && g.path_d.length > 0) {
                    const drawX = penX + g.x_offset * g.scale;
                    const drawY = line.baselineY - g.y_offset * g.scale;
                    const path = new Path2D(g.path_d);

                    ctx.save();
                    ctx.translate(drawX, drawY);
                    ctx.scale(g.scale, -g.scale);

                    if (g.style.italic) {
                        ctx.transform(1, 0, 0.2, 1, 0, 0);
                    }
                    if (g.style.bold) {
                        ctx.lineWidth = 0.65 / g.scale;
                        ctx.lineJoin = "round";
                        ctx.stroke(path);
                    }

                    ctx.fill(path);
                    ctx.restore();
                }

                if (g.style.underline) {
                    ctx.lineWidth = Math.max(1, g.style.fontSize * 0.05);
                    ctx.beginPath();
                    ctx.moveTo(penX, line.baselineY + g.style.fontSize * 0.25);
                    ctx.lineTo(penX + g.advancePx, line.baselineY + g.style.fontSize * 0.25);
                    ctx.stroke();
                }

                penX += g.advancePx;
            }
        }

        // Pass C: Blinking caret
        if (!readOnly && isFocused && caretVisible && empty && allLines.length > 0) {
            let targetLine = allLines[allLines.length - 1];
            for (const line of allLines) {
                if (head >= line.startGlobal && head <= line.endGlobal) {
                    targetLine = line;
                    break;
                }
            }

            let caretX = targetLine.startX;
            for (const g of targetLine.glyphs) {
                const shouldAdvance =
                targetLine.dir === "rtl" ? g.globalPos >= head : g.globalPos < head;
                if (shouldAdvance) caretX += g.advancePx;
            }

            ctx.strokeStyle = "#2563eb";
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(caretX, targetLine.baselineY - baseFontSize * 0.9);
            ctx.lineTo(caretX, targetLine.baselineY + baseFontSize * 0.45);
            ctx.stroke();
        }
    }, [shapedState, selectionRange, isFocused, caretVisible, readOnly, size, baseFontSize, lineHeightMult]);

    // Hit-test Canvas (clientX, clientY) -> global UTF-16 offset
    const hitTestCanvas = useCallback(
        (clientX: number, clientY: number): number => {
            const canvas = canvasRef.current;
            const lines = visualLinesRef.current;
            if (!canvas || lines.length === 0) return 0;

            const rect = canvas.getBoundingClientRect();
            const clickX = clientX - rect.left;
            const clickY = clientY - rect.top;

            let closestLine = lines[0];
            let minDistY = Infinity;
            for (const line of lines) {
                const distY = Math.abs(
                    clickY - (line.baselineY - baseFontSize * 0.25)
                );
                if (distY < minDistY) {
                    minDistY = distY;
                    closestLine = line;
                }
            }

            let targetGlobal =
            closestLine.dir === "rtl"
            ? closestLine.endGlobal
            : closestLine.startGlobal;
            let bestDistX = Math.abs(clickX - closestLine.startX);

            let penX = closestLine.startX;
            for (const g of closestLine.glyphs) {
                const edgeX = penX + g.advancePx;
                const dist = Math.abs(clickX - edgeX);
                if (dist < bestDistX) {
                    bestDistX = dist;
                    targetGlobal = closestLine.dir === "rtl" ? g.globalPos : g.globalPos + 1;
                }
                penX = edgeX;
            }

            return targetGlobal;
        },
        [baseFontSize]
    );

    const setDomSelectionOffsets = useCallback((anchorGlobal: number, focusGlobal: number) => {
        const el = hostRef.current;
        if (!el) return;
        const sel = window.getSelection();
        if (!sel) return;

        const a = globalOffsetToDomPoint(
            el,
            anchorGlobal,
            shapedState.segments,
            shapedState.paragraphs
        );
        const f = globalOffsetToDomPoint(
            el,
            focusGlobal,
            shapedState.segments,
            shapedState.paragraphs
        );

        if (typeof sel.setBaseAndExtent === "function") {
            sel.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
        } else {
            const range = document.createRange();
            const [start, end] = anchorGlobal <= focusGlobal ? [a, f] : [f, a];
            range.setStart(start.node, start.offset);
            range.setEnd(end.node, end.offset);
            sel.removeAllRanges();
            sel.addRange(range);
        }
        syncSelectionFromDom();
    }, [shapedState.segments, shapedState.paragraphs, syncSelectionFromDom]);

    useEffect(() => {
        const onMove = (e: MouseEvent) => {
            if (!isDraggingRef.current) return;
            const headGlobal = hitTestCanvas(e.clientX, e.clientY);
            setDomSelectionOffsets(dragAnchorGlobalRef.current, headGlobal);
        };
        const onUp = () => {
            isDraggingRef.current = false;
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };
    }, [hitTestCanvas, setDomSelectionOffsets]);

    const handleCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (readOnly || e.button === 2) return;
        e.preventDefault();
        hostRef.current?.focus({ preventScroll: true });

        const clickedGlobal = hitTestCanvas(e.clientX, e.clientY);
        const anchorGlobal = e.shiftKey ? selectionRange.from : clickedGlobal;

        isDraggingRef.current = true;
        dragAnchorGlobalRef.current = anchorGlobal;
        setDomSelectionOffsets(anchorGlobal, clickedGlobal);
    };

    // Right-click: ensure a valid DOM selection inside `.text-frame-edit` and
    // forward the `contextmenu` event to `hostRef` so `SelectionMenu.tsx` opens.
    const handleCanvasContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (readOnly) return;
        e.preventDefault();
        const host = hostRef.current;
        if (!host) return;
        host.focus({ preventScroll: true });

        if (selectionRange.empty) {
            const pos = hitTestCanvas(e.clientX, e.clientY);
            const text = host.innerText;
            // Select the word around `pos` so `SelectionMenu` (which requires non-collapsed) opens
            let start = pos;
            let end = pos;
            while (start > 0 && !/\s/.test(text[start - 1])) start--;
            while (end < text.length && !/\s/.test(text[end])) end++;
            if (start < end) {
                setDomSelectionOffsets(start, end);
            }
        }

        host.dispatchEvent(
            new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: e.clientX,
                clientY: e.clientY,
            })
        );
    };

    return (
        <div
        ref={wrapperRef}
        style={{
            position: "relative",
            width: "100%",
            height: "100%",
            overflow: "hidden",
        }}
        >
        {/* Invisible DOM model: receives focus, keyboard, IME, execCommand, and SelectionMenu */}
        <div
        ref={hostRef}
        className="text-frame-edit"
        data-frame-id={frameId}
        contentEditable={!readOnly}
        role={readOnly ? undefined : "textbox"}
        aria-label={readOnly ? undefined : "Document text"}
        aria-multiline={readOnly ? undefined : true}
        suppressContentEditableWarning
        dir={dir}
        lang={lang}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        // @ts-expect-error WebKit attribute
        autocorrect="off"
        style={{
            ...style,
            position: "absolute",
            inset: 0,
            opacity: 0,
            pointerEvents: "none",
            color: "transparent",
            caretColor: "transparent",
            userSelect: "text",
            overflow: "hidden",
        }}
        onInput={emit}
        onKeyUp={syncSelectionFromDom}
        onFocus={() => {
            setIsFocused(true);
            syncSelectionFromDom();
        }}
        onBlur={() => setIsFocused(false)}
        />

        {/* Visible Rust-shaped Nastaliq Canvas */}
        <canvas
        ref={canvasRef}
        onMouseDown={handleCanvasMouseDown}
        onContextMenu={handleCanvasContextMenu}
        style={{
            position: "relative",
            width: "100%",
            height: "100%",
            display: "block",
            pointerEvents: readOnly ? "none" : "auto",
            cursor: readOnly ? "default" : "text",
            userSelect: "none",
            WebkitUserSelect: "none",
        }}
        />
        </div>
    );
}
