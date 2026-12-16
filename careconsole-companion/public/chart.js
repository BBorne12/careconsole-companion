// Trend chart for one vital on the readings screen. Plain SVG, no library.
//
// Form: a line over the chosen 7/14/28-day window, one unit per chart (never two y-axes).
// Marks: 2px lines, 8px markers with a 2px surface ring, hairline gridlines, latest value labeled at
// the line's end (skipped when two end labels would collide). Hover/touch shows a crosshair that snaps
// to the nearest reading; the chart is focusable and arrow keys step through readings. The readings
// table under the chart is the table view, so nothing is only reachable by hovering.

const NS = 'http://www.w3.org/2000/svg';
const SERIES = ['s1', 's2']; // classes for the validated pair (blue, orange); CSP forbids inline style attributes
const HEIGHT = 176;
const DAY_MS = 86400000;

function el(tag, attrs = {}, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

/** CareConsole times are wall-clock ("2026-12-16T14:35"); build them as local time so nothing shifts. */
export function wallTime(when) {
  const [d, t] = when.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, m - 1, day, hh, mm).getTime();
}

const fmt = (n) =>
  Math.abs(n) >= 10000
    ? `${(n / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}K`
    : n.toLocaleString('en-US', { maximumFractionDigits: 2 });

function niceStep(span, target = 4) {
  const raw = span / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

function yDomain(values, fixedMin, fixedMax) {
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (lo === hi) {
    const pad = Math.abs(lo) * 0.05 || 1;
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.15;
    lo -= pad;
    hi += pad;
  }
  if (fixedMin !== null) lo = fixedMin;
  if (fixedMax !== null) hi = Math.max(fixedMax, ...values);
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  if (fixedMin !== null) lo = Math.max(lo, fixedMin);
  if (fixedMax !== null && Math.max(...values) <= fixedMax) hi = Math.min(hi, fixedMax);
  const ticks = [];
  for (let v = lo; v <= hi + step / 1e6; v += step) ticks.push(Number(v.toFixed(6)));
  return { lo, hi, ticks };
}

/** True when the chart has something to show (a line needs two points). */
export function hasTrend(chart) {
  return !!chart && chart.lines.some((l) => l.points.length >= 2);
}

/**
 * Draw `chart` ({ unit, min, max, lines: [{ name, points: [{ when, value }] }] }) into `host`
 * for a window of `days` ending now. Redraws itself when the host's width changes.
 */
export function mountChart(host, chart, days, { title }) {
  // Colour follows the series, not its position among the lines that have data this window.
  const lines = chart.lines.map((l, i) => ({ ...l, cls: SERIES[i] })).filter((l) => l.points.length);
  const wrap = document.createElement('div');
  wrap.className = 'chart';
  const head = document.createElement('div');
  head.className = 'chart-head';
  const unit = document.createElement('span');
  unit.className = 'chart-unit';
  unit.textContent = chart.unit;
  head.append(unit);
  if (chart.lines.length > 1) {
    // Two lines: a legend is the identity channel; colour is never the only cue.
    const legend = document.createElement('span');
    legend.className = 'legend';
    lines.forEach((l, i) => {
      const item = document.createElement('span');
      const key = document.createElement('span');
      key.className = `key ${l.cls}`;
      item.append(key, document.createTextNode(l.name));
      legend.append(item);
    });
    head.append(legend);
  }
  wrap.append(head);
  const plot = document.createElement('div');
  plot.className = 'plot';
  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.hidden = true;
  plot.append(tip);
  wrap.append(plot);
  host.append(wrap);

  let lastWidth = 0;
  const ro = new ResizeObserver(() => {
    const w = Math.round(plot.clientWidth);
    if (w && w !== lastWidth) {
      lastWidth = w;
      draw(w);
    }
  });
  ro.observe(plot);

  function draw(W) {
    plot.querySelector('svg')?.remove();
    tip.hidden = true;

    // ---- scales
    const all = lines.flatMap((l) => l.points);
    const yd = yDomain(all.map((p) => p.value), chart.min, chart.max);
    const lastT = Math.max(...all.map((p) => wallTime(p.when)));
    const end = Math.max(Date.now(), lastT);
    const start = end - days * DAY_MS;

    const tickLabels = yd.ticks.map(fmt);
    const left = Math.max(...tickLabels.map((s) => s.length)) * 7 + 12;
    const endLabels = lines.map((l) => fmt(l.points.at(-1).value));
    const right = Math.max(...endLabels.map((s) => s.length)) * 7.5 + 16;
    const top = 10;
    const bottom = 24;
    const pw = Math.max(40, W - left - right);
    const ph = HEIGHT - top - bottom;
    const x = (t) => left + ((Math.min(Math.max(t, start), end) - start) / (end - start)) * pw;
    const y = (v) => top + ph - ((v - yd.lo) / (yd.hi - yd.lo)) * ph;

    const svg = el('svg', {
      viewBox: `0 0 ${W} ${HEIGHT}`,
      width: W,
      height: HEIGHT,
      tabindex: '0',
      role: 'img',
      class: 'trend',
    });
    const latest = lines.map((l) => `${l.name} ${fmt(l.points.at(-1).value)} ${chart.unit}`).join(', ');
    const count = Math.max(...lines.map((l) => l.points.length));
    svg.setAttribute(
      'aria-label',
      `${title} trend over the last ${days} days, ${count} readings, latest ${latest}. Use the left and right arrow keys to read each one.`,
    );

    // ---- grid + y ticks
    const grid = el('g', { class: 'grid' });
    yd.ticks.forEach((v, i) => {
      const yy = Math.round(y(v)) + 0.5;
      grid.append(el('line', { x1: left, x2: left + pw, y1: yy, y2: yy, class: i === 0 ? 'baseline' : 'gridline' }));
      grid.append(el('text', { x: left - 8, y: yy + 4, 'text-anchor': 'end', class: 'tick' }, tickLabels[i]));
    });
    svg.append(grid);

    // ---- x ticks: day boundaries, thinned to fit
    let every = days <= 7 ? 1 : days <= 14 ? 2 : 7;
    while ((pw / days) * every < 46) every *= 2;
    const first = new Date(start);
    first.setHours(0, 0, 0, 0);
    if (first.getTime() < start) first.setDate(first.getDate() + 1);
    const xt = el('g', { class: 'xticks' });
    for (let d = new Date(first), n = 0; d.getTime() <= end; d.setDate(d.getDate() + 1), n++) {
      if (n % every) continue;
      const xx = Math.round(x(d.getTime())) + 0.5;
      xt.append(el('line', { x1: xx, x2: xx, y1: top + ph, y2: top + ph + 4, class: 'baseline' }));
      xt.append(el('text', { x: xx, y: top + ph + 17, 'text-anchor': 'middle', class: 'tick' },
        d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })));
    }
    svg.append(xt);

    // ---- lines + markers. When readings sit closer than ~16px, markers become noise: draw the line
    // and only the latest point's marker; the hovered reading still gets one.
    const dense = lines.some((l) => l.points.length > 1 && pw / (l.points.length - 1) < 16);
    const restR = (li, j) => (!dense || j === lines[li].points.length - 1 ? 4 : 0);
    const marks = lines.map((l, i) => {
      const pts = l.points.map((p) => [x(wallTime(p.when)), y(p.value)]);
      if (pts.length > 1) {
        svg.append(el('path', {
          d: pts.map(([px, py], j) => `${j ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join(''),
          class: `line ${l.cls}`,
        }));
      }
      return pts.map(([px, py], j) => {
        const c = el('circle', { cx: px, cy: py, r: restR(i, j), class: `dot ${l.cls}` });
        svg.append(c);
        return c;
      });
    });

    // ---- end labels (latest value), skipped if two would collide
    const ends = lines.map((l) => {
      const p = l.points.at(-1);
      return [x(wallTime(p.when)), y(p.value)];
    });
    const collide = ends.length > 1 && Math.abs(ends[0][1] - ends[1][1]) < 14;
    if (!collide) {
      ends.forEach(([ex, ey], i) => svg.append(el('text', { x: ex + 9, y: ey + 4, class: 'endlabel' }, endLabels[i])));
    }

    // ---- crosshair + tooltip
    const stops = [...new Set(lines.flatMap((l) => l.points.map((p) => p.when)))]
      .sort()
      .map((when) => ({ when, t: wallTime(when), values: lines.map((l) => l.points.find((p) => p.when === when)?.value ?? null) }));
    const cross = el('line', { y1: top, y2: top + ph, class: 'crosshair', visibility: 'hidden' });
    svg.append(cross);
    const hit = el('rect', { x: left, y: top, width: pw, height: ph, fill: 'transparent' });
    svg.append(hit);
    let active = -1;

    function show(i) {
      active = i;
      const s = stops[i];
      const sx = x(s.t);
      cross.setAttribute('x1', sx);
      cross.setAttribute('x2', sx);
      cross.setAttribute('visibility', 'visible');
      marks.forEach((ms, li) => ms.forEach((c, j) => c.setAttribute('r', lines[li].points[j].when === s.when ? 6 : restR(li, j))));

      tip.replaceChildren();
      const when = document.createElement('div');
      when.className = 'tip-when';
      const d = new Date(s.t);
      when.textContent = `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
      tip.append(when);
      s.values.forEach((v, li) => {
        if (v === null) return;
        const row = document.createElement('div');
        row.className = 'tip-row';
        const key = document.createElement('span');
        key.className = `key ${lines[li].cls}`;
        const val = document.createElement('strong');
        val.textContent = fmt(v);
        row.append(key, val, document.createTextNode(` ${chart.unit}`));
        if (chart.lines.length > 1) {
          const name = document.createElement('span');
          name.className = 'tip-name';
          name.textContent = lines[li].name;
          row.append(name);
        }
        tip.append(row);
      });
      tip.hidden = false;
      const tw = tip.offsetWidth;
      // Beside the crosshair (right of it, or left near the right edge), inside the plot.
      tip.style.left = `${sx + 12 + tw <= W ? sx + 12 : Math.max(sx - 12 - tw, 0)}px`;
    }
    function hide() {
      active = -1;
      cross.setAttribute('visibility', 'hidden');
      marks.forEach((ms, li) => ms.forEach((c, j) => c.setAttribute('r', restR(li, j))));
      tip.hidden = true;
    }
    function nearest(clientX) {
      const r = svg.getBoundingClientRect();
      const px = ((clientX - r.left) / r.width) * W;
      let best = 0;
      stops.forEach((s, i) => {
        if (Math.abs(x(s.t) - px) < Math.abs(x(stops[best].t) - px)) best = i;
      });
      return best;
    }
    hit.addEventListener('pointermove', (e) => show(nearest(e.clientX)));
    hit.addEventListener('pointerdown', (e) => show(nearest(e.clientX)));
    hit.addEventListener('pointerleave', () => document.activeElement !== svg && hide());
    svg.addEventListener('focus', () => show(stops.length - 1));
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', (e) => {
      const moves = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
      if (e.key === 'Escape') return hide();
      if (!(e.key in moves)) return;
      e.preventDefault();
      show(Math.min(Math.max((active < 0 ? stops.length - 1 : active) + moves[e.key], 0), stops.length - 1));
    });

    plot.prepend(svg);
  }

  return () => ro.disconnect();
}
