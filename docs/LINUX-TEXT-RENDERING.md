# Text rendering on Linux

On Linux the desktop app runs in WebKitGTK. Since version 2.46, when WebKitGTK
moved to the Skia renderer, it paints every glyph of a run on one baseline and
drops the vertical offsets the shaper produced
([WebKit bug 255972](https://bugs.webkit.org/show_bug.cgi?id=255972)). Shaping
itself, advances and line breaks are right. What is lost is what Arabic script
depends on most: Nastaliq's cascade, and the placement of dots and diacritics.
It affects all text the webview paints, not only editable text.

![Write mode before and after](images/linux-write-mode.png)

## What Harfsaz does about it

Write mode keeps the webview's editor for typing, the caret, selection and line
breaking. On an affected engine its glyphs are made transparent and a canvas
above it paints the same text, run by run, at the positions the webview chose,
with outlines from the Rust shaper (`shape_overlay` in `src-tauri/src/shaping.rs`,
the shaper Print preview and vector PDF export already use). The code is in
`src/editor/shapedText.ts`.

- **Detection is measured, not sniffed.** At startup the app paints six joined
  behs and two in Noto Nastaliq Urdu and compares their ink height (about 1.6x
  on a correct engine, about 1.0x on a flat one). When WebKitGTK ships a fix the
  overlay turns itself off. On engines that paint correctly (Windows, macOS)
  that one measurement is all that runs.
- **If the shaper cannot be reached** the editor goes back to the webview's own
  text for the rest of the session, so text is never invisible.
- **Override** for support and testing: in the web inspector run
  `localStorage.setItem("harfsaz.shapedText", "off")` (or `"on"`) and reload.

## Known limits

- Raster PDF export, used for documents with rich layout (lists, tables, page
  numbers), is drawn by the webview and is still flat on Linux. Vector export
  and Print preview of plain frames use the Rust shaper and are correct.
- The inline proofreading review view and interface labels are painted by the
  webview.
- Text in a font Harfsaz does not bundle, or characters the chosen font lacks,
  are painted by the webview as before.
- The web editor opened in a WebKitGTK browser (GNOME Web) has no Rust shaper
  and is unchanged.

## Testing without a Linux desktop

The fix was checked in a Debian 13 container with WebKitGTK 2.54.5 under Xvfb,
comparing screenshots of the editor with the overlay on and off, and against
`hb-view` output for the same text and font.
