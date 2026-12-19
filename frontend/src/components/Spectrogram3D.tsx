import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { feeds, type Series } from "../lib/feeds";
import { useHover } from "../lib/hooks";
import { fmtHz, hzToMidi, noteName } from "../lib/music";
import { visuals } from "../lib/store";
import { GRIP_CURSOR, GRIP_HINT, MONO, drawHint, drawReadout, startGripDrag, ticks, timeFrame, type Grip, type TimeFrame } from "../lib/timeline";
import type { SgramView, Source } from "../lib/types";

/** Texture rows = spectrogram columns kept on the GPU, a ring indexed by column number.
 * More than the longest time span (30 s at 60 columns/s). */
const ROWS = 2048;
const GRID_T = 320; // vertex columns across the surface (its shape); colour is sampled per pixel
const MAX_STRIDE = 16; // spectrogram columns per vertex column, at most (30 s span: 6)
const PW = 2.0; // plane width (time)
const PH = 1.6; // plane depth (frequency)
const HEIGHT = 0.3; // ridge elevation in 3D
const FOV = 34;
const REL_DB = 50; // a column spans 50 dB below its loudest bin (backend dsp.py)
/** Camera tilt from straight down for each 3D view preset. */
const TILT: Record<Exclude<SgramView, "flat">, number> = { top: 9, angled: 34, low: 58 };

/* The texture is (bins x ROWS): one row per spectrogram column, so a column uploads as
 * one contiguous run. Column kf (fractional, counted from the left edge) lives in ring
 * row (uRowBase + floor(kf)) % ROWS; scrolling only moves uKFrac / uRowBase.
 *
 * The surface's shape is pinned to the data: vertex column i always shows spectrogram
 * columns uAnchor + i * uStride (averaged), and moves across the screen with them. A
 * vertex grid fixed to the screen would slide over the columns while scrolling and pick
 * a different one every frame: the ridges then shimmer and jump. */
const common = /* glsl */ `
uniform sampler2D uTex;
uniform float uBins;
uniform int uRowBase;
uniform float uKFrac;
uniform float uKSpan;
uniform float uGain;
varying vec2 vUv;

int rowOf(float kf) { return ((uRowBase + int(floor(kf))) % ${ROWS} + ${ROWS}) % ${ROWS}; }
float fetchV(float kf, int bin) {
  bin = clamp(bin, 0, int(uBins) - 1);
  return pow(texelFetch(uTex, ivec2(bin, rowOf(kf)), 0).r, 1.0 / uGain);
}
`;

const vertexShader = /* glsl */ `
${common}
uniform float uHeight;
uniform vec2 uSize;
uniform float uAnchor; // the first vertex column's spectrogram column (kf units, a whole number)
uniform int uStride;
varying vec3 vN;
varying vec3 vView;

// one column, lightly smoothed across frequency (colour is sampled per pixel)
float col(float kf, int r) { return fetchV(kf, r) * 0.5 + (fetchV(kf, r - 1) + fetchV(kf, r + 1)) * 0.25; }
// height of the vertex column starting at kc: its uStride columns, plus half of each neighbour
float hgt(float kc, int r) {
  float s = 0.5 * (col(kc - 1.0, r) + col(kc + float(uStride), r));
  for (int j = 0; j < ${MAX_STRIDE}; j++) {
    if (j >= uStride) break;
    s += col(kc + float(j), r);
  }
  return pow(s / (float(uStride) + 1.0), 1.6);
}

void main() {
  float m = float(uStride);
  float kc = uAnchor + round(uv.x * ${GRID_T - 1}.0) * m;
  float u = clamp((kc - uKFrac) / uKSpan, 0.0, 1.0);
  if (u == 0.0 || u == 1.0) kc = uKFrac + u * uKSpan; // past an edge: squeezed onto it
  vUv = vec2(u, uv.y);
  int r = int(round(uv.y * (uBins - 1.0)));
  float hl = hgt(kc - m, r), hr = hgt(kc + m, r);
  float hd = hgt(kc, r - 1), hu = hgt(kc, r + 1);
  float cw = uSize.x * m / uKSpan;
  float ch = uSize.y / (uBins - 1.0);
  vN = normalize(vec3(-(hr - hl) * uHeight / (2.0 * cw), -(hu - hd) * uHeight / (2.0 * ch), 1.0));
  vec3 p = vec3((u - 0.5) * uSize.x, position.y, hgt(kc, r) * uHeight);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vView = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

const fragmentShader = /* glsl */ `
${common}
uniform float uLit;
uniform float uPlay;
varying vec3 vN;
varying vec3 vView;

vec3 thermal(float t) {
  t = clamp(t, 0.0, 1.0);
  const int N = 9;
  float pos[N] = float[N](0.0, 0.1, 0.24, 0.38, 0.52, 0.66, 0.79, 0.9, 1.0);
  vec3 col[N] = vec3[N](
    vec3(0.00, 0.00, 0.00),
    vec3(0.26, 0.04, 0.40),
    vec3(0.38, 0.14, 0.88),
    vec3(0.10, 0.48, 1.00),
    vec3(0.00, 0.82, 0.74),
    vec3(0.34, 0.93, 0.22),
    vec3(1.00, 0.93, 0.14),
    vec3(1.00, 0.56, 0.06),
    vec3(0.97, 0.18, 0.06)
  );
  for (int i = 1; i < N; i++) {
    if (t <= pos[i]) return mix(col[i - 1], col[i], (t - pos[i - 1]) / (pos[i] - pos[i - 1]));
  }
  return col[N - 1];
}

// nearest in time (columns stay sharp), linear across frequency
float sampleV() {
  float kf = uKFrac + vUv.x * uKSpan;
  float fr = clamp(vUv.y * (uBins - 1.0), 0.0, uBins - 1.0);
  int r0 = int(floor(fr));
  return mix(fetchV(kf, r0), fetchV(kf, r0 + 1), fr - float(r0));
}

void main() {
  float v = sampleV();
  vec3 base = thermal(v);
  vec3 n = normalize(vN);
  vec3 L = normalize(vec3(-0.25, -0.35, 0.9));
  float diff = max(dot(n, L), 0.0);
  vec3 V = normalize(vView);
  float spec = pow(max(dot(reflect(-L, n), V), 0.0), 20.0) * 0.3;
  vec3 lit = base * (0.62 + 0.6 * diff) + spec * (base + 0.15);
  vec3 color = mix(base, lit, uLit) * smoothstep(0.015, 0.12, v);
  if (vUv.x > uPlay) color *= 0.7; // upcoming: a little dimmer
  float d = abs(vUv.x - uPlay) / max(fwidth(vUv.x), 1e-6); // playhead, ~1.5 px wide
  color = mix(color, vec3(1.0), 0.85 * clamp(1.5 - d, 0.0, 1.0));
  gl_FragColor = vec4(color, 1.0);
}
`;

/** CPU copy of the texture ring and what each row currently holds. */
class ColumnRing {
  data: Uint8Array;
  /** Column number held by each row: k = real data, k + 0.5 = blank because column k is missing. */
  held = new Float64Array(ROWS).fill(NaN);
  constructor(readonly bins: number) {
    this.data = new Uint8Array(bins * ROWS);
  }
  reset(): void {
    this.held.fill(NaN);
  }
  /** Make rows hold columns k0..k1 of `s`; returns whether anything changed. */
  fill(s: Series<Uint8Array>, k0: number, k1: number): boolean {
    let dirty = false;
    const n = this.bins;
    for (let k = k0; k <= Math.min(k1, k0 + ROWS - 1); k++) {
      const row = ((k % ROWS) + ROWS) % ROWS;
      const o = s.at(k);
      if (o >= 0) {
        if (this.held[row] === k) continue;
        this.data.set(s.data.subarray(o, o + n), row * n);
        this.held[row] = k;
      } else {
        if (this.held[row] === k + 0.5) continue;
        this.data.fill(0, row * n, row * n + n);
        this.held[row] = k + 0.5;
      }
      dirty = true;
    }
    return dirty;
  }
}

interface Props {
  source: Source;
  view: SgramView;
  brightness: number;
  fmax: number;
  resetNonce: number; // bump to snap the camera back to the preset
}

export function Spectrogram3D({ source, view, brightness, fmax, resetNonce }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [hover, hoverProps] = useHover<HTMLDivElement>();
  const opts = useRef({ source, view, brightness, fmax });
  opts.current = { source, view, brightness, fmax };
  const fitRef = useRef<() => void>(() => {});

  useEffect(() => {
    fitRef.current();
  }, [view, resetNonce]);

  useEffect(() => {
    const el = host.current;
    const ov = overlay.current;
    const octx = ov?.getContext("2d");
    if (!el || !ov || !octx) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance", alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 1);
    el.prepend(renderer.domElement);

    const scene = new THREE.Scene();
    let ring = new ColumnRing(512);
    const makeTex = () => {
      const t = new THREE.DataTexture(ring.data, ring.bins, ROWS, THREE.RedFormat, THREE.UnsignedByteType);
      t.minFilter = THREE.NearestFilter;
      t.magFilter = THREE.NearestFilter;
      t.unpackAlignment = 1;
      t.needsUpdate = true;
      return t;
    };
    let tex = makeTex();
    const uniforms = {
      uTex: { value: tex },
      uBins: { value: ring.bins },
      uRowBase: { value: 0 },
      uKFrac: { value: 0 },
      uKSpan: { value: 1 },
      uAnchor: { value: 0 },
      uStride: { value: 1 },
      uGain: { value: 1 },
      uHeight: { value: HEIGHT },
      uSize: { value: new THREE.Vector2(PW, PH) },
      uLit: { value: 1 },
      uPlay: { value: 1 },
    };
    const material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(PW, PH, GRID_T - 1, ring.bins - 1), material);
    scene.add(mesh);
    /** A new spectrogram size (Settings → Spectrogram top changes the bins): new texture + mesh. */
    const resizeBins = (bins: number) => {
      ring = new ColumnRing(bins);
      tex.dispose();
      tex = makeTex();
      uniforms.uTex.value = tex;
      uniforms.uBins.value = bins;
      mesh.geometry.dispose();
      mesh.geometry = new THREE.PlaneGeometry(PW, PH, GRID_T - 1, bins - 1);
    };

    const persp = new THREE.PerspectiveCamera(FOV, 1, 0.01, 50);
    persp.up.set(0, 0, 1);
    const ortho = new THREE.OrthographicCamera(-PW / 2, PW / 2, PH / 2, -PH / 2, 0.01, 50);
    ortho.position.set(0, 0, 5);
    ortho.lookAt(0, 0, 0);

    const controls = new OrbitControls(persp, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.enablePan = false;
    controls.minDistance = 1.0;
    controls.maxDistance = 8;
    controls.maxPolarAngle = Math.PI * 0.49;
    // left-drag moves through the song where there is one, so the camera turns with the right button too
    controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;

    const target = new THREE.Vector3(0, 0, 0);
    // Frame the whole plane for the current preset's tilt and the panel's aspect.
    const fitCamera = () => {
      const v = opts.current.view;
      const tilt = ((v === "flat" ? TILT.top : TILT[v]) * Math.PI) / 180;
      const aspect = Math.max(0.2, el.clientWidth / Math.max(1, el.clientHeight));
      const tanH = Math.tan(((FOV / 2) * Math.PI) / 180);
      const dH = PW / 2 / (tanH * aspect) + HEIGHT * 0.5;
      const dV = ((PH / 2) * Math.cos(tilt)) / tanH + (PH / 2) * Math.sin(tilt);
      const d = Math.max(dH, dV) * 1.02;
      persp.aspect = aspect;
      target.set(0, v === "low" ? 0.12 : 0.02, 0);
      persp.position.set(0, target.y - Math.sin(tilt) * d, Math.cos(tilt) * d);
      controls.target.copy(target);
      persp.updateProjectionMatrix();
      controls.update();
    };
    fitRef.current = fitCamera;

    let cw = 1;
    let ch = 1;
    const resize = () => {
      cw = Math.max(1, el.clientWidth);
      ch = Math.max(1, el.clientHeight);
      renderer.setSize(cw, ch, false);
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = "100%";
      const dpr = window.devicePixelRatio || 1;
      ov.width = Math.round(cw * dpr);
      ov.height = Math.round(ch * dpr);
      fitCamera();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    renderer.domElement.addEventListener("dblclick", fitCamera);

    // plane (u: time 0..1 left->right, v: frequency 0..1) <-> screen pixels
    const tmp = new THREE.Vector3();
    const toScreen = (cam: THREE.Camera, u: number, v: number) => {
      tmp.set((u - 0.5) * PW, (v - 0.5) * PH, 0).project(cam);
      return { x: ((tmp.x + 1) / 2) * cw, y: ((1 - tmp.y) / 2) * ch };
    };
    const ray = new THREE.Raycaster();
    const floor = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    const toPlane = (cam: THREE.Camera, x: number, y: number) => {
      ray.setFromCamera(new THREE.Vector2((x / cw) * 2 - 1, 1 - (y / ch) * 2), cam);
      const p = ray.ray.intersectPlane(floor, tmp);
      if (!p) return null;
      const u = p.x / PW + 0.5;
      const v = p.y / PH + 0.5;
      return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? { u, v } : null;
    };

    // what a left-drag moves (see lib/timeline.ts): set by the last drawn frame
    let frame: TimeFrame | null = null;
    let cam: THREE.Camera = persp;
    let edgePps = 1; // screen pixels per second along the front edge
    let dragging = false;
    const gripFor = (x: number, y: number): Grip | null => {
      if (!frame?.scrub) return null;
      const hit = toPlane(cam, x, y);
      return hit && Math.abs(toScreen(cam, frame.playX, hit.v).x - x) <= 6 ? "playhead" : "song";
    };
    const onDown = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      const grip = e.button === 0 ? gripFor(e.clientX - r.left, e.clientY - r.top) : null;
      if (!grip) return; // the camera's turn
      e.stopPropagation(); // keep it from the orbit controls
      dragging = true;
      startGripDrag(el, e, grip, edgePps, (ev) => {
        const hit = toPlane(cam, ev.clientX - r.left, ev.clientY - r.top);
        return hit ? 1 - hit.u : null;
      });
    };
    const onUp = () => (dragging = false);
    el.addEventListener("pointerdown", onDown, true);
    el.addEventListener("pointerup", onUp);

    let lastSeries: Series<Uint8Array> | null = null;
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (visuals.hidden) return;
      const o = opts.current;
      const feed = feeds[o.source];
      const s = feed.sgram;
      const f = timeFrame(feed, 0, 1); // x in plane units: 0 = left edge, 1 = right edge

      if (s.width > 1 && s.width !== ring.bins) resizeBins(s.width);
      if (s !== lastSeries) {
        ring.reset(); // another source or song: rows hold another clock's columns
        lastSeries = s;
      }
      if (feed.ready && s.width === ring.bins) {
        const kStart = (f.t0 - s.t0) * s.rate;
        const kFirst = Math.floor(kStart);
        const span = (f.t1 - f.t0) * s.rate;
        // vertex columns sit on every stride-th spectrogram column (see the shader)
        const stride = Math.min(MAX_STRIDE, Math.max(1, Math.ceil(span / (GRID_T - 3))));
        const kAnchor = Math.floor(kStart / stride) * stride;
        const kLast = Math.ceil((f.t1 - s.t0) * s.rate);
        if (ring.fill(s, kAnchor - stride - 1, kLast + 2 * stride + 1)) tex.needsUpdate = true;
        uniforms.uRowBase.value = ((kFirst % ROWS) + ROWS) % ROWS;
        uniforms.uKFrac.value = kStart - kFirst;
        uniforms.uKSpan.value = span;
        uniforms.uAnchor.value = kAnchor - kFirst;
        uniforms.uStride.value = stride;
      }
      const flat = o.view === "flat";
      cam = flat ? ortho : persp;
      frame = f;
      uniforms.uPlay.value = f.playX;
      uniforms.uHeight.value = flat ? 0 : HEIGHT;
      uniforms.uLit.value = flat ? 0 : 1;
      uniforms.uGain.value = o.brightness;
      controls.enabled = !flat;
      if (!flat) controls.update();
      renderer.render(scene, cam);

      // ---- overlay: time labels on the front edge, frequencies on the left, hover readout
      const dpr = window.devicePixelRatio || 1;
      octx.setTransform(dpr, 0, 0, dpr, 0, 0);
      octx.clearRect(0, 0, cw, ch);
      octx.font = `9px ${MONO}`;
      octx.textBaseline = "top";
      octx.textAlign = "center";
      const a = toScreen(cam, 0, 0);
      const b = toScreen(cam, 1, 0);
      edgePps = Math.hypot(b.x - a.x, b.y - a.y) / (f.t1 - f.t0);
      for (const { t, label } of ticks(f, edgePps)) {
        const u = f.x(t);
        if (u < 0.02 || u > 0.98) continue;
        const p = toScreen(cam, u, 0);
        const y = Math.min(ch - 12, p.y + 3);
        octx.fillStyle = "rgba(255,255,255,0.3)";
        octx.fillRect(Math.round(p.x), y - 3, 1, 3);
        octx.fillStyle = t > f.now ? "rgba(255,255,255,0.35)" : "rgba(255,255,255,0.6)";
        octx.fillText(label, p.x, y);
      }
      const step = o.fmax > 6000 ? 2000 : o.fmax > 3000 ? 1000 : 500;
      octx.textAlign = "left";
      octx.textBaseline = "middle";
      octx.fillStyle = "rgba(255,255,255,0.45)";
      for (let hz = step; hz < o.fmax; hz += step) {
        const p = toScreen(cam, 0, hz / o.fmax);
        if (p.y > 8 && p.y < ch - 16) octx.fillText(fmtHz(hz), Math.max(4, p.x + 4), p.y);
      }
      if (!feed.ready) drawHint(octx, feed.hint, 12, 10);

      const m = hover.current;
      if (!dragging) {
        const grip = m ? gripFor(m.x, m.y) : null;
        const cursor = grip ? GRIP_CURSOR[grip] : "";
        if (el.style.cursor !== cursor) el.style.cursor = cursor;
        const title = grip === "song" ? `${GRIP_HINT.song}. Right-drag turns the camera.` : grip ? GRIP_HINT[grip] : "";
        if (el.title !== title) el.title = title;
      }
      const hit = m && toPlane(cam, m.x, m.y);
      if (m && hit) {
        const t = f.t(hit.u);
        const hz = hit.v * o.fmax;
        const lines = [`${fmtHz(hz)} Hz${hz >= 27 ? `  ${noteName(hzToMidi(hz))}` : ""}`, f.label(t, 0.1)];
        const off = s.width ? s.at(s.index(t)) : -1;
        if (off >= 0) {
          const level = s.data[off + Math.round(hit.v * (s.width - 1))] / 255;
          lines.splice(1, 0, level > 0 ? `${((level - 1) * REL_DB).toFixed(0)} dB below the loudest` : "silent");
        }
        drawReadout(octx, m.x, m.y, cw, ch, lines, flat ? "xy" : "none");
      }
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      el.removeEventListener("pointerdown", onDown, true);
      el.removeEventListener("pointerup", onUp);
      controls.dispose();
      mesh.geometry.dispose();
      material.dispose();
      tex.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="sgram-host" ref={host} {...hoverProps}>
      <canvas ref={overlay} className="sgram-overlay" />
    </div>
  );
}
