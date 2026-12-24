// pdf.js wrapper: open documents, render pages to canvases through a single serial queue
// (keeps memory flat on iPad), read metadata/outline, analyse cover colours.

import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import { onRight } from './leaves.js';

const base = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';

const DOC_OPTS = {
  cMapUrl: base + 'cmaps/',
  cMapPacked: true,
  standardFontDataUrl: base + 'standard_fonts/',
  isEvalSupported: false,
  disableAutoFetch: true,
  enableXfa: false,
};

export async function openPdf(bytes) {
  // pdf.js transfers (detaches) the buffer it is given, so hand it a copy.
  const data = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes.slice(0));
  const task = pdfjsLib.getDocument({ data, ...DOC_OPTS });
  return task.promise;
}

export async function readMeta(doc, fileName) {
  let title = '';
  let author = '';
  try {
    const md = await doc.getMetadata();
    const info = md && md.info ? md.info : {};
    title = (info.Title || '').trim();
    author = (info.Author || '').trim();
    if (md && md.metadata) {
      title = title || (md.metadata.get('dc:title') || '').trim();
      author = author || (md.metadata.get('dc:creator') || '').toString().trim();
    }
  } catch {}
  const clean = (s) => s.replace(/\s+/g, ' ').replace(/^untitled$/i, '').trim();
  title = clean(title);
  author = clean(author);
  // Titles like "Microsoft Word - foo.docx" or file paths are useless — prefer the file name.
  // "Author - Title.pdf" is a common naming scheme
  const base = (fileName || '').replace(/\.pdf$/i, '').replace(/_/g, ' ').trim();
  const named = base.match(/^(.{2,60}?)\s+[-–—]\s+(.{2,})$/);
  const looksLikeFile = /\.(docx?|pdf|tex|indd|pages|html?|txt|rtf|odt|md|qxd)$/i.test(title) || /^(microsoft word|untitled|document\d*$)/i.test(title);
  if (!title || looksLikeFile || title.length < 2) {
    if (named) {
      title = named[2].trim();
      if (!author) author = named[1].trim();
    } else title = prettyFileName(fileName);
  } else if (!author && named) {
    const a = named[2].trim().toLowerCase();
    const b = title.toLowerCase();
    if (a.startsWith(b.slice(0, 8)) || b.startsWith(a.slice(0, 8))) author = named[1].trim();
  }
  const [pageW, pageH] = await usualShape(doc);
  const vp = (await doc.getPage(1)).getViewport({ scale: 1 });
  return { title, author, pages: doc.numPages, aspect: pageW / pageH, pageW, pageH, coverAspect: vp.width / vp.height };
}

/**
 * The shape most of its pages have: the median of a few, spread over the book. A scan's all differ a little, and its first
 * is often the cover.
 */
async function usualShape(doc) {
  const n = doc.numPages;
  const at = n < 4 ? [1] : [...new Set([0.12, 0.25, 0.38, 0.5, 0.62, 0.75, 0.88].map((k) => Math.round(1 + k * (n - 1))))];
  const shapes = [];
  for (const p of at) {
    const v = (await doc.getPage(p)).getViewport({ scale: 1 });
    shapes.push([v.width, v.height]);
  }
  shapes.sort((a, b) => a[0] / a[1] - b[0] / b[1]);
  return shapes[shapes.length >> 1];
}

export function prettyFileName(name = 'Untitled') {
  return (
    name
      .replace(/\.pdf$/i, '')
      .replace(/[_]+/g, ' ')
      .replace(/\s*-\s*/g, ' – ')
      .replace(/\s+/g, ' ')
      .trim() || 'Untitled'
  );
}

export async function readOutline(doc) {
  try {
    const outline = await doc.getOutline();
    if (!outline) return [];
    const out = [];
    const walk = async (items, depth) => {
      for (const it of items) {
        if (out.length > 400) return;
        let page = null;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await doc.getDestination(dest);
          if (Array.isArray(dest) && dest[0]) {
            page = typeof dest[0] === 'number' ? dest[0] + 1 : (await doc.getPageIndex(dest[0])) + 1;
          }
        } catch {}
        out.push({ title: (it.title || '').trim(), page, depth });
        if (it.items && it.items.length && depth < 3) await walk(it.items, depth + 1);
      }
    };
    await walk(outline, 0);
    return out.filter((o) => o.title);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// The render queue. Every page render goes through here, one at a time, so only one big canvas exists at once; for a scan
// whose pages take long to unpack, two at a time (`lanes`), each in a worker of its own (pages.js).

class RenderQueue {
  constructor() {
    this.jobs = [];
    this.lanes = 1;
    this.running = new Map(); // lane → job
  }
  push(job) {
    // job: { key, priority, ahead?, run: async (lane) => any }
    const existing = this.jobs.find((j) => j.key === job.key);
    if (existing) {
      existing.priority = Math.min(existing.priority, job.priority);
      existing.ahead = existing.ahead && job.ahead;
      return existing.promise;
    }
    for (const j of this.running.values()) if (j.key === job.key) return j.promise;
    job.promise = new Promise((res, rej) => {
      job.resolve = res;
      job.reject = rej;
    });
    this.jobs.push(job);
    this.pump();
    return job.promise;
  }
  cancelWhere(pred) {
    this.jobs = this.jobs.filter((j) => {
      if (pred(j)) {
        j.reject(new Error('cancelled'));
        return false;
      }
      return true;
    });
  }
  pump() {
    while (this.jobs.length && this.running.size < this.lanes) {
      this.jobs.sort((a, b) => a.priority - b.priority);
      const job = this.jobs.shift();
      let lane = 0;
      while (this.running.has(lane)) lane++;
      this.running.set(lane, job);
      this.work(job, lane);
    }
  }
  async work(job, lane) {
    try {
      job.resolve(await job.run(lane));
    } catch (e) {
      job.reject(e);
    }
    // yield to the frame loop between renders
    await new Promise((r) => setTimeout(r, 0));
    this.running.delete(lane);
    this.pump();
  }
}

export const renderQueue = new RenderQueue();

/**
 * Render a page into a canvas whose size fits `boxW × boxH` (the book's page box, so pages of
 * other sizes are letterboxed on paper instead of stretched).
 */
export async function renderPageToCanvas(doc, pageNum, boxW, boxH, { background = '#ffffff' } = {}) {
  const page = await doc.getPage(pageNum);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(boxW / vp1.width, boxH / vp1.height);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(boxW);
  canvas.height = Math.round(boxH);
  const ctx = canvas.getContext('2d'); // (not `alpha: false`: letters would get a flat screen's coloured fringes)
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const ox = Math.round((canvas.width - vp.width) / 2);
  const oy = Math.round((canvas.height - vp.height) / 2);
  ctx.save();
  ctx.translate(ox, oy);
  await page.render({ canvasContext: ctx, viewport: vp, intent: 'display', annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;
  ctx.restore();
  page.cleanup();
  if (canvas.width - vp.width >= 2) paperBeyond(canvas, ox, vp.width, true);
  if (canvas.height - vp.height >= 2) paperBeyond(canvas, oy, vp.height, false);
  return canvas;
}

/**
 * A page of another shape than the book's leaves a strip free on two sides: its own paper goes on there, as it is along its
 * edge (a scan's yellowed margin, a slide's ground), so that no white bar shows.
 */
function paperBeyond(canvas, from, size, across) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const long = across ? H : W;
  const n = Math.max(2, Math.round(long / 40));
  const c = document.createElement('canvas');
  c.width = across ? 1 : n;
  c.height = across ? n : 1;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  ctx.imageSmoothingQuality = 'high';
  const deep = Math.max(3, Math.round((across ? W : H) * 0.012));
  for (const far of [false, true]) {
    const gap = far ? (across ? W : H) - (from + size) : from;
    if (gap < 1) continue;
    const at = Math.round(far ? from + size - deep - 2 : from + 2);
    // (cut out first: shrunk straight from the page, what lies beside the strip would get into it)
    const cut = document.createElement('canvas');
    cut.width = across ? deep : W;
    cut.height = across ? H : deep;
    cut.getContext('2d').drawImage(canvas, across ? -at : 0, across ? 0 : -at);
    x.drawImage(cut, 0, 0, c.width, c.height);
    cut.width = cut.height = 1;
    // where something dark lies along the edge (a scanner's shadow, a rule, letters) the lighter paper beside it goes on
    const im = x.getImageData(0, 0, c.width, c.height);
    const lum = (i) => im.data[i * 4] + im.data[i * 4 + 1] + im.data[i * 4 + 2];
    const order = [...Array(n).keys()].sort((a, b) => lum(b) - lum(a));
    const usual = order[Math.floor(n * 0.35)];
    for (let i = 0; i < n; i++) if (lum(i) < 0.86 * lum(usual)) for (let k = 0; k < 3; k++) im.data[i * 4 + k] = im.data[usual * 4 + k];
    x.putImageData(im, 0, 0);
    const to = Math.ceil(gap) + 1;
    if (across) ctx.drawImage(c, 0, 0, 1, n, far ? W - to : 0, 0, to, H);
    else ctx.drawImage(c, 0, 0, n, 1, 0, far ? H - to : 0, W, to);
  }
}

// ---------------------------------------------------------------------------------------------
// The colour of the paper a PDF shows (a scan's yellowed pages; white for a born-digital book)

/**
 * A page's own paper, from its margins: a ring inside the edge (clear of a dark scanner border), its lighter
 * half (clear of the ink). [r, g, b] 0…255, or null.
 */
export function marginTone(canvas) {
  const w = 40;
  const h = Math.max(8, Math.round((w * canvas.height) / canvas.width));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(canvas, 0, 0, w, h);
  const px = x.getImageData(0, 0, w, h).data;
  const ring = [];
  for (let y = 0; y < h; y++)
    for (let i = 0; i < w; i++) {
      const fx = i / w;
      const fy = y / h;
      const inMargin = (fx > 0.05 && fx < 0.11) || (fx > 0.89 && fx < 0.95) || (fy > 0.04 && fy < 0.08) || (fy > 0.92 && fy < 0.96);
      if (!inMargin) continue;
      const o = (y * w + i) * 4;
      ring.push([px[o], px[o + 1], px[o + 2]]);
    }
  if (!ring.length) return null;
  ring.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]));
  const top = ring.slice(0, Math.max(1, Math.floor(ring.length * 0.5)));
  return [0, 1, 2].map((ch) => top.reduce((sum, p) => sum + p[ch], 0) / top.length);
}

/** The paper of several pages' samples: their median, channel by channel, as '#rrggbb'. */
export function toneOf(samples) {
  if (!samples.length) return null;
  const mid = Math.floor(samples.length / 2);
  const m = [0, 1, 2].map((ch) => samples.map((p) => p[ch]).sort((a, b) => a - b)[mid]);
  return '#' + m.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
}

/**
 * How far a page's text stays clear of the spine: its inner margin, as a share of the page's width (0 … ⅓), or null if it
 * has too little text to tell. Letters are told from a scan's shadow in the fold by how they come and go down the page.
 */
export function innerMargin(canvas, right) {
  const w = 160;
  const h = Math.max(40, Math.round((w * canvas.height) / canvas.width));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.drawImage(canvas, 0, 0, w, h);
  const px = x.getImageData(0, 0, w, h).data;
  const R = 7; // rows either way in which a letter's own paper is looked for
  const y0 = Math.round(0.08 * h);
  const y1 = Math.round(0.92 * h);
  const ink = new Float32Array(w); // per column, counted from the spine: how much of its height is letters
  const L = new Float32Array(h);
  for (let i = 0; i < w; i++) {
    const col = right ? i : w - 1 - i;
    for (let y = 0; y < h; y++) {
      const o = (y * w + col) * 4;
      L[y] = 0.3 * px[o] + 0.59 * px[o + 1] + 0.11 * px[o + 2];
    }
    let k = 0;
    for (let y = y0; y < y1; y++) {
      let paper = 0;
      for (let j = Math.max(0, y - R); j <= Math.min(h - 1, y + R); j++) if (L[j] > paper) paper = L[j];
      if (paper > 60 && L[y] < 0.86 * paper) k++;
    }
    ink[i] = k / (y1 - y0);
  }
  const at = (i) => (ink[Math.max(0, i - 1)] + ink[i] + ink[Math.min(w - 1, i + 1)]) / 3;
  const inside = Array.from({ length: w / 2 }, (_, i) => at(w / 4 + i)).sort((a, b) => a - b);
  const usual = inside[inside.length >> 1];
  if (usual < 0.06) return null;
  const least = 0.4 * usual;
  for (let i = 1; i < w / 3; i++) if (at(i) > least && (at(i + 1) + at(i + 2) + at(i + 3)) / 3 > least) return i / w;
  return 1 / 3;
}

/** A book's inner margin from several pages' [n, innerMargin]: the narrower of its right-hand and left-hand pages'. */
export function innerOf(samples) {
  const usual = [1, 0].map((odd) => {
    const v = samples.filter(([n, m]) => n % 2 === odd && m != null).map((s) => s[1]).sort((a, b) => a - b);
    return v.length > 1 ? v[v.length >> 1] : 1 / 3; // (one page alone may be a heading or a picture)
  });
  return Math.round(Math.min(...usual) * 1000) / 1000;
}

/**
 * What a PDF's pages say about the book, measured soon after import: the colour of their paper ('#rrggbb'), so the page
 * block has it on the shelf before the book is first opened, and how near the text comes to the spine. Small renders of
 * two right-hand and two left-hand pages from its middle (its first leaves are often another paper), each at its own shape.
 */
export async function samplePages(doc, from = 1) {
  const n = doc.numPages;
  const tones = [];
  const inner = [];
  const pages = [0.5, 0.3, 0.7, 0.4].map((k, i) => {
    const p = Math.round(1 + k * (n - 1));
    return Math.max(1, Math.min(n, p % 2 === i % 2 ? p + 1 : p)); // (right, left, right, left)
  });
  for (const p of new Set(pages)) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const w = 320;
    const c = await renderPageToCanvas(doc, p, w, Math.max(8, Math.round((w * vp.height) / vp.width)));
    const t = marginTone(c);
    if (t) tones.push(t);
    inner.push([p, innerMargin(c, onRight(from, p))]);
    c.width = c.height = 1;
  }
  return { tone: toneOf(tones), inner: innerOf(inner) };
}
/** Which way a book's pageTone was measured (meta.toneV): before 2, on its first leaves. */
export const TONE_V = 2;

// ---------------------------------------------------------------------------------------------
// Colour analysis of the cover

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

/**
 * Decide whether page 1 is a designed cover (full-bleed colour/imagery) or a plain title page,
 * and pick colours for the cloth binding.
 */
export function analyseCover(canvas) {
  const w = 48;
  const h = Math.max(8, Math.round((canvas.height / canvas.width) * w));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  let inked = 0;
  let satSum = 0;
  const buckets = new Map();
  let edge = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const [hh, s, l] = rgbToHsl(r, g, b);
      satSum += s;
      if (l < 0.86 || s > 0.25) inked++;
      if (x < 4) {
        edge[0] += r;
        edge[1] += g;
        edge[2] += b;
        edge[3]++;
      }
      // coarse colour buckets for a dominant colour
      const key = `${Math.round(r / 32)},${Math.round(g / 32)},${Math.round(b / 32)}`;
      const bk = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0, s: 0 };
      bk.n++;
      bk.r += r;
      bk.g += g;
      bk.b += b;
      bk.s += s;
      buckets.set(key, bk);
    }
  }
  const total = w * h;
  const inkFrac = inked / total;
  const meanSat = satSum / total;
  const designed = inkFrac > 0.5 || (meanSat > 0.2 && inkFrac > 0.3);
  // dominant non-white bucket, weighted by saturation so a coloured block beats grey text
  let best = null;
  let bestScore = -1;
  for (const bk of buckets.values()) {
    const r = bk.r / bk.n;
    const g = bk.g / bk.n;
    const b = bk.b / bk.n;
    const [, s, l] = rgbToHsl(r, g, b);
    if (l > 0.9) continue;
    const score = bk.n * (0.35 + s);
    if (score > bestScore) {
      bestScore = score;
      best = [r, g, b];
    }
  }
  const edgeColor = edge[3] ? [edge[0] / edge[3], edge[1] / edge[3], edge[2] / edge[3]] : best;
  const hex = (rgb) => (rgb ? '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('') : null);
  return { designed, inkFrac, meanSat, dominant: hex(best), edge: hex(edgeColor) };
}

export async function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.86) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
}
