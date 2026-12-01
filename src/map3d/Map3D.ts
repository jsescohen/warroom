import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';
import type { GameState } from '../core/types';
import type { World } from '../core/world';
import type { MapData } from '../map/mapData';
import type { MapRenderer } from '../map/MapRenderer';
import { symbolOf, type UnitSymbol } from '../map/unitIcons';

/**
 * The 3D view: the same map draped over real terrain (public/maps/elevation.png, see
 * scripts/build-elevation.ts), with the troops as little 3D pieces. It shares everything with the
 * 2D map: the colours of the current map mode come from MapRenderer, and clicks are reported to
 * it as if they happened there, so selecting, orders and the side panel work the same.
 *
 * Coordinates: map x → three x, map y → three z (both centred), height → three y.
 */

/** World units of height per metre of elevation (mountains are exaggerated to read at world scale). */
const UNITS_PER_METRE = 0.005;
/** Height of low land above the water, and the sea floor under it. */
const LAND_BASE = 0.6;
const SEA_FLOOR = -1.5;
const SEA_COLOR = '#1f4767';
const MOBILE = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** Elevation in metres at a longitude and latitude (null when the data is not there). */
type Elevation = (lon: number, lat: number) => number;

async function loadElevation(): Promise<Elevation | null> {
  try {
    const res = await fetch('/maps/elevation.png');
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    const W = bmp.width, H = bmp.height;
    const h = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) h[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
    const at = (x: number, y: number) => h[Math.max(0, Math.min(H - 1, y)) * W + ((x % W) + W) % W];
    return (lon, lat) => {
      const x = ((lon + 180) / 360) * W - 0.5, y = ((85 - lat) / 170) * H - 0.5;
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      return at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) + at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy;
    };
  } catch {
    return null;
  }
}

/** Map position → longitude and latitude, for maps drawn with the Miller projection (null otherwise). */
function millerInverse(map: MapData): ((x: number, y: number) => [number, number]) | null {
  if (map.meta.projection !== 'miller' || /pangea/i.test(map.meta.source ?? '')) return null;
  const s = map.width / (2 * Math.PI);
  const top = ((map.meta.latTop ?? 84) * Math.PI) / 180;
  const yTop = -s * 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * top));
  return (x, y) => {
    const raw = -(y + yTop) / s;
    const lat = 2.5 * Math.atan(Math.exp(0.8 * raw)) - 0.625 * Math.PI;
    return [((x / s - Math.PI) * 180) / Math.PI, (lat * 180) / Math.PI];
  };
}

/** Soft hills for maps without real terrain (Pangea, the United States). */
function hills(x: number, y: number): number {
  const n = Math.sin(x * 0.013) * Math.cos(y * 0.017) + 0.5 * Math.sin(x * 0.031 + 1.7) * Math.sin(y * 0.027 + 0.4) + 0.25 * Math.cos(x * 0.071 - y * 0.053);
  return Math.max(0, n) * 900;
}

const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;

export class Map3D {
  readonly canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: MapControls;
  private paintCanvas = document.createElement('canvas');
  private texture: THREE.CanvasTexture;
  private terrain!: THREE.Mesh;
  /** Heights of the terrain grid (for placing pieces on the ground). */
  private grid!: { w: number; h: number; heights: Float32Array };
  private pieces = new THREE.Group();
  private pieceKey = '';
  private visible = false;
  private raf = 0;
  private dirty = true;
  private lastPaint = 0;
  private geo = new Map<string, THREE.BufferGeometry>();
  private mats = new Map<string, THREE.Material>();
  private labels = new Map<string, THREE.SpriteMaterial>();

  private constructor(private el: HTMLElement, private map: MapData, private world: World, private r2d: MapRenderer, private getState: () => GameState) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'map3d-canvas';
    this.canvas.style.display = 'none';
    el.appendChild(this.canvas);
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: !MOBILE, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MOBILE ? 1.5 : 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.camera = new THREE.PerspectiveCamera(42, 1, 1, 30000);
    this.controls = new MapControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = false;
    this.controls.minDistance = 25;
    this.controls.maxDistance = 4200;
    this.controls.maxPolarAngle = 1.32;
    this.controls.zoomSpeed = 1.2;
    this.scene.background = new THREE.Color('#0d1824');
    this.scene.fog = new THREE.Fog('#0d1824', 2000, 9000);
    this.scene.add(new THREE.HemisphereLight('#e6f0ff', '#3b3226', 0.9));
    const sun = new THREE.DirectionalLight('#fff4e0', 2.6);
    // a low afternoon sun from the west: mountains throw long shading
    sun.position.set(-1600, 700, 500);
    this.scene.add(sun);
    this.texture = new THREE.CanvasTexture(this.paintCanvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.scene.add(this.pieces);
    new ResizeObserver(() => this.resize()).observe(el);
    this.bindInput();
    r2d.onRepaint = () => { this.dirty = true; };
    r2d.onFocus = (x, y) => this.lookAt(x, y);
  }

  /** Builds the 3D world (terrain from the elevation data, water, the painted map). */
  static async create(el: HTMLElement, map: MapData, world: World, r2d: MapRenderer, getState: () => GameState): Promise<Map3D> {
    const m = new Map3D(el, map, world, r2d, getState);
    const elevation = await loadElevation();
    m.buildTerrain(elevation);
    return m;
  }

  private buildTerrain(elevation: Elevation | null) {
    const { width: W, height: H } = this.map;
    const gw = MOBILE ? 384 : 768, gh = Math.round((gw * H) / W);
    // where the map has land: its provinces and its background land, rasterised at grid size
    const mask = document.createElement('canvas');
    mask.width = gw + 1; mask.height = gh + 1;
    const mc = mask.getContext('2d', { willReadFrequently: true })!;
    mc.filter = 'blur(1.2px)';
    mc.scale((gw + 1) / W, (gh + 1) / H);
    mc.fillStyle = '#fff';
    const fillRings = (ctx: CanvasRenderingContext2D, rings: number[][]) => {
      ctx.beginPath();
      for (const r of rings) { ctx.moveTo(r[0], r[1]); for (let i = 2; i < r.length; i += 2) ctx.lineTo(r[i], r[i + 1]); ctx.closePath(); }
      ctx.fill('evenodd');
    };
    for (const poly of this.map.land) fillRings(mc, poly);
    for (const p of this.map.provinces) for (const poly of p.polygons) fillRings(mc, poly);
    const land = mc.getImageData(0, 0, gw + 1, gh + 1).data;
    const inverse = millerInverse(this.map);
    const heights = new Float32Array((gw + 1) * (gh + 1));
    const geom = new THREE.PlaneGeometry(W, H, gw, gh);
    geom.rotateX(-Math.PI / 2);
    const pos = geom.attributes.position as THREE.BufferAttribute;
    for (let j = 0; j <= gh; j++) for (let i = 0; i <= gw; i++) {
      const k = j * (gw + 1) + i;
      const x = (i / gw) * W, y = (j / gh) * H;
      const a = land[k * 4 + 3] / 255;
      let h = SEA_FLOOR;
      if (a > 0) {
        const metres = inverse && elevation ? elevation(...inverse(x, y)) : hills(x, y);
        // the shore ramps from the sea floor up to the land over the blurred edge of the mask
        h = SEA_FLOOR + (LAND_BASE + Math.max(0, metres) * UNITS_PER_METRE - SEA_FLOOR) * Math.min(1, a * 1.6);
      }
      heights[k] = h;
      pos.setY(k, h);
    }
    geom.computeVertexNormals();
    this.grid = { w: gw, h: gh, heights };
    const mat = new THREE.MeshStandardMaterial({ map: this.texture, roughness: 0.92, metalness: 0 });
    this.terrain = new THREE.Mesh(geom, mat);
    this.scene.add(this.terrain);
    const water = new THREE.Mesh(new THREE.PlaneGeometry(W * 3, H * 3), new THREE.MeshStandardMaterial({ color: SEA_COLOR, roughness: 0.35, metalness: 0.15, transparent: true, opacity: 0.88 }));
    water.rotateX(-Math.PI / 2);
    water.position.y = 0.2;
    this.scene.add(water);
  }

  /** Height of the ground at a map position. */
  heightAt(x: number, y: number): number {
    const { w, h, heights } = this.grid;
    const gx = Math.max(0, Math.min(w, (x / this.map.width) * w)), gy = Math.max(0, Math.min(h, (y / this.map.height) * h));
    const x0 = Math.min(w - 1, Math.floor(gx)), y0 = Math.min(h - 1, Math.floor(gy)), fx = gx - x0, fy = gy - y0;
    const at = (i: number, j: number) => heights[j * (w + 1) + i];
    return at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) + at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy;
  }

  private toScene(x: number, y: number) {
    return new THREE.Vector3(x - this.map.width / 2, this.heightAt(x, y), y - this.map.height / 2);
  }

  // ---- the painted map ------------------------------------------------------------------------

  /** Paints the provinces in the colours of the current map mode, with borders and the selection. */
  private paint() {
    const { width: W, height: H } = this.map;
    const tw = MOBILE ? 2048 : 4096, th = Math.round((tw * H) / W);
    const c = this.paintCanvas;
    if (c.width !== tw) { c.width = tw; c.height = th; }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = SEA_COLOR;
    ctx.fillRect(0, 0, tw, th);
    ctx.setTransform(tw / W, 0, 0, th / H, 0, 0);
    const path = (rings: number[][]) => {
      ctx.beginPath();
      for (const r of rings) { ctx.moveTo(r[0], r[1]); for (let i = 2; i < r.length; i += 2) ctx.lineTo(r[i], r[i + 1]); ctx.closePath(); }
    };
    ctx.fillStyle = '#8c8a78';
    for (const poly of this.map.land) { path(poly); ctx.fill('evenodd'); }
    const s = this.getState();
    const sel = this.r2d.selectedIndex;
    for (const p of this.map.provinces) {
      const col = hex(this.r2d.provinceColor(p.index));
      ctx.fillStyle = col;
      ctx.strokeStyle = col;
      ctx.lineWidth = 0.6;
      for (const poly of p.polygons) { path(poly); ctx.fill('evenodd'); ctx.stroke(); }
    }
    // province borders faint, national borders and coasts strong
    for (const b of this.map.borders) {
      const a = this.map.provinces[b.a], o = b.b >= 0 ? this.map.provinces[b.b] : null;
      const national = !o || s.provinces[a.id]?.owner !== s.provinces[o.id]?.owner;
      ctx.strokeStyle = national ? 'rgba(20,20,20,0.75)' : 'rgba(20,20,20,0.22)';
      ctx.lineWidth = national ? 1.4 : 0.5;
      ctx.beginPath();
      const k = b.coords;
      ctx.moveTo(k[0], k[1]);
      for (let i = 2; i < k.length; i += 2) ctx.lineTo(k[i], k[i + 1]);
      ctx.stroke();
    }
    if (sel !== null) {
      const p = this.map.provinces[sel];
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.2;
      for (const poly of p.polygons) { path(poly); ctx.fill('evenodd'); ctx.stroke(); }
    }
    this.texture.needsUpdate = true;
  }

  // ---- the troops ---------------------------------------------------------------------------

  private material(key: string, color: string, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) {
    let m = this.mats.get(key);
    if (!m) { m = new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.1, ...opts }); this.mats.set(key, m); }
    return m;
  }

  private geometry(key: string, make: () => THREE.BufferGeometry) {
    let g = this.geo.get(key);
    if (!g) { g = make(); this.geo.set(key, g); }
    return g;
  }

  /** A little model for a unit family: a soldier, a tank, a gun, a horse, a plane, a ship. */
  private model(sym: UnitSymbol, color: string): THREE.Group {
    const g = new THREE.Group();
    const body = this.material(`b${color}`, color);
    const dark = this.material('dark', '#2b2b2b');
    const add = (geom: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number, rx = 0, rz = 0) => {
      const mesh = new THREE.Mesh(geom, m);
      mesh.position.set(x, y, z);
      mesh.rotation.set(rx, 0, rz);
      g.add(mesh);
      return mesh;
    };
    const box = (w: number, h: number, d: number) => this.geometry(`box${w}|${h}|${d}`, () => new THREE.BoxGeometry(w, h, d));
    const cyl = (r1: number, r2: number, h: number) => this.geometry(`cyl${r1}|${r2}|${h}`, () => new THREE.CylinderGeometry(r1, r2, h, 12));
    const ball = (r: number) => this.geometry(`ball${r}`, () => new THREE.SphereGeometry(r, 12, 8));
    switch (sym) {
      case 'armor':
        add(box(3.4, 1.1, 2.2), body, 0, 1.2, 0);
        add(box(1.7, 0.8, 1.5), body, -0.2, 2.15, 0);
        add(cyl(0.18, 0.18, 2.2), dark, 1.5, 2.2, 0, 0, Math.PI / 2);
        add(box(3.6, 0.6, 0.5), dark, 0, 0.75, 1.0);
        add(box(3.6, 0.6, 0.5), dark, 0, 0.75, -1.0);
        break;
      case 'artillery':
        add(cyl(0.3, 0.35, 3.2), dark, 0.6, 1.9, 0, 0, Math.PI / 2.6);
        add(cyl(0.8, 0.8, 0.3), body, -0.4, 1.0, 0.8, Math.PI / 2);
        add(cyl(0.8, 0.8, 0.3), body, -0.4, 1.0, -0.8, Math.PI / 2);
        break;
      case 'cavalry': case 'chariot':
        add(box(3, 1.2, 1), body, 0, 2, 0);
        add(box(0.8, 1.6, 0.7), body, 1.6, 2.6, 0, 0, -0.4);
        for (const [x, z] of [[-1.1, 0.35], [-1.1, -0.35], [1.1, 0.35], [1.1, -0.35]]) add(cyl(0.16, 0.16, 1.4), dark, x, 0.9, z);
        add(ball(0.5), dark, -0.2, 3.1, 0);
        break;
      case 'air': case 'drone':
        add(cyl(0.35, 0.25, 3.6), body, 0, 6, 0, 0, Math.PI / 2);
        add(box(1.1, 0.12, 4.2), body, 0.2, 6, 0);
        add(box(0.6, 0.9, 0.12), body, -1.6, 6.4, 0);
        add(cyl(0.06, 0.06, 6), this.material('stick', '#9a9a9a'), 0, 3, 0);
        break;
      case 'naval': case 'carrier':
        add(box(sym === 'carrier' ? 5.6 : 4.8, 1.1, 1.6), body, 0, 0.7, 0);
        add(box(sym === 'carrier' ? 5.8 : 1.4, sym === 'carrier' ? 0.2 : 1.1, sym === 'carrier' ? 1.9 : 1.0), dark, sym === 'carrier' ? 0 : -0.4, sym === 'carrier' ? 1.35 : 1.75, 0);
        break;
      default:
        // a soldier (with a shield in the ancient eras)
        add(cyl(0.75, 0.95, 2.4), body, 0, 1.9, 0);
        add(ball(0.62), this.material('skin', '#d9b48c'), 0, 3.55, 0);
        add(this.geometry('helmet', () => new THREE.SphereGeometry(0.68, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2)), dark, 0, 3.7, 0);
        if (sym === 'shield') add(box(0.2, 1.8, 1.4), dark, 0.9, 1.9, 0);
    }
    return g;
  }

  private label(text: string): THREE.SpriteMaterial {
    let m = this.labels.get(text);
    if (!m) {
      const c = document.createElement('canvas');
      c.width = 64; c.height = 32;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = 'rgba(15,15,15,0.78)';
      ctx.beginPath(); ctx.roundRect(2, 2, 60, 28, 8); ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 20px system-ui, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(text, 32, 17);
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      m = new THREE.SpriteMaterial({ map: t, depthTest: false });
      this.labels.set(text, m);
    }
    return m;
  }

  /** Places a piece for every army, on the ground (or the water), ringed when selected. */
  private placePieces() {
    const s = this.getState();
    const selected = new Set(this.r2d.selectedArmies);
    const key = JSON.stringify([s.armies, [...selected]]);
    if (key === this.pieceKey) return;
    this.pieceKey = key;
    this.pieces.clear();
    const stacks = new Map<string, number>();
    for (const a of Object.values(s.armies).sort((x, y) => (x.id < y.id ? -1 : 1))) {
      const from = this.map.byId.get(a.location);
      if (!from) continue;
      const to = a.path[0] ? this.map.byId.get(a.path[0]) : null;
      let x = from.label[0], y = from.label[1];
      if (to && a.progress > 0) { x += (to.label[0] - x) * a.progress; y += (to.label[1] - y) * a.progress; }
      // armies standing together fan out around the spot
      const n = a.progress > 0 ? 0 : (stacks.get(a.location) ?? 0);
      if (a.progress === 0) stacks.set(a.location, n + 1);
      if (n) { x += Math.cos(n * 2.4) * 6 * Math.sqrt(n); y += Math.sin(n * 2.4) * 6 * Math.sqrt(n); }
      const nation = s.nations[a.owner];
      const color = nation?.color ?? '#888888';
      const sym = this.world.unitTypes[a.unitType]?.domain === 'sea' ? 'naval' : symbolOf(a.unitType);
      const g = this.model(sym, color);
      const base = new THREE.Mesh(this.geometry('base', () => new THREE.CylinderGeometry(2.3, 2.5, 0.5, 20)), this.material(`base${color}`, color, { roughness: 0.4 }));
      base.position.y = 0.25;
      g.add(base);
      if (selected.has(a.id)) {
        const ring = new THREE.Mesh(this.geometry('ring', () => new THREE.TorusGeometry(3.1, 0.28, 8, 32)), this.material('sel', '#ffffff', { emissive: '#ffffff', emissiveIntensity: 0.6 }));
        ring.rotation.x = Math.PI / 2;
        ring.position.y = 0.4;
        g.add(ring);
      }
      const label = new THREE.Sprite(this.label(String(Math.round(a.strength))));
      label.scale.set(4.4, 2.2, 1);
      label.position.y = sym === 'air' || sym === 'drone' ? 8.6 : 5.6;
      g.add(label);
      const p = this.toScene(x, y);
      if (sym === 'naval' || sym === 'carrier') p.y = Math.max(p.y, 0.1);
      g.position.copy(p);
      g.rotation.y = to ? -Math.atan2(to.label[1] - from.label[1], to.label[0] - from.label[0]) : 0;
      g.userData.army = a.id;
      g.traverse((o) => { o.userData.army = a.id; });
      this.pieces.add(g);
    }
  }

  // ---- camera, input, frames ------------------------------------------------------------------

  /** Points the camera at a map position (keeping its tilt and distance). */
  lookAt(x: number, y: number) {
    const target = this.toScene(x, y);
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.controls.target.copy(target);
    this.camera.position.copy(target).add(offset);
  }

  private resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setVisible(on: boolean) {
    if (on === this.visible) return;
    this.visible = on;
    this.canvas.style.display = on ? '' : 'none';
    this.r2d.canvasElement.style.display = on ? 'none' : '';
    this.r2d.setPaused(on);
    if (on) {
      // start over the part of the world the 2D map was showing, tilted like a map on a table
      const [cx, cy] = this.r2d.viewCenter();
      const t = this.toScene(cx, cy);
      this.controls.target.copy(t);
      this.camera.position.set(t.x, t.y + 420, t.z + 330);
      this.resize();
      this.dirty = true;
      this.pieceKey = '';
      this.loop();
    } else cancelAnimationFrame(this.raf);
  }

  get isVisible() {
    return this.visible;
  }

  private loop = () => {
    if (!this.visible) return;
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    if (this.dirty && now - this.lastPaint > 250) { this.dirty = false; this.lastPaint = now; this.paint(); }
    this.placePieces();
    this.controls.update();
    // pieces keep a readable size from far away
    const d = this.camera.position.distanceTo(this.controls.target);
    const k = Math.max(0.6, Math.min(9, d / 260));
    for (const g of this.pieces.children) g.scale.setScalar(k);
    this.renderer.render(this.scene, this.camera);
  };

  /** Clicks: a piece selects its army; the ground selects (or, with armies selected, targets) a province. */
  private bindInput() {
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let down: { x: number; y: number; button: number } | null = null;
    let lastHover = 0;
    const hit = (e: PointerEvent) => {
      const r = this.canvas.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, this.camera);
      const army = ray.intersectObjects(this.pieces.children, true)[0];
      if (army) return { army: army.object.userData.army as string, province: null };
      const ground = ray.intersectObject(this.terrain)[0];
      if (!ground) return { army: null, province: null };
      const p = this.r2d.pickWorld(ground.point.x + this.map.width / 2, ground.point.z + this.map.height / 2);
      return { army: null, province: p?.id ?? null };
    };
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, button: e.button }; });
    this.canvas.addEventListener('pointerup', (e) => {
      const d = down;
      down = null;
      if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) return;
      const h = hit(e);
      if (d.button === 2) this.r2d.emit3d('command', h.province ?? null, e.shiftKey);
      else if (h.army) this.r2d.emit3d('army', h.army, e.shiftKey);
      else this.r2d.emit3d('select', h.province, e.shiftKey);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (down || performance.now() - lastHover < 80) return;
      lastHover = performance.now();
      this.r2d.emit3d('hover', hit(e).province);
    });
    this.canvas.addEventListener('pointerleave', () => this.r2d.emit3d('hover', null));
  }
}
