// Printing from the web editor.
//
// The browser prints whatever is on screen, which for the editor is the whole
// application: menus, toolbars and a clipped slice of the page. For the length
// of a print job the document's pages are copied, at their real size and free
// of editing chrome, into a container that is the only thing the print
// stylesheet shows (see `html.harfsaz-printing` in global.css). The copy is
// made on `beforeprint`, so the browser's own Ctrl/⌘+P is covered as well as
// the Print button.
import { ensureAllDocumentFonts, frameFontKeys } from "./font";
import { useDoc } from "./store";

const ROOT_CLASS = "harfsaz-print-root";
const ACTIVE_CLASS = "harfsaz-printing";
/** Editing aids inside a page that must never reach paper. */
const CHROME = ".harfsaz-chrome, .margin-guide, .overflow-marker, .frame-toolbar, .shaped-text-layer";

let grayscale = false;

/** The pages to print, or none while the editor is not the visible view. */
function visiblePages(): HTMLElement[] {
  const stage = document.querySelector<HTMLElement>(".canvas-stage");
  if (!stage || stage.getClientRects().length === 0) return [];
  return Array.from(stage.querySelectorAll<HTMLElement>(".page"));
}

/** A copy of one page that is safe to print: no chrome, nothing editable. */
export function printablePage(page: HTMLElement): HTMLElement {
  const copy = page.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(CHROME).forEach((node) => node.remove());
  copy.querySelectorAll("[contenteditable]").forEach((node) => node.removeAttribute("contenteditable"));
  copy.querySelectorAll("[data-empty]").forEach((node) => node.removeAttribute("data-empty"));
  copy.querySelectorAll(".text-frame.selected").forEach((node) => node.classList.remove("selected"));
  copy.style.cursor = "";
  return copy;
}

function clear() {
  document.documentElement.classList.remove(ACTIVE_CLASS);
  document.querySelectorAll(`.${ROOT_CLASS}`).forEach((node) => node.remove());
}

function prepare() {
  clear();
  const pages = visiblePages();
  if (pages.length === 0) return; // nothing of ours on screen: print the page as it is
  const first = useDoc.getState().pages[0];
  const root = document.createElement("div");
  root.className = ROOT_CLASS;
  if (grayscale) root.style.filter = "grayscale(1)";
  // The sheet takes the document's own paper size, with no browser margin: the
  // document's margins are already inside the page.
  const sheet = document.createElement("style");
  sheet.textContent = `@page { size: ${first?.width ?? 794}px ${first?.height ?? 1123}px; margin: 0; }`;
  root.append(sheet, ...pages.map(printablePage));
  document.body.append(root);
  document.documentElement.classList.add(ACTIVE_CLASS);
}

/** Make browser printing produce the document. Returns the uninstaller. */
export function installBrowserPrint(): () => void {
  const after = () => {
    grayscale = false;
    clear();
  };
  window.addEventListener("beforeprint", prepare);
  window.addEventListener("afterprint", after);
  return () => {
    window.removeEventListener("beforeprint", prepare);
    window.removeEventListener("afterprint", after);
    clear();
  };
}

/** Open the browser's print dialog on the document. */
export async function printInBrowser(options: { grayscale: boolean }): Promise<void> {
  if (visiblePages().length === 0) throw new Error("No pages to print.");
  // A font is only registered once a frame using it has mounted; wait for all
  // of them so no page prints in a fallback face.
  await ensureAllDocumentFonts(useDoc.getState().pages.flatMap((p) => p.frames.flatMap(frameFontKeys)));
  grayscale = options.grayscale;
  window.print();
}
