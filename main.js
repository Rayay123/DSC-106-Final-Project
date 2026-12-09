import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7/+esm";
import { makeCountryLookup, waterAt } from "./place-names.js";
import { findAlerts } from "./alerts.js";

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = d3.easeCubicInOut;

/* =========================================================
   Slide engine
   ========================================================= */

const slides = [...document.querySelectorAll(".slide")];
const track = document.querySelector(".scroll-track");

// Earlier slides stack on top. Each slide also gets one screen of
// scroll space in the invisible track, which is where scrolling snaps.
slides.forEach((slide, i) => {
  slide.style.zIndex = slides.length - i;
  track.append(document.createElement("div"));
});
const snapPoints = [...track.children];

let progress = 0; // scroll position in slides: 0 = title, 1 = question, 2 = compare, 3 = Circa 2090, 4 = heatmap, ...
let active = -1;
let pending = false;

/* Moves every slide to match the current scroll position. */
function update() {
  pending = false;
  const screen = snapPoints[0].offsetHeight || window.innerHeight;
  progress = Math.min(slides.length - 1, window.scrollY / screen);

  slides.forEach((slide, i) => {
    const out = clamp01(progress - i); // how far this slide has moved away
    const reveal = i === 0 ? 1 : clamp01(progress - (i - 1)); // how far it has come in

    // How a slide leaves (data-leave): "fade" fades it out in place, so the
    // next slide seems to replace it; "text" keeps it and lets CSS fade just its
    // text (for slides sharing the map); otherwise it moves up off the screen.
    const leaveStyle = slide.dataset.leave;
    if (out > 0 && leaveStyle === "fade") {
      slide.style.transform = "none";
      slide.style.opacity = String(1 - out);
    } else if (out > 0 && leaveStyle === "text") {
      slide.style.transform = "none";
      slide.style.opacity = "1";
    } else if (out > 0) {
      slide.style.transform = `translate3d(0, ${-out * 100}%, 0)`;
      slide.style.opacity = "1";
    } else {
      // Coming in: grows slightly and fades up as the slide before it leaves.
      // data-enter="fade" skips the growing, so a shared map stays still.
      const scale = slide.dataset.enter === "fade" ? 1 : 0.94 + 0.06 * reveal;
      slide.style.transform = scale === 1 ? "none" : `scale(${scale})`;
      slide.style.opacity = String(reveal);
    }
    slide.style.setProperty("--out", out.toFixed(4));
    slide.style.visibility = out >= 1 || reveal <= 0 ? "hidden" : "visible";
  });

  const nowActive = Math.min(slides.length - 1, Math.round(progress));
  if (nowActive !== active) {
    active = nowActive;
    slides.forEach((slide, i) => {
      slide.classList.toggle("is-active", i === active);
      slide.inert = i !== active;
      slide.setAttribute("aria-hidden", String(i !== active));
    });
  }

  // The tooltip belongs to the finished flat map; hide it once scrolling starts.
  if (!mapIsStill()) hideMapTooltip();

  updateChartReveal();

  earthDirty = true;
}

function requestUpdate() {
  if (!pending) {
    pending = true;
    requestAnimationFrame(update);
  }
}

window.addEventListener("scroll", requestUpdate, { passive: true });

/* Slides marked data-advance-on-click glide to the next slide when clicked. */
slides.forEach((slide, i) => {
  if (!slide.hasAttribute("data-advance-on-click") || !snapPoints[i + 1]) return;
  slide.addEventListener("click", () => {
    window.scrollTo({ top: snapPoints[i + 1].offsetTop, behavior: reduceMotion ? "auto" : "smooth" });
  });
});

/* =========================================================
   Stars behind every slide
   ========================================================= */

const space = document.querySelector(".space");
const sctx = space.getContext("2d");
let stars = [];

function resizeSpace() {
  const { w, h } = fitCanvas(space, sctx);
  stars = d3.range(Math.round((w * h) / 3500)).map(() => ({
    x: Math.random() * w,
    y: Math.random() * h,
    size: Math.random() < 0.9 ? 1 : 1.8,
    alpha: 0.25 + Math.random() * 0.6,
    speed: 0.0005 + Math.random() * 0.0015,
    phase: Math.random() * Math.PI * 2,
  }));
}

function drawStars(time) {
  sctx.clearRect(0, 0, space.clientWidth, space.clientHeight);
  for (const star of stars) {
    const twinkle = reduceMotion ? 1 : 0.65 + 0.35 * Math.sin(time * star.speed + star.phase);
    sctx.fillStyle = `rgba(255, 255, 255, ${star.alpha * twinkle})`;
    sctx.fillRect(star.x, star.y, star.size, star.size);
  }
}

// Sizes a canvas to the screen at the device's pixel density.
function fitCanvas(canvas, context) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}

/* =========================================================
   The shared Earth

   Scroll story, by slide:
     Title → question → compare: the globe keeps spinning in the middle.
            On the way to the question it splits into two smaller Earths,
            one glowing fossil-fueled red and one glowing green.
     Compare → "Circa 2090": the two Earths merge back into one, which
            spins fast (time passing) and dims behind the big title.
     "Circa 2090" → heatmap, first half: it glides to the right side,
            turns to face longitude 0, and its colors change to the heatmap.
     Second half: it unrolls from a globe into the flat heatmap.
     Later slides with a .map-slot keep the map: it stays where their
     .map-slot is (the same spot on wide screens, so it holds still).
   ========================================================= */

const earthCanvas = document.querySelector(".earth");
const ectx = earthCanvas.getContext("2d");

// The slides that keep the flat map from the heatmap on (these follow one another).
// The dry-lands slide has its own map (.map-slot-dry): the globe comes back for it.
const mapStops = [...document.querySelectorAll(".map-slot:not(.map-slot-dry)")].map((slot) => {
  const slide = slot.closest(".slide");
  return { slot, slide, index: slides.indexOf(slide) };
});
const HEAT = mapStops[0].index; // where the map first appears
const MAP_LAST = mapStops[mapStops.length - 1].index; // the last slide that keeps it
const CIRCA = slides.indexOf(document.querySelector(".slide-circa"));

const drySlot = document.querySelector(".map-slot-dry");
const DRY = drySlot ? slides.indexOf(drySlot.closest(".slide")) : -1;

// True when the page is resting on a slide that shows the finished map.
function mapIsStill() {
  const nearest = Math.round(progress);
  if (Math.abs(progress - nearest) > 0.01) return false;
  return (nearest >= HEAT && nearest <= MAP_LAST) || nearest === DRY;
}

const degreesPerSecond = reduceMotion ? 1.5 : 7;
const tilt = -18;

// A projection that blends a globe (orthographic) into a flat map
// (equirectangular, the same projection as the Pick a Place heatmap).
function morphingProjection() {
  let t = 0;
  const raw = (lambda, phi) => {
    const a = d3.geoOrthographicRaw(lambda, phi);
    const b = d3.geoEquirectangularRaw(lambda, phi);
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  };
  const projection = d3.geoProjection(raw);
  projection.morph = (value) => { t = value; return projection; };
  return projection;
}

const projection = morphingProjection().precision(0.5);
const path = d3.geoPath(projection, ectx);
const graticule = d3.geoGraticule10();
const sphere = { type: "Sphere" };

// Hides the far side of the globe. The clip widens as the globe unrolls.
// While unrolling, shapes are also cut at the line opposite the map's middle,
// so ones that cross it (Russia, Fiji) don't smear across the map as it flattens.
// The round globe gets only the edge clip: there the globe's edge runs through
// both poles of the view, and the extra cut would draw stray straight lines
// across the globe (faint, in the border color).
let clipNow = null;
function setClip(angle) {
  if (angle === clipNow) return;
  clipNow = angle;
  const circle = d3.geoClipCircle((angle * Math.PI) / 180);
  projection.preclip(angle <= 90 ? circle : (sink) => circle(d3.geoClipAntimeridian(sink)));
}

let land = null;
let countryAt = null; // names the country under a point, once the outlines load
let heat = null;
let warmingData = null; // the whole warming file (years, global averages, squares)
let alerts = null; // the alert markers, once both data files are in
let earthDirty = true;
let spin = 0;

let screenW = 0;
let screenH = 0;
let layout = null;
let flatView = null; // where the flat map was last drawn (for the tooltip)

d3.json("data/countries.geojson")
  .then((geo) => {
    land = geo;
    countryAt = makeCountryLookup(geo);
    prepareAlerts();
    earthDirty = true;
  })
  .catch((error) => console.warn("Could not load countries for the globe:", error));

// The same data and colors as the Pick a Place heatmap.
d3.json("data/place-warming-fine.json")
  .then((data) => {
    heat = buildHeat(data);
    warmingData = data;
    drawLegend(heat);
    prepareAlerts();
    measure(); // the legend adds height under the map, which shifts where the map sits
  })
  .catch((error) => console.warn("Could not load the warming data:", error));

// Finds the marked squares (same areas as Pick a Place) once both files have loaded.
function prepareAlerts() {
  if (alerts || !land || !warmingData) return;
  alerts = findAlerts(warmingData.cells, land, countryAt, (cell) => cell.late[HIGH] - cell.late[LOW]);
  for (const alert of alerts) alert.area = averageCells(alert.cells); // the whole marked area
  antarctica = alerts.find((alert) => alert.label === "Antarctica").cell;
  setDryRegion(DRY_REGIONS[0]);
  initExplore();
  drawCharts();
  drawTakeaway();
  measure(); // the charts and their legends can change their slides' layout
}

const LOW = 0;  // SSP1-2.6 in each cell's `late` values
const HIGH = 2; // SSP5-8.5
const BINS = 128; // colors are grouped into small steps so each one is drawn in one go

function buildHeat(data) {
  const [cellLon, cellLat] = data.cellSize;
  const cols = Math.round(360 / cellLon);
  const rows = Math.round(180 / cellLat);

  const gapOf = (cell) => cell.late[HIGH] - cell.late[LOW];
  const gapLimit = Math.ceil(d3.max(data.cells, (cell) => Math.abs(gapOf(cell))));
  // The global average gap: squares weighted by their area, which shrinks toward the poles.
  const areaOf = (cell) => Math.cos((cell.lat * Math.PI) / 180);
  const globalGap = d3.sum(data.cells, (cell) => gapOf(cell) * areaOf(cell)) / d3.sum(data.cells, areaOf);
  const color = d3.scaleDiverging([-gapLimit, 0, gapLimit], (t) => d3.interpolateRdBu(1 - t));
  const binColor = d3.range(BINS).map((b) => color(-gapLimit + (b / (BINS - 1)) * 2 * gapLimit));
  const binOf = (gap) =>
    Math.max(0, Math.min(BINS - 1, Math.round(((gap + gapLimit) / (2 * gapLimit)) * (BINS - 1))));

  // Grid corners, shared by neighboring squares, as points on the unit sphere
  // (x toward 0°E, y toward 90°E, z toward the north pole), for projectCorners.
  const cornerCount = (rows + 1) * (cols + 1);
  const cornerXYZ = new Float64Array(cornerCount * 3);
  for (let j = 0, k = 0; j <= rows; j++) {
    const lat = ((-90 + j * cellLat) * Math.PI) / 180;
    for (let i = 0; i <= cols; i++, k += 3) {
      const lon = ((-180 + i * cellLon) * Math.PI) / 180;
      cornerXYZ[k] = Math.cos(lat) * Math.cos(lon);
      cornerXYZ[k + 1] = Math.cos(lat) * Math.sin(lon);
      cornerXYZ[k + 2] = Math.sin(lat);
    }
  }

  // Squares grouped by color, split into the half of the world facing the
  // viewer once the globe faces longitude 0 (drawn last) and the far half.
  const near = d3.range(BINS).map(() => []);
  const far = d3.range(BINS).map(() => []);
  const cells = [];

  // Flat version for the finished map: one pixel per square, no seams.
  const image = document.createElement("canvas");
  image.width = cols;
  image.height = rows;
  const ictx = image.getContext("2d");

  // Each square's data by grid position (row j counts up from the south), for the tooltip.
  const grid = new Array(cols * rows).fill(null);

  for (const cell of data.cells) {
    const i = Math.floor((cell.lon + 180) / cellLon);
    const j = Math.floor((cell.lat + 90) / cellLat);
    grid[j * cols + i] = cell;
    const bin = binOf(gapOf(cell));
    const lon = (cell.lon * Math.PI) / 180;
    const lat = (cell.lat * Math.PI) / 180;
    const index = cells.length;
    cells.push({
      corner: j * (cols + 1) + i,
      v: [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)],
    });
    (Math.abs(cell.lon) < 90 ? near : far)[bin].push(index);

    ictx.fillStyle = binColor[bin];
    ictx.fillRect(i, rows - 1 - j, 1, 1);
  }

  return {
    cols, rows, cellLon, cellLat, grid,
    gapLimit, globalGap, color, binColor, cornerXYZ, cells, near, far, image,
    px: new Float32Array(cornerCount),
    py: new Float32Array(cornerCount),
  };
}

// Where things sit on screen. Each map's spot comes from its slide's
// .map-slot, so the CSS decides it (and it adapts to small screens).
function measure() {
  const { w, h } = fitCanvas(earthCanvas, ectx);
  screenW = w;
  screenH = h;

  const maps = mapStops.map(({ slot }) => {
    const box = slotBox(slot);
    return {
      x: box.x + box.w / 2,
      y: box.y + box.h / 2,
      scale: box.w / (2 * Math.PI), // makes the flat map exactly as wide as its slot
    };
  });

  // The two Earths of the split sit side by side, or one above the other on a tall screen.
  const titleR = Math.min(w * 0.46, h * 0.43);
  const tall = h > w;
  let twinR = Math.min(titleR * 0.7, (tall ? h : w) * 0.2);
  let twinGap = twinR * 1.5; // from the middle of the screen to each Earth's center
  if (tall) {
    // Stacked, the Earths must fit above and below the slides' centered text,
    // each with room on its outer side for its label (see drawTwinLabels),
    // so that neither the text nor the screen edge hides it.
    const textH = Math.max(0, ...twinTextBoxes.map((el) => el.offsetHeight));
    const band = (h - textH) / 2 - 12; // free space above (and below) the text
    // The band holds a whole Earth (2r) plus its label past the outer edge.
    twinR = Math.max(36, Math.min(twinR, w * 0.42, band / (2 + TWIN_LABEL_REACH)));
    twinGap = textH / 2 + 12 + twinR; // inner edge just clear of the text
  }

  layout = {
    titleR,
    twinR,
    twinGap,
    twinAxis: tall ? [0, 1] : [1, 0],
    twinLabelOut: tall, // stacked: labels go on the outer side (up for the top Earth)
    maps,
    sideR: Math.min(maps[0].scale * 2 * Math.PI * 0.3, h * 0.34),
    dry: drySlot ? slotBox(drySlot) : null,
  };
  earthDirty = true;
}

// A .map-slot's box on screen when its slide is in place. Offsets ignore the
// slide's scroll-in animation, unlike getBoundingClientRect.
function slotBox(slot) {
  const slide = slot.closest(".slide");
  let x = 0;
  let y = 0;
  for (let el = slot; el && el !== slide; el = el.offsetParent) {
    x += el.offsetLeft;
    y += el.offsetTop;
  }
  const w = Math.min(slot.offsetWidth, slot.offsetHeight * 2);
  return { x, y, w, h: w / 2 };
}

// The flat map's spot for the current scroll position: on a map slide it
// sits in that slide's .map-slot, and glides between them in between.
function mapSpot() {
  const k = Math.min(Math.max(progress - HEAT, 0), mapStops.length - 1);
  const from = layout.maps[Math.floor(k)];
  const to = layout.maps[Math.min(Math.floor(k) + 1, mapStops.length - 1)];
  const t = ease(k - Math.floor(k));
  return { x: lerp(from.x, to.x, t), y: lerp(from.y, to.y, t), scale: lerp(from.scale, to.scale, t) };
}

/* Slide 3: once the page rests on it, the alert markers drop onto the map
   one after another. They stay for the slides after it, and lift away again
   (faster) when scrolling back above slide 3.
   Slide 4: while scrolling to it, the map moves into the slide's small map
   spot. Once the page rests there, it zooms into Antarctica on its own,
   slowly enough to read as a zoom (ZOOM_TIME). Scrolling back up zooms out
   again, faster. */
const STATEMENT = HEAT; // the markers drop once the page rests on the heatmap
const ZOOMED = slides.indexOf(document.querySelector(".slide-antarctica"));
const DROP_TIME = 0.7;   // seconds for one marker to fall and bounce
const DROP_GAP = 0.12;   // seconds between one marker and the next
const ZOOM_K = 3;        // how far to zoom in
const ZOOM_TIME = 2.4;   // seconds the zoom into Antarctica takes

let sequence = 0;      // seconds into the drop sequence
let antarctica = null; // the square the zoom heads for (Antarctica's marker)

// Dry-lands slide: the three markers it compares, and the one its chart shows.
const DRY_REGIONS = ["NW Africa", "Saudi Arabia", "South Africa"];
let dryCell = null;
let dryLabel = "";

function sequenceEnd() {
  return alerts ? (alerts.length - 1) * DROP_GAP + DROP_TIME : 0;
}

function advanceSequence(dt) {
  const reached = progress > STATEMENT - 0.02;
  const end = sequenceEnd();
  const target = reached ? end : 0;
  if (sequence === target) return;
  const step = reduceMotion ? end : reached ? dt : -2.5 * dt;
  sequence = Math.min(end, Math.max(0, sequence + step));
  earthDirty = true;
}

// How far marker i has dropped (0 = not yet, 1 = landed).
const markerDrop = (i) => clamp01((sequence - i * DROP_GAP) / DROP_TIME);

// How far into the zoom (0 to 1): runs forward while the page rests on the
// Antarctica slide (or past it), and backward, faster, above it.
let zoomClock = 0;

function advanceZoom(dt) {
  const reached = progress > ZOOMED - 0.02;
  const target = reached ? 1 : 0;
  if (zoomClock === target) return;
  const step = reduceMotion ? (reached ? 1 : -1) : (reached ? dt : -2.5 * dt) / ZOOM_TIME;
  zoomClock = clamp01(zoomClock + step);
  earthDirty = true;
}

// How far the map has zoomed into Antarctica (0 to 1).
const zoomAmount = () => ease(zoomClock);

// The zoom on the flat map: k, and the point it zooms toward (kept so the
// zoomed view never shows past the map's edges).
function zoomView(x, y, r) {
  const z = zoomAmount();
  if (z <= 0 || !antarctica) return null;
  const k = ZOOM_K ** z; // zooms at an even pace
  const halfW = Math.PI * r;
  const halfH = (Math.PI / 2) * r;
  const focusX = x + (antarctica.lon * Math.PI / 180) * r;
  const focusY = y - (antarctica.lat * Math.PI / 180) * r;
  const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const cx = clampTo(lerp(x, focusX, z), x - halfW + halfW / k, x + halfW - halfW / k);
  const cy = clampTo(lerp(y, focusY, z), y - halfH + halfH / k, y + halfH - halfH / k);
  // The point (cx, cy) ends up in the middle of the map's frame.
  return { k, x: x + k * (x - cx), y: y + k * (y - cy) };
}

/* Dry-lands slide: the globe comes back.
   During the scroll: it rises in from below into the slide's small map spot,
   spinning as it comes.
   After the scroll (once the page rests on the slide): it keeps spinning,
   slows to face Africa and Arabia, changes to the heatmap colors, then
   unrolls in place into a flat map cropped onto that region. Scrolling back
   up plays this part backwards, faster. */
const DRY_CENTER = [22, 1]; // lon, lat in the middle of the cropped view
const DRY_K = 2.4;          // crop: the view spans 360/2.4 = 150° of longitude
const DRY_SCROLL_SPIN = 120; // degrees it turns while the page scrolls
const DRY_TIME_SPIN = 300;   // degrees it turns after the scroll, slowing to a stop
const DRY_SPIN_TIME = 1.7;   // seconds of spinning after the scroll
const DRY_RECOLOR = [0.8, 1.5]; // seconds after the scroll: colors change to the heatmap
const DRY_UNROLL = [1.75, 2.6]; // seconds after the scroll: unrolls into the flat map

let dryClock = 0; // seconds since the page came to rest on the slide

function advanceDry(dt) {
  if (DRY < 0) return;
  const reached = progress > DRY - 0.02;
  const end = DRY_UNROLL[1];
  const target = reached ? end : 0;
  if (dryClock === target) return;
  const step = reduceMotion ? (reached ? end : -end) : reached ? dt : -2.5 * dt;
  dryClock = Math.min(end, Math.max(0, dryClock + step));
  earthDirty = true;
}

function dryState() {
  const t = clamp01(progress - (DRY - 1));
  const between = ([from, to]) => clamp01((dryClock - from) / (to - from));
  const enter = ease(t);                                           // rise into the map spot (scroll)
  const turn = d3.easeCubicOut(clamp01(dryClock / DRY_SPIN_TIME)); // spin on, slowing to face Africa
  const recolor = ease(between(DRY_RECOLOR));                      // natural colors → heatmap
  const unroll = ease(between(DRY_UNROLL));                        // globe → flat map in its spot
  const leave = clamp01(progress - DRY) * screenH;  // later slides: it moves up and away

  const box = layout.dry;
  const globeR = box.h * 0.46; // the globe fits inside the map spot
  const flatR = (box.w / (2 * Math.PI)) * DRY_K;

  // The globe spins in the middle of the map spot. Once flat, the view's
  // middle (DRY_CENTER) sits in the middle of the spot.
  const lat = (DRY_CENTER[1] * Math.PI) / 180;
  const spotX = box.x + box.w / 2;
  const spotY = box.y + box.h / 2;
  const x = spotX;
  const y = lerp(lerp(screenH + globeR * 1.4, spotY, enter), spotY + flatR * lat, unroll) - leave;

  // While unrolling, the map is kept inside its spot so it never covers the text
  // around it. The cut starts just wide enough for the globe's glow, which fades
  // as it flattens.
  const frame = { x: box.x, y: box.y - leave, w: box.w, h: box.h };
  const glowRoom = globeR * 0.35 * (1 - unroll);
  const clip = unroll > 0 ? {
    x: frame.x - glowRoom,
    y: frame.y - glowRoom,
    w: frame.w + 2 * glowRoom,
    h: frame.h + 2 * glowRoom,
  } : null;

  // Both parts turn the same way, so the spin carries on smoothly after the scroll.
  const lambda = -DRY_CENTER[0] - DRY_SCROLL_SPIN * (1 - t) - DRY_TIME_SPIN * (1 - turn);
  return {
    x,
    y,
    r: lerp(globeR, flatR, unroll),
    lambda: ((lambda % 360) + 540) % 360 - 180,
    phi: lerp(-20, 0, turn),
    unroll,
    heat: heat ? recolor : 0,
    dim: 0,
    lonC: DRY_CENTER[0],
    clip,
    frame: unroll >= 1 ? frame : null,
    focus: dryCell && unroll > 0 ? { cell: dryCell, alpha: unroll } : null,
    onlyMarkers: DRY_REGIONS, // just the three dry-land markers
  };
}

// The Earth's size, place, turn and shape for the current scroll position.
function earthState() {
  if (DRY >= 0 && progress > DRY - 1) return dryState();

  const a = ease(clamp01(progress - (CIRCA - 1)));      // slide before → Circa 2090
  const b = clamp01(progress - (HEAT - 1));             // Circa 2090 → heatmap
  const split = ease(clamp01(progress - (QUESTION - 1))) * (1 - a); // two Earths, title → question; merge before Circa
  const move = ease(clamp01(b / 0.5));                  // first half: glide, turn, recolor
  const unroll = ease(clamp01((b - 0.5) / 0.5));        // second half: flatten
  const leave = clamp01(progress - MAP_LAST);           // after the map slides: it moves up and away
  const spot = mapSpot();

  const globeR = lerp(layout.titleR, layout.titleR * 0.8, a);
  const target = Math.round(spin / 360) * 360;          // nearest turn that faces longitude 0
  const lambda = lerp(spin, target, move);

  let x = lerp(screenW / 2, spot.x, move);
  let y = lerp(screenH / 2, spot.y, move) - leave * screenH;
  let r = lerp(lerp(globeR, layout.sideR, move), spot.scale, unroll);

  // Once flat, the map has a fixed frame (its .map-slot); a zoom happens inside it.
  let frame = null;
  if (unroll >= 1) {
    frame = { x: x - Math.PI * r, y: y - (Math.PI / 2) * r, w: 2 * Math.PI * r, h: Math.PI * r };
    const zoom = zoomView(x, y, r);
    if (zoom) {
      x = zoom.x;
      y = zoom.y;
      r *= zoom.k;
    }
  }

  const z = zoomAmount();
  return {
    x,
    y,
    r,
    clip: frame, // where the flat map is cut off
    frame,       // the finished flat map's spot (markers, tooltip, outline)
    lonC: 0,     // the longitude in the middle of the flat map
    lambda: ((lambda % 360) + 540) % 360 - 180,
    phi: lerp(tilt, 0, move),
    unroll,
    heat: heat ? move : 0,
    dim: 0.5 * a * (1 - move),
    warm: a, // the glow turns orange (it fades out as the globe unrolls)
    split,
    focus: frame && antarctica && z > 0 ? { cell: antarctica, alpha: z } : null,
    otherMarkers: 1 - z, // zooming into Antarctica: the other markers fade out
  };
}

/* The split: the title's Earth divides into two smaller ones, a fossil-fueled
   one and a green one, each glowing in its color (the same colors as the
   .fossil and .green text). Fossil-fueled comes first, as in the question. */
const QUESTION = slides.indexOf(document.querySelector("#slide-question"));
const TWINS = [
  { side: -1, color: [255, 138, 115], turn: -25, code: "SSP5-8.5" }, // .fossil
  { side: 1, color: [127, 217, 154], turn: 25, code: "SSP1-2.6" },   // .green
];

// Hovering one of the two Earths (once fully split) shows its scenario under it.
let twinSpots = [];    // where each Earth was last drawn, while fully split
let hoveredTwin = -1;  // the Earth under the pointer, or -1
// The text on the slides where the Earths are split (kept clear when stacked).
const twinTextBoxes = [...document.querySelectorAll("#slide-question .title-inner")];
// How far a dropped label reaches past its Earth's edge, in Earth radii.
const TWIN_LABEL_REACH = 0.3;

window.addEventListener("pointermove", (event) => {
  const i = event.pointerType === "touch" ? -1 : twinSpots.findIndex((t) =>
    (event.clientX - t.x) ** 2 + (event.clientY - t.y) ** 2 <= t.r * t.r);
  if (i !== hoveredTwin) {
    hoveredTwin = i;
    earthDirty = true;
  }
}, { passive: true });

// One of the two Earths, part way (s.split) from the single globe to its own spot.
function twinState(s, twin) {
  const t = s.split;
  const shift = twin.side * layout.twinGap * t;
  return {
    ...s,
    x: s.x + shift * layout.twinAxis[0],
    y: s.y + shift * layout.twinAxis[1],
    r: lerp(s.r, layout.twinR, t),
    lambda: s.lambda + twin.turn * t,
    aura: t,
    auraColor: twin.color,
  };
}

const ATMOSPHERE = [110, 170, 255]; // the single Earth's blue glow
const RIM = [160, 205, 255];
const mix = (from, to, t) => from.map((v, i) => lerp(v, to[i], t));
const mixRgb = (from, to, t) => mix(from, to, t).map(Math.round).join(", ");

// "Circa 2090": the glow turns a strong orange, a planet running hot.
const WARM_GLOW = [255, 160, 50];
const borderColor = d3.interpolateRgb("rgba(225, 240, 220, 0.22)", "rgba(15, 20, 28, 0.45)");

// The glow around a globe: blue on the single Earth, shifting to its own color
// (s.aura) on each of the two split Earths. It fades as the globe unrolls.
function drawGlow(s) {
  const strength = (1 - s.unroll) * (s.glowScale ?? 1);
  if (strength <= 0) return;
  const aura = s.aura || 0;
  const warm = s.warm || 0; // blue → orange, on the way to "Circa 2090"
  const base = warm ? mix(ATMOSPHERE, WARM_GLOW, warm) : ATMOSPHERE;
  const color = mixRgb(base, s.auraColor || base, aura);
  const outer = s.r * lerp(lerp(1.28, 1.4, warm), 1.45, aura);

  const glow = ectx.createRadialGradient(s.x, s.y, s.r * 0.92, s.x, s.y, outer);
  glow.addColorStop(0, `rgba(${color}, ${strength * lerp(lerp(0.45, 0.6, warm), 0.65, aura)})`);
  glow.addColorStop(0.33, `rgba(${color}, ${strength * lerp(lerp(0.16, 0.22, warm), 0.22, aura)})`);
  glow.addColorStop(1, `rgba(${color}, 0)`);
  ectx.fillStyle = glow;
  // Kept inside the map's cut (dry-lands slide, while unrolling), like the globe itself.
  const c = s.clip;
  const x0 = c ? Math.max(s.x - outer, c.x) : s.x - outer;
  const y0 = c ? Math.max(s.y - outer, c.y) : s.y - outer;
  const x1 = c ? Math.min(s.x + outer, c.x + c.w) : s.x + outer;
  const y1 = c ? Math.min(s.y + outer, c.y + c.h) : s.y + outer;
  if (x1 > x0 && y1 > y0) ectx.fillRect(x0, y0, x1 - x0, y1 - y0);
}

function drawEarth() {
  const s = earthState();
  ectx.clearRect(0, 0, screenW, screenH);

  const globes = s.split > 0 ? TWINS.map((twin) => twinState(s, twin)) : [s];

  // Glows add up where they overlap. While the two Earths overlap (splitting or
  // merging), each glow is dimmed so that, fully on top of each other, the two
  // add up to exactly one Earth's glow.
  if (globes.length === 2) {
    const [p, q] = globes;
    const reach = Math.max(p.r, q.r) * 1.45; // a glow's outer edge
    const overlap = clamp01(1 - Math.hypot(p.x - q.x, p.y - q.y) / (2 * reach));
    for (const g of globes) g.glowScale = 1 / (1 + overlap);
  }

  // The two Earths can be hovered only once they have fully split.
  twinSpots = s.split > 0.99 ? globes.map(({ x, y, r }) => ({ x, y, r })) : [];
  if (!twinSpots.length) hoveredTwin = -1;

  ectx.globalCompositeOperation = "lighter"; // overlapping glows add up
  globes.forEach(drawGlow); // every glow first, so none covers another Earth
  ectx.globalCompositeOperation = "source-over";
  if (s.split > 0) drawTwinLabels(globes); // before the Earths, so a label drops out from behind its Earth
  else labelShow.fill(0);
  globes.forEach(drawGlobe);
}

// The scenario name under a hovered Earth: it drops down from behind the Earth
// (with a small bounce) and slides back up when the pointer leaves.
const LABEL_IN = 0.45;  // seconds to drop down
const LABEL_OUT = 0.2;  // seconds to slide back up
const labelShow = TWINS.map(() => 0); // 0 = hidden behind its Earth, 1 = dropped
let labelTime = performance.now();

function drawTwinLabels(globes) {
  const now = performance.now();
  const dt = Math.min(0.064, (now - labelTime) / 1000);
  labelTime = now;

  globes.forEach((t, i) => {
    const showing = i === hoveredTwin;
    labelShow[i] = reduceMotion
      ? Number(showing)
      : clamp01(labelShow[i] + (showing ? dt / LABEL_IN : -dt / LABEL_OUT));
    if (labelShow[i] <= 0) return;
    if (labelShow[i] < 1) earthDirty = true; // keep animating

    const drop = d3.easeBackOut.overshoot(2)(labelShow[i]);
    ectx.save();
    ectx.globalAlpha = clamp01(labelShow[i] * 2);
    ectx.font = `600 ${Math.round(Math.max(14, t.r * 0.11))}px ${SANS}`;
    ectx.textAlign = "center";
    // Normally under its Earth. Stacked on a tall screen, the top Earth's label
    // rises above it instead, so it doesn't land in the text between them.
    const up = layout.twinLabelOut && TWINS[i].side < 0;
    ectx.textBaseline = up ? "bottom" : "top";
    ectx.fillStyle = `rgb(${TWINS[i].color.join(", ")})`;
    ectx.fillText(TWINS[i].code, t.x, t.y + (up ? -1 : 1) * t.r * lerp(0.82, 1.12, drop));
    ectx.restore();
  });
}

// Draws the Earth for one state: a globe, part-way unrolled, or the flat map.
function drawGlobe(s) {
  const round = 1 - s.unroll; // how much it still looks like a ball
  const aura = s.aura || 0;   // how much a split Earth glows in its own color instead of blue

  projection
    .morph(s.unroll)
    .scale(s.r)
    .translate([s.x, s.y])
    .rotate([s.lambda, s.phi]);
  const clipAngle = s.unroll >= 1 ? 179.9 : 90 + 89.5 * s.unroll;
  setClip(clipAngle);

  // The flat map stays inside its frame, even when zoomed in.
  flatView = s.frame ? { x: s.x, y: s.y, r: s.r, lonC: s.lonC, frame: s.frame } : null;
  if (s.clip) {
    ectx.save();
    ectx.beginPath();
    ectx.rect(s.clip.x, s.clip.y, s.clip.w, s.clip.h);
    ectx.clip();
  }

  // Natural colors: ocean, grid lines, land
  if (s.heat < 1) {
    const ocean = ectx.createRadialGradient(
      s.x - s.r * 0.35, s.y - s.r * 0.4, s.r * 0.05,
      s.x, s.y, s.r
    );
    ocean.addColorStop(0, "#3b86c9");
    ocean.addColorStop(0.55, "#174a86");
    ocean.addColorStop(1, "#08223f");
    ectx.beginPath();
    path(sphere);
    ectx.fillStyle = ocean;
    ectx.fill();

    ectx.beginPath();
    path(graticule);
    ectx.strokeStyle = "rgba(255, 255, 255, 0.07)";
    ectx.lineWidth = 0.6;
    ectx.stroke();

    if (land) {
      ectx.beginPath();
      path(land);
      ectx.fillStyle = "#4f8a57";
      ectx.fill();
    }
  }

  // Heatmap colors, fading in over the natural ones
  if (s.heat > 0) {
    ectx.save();
    ectx.globalAlpha = s.heat;
    if (s.unroll >= 1) drawFlatHeat(s);
    else drawHeatSquares(s, clipAngle);
    ectx.restore();
  }

  // Country borders: light on the natural globe, dark on the heatmap.
  // With no heatmap drawn, the land just filled is still the current path, so it is reused.
  if (land) {
    if (s.heat > 0) {
      ectx.beginPath();
      path(land);
    }
    ectx.strokeStyle = borderColor(s.heat);
    ectx.lineWidth = lerp(0.5, 0.6, s.heat);
    ectx.stroke();
  }

  // Night side, lit from the upper left
  if (round > 0) {
    const shade = ectx.createRadialGradient(
      s.x - s.r * 0.45, s.y - s.r * 0.45, s.r * 0.2,
      s.x - s.r * 0.1, s.y - s.r * 0.1, s.r * 1.35
    );
    shade.addColorStop(0, "rgba(2, 5, 15, 0)");
    shade.addColorStop(0.55, `rgba(2, 5, 15, ${0.25 * round})`);
    shade.addColorStop(1, `rgba(2, 5, 15, ${0.85 * round})`);
    ectx.beginPath();
    path(sphere);
    ectx.fillStyle = shade;
    ectx.fill();
  }

  // Outline the square the line chart is about (Antarctica, or the chosen dry-land spot)
  if (s.focus && heat) drawFocusSquare(s.focus.cell, s.focus.alpha);

  // Alert markers (slide 3 onward). While zoomed into Antarctica, only its marker
  // stays; on the dry-lands map, only the three dry-land markers.
  if (s.frame && alerts && sequence > 0) {
    const others = s.otherMarkers ?? 1;
    const opacityOf = s.onlyMarkers
      ? (i) => (s.onlyMarkers.includes(alerts[i].label) ? 1 : 0)
      : (i) => (alerts[i].label === "Antarctica" ? 1 : others);
    drawMarkers(s.frame, ectx, projection, markerDrop, opacityOf);
  }

  // Edge: a bright rim on the globe, a faint frame around the flat map
  if (!s.frame) {
    ectx.beginPath();
    path(sphere);
    const rim = s.warm ? mix(RIM, WARM_GLOW, s.warm) : RIM;
    ectx.strokeStyle = `rgba(${mixRgb(rim, s.auraColor || rim, aura)}, ${lerp(lerp(0.18, 0.35, round), 0.7, aura)})`;
    ectx.lineWidth = lerp(lerp(1, 1.2, round), 1.6, aura);
    ectx.stroke();
  }
  if (s.clip) ectx.restore(); // ends the clip to the map's frame
  if (s.frame) {
    ectx.strokeStyle = "rgba(160, 205, 255, 0.18)";
    ectx.lineWidth = 1;
    ectx.strokeRect(s.frame.x, s.frame.y, s.frame.w, s.frame.h);
  }

  // Dimmed behind "Circa 2090" so the title reads clearly
  if (s.dim > 0) {
    ectx.beginPath();
    path(sphere);
    ectx.fillStyle = `rgba(3, 6, 13, ${s.dim})`;
    ectx.fill();
  }
}

const SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

// A white outline around a marked square (the one the line chart shows).
function drawFocusSquare(cell, alpha, ctx = ectx, project = projection) {
  const { lon, lat } = cell;
  const [x0, y0] = project([lon - heat.cellLon / 2, lat + heat.cellLat / 2]);
  const [x1, y1] = project([lon + heat.cellLon / 2, lat - heat.cellLat / 2]);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
  ctx.lineWidth = 4;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 2;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  ctx.restore();
}

// Warning-sign markers, drawn like the Pick a Place ones: a "!" triangle over a
// leader arrow pointing at the square, with "Area: +gap" beside it. They keep
// the same size on screen when the map zooms. Each one falls in and bounces.
// By default they go on the story's Earth canvas; the explore map passes its own
// canvas, projection, and a drop of 1 (already landed).
// opacityOf(i) dims a marker (the explore map fades the one under the pointer).
// Returns each drawn marker's box on screen, for finding the one under the pointer.
function drawMarkers(frame, ctx = ectx, project = projection, drop = markerDrop, opacityOf = () => 1) {
  const size = Math.min(1, Math.max(0.7, frame.w / 900)); // a little smaller on small maps
  const boxes = [];

  alerts.forEach((alert, i) => {
    const p = drop(i);
    if (p <= 0) return;

    const [x, y] = project([alert.cell.lon, alert.cell.lat]);
    const below = y - 52 * size < frame.y; // no room above (top edge): draw it below the square
    const f = (v) => (below ? -v : v);
    const fall = (1 - d3.easeBounceOut(p)) * 70; // drops from above and bounces to rest

    ctx.save();
    ctx.globalAlpha = clamp01(p * 4) * opacityOf(i);
    ctx.translate(x, y - fall);
    ctx.scale(size, size);
    ctx.strokeStyle = "#1c2128";
    ctx.lineWidth = 1.75;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // Leader line and arrowhead pointing at the square
    ctx.beginPath();
    ctx.moveTo(0, f(-27));
    ctx.lineTo(0, f(-5));
    ctx.moveTo(-4, f(-10));
    ctx.lineTo(0, f(-4));
    ctx.lineTo(4, f(-10));
    ctx.stroke();

    // Warning triangle (always point-up). Blue marks a low spot, not a hotspot.
    ctx.beginPath();
    if (below) {
      ctx.moveTo(0, 27);
      ctx.lineTo(14, 52);
      ctx.lineTo(-14, 52);
    } else {
      ctx.moveTo(0, -52);
      ctx.lineTo(14, -27);
      ctx.lineTo(-14, -27);
    }
    ctx.closePath();
    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = alert.pick === "lowest" ? "#8cc0e8" : "#f5b700";
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.stroke();

    ctx.fillStyle = "#1c2128";
    ctx.textAlign = "center";
    ctx.font = `800 17px ${SANS}`;
    ctx.fillText("!", 0, below ? 48 : -31);

    // Label on its preferred side, switching sides if it would run off the map.
    const text = `${alert.label}: ${signed(alert.gap)}`;
    ctx.font = `700 12px ${SANS}`;
    const width = ctx.measureText(text).width;
    const fitsRight = x + (18 + width) * size <= frame.x + frame.w - 4;
    const fitsLeft = x - (18 + width) * size >= frame.x + 4;
    const left = alert.side === "left" ? fitsLeft || !fitsRight : !fitsRight;
    ctx.textAlign = left ? "right" : "left";
    const lx = left ? -18 : 18;
    const ly = below ? 45 : -34;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 3;
    ctx.strokeText(text, lx, ly);
    ctx.fillText(text, lx, ly);

    ctx.restore();

    // The marker's box on screen: badge, arrow and label.
    const xs = [-16, 16, left ? lx - width : lx + width];
    const ys = below ? [0, 54] : [-54, 0];
    boxes.push({
      i,
      x0: x + Math.min(...xs) * size,
      x1: x + Math.max(...xs) * size,
      y0: y - fall + ys[0] * size,
      y1: y - fall + ys[1] * size,
    });
  });
  return boxes;
}

// The finished flat map: the one-pixel-per-square image, stretched sharp.
// When the map is centered away from longitude 0 (s.lonC), the image is
// shifted and drawn again one world-width over, so the map wraps around.
function drawFlatHeat(s) {
  ectx.imageSmoothingEnabled = false;
  const width = 2 * Math.PI * s.r;
  const left = s.x - Math.PI * s.r - ((s.lonC || 0) * Math.PI / 180) * s.r;
  const top = s.y - (Math.PI / 2) * s.r;
  for (const shift of s.lonC ? [-width, 0, width] : [0]) {
    ectx.drawImage(heat.image, left + shift, top, width, Math.PI * s.r);
  }
}

// Projects every grid corner to the screen into heat.px / heat.py: the same
// result as projection(corner) for this state, but done in one tight loop
// (rotate the point on the sphere, then blend the globe and flat positions).
// While it is still a globe (no unroll), no trigonometry is needed at all.
function projectCorners(s) {
  const { cornerXYZ, px, py } = heat;
  const dl = (s.lambda * Math.PI) / 180;
  const dp = (s.phi * Math.PI) / 180;
  const cosL = Math.cos(dl), sinL = Math.sin(dl);
  const cosP = Math.cos(dp), sinP = Math.sin(dp);
  const t = s.unroll;
  const k = s.r;

  for (let i = 0, j = 0; i < px.length; i++, j += 3) {
    const x = cornerXYZ[j], y = cornerXYZ[j + 1], z = cornerXYZ[j + 2];
    const x1 = x * cosL - y * sinL; // turn around the poles (λ)
    const y1 = x * sinL + y * cosL;
    const x2 = x1 * cosP - z * sinP; // tilt (φ)
    const z2 = z * cosP + x1 * sinP;
    let u = y1; // the globe (orthographic): the rotated point seen head-on
    let v = z2;
    if (t > 0) {
      const lam = Math.atan2(y1, x2); // the flat map (equirectangular)
      const phi = Math.asin(Math.max(-1, Math.min(1, z2)));
      u += t * (lam - u);
      v += t * (phi - v);
    }
    px[i] = s.x + k * u;
    py[i] = s.y - k * v;
  }
}

// While it is still a globe or unrolling: each square drawn as its own shape.
// Squares are filled only (no outline): each is grown by SEAM px on every side
// so neighbors overlap a little and no hairline gaps show between them.
const SEAM = 0.4;
function drawHeatSquares(s, clipAngle) {
  const { cells, px, py, cols, binColor } = heat;
  projectCorners(s);

  // Skip squares hidden on the far side.
  const lon = (-s.lambda * Math.PI) / 180;
  const lat = (-s.phi * Math.PI) / 180;
  const cx = Math.cos(lat) * Math.cos(lon);
  const cy = Math.cos(lat) * Math.sin(lon);
  const cz = Math.sin(lat);
  const minCos = Math.cos((clipAngle * Math.PI) / 180);
  // A square cut by the map's back edge (the line opposite the middle) would be
  // stretched across the whole map while it unrolls; skip any that wide.
  const tooWide = s.r;

  let mx = 0; // middle of the square being drawn
  let my = 0;
  const gx = (c) => px[c] + (px[c] > mx ? SEAM : -SEAM);
  const gy = (c) => py[c] + (py[c] > my ? SEAM : -SEAM);

  // Far half first, so the half facing the viewer ends up on top while unrolling.
  for (const group of [heat.far, heat.near]) {
    for (let bin = 0; bin < BINS; bin++) {
      const list = group[bin];
      if (!list.length) continue;
      ectx.beginPath();
      let drew = false;
      for (const index of list) {
        const cell = cells[index];
        if (cell.v[0] * cx + cell.v[1] * cy + cell.v[2] * cz < minCos) continue;
        const sw = cell.corner;
        const se = sw + 1;
        const nw = sw + cols + 1;
        const ne = nw + 1;
        if (Math.abs(px[se] - px[sw]) > tooWide || Math.abs(px[ne] - px[nw]) > tooWide) continue;
        // Push each corner SEAM px away from the square's middle.
        mx = (px[sw] + px[se] + px[ne] + px[nw]) / 4;
        my = (py[sw] + py[se] + py[ne] + py[nw]) / 4;
        ectx.moveTo(gx(sw), gy(sw));
        ectx.lineTo(gx(se), gy(se));
        ectx.lineTo(gx(ne), gy(ne));
        ectx.lineTo(gx(nw), gy(nw));
        ectx.closePath();
        drew = true;
      }
      if (drew) {
        ectx.fillStyle = binColor[bin];
        ectx.fill();
      }
    }
  }
}

/* Color legend under the heatmap (one on each slide that shows the map) */
function drawLegend(heatData) {
  document.querySelectorAll(".heat-legend").forEach((node, i) => drawOneLegend(node, i, heatData));
}

// Redraws just the Your Turn legend (its selected-place mark changes with each pick).
function drawExploreLegend() {
  const node = document.querySelector(".explore-map-foot .heat-legend");
  if (!node || !heat) return;
  drawOneLegend(node, [...document.querySelectorAll(".heat-legend")].indexOf(node), heat);
}

// Marks on a legend's scale, each a line through the color bar with a label under it:
//   data-global-mark:   the global average gap (dark line, under a notch)
//   data-selected-mark: the place picked on the Your Turn map (white line, like the
//                       white outline around that square on the map)
function legendMarks(node, globalGap) {
  const marks = [];
  if (node.hasAttribute("data-global-mark")) {
    marks.push({ value: globalGap, text: `Global average: ${signed(globalGap)}`, line: "#03060d", notch: true });
  }
  if (node.hasAttribute("data-selected-mark") && exploreCell && !regionState.regions.length) {
    const { gap } = lateNumbers(exploreCell);
    const name = exploreLabel.length > 20 ? `${exploreLabel.slice(0, 19)}…` : exploreLabel;
    marks.push({ value: gap, text: `${name}: ${signed(gap)}`, line: "#fff", strong: true });
  }
  return marks;
}

// How much of Earth's surface has each size of gap: area-weighted bins over
// [-gapLimit, gapLimit], computed once. Also sorted gaps with running area
// shares, for "bigger than N% of Earth's surface".
let gapDistribution = null;
function getGapDistribution() {
  if (gapDistribution || !warmingData || !heat) return gapDistribution;
  const { gapLimit } = heat;
  const BIN_COUNT = 64;
  const bins = new Float64Array(BIN_COUNT);
  const items = warmingData.cells.map((cell) => ({
    gap: cell.late[HIGH] - cell.late[LOW],
    weight: Math.cos((cell.lat * Math.PI) / 180),
  }));
  const total = d3.sum(items, (d) => d.weight);
  for (const { gap, weight } of items) {
    const b = Math.max(0, Math.min(BIN_COUNT - 1, Math.floor(((gap + gapLimit) / (2 * gapLimit)) * BIN_COUNT)));
    bins[b] += weight / total;
  }
  items.sort((a, b) => a.gap - b.gap);
  let running = 0;
  const cumulative = items.map((d) => (running += d.weight / total));
  gapDistribution = { bins, binWidth: (2 * gapLimit) / BIN_COUNT, gaps: items.map((d) => d.gap), cumulative };
  return gapDistribution;
}

// The share of Earth's surface (0–1) whose gap is smaller than `gap`.
function shareBelow(gap) {
  const dist = getGapDistribution();
  if (!dist) return null;
  const k = d3.bisectLeft(dist.gaps, gap);
  return k ? dist.cumulative[k - 1] : 0;
}

function drawOneLegend(node, i, { color, gapLimit, globalGap }) {
  const W = 340;
  const marks = legendMarks(node, globalGap);
  // Your Turn's legend doubles as a histogram: bars over the color scale show how
  // much of Earth's surface has each gap, so the picked place can be read against it.
  const dist = node.hasAttribute("data-selected-mark") ? getGapDistribution() : null;
  const HIST = dist ? 30 : 0;
  const H = (node.hasAttribute("data-global-mark") || node.hasAttribute("data-selected-mark") ? 66 : 52) + HIST;
  const gradientId = `heat-gradient-${i}`;
  const scale = d3.scaleLinear([-toUnit(gapLimit), toUnit(gapLimit)], [10, W - 10]);
  d3.select(node).selectChildren("svg").remove(); // redrawn when the unit changes
  const svg = d3.select(node)
    .insert("svg", ":first-child")
    .attr("viewBox", `0 0 ${W} ${H}`)
    .attr("width", W)
    .style("max-width", "100%")
    .attr("aria-hidden", "true");

  const gradient = svg.append("defs").append("linearGradient").attr("id", gradientId);
  gradient.selectAll("stop")
    .data(d3.range(0, 1.0001, 0.1))
    .join("stop")
    .attr("offset", (t) => `${t * 100}%`)
    .attr("stop-color", (t) => color(-gapLimit + t * 2 * gapLimit));

  svg.append("text")
    .attr("x", W / 2)
    .attr("y", 10)
    .attr("text-anchor", "middle")
    .attr("fill", "currentColor")
    .attr("font-size", 11)
    .text(`Extra warming by 2091–2100, fossil-fueled minus green future (${unitSym()})`);

  if (dist) {
    const tallest = d3.max(dist.bins);
    svg.append("g").selectAll("rect").data(Array.from(dist.bins)).join("rect")
      .attr("x", (_, b) => scale(toUnit(-gapLimit + b * dist.binWidth)))
      .attr("width", Math.max(0.5, scale(toUnit(dist.binWidth)) - scale(0) - 0.6))
      .attr("y", (v) => 19 + HIST - 2 - (v / tallest) * (HIST - 4))
      .attr("height", (v) => (v / tallest) * (HIST - 4))
      .attr("fill", (_, b) => color(-gapLimit + (b + 0.5) * dist.binWidth));
  }

  svg.append("rect")
    .attr("x", 10)
    .attr("y", 19 + HIST)
    .attr("width", W - 20)
    .attr("height", 10)
    .attr("rx", 2)
    .attr("fill", `url(#${gradientId})`);

  svg.append("g")
    .attr("transform", `translate(0, ${29 + HIST})`)
    .call(d3.axisBottom(scale).ticks(8).tickSize(4).tickFormat((d) => (d > 0 ? `+${d}` : d)))
    .call((g) => g.select(".domain").remove())
    .call((g) => g.selectAll("line").attr("stroke", "currentColor").attr("stroke-opacity", 0.6))
    .call((g) => g.selectAll("text").attr("fill", "currentColor").attr("font-size", 10));

  // Each mark: a line through the color bar, a short tick under the scale, and its label.
  const labels = marks.map((m) => {
    const x = scale(toUnit(m.value));
    const g = svg.append("g").attr("class", "legend-mark");
    if (m.notch) {
      g.append("path")
        .attr("d", `M${x - 5},12.5 L${x + 5},12.5 L${x},18.5 Z`)
        .attr("fill", "currentColor");
    }
    g.append("line")
      .attr("x1", x).attr("x2", x)
      .attr("y1", 17).attr("y2", 31 + HIST)
      .attr("stroke", m.line)
      .attr("stroke-width", 2);
    g.append("line")
      .attr("x1", x).attr("x2", x)
      .attr("y1", 45 + HIST).attr("y2", 50 + HIST)
      .attr("stroke", m.strong ? "#fff" : "currentColor")
      .attr("stroke-opacity", m.strong ? 0.9 : 0.6);
    const text = g.append("text")
      .attr("y", 61 + HIST)
      .attr("text-anchor", "middle")
      .attr("fill", m.strong ? "#fff" : "currentColor")
      .attr("font-size", 10.5)
      .attr("font-weight", m.strong ? 700 : 600)
      .text(m.text);
    const w = text.node().getComputedTextLength() || m.text.length * 6;
    return { x, w, text };
  });

  // Each label sits under its mark, kept inside the legend; two that would
  // overlap are pushed apart.
  labels.sort((a, b) => a.x - b.x);
  for (const l of labels) l.c = Math.min(Math.max(l.x, l.w / 2), W - l.w / 2);
  if (labels.length === 2) {
    const [a, b] = labels;
    const overlap = a.c + a.w / 2 + 10 - (b.c - b.w / 2);
    if (overlap > 0) {
      a.c -= overlap / 2;
      b.c += overlap / 2;
      const shift = Math.max(0, a.w / 2 - a.c) - Math.max(0, b.c + b.w / 2 - W);
      a.c += shift;
      b.c += shift;
    }
  }
  for (const l of labels) l.text.attr("x", l.c);
}

/* =========================================================
   Heatmap tooltip

   The map is drawn on the Earth canvas, which sits behind the slides,
   so the pointer is read from .map-slot, the empty box in each map
   slide that the flat map lines up with exactly.
   ========================================================= */

const mapTooltip = document.querySelector(".map-tooltip");
const hoverBox = document.createElement("div");
hoverBox.className = "map-hover";

// Temperature unit. The data is in °C; these are warming amounts (differences),
// so °F is °C × 1.8 (no +32).
let useF = localStorage.getItem("tempUnit") === "F";
const toUnit = (v) => (useF ? v * 1.8 : v);
const unitSym = () => (useF ? "°F" : "°C");
const signed = (v) => `${v >= 0 ? "+" : "−"}${Math.abs(toUnit(v)).toFixed(1)}${unitSym()}`;
const coords = (lat, lon) =>
  `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`;

function showMapTooltip(event) {
  // Only once the globe has finished unrolling into the flat map.
  if (!heat || !flatView || !mapIsStill()) return hideMapTooltip();

  // Undo the map's current placement and zoom (as last drawn) to find the
  // longitude and latitude under the pointer.
  const { x: X, y: Y, r: R, lonC, frame } = flatView;
  const { clientX, clientY } = event;
  if (clientX < frame.x || clientX >= frame.x + frame.w || clientY < frame.y || clientY >= frame.y + frame.h) {
    return hideMapTooltip();
  }
  const degrees = 180 / Math.PI;
  const wrap = (v) => ((((v + 180) % 360) + 360) % 360) - 180; // keeps a longitude in −180…180
  const lon = wrap(lonC + ((clientX - X) / R) * degrees);
  const lat = ((Y - clientY) / R) * degrees;
  const i = Math.floor((lon + 180) / heat.cellLon);
  const j = Math.floor((lat + 90) / heat.cellLat); // counted from the south
  const cell = i >= 0 && i < heat.cols && j >= 0 && j < heat.rows ? heat.grid[j * heat.cols + i] : null;
  if (!cell) return hideMapTooltip();

  const slot = event.currentTarget;
  if (hoverBox.parentNode !== slot) slot.append(hoverBox);
  const box = slot.getBoundingClientRect();

  mapTooltip.innerHTML = cellTooltipHTML(cell, lat, lon);
  placeTooltip(event);

  // Outline the square under the pointer (follows the zoom).
  const west = -180 + i * heat.cellLon;
  const north = -90 + (j + 1) * heat.cellLat;
  Object.assign(hoverBox.style, {
    display: "block",
    left: `${X + (wrap(west - lonC) / degrees) * R - box.left}px`,
    top: `${Y - (north / degrees) * R - box.top}px`,
    width: `${(heat.cellLon / degrees) * R}px`,
    height: `${(heat.cellLat / degrees) * R}px`,
  });
}

// Round first so the numbers shown add up (e.g. 6.5 − 1.5 = 5.0)
const round1 = (v) => Math.round(v * 10) / 10;

// What the map tooltip says about one square (used by every map in the story).
function cellTooltipHTML(cell, lat, lon) {
  const green = round1(cell.late[LOW]);
  const fossil = round1(cell.late[HIGH]);
  const gap = round1(fossil - green);
  const place = (countryAt && countryAt(lat, lon)) || waterAt(lat, lon) || "Ocean";
  return `
    <div class="tt-place"><strong>${place}</strong> <span>${coords(lat, lon)}</span></div>
    <div class="tt-sub">Warming by 2091–2100, compared with 2015–2024</div>
    <div class="tt-row"><span class="green">Green future</span><span>${signed(green)}</span></div>
    <div class="tt-row"><span class="fossil">Fossil-fueled future</span><span>${signed(fossil)}</span></div>
    <div class="tt-row tt-gap">
      <span><i class="tt-swatch" style="background:${heat.color(gap)}"></i>Difference</span>
      <strong>${signed(gap)}</strong>
    </div>`;
}

// Shows the tooltip next to the pointer, flipped to the other side near the screen's edges.
function placeTooltip(event) {
  mapTooltip.classList.add("is-visible");
  const pad = 16;
  const tip = mapTooltip.getBoundingClientRect();
  let left = event.clientX + pad;
  let top = event.clientY + pad;
  if (left + tip.width > window.innerWidth - 8) left = event.clientX - tip.width - pad;
  if (top + tip.height > window.innerHeight - 8) top = event.clientY - tip.height - pad;
  mapTooltip.style.left = `${left}px`;
  mapTooltip.style.top = `${top}px`;
}

function hideMapTooltip() {
  mapTooltip.classList.remove("is-visible");
  hoverBox.style.display = "none";
}

for (const slot of [...mapStops.map((stop) => stop.slot), drySlot].filter(Boolean)) {
  slot.addEventListener("pointermove", showMapTooltip);
  slot.addEventListener("pointerdown", showMapTooltip); // a tap on touch screens
  slot.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "touch") hideMapTooltip(); // keep a tapped tooltip open
  });
}

/* =========================================================
   Line charts (Antarctica slide, dry-lands slide)

   Like the Pick a Place chart: the three scenarios over time, the gap
   between green and fossil-fueled shaded, and dashed global averages.
   The lines draw themselves in as the page scrolls to their slide.
   Dragging across a chart zooms it to those years (see "Zooming" below).
   ========================================================= */

const SCENARIOS = [
  { key: "ssp126", label: "Green", code: "SSP1-2.6", color: "#7fd99a" },
  { key: "ssp245", label: "Middle", code: "SSP2-4.5", color: "#8d97a8" }, // muted: only on Your Turn
  { key: "ssp585", label: "Fossil-fueled", code: "SSP5-8.5", color: "#ff8a73" },
];
const GLOBAL_KEYS = ["ssp126", "ssp585"]; // the world's two roads (drawn as a gray band)
const WORLD_GRAY = "rgba(200, 210, 225, 0.75)";
// Every chart shares one y-scale (in °C) unless its data runs past it, so a
// line's height means the same thing on every slide.
const SHARED_Y = [-1, 9];
// The two roads "split" once their gap stays above this (°C) to the end.
const SPLIT_GAP = 1;

// The y-scale for a chart (in the shown unit): the shared one, widened if the
// data runs past it. When zoomed into some years, it fits the data instead.
function chartYScale(values, zoomed, range) {
  const [lo, hi] = d3.extent(values);
  const domain = zoomed ? [Math.min(lo, 0), hi] : [Math.min(SHARED_Y[0], lo), Math.max(SHARED_Y[1], hi)];
  return d3.scaleLinear().domain(domain.map(toUnit)).range(range).nice();
}

// The year after which a gap series stays above SPLIT_GAP, or null.
function splitYear(gaps, years) {
  let k = gaps.length - 1;
  if (gaps[k] <= SPLIT_GAP) return null;
  while (k > 0 && gaps[k - 1] > SPLIT_GAP) k--;
  return k > 0 ? years[k] : null;
}

// A dotted line at `year`, labeled at the top. Returns its nodes (they fade in).
function drawSplitMarker(svg, x, M, h, year, label) {
  if (year == null || year < x.domain()[0] || year > x.domain()[1]) return [];
  const g = svg.append("g").style("pointer-events", "none");
  g.append("line")
    .attr("x1", x(year)).attr("x2", x(year)).attr("y1", M.top + 14).attr("y2", h - M.bottom)
    .attr("stroke", "rgba(255, 255, 255, 0.45)").attr("stroke-dasharray", "2 3");
  g.append("text")
    .attr("x", x(year)).attr("y", M.top + 8).attr("text-anchor", "middle")
    .attr("fill", "rgba(255, 255, 255, 0.8)").attr("font-size", 10.5).attr("font-weight", 600)
    .text(`${label} ≈ ${year}`);
  return [g.node()];
}

// The split label, in the shown unit ("Roads split" = gap stays above 1 °C).
const splitLabel = () => (useF ? "Gap stays above 1.8°F" : "Gap stays above 1°C");

// A bracket from value a to value b (°C) at x, with lines of text beside it.
function drawBracket(svg, x, y, a, b, lines, color) {
  const g = svg.append("g").style("pointer-events", "none");
  const [y0, y1] = [y(a), y(b)];
  g.append("path")
    .attr("d", `M${x},${y0} h5 V${y1} h-5`)
    .attr("fill", "none").attr("stroke", color).attr("stroke-width", 1.5);
  const mid = (y0 + y1) / 2;
  lines.forEach((line, k) => {
    g.append("text")
      .attr("x", x + 10).attr("y", mid + (k - (lines.length - 1) / 2) * 13).attr("dy", "0.35em")
      .attr("fill", k === 0 ? color : "currentColor")
      .attr("font-size", k === 0 ? 12.5 : 10.5).attr("font-weight", k === 0 ? 800 : 500)
      .text(line);
  });
  return g.node();
}

// The world's 2091–2100 gap (area-weighted), and a place's gap compared with it.
const worldGap = () => warmingData.global.late[HIGH] - warmingData.global.late[LOW];
const timesWorld = (gap) => {
  const r = gap / worldGap();
  return r >= 1.15 ? `${r.toFixed(1)}× the world's` : r <= 0.85 ? "less than the world's" : "≈ the world's";
};

// One entry per .chart-box. Its data-chart says which square it shows:
// "antarctica" (Antarctica's marker), "dry" (the chosen dry-land marker) or
// "explore" (the square picked on the last slide).
const charts = [...document.querySelectorAll(".chart-box")].map((box) => ({
  box,
  kind: box.dataset.chart,
  legend: box.parentElement.querySelector(".chart-legend"),
  slide: slides.indexOf(box.closest(".slide")),
  parts: null, // the drawn chart's parts, for the draw-in effect
}));

// The square a chart shows, and how to name it.
function chartTarget(spec) {
  const [cell, label] =
    spec.kind === "dry" ? [dryCell, dryLabel] :
    spec.kind === "explore" ? [exploreCell, exploreLabel] :
    [antarctica, "Antarctica"];
  if (!cell) return null;
  return { cell, place: `${label}, ${coords(cell.lat, cell.lon)}` };
}

function drawCharts() {
  charts.forEach(drawChart);
}

/* ----- Zooming a line chart between years -----
   Drag across a chart to pick a span of years: the chart zooms to it (the
   y-axis refits to those years). Drag again to zoom further. Double-click,
   or the "Reset zoom" button, zooms back out. spec.zoom holds the years
   shown ([from, to]), or null for all of them. */
const MIN_ZOOM_YEARS = 5;

const fullYears = () => [warmingData.years[0], warmingData.years[warmingData.years.length - 1]];

// The first and last data points to draw for the years shown (one extra on each
// side, so the lines reach the chart's edges).
function shownIndices(domain) {
  const { years } = warmingData;
  return [
    Math.max(0, Math.floor(domain[0]) - years[0]),
    Math.min(years.length - 1, Math.ceil(domain[1]) - years[0]),
  ];
}

// The whole year under the pointer, kept within the years shown.
function yearAt(x, px) {
  const [a, b] = x.domain();
  return Math.max(Math.ceil(a), Math.min(Math.floor(b), Math.round(x.invert(px))));
}

// Glides the chart from the years it shows now to `target` (null: all years).
function zoomChart(spec, target) {
  spec.zoomTimer?.stop();
  const from = spec.zoom || fullYears();
  const to = target || fullYears();
  if (reduceMotion) {
    spec.zoom = target;
    drawChart(spec);
    return;
  }
  const between = d3.interpolateArray(from, to);
  spec.zoomTimer = d3.timer((elapsed) => {
    const t = Math.min(1, elapsed / 450);
    spec.zoom = t < 1 ? [...between(ease(t))] : target;
    if (t >= 1) {
      spec.zoomTimer.stop();
      spec.zoomTimer = null;
    }
    drawChart(spec);
  });
}

// Glides a chart's lines from the place it shows now (`from`) to `to`: each
// frame draws values partway between them, so the lines, the shaded gap, the
// end labels and the y-axis all move together. spec.morph holds the in-between
// values while it runs (drawChart draws them in place of the target's).
const MORPH_MS = 650;

function morphChart(spec, from, to) {
  spec.morphTimer?.stop();
  spec.morphTimer = null;
  spec.morph = null;
  if (reduceMotion || !from || !to || from === to) {
    drawChart(spec);
    return;
  }
  // Every list drawChart reads from a place: the yearly series and the 2090s
  // numbers (late, for the gap bracket). A missing one made drawChart throw on
  // each frame, which also stopped d3's other timers, such as the map's zoom.
  const keys = [...SCENARIOS.map((s) => s.key), "late"];
  spec.morphTimer = d3.timer((elapsed) => {
    const t = Math.min(1, elapsed / MORPH_MS);
    if (t < 1) {
      const e = ease(t);
      spec.morph = Object.fromEntries(keys.map((k) =>
        [k, to[k].map((v, i) => from[k][i] + (v - from[k][i]) * e)]
      ));
    } else {
      spec.morph = null;
      spec.morphTimer.stop();
      spec.morphTimer = null;
    }
    drawChart(spec);
  });
}

// A clip that keeps lines inside the plot when zoomed (it leaves room above and
// below for thick lines). Returns the value for a clip-path attribute.
function addChartClip(spec, svg, M, w, h) {
  const clipId = `chart-clip-${spec.kind}`;
  svg.append("defs").append("clipPath").attr("id", clipId)
    .append("rect")
    .attr("x", M.left).attr("y", 0)
    .attr("width", Math.max(0, w - M.left - M.right)).attr("height", h);
  return `url(#${clipId})`;
}

// Adds dragging-to-zoom to a chart's hover area (hitArea), and the
// "Drag across years to zoom" hint or the "Reset zoom" button.
// clearHover hides the hover line and tooltip while dragging.
function addYearBrush(spec, svg, x, M, w, h, hitArea, clearHover) {
  const plotH = h - M.top - M.bottom;
  const band = svg.append("rect")
    .attr("y", M.top).attr("height", Math.max(0, plotH))
    .attr("fill", "rgba(159, 211, 255, 0.14)")
    .attr("stroke", "rgba(159, 211, 255, 0.6)")
    .style("pointer-events", "none")
    .style("display", "none");

  let start = null;
  hitArea
    .style("touch-action", "pan-y") // a vertical swipe still scrolls the page
    .on("pointerdown.zoom", (event) => {
      if (event.button !== 0) return;
      event.preventDefault(); // no text selection while dragging
      start = d3.pointer(event)[0];
      event.currentTarget.setPointerCapture(event.pointerId);
    })
    .on("pointermove.zoom", (event) => {
      if (start === null) return;
      const [px] = d3.pointer(event);
      if (Math.abs(px - start) < 4) return;
      spec.brushing = true;
      clearHover();
      const lo = Math.max(M.left, Math.min(px, start));
      const hi = Math.min(w - M.right, Math.max(px, start));
      band.style("display", null).attr("x", lo).attr("width", hi - lo);
    })
    .on("pointerup.zoom pointercancel.zoom", (event) => {
      if (start === null) return;
      const [px] = d3.pointer(event);
      const from = start;
      start = null;
      spec.brushing = false;
      band.style("display", "none");
      if (event.type === "pointercancel" || Math.abs(px - from) < 6) return;

      const [first, last] = fullYears();
      let a = Math.max(first, Math.round(x.invert(Math.min(px, from))));
      let b = Math.min(last, Math.round(x.invert(Math.max(px, from))));
      if (b - a < MIN_ZOOM_YEARS) { // too short: widen around its middle
        const mid = (a + b) / 2;
        a = Math.max(first, Math.round(mid - MIN_ZOOM_YEARS / 2));
        b = Math.min(last, a + MIN_ZOOM_YEARS);
        a = Math.max(first, b - MIN_ZOOM_YEARS);
      }
      zoomChart(spec, a <= first && b >= last ? null : [a, b]);
    })
    .on("dblclick.zoom", () => {
      if (spec.zoom) zoomChart(spec, null);
    });

  // Top left of the plot, where the lines start low and leave room; set just
  // below the split marker's label (at M.top + 8) so it doesn't cover it.
  const control = svg.append("g").attr("transform", `translate(${M.left + 8}, ${M.top + 20})`);
  if (spec.zoom) {
    const label = `Reset zoom (${Math.round(spec.zoom[0])}–${Math.round(spec.zoom[1])})`;
    control.style("cursor", "pointer").on("click", () => zoomChart(spec, null));
    const bg = control.append("rect")
      .attr("height", 20).attr("rx", 10)
      .attr("fill", "rgba(10, 15, 28, 0.9)")
      .attr("stroke", "rgba(159, 211, 255, 0.55)");
    const text = control.append("text")
      .attr("x", 9).attr("y", 10).attr("dy", "0.35em")
      .attr("fill", "#9fd3ff").attr("font-size", 10.5).attr("font-weight", 600)
      .text(label);
    bg.attr("width", (text.node().getComputedTextLength() || label.length * 6) + 18);
  } else {
    // On the title row, at the right, so it doesn't sit on the lines or gridlines.
    // If the row is too narrow for both, the title drops its details first,
    // then the hint is left out.
    const hint = svg.append("text")
      .attr("x", w - M.right).attr("y", M.top - 9).attr("text-anchor", "end")
      .attr("fill", "currentColor").attr("opacity", 0.55).attr("font-size", 10.5)
      .style("pointer-events", "none")
      .text("Drag across years to zoom");
    const title = svg.select("text.chart-title").node();
    if (title) {
      const fits = () => M.left + title.getComputedTextLength() + 14 <= w - M.right - hint.node().getComputedTextLength();
      if (!fits() && title.dataset.short) title.textContent = title.dataset.short;
      if (!fits()) hint.remove();
    }
  }
}

function drawChart(spec) {
  // Last slide with regions traced: the chart compares the regions instead.
  if (spec.kind === "explore" && regionsTraced()) return drawRegionChart(spec);
  // Dry-lands slide: the three areas' gaps against the world's.
  if (spec.kind === "dry") return drawDryChart(spec);
  const target = chartTarget(spec);
  if (!warmingData || !target) return;
  const chartBox = spec.box;
  const w = chartBox.clientWidth;
  const h = chartBox.clientHeight;
  if (!w || !h) return;

  const { years, global } = warmingData;
  const { place } = target;
  // Mid-glide between two places (see morphChart): draw the in-between values.
  const cell = spec.morph || target.cell;
  spec.drawnCell = cell; // where the next glide starts from
  // The story's charts show only the two roads; Your Turn adds the middle one, muted.
  const roads = spec.kind === "explore" ? SCENARIOS : SCENARIOS.filter((s) => s.key !== "ssp245");
  const compact = w < 460;
  // Right side: names at the line ends, then the gap bracket.
  const M = { top: 22, right: compact ? 92 : 168, bottom: 26, left: 40 };

  chartBox.querySelector("svg")?.remove();
  const svg = d3.select(chartBox).append("svg")
    .attr("width", w)
    .attr("height", h)
    .attr("aria-hidden", "true");

  const domain = spec.zoom || fullYears();
  const [i0, i1] = shownIndices(domain);
  const shown = (list) => list.slice(i0, i1 + 1);
  const x = d3.scaleLinear(domain, [M.left, w - M.right]);
  const values = roads.flatMap((s) => shown(cell[s.key])).concat(shown(global.ssp126), shown(global.ssp585), [0]);
  // yAxis is in the shown unit; y takes °C values.
  const yAxis = chartYScale(values, Boolean(spec.zoom), [h - M.bottom, M.top]);
  const y = (v) => yAxis(toUnit(v));
  const line = d3.line().x((_, i) => x(years[i])).y((v) => y(v));
  const band = d3.area().x((_, i) => x(years[i])).y0((d) => y(d[0])).y1((d) => y(d[1]));
  // Fewer ticks when there is less room, like the Pick a Place chart.
  const xTicks = Math.max(3, Math.min(9, Math.floor((w - M.left - M.right) / 70)));
  const yTicks = Math.max(3, Math.min(7, Math.floor((h - M.top - M.bottom) / 45)));

  svg.append("g")
    .attr("class", "grid")
    .attr("transform", `translate(${M.left}, 0)`)
    .call(d3.axisLeft(yAxis).ticks(yTicks).tickSize(-(w - M.left - M.right)).tickFormat(""))
    .call((g) => g.select(".domain").remove());

  svg.append("g")
    .attr("class", "axis")
    .attr("transform", `translate(0, ${h - M.bottom})`)
    .call(d3.axisBottom(x).ticks(xTicks).tickFormat(d3.format("d")).tickSizeOuter(0));

  svg.append("g")
    .attr("class", "axis")
    .attr("transform", `translate(${M.left}, 0)`)
    .call(d3.axisLeft(yAxis).ticks(yTicks).tickFormat((v) => `${v}°`))
    .call((g) => g.select(".domain").remove());

  svg.append("text")
    .attr("class", "chart-title")
    .attr("data-short", `Warming since 2015–2024 (${unitSym()})`)
    .attr("x", M.left)
    .attr("y", M.top - 9)
    .attr("fill", "currentColor")
    .attr("font-size", 11)
    .text(`Warming since 2015–2024 (${unitSym()}), 10-year average`);

  // The 2015–2024 baseline
  svg.append("line")
    .attr("x1", M.left).attr("x2", w - M.right)
    .attr("y1", y(0)).attr("y2", y(0))
    .attr("stroke", "rgba(255, 255, 255, 0.35)");

  // Parts that fade in, and lines that draw in (kept inside the plot when zoomed)
  const clip = addChartClip(spec, svg, M, w, h);
  // The world's gap: a gray band between its two roads, edged with dashes.
  const worldBand = svg.append("path")
    .attr("clip-path", clip)
    .attr("d", band(global.ssp126.map((v, i) => [v, global.ssp585[i]])))
    .attr("fill", "rgba(200, 210, 225, 0.13)");
  const globals = svg.append("g")
    .attr("clip-path", clip)
    .selectAll("path")
    .data(GLOBAL_KEYS)
    .join("path")
    .attr("d", (key) => line(global[key]))
    .attr("fill", "none")
    .attr("stroke", WORLD_GRAY)
    .attr("stroke-width", 1.25)
    .attr("stroke-dasharray", "4 4");
  // This place's gap: the shaded band between its two roads.
  const gapBand = svg.append("path")
    .attr("clip-path", clip)
    .attr("d", band(cell.ssp126.map((v, i) => [v, cell.ssp585[i]])))
    .attr("fill", "#ff8a73")
    .attr("fill-opacity", 0.26);

  const series = svg.append("g")
    .attr("clip-path", clip)
    .selectAll("path")
    .data(roads)
    .join("path")
    .attr("d", (s) => line(cell[s.key]))
    .attr("fill", "none")
    .attr("stroke", (s) => s.color)
    .attr("stroke-width", (s) => (s.key === "ssp245" ? 1.4 : 2.4))
    .attr("stroke-linejoin", "round")
    .attr("stroke-linecap", "round");

  // Where the roads split for good (their gap stays above SPLIT_GAP to the end).
  const split = splitYear(cell.ssp585.map((v, i) => v - cell.ssp126[i]), years);
  const marks = drawSplitMarker(svg, x, M, h, split, splitLabel());

  // Names at the end of each line (the last year shown), pushed apart so they don't overlap
  const endYear = Math.min(years.length - 1, Math.round(domain[1]) - years[0]);
  const ends = roads.map((s) => ({ s, y: y(cell[s.key][endYear]) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 14);
  const labels = svg.append("g")
    .selectAll("text")
    .data(compact ? [] : ends) // compact: the legend names them; the bracket needs the room
    .join("text")
    .attr("x", w - M.right + 6)
    .attr("y", (d) => d.y)
    .attr("dy", "0.35em")
    .attr("fill", (d) => d.s.color)
    .attr("font-size", 11)
    .attr("font-weight", 700)
    .text((d) => d.s.label);

  // The 2091–2100 gap, bracketed beside the chart, with how it compares to the world's.
  if (domain[1] >= 2091) {
    const gap = cell.late[HIGH] - cell.late[LOW];
    const lines = compact
      ? [signed(gap), "gap, 2090s", timesWorld(gap)]
      : [`${signed(gap)} gap`, "in the 2090s:", timesWorld(gap), `(world: ${signed(worldGap())})`];
    marks.push(drawBracket(svg, w - M.right + (compact ? 6 : 86), y, cell.late[LOW], cell.late[HIGH], lines, "#ff8a73"));
  }

  // Hover: a line at the year under the pointer, a dot on each series, and the values
  const rule = svg.append("line")
    .attr("y1", M.top).attr("y2", h - M.bottom)
    .attr("stroke", "rgba(255, 255, 255, 0.5)")
    .style("display", "none");
  const dots = svg.append("g")
    .selectAll("circle")
    .data(roads)
    .join("circle")
    .attr("r", 4)
    .attr("fill", (s) => s.color)
    .attr("stroke", "#0a0f1c")
    .attr("stroke-width", 1.5)
    .style("display", "none");

  const hideHover = () => {
    rule.style("display", "none");
    dots.style("display", "none");
    hideMapTooltip();
  };
  const hitArea = svg.append("rect")
    .attr("x", M.left).attr("y", M.top)
    .attr("width", Math.max(0, w - M.left - M.right))
    .attr("height", Math.max(0, h - M.top - M.bottom))
    .attr("fill", "transparent")
    .style("cursor", "crosshair")
    .on("pointermove pointerdown", (event) => {
      if (spec.brushing) return;
      const [px] = d3.pointer(event);
      const year = yearAt(x, px);
      const i = year - years[0];
      rule.attr("x1", x(year)).attr("x2", x(year)).style("display", null);
      dots.attr("cx", x(year)).attr("cy", (s) => y(cell[s.key][i])).style("display", null);
      const rows = roads.map((s) =>
        `<div class="tt-row"><span style="color:${s.color}">${s.label} (${s.code})</span><strong>${signed(cell[s.key][i])}</strong></div>`
      ).join("");
      mapTooltip.innerHTML = `
        <div class="tt-place"><strong>${year}</strong> <span>10-year average</span></div>
        <div class="tt-sub">${place}</div>
        ${rows}
        <div class="tt-row tt-gap"><span>Gap here</span><strong>${signed(cell.ssp585[i] - cell.ssp126[i])}</strong></div>
        <div class="tt-row"><span style="color:var(--on-dark-muted)">World gap</span><span>${signed(global.ssp585[i] - global.ssp126[i])}</span></div>`;
      placeTooltip(event);
    })
    .on("pointerleave", hideHover);
  addYearBrush(spec, svg, x, M, w, h, hitArea, hideHover);

  spec.legend.innerHTML =
    roads.map((s) =>
      `<span><i class="swatch" style="color:${s.color}"></i>${s.label} (${s.code})</span>`
    ).join("") +
    `<span><i class="swatch band"></i>Gap here</span>` +
    `<span><i class="swatch band world"></i>World's two roads and gap</span>`;

  spec.parts = {
    series: series.nodes().map((node) => ({ node })), // measured only when needed (updateChartReveal)
    fades: [gapBand.node(), worldBand.node(), ...globals.nodes(), ...labels.nodes(), ...marks],
  };
  updateChartReveal();
}

/* Dry-lands chart: each marked area's gap (fossil-fueled minus green),
   averaged over the whole area, against the world's gap. The area picked with
   the buttons is drawn bold; the other two stay faint for comparison. */
function drawDryChart(spec) {
  if (!warmingData || !alerts) return;
  const chartBox = spec.box;
  const w = chartBox.clientWidth;
  const h = chartBox.clientHeight;
  if (!w || !h) return;

  const { years, global } = warmingData;
  const gapSeries = (d) => d.ssp585.map((v, i) => v - d.ssp126[i]);
  const areas = DRY_REGIONS.map((label) => {
    const { area } = alerts.find((a) => a.label === label);
    return { label, gaps: gapSeries(area), late: area.late[HIGH] - area.late[LOW], picked: label === dryLabel };
  });
  const world = gapSeries(global);
  const picked = areas.find((a) => a.picked) || areas[0];
  const compact = w < 460;
  const M = { top: 22, right: compact ? 96 : 168, bottom: 26, left: 40 };

  chartBox.querySelector("svg")?.remove();
  const svg = d3.select(chartBox).append("svg").attr("width", w).attr("height", h).attr("aria-hidden", "true");

  const domain = spec.zoom || fullYears();
  const [i0, i1] = shownIndices(domain);
  const shown = (list) => list.slice(i0, i1 + 1);
  const x = d3.scaleLinear(domain, [M.left, w - M.right]);
  const yAxis = chartYScale(areas.flatMap((a) => shown(a.gaps)).concat(shown(world), [0]), Boolean(spec.zoom), [h - M.bottom, M.top]);
  const y = (v) => yAxis(toUnit(v));
  const line = d3.line().x((_, i) => x(years[i])).y((v) => y(v));
  const xTicks = Math.max(3, Math.min(9, Math.floor((w - M.left - M.right) / 70)));
  const yTicks = Math.max(3, Math.min(7, Math.floor((h - M.top - M.bottom) / 45)));

  svg.append("g").attr("class", "grid").attr("transform", `translate(${M.left}, 0)`)
    .call(d3.axisLeft(yAxis).ticks(yTicks).tickSize(-(w - M.left - M.right)).tickFormat(""))
    .call((g) => g.select(".domain").remove());
  svg.append("g").attr("class", "axis").attr("transform", `translate(0, ${h - M.bottom})`)
    .call(d3.axisBottom(x).ticks(xTicks).tickFormat(d3.format("d")).tickSizeOuter(0));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${M.left}, 0)`)
    .call(d3.axisLeft(yAxis).ticks(yTicks).tickFormat((v) => `${v}°`))
    .call((g) => g.select(".domain").remove());
  svg.append("text").attr("class", "chart-title").attr("data-short", `Gap: fossil-fueled minus green (${unitSym()})`)
    .attr("x", M.left).attr("y", M.top - 9).attr("fill", "currentColor").attr("font-size", 11)
    .text(`Gap: fossil-fueled minus green (${unitSym()}), whole-area average`);
  svg.append("line").attr("x1", M.left).attr("x2", w - M.right).attr("y1", y(0)).attr("y2", y(0))
    .attr("stroke", "rgba(255, 255, 255, 0.35)");

  const clip = addChartClip(spec, svg, M, w, h);
  const worldLine = svg.append("path").attr("clip-path", clip).attr("d", line(world)).attr("fill", "none")
    .attr("stroke", WORLD_GRAY).attr("stroke-width", 1.75).attr("stroke-dasharray", "5 4");
  // Faint areas first, so the picked one is drawn on top.
  const order = [...areas].sort((a, b) => a.picked - b.picked);
  const series = svg.append("g").attr("clip-path", clip).selectAll("path").data(order).join("path")
    .attr("d", (a) => line(a.gaps)).attr("fill", "none")
    .attr("stroke", "#ff8a73")
    .attr("stroke-opacity", (a) => (a.picked ? 1 : 0.35))
    .attr("stroke-width", (a) => (a.picked ? 2.75 : 1.5))
    .attr("stroke-linejoin", "round").attr("stroke-linecap", "round");

  const marks = drawSplitMarker(svg, x, M, h, splitYear(picked.gaps, years), splitLabel());

  // Labels at the line ends: each area's 2090s gap, and the world's.
  const endYear = Math.min(years.length - 1, Math.round(domain[1]) - years[0]);
  const ends = [
    ...areas.map((a) => ({
      text: compact ? signed(a.late) : `${a.label} ${signed(a.late)}`,
      y: y(a.gaps[endYear]), color: "#ff8a73", strong: a.picked, faint: !a.picked,
    })),
    { text: `World ${signed(worldGap())}`, y: y(world[endYear]), color: WORLD_GRAY },
  ].sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 14);
  // Room under the picked label for its "× the world's" line.
  const pickedAt = ends.findIndex((d) => d.strong);
  if (!compact && pickedAt >= 0) for (let i = pickedAt + 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + (i === pickedAt + 1 ? 27 : 14));
  const labels = svg.append("g").selectAll("text").data(ends).join("text")
    .attr("x", w - M.right + 6).attr("y", (d) => d.y).attr("dy", "0.35em")
    .attr("fill", (d) => d.color).attr("fill-opacity", (d) => (d.faint ? 0.6 : 1))
    .attr("font-size", 11).attr("font-weight", (d) => (d.strong ? 800 : 600))
    .text((d) => d.text);
  if (!compact && domain[1] >= 2091 && pickedAt >= 0) {
    marks.push(svg.append("text").attr("x", w - M.right + 6).attr("y", ends[pickedAt].y + 13).attr("dy", "0.35em")
      .attr("fill", "currentColor").attr("font-size", 10.5).text(timesWorld(picked.late)).node());
  }

  const rule = svg.append("line").attr("y1", M.top).attr("y2", h - M.bottom)
    .attr("stroke", "rgba(255, 255, 255, 0.5)").style("display", "none");
  const hideHover = () => { rule.style("display", "none"); hideMapTooltip(); };
  const hitArea = svg.append("rect")
    .attr("x", M.left).attr("y", M.top)
    .attr("width", Math.max(0, w - M.left - M.right)).attr("height", Math.max(0, h - M.top - M.bottom))
    .attr("fill", "transparent").style("cursor", "crosshair")
    .on("pointermove pointerdown", (event) => {
      if (spec.brushing) return;
      const year = yearAt(x, d3.pointer(event)[0]);
      const i = year - years[0];
      rule.attr("x1", x(year)).attr("x2", x(year)).style("display", null);
      const rows = areas.map((a) =>
        `<div class="tt-row"><span style="${a.picked ? "color:#ff8a73;font-weight:700" : ""}">${a.label}</span><strong>${signed(a.gaps[i])}</strong></div>`
      ).join("");
      mapTooltip.innerHTML = `
        <div class="tt-place"><strong>${year}</strong> <span>10-year average</span></div>
        <div class="tt-sub">Gap (fossil-fueled minus green), averaged over each area</div>
        ${rows}
        <div class="tt-row tt-gap"><span style="color:var(--on-dark-muted)">World</span><span>${signed(world[i])}</span></div>`;
      placeTooltip(event);
    })
    .on("pointerleave", hideHover);
  addYearBrush(spec, svg, x, M, w, h, hitArea, hideHover);

  spec.legend.innerHTML =
    `<span><i class="swatch" style="color:#ff8a73"></i>${picked.label} (picked)</span>` +
    `<span><i class="swatch faint" style="color:#ff8a73"></i>The other two areas</span>` +
    `<span><i class="swatch dashed"></i>World</span>`;

  spec.parts = {
    series: series.nodes().map((node) => ({ node })), // measured only when needed (updateChartReveal)
    fades: [worldLine.node(), ...labels.nodes(), ...marks],
  };
  updateChartReveal();
}

// Dry-lands slide: buttons pick which marked square the chart (and outline) shows.
const regionButtons = [...document.querySelectorAll(".region-picker button")];

function setDryRegion(label) {
  const alert = alerts && alerts.find((a) => a.label === label);
  if (!alert) return;
  dryCell = alert.cell;
  dryLabel = label;
  for (const button of regionButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.region === label));
    // Show each area's average gap on its button, once known.
    const match = alerts.find((a) => a.label === button.dataset.region);
    const value = button.querySelector(".region-gap");
    if (match?.area && value) value.textContent = signed(match.area.late[HIGH] - match.area.late[LOW]);
  }
  earthDirty = true;
}

for (const button of regionButtons) {
  button.addEventListener("click", () => {
    setDryRegion(button.dataset.region);
    const spec = charts.find((c) => c.kind === "dry");
    if (spec) drawChart(spec); // all three areas stay drawn; the picked one turns bold
  });
}

// Draws each chart's lines in from left to right as the page scrolls to its slide.
function updateChartReveal() {
  for (const spec of charts) {
    if (!spec.parts) continue;
    const reveal = clamp01(progress - (spec.slide - 1));
    for (const part of spec.parts.series) {
      const { node } = part;
      if (reveal >= 1) {
        // Fully drawn: no dash needed, so the line isn't measured. Measuring
        // (getTotalLength) forces a layout, which made redraws during a
        // glide between places (and the map's zoom) stutter.
        node.style.strokeDasharray = "";
        node.style.strokeDashoffset = "";
        continue;
      }
      part.length ??= node.getTotalLength();
      node.style.strokeDasharray = `${part.length} ${part.length}`;
      node.style.strokeDashoffset = String(part.length * (1 - reveal));
    }
    for (const node of spec.parts.fades) node.style.opacity = String(ease(reveal));
  }
}

/* =========================================================
   Slide 5: ice-albedo illustration

   Sunlight comes in from the sun at top left. Where it lands on ice it
   bounces back to space; where it lands on open ocean it is absorbed (a warm
   glow). The slider sets how much of the ice has melted. The share reflected
   uses NSIDC's figures: snow-covered sea ice ~90%, open ocean ~6%.
   ========================================================= */

const FACT = slides.indexOf(document.querySelector(".slide-fact"));
const ICE_REFLECTS = 0.9;
const OCEAN_REFLECTS = 0.06;
const SUN = [90, 70];
const SURFACE_Y = 296;
const RAY_XS = d3.range(9).map((i) => 120 + i * 55); // where each ray lands

const albedoSvg = d3.select(".albedo-svg");
const iceSlider = document.querySelector(".albedo-slider");
const iceValue = document.querySelector(".albedo-value");
const albedoReadout = document.querySelector(".albedo-readout");
const loopSteps = [...document.querySelectorAll(".feedback-loop li")];

const albedo = (() => {
  const defs = albedoSvg.append("defs");
  const gradient = (id, stops, attrs = {}) => {
    const g = defs.append(attrs.radial ? "radialGradient" : "linearGradient").attr("id", id);
    if (!attrs.radial) g.attr("x1", 0).attr("y1", 0).attr("x2", 0).attr("y2", 1);
    stops.forEach(([offset, color, opacity = 1]) =>
      g.append("stop").attr("offset", offset).attr("stop-color", color).attr("stop-opacity", opacity));
  };
  gradient("albedo-sky", [[0, "#060b1a"], [1, "#16284d"]]);
  gradient("albedo-ocean", [[0, "#0f4c7e"], [1, "#04182e"]]);
  gradient("albedo-ice", [[0, "#ffffff"], [1, "#bcd8ef"]]);
  gradient("albedo-sun", [[0, "#fff6d0"], [0.35, "#ffd36b"], [1, "#ffb347", 0]], { radial: true });
  gradient("albedo-heat", [[0, "#ffb070", 0.95], [1, "#ff6a3d", 0]], { radial: true });

  albedoSvg.append("rect").attr("width", 600).attr("height", 400).attr("fill", "url(#albedo-sky)");
  albedoSvg.append("circle").attr("cx", SUN[0]).attr("cy", SUN[1]).attr("r", 70).attr("fill", "url(#albedo-sun)");
  albedoSvg.append("circle").attr("cx", SUN[0]).attr("cy", SUN[1]).attr("r", 24).attr("fill", "#ffd36b");

  const label = (x, y, text, anchor = "start") =>
    albedoSvg.append("text")
      .attr("x", x).attr("y", y)
      .attr("text-anchor", anchor)
      .attr("fill", "#b4bfcd")
      .attr("font-size", 13)
      .attr("font-family", SANS)
      .text(text);
  label(126, 58, "Sunlight");
  label(588, 26, "Reflected back to space", "end");

  // Ocean, with a warm tint that grows as it absorbs more
  albedoSvg.append("rect").attr("y", 300).attr("width", 600).attr("height", 100).attr("fill", "url(#albedo-ocean)");
  const warmth = albedoSvg.append("rect")
    .attr("y", 300).attr("width", 600).attr("height", 100)
    .attr("fill", "#ff6a3d");

  // Heat haze: warm air rising off the open water. It is clipped to the melted
  // (ocean) part, and gets stronger as more ice melts.
  gradient("albedo-haze", [[0, "#ff8a4a", 0], [1, "#ff8a4a", 0.45]]);
  const hazeClip = defs.append("clipPath").attr("id", "albedo-haze-clip")
    .append("rect").attr("y", 150).attr("height", 150).attr("width", 0);
  const haze = albedoSvg.append("g").attr("clip-path", "url(#albedo-haze-clip)");
  haze.append("rect").attr("y", 190).attr("width", 600).attr("height", 110).attr("fill", "url(#albedo-haze)");
  d3.range(10).forEach((i) => {
    const x = 80 + i * 55; // starts right of the thermometer
    haze.append("path")
      .attr("class", "haze-wisp")
      .attr("d", `M${x},296 q8,-14 0,-28 t0,-28 t0,-28`)
      .attr("fill", "none")
      .attr("stroke", "#ffb070")
      .attr("stroke-width", 2.5)
      .attr("stroke-linecap", "round")
      .style("animation-delay", `${(i % 4) * -0.6}s`);
  });

  const ice = albedoSvg.append("path").attr("fill", "url(#albedo-ice)").attr("stroke", "#e8f4ff");

  // One ray per landing spot: the incoming beam, its reflection, and a heat glow
  const rays = RAY_XS.map((x) => {
    const dx = x - SUN[0];
    const dy = SURFACE_Y - SUN[1];
    const back = (SURFACE_Y - 30) / dy; // the reflection rises to near the top
    const g = albedoSvg.append("g");
    g.append("line")
      .attr("class", "ray")
      .attr("x1", SUN[0]).attr("y1", SUN[1])
      .attr("x2", x).attr("y2", SURFACE_Y)
      .attr("stroke", "#ffd36b");
    const reflected = g.append("line")
      .attr("class", "ray")
      .attr("x1", x).attr("y1", SURFACE_Y)
      .attr("x2", x + dx * back).attr("y2", 30)
      .attr("stroke", "#cfe6ff");
    const glow = g.append("circle")
      .attr("class", "heat-glow")
      .attr("cx", x).attr("cy", SURFACE_Y + 14)
      .attr("r", 16)
      .attr("fill", "url(#albedo-heat)");
    return { x, reflected, glow };
  });

  // Thermometer on the left: its level is the share of sunlight absorbed as heat.
  const THERMO_TOP = 150;
  const THERMO_BOTTOM = 266;
  const thermo = albedoSvg.append("g").attr("aria-hidden", "true");
  thermo.append("text")
    .attr("x", 34).attr("y", THERMO_TOP - 8)
    .attr("text-anchor", "middle")
    .attr("fill", "#b4bfcd")
    .attr("font-size", 12)
    .attr("font-family", SANS)
    .text("Heat");
  thermo.append("rect")
    .attr("x", 25).attr("y", THERMO_TOP)
    .attr("width", 18).attr("height", THERMO_BOTTOM - THERMO_TOP + 4)
    .attr("rx", 9)
    .attr("fill", "rgba(10, 15, 28, 0.85)")
    .attr("stroke", "#b4bfcd").attr("stroke-width", 1.5);
  thermo.append("circle")
    .attr("cx", 34).attr("cy", THERMO_BOTTOM + 14).attr("r", 13)
    .attr("fill", "rgba(10, 15, 28, 0.85)")
    .attr("stroke", "#b4bfcd").attr("stroke-width", 1.5);
  const thermoFill = thermo.append("rect").attr("x", 29.5).attr("width", 9).attr("rx", 4.5);
  const thermoBulb = thermo.append("circle").attr("cx", 34).attr("cy", THERMO_BOTTOM + 14).attr("r", 9);
  const setThermo = (absorbed) => {
    const top = THERMO_BOTTOM - absorbed * (THERMO_BOTTOM - THERMO_TOP - 6);
    const color = d3.interpolateRgb("#ffd36b", "#ff4a3d")(clamp01((absorbed - 0.1) / 0.84));
    thermoFill.attr("y", top).attr("height", THERMO_BOTTOM + 8 - top).attr("fill", color);
    thermoBulb.attr("fill", color);
  };

  return { warmth, ice, rays, haze, hazeClip, setThermo };
})();

// Shows the picture and numbers for a share of ice melted, 0 to 100 (%).
// The ice sits on the right and its edge retreats rightward as it melts,
// so the edge moves the same way as the slider's thumb.
function setIceMelted(melted) {
  const f = 1 - melted / 100; // share of the surface still covered by ice
  const edge = (melted / 100) * 600; // the ice reaches from here to the right edge

  albedo.ice
    .attr("d", edge > 594 ? null :
      `M600,286 H${edge + 8} L${edge},293 L${edge + 5},301 L${edge - 2},312 H600 Z`);
  for (const ray of albedo.rays) {
    const onIce = ray.x > edge + 4;
    ray.reflected.style("display", onIce ? null : "none");
    ray.glow.style("display", onIce ? "none" : null);
  }

  const reflected = ICE_REFLECTS * f + OCEAN_REFLECTS * (1 - f);
  albedo.warmth.attr("opacity", 0.3 * (1 - f));
  albedo.hazeClip.attr("width", edge);
  albedo.haze.attr("opacity", 0.25 + 0.75 * (1 - f)); // more open water: more rising heat
  albedo.setThermo(1 - reflected);
  iceSlider.value = String(Math.round(melted));
  iceValue.textContent = `${Math.round(melted)}%`;
  albedoReadout.innerHTML =
    `<span class="reflected">Reflected back to space <strong>${Math.round(reflected * 100)}%</strong></span>` +
    `<span class="absorbed">Absorbed as heat <strong>${Math.round((1 - reflected) * 100)}%</strong></span>`;
}

setIceMelted(0);

// The first time the page rests on slide 5, the ice melts back on its own
// (unless the reader grabs the slider first).
let meltPlayed = false;
let meltFrame = null;

iceSlider.addEventListener("input", () => {
  if (meltFrame) cancelAnimationFrame(meltFrame);
  meltFrame = null;
  meltPlayed = true;
  setIceMelted(Number(iceSlider.value));
});

function playMelt() {
  meltPlayed = true;
  if (reduceMotion) return setIceMelted(70);
  const start = performance.now();
  const step = (now) => {
    const t = clamp01((now - start) / 3500);
    setIceMelted(70 * ease(t)); // melts 70% of the ice
    meltFrame = t < 1 ? requestAnimationFrame(step) : null;
  };
  meltFrame = requestAnimationFrame(step);
}

// Runs every frame: starts the melt, and lights the loop's steps in turn.
let litStep = -1;
function factTick(time) {
  const onFact = Math.abs(progress - FACT) < 0.02;
  if (onFact && !meltPlayed) playMelt();

  const step = onFact && !reduceMotion ? Math.floor(time / 1300) % loopSteps.length : -1;
  if (step !== litStep) {
    litStep = step;
    loopSteps.forEach((li, i) => li.classList.toggle("is-lit", i === step));
  }
}

/* =========================================================
   Last slide: explore the map yourself

   The heatmap again, drawn on its own canvas. Click a spot to see its line
   chart, numbers and science note. Drag on the map to trace a region (like a
   lasso); up to two regions can be traced, and a third replaces the oldest.
   Each region's warming is the average of the squares inside it (weighted by
   their size), and the chart and numbers then compare the regions. Scroll
   zooms, Shift+drag moves the map (on touch: one finger traces, two fingers
   zoom and move). Same data, colors, markers and tooltip as the story.
   ========================================================= */

const exploreSlide = document.querySelector(".slide-explore");
const exploreMapBox = document.querySelector(".explore-map");
const exploreCanvas = document.querySelector(".explore-canvas");
const xctx = exploreCanvas ? exploreCanvas.getContext("2d") : null;
const exploreReset = document.querySelector(".explore-reset");
const exploreSelect = document.querySelector(".explore-select");
const exploreAlertsToggle = document.querySelector(".explore-show-alerts");
const regionTools = document.querySelector(".explore-region-tools");
const regionBadge = document.querySelector(".explore-region-badge");
const clearButton = document.querySelector(".explore-clear-btn");
const exploreStats = document.querySelector(".explore-stats");
const EXPLORE = exploreSlide ? slides.indexOf(exploreSlide) : -1;

const EXPLORE_START = { name: "San Diego", lat: 32.7, lon: -117.2 };
const JUMP_ZOOM = 4;          // how far "Jump to" zooms in
const REGION_COLORS = ["#8b5cf6", "#f59e0b"]; // region 1 (violet), region 2 (amber)
const MAX_REGIONS = 2;
const CLICK_MOVE = 5;         // px: a press that moves less than this is a click, not a trace
const MIN_REGION_AREA = 80;   // px²: smaller traces are ignored
const MIN_LOOP_AREA = 400;    // px²: a smaller loop where the line crosses itself is a wobble, not the region
const TRACE_STEP = 3;         // px: how far the pointer moves before the trace adds a point

// Science notes, from the Pick a Place prototype's notes (with their sources).
const DRYLAND_NOTE = {
  title: "Why can dry land warm more?",
  text: "Land heats faster than the ocean, and dry ground has less water available for evaporative cooling. That leaves more energy to heat the surface and air. Higher evaporative demand and declining soil moisture can strengthen this effect in dry regions, so the high-emissions and low-emissions futures separate more.",
  source: "IPCC: Deserts and semiarid regions",
  url: "https://www.ipcc.ch/report/ar6/wg2/chapter/ccp3/",
};
const SCIENCE_NOTES = {
  "Antarctica": {
    title: "Why can polar warming become amplified?",
    text: "Snow and ice reflect much of the Sun's energy. When they shrink, darker land or ocean absorbs more energy and adds to the warming, which is known as the ice-albedo feedback. Around Antarctica, Southern Ocean heat uptake and circulation also shape where and how quickly that amplification appears.",
    source: "IPCC: Future global climate",
    url: "https://www.ipcc.ch/report/ar6/wg1/chapter/chapter-4/",
  },
  "Canadian Arctic": {
    title: "Why is the Arctic gap so large?",
    text: "The Arctic has several reinforcing feedbacks. Losing reflective snow and sea ice allows more solar energy to be absorbed, while high-latitude atmospheric feedbacks make the extra heat less efficiently released to space. Together these processes help the Arctic warm faster than the global average.",
    source: "IPCC: Future global climate",
    url: "https://www.ipcc.ch/report/ar6/wg1/chapter/chapter-4/",
  },
  "Atlantic Ocean": {
    title: "Why can the North Atlantic show a smaller gap?",
    text: "The Atlantic overturning circulation carries heat northward. In climate-model experiments, a weaker circulation can reduce that heat transport and leave a relative cool patch in the North Atlantic, sometimes called the North Atlantic warming hole. Winds, mixing, and other ocean processes can contribute too, so this pattern should not be attributed to one cause alone.",
    source: "NOAA GFDL: Atlantic circulation and heat transport",
    url: "https://www.gfdl.noaa.gov/research_highlight/on-the-atlantic-extratropical-tropical-teleconnection-in-response-to-external-freshwater-forcing/",
  },
  "Australia": DRYLAND_NOTE,
  "Saudi Arabia": DRYLAND_NOTE,
  "NW Africa": DRYLAND_NOTE,
  "South Africa": DRYLAND_NOTE,
};
const GENERAL_NOTE = {
  title: "What can shape the gap here?",
  text: "A grid cell's warming gap can reflect several processes, including the contrast between land and ocean, soil moisture, snow or ice, and atmospheric or ocean circulation. This view uses one climate model, so it is better for exploring broad patterns than assigning one exact cause to every selected square. Choose one of the marked locations for an explanation of a well-known regional mechanism.",
};
// Countries in the marked dry areas (the same lists the markers use).
const DRY_COUNTRIES = new Set([
  "Morocco", "W. Sahara", "Algeria", "Tunisia", "Mauritania", "Mali", "Senegal", "Gambia",
  "Guinea-Bissau", "Guinea", "Saudi Arabia", "South Africa", "Australia",
]);

// Which note goes with a spot: the marked area it is in, if any.
function noteFor(label, lat, country, water, gap) {
  if (SCIENCE_NOTES[label]) return SCIENCE_NOTES[label];
  if (lat < -60) return SCIENCE_NOTES["Antarctica"];
  if (lat >= 60) return SCIENCE_NOTES["Canadian Arctic"];
  if (water === "Atlantic Ocean" && gap < 0) return SCIENCE_NOTES["Atlantic Ocean"];
  if (country && DRY_COUNTRIES.has(country)) return DRYLAND_NOTE;
  return GENERAL_NOTE;
}

// What the chart and numbers show. exploreCell/exploreLabel feed the line chart
// for one place (see chartTarget); with regions traced, the region chart is used.
let exploreCell = null;
let exploreLabel = "";
let explorePlace = null; // the last place picked by click or "Jump to"
const explore = {
  w: 0, h: 0, s0: 0, t: d3.zoomIdentity, hover: null, showAlerts: true,
  markerBoxes: [],     // where each alert marker was last drawn
  hoverMarker: -1,     // the marker under the pointer (drawn see-through), or -1
};
const MARKER_HOVER_OPACITY = 0.35;
// Traced regions (oldest first). Each: { points: [[lon, lat], ...], data }.
// trace: the region being drawn now, in screen points.
const regionState = { regions: [], trace: null, pointers: new Set() };
const exploreProjection = d3.geoEquirectangular();
// The country outlines, traced once at scale 1 (longitude/latitude in radians,
// centered on 0, 0). Each frame only scales and moves this saved path, so
// zooming doesn't re-project every border point (that made "Jump to" stutter).
let exploreLand = null;
function exploreLandPath() {
  if (!exploreLand) {
    exploreLand = new Path2D();
    d3.geoPath(d3.geoEquirectangular().scale(1).translate([0, 0]), exploreLand)(land);
  }
  return exploreLand;
}

// The square at a longitude/latitude.
function gridCell(lat, lon) {
  if (!heat) return null;
  const i = Math.floor((lon + 180) / heat.cellLon);
  const j = Math.floor((lat + 90) / heat.cellLat);
  return i >= 0 && i < heat.cols && j >= 0 && j < heat.rows ? heat.grid[j * heat.cols + i] : null;
}

// The middle of an outline. A tangled outline (one that crosses itself) may have
// no proper center, so fall back to the average of its points.
function middleOf(points) {
  const c = d3.polygonCentroid(points);
  return Number.isFinite(c[0]) && Number.isFinite(c[1]) ? c : [d3.mean(points, (p) => p[0]), d3.mean(points, (p) => p[1])];
}

// Any regions traced: the chart compares them (used by drawChart).
const regionsTraced = () => regionState.regions.length > 0;

/* ----- A region's warming: the average of the squares inside it ----- */

// Squares get smaller toward the poles, so each counts by its size (cos of latitude).
// The region is kept in longitude/latitude, and this flat map is longitude/latitude
// stretched evenly, so "inside" is the same as inside the outline you see.
function regionData(points) {
  const lons = points.map((p) => p[0]);
  const lats = points.map((p) => p[1]);
  const [lon0, lon1] = d3.extent(lons);
  const [lat0, lat1] = d3.extent(lats);
  let inside = warmingData.cells.filter((cell) =>
    cell.lon >= lon0 && cell.lon <= lon1 && cell.lat >= lat0 && cell.lat <= lat1 &&
    d3.polygonContains(points, [cell.lon, cell.lat]));
  if (!inside.length) {
    // Too small to hold a square's middle: use the square under the region's middle.
    const middle = gridCell(d3.mean(lats), d3.mean(lons));
    inside = middle ? [middle] : [];
  }
  const average = averageCells(inside);
  if (!average) return null;
  const [lon, lat] = middleOf(points);
  return { ...average, lat, lon, cells: inside };
}

// The average of some squares, over time and for 2091–2100. Squares get smaller
// toward the poles, so each counts by its size (cos of latitude).
function averageCells(cells) {
  const keys = ["ssp126", "ssp245", "ssp585"];
  const n = warmingData.years.length;
  const sums = Object.fromEntries(keys.map((k) => [k, new Float64Array(n)]));
  const late = [0, 0, 0];
  let weight = 0;
  for (const cell of cells) {
    const wgt = Math.cos((cell.lat * Math.PI) / 180);
    for (const k of keys) for (let i = 0; i < n; i++) sums[k][i] += cell[k][i] * wgt;
    for (let s = 0; s < 3; s++) late[s] += cell.late[s] * wgt;
    weight += wgt;
  }
  if (!weight) return null;
  const average = Object.fromEntries(keys.map((k) => [k, Array.from(sums[k], (v) => v / weight)]));
  return { ...average, late: late.map((v) => v / weight), count: cells.length };
}

/* ----- Zoom and pan ----- */

// Unzoomed, the map is the biggest 2:1 box that fits its card. A plain drag
// traces a region, so the map moves with Shift+drag (or two fingers).
const exploreZoom = d3.zoom()
  .scaleExtent([1, 12])
  .filter((event) => {
    if (event.type === "wheel") return true;
    if (event.type === "touchstart") return event.touches.length > 1;
    return event.type === "mousedown" && event.shiftKey && !event.button;
  })
  .on("zoom", (event) => {
    explore.t = event.transform;
    const zoomed = explore.t.k > 1.01;
    exploreReset.hidden = !zoomed;
    exploreCanvas.classList.toggle("is-zoomed", zoomed);
    hideMapTooltip();
    drawExplore();
  });

function sizeExplore() {
  if (!xctx) return;
  const { w, h } = fitCanvas(exploreCanvas, xctx);
  explore.w = w;
  explore.h = h;
  explore.s0 = Math.min(w / (2 * Math.PI), h / Math.PI);
  const mapW = 2 * Math.PI * explore.s0;
  const mapH = Math.PI * explore.s0;
  const x0 = (w - mapW) / 2;
  const y0 = (h - mapH) / 2;
  exploreZoom.extent([[0, 0], [w, h]]).translateExtent([[x0, y0], [x0 + mapW, y0 + mapH]]);
  drawExplore();
}

/* ----- Drawing the map ----- */

function drawExplore() {
  if (!xctx || !heat || !explore.w) return;
  const { w, h, s0, t } = explore;
  const r = s0 * t.k;
  const X = t.applyX(w / 2); // where longitude 0, latitude 0 is drawn
  const Y = t.applyY(h / 2);
  exploreProjection.scale(r).translate([X, Y]);

  xctx.clearRect(0, 0, w, h);
  const left = Math.max(0, X - Math.PI * r);
  const top = Math.max(0, Y - (Math.PI / 2) * r);
  const frame = {
    x: left,
    y: top,
    w: Math.min(w, X + Math.PI * r) - left,
    h: Math.min(h, Y + (Math.PI / 2) * r) - top,
  };

  xctx.save();
  xctx.beginPath();
  xctx.rect(frame.x, frame.y, frame.w, frame.h);
  xctx.clip();

  xctx.imageSmoothingEnabled = false;
  xctx.drawImage(heat.image, X - Math.PI * r, Y - (Math.PI / 2) * r, 2 * Math.PI * r, Math.PI * r);

  if (land) {
    xctx.save();
    xctx.translate(X, Y);
    xctx.scale(r, r);
    xctx.strokeStyle = "rgba(15, 20, 28, 0.45)";
    xctx.lineWidth = (t.k > 2 ? 0.9 : 0.6) / r; // in screen pixels, despite the scale
    xctx.stroke(exploreLandPath());
    xctx.restore();
  }

  // The square under the pointer
  if (explore.hover && explore.hover !== exploreCell && !regionState.trace) {
    const c = explore.hover;
    const [x0, y0] = exploreProjection([c.lon - heat.cellLon / 2, c.lat + heat.cellLat / 2]);
    const [x1, y1] = exploreProjection([c.lon + heat.cellLon / 2, c.lat - heat.cellLat / 2]);
    xctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    xctx.lineWidth = 1.25;
    xctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  }

  if (regionsTraced()) {
    regionState.regions.forEach((region, i) => drawRegionOutline(region.points.map((p) => exploreProjection(p)), i, true));
  } else if (exploreCell) {
    // The chosen square: an outline, and a dot so it shows even when zoomed out
    drawFocusSquare(exploreCell, 1, xctx, exploreProjection);
    const [cx, cy] = exploreProjection([exploreCell.lon, exploreCell.lat]);
    xctx.beginPath();
    xctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
    xctx.fillStyle = "#fff";
    xctx.fill();
    xctx.strokeStyle = "#0a0f1c";
    xctx.lineWidth = 1.5;
    xctx.stroke();
  }

  // The region being traced, in the color it will get
  if (regionState.trace) {
    const next = Math.min(regionState.regions.length, MAX_REGIONS - 1);
    drawRegionOutline(regionState.trace.points, next, false);
  }

  explore.markerBoxes = alerts && explore.showAlerts
    ? drawMarkers(frame, xctx, exploreProjection, () => 1,
        (i) => (i === explore.hoverMarker ? MARKER_HOVER_OPACITY : 1))
    : [];
  xctx.restore();

  xctx.strokeStyle = "rgba(160, 205, 255, 0.18)";
  xctx.lineWidth = 1;
  xctx.strokeRect(frame.x, frame.y, frame.w, frame.h);
}

// A region's outline (screen points): dashed, in its color. Finished regions are
// closed and lightly filled; the one being traced is just the line so far.
function drawRegionOutline(points, i, finished) {
  if (points.length < 2) return;
  const color = REGION_COLORS[i];
  xctx.save();
  xctx.beginPath();
  points.forEach(([x, y], k) => (k ? xctx.lineTo(x, y) : xctx.moveTo(x, y)));
  if (finished) {
    xctx.closePath();
    xctx.globalAlpha = 0.15;
    xctx.fillStyle = color;
    xctx.fill();
    xctx.globalAlpha = 1;
  }
  xctx.lineJoin = "round";
  xctx.lineCap = "round";
  xctx.setLineDash([]);
  xctx.lineWidth = finished ? 4 : 3;
  xctx.strokeStyle = "rgba(10, 15, 28, 0.55)"; // a dark edge so the line reads on any color
  xctx.stroke();
  xctx.setLineDash(finished ? [6, 4] : [4, 4]);
  xctx.lineWidth = finished ? 2.2 : 1.6;
  xctx.strokeStyle = color;
  xctx.stroke();

  if (finished) {
    // Number tag at the region's middle
    const [cx, cy] = middleOf(points);
    xctx.setLineDash([]);
    xctx.beginPath();
    xctx.arc(cx, cy, 9, 0, Math.PI * 2);
    xctx.fillStyle = color;
    xctx.fill();
    xctx.lineWidth = 1.5;
    xctx.strokeStyle = "#0a0f1c";
    xctx.stroke();
    xctx.fillStyle = "#0a0f1c";
    xctx.font = `800 11px ${SANS}`;
    xctx.textAlign = "center";
    xctx.textBaseline = "middle";
    xctx.fillText(String(i + 1), cx, cy + 0.5);
  }
  xctx.restore();
}

// The longitude/latitude at a screen point, or null off the map.
function exploreLonLat([px, py]) {
  const [lon, lat] = exploreProjection.invert([px, py]);
  return lon >= -180 && lon < 180 && lat > -90 && lat <= 90 ? { lon, lat } : null;
}
const explorePointer = (event) => exploreLonLat(d3.pointer(event, exploreCanvas));

/* ----- What the right side shows ----- */

function setExploreHeading(title, metaHTML) {
  document.querySelector(".explore-place").textContent = title;
  document.querySelector(".explore-meta").innerHTML = metaHTML;
}

function setExploreNote(note) {
  const noteBox = document.querySelector(".explore-note");
  noteBox.querySelector("h3").textContent = note.title;
  noteBox.querySelector("p").textContent = note.text;
  const link = noteBox.querySelector("a");
  link.hidden = !note.url;
  if (note.url) {
    link.href = note.url;
    link.textContent = `Source: ${note.source}`;
  }
}

// The 2091–2100 numbers for a square or a region.
function lateNumbers(data) {
  const green = round1(data.late[LOW]);
  const fossil = round1(data.late[HIGH]);
  return { green, fossil, gap: round1(fossil - green) };
}

const globalGapNow = () => round1(warmingData.global.late[HIGH] - warmingData.global.late[LOW]);

const regionTag = (i) =>
  `<span class="area-tag" style="background:${REGION_COLORS[i]}">${i + 1}</span>`;

// " It's bigger than N% of Earth's surface." (see the histogram on the legend)
function rankSentence(gap) {
  const share = shareBelow(gap);
  if (share == null) return "";
  const pct = Math.round(share * 100);
  return pct >= 50
    ? ` It's bigger than the gap on ${pct}% of Earth's surface.`
    : ` It's smaller than the gap on ${100 - pct}% of Earth's surface.`;
}

// The numbers card: one place (three tiles and a sentence), or the traced
// regions side by side (a small table).
function renderExploreStats(place, regions) {
  const globalGap = globalGapNow();
  if (!regions.length) {
    const { green, fossil, gap } = lateNumbers(place);
    exploreStats.classList.remove("is-compare");
    exploreStats.innerHTML = `
      <div class="stat"><strong class="fossil">${signed(fossil)}</strong><span>Fossil-fueled · 2090s</span></div>
      <div class="stat"><strong class="green">${signed(green)}</strong><span>Green · 2090s</span></div>
      <div class="stat"><strong>${signed(gap)}</strong><span>Difference</span></div>
      <p class="explore-compare">${
        gap < 0 ? "Here the fossil-fueled road ends up cooler than the green one, unlike almost everywhere else." :
        gap > globalGap * 1.2 ? `That gap is about ${(gap / globalGap).toFixed(1)}× the global gap of ${signed(globalGap)}.` :
        gap < globalGap * 0.8 ? `That gap is smaller than the global gap of ${signed(globalGap)}.` :
        `That gap is close to the global gap of ${signed(globalGap)}.`
      }${rankSentence(gap)}</p>`;
    return;
  }

  const numbers = regions.map((region) => lateNumbers(region.data));
  const rows = numbers.map((n, i) => `
    ${regionTag(i)}
    <strong class="fossil">${signed(n.fossil)}</strong>
    <strong class="green">${signed(n.green)}</strong>
    <strong>${signed(n.gap)}</strong>`).join("");
  let sentence;
  if (numbers.length === 1) {
    const ratio = numbers[0].gap / globalGap;
    sentence = `This region's gap is ${ratio.toFixed(1)}× the global gap of ${signed(globalGap)}. Trace another region to compare.`;
  } else {
    const diff = round1(Math.abs(numbers[0].gap - numbers[1].gap));
    const bigger = numbers[0].gap > numbers[1].gap ? 1 : 2;
    sentence = diff < 0.1
      ? `Both regions face about the same gap. Worldwide it is ${signed(globalGap)}.`
      : `${regionLabel(bigger - 1)}'s gap is ${toUnit(diff).toFixed(1)}${unitSym()} bigger. Worldwide the gap is ${signed(globalGap)}.`;
  }
  exploreStats.classList.add("is-compare");
  exploreStats.innerHTML = `
    <span></span>
    <span class="stat-head">Fossil-fueled</span>
    <span class="stat-head">Green</span>
    <span class="stat-head">Difference</span>
    ${rows}
    <p class="explore-compare">${sentence}</p>`;
}

// What to call region i in sentences, tooltips and legends: its name if it
// came from a "Try:" button, otherwise "Region 1" / "Region 2".
const regionLabel = (i) => regionState.regions[i]?.name || `Region ${i + 1}`;

// A traced region's name: the countries covering most of it (by area), or the
// water at its middle when it holds no land.
function regionName(data) {
  if (!countryAt) return `around ${coords(data.lat, data.lon)}`;
  const byCountry = d3.rollups(
    data.cells.map((c) => ({ name: countryAt(c.lat, c.lon), w: Math.cos((c.lat * Math.PI) / 180) })).filter((d) => d.name),
    (v) => d3.sum(v, (d) => d.w), (d) => d.name,
  ).sort((a, b) => b[1] - a[1]);
  if (!byCountry.length) return waterAt(data.lat, data.lon) || "Open ocean";
  const names = byCountry.slice(0, 2).map(([name]) => name);
  return names.join(", ") + (byCountry.length > 2 ? ` +${byCountry.length - 2} more` : "");
}

// A region's size, from its squares (each 2.5° × 2°, shrinking toward the poles).
function regionArea(cells) {
  const [dLon, dLat] = warmingData.cellSize.map((d) => (d * Math.PI) / 180);
  const km2 = d3.sum(cells, (c) => 6371 ** 2 * dLon * dLat * Math.cos((c.lat * Math.PI) / 180));
  return km2 >= 1e6 ? `about ${(km2 / 1e6).toFixed(1)} million km²` : `about ${Math.round(km2 / 1e3).toLocaleString()},000 km²`;
}

// Ready-made comparisons ("Try:" buttons): two regions each, as [lon, lat] outlines.
const lonLatBox = (w, s, e, n) => [[w, s], [e, s], [e, n], [w, n]];
const EXPLORE_PRESETS = {
  "sahara-amazon": [{ name: "Sahara", points: lonLatBox(-12, 16, 32, 30) }, { name: "Amazon", points: lonLatBox(-74, -12, -50, 2) }],
  "arctic-tropics": [{ name: "Arctic", points: lonLatBox(-179.9, 66.5, 179.9, 85) }, { name: "Tropics", points: lonLatBox(-179.9, -23.4, 179.9, 23.4) }],
  "europe-us": [{ name: "Europe", points: lonLatBox(-10, 36, 30, 60) }, { name: "Contiguous U.S.", points: lonLatBox(-124, 30, -70, 48) }],
  // The North Atlantic "warming hole" (the blue patch) against the Southern Ocean.
  "atlantic-southern": [{ name: "North Atlantic", points: lonLatBox(-50, 45, -15, 62) }, { name: "Southern Ocean", points: lonLatBox(-179.9, -65, 179.9, -50) }],
};
document.querySelectorAll(".explore-try [data-preset]").forEach((button) => {
  button.addEventListener("click", () => {
    const outlines = EXPLORE_PRESETS[button.dataset.preset];
    if (!outlines || !warmingData) return;
    regionState.regions = outlines.map(({ name, points }) => ({ name, points, data: regionData(points) })).filter((r) => r.data);
    resetExploreZoom();
    renderExplore();
  });
});

// Updates the right side, the note and the chart for what is picked now.
function renderExplore() {
  const regions = regionState.regions;

  if (regions.length) {
    setExploreHeading(
      regions.length === 1 ? (regions[0].name || "Traced region")
        : regions.every((r) => r.name) ? `${regions[0].name} vs ${regions[1].name}` : "Region 1 vs 2",
      regions.map((region, i) => `${regionTag(i)} ${region.name || regionName(region.data)} · ${regionArea(region.data.cells)}`).join("<br>")
    );
    renderExploreStats(null, regions);
    // The note follows the newest region's middle.
    const { lat, lon, late } = regions[regions.length - 1].data;
    const country = countryAt ? countryAt(lat, lon) : null;
    const water = country ? null : waterAt(lat, lon);
    setExploreNote(noteFor(null, lat, country, water, late[HIGH] - late[LOW]));
  } else if (explorePlace) {
    const { name, lat, lon } = explorePlace;
    const cell = gridCell(lat, lon);
    if (!cell) return;
    const country = countryAt ? countryAt(lat, lon) : null;
    const water = country ? null : waterAt(lat, lon);
    exploreCell = cell;
    exploreLabel = name || country || water || "Open ocean";
    setExploreHeading(
      exploreLabel,
      coords(lat, lon) + (name && country && name !== country ? ` · ${country}` : "")
    );
    renderExploreStats(cell, []);
    setExploreNote(noteFor(name, lat, country, water, lateNumbers(cell).gap));
  }

  regionTools.hidden = !regions.length;
  if (chartViewPicker) chartViewPicker.hidden = !regions.length;
  regionBadge.textContent = regions.length === 1 ? "1 region" : `${regions.length} regions`;

  // A newly picked place: the chart's lines glide over from the last place shown.
  const spec = charts.find((c) => c.kind === "explore");
  if (spec && !regions.length && spec.drawnCell && spec.drawnCell !== exploreCell) {
    morphChart(spec, spec.drawnCell, exploreCell);
  } else if (spec) {
    drawChart(spec);
  }
  drawExplore();
  drawExploreLegend(); // moves the selected place's mark on the legend
}

// Picks a place by click or "Jump to". The traced regions are cleared, so the
// chart and numbers show the place.
function selectExplorePlace(place) {
  explorePlace = place;
  regionState.regions = [];
  renderExplore();
}

/* ----- Region chart: each traced region over time -----
   Two views, switched by the buttons above the chart:
   "gap"   (default): one line per region for its gap (fossil-fueled minus
           green), plus the world's gap dashed in grey. Simple to compare.
   "roads": each region's two futures, solid fossil-fueled and dashed green.
   Color tells the regions apart (1 violet, 2 amber). */
let regionChartView = "gap";

const chartViewPicker = (() => {
  const box = document.querySelector(".chart-box[data-chart='explore']");
  if (!box) return null;
  const picker = document.createElement("div");
  picker.className = "chart-view-picker";
  picker.setAttribute("role", "group");
  picker.setAttribute("aria-label", "What the chart shows for the regions");
  picker.hidden = true;
  picker.innerHTML =
    `<button type="button" data-view="gap" aria-pressed="true">Gap</button>` +
    `<button type="button" data-view="roads" aria-pressed="false">Both roads</button>`;
  box.before(picker);
  picker.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (!button) return;
    regionChartView = button.dataset.view;
    picker.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
    const spec = charts.find((c) => c.kind === "explore");
    if (spec) drawChart(spec);
  });
  return picker;
})();

function drawRegionChart(spec) {
  const chartBox = spec.box;
  const w = chartBox.clientWidth;
  const h = chartBox.clientHeight;
  if (!w || !h) return;

  // No place's lines are shown now: stop any glide between places, and start
  // the next picked place fresh rather than gliding from an old one.
  spec.morphTimer?.stop();
  spec.morphTimer = null;
  spec.morph = null;
  spec.drawnCell = null;

  const { years, global } = warmingData;
  const areas = regionState.regions.map((region) => region.data);
  const gapOf = (d) => d.ssp585.map((v, k) => v - d.ssp126[k]);
  const showGap = regionChartView === "gap";
  const M = { top: 22, right: 44, bottom: 26, left: 40 };

  chartBox.querySelector("svg")?.remove();
  const svg = d3.select(chartBox).append("svg").attr("width", w).attr("height", h).attr("aria-hidden", "true");

  // What gets drawn: in the gap view, each region's gap and the world's;
  // in the roads view, each region's fossil-fueled and green lines.
  const worldGap = gapOf(global);
  const lines = showGap
    ? areas.map((d, i) => ({ i, values: gapOf(d), dashed: false }))
    : areas.flatMap((d, i) => [
        { i, values: d.ssp585, dashed: false },
        { i, values: d.ssp126, dashed: true },
      ]);

  const domain = spec.zoom || fullYears();
  const [i0, i1] = shownIndices(domain);
  const shown = (list) => list.slice(i0, i1 + 1);
  const x = d3.scaleLinear(domain, [M.left, w - M.right]);
  // The y-axis fits the lines over the years shown.
  const all = lines.flatMap((l) => shown(l.values)).concat(showGap ? shown(worldGap) : [], [0]);
  const yAxis = d3.scaleLinear().domain(d3.extent(all, toUnit)).range([h - M.bottom, M.top]).nice();
  const y = (v) => yAxis(toUnit(v));
  const line = d3.line().x((_, k) => x(years[k])).y((v) => y(v));
  const xTicks = Math.max(3, Math.min(9, Math.floor((w - M.left - M.right) / 70)));
  const yTicks = Math.max(3, Math.min(7, Math.floor((h - M.top - M.bottom) / 45)));

  svg.append("g").attr("class", "grid").attr("transform", `translate(${M.left}, 0)`)
    .call(d3.axisLeft(yAxis).ticks(yTicks).tickSize(-(w - M.left - M.right)).tickFormat(""))
    .call((g) => g.select(".domain").remove());
  svg.append("g").attr("class", "axis").attr("transform", `translate(0, ${h - M.bottom})`)
    .call(d3.axisBottom(x).ticks(xTicks).tickFormat(d3.format("d")).tickSizeOuter(0));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${M.left}, 0)`)
    .call(d3.axisLeft(yAxis).ticks(yTicks).tickFormat((v) => `${v}°`))
    .call((g) => g.select(".domain").remove());
  svg.append("text").attr("class", "chart-title")
    .attr("data-short", showGap ? `Gap: fossil-fueled minus green (${unitSym()})` : `Warming since 2015–2024 (${unitSym()})`)
    .attr("x", M.left).attr("y", M.top - 9).attr("fill", "currentColor").attr("font-size", 11)
    .text(showGap
      ? `Gap: fossil-fueled minus green (${unitSym()}), 10-year average over each region`
      : `Warming since 2015–2024 (${unitSym()}), 10-year average over each region`);
  svg.append("line").attr("x1", M.left).attr("x2", w - M.right).attr("y1", y(0)).attr("y2", y(0))
    .attr("stroke", "rgba(255, 255, 255, 0.35)");

  const fades = [];
  const series = [];
  const plot = svg.append("g").attr("clip-path", addChartClip(spec, svg, M, w, h)); // lines stay inside when zoomed
  if (showGap) {
    fades.push(plot.append("path").attr("d", line(worldGap)).attr("fill", "none")
      .attr("stroke", "rgba(200, 210, 225, 0.6)").attr("stroke-width", 1.5).attr("stroke-dasharray", "5 4").node());
  }
  for (const l of lines) {
    const path = plot.append("path").attr("d", line(l.values)).attr("fill", "none")
      .attr("stroke", REGION_COLORS[l.i])
      .attr("stroke-width", l.dashed ? 2 : 2.5)
      .attr("stroke-dasharray", l.dashed ? "6 4" : null)
      .attr("stroke-linejoin", "round").attr("stroke-linecap", "round").node();
    (l.dashed ? fades : series).push(path); // dashed lines fade in; solid ones draw in
  }

  // Number tags at the end of each region's main line (the last year shown), pushed apart if they meet
  const endYear = Math.min(years.length - 1, Math.round(domain[1]) - years[0]);
  const ends = lines.filter((l) => !l.dashed)
    .map((l) => ({ i: l.i, y: y(l.values[endYear]) }))
    .sort((p, q) => p.y - q.y);
  for (let k = 1; k < ends.length; k++) ends[k].y = Math.max(ends[k].y, ends[k - 1].y + 18);
  ends.forEach(({ i, y: ey }) => {
    const tag = svg.append("g").attr("transform", `translate(${w - M.right + 14}, ${ey})`);
    tag.append("circle").attr("r", 8).attr("fill", REGION_COLORS[i]);
    tag.append("text").attr("text-anchor", "middle").attr("dy", "0.35em")
      .attr("font-size", 10).attr("font-weight", 800).attr("fill", "#0a0f1c").text(String(i + 1));
    fades.push(tag.node());
  });

  // Hover: the numbers for the year under the pointer
  const rule = svg.append("line").attr("y1", M.top).attr("y2", h - M.bottom)
    .attr("stroke", "rgba(255, 255, 255, 0.5)").style("display", "none");
  const dots = svg.append("g").selectAll("circle").data(lines).join("circle")
    .attr("r", 4).attr("fill", (l) => REGION_COLORS[l.i])
    .attr("stroke", "#0a0f1c").attr("stroke-width", 1.5).style("display", "none");

  const hideHover = () => {
    rule.style("display", "none");
    dots.style("display", "none");
    hideMapTooltip();
  };
  const hitArea = svg.append("rect")
    .attr("x", M.left).attr("y", M.top)
    .attr("width", Math.max(0, w - M.left - M.right)).attr("height", Math.max(0, h - M.top - M.bottom))
    .attr("fill", "transparent").style("cursor", "crosshair")
    .on("pointermove pointerdown", (event) => {
      if (spec.brushing) return;
      const [px] = d3.pointer(event);
      const year = yearAt(x, px);
      const k = year - years[0];
      rule.attr("x1", x(year)).attr("x2", x(year)).style("display", null);
      dots.attr("cx", x(year)).attr("cy", (l) => y(l.values[k])).style("display", null);
      const swatch = (i) => `<i class="tt-swatch" style="background:${REGION_COLORS[i]}"></i>`;
      const rows = showGap
        ? areas.map((d, i) =>
            `<div class="tt-row"><span>${swatch(i)}${regionLabel(i)} gap</span><strong>${signed(d.ssp585[k] - d.ssp126[k])}</strong></div>`
          ).join("") +
          `<div class="tt-row"><span style="color:var(--on-dark-muted)">World gap</span><span>${signed(worldGap[k])}</span></div>`
        : areas.map((d, i) => `
            <div class="tt-row tt-gap"><span>${swatch(i)}${regionLabel(i)}</span><span></span></div>
            <div class="tt-row"><span class="fossil">Fossil-fueled</span><strong>${signed(d.ssp585[k])}</strong></div>
            <div class="tt-row"><span class="green">Green</span><strong>${signed(d.ssp126[k])}</strong></div>`
          ).join("");
      mapTooltip.innerHTML = `<div class="tt-place"><strong>${year}</strong> <span>10-year average</span></div>${rows}`;
      placeTooltip(event);
    })
    .on("pointerleave", hideHover);
  addYearBrush(spec, svg, x, M, w, h, hitArea, hideHover);

  const regionKeys = areas.map((_, i) =>
    `<span><i class="swatch" style="color:${REGION_COLORS[i]}"></i>${regionLabel(i)}</span>`).join("");
  spec.legend.innerHTML = showGap
    ? regionKeys + `<span><i class="swatch dashed" style="color:rgba(200, 210, 225, 0.8)"></i>World</span>`
    : regionKeys + `<span><i class="swatch"></i>Fossil-fueled</span><span><i class="swatch dashed"></i>Green</span>`;

  spec.parts = { series: series.map((node) => ({ node })), fades }; // measured only when needed (updateChartReveal)
  updateChartReveal();
}

/* ----- Zooming ----- */

// Zooms in on a place, with a short animation. If the map is already zoomed
// in, it first zooms out to the whole world, then in on the new place, so you
// see where the new place is relative to the last one.
function zoomExploreTo(lat, lon, k = JUMP_ZOOM) {
  const { w, h, s0 } = explore;
  const px = w / 2 + (lon * Math.PI / 180) * s0;
  const py = h / 2 - (lat * Math.PI / 180) * s0;
  const centered = d3.zoomIdentity.translate(w / 2, h / 2).scale(k).translate(-px, -py);
  // Keep the map's edges in view (e.g. near the poles), as dragging does.
  const target = exploreZoom.constrain()(centered, [[0, 0], [w, h]], exploreZoom.translateExtent());
  const map = d3.select(exploreCanvas);
  if (reduceMotion) {
    map.interrupt().call(exploreZoom.transform, target);
    return;
  }
  // A new transition replaces any zoom still running (e.g. a quick second pick).
  let zoom = map.transition();
  if (explore.t.k > 1.01) {
    const OUT_MS = 600;
    const PAUSE_MS = 120; // a brief pause on the whole world
    // A chained transition starts when the one before it ends; its delay adds the pause.
    zoom = zoom.duration(OUT_MS).call(exploreZoom.transform, d3.zoomIdentity)
      .transition().delay(PAUSE_MS);
  }
  zoom.duration(750).call(exploreZoom.transform, target);
}

function resetExploreZoom() {
  d3.select(exploreCanvas).transition().duration(reduceMotion ? 0 : 600).call(exploreZoom.transform, d3.zoomIdentity);
}

/* ----- Tracing a region ----- */

function startTrace(event) {
  regionState.pointers.add(event.pointerId);
  // A second finger means pinch/pan, not tracing.
  if (regionState.pointers.size > 1) {
    regionState.trace = null;
    return drawExplore();
  }
  if (event.button !== 0 || event.shiftKey) return; // Shift+drag moves the map
  const start = d3.pointer(event, exploreCanvas);
  if (!exploreLonLat(start)) return;
  event.preventDefault();
  exploreCanvas.setPointerCapture(event.pointerId);
  regionState.trace = { points: [start], moved: 0 };
  hideMapTooltip();
}

function extendTrace(event) {
  const trace = regionState.trace;
  const p = d3.pointer(event, exploreCanvas);
  const last = trace.points[trace.points.length - 1];
  const step = Math.hypot(p[0] - last[0], p[1] - last[1]);
  if (step < TRACE_STEP) return;
  trace.points.push(p);
  trace.moved = Math.max(trace.moved, Math.hypot(p[0] - trace.points[0][0], p[1] - trace.points[0][1]));
  drawExplore();
}

// Where segments a→b and c→d cross, or null.
function segmentCrossing(a, b, c, d) {
  const rx = b[0] - a[0], ry = b[1] - a[1];
  const sx = d[0] - c[0], sy = d[1] - c[1];
  const denom = rx * sy - ry * sx;
  if (denom === 0) return null; // parallel
  const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / denom;
  const u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [a[0] + t * rx, a[1] + t * ry];
}

// The first closed loop along a traced line: walking the line from its start,
// the first place it crosses an earlier part of itself. The loop runs from that
// crossing, along the line, back to the crossing; the tail before it and
// anything drawn after it are dropped. Loops too small to be a region (a
// wobble of the hand) are skipped. Returns null if the line never closes.
function firstLoop(pts) {
  for (let j = 2; j < pts.length - 1; j++) {
    for (let i = 0; i < j - 1; i++) {
      const cross = segmentCrossing(pts[i], pts[i + 1], pts[j], pts[j + 1]);
      if (!cross) continue;
      const loop = [cross, ...pts.slice(i + 1, j + 1)];
      if (loop.length >= 3 && Math.abs(d3.polygonArea(loop)) >= MIN_LOOP_AREA) return loop;
    }
  }
  return null;
}

function finishTrace(event) {
  regionState.pointers.delete(event.pointerId);
  const trace = regionState.trace;
  regionState.trace = null;
  if (!trace) return;

  // Barely moved: it was a click, so pick that spot.
  if (trace.moved < CLICK_MOVE) {
    const point = exploreLonLat(trace.points[0]);
    if (point) {
      exploreSelect.value = "";
      selectExplorePlace(point);
    }
    return;
  }

  // If the line crossed itself, the region is the loop it closed; the rest is
  // dropped. Otherwise a straight line from the end back to the start closes it.
  const outline = firstLoop(trace.points) || trace.points;

  // Too small to be a region: ignore it.
  if (outline.length < 3 || Math.abs(d3.polygonArea(outline)) < MIN_REGION_AREA) return drawExplore();

  // Keep the outline as longitude/latitude, so it stays put when the map zooms.
  const points = outline.map(exploreLonLat).filter(Boolean).map((p) => [p.lon, p.lat]);
  if (points.length < 3) return drawExplore();
  const data = regionData(points);
  if (!data) return drawExplore();

  regionState.regions = [...regionState.regions, { points, data }].slice(-MAX_REGIONS);
  renderExplore();
}

/* ----- Setup ----- */

// Runs once both data files are in (from prepareAlerts).
function initExplore() {
  if (!xctx || exploreSelect.options.length) return;

  const places = [EXPLORE_START, ...alerts.map((a) => ({ name: a.label, lat: a.cell.lat, lon: a.cell.lon }))];
  exploreSelect.innerHTML =
    `<option value="" hidden>Pick a place…</option>` +
    places.map((p, i) => `<option value="${i}">${p.name}</option>`).join("");
  exploreSelect.value = "0";
  exploreSelect.addEventListener("change", () => {
    const place = places[Number(exploreSelect.value)];
    if (!place) return;
    selectExplorePlace(place);
    zoomExploreTo(place.lat, place.lon);
  });

  d3.select(exploreCanvas)
    .call(exploreZoom)
    .on("dblclick.zoom", null) // a double-click is two clicks here, not a zoom
    .on("pointerdown", startTrace)
    .on("pointermove", (event) => {
      if (regionState.trace) return extendTrace(event);
      if (event.buttons) return; // moving the map
      const point = explorePointer(event);
      const cell = point && gridCell(point.lat, point.lon);
      // An alert marker under the pointer turns see-through, to show the map below it.
      const [px, py] = d3.pointer(event, exploreCanvas);
      const over = explore.markerBoxes.find((b) => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1);
      const marker = over ? over.i : -1;
      if (cell !== explore.hover || marker !== explore.hoverMarker) {
        explore.hover = cell;
        explore.hoverMarker = marker;
        drawExplore();
      }
      if (!cell) return hideMapTooltip();
      mapTooltip.innerHTML = cellTooltipHTML(cell, point.lat, point.lon);
      placeTooltip(event);
    })
    .on("pointerup pointercancel", finishTrace)
    .on("pointerleave", () => {
      explore.hover = null;
      explore.hoverMarker = -1;
      hideMapTooltip();
      drawExplore();
    });

  exploreReset.addEventListener("click", resetExploreZoom);
  exploreAlertsToggle.addEventListener("change", () => {
    explore.showAlerts = exploreAlertsToggle.checked;
    drawExplore();
  });
  clearButton.addEventListener("click", () => {
    regionState.regions = [];
    renderExplore();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && Math.round(progress) === EXPLORE) resetExploreZoom();
  });

  new ResizeObserver(sizeExplore).observe(exploreMapBox);
  sizeExplore();
  selectExplorePlace(EXPLORE_START);
}

/* =========================================================
   Animation loop
   ========================================================= */

let lastTime = performance.now();

function frame(time) {
  const dt = Math.min(64, time - lastTime);
  lastTime = time;

  // The globe spins on every slide up to "Circa 2090". Moving into
  // "Circa 2090" speeds it up, like time racing forward.
  if (progress <= CIRCA) {
    const toCirca = clamp01(progress - (CIRCA - 1));
    const warp = reduceMotion ? 1 : 1 + 50 * Math.sin(Math.PI * toCirca) ** 2;
    spin += (dt / 1000) * degreesPerSecond * warp;
    earthDirty = true;
  }

  advanceSequence(dt / 1000);
  advanceZoom(dt / 1000);
  advanceDry(dt / 1000);
  factTick(time);

  if (earthDirty && layout) {
    earthDirty = false;
    drawEarth();
  }

  drawStars(time);
  requestAnimationFrame(frame);
}

function resize() {
  resizeSpace();
  drawCharts(); // before measure(): the charts are part of their slides' layout
  drawTakeaway();
  measure();
  update();
}

/* =========================================================
   Takeaway slide: the gap by 2091–2100 for the world and the story's
   places. Bars: the average over each whole area. Dots: its hottest square.
   A dashed line marks the world's gap, so each bar reads as a multiple of it.
   ========================================================= */

const takeawayBox = document.querySelector(".takeaway-chart");
const TAKEAWAY_ROWS = ["NW Africa", "Saudi Arabia", "South Africa", "Antarctica"];

function drawTakeaway() {
  if (!takeawayBox || !alerts || !heat) return;
  const W = takeawayBox.clientWidth;
  if (!W) return;
  const gapOf = (late) => late[HIGH] - late[LOW];
  const world = worldGap();
  const rows = [
    { label: "World", avg: world, hot: null, world: true },
    ...TAKEAWAY_ROWS.map((label) => {
      const a = alerts.find((d) => d.label === label);
      return { label, avg: gapOf(a.area.late), hot: a.gap, group: label === "Antarctica" ? "Pole" : "Dry land" };
    }),
  ];
  const M = { top: 26, right: 90, bottom: 30, left: 104 };
  const rowH = 40;
  const H = M.top + rows.length * rowH + M.bottom;
  const x = d3.scaleLinear([0, toUnit(8)], [M.left, W - M.right]).nice();
  const X = (v) => x(toUnit(v));
  const yOf = (i) => M.top + i * rowH + rowH / 2;

  takeawayBox.replaceChildren();
  const svg = d3.select(takeawayBox).append("svg").attr("width", W).attr("height", H).attr("aria-hidden", "true");
  svg.append("g").attr("class", "axis").attr("transform", `translate(0, ${H - M.bottom})`)
    .call(d3.axisBottom(x).ticks(Math.max(3, Math.floor((W - M.left - M.right) / 60))).tickFormat((v) => `${v}°`).tickSizeOuter(0));
  svg.append("text").attr("x", M.left).attr("y", 12).attr("fill", "currentColor").attr("font-size", 11)
    .text(`Gap between the roads by 2091–2100 (${unitSym()})`);

  rows.forEach((r, i) => {
    const y = yOf(i);
    const g = svg.append("g");
    g.append("text").attr("x", M.left - 10).attr("y", y).attr("dy", "0.35em").attr("text-anchor", "end")
      .attr("fill", r.world ? "var(--on-dark)" : "currentColor").attr("font-size", 12.5).attr("font-weight", r.world ? 700 : 600)
      .text(r.label);
    g.append("rect").attr("x", X(0)).attr("y", y - 9).attr("height", 18).attr("rx", 3)
      .attr("width", Math.max(0, X(r.avg) - X(0)))
      .attr("fill", r.world ? "rgba(200, 210, 225, 0.45)" : heat.color(r.avg));
    if (r.hot != null) {
      g.append("line").attr("x1", X(r.avg)).attr("x2", X(r.hot)).attr("y1", y).attr("y2", y)
        .attr("stroke", "rgba(255, 255, 255, 0.5)").attr("stroke-dasharray", "2 2");
      g.append("circle").attr("cx", X(r.hot)).attr("cy", y).attr("r", 5.5)
        .attr("fill", heat.color(r.hot)).attr("stroke", "#fff").attr("stroke-width", 1.5);
    }
    const right = r.hot != null ? X(r.hot) + 10 : X(r.avg) + 8;
    g.append("text").attr("x", right).attr("y", y).attr("dy", "0.35em").attr("fill", "var(--on-dark)")
      .attr("font-size", 11.5).attr("font-weight", 700)
      .text(r.world ? signed(r.avg) : `${(r.avg / world).toFixed(1)}×${r.hot != null ? ` · up to ${(r.hot / world).toFixed(1)}×` : ""}`);
  });

  // The world's gap, carried down as a dashed line to read each bar against.
  svg.append("line").attr("x1", X(world)).attr("x2", X(world)).attr("y1", M.top + 4).attr("y2", H - M.bottom)
    .attr("stroke", "rgba(200, 210, 225, 0.7)").attr("stroke-dasharray", "4 4");
}

/* =========================================================
   °C / °F switch (top right)

   Shown only on slides marked data-temps. Flipping it rewrites the
   temperatures in the slide text and redraws everything that prints one:
   legends, charts, markers, the dry-lands buttons and the explore card.
   ========================================================= */

const unitToggle = document.querySelector(".unit-toggle");

// One temperature in the slide text. data-c is the °C value; data-sign adds
// "+", data-digits sets the decimals (default 1), data-nounit leaves off
// the unit (for the first number of a range), data-space puts a space before it.
function renderStaticTemp(span) {
  const c = Number(span.dataset.c);
  const digits = span.dataset.digits === undefined ? 1 : Number(span.dataset.digits);
  const v = toUnit(c);
  const sign = span.hasAttribute("data-sign") ? (v >= 0 ? "+" : "−") : v < 0 ? "−" : "";
  const unit = span.hasAttribute("data-nounit") ? "" : (span.hasAttribute("data-space") ? " " : "") + unitSym();
  span.textContent = `${sign}${Math.abs(v).toFixed(digits)}${unit}`;
}

function applyUnit() {
  unitToggle?.setAttribute("aria-checked", String(useF));
  unitToggle?.setAttribute("aria-label", useF ? "Show temperatures in Celsius" : "Show temperatures in Fahrenheit");
  document.querySelectorAll(".temp[data-c]").forEach(renderStaticTemp);
}

function setUnit(fahrenheit) {
  useF = fahrenheit;
  localStorage.setItem("tempUnit", useF ? "F" : "C");
  applyUnit();
  hideMapTooltip();
  if (heat) drawLegend(heat);
  if (dryLabel) setDryRegion(dryLabel); // the gaps on its buttons
  if (explorePlace || regionState.regions.length) renderExplore(); // also redraws its chart
  drawCharts();
  drawTakeaway();
  earthDirty = true; // marker labels
}

unitToggle?.addEventListener("click", () => setUnit(!useF));
applyUnit();

// Only on the slides that show temperatures.
function updateUnitToggle() {
  if (!unitToggle) return;
  unitToggle.classList.toggle("is-shown", slides[active]?.hasAttribute("data-temps") ?? false);
}
window.addEventListener("scroll", () => requestAnimationFrame(updateUnitToggle), { passive: true });

window.addEventListener("resize", resize);
resize();
updateUnitToggle();
requestAnimationFrame(frame);
