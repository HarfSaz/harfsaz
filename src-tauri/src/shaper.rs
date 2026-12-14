use rustybuzz::ttf_parser::{GlyphId, OutlineBuilder};
use rustybuzz::{Direction, Face, UnicodeBuffer};
use serde::Serialize;
use std::fmt::Write;
use std::sync::OnceLock;

/// Path to the bundled Nastaliq font on disk.
/// Alternative for zero-runtime-path-issues: embed the font directly in the binary with:
/// `static FONT_BYTES: &[u8] = include_bytes!("../fonts/NotoNastaliqUrdu-Regular.ttf");`
const DEFAULT_FONT_PATH: &str = "fonts/NotoNastaliqUrdu-Regular.ttf";

/// Global thread-safe cache for the font file bytes.
/// `OnceLock` ensures we read the `.ttf` from disk only once, not on every keystroke.
static FONT_CACHE: OnceLock<Vec<u8>> = OnceLock::new();

/// Represents a single shaped glyph ready for HTML5 `<canvas>` `Path2D` rendering.
/// `#[derive(Serialize)]` lets Tauri automatically convert this struct into JSON for React.
#[derive(Debug, Clone, Serialize)]
pub struct GlyphPath {
    /// SVG path string (e.g., "M120 450 L300 450 ... Z ") extracted from the font's `glyf`/`CFF` table.
    pub path_d: String,
    /// Horizontal/vertical positioning adjustments in font design units (crucial for Nastaliq stacking).
    pub x_offset: i32,
    pub y_offset: i32,
    /// How far to advance the drawing pen after this glyph (in font design units).
    pub x_advance: i32,
    pub y_advance: i32,
    /// UTF-8 byte index in the original input string (used for mapping cursor/selection offsets).
    pub cluster: u32,
    /// Font's EM square size (typically 1000 or 2048), used by the frontend to scale to pixels.
    pub units_per_em: u16,
}

/// Adapter that implements `ttf_parser::OutlineBuilder` to record vector curves
/// into an SVG path string compatible with the browser's `new Path2D(path_d)`.
struct SvgPathBuilder {
    path: String,
}

impl SvgPathBuilder {
    fn new() -> Self {
        Self {
            // Pre-allocate a small buffer to reduce reallocations per glyph.
            path: String::with_capacity(128),
        }
    }
}

impl OutlineBuilder for SvgPathBuilder {
    fn move_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.path, "M{:.2} {:.2} ", x, y);
    }

    fn line_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.path, "L{:.2} {:.2} ", x, y);
    }

    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let _ = write!(self.path, "Q{:.2} {:.2} {:.2} {:.2} ", x1, y1, x, y);
    }

    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let _ = write!(
            self.path,
            "C{:.2} {:.2} {:.2} {:.2} {:.2} {:.2} ",
            x1, y1, x2, y2, x, y
        );
    }

    fn close(&mut self) {
        self.path.push_str("Z ");
    }
}

/// Loads the font bytes once and returns a borrowed slice (`&'static [u8]`).
fn load_font_bytes() -> Result<&'static [u8], String> {
    if let Some(bytes) = FONT_CACHE.get() {
        return Ok(bytes.as_slice());
    }

    let bytes = std::fs::read(DEFAULT_FONT_PATH)
    .map_err(|e| format!("Could not read font at '{}': {}", DEFAULT_FONT_PATH, e))?;

    // Ignore race if another thread initialized it simultaneously; `get()` will succeed.
    let _ = FONT_CACHE.set(bytes);
    FONT_CACHE
    .get()
    .map(|b| b.as_slice())
    .ok_or_else(|| "Failed to cache font bytes".to_string())
}

/// Shapes `text` using `rustybuzz` (HarfBuzz algorithm) and extracts vector glyph outlines
/// via `ttf_parser::OutlineBuilder`.
pub fn shape_to_glyph_paths(text: &str) -> Result<Vec<GlyphPath>, String> {
    if text.is_empty() {
        return Ok(Vec::new());
    }

    let font_bytes = load_font_bytes()?;

    // Parsing a `Face` from cached bytes is zero-copy and very fast (microseconds).
    let face = Face::from_slice(font_bytes, 0)
    .ok_or_else(|| "Invalid TTF/OTF font data".to_string())?;

    let units_per_em = face.units_per_em();

    // 1. Prepare the shaping buffer with explicit RTL + Arabic script properties
    //    so OpenType Nastaliq features (`curs`, `calt`, `liga`, `mkmk`) are applied.
    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(text);
    buffer.set_direction(Direction::RightToLeft);
    buffer.set_script(rustybuzz::script::ARABIC);
    buffer.guess_segment_properties();

    // 2. Run OpenType shaping. `glyph_buffer` holds glyphs in *visual* left-to-right order.
    let glyph_buffer = rustybuzz::shape(&face, &[], buffer);
    let infos = glyph_buffer.glyph_infos();
    let positions = glyph_buffer.glyph_positions();

    // 3. Extract the vector outline for each shaped glyph ID.
    let mut glyphs = Vec::with_capacity(infos.len());

    for (info, pos) in infos.iter().zip(positions.iter()) {
        let mut builder = SvgPathBuilder::new();

        // `outline_glyph` invokes our `OutlineBuilder` callbacks for this glyph.
        // Whitespace glyphs have no outline and return `None`, leaving `builder.path` empty.
        face.outline_glyph(GlyphId(info.glyph_id as u16), &mut builder);

        glyphs.push(GlyphPath {
            path_d: builder.path,
            x_offset: pos.x_offset,
            y_offset: pos.y_offset,
            x_advance: pos.x_advance,
            y_advance: pos.y_advance,
            cluster: info.cluster,
            units_per_em: units_per_em as u16,
        });
    }

    Ok(glyphs)
}
