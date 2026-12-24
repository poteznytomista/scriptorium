// A clean two-page PDF spread that shares Folio's document, progress and annotation state.
import { setIcon } from './icons.js';
import { renderPageToCanvas, renderQueue } from './pdfdoc.js';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

export class FlatReader {
  constructor(app) {
    this.app = app;
    this.root = document.getElementById('flat-reader');
    this.spread = document.getElementById('flat-spread');
    this.turnSheet = document.getElementById('flat-turn');
    this.turnCanvas = this.turnSheet.querySelector('.flat-turn-front canvas');
    this.status = document.getElementById('flat-status');
    this.button = document.getElementById('rb-view');
    this.pages = [...this.root.querySelectorAll('.flat-page')].map((element) => ({
      element,
      pdf: element.querySelector('.flat-pdf'),
      ink: element.querySelector('.flat-ink'),
      number: null,
      page: null,
    }));
    this.active = false;
    this.generation = 0;
    this.signature = '';
    this.points = new Map();
    this.gesture = null;
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.turnTimer = 0;
    this.turnReady = false;
    this.turnElapsed = false;
    this.turnBusy = false;
    this.turnDuration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 660;
    this.pendingInk = new Set();
    this.error = null;
    this.previousBoth = null;
    this.wheelAt = 0;
    this.zoomRenderTimer = 0;
    const reader = app.reader;
    const next = reader.next.bind(reader);
    const prev = reader.prev.bind(reader);
    reader.next = (...args) => {
      app.ui.hideMarkCard();
      if (this.active && !this.canTurn()) return false;
      if (this.active) this.startTurn(1);
      const moved = next(...args);
      if (this.active && moved) this.settleReader();
      else if (this.active) this.cancelTurn();
      return moved;
    };
    reader.prev = (...args) => {
      app.ui.hideMarkCard();
      if (this.active && !this.canTurn()) return false;
      if (this.active) this.startTurn(-1);
      const moved = prev(...args);
      if (this.active && moved) this.settleReader();
      else if (this.active) this.cancelTurn();
      return moved;
    };
    const goToSpread = reader.goToSpread.bind(reader);
    reader.goToSpread = (...args) => {
      app.ui.hideMarkCard();
      const result = goToSpread(...args);
      if (this.active) this.settleReader();
      return result;
    };
    const close = reader.close.bind(reader);
    reader.close = (...args) => {
      app.ui.hideMarkCard();
      return close(...args);
    };
    this.button.addEventListener('click', () => this.setActive(!this.active));
    this.root.addEventListener('pointerdown', (e) => this.pointerDown(e));
    this.root.addEventListener('pointermove', (e) => this.pointerMove(e));
    this.root.addEventListener('pointerup', (e) => this.pointerUp(e));
    this.root.addEventListener('pointercancel', (e) => this.pointerUp(e));
    this.root.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    window.addEventListener('resize', () => {
      if (!this.active) return;
      requestAnimationFrame(() => {
        if (!this.active) return;
        this.layout();
        this.signature = '';
        this.render();
      });
    });
  }

  setActive(active, restore3d = true) {
    if (!this.app.reader.isOpen) return;
    if (!!active !== this.active) this.app.ui.hideMarkCard();
    if (active && !this.active && this.app.reader.phase === 'reading') this.settleReader();
    this.active = !!active;
    this.root.hidden = !this.active;
    const magnifierButton = document.getElementById('rb-mag');
    if (this.active && this.app.magnifier.enabled) this.app.toggleMagnifier();
    magnifierButton.disabled = this.active;
    if (this.active) {
      renderQueue.cancelWhere((job) => !job.flat);
      this.previousBoth = this.app.reader.both;
      document.body.dataset.readerView = 'flat';
      this.resetZoom();
      this.layout();
      this.render();
    } else {
      delete document.body.dataset.readerView;
      renderQueue.cancelWhere((job) => job.flat);
      this.generation++;
      this.signature = '';
      this.points.clear();
      this.gesture = null;
      this.resetZoom();
      if (this.previousBoth != null) {
        this.app.reader.both = this.previousBoth;
        this.previousBoth = null;
      }
      this.pages.forEach((slot) => {
        if (slot.pdf) {
          slot.pdf.width = 1;
          slot.pdf.height = 1;
        }
        if (slot.ink && slot.ink.dataset.folioLayer) {
          const fresh = document.createElement('canvas');
          fresh.className = 'flat-ink';
          fresh.setAttribute('aria-hidden', 'true');
          slot.ink.replaceWith(fresh);
          slot.ink = fresh;
        }
        slot.page = null;
        delete slot.element.dataset.loading;
      });
      this.status.hidden = true;
      this.cancelTurn();
      this.pendingInk.clear();
      if (restore3d) {
        this.app.reader.measureView();
        this.app.reader.home();
        this.app.reader.updateBar();
        this.app.reader.prefetchSpread(this.app.reader.s, 0);
        this.app.reader.refreshAllLeafTextures();
      }
    }
    setIcon(this.button, this.active ? 'book' : 'pages', this.active ? 'Widok książki 3D' : 'Widok samych stron');
    this.button.setAttribute('aria-pressed', String(this.active));
    this.app.invalidate();
  }

  hide() {
    if (this.active) this.setActive(false, false);
  }

  layout() {
    if (!this.active) return;
    const r = this.app.reader;
    if (r.alone > 0 && !r.both) {
      r.both = true;
      r.updateBar();
    }
    const aspect = Math.max(0.35, Math.min(1.35, (r.d && r.d.Wp / r.d.Hp) || r.meta?.aspect || 0.707));
    const availableW = Math.max(240, this.root.clientWidth - 40);
    const availableH = Math.max(180, this.root.clientHeight - 148);
    const pageW = Math.min(availableW / 2, availableH * aspect);
    const pageH = pageW / aspect;
    this.spread.style.width = `${Math.round(pageW * 2)}px`;
    this.spread.style.height = `${Math.round(pageH)}px`;
    this.spread.style.setProperty('--page-aspect', String(aspect));
    this.limitPan();
    this.applyTransform();
  }

  applyTransform() {
    this.spread.style.transform = `translate3d(${this.offsetX}px, ${this.offsetY}px, 0) scale(${this.scale})`;
  }

  resetZoom() {
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    if (this.spread) {
      this.spread.style.transformOrigin = 'center center';
      this.applyTransform();
    }
  }

  async render() {
    if (!this.active || !this.app.reader.isOpen) return;
    const r = this.app.reader;
    if (!r.doc || r.phase !== 'reading') {
      this.showStatus(this.error || 'Opening PDF…');
      return;
    }
    this.error = null;
    this.status.hidden = true;
    this.layout();
    const { left, right } = r.spreadPages();
    const nums = [left, right];
    const signature = `${r.meta.id}:${r.s}:${left || ''}:${right || ''}:${Math.round(this.spread.clientHeight)}:${Math.round(this.scale * 10)}`;
    if (signature === this.signature) {
      this.syncInk();
      this.turnReady = true;
      if (this.turnElapsed) this.finishTurn();
      return;
    }
    this.signature = signature;
    const gen = ++this.generation;
    this.detachInkLayers();
    this.pages.forEach((slot) => {
      slot.element.dataset.loading = 'true';
      slot.element.setAttribute('aria-busy', 'true');
    });
    const ratio = Math.min(window.devicePixelRatio || 1, 1.4);
    const renderH = Math.max(160, Math.min(2560, Math.round(this.spread.clientHeight * ratio * this.scale)));
    const doc = r.doc;
    const visit = r.visit;
    const pageAspect = r.d.Wp / r.d.Hp;
    renderQueue.cancelWhere((job) => job.flat && job.metaId === r.meta.id && job.generation < gen);
    const jobs = nums.map((n) => {
      if (!n) return Promise.resolve(null);
      return renderQueue.push({
        key: `flat:${r.meta.id}:${gen}:${n}:${renderH}`,
        page: n,
        priority: 0,
        ahead: false,
        flat: true,
        metaId: r.meta.id,
        generation: gen,
        run: async () => {
          if (!r.isOpen || r.doc !== doc || r.visit !== visit) throw new Error('stale');
          const canvas = await renderPageToCanvas(doc, n, Math.round(renderH * pageAspect), renderH);
          if (!r.isOpen || r.doc !== doc || r.visit !== visit) throw new Error('stale');
          return canvas;
        },
      });
    });
    const canvases = await Promise.all(jobs.map((p) => p.catch((err) => ({ error: err }))));
    if (!this.active || gen !== this.generation || !r.isOpen) return;
    canvases.forEach((canvas, i) => {
      const slot = this.pages[i];
      const page = nums[i];
      delete slot.element.dataset.loading;
      slot.element.setAttribute('aria-busy', 'false');
      slot.page = page;
      slot.element.dataset.page = page ? String(page) : '';
      slot.element.setAttribute('aria-label', page ? `Page ${page}` : 'Blank page');
      if (canvas && canvas.error) {
        slot.pdf.width = 1;
        slot.pdf.height = 1;
        slot.element.dataset.error = 'true';
      } else if (canvas) {
        canvas.className = 'flat-pdf';
        canvas.setAttribute('aria-hidden', 'true');
        slot.pdf.replaceWith(canvas);
        slot.pdf = canvas;
        delete slot.element.dataset.error;
      } else {
        slot.pdf.width = 1;
        slot.pdf.height = 1;
        delete slot.element.dataset.error;
      }
    });
    this.syncInk();
    this.turnReady = true;
    if (this.turnElapsed) this.finishTurn();
  }

  detachInkLayers() {
    for (const slot of this.pages) {
      const old = slot.ink;
      if (old.dataset.folioLayer) {
        const fresh = document.createElement('canvas');
        fresh.className = 'flat-ink';
        fresh.setAttribute('aria-hidden', 'true');
        old.replaceWith(fresh);
        slot.ink = fresh;
      } else {
        const ctx = old.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, old.width, old.height);
      }
      slot.page = null;
    }
  }

  syncInk(page = null) {
    if (!this.active) return;
    const r = this.app.reader;
    if (!r.ink) return;
    r.ink.flush();
    for (const slot of this.pages) {
      if (!slot.page || (page && slot.page !== page)) continue;
      const texture = r.ink.texture(slot.page);
      if (!texture) {
        if (slot.ink.dataset.folioLayer) {
          const fresh = document.createElement('canvas');
          fresh.className = 'flat-ink';
          fresh.setAttribute('aria-hidden', 'true');
          slot.ink.replaceWith(fresh);
          slot.ink = fresh;
        }
        continue;
      }
      const layer = r.ink.layers.get(slot.page);
      if (!layer) continue;
      if (slot.ink !== layer.canvas) {
        slot.ink.replaceWith(layer.canvas);
        slot.ink = layer.canvas;
      }
      slot.ink.className = 'flat-ink';
      slot.ink.dataset.folioLayer = 'true';
      slot.ink.dataset.page = String(slot.page);
      slot.ink.setAttribute('aria-hidden', 'true');
    }
  }

  marksChanged(page) {
    if (this.active) this.pendingInk.add(page);
  }

  inkDirty(page) {
    if (this.active) this.pendingInk.add(page);
  }

  syncPendingInk() {
    if (!this.active || !this.pendingInk.size) return;
    const pages = this.pendingInk;
    this.pendingInk = new Set();
    const r = this.app.reader;
    if (!r.ink) return;
    for (const page of pages) {
      const slot = this.pages.find((item) => item.page === page);
      if (!slot) continue;
      const texture = r.ink.texture(page);
      const layer = r.ink.layers.get(page);
      if (!texture || !layer) continue;
      if (slot.ink !== layer.canvas) {
        slot.ink.replaceWith(layer.canvas);
        slot.ink = layer.canvas;
      }
      slot.ink.className = 'flat-ink';
      slot.ink.dataset.folioLayer = 'true';
      slot.ink.dataset.page = String(page);
      slot.ink.setAttribute('aria-hidden', 'true');
    }
  }

  startTurn(dir) {
    if (!this.active) return;
    if (!this.app.reader.canTurn()) return;
    const source = this.pages[dir > 0 ? 1 : 0];
    this.app.reader.ink?.flush();
    const pdf = source && source.pdf;
    const ink = source && source.ink;
    if (pdf && pdf.width > 1 && pdf.height > 1) {
      const h = Math.min(768, pdf.height);
      const w = Math.max(1, Math.round((pdf.width / pdf.height) * h));
      this.turnCanvas.width = w;
      this.turnCanvas.height = h;
      const ctx = this.turnCanvas.getContext('2d');
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(pdf, 0, 0, w, h);
      if (ink && ink.width > 1 && ink.height > 1) ctx.drawImage(ink, 0, 0, w, h);
    } else {
      this.turnCanvas.width = 1;
      this.turnCanvas.height = 1;
    }
    clearTimeout(this.turnTimer);
    this.turnBusy = true;
    this.turnReady = false;
    this.turnElapsed = false;
    this.turnSheet.hidden = false;
    this.turnSheet.dataset.dark = String(document.body.dataset.darkPages === 'true');
    this.turnSheet.className = '';
    void this.turnSheet.offsetWidth;
    this.turnSheet.className = dir > 0 ? 'turning' : 'prev turning';
    this.turnTimer = setTimeout(() => {
      this.turnElapsed = true;
      if (this.turnReady) this.finishTurn();
    }, this.turnDuration);
  }

  finishTurn() {
    clearTimeout(this.turnTimer);
    this.turnBusy = false;
    this.turnSheet.className = '';
    this.turnSheet.hidden = true;
  }

  cancelTurn() {
    clearTimeout(this.turnTimer);
    this.turnBusy = false;
    this.turnReady = true;
    this.turnElapsed = true;
    this.turnSheet.className = '';
    this.turnSheet.hidden = true;
  }

  settleReader() {
    const r = this.app.reader;
    if (r.fan) r.moveBlock(Math.max(0, r.fan.total - r.fan.time));
    r.finishFlights(true);
  }

  canTurn() {
    return this.app.reader.canTurn() && !this.pages.some((slot) => slot.element.dataset.loading === 'true') && !(this.turnBusy && !this.turnReady);
  }

  pointerDown(e) {
    if (!this.active || !this.app.reader.isOpen) return;
    this.app.ui.hideMarkCard();
    if (this.app.ui.chromeHidden) this.app.ui.pokeChrome();
    if (e.target.closest('button')) return;
    const slot = e.target.closest('.flat-page');
    if (!slot) return;
    e.preventDefault();
    e.stopPropagation();
    if (slot.dataset.loading === 'true' || slot.dataset.error === 'true') return;
    try { this.root.setPointerCapture(e.pointerId); } catch {}
    const point = { id: e.pointerId, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t: performance.now(), slot };
    this.points.set(e.pointerId, point);
    if (this.gesture && this.gesture.type === 'ink') {
      if (e.pointerType === 'touch' && this.gesture.pointerType === 'touch') {
        const page = this.gesture.page;
        this.app.reader.ink.cancel();
        this.app.reader.ink.flush();
        this.syncInk(page);
        this.app.reader.updateBar();
        this.app.invalidate();
        this.gesture = null;
      } else return;
    }
    const r = this.app.reader;
    const page = Number(slot.dataset.page) || null;
    if (this.points.size >= 2) {
      const [a, b] = [...this.points.values()];
      this.gesture = { type: 'pinch', distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), scale: this.scale };
      return;
    }
    if (r.tool && page && (e.pointerType !== 'touch' || this.scale <= 1.01)) {
      const uv = this.pagePoint(slot, e.clientX, e.clientY);
      if (!uv) return;
      if (e.pointerType === 'touch') {
        // A horizontal finger drag turns a page even while a pen tool is selected.
        // A short drag draws on release; holding first enables longer finger strokes.
        this.gesture = {
          type: 'touch-tool', id: e.pointerId, page, slot, tool: r.tool,
          x: e.clientX, y: e.clientY, u: uv.u, v: uv.v,
          startedAt: performance.now(), samples: [{ u: uv.u, v: uv.v }], mode: 'pending',
        };
        return;
      }
      r.ink.texture(page);
      if (r.tool === 'eraser') r.ink.eraseAt(page, uv.u, uv.v);
      else r.ink.begin(page, r.tool, uv.u, uv.v, e.pointerType === 'pen' ? e.pressure : null, this.penTilt(e));
      this.gesture = { type: 'ink', id: e.pointerId, page, slot, tool: r.tool, pointerType: e.pointerType };
      r.updateBar();
      return;
    }
    if (this.scale > 1.01) {
      this.gesture = {
        type: 'pan', id: e.pointerId, slot, x: e.clientX, y: e.clientY,
        ox: this.offsetX, oy: this.offsetY, moved: false, tapEligible: true,
      };
    } else {
      this.gesture = { type: 'turn', id: e.pointerId, slot, x: e.clientX, y: e.clientY, moved: false };
    }
  }

  pointerMove(e) {
    const point = this.points.get(e.pointerId);
    const g = this.gesture;
    if (!point || !g || !this.active) return;
    e.preventDefault();
    e.stopPropagation();
    point.x = e.clientX;
    point.y = e.clientY;
    const r = this.app.reader;
    if (g.type === 'ink' && e.pointerId === g.id) {
      const events = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
      const samples = events.length ? [...events] : [e];
      const last = samples[samples.length - 1];
      if (!last || last.clientX !== e.clientX || last.clientY !== e.clientY) samples.push(e);
      for (const sample of samples) {
        const uv = this.pagePoint(g.slot, sample.clientX, sample.clientY);
        if (!uv) continue;
        if (g.tool === 'eraser') r.ink.eraseAt(g.page, uv.u, uv.v);
        else if (r.ink.live && r.ink.live.page === g.page) {
          r.ink.extend(uv.u, uv.v, sample.pointerType === 'pen' ? sample.pressure : null, this.penTilt(sample));
        }
      }
      return;
    }
    if (g.type === 'pinch' && this.points.size >= 2) {
      const [a, b] = [...this.points.values()];
      const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      this.scale = clamp(g.scale * distance / g.distance, 1, 3.5);
      this.applyTransform();
      return;
    }
    if (g.type === 'touch-tool' && e.pointerId === g.id) {
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      const horizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
      const events = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
      const samples = events.length ? [...events] : [e];
      const lastEvent = samples[samples.length - 1];
      if (!lastEvent || lastEvent.clientX !== e.clientX || lastEvent.clientY !== e.clientY) samples.push(e);
      for (const sample of samples) {
        const uv = this.pagePoint(g.slot, sample.clientX, sample.clientY);
        if (!uv) continue;
        const last = g.samples[g.samples.length - 1];
        if (!last || Math.hypot(uv.u - last.u, uv.v - last.v) > 0.001) g.samples.push(uv);
      }
      if (g.mode === 'draw') {
        if (g.tool !== 'eraser') this.startTouchInk(g, e);
        return;
      }
      if (performance.now() - g.startedAt > 420) {
        g.mode = 'draw';
        if (g.tool !== 'eraser') this.startTouchInk(g, e);
        return;
      }
      if (horizontal && Math.abs(dx) > 52) {
        this.gesture = { type: 'turn', id: g.id, slot: g.slot, x: g.x, y: g.y, moved: true };
        return;
      }
      if (!horizontal && Math.hypot(dx, dy) > 7) {
        g.mode = 'draw';
        if (g.tool !== 'eraser') this.startTouchInk(g, e);
      }
      return;
    }
    if (g.type === 'pan' && e.pointerId === this.points.keys().next().value) {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) > 9) g.moved = true;
      this.offsetX = g.ox + e.clientX - g.x;
      this.offsetY = g.oy + e.clientY - g.y;
      this.limitPan();
      this.applyTransform();
      return;
    }
    if (g.type === 'turn' && e.pointerId === g.id) {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) > 9) g.moved = true;
    }
  }

  pointerUp(e) {
    const point = this.points.get(e.pointerId);
    const g = this.gesture;
    if (!point) return;
    e.preventDefault();
    e.stopPropagation();
    this.points.delete(e.pointerId);
    if (!g) return;
    if (g.type === 'ink' && e.pointerId !== g.id) return;
    if (g.type === 'ink' && e.pointerId === g.id) {
      if (e.type === 'pointercancel') this.app.reader.ink.cancel();
      else this.app.reader.ink.end();
      this.app.reader.updateBar();
      this.gesture = null;
      return;
    }
    if (g.type === 'pinch') {
      const remain = this.points.values().next().value;
      if (this.points.size < 2) this.gesture = remain && this.scale > 1.01 ? { type: 'pan', x: remain.x, y: remain.y, ox: this.offsetX, oy: this.offsetY } : null;
      if (this.scale < 1.03) this.resetZoom();
      this.signature = '';
      this.render();
      return;
    }
    if (g.type === 'pan') {
      if (!this.points.size) {
        this.gesture = null;
        if (g.tapEligible && e.pointerId === g.id && e.type !== 'pointercancel' && !g.moved && performance.now() - point.t < 420 && !this.app.reader.tool) {
          const page = Number(g.slot.dataset.page) || null;
          const uv = page && this.pagePoint(g.slot, e.clientX, e.clientY);
          const mark = uv && this.app.reader.ink.markAt(page, uv.u, uv.v);
          if (mark) this.app.ui.showMarkCard(page, e.clientX, e.clientY, mark);
        }
      }
      return;
    }
    if (g.type === 'touch-tool' && e.pointerId === g.id) {
      this.gesture = null;
      if (e.type === 'pointercancel') return;
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      const heldToDraw = performance.now() - g.startedAt > 420;
      if (g.mode !== 'draw' && !heldToDraw && Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        this.turn(dx < 0 ? 1 : -1);
      } else {
        this.commitTouchInk(g, e);
      }
      return;
    }
    if (g.type !== 'turn' || e.pointerId !== g.id || e.type === 'pointercancel') return (this.gesture = null);
    this.gesture = null;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.moved && performance.now() - point.t < 420 && this.scale === 1 && !this.app.reader.tool) {
      const page = Number(g.slot.dataset.page) || null;
      const uv = page && this.pagePoint(g.slot, e.clientX, e.clientY);
      const mark = uv && this.app.reader.ink.markAt(page, uv.u, uv.v);
      if (mark) {
        this.app.ui.showMarkCard(page, e.clientX, e.clientY, mark);
        return;
      }
    }
    if (Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 0.85) {
      this.turn(dx < 0 ? 1 : -1);
      return;
    }
    if (!g.moved && performance.now() - point.t < 420 && this.scale === 1) {
      const rect = g.slot.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (g.slot.dataset.side === 'left' && x < rect.width * 0.08) this.turn(-1);
      else if (g.slot.dataset.side === 'right' && x > rect.width * 0.92) this.turn(1);
    }
  }

  turn(dir) {
    const r = this.app.reader;
    if (!this.canTurn()) return false;
    return dir > 0 ? r.next() : r.prev();
  }

  startTouchInk(gesture, event) {
    if (this.gesture !== gesture) return;
    const r = this.app.reader;
    const first = gesture.samples[0] || { u: gesture.u, v: gesture.v };
    r.ink.texture(gesture.page);
    r.ink.begin(gesture.page, gesture.tool, first.u, first.v, null, this.penTilt(event));
    if (r.ink.live && r.ink.live.page === gesture.page) {
      for (const point of gesture.samples.slice(1)) r.ink.extend(point.u, point.v, null, this.penTilt(event));
    }
    this.gesture = {
      type: 'ink', id: gesture.id, page: gesture.page, slot: gesture.slot,
      tool: gesture.tool, pointerType: 'touch',
    };
    r.updateBar();
  }

  commitTouchInk(gesture, event) {
    const r = this.app.reader;
    const uv = this.pagePoint(gesture.slot, event.clientX, event.clientY);
    const samples = [...gesture.samples];
    const last = samples[samples.length - 1];
    if (uv && (!last || Math.hypot(uv.u - last.u, uv.v - last.v) > 0.001)) samples.push(uv);
    r.ink.texture(gesture.page);
    if (gesture.tool === 'eraser') {
      for (const point of samples) r.ink.eraseAt(gesture.page, point.u, point.v);
    } else {
      const first = samples[0] || { u: gesture.u, v: gesture.v };
      r.ink.begin(gesture.page, gesture.tool, first.u, first.v, null, this.penTilt(event));
      if (r.ink.live && r.ink.live.page === gesture.page) {
        for (const point of samples.slice(1)) r.ink.extend(point.u, point.v, null, this.penTilt(event));
      }
      r.ink.end();
    }
    r.updateBar();
  }

  showStatus(message) {
    this.status.textContent = message;
    this.status.hidden = !this.active;
  }

  showError(message) {
    this.error = message;
    this.showStatus(message);
  }

  clearError() {
    this.error = null;
  }

  zoomBy(factor) {
    this.scale = clamp(this.scale * factor, 1, 3.5);
    if (this.scale === 1) {
      this.offsetX = 0;
      this.offsetY = 0;
      this.spread.style.transformOrigin = 'center center';
    }
    this.limitPan();
    this.applyTransform();
    clearTimeout(this.zoomRenderTimer);
    this.zoomRenderTimer = setTimeout(() => {
      this.signature = '';
      this.render();
    }, 180);
  }

  key(e) {
    if (!this.active) return false;
    if (e.key === '+' || e.key === '=') this.zoomBy(1.12);
    else if (e.key === '-') this.zoomBy(1 / 1.12);
    else if (e.key === '0') {
      this.resetZoom();
      clearTimeout(this.zoomRenderTimer);
      this.signature = '';
      this.render();
    } else if (e.key.toLowerCase() === 'm') {
      this.app.ui.toast('Reading glass is available in 3D view', 2200);
    } else return false;
    return true;
  }

  onWheel(e) {
    if (!this.active) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey) {
      this.zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
      return;
    }
    if (this.scale > 1.01) {
      this.offsetX -= e.deltaX;
      this.offsetY -= e.deltaY;
      this.limitPan();
      this.applyTransform();
      return;
    }
    const magnitude = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const now = performance.now();
    if (Math.abs(magnitude) < 18 || now - this.wheelAt < 360) return;
    this.wheelAt = now;
    this.turn(magnitude > 0 ? 1 : -1);
  }

  pagePoint(slot, x, y) {
    const rect = slot.getBoundingClientRect();
    if (!rect.width || !rect.height || x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
    return { u: clamp((x - rect.left) / rect.width, 0, 1), v: clamp((y - rect.top) / rect.height, 0, 1) };
  }

  penTilt(e) {
    if (e.pointerType !== 'pen') return null;
    if (typeof e.altitudeAngle === 'number') return e.altitudeAngle;
    if (!e.tiltX && !e.tiltY) return null;
    return Math.atan(1 / Math.hypot(Math.tan((e.tiltX * Math.PI) / 180), Math.tan((e.tiltY * Math.PI) / 180)));
  }

  limitPan() {
    const w = this.spread.offsetWidth * (this.scale - 1) * 0.48;
    const h = this.spread.offsetHeight * (this.scale - 1) * 0.48;
    this.offsetX = clamp(this.offsetX, -w, w);
    this.offsetY = clamp(this.offsetY, -h, h);
  }
}
