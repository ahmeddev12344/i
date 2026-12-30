(()=>{
'use strict';
const {
  icon,
  cv,
  cropper,
  layout,
  storage,
  demo,
  printCheck,
  smartAssistant,
  aiCardDetector,
  libs
} = window.Sahl;

const $ = id => document.getElementById(id);

const DOC_TYPES = [
  'بطاقة وطنية',
  'بطاقة سكن',
  'إجازة سوق',
  'بطاقة ناخب',
  'جواز سفر',
  'بطاقة تموينية',
  'مستند آخر'
];

const DEFAULT_ADJUST = { mode: 'none', brightness: 0, contrast: 0, sharpness: 0 };
const DEFAULT_WATERMARK = { enabled: false, text: 'نسخة للمراجعة فقط', opacity: 0.18 };

const state = {
  projectName: '',
  rows: [],
  mode: 'duplex1', // 'single' | 'pack' | 'duplex1' | 'duplex2'
  duplexFlip: 'long', // 'long' | 'short'
  adjust: { ...DEFAULT_ADJUST },
  cutMarks: false,
  cardBorder: false,
  showLabels: false,
  cardFit: 'contain', // 'contain' | 'cover'
  roundedCorners: false,
  watermark: { ...DEFAULT_WATERMARK },
  offsetX: 0,
  offsetY: 0,
  dpi: 200
};

let busyQueue = Promise.resolve();
const undoStack = [];
const redoStack = [];
const MAX_HISTORY = 25;
let renderSeq = 0;
let zoomPageIdx = 0;
let zoomScale = 'fit'; // 'fit' | 1 | 1.45
let zoomShowGrid = false;
let liveAdjustTimer = null;
const imageDimCache = new Map();

/* ===== المظهر النهاري / الليلي ===== */
function applyTheme(theme) {
  const isDark = theme === 'dark';
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  const btn = $('themeBtn');
  if (btn) btn.innerHTML = icon(isDark ? 'sun' : 'moon');
  try { localStorage.setItem('sahl-theme', isDark ? 'dark' : 'light'); } catch (e) {}
}

(() => {
  let savedTheme = 'light';
  try { savedTheme = localStorage.getItem('sahl-theme') || 'light'; } catch (e) {}
  applyTheme(savedTheme);
})();

$('themeBtn').onclick = () => {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'dark' ? 'light' : 'dark');
};

/* ===== التنبيهات وشاشة الانتظار ===== */
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 3400);
}

function setBusy(msg, sub = '') {
  $('busy').classList.toggle('hidden', !msg);
  $('busyText').textContent = msg || '';
  $('busySub').textContent = sub || '';
}

function syncAiDetectionUI(detail = aiCardDetector?.getStatus()) {
  const button = $('aiDetectBtn'), info = $('aiDetectStatus');
  if (!button || !aiCardDetector) return;
  const enabled = aiCardDetector.isEnabled();
  const stage = detail?.stage || 'idle';
  button.setAttribute('aria-pressed', String(enabled));
  button.disabled = ['loading', 'downloading'].includes(stage);
  const label = stage === 'loading' || stage === 'downloading'
    ? 'تحميل نموذج AI…'
    : stage === 'error' && enabled ? 'إعادة محاولة AI'
    : enabled ? 'إيقاف كشف AI' : 'تفعيل كشف AI';
  button.innerHTML = `${icon(enabled ? 'check' : 'sparkles', 15)}${label}`;
  if (info) {
    info.textContent = stage === 'idle' && enabled
      ? 'كشف AI مفعّل؛ سيُجهّز عند أول صورة، وتبقى الصور على هذا الجهاز.'
      : detail?.message || (enabled
        ? 'سيعمل النموذج عند رفع الصورة، وتبقى المعالجة محلية.'
        : 'نموذج مضغوط يقارب 230 MB، يُنزّل عند التفعيل فقط. تبقى الصور على هذا الجهاز.');
    info.classList.toggle('warn', stage === 'error');
  }
}

if (aiCardDetector) {
  window.addEventListener('sahl:ai-status', event => syncAiDetectionUI(event.detail));
  syncAiDetectionUI();
  $('aiDetectBtn').onclick = async () => {
    const retry = aiCardDetector.isEnabled() && aiCardDetector.getStatus().stage === 'error';
    if (retry) {
      try {
        await aiCardDetector.initialize();
        toast('نموذج كشف البطاقات جاهز على هذا الجهاز', 'ok');
      } catch (error) {
        console.error(error);
        toast('تعذر تهيئة كشف AI. تحقق من الاتصال ثم حاول مجدداً.', 'err');
      } finally {
        syncAiDetectionUI();
      }
      return;
    }
    const enable = !aiCardDetector.isEnabled();
    aiCardDetector.setEnabled(enable);
    if (!enable) {
      toast('تم إيقاف كشف AI؛ يبقى القص المحلي متاحاً');
      return;
    }
    try {
      await aiCardDetector.initialize();
      toast('نموذج كشف البطاقات جاهز على هذا الجهاز', 'ok');
    } catch (error) {
      console.error(error);
      toast('تعذر تهيئة كشف AI. تحقق من الاتصال ثم حاول مجدداً.', 'err');
    } finally {
      syncAiDetectionUI();
    }
  };
}

/* ===== سجل التراجع والإعادة الخفيف (يتشارك مراجع الصور دون نسخ Base64) ===== */
function cloneItemRef(item) {
  if (!item) return null;
  return {
    ...item,
    quad: Array.isArray(item.quad) ? item.quad.map(p => ({ x: p.x, y: p.y })) : undefined,
    adjust: item.adjust ? { ...item.adjust } : undefined
  };
}

function cloneSnapshot() {
  return {
    projectName: state.projectName,
    rows: state.rows.map(r => ({
      ...r,
      front: cloneItemRef(r.front),
      back: cloneItemRef(r.back)
    })),
    mode: state.mode,
    duplexFlip: state.duplexFlip,
    adjust: { ...state.adjust },
    cutMarks: state.cutMarks,
    cardBorder: state.cardBorder,
    showLabels: state.showLabels,
    cardFit: state.cardFit,
    roundedCorners: state.roundedCorners,
    watermark: { ...state.watermark },
    offsetX: state.offsetX,
    offsetY: state.offsetY,
    dpi: state.dpi
  };
}

function itemsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.src !== b.src || a.orig !== b.orig || !!a.review !== !!b.review || !!a.fullFrame !== !!b.fullFrame ||
      a.side !== b.side || a.sideConfidence !== b.sideConfidence ||
      !!a.aiDetected !== !!b.aiDetected ||
      a.sourceWidth !== b.sourceWidth || a.sourceHeight !== b.sourceHeight) return false;
  if (JSON.stringify(a.adjust || null) !== JSON.stringify(b.adjust || null)) return false;
  return JSON.stringify(a.quad || null) === JSON.stringify(b.quad || null);
}

function snapshotsEqual(a, b) {
  if (!a || !b) return false;
  if (a.projectName !== b.projectName || a.mode !== b.mode || a.duplexFlip !== b.duplexFlip ||
      a.cutMarks !== b.cutMarks || a.cardBorder !== b.cardBorder || a.showLabels !== b.showLabels ||
      a.cardFit !== b.cardFit || a.roundedCorners !== b.roundedCorners ||
      a.offsetX !== b.offsetX || a.offsetY !== b.offsetY || a.dpi !== b.dpi) return false;
  if (JSON.stringify(a.adjust) !== JSON.stringify(b.adjust)) return false;
  if (JSON.stringify(a.watermark) !== JSON.stringify(b.watermark)) return false;
  if (a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i++) {
    const ra = a.rows[i], rb = b.rows[i];
    if (ra.id !== rb.id || ra.type !== rb.type || ra.size !== rb.size ||
        ra.customW !== rb.customW || ra.customH !== rb.customH ||
        ra.label !== rb.label || ra.copies !== rb.copies || !!ra.check !== !!rb.check ||
        !!ra.pairPending !== !!rb.pairPending) return false;
    if (!itemsEqual(ra.front, rb.front) || !itemsEqual(ra.back, rb.back)) return false;
  }
  return true;
}

function pushHistory() {
  const snap = cloneSnapshot();
  if (undoStack.length && snapshotsEqual(undoStack[undoStack.length - 1], snap)) return;
  undoStack.push(snap);
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
  updateHistoryUI();
}

function applySnapshot(snap) {
  state.projectName = snap.projectName || '';
  state.rows = (snap.rows || []).map(r => ({
    ...r,
    front: cloneItemRef(r.front),
    back: cloneItemRef(r.back)
  }));
  state.mode = snap.mode || 'duplex1';
  state.duplexFlip = snap.duplexFlip === 'short' ? 'short' : 'long';
  state.adjust = { ...DEFAULT_ADJUST, ...(snap.adjust || {}) };
  state.cutMarks = !!snap.cutMarks;
  state.cardBorder = !!snap.cardBorder;
  state.showLabels = !!snap.showLabels;
  state.cardFit = snap.cardFit === 'cover' ? 'cover' : 'contain';
  state.roundedCorners = !!snap.roundedCorners;
  state.watermark = { ...DEFAULT_WATERMARK, ...(snap.watermark || {}) };
  state.offsetX = Number(snap.offsetX) || 0;
  state.offsetY = Number(snap.offsetY) || 0;
  state.dpi = snap.dpi === 300 ? 300 : 200;
  showWorkspace(state.rows.length > 0);
  render();
  persist();
  updateHistoryUI();
}

function undo() {
  if (undoStack.length <= 1) return;
  const current = undoStack.pop();
  redoStack.push(current);
  applySnapshot(undoStack[undoStack.length - 1]);
  toast('تم التراجع عن آخر خطوة');
}

function redo() {
  if (!redoStack.length) return;
  const next = redoStack.pop();
  undoStack.push(next);
  applySnapshot(next);
  toast('تمت إعادة الخطوة');
}

function updateHistoryUI() {
  $('undoBtn').disabled = undoStack.length <= 1;
  $('redoBtn').disabled = redoStack.length === 0;
}

/* ===== إدارة البيانات والسطور ===== */
const uid = () => 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function newRow(type = 'بطاقة وطنية') {
  const r = {
    id: uid(),
    type,
    size: 'standard',
    customW: 85.6,
    customH: 54,
    label: '',
    copies: 1,
    front: null,
    back: null,
    check: false,
    pairPending: false
  };
  state.rows.push(r);
  return r;
}

const rowById = id => state.rows.find(r => r.id === id);

function showWorkspace(on) {
  $('emptyState').classList.toggle('hidden', on);
  $('workspace').classList.toggle('hidden', !on);
  $('exitBtn').classList.toggle('hidden', !on);
  $('historyControls').classList.toggle('hidden', !on);
}

function getPersistPayload() {
  return {
    projectName: state.projectName,
    rows: state.rows,
    mode: state.mode,
    duplexFlip: state.duplexFlip,
    adjust: state.adjust,
    cutMarks: state.cutMarks,
    cardBorder: state.cardBorder,
    showLabels: state.showLabels,
    cardFit: state.cardFit,
    roundedCorners: state.roundedCorners,
    watermark: state.watermark,
    offsetX: state.offsetX,
    offsetY: state.offsetY,
    dpi: state.dpi
  };
}

function persist() {
  $('saveStatus').textContent = 'جارٍ الحفظ…';
  storage.scheduleSave(
    getPersistPayload,
    () => { $('saveStatus').textContent = 'محفوظ تلقائياً على هذا الجهاز'; },
    msg => toast(msg, 'err')
  );
}

function commit(skipHistory = false) {
  if (!skipHistory) pushHistory();
  render();
  persist();
}

/* ===== استخراج صفحات PDF كصور ===== */
async function* canvasesFromPDF(file) {
  const pdfjs = await libs.ensure('pdfjsLib');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  }
  const data = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data }).promise;
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      setBusy(`جارٍ معالجة صفحة PDF ${p} من ${doc.numPages}…`, file.name);
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 2.4 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      yield canvas;
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
}

/* ===== الترتيب الذكي للبطاقات ===== */
const toItem = c => ({
  src: c.src,
  orig: c.orig,
  quad: c.quad,
  review: !!c.review,
  fullFrame: !!c.fullFrame,
  portrait: !!c.portrait,
  side: c.side === 'front' || c.side === 'back' ? c.side : 'unknown',
  sideConfidence: Math.max(0, Math.min(1, Number(c.sideConfidence) || 0)),
  sideReason: String(c.sideReason || '').slice(0, 80),
  aiDetected: !!c.aiDetected,
  sourceWidth: Number(c.sourceWidth) || 0,
  sourceHeight: Number(c.sourceHeight) || 0
});

function confidentSide(item) {
  if (!item || !['front', 'back'].includes(item.side)) return null;
  return Number(item.sideConfidence) >= 0.78 ? item.side : null;
}

function preferredSide(item) {
  if (!item || !['front', 'back'].includes(item.side)) return null;
  return Number(item.sideConfidence) >= 0.6 ? item.side : null;
}

function orientPair(cards) {
  const [a, b] = cards;
  const sideA = preferredSide(a), sideB = preferredSide(b);
  if (sideA === 'front' && sideB === 'back') return [a, b];
  if (sideA === 'back' && sideB === 'front') return [b, a];
  if (sideA === 'front') return [a, b];
  if (sideA === 'back') return [b, a];
  if (sideB === 'front') return [b, a];
  if (sideB === 'back') return [a, b];
  return [a, b];
}

function pairNeedsReview(front, back) {
  return confidentSide(front) !== 'front' || confidentSide(back) !== 'back';
}

function cardCenter(card) {
  const quad = card && card.quad || [];
  const width = Number(card?.sourceWidth) || Math.max(1, ...quad.map(point => point.x));
  const height = Number(card?.sourceHeight) || Math.max(1, ...quad.map(point => point.y));
  if (quad.length !== 4) return { x: 0.5, y: 0.5 };
  return {
    x: quad.reduce((sum, point) => sum + point.x, 0) / (quad.length * Math.max(1, width)),
    y: quad.reduce((sum, point) => sum + point.y, 0) / (quad.length * Math.max(1, height))
  };
}

function findPendingRowForItem(item) {
  const expectedSide = preferredSide(item);
  const candidates = state.rows.filter(row => row.pairPending && (!!row.front !== !!row.back) &&
    (!expectedSide || !row[expectedSide]));
  if (!candidates.length) return null;
  if (!expectedSide || candidates.length === 1) return { row: candidates[candidates.length - 1], ambiguous: false };
  const incomingCenter = cardCenter(item);
  const ranked = candidates.map(row => {
    const center = cardCenter(row.front || row.back);
    return { row, distance: Math.hypot(center.x - incomingCenter.x, center.y - incomingCenter.y) };
  }).sort((a, b) => a.distance - b.distance);
  const ambiguous = ranked.length > 1 && ranked[1].distance <= ranked[0].distance * 1.18 + 0.012;
  return { row: ranked[0].row, ambiguous };
}

function addSingleCard(item, defaultSide = 'front') {
  const match = findPendingRowForItem(item);
  if (match) {
    const pendingRow = match.row;
    const side = preferredSide(item) || (pendingRow.front ? 'back' : 'front');
    pendingRow[side] = toItem(item);
    pendingRow.pairPending = false;
    pendingRow.check = pairNeedsReview(pendingRow.front, pendingRow.back) || match.ambiguous ||
      !!pendingRow.front?.review || !!pendingRow.back?.review;
    return { row: pendingRow, paired: true, side };
  }
  const side = preferredSide(item) || defaultSide;
  const row = state.rows.find(current => !current.front && !current.back) || newRow();
  row[side] = toItem(item);
  setItemSize(row, item);
  row.pairPending = true;
  return { row, paired: false, side };
}

function fullFrameCard(canvas, extracted, review = false) {
  const orig = extracted[0]?.orig || cv.toURL(canvas);
  return {
    src: orig,
    orig,
    quad: [{ x: 0, y: 0 }, { x: canvas.width, y: 0 }, { x: canvas.width, y: canvas.height }, { x: 0, y: canvas.height }],
    review,
    fullFrame: true,
    side: extracted[0]?.side || 'unknown',
    sideConfidence: Number(extracted[0]?.sideConfidence) || 0,
    sideReason: extracted[0]?.sideReason || '',
    sourceWidth: canvas.width,
    sourceHeight: canvas.height,
    portrait: canvas.height > canvas.width * 1.06
  };
}

function measuredA4Size(item) {
  const width = Number(item?.sourceWidth), height = Number(item?.sourceHeight);
  const quad = item?.quad || [];
  if (!(width > 0 && height > 0) || quad.length !== 4) return null;
  const ratio = width / height;
  let pageWidth, pageHeight;
  if (Math.abs(ratio - 210 / 297) < 0.018) [pageWidth, pageHeight] = [210, 297];
  else if (Math.abs(ratio - 297 / 210) < 0.018) [pageWidth, pageHeight] = [297, 210];
  else return null;

  const cardWidthPx = (cv.dist(quad[0], quad[1]) + cv.dist(quad[3], quad[2])) / 2;
  const cardHeightPx = (cv.dist(quad[0], quad[3]) + cv.dist(quad[1], quad[2])) / 2;
  const measured = {
    w: cardWidthPx * pageWidth / width,
    h: cardHeightPx * pageHeight / height
  };
  if (measured.w < 25 || measured.w > 190 || measured.h < 25 || measured.h > 265) return null;
  return measured;
}

function setItemSize(row, item) {
  const measured = measuredA4Size(item);
  if (measured) {
    let best = null;
    for (const preset of Object.values(layout.SIZE_PRESETS)) {
      if (preset.id === 'custom') continue;
      const errorW = Math.abs(measured.w - preset.w) / preset.w;
      const errorH = Math.abs(measured.h - preset.h) / preset.h;
      const score = (errorW + errorH) / 2;
      if (!best || score < best.score) best = { id: preset.id, score, error: Math.max(errorW, errorH) };
    }
    if (best && best.error <= 0.08) {
      row.size = best.id;
      return;
    }
    row.size = 'custom';
    row.customW = Math.round(measured.w * 10) / 10;
    row.customH = Math.round(measured.h * 10) / 10;
    return;
  }

  row.size = item.portrait ? 'iraqiCivilStatus' : item.fullFrame ? 'a7' : 'standard';
}

function quadCoverage(item, width, height) {
  const q = item.quad || [];
  if (q.length !== 4) return 0;
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / (2 * Math.max(1, width * height));
}

async function importImagePair(files) {
  const records = [];
  for (let i = 0; i < files.length; i++) {
    setBusy(`جارٍ تجهيز الوجه والظهر (${i + 1} من 2)…`, 'توحيد المقاس ومراجعة القص التلقائي');
    const canvas = await cv.canvasFromFile(files[i]);
    records.push({ canvas, cards: await cv.extractCards(canvas) });
  }

  if (records.some(record => record.cards.length > 1)) {
    const allCards = records.flatMap(record => record.cards);
    placeCards(allCards);
    return { usedFullFrames: false, count: allCards.length, grouped: true };
  }
  const rawCards = records.map(record => record.cards[0]);
  const knownSides = rawCards.map(confidentSide);
  if (knownSides[0] && knownSides[0] === knownSides[1]) {
    placeCards(rawCards);
    return { usedFullFrames: false, count: 2, grouped: true };
  }

  const usable = records.map(record => record.cards.length === 1 &&
    (!record.cards[0].review || record.cards[0].aiDetected));
  const coverage = records.map((record, i) => usable[i]
    ? quadCoverage(record.cards[0], record.canvas.width, record.canvas.height)
    : 0);
  const coverageRatio = Math.max(...coverage) / Math.max(0.001, Math.min(...coverage));
  const alreadyFullFrame = usable.every(Boolean) && coverage.every(value => value > 0.88);
  const fallbackToFrames = usable.some(ok => !ok) || coverageRatio > 2.4;
  const useFullFrames = fallbackToFrames || alreadyFullFrame;
  const cards = records.map(record => {
    if (!useFullFrames) return record.cards[0];
    if (record.cards.length === 1 && record.cards[0].fullFrame) return record.cards[0];
    return fullFrameCard(record.canvas, record.cards, fallbackToFrames);
  });

  const [frontCard, backCard] = orientPair(cards);
  const row = state.rows.find(r => !r.front && !r.back) || newRow();
  row.front = toItem(frontCard);
  row.back = toItem(backCard);
  row.check = pairNeedsReview(frontCard, backCard) || !!frontCard.review || !!backCard.review;
  row.pairPending = false;
  setItemSize(row, frontCard);
  return { usedFullFrames: useFullFrames, count: 2, grouped: false };
}

function placeSingleImage(canvas, cards) {
  if (cards.length > 1 && cards.every(card => !card.review || card.aiDetected)) {
    placeCards(cards);
    return { count: cards.length, message: '' };
  }

  const item = cards.length === 1 && (!cards[0].review || cards[0].aiDetected)
    ? cards[0]
    : fullFrameCard(canvas, cards, cards.length > 1 || !!cards[0]?.review);
  const result = addSingleCard(item);
  return {
    count: 1,
    message: result.paired
      ? 'اكتمل الوجه والظهر؛ راجع تنبيه المطابقة إن ظهر'
      : `أضيفت كـ${result.side === 'front' ? 'وجه' : 'ظهر'}. ارفع الجهة الأخرى لإكمال الزوج`
  };
}

function placeCards(cards) {
  if (!cards.length) return;

  const storePair = (frontCard, backCard, needsReview) => {
    const row = state.rows.find(r => !r.front && !r.back) || newRow();
    row.front = toItem(frontCard);
    row.back = toItem(backCard);
    row.check = !!needsReview || !!frontCard.review || !!backCard.review;
    setItemSize(row, frontCard);
    row.pairPending = false;
  };
  const storeSingle = (card, side) => addSingleCard(card, side);

  if (cards.length === 2) {
    const sideA = confidentSide(cards[0]), sideB = confidentSide(cards[1]);
    if (sideA && sideA === sideB) {
      storeSingle(cards[0], sideA);
      storeSingle(cards[1], sideB);
      return;
    }
    const [frontCard, backCard] = orientPair(cards);
    storePair(frontCard, backCard, pairNeedsReview(frontCard, backCard));
    return;
  }

  const fronts = cards.filter(card => confidentSide(card) === 'front');
  const backs = cards.filter(card => confidentSide(card) === 'back');
  const unknown = cards.filter(card => !confidentSide(card));
  const paired = [];

  // Match the two sides whose centers are closest. This handles scans arranged
  // either side-by-side or in rows without depending on one fixed reading order.
  while (fronts.length && backs.length) {
    let best = { distance: Infinity, frontIndex: -1, backIndex: -1 };
    let secondDistance = Infinity;
    for (let fi = 0; fi < fronts.length; fi++) {
      for (let bi = 0; bi < backs.length; bi++) {
        const a = cardCenter(fronts[fi]), b = cardCenter(backs[bi]);
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (distance < best.distance) {
          secondDistance = best.distance;
          best = { distance, frontIndex: fi, backIndex: bi };
        } else if (distance < secondDistance) {
          secondDistance = distance;
        }
      }
    }
    const ambiguous = Number.isFinite(secondDistance) && secondDistance <= best.distance * 1.18 + 0.012;
    paired.push([fronts.splice(best.frontIndex, 1)[0], backs.splice(best.backIndex, 1)[0], ambiguous]);
  }

  // Attach uncertain cards to the nearest classified side and flag the row.
  const unpairedUnknown = [];
  for (const card of unknown) {
    const origin = cardCenter(card);
    const predictedSide = preferredSide(card);
    if (predictedSide) {
      const opposite = predictedSide === 'back' ? fronts : backs;
      if (!opposite.length) {
        unpairedUnknown.push(card);
        continue;
      }
      let nearestIndex = 0, nearestDistance = Infinity;
      for (let i = 0; i < opposite.length; i++) {
        const point = cardCenter(opposite[i]);
        const distance = Math.hypot(origin.x - point.x, origin.y - point.y);
        if (distance < nearestDistance) { nearestIndex = i; nearestDistance = distance; }
      }
      const counterpart = opposite.splice(nearestIndex, 1)[0];
      paired.push(predictedSide === 'back' ? [counterpart, card, true] : [card, counterpart, true]);
      continue;
    }
    let nearest = { distance: Infinity, side: '', index: -1 };
    for (let i = 0; i < fronts.length; i++) {
      const point = cardCenter(fronts[i]);
      const distance = Math.hypot(origin.x - point.x, origin.y - point.y);
      if (distance < nearest.distance) nearest = { distance, side: 'front', index: i };
    }
    for (let i = 0; i < backs.length; i++) {
      const point = cardCenter(backs[i]);
      const distance = Math.hypot(origin.x - point.x, origin.y - point.y);
      if (distance < nearest.distance) nearest = { distance, side: 'back', index: i };
    }
    if (nearest.side === 'front') paired.push([fronts.splice(nearest.index, 1)[0], card, true]);
    else if (nearest.side === 'back') paired.push([card, backs.splice(nearest.index, 1)[0], true]);
    else unpairedUnknown.push(card);
  }

  for (const [frontCard, backCard, needsReview] of paired) storePair(frontCard, backCard, needsReview);

  while (unpairedUnknown.length >= 2) {
    const [a, b] = unpairedUnknown.splice(0, 2);
    const [frontCard, backCard] = orientPair([a, b]);
    storePair(frontCard, backCard, true);
  }
  for (const card of fronts) storeSingle(card, 'front');
  for (const card of backs) storeSingle(card, 'back');
  for (const card of unpairedUnknown) storeSingle(card, preferredSide(card) || 'front');
}

function isPdfFile(f) {
  return f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
}

function isImageFile(f) {
  return String(f.type || '').startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(f.name || '');
}

function importFiles(files) {
  const list = [...files].filter(f => isImageFile(f) || isPdfFile(f));
  if (!list.length) {
    toast('يرجى اختيار صور (JPG/PNG/WEBP) أو ملفات PDF', 'err');
    return busyQueue;
  }
  busyQueue = busyQueue.then(async () => {
    let importedCount = 0;
    let successMessage = '';
    const pairImages = list.length === 2 && list.every(f => !isPdfFile(f));
    if (pairImages) {
      try {
        const result = await importImagePair(list);
        importedCount = result.count;
        successMessage = result.grouped
          ? `تم فصل ${result.count} بطاقات؛ راجع توصيات ربط الوجه والظهر إن ظهرت`
          : result.usedFullFrames
            ? 'تم استخدام الصورتين كاملتين؛ راجع تنبيه مطابقة الوجه والظهر إن ظهر'
            : 'تم تحليل الوجه والظهر وترتيبهما؛ راجع التنبيه إن ظهر';
      } catch (e) {
        console.error(e);
        toast(`تعذر قراءة الصور: ${e.message || ''}`, 'err');
      }
    } else if (list.length === 1 && !isPdfFile(list[0])) {
      const file = list[0];
      try {
        setBusy('جارٍ تجهيز الصورة…', 'يتحقق التطبيق من القص قبل اعتماده');
        const canvas = await cv.canvasFromFile(file);
        const cards = await cv.extractCards(canvas);
        const result = placeSingleImage(canvas, cards);
        importedCount = result.count;
        successMessage = result.message;
      } catch (e) {
        console.error(e);
        toast(`تعذر قراءة الملف: ${file.name}`, 'err');
      }
    } else {
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (isPdfFile(f)) {
          setBusy(`جارٍ استخراج صفحات PDF (${i + 1} من ${list.length})…`, 'تحويل الصفحات وقص البطاقات تلقائياً');
          try {
            for await (const canvas of canvasesFromPDF(f)) {
              const cards = await cv.extractCards(canvas);
              placeCards(cards);
              importedCount += cards.length;
            }
          } catch (e) {
            console.error(e);
            toast(e.message || `تعذر قراءة ملف PDF: ${f.name}`, 'err');
          }
        } else {
          setBusy(`جارٍ قص وترتيب الصورة ${i + 1} من ${list.length}…`, 'اكتشاف الحواف وتصحيح المنظور وتحديد الوجه والظهر');
          await new Promise(r => setTimeout(r, 25));
          try {
            const canvas = await cv.canvasFromFile(f);
            const cards = await cv.extractCards(canvas);
            placeCards(cards);
            importedCount += cards.length;
          } catch (e) {
            console.error(e);
            toast(`تعذر قراءة الملف: ${f.name}`, 'err');
          }
        }
      }
    }
    setBusy('');
    if (state.rows.length) showWorkspace(true);
    commit();
    if (importedCount) toast(successMessage || `تمت معالجة وإضافة ${importedCount === 1 ? 'بطاقة واحدة' : `${importedCount} بطاقات`} بنجاح`, 'ok');
  });
  return busyQueue;
}

function fillSlot(row, side, file) {
  if (!row || !file) return;
  busyQueue = busyQueue.then(async () => {
    setBusy('جارٍ قص الصورة وضبط المنظور…');
    await new Promise(r => setTimeout(r, 25));
    try {
      let canvas;
      if (isPdfFile(file)) {
        for await (const page of canvasesFromPDF(file)) { canvas = page; break; }
      } else {
        canvas = await cv.canvasFromFile(file);
      }
      if (!canvas) throw new Error('ملف فارغ');
      const cards = await cv.extractCards(canvas);
      if (cards.length > 2 && cards.every(card => !card.review || card.aiDetected)) {
        const desired = side === 'back' ? 'back' : 'front';
        const selected = cards.find(card => confidentSide(card) === desired) || cards[0];
        const wasEmpty = !row.front && !row.back;
        row[side] = toItem(selected);
        if (wasEmpty) setItemSize(row, selected);
        row.pairPending = !row.front || !row.back;
        row.check = !!row.front && !!row.back && (pairNeedsReview(row.front, row.back) || !!row.front.review || !!row.back.review);
        placeCards(cards.filter(card => card !== selected));
      } else if (cards.length === 2) {
        const [a, b] = orientPair(cards);
        const wasEmpty = !row.front && !row.back;
        row.front = toItem(a);
        row.back = toItem(b);
        row.check = pairNeedsReview(a, b) || !!a.review || !!b.review;
        if (wasEmpty) setItemSize(row, a);
        row.pairPending = false;
      } else {
        const desired = side === 'back' ? 'back' : 'front';
        const item = cards.find(c => confidentSide(c) === desired) || cards[0];
        const wasEmpty = !row.front && !row.back;
        row[side] = toItem(item);
        if (wasEmpty) setItemSize(row, item);
        row.check = row.front && row.back
          ? pairNeedsReview(row.front, row.back) || !!row.front.review || !!row.back.review
          : false;
        row.pairPending = false;
      }
    } catch (e) {
      console.error(e);
      toast(e.message || 'تعذر قراءة الملف المختار', 'err');
    }
    setBusy('');
    commit();
  });
}

function pickFile(multiple, cb) {
  const i = document.createElement('input');
  i.type = 'file';
  i.accept = 'image/*,application/pdf,.pdf';
  i.multiple = multiple;
  i.onchange = () => cb(i.files);
  i.click();
}

/* ===== العرض والتحديث ===== */
const pageWord = n => (n === 0 ? '0 صفحات' : n === 1 ? 'ورقة واحدة' : n === 2 ? 'ورقتان' : n <= 10 ? `${n} صفحات` : `${n} صفحة`);

function escapeAttr(s) {
  return String(s || '').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

async function resolveImageDim(src) {
  if (imageDimCache.has(src)) return imageDimCache.get(src);
  try {
    const img = await cv.loadImage(src);
    const dims = { width: img.naturalWidth, height: img.naturalHeight };
    if (imageDimCache.size > 150) imageDimCache.delete(imageDimCache.keys().next().value);
    imageDimCache.set(src, dims);
    return dims;
  } catch (e) {
    return null;
  }
}

function slotHtml(row, side, resolvedUrls, dimsMap) {
  const it = row[side];
  const label = side === 'front' ? 'الوجه' : 'الظهر';
  const key = `${row.id}:${side}`;
  if (!it) {
    return `<div class="slot empty" data-slot="${key}" data-empty="1" role="button" tabindex="0" aria-label="اختيار صورة ${label}">
      <span class="empty-ico">${icon('plus', 19)}</span>
      <b>${label} ناقص</b>
      <span class="empty-hint">اضغط لاختيار الصورة<br>أو اسحب بطاقة إلى هنا</span>
    </div>`;
  }
  const adjKey = it.adjust && it.adjust.custom
    ? `${it.src}::${it.adjust.mode}|${it.adjust.brightness}|${it.adjust.contrast}|${it.adjust.sharpness}`
    : it.src;
  const displaySrc = resolvedUrls.get(adjKey) || resolvedUrls.get(it.src) || it.src;
  const dimensions = layout.getSizeMm(row);
  const photoRatio = dimensions.w / dimensions.h;
  const photoMaxWidth = Math.round(360 * photoRatio);
  const tool = (act, title, ic, cls = '') =>
    `<button class="tool ${cls}" type="button" title="${title}" aria-label="${title}" data-act="${act}" data-id="${row.id}" data-side="${side}">${icon(ic, 14)}</button>`;

  const imgDims = dimsMap.get(it.src);
  const estDpi = imgDims ? printCheck.effectiveDpi(it, imgDims, dimensions) : null;
  const grade = estDpi ? printCheck.dpiGrade(estDpi, state.dpi) : null;
  const dpiBadge = estDpi
    ? `<span class="chip dpi-chip ${grade.level}" title="الدقة الفعلية المقدرة على مقاس الطباعة">${estDpi} DPI</span>`
    : '';
  const customAdjBadge = it.adjust && it.adjust.custom
    ? '<span class="chip ok" title="تحسين مخصص لهذه البطاقة فقط">تحسين خاص</span>'
    : '';
  const detectedSide = it.side === 'front' ? 'الوجه الأمامي' : it.side === 'back' ? 'الظهر' : '';
  const sideAligned = it.side === side && Number(it.sideConfidence) >= 0.78;
  const sideBadge = it.sideConfidence > 0 && detectedSide
    ? `<span class="chip ${sideAligned ? 'ok' : 'warn'}" title="${escapeAttr(it.sideReason || 'تحليل محلي للصورة')}">تحليل محلي: ${detectedSide} · ${Math.round(it.sideConfidence * 100)}%</span>`
    : '';

  return `<div class="slot filled ${it.review ? 'review' : ''}" draggable="true" data-slot="${key}">
    <div class="slot-media"><img class="photo ${state.cardFit === 'cover' ? 'fit-cover' : ''} ${state.roundedCorners ? 'rounded' : ''}" style="--photo-ratio:${photoRatio};--photo-max-width:${photoMaxWidth}px" src="${displaySrc}" alt="${label}"></div>
    <div class="slot-bar">
      <span class="slot-label">${label}</span>
      ${dpiBadge}
      ${customAdjBadge}
      ${sideBadge}
      ${it.review ? '<span class="chip warn">قص غير مؤكد — راجع قبل الطباعة</span>' : it.fullFrame ? '<span class="chip ok">كامل الإطار</span>' : ''}
      <div class="slot-tools">
        ${tool('right', 'تدوير يمين 90°', 'rotR')}
        ${tool('left', 'تدوير يسار 90°', 'rotL')}
        ${tool('crop', 'قص وتعديل المنظور', 'crop')}
        ${tool('split', 'تقسيم الصورة إلى وجه وظهر', 'split')}
        ${tool('card-adjust', 'تحسين مخصص لهذه البطاقة', 'wand', it.adjust && it.adjust.custom ? 'active' : '')}
        ${tool('save-card', 'تنزيل هذه البطاقة PNG', 'download')}
        ${tool('delete', 'حذف الصورة', 'trash', 'danger')}
      </div>
    </div>
  </div>`;
}

async function resolveDisplayUrls() {
  const map = new Map();
  const tasks = [];
  const seen = new Set();
  for (const r of state.rows) {
    for (const side of ['front', 'back']) {
      const it = r[side];
      if (!it) continue;
      const adj = layout.resolveCardAdjust(it, state.adjust);
      if (cv.isAdjustDefault(adj)) continue;
      const key = it.adjust && it.adjust.custom
        ? `${it.src}::${adj.mode}|${adj.brightness}|${adj.contrast}|${adj.sharpness}`
        : it.src;
      if (!seen.has(key)) {
        seen.add(key);
        tasks.push(cv.getEnhancedDataUrl(it.src, adj, 800).then(url => map.set(key, url)));
      }
    }
  }
  await Promise.all(tasks);
  return map;
}

async function resolveAllImageDims() {
  const dimsMap = new Map();
  const tasks = [];
  const seen = new Set();
  for (const r of state.rows) {
    for (const side of ['front', 'back']) {
      const it = r[side];
      if (it && !seen.has(it.src)) {
        seen.add(it.src);
        tasks.push(resolveImageDim(it.src).then(d => { if (d) dimsMap.set(it.src, d); }));
      }
    }
  }
  await Promise.all(tasks);
  return dimsMap;
}

function renderSmartAssistant(dimsMap) {
  const report = smartAssistant.analyze(state, dimsMap, layout.SIZE_PRESETS, printCheck);
  $('smartImages').textContent = report.images;
  $('smartMissing').textContent = report.missingCount;
  $('smartReview').textContent = report.reviewCount;
  $('smartLowRes').textContent = report.lowResolutionCount;
  $('smartSideReview').textContent = report.sideReviewCount;

  const hasWarnings = report.recommendations.some(item => item.kind === 'warn');
  $('smartStatus').textContent = hasWarnings ? 'يحتاج مراجعة' : 'جاهز';
  $('smartStatus').classList.toggle('warn', !!hasWarnings);

  const tips = $('smartTips');
  tips.replaceChildren();
  report.recommendations.forEach(recommendation => {
    const li = document.createElement('li');
    li.className = `smart-tip${recommendation.kind === 'ok' ? ' ok' : ''}`;
    const message = document.createElement('span');
    message.textContent = recommendation.text;
    li.append(message);
    if (recommendation.target) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'اذهب إليها';
      button.dataset.smartJump = `${recommendation.target.rowId}:${recommendation.target.side}`;
      button.setAttribute('aria-label', `الانتقال إلى السطر ${recommendation.target.row}، ${recommendation.target.side === 'front' ? 'الوجه' : 'الظهر'}`);
      li.append(button);
    }
    tips.append(li);
  });

  const autoBtn = $('smartAutoBtn');
  const active = state.adjust.mode === 'auto';
  autoBtn.disabled = active || !report.images;
  autoBtn.innerHTML = `${icon(active ? 'check' : 'wand', 15)}${active ? 'التحسين الذكي مفعّل' : report.images ? 'تطبيق تحسين ذكي' : 'أضف صورًا أولًا'}`;
}

async function render() {
  const mySeq = ++renderSeq;
  const [resolvedUrls, dimsMap] = await Promise.all([resolveDisplayUrls(), resolveAllImageDims()]);
  if (mySeq !== renderSeq) return;
  renderSmartAssistant(dimsMap);

  if ($('projectNameInput') && document.activeElement !== $('projectNameInput')) {
    $('projectNameInput').value = state.projectName || '';
  }

  // Render rows
  $('rows').innerHTML = state.rows.map((r, i) => {
    const isCustom = r.size === 'custom';
    const customInputs = isCustom ? `
      <div class="custom-size-inputs">
        <label>العرض <input type="number" min="25" max="190" step="0.5" data-custom-w="${r.id}" value="${r.customW || 85.6}" aria-label="العرض بالمليمتر"> مم</label>
        <label>الارتفاع <input type="number" min="25" max="265" step="0.5" data-custom-h="${r.id}" value="${r.customH || 54}" aria-label="الارتفاع بالمليمتر"> مم</label>
      </div>` : '';

    return `
    <article class="row-card" data-row-id="${r.id}">
      <div class="row-top">
        <span class="drag-handle" draggable="true" data-row-drag="${r.id}" title="اسحب لتغيير ترتيب السطر">${icon('grip', 16)}</span>
        <span class="row-num">${i + 1}</span>
        <select class="type-select" data-type="${r.id}" aria-label="نوع المستمسك للسطر ${i + 1}">
          ${DOC_TYPES.map(t => `<option value="${t}" ${r.type === t ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
        <div class="copies-box" title="عدد النسخ المطلوبة للطباعة">
          <button class="copy-btn" type="button" data-copy-delta="-1" data-id="${r.id}" ${(r.copies || 1) <= 1 ? 'disabled' : ''} aria-label="إنقاص النسخ">-</button>
          <span>${r.copies || 1}×</span>
          <button class="copy-btn" type="button" data-copy-delta="1" data-id="${r.id}" ${(r.copies || 1) >= 20 ? 'disabled' : ''} aria-label="زيادة النسخ">+</button>
        </div>
        ${r.check ? `<button class="chip warn pair-confirm-btn" type="button" data-confirm-pair="${r.id}" title="اعتمد مطابقة الوجه والظهر بعد مراجعتها">تأكيد الزوج</button>` : ''}
        ${r.pairPending ? '<span class="chip warn">بانتظار رفع الجهة الأخرى</span>' : ''}
        <div class="row-tools">
          <button class="icon-btn" type="button" data-move="up" data-id="${r.id}" ${i === 0 ? 'disabled' : ''} title="تحريك لأعلى" aria-label="تحريك لأعلى">${icon('up')}</button>
          <button class="icon-btn" type="button" data-move="down" data-id="${r.id}" ${i === state.rows.length - 1 ? 'disabled' : ''} title="تحريك لأسفل" aria-label="تحريك لأسفل">${icon('down')}</button>
          <button class="icon-btn" type="button" data-swap="${r.id}" title="تبديل الوجه والظهر" aria-label="تبديل الوجه والظهر">${icon('swap')}</button>
          <button class="icon-btn" type="button" data-dup="${r.id}" title="نسخ السطر بالكامل" aria-label="نسخ السطر">${icon('copy')}</button>
          <button class="icon-btn danger" type="button" data-remove-row="${r.id}" title="حذف السطر" aria-label="حذف السطر">${icon('trash')}</button>
        </div>
      </div>
      <div class="row-sub">
        <select class="size-select" data-size-sel="${r.id}" aria-label="حجم الطباعة للسطر ${i + 1}">
          ${Object.values(layout.SIZE_PRESETS).map(p => `<option value="${p.id}" ${(r.size || 'standard') === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}
        </select>
        ${customInputs}
        <input class="row-label-input" type="text" data-label="${r.id}" value="${escapeAttr(r.label)}" placeholder="اسم أو ملاحظة (اختياري)" aria-label="اسم المستمسك">
      </div>
      <div class="row-slots">
        ${slotHtml(r, 'front', resolvedUrls, dimsMap)}
        ${slotHtml(r, 'back', resolvedUrls, dimsMap)}
      </div>
    </article>`;
  }).join('');

  // Missing slots banner
  const missing = [];
  state.rows.forEach((r, i) => {
    if (!r.front) missing.push({ rowId: r.id, side: 'front', text: `السطر ${i + 1}: الوجه` });
    if (!r.back) missing.push({ rowId: r.id, side: 'back', text: `السطر ${i + 1}: الظهر` });
  });
  const showWarn = missing.length > 0 && state.mode !== 'pack';
  $('warning').classList.toggle('hidden', !showWarn);
  if (showWarn) {
    $('warningText').innerHTML = `<span>يوجد ${missing.length === 1 ? 'خانة واحدة ناقصة' : `${missing.length} خانات ناقصة`}:</span> ` +
      missing.slice(0, 6).map(m =>
        `<button type="button" class="miss-chip" data-jump="${m.rowId}:${m.side}">${m.text}</button>`
      ).join('') +
      (missing.length > 6 ? ` <span>+${missing.length - 6} أخرى</span>` : '');
  }

  // Mode buttons & hints
  $('modeSingle').classList.toggle('active', state.mode === 'single');
  $('modePack').classList.toggle('active', state.mode === 'pack');
  $('modeDuplex1').classList.toggle('active', state.mode === 'duplex1');
  $('modeDuplex2').classList.toggle('active', state.mode === 'duplex2');

  const HINTS = {
    single: 'يُطبع الوجه والظهر جنباً إلى جنب عند اتساع الصف لهما. البطاقات الكبيرة تحصل على صف مستقل.',
    pack: 'تُجمع البطاقات حسب أبعادها، حتى 8 بطاقات قياسية في الورقة.',
    duplex1: 'تُطبع الوجوه في منتصف الصفحة الأولى والظهور خلفها بنفس المركز لضمان انطباق دقيق.',
    duplex2: 'تتسع الورقة حتى 8 بطاقات قياسية. تنعكس مواقع الظهر عند القلب على الحافة الطويلة أو القصيرة، وتُوسّط البطاقات الكبيرة.'
  };
  $('modeHint').textContent = HINTS[state.mode] || HINTS.duplex1;

  $('calibrationBox').classList.toggle('disabled', state.mode === 'single' || state.mode === 'pack');
  if ($('duplexFlipRow')) {
    $('duplexFlipRow').classList.toggle('disabled', state.mode === 'single' || state.mode === 'pack');
  }
  document.querySelectorAll('[data-flip]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.flip === state.duplexFlip);
  });

  document.querySelectorAll('[data-filter]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.filter === state.adjust.mode);
  });
  document.querySelectorAll('[data-dpi]').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.dpi) === state.dpi);
  });

  $('adjBrightness').value = state.adjust.brightness;
  $('adjBrightnessVal').textContent = state.adjust.brightness;
  $('adjContrast').value = state.adjust.contrast;
  $('adjContrastVal').textContent = state.adjust.contrast;
  $('adjSharpness').value = state.adjust.sharpness;
  $('adjSharpnessVal').textContent = state.adjust.sharpness;
  $('resetAdjustBtn').classList.toggle('hidden', cv.isAdjustDefault(state.adjust));

  $('cutMarks').checked = state.cutMarks;
  $('cardBorder').checked = state.cardBorder;
  $('showLabels').checked = state.showLabels;
  if ($('roundedCorners')) $('roundedCorners').checked = state.roundedCorners;
  if ($('cardFitCover')) $('cardFitCover').checked = state.cardFit === 'cover';

  if ($('watermarkToggle')) $('watermarkToggle').checked = !!state.watermark.enabled;
  if ($('watermarkBox')) $('watermarkBox').classList.toggle('hidden', !state.watermark.enabled);
  if ($('watermarkText') && document.activeElement !== $('watermarkText')) {
    $('watermarkText').value = state.watermark.text || '';
  }
  if ($('watermarkOpacity')) {
    $('watermarkOpacity').value = state.watermark.opacity;
    $('watermarkOpacityVal').textContent = `${Math.round((state.watermark.opacity || 0.18) * 100)}%`;
  }

  $('offsetX').value = state.offsetX;
  $('offsetXVal').textContent = `${state.offsetX} مم`;
  $('offsetY').value = state.offsetY;
  $('offsetYVal').textContent = `${state.offsetY} مم`;

  // Render A4 Preview
  const pages = layout.computeLayout(state);
  const totalCopies = layout.expandRows(state.rows).length;
  $('summaryPill').textContent = `${state.rows.length} ${state.rows.length === 1 ? 'سطر' : 'أسطر'} · ${totalCopies} ${totalCopies === 1 ? 'نسخة' : 'نسخ'} · ${pageWord(pages.length)}`;
  $('pageCount').textContent = pageWord(pages.length);

  if (!pages.length) {
    $('preview').classList.remove('duplex-grid');
    $('preview').innerHTML = `<div class="preview-empty">${icon('image', 30)}<span>أضف صوراً لتظهر معاينة صفحات A4 الحية</span></div>`;
    return;
  }

  const sheetHtmls = await Promise.all(pages.map(p => layout.renderSheetPreviewHtml(p, state, resolvedUrls)));
  if (mySeq !== renderSeq) return;

  const isDuplexGrid = (state.mode === 'duplex1' || state.mode === 'duplex2') && pages.length >= 2;
  $('preview').classList.toggle('duplex-grid', isDuplexGrid);

  $('preview').innerHTML = pages.map((p, i) => {
    const cap = p.kind === 'front' ? 'الوجوه' : p.kind === 'back' ? 'الظهور' : p.kind === 'pack' ? 'شبكة مضغوطة' : 'وجه واحد';
    const countTxt = p.cards.length === 1 ? 'بطاقة واحدة' : `${p.cards.length} بطاقات`;
    return `<figure class="paper-wrap" data-zoom-page="${i}" tabindex="0" role="button" aria-label="تكبير صفحة ${i + 1}">
      ${sheetHtmls[i]}
      <figcaption class="paper-cap">صفحة ${i + 1} · ${cap} · ${countTxt}</figcaption>
    </figure>`;
  }).join('');
}

function scheduleLiveAdjustRender() {
  clearTimeout(liveAdjustTimer);
  liveAdjustTimer = setTimeout(() => render(), 75);
}

/* ===== تبويبات الإعدادات ===== */
const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
function selectSettingsTab(btn, focus = false) {
  tabButtons.forEach(b => {
    const on = b === btn;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('.tab-pane').forEach(p => {
    p.classList.toggle('active', p.dataset.pane === btn.dataset.tab);
  });
  if (focus) btn.focus();
}
tabButtons.forEach((btn, index) => {
  btn.id = 'settings-tab-' + btn.dataset.tab;
  const panel = Array.from(document.querySelectorAll('.tab-pane')).find(p => p.dataset.pane === btn.dataset.tab);
  if (panel) {
    panel.id = 'settings-panel-' + btn.dataset.tab;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', btn.id);
    btn.setAttribute('aria-controls', panel.id);
  }
  btn.tabIndex = index === 0 ? 0 : -1;
  btn.onclick = () => selectSettingsTab(btn);
  btn.onkeydown = e => {
    let next;
    if (e.key === 'ArrowLeft') next = (index + 1) % tabButtons.length;
    else if (e.key === 'ArrowRight') next = (index + tabButtons.length - 1) % tabButtons.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabButtons.length - 1;
    else return;
    e.preventDefault();
    selectSettingsTab(tabButtons[next], true);
  };
});

/* ===== النوافذ المنبثقة (تأكيد، تكبير تفاعلي، تحسين فردي، مساعدة) ===== */
let confirmResolver = null;
function askConfirm(title, message, okLabel = 'تأكيد') {
  $('confirmTitle').textContent = title;
  $('confirmBody').textContent = message;
  $('confirmOk').textContent = okLabel;
  $('confirmModal').classList.remove('hidden');
  return new Promise(resolve => {
    confirmResolver = resolve;
  });
}

function closeConfirm(result) {
  $('confirmModal').classList.add('hidden');
  if (confirmResolver) {
    confirmResolver(result);
    confirmResolver = null;
  }
}

$('confirmOk').onclick = () => closeConfirm(true);
$('confirmCancel').onclick = () => closeConfirm(false);
$('confirmClose').onclick = () => closeConfirm(false);

async function openZoomPage(index) {
  const pages = layout.computeLayout(state);
  if (!pages.length) return;
  zoomPageIdx = Math.max(0, Math.min(pages.length - 1, index));
  const page = pages[zoomPageIdx];
  const resolvedUrls = await resolveDisplayUrls();
  const cap = page.kind === 'front' ? 'الوجوه' : page.kind === 'back' ? 'الظهور' : page.kind === 'pack' ? 'شبكة مضغوطة' : 'وجه واحد';
  $('zoomModalTitle').textContent = `صفحة ${zoomPageIdx + 1} من ${pages.length} — ${cap}`;
  $('zoomPrevBtn').disabled = zoomPageIdx === 0;
  $('zoomNextBtn').disabled = zoomPageIdx >= pages.length - 1;
  $('zoomStage').innerHTML = await layout.renderSheetPreviewHtml(page, state, resolvedUrls);
  applyZoomDisplay();
  $('pageZoomModal').classList.remove('hidden');
}

function applyZoomDisplay() {
  const paper = $('zoomStage').querySelector('.preview-paper');
  if (!paper) return;
  paper.classList.toggle('show-grid', zoomShowGrid);
  paper.classList.remove('zoom-100', 'zoom-145');
  if (zoomScale === 1) paper.classList.add('zoom-100');
  else if (zoomScale === 1.45) paper.classList.add('zoom-145');
  if ($('zoomGridBtn')) $('zoomGridBtn').classList.toggle('active', zoomShowGrid);
  if ($('zoomFitBtn')) $('zoomFitBtn').classList.toggle('active', zoomScale === 'fit');
  if ($('zoomInBtn')) $('zoomInBtn').classList.toggle('active', zoomScale === 1.45);
}

$('zoomPrevBtn').onclick = () => openZoomPage(zoomPageIdx - 1);
$('zoomNextBtn').onclick = () => openZoomPage(zoomPageIdx + 1);
if ($('zoomFitBtn')) $('zoomFitBtn').onclick = () => { zoomScale = 'fit'; applyZoomDisplay(); };
if ($('zoomInBtn')) $('zoomInBtn').onclick = () => { zoomScale = zoomScale === 1.45 ? 1 : 1.45; applyZoomDisplay(); };
if ($('zoomOutBtn')) $('zoomOutBtn').onclick = () => { zoomScale = zoomScale === 1.45 ? 1 : 'fit'; applyZoomDisplay(); };
if ($('zoomGridBtn')) $('zoomGridBtn').onclick = () => { zoomShowGrid = !zoomShowGrid; applyZoomDisplay(); };
$('closeZoom').onclick = () => $('pageZoomModal').classList.add('hidden');
$('helpBtn').onclick = () => $('helpModal').classList.remove('hidden');
$('closeHelp').onclick = () => $('helpModal').classList.add('hidden');

/* ===== نافذة التحسين الفردي للبطاقة ===== */
let cardAdjustTarget = null;

function openCardAdjustModal(row, side) {
  const it = row[side];
  if (!it) return;
  cardAdjustTarget = { row, side };
  const base = it.adjust && it.adjust.custom ? it.adjust : state.adjust;
  $('cardAdjustTitle').textContent = `تحسين مخصص — ${row.type || 'بطاقة'} (${side === 'front' ? 'الوجه' : 'الظهر'})`;
  $('cardAdjustEnable').checked = !!(it.adjust && it.adjust.custom);
  $('cardAdjustBrightness').value = base.brightness || 0;
  $('cardAdjustBrightnessVal').textContent = base.brightness || 0;
  $('cardAdjustContrast').value = base.contrast || 0;
  $('cardAdjustContrastVal').textContent = base.contrast || 0;
  $('cardAdjustSharpness').value = base.sharpness || 0;
  $('cardAdjustSharpnessVal').textContent = base.sharpness || 0;
  document.querySelectorAll('[data-card-filter]').forEach(b => {
    b.classList.toggle('active', b.dataset.cardFilter === (base.mode || 'none'));
  });
  $('cardAdjustModal').classList.remove('hidden');
}

function wireCardAdjustModal() {
  if (!$('cardAdjustModal')) return;
  $('closeCardAdjust').onclick = () => $('cardAdjustModal').classList.add('hidden');
  document.querySelectorAll('[data-card-filter]').forEach(btn => {
    btn.onclick = () => {
      const mode = btn.dataset.cardFilter;
      const p = cv.PRESETS[mode] || cv.PRESETS.none;
      $('cardAdjustEnable').checked = true;
      $('cardAdjustBrightness').value = p.brightness;
      $('cardAdjustBrightnessVal').textContent = p.brightness;
      $('cardAdjustContrast').value = p.contrast;
      $('cardAdjustContrastVal').textContent = p.contrast;
      $('cardAdjustSharpness').value = p.sharpness;
      $('cardAdjustSharpnessVal').textContent = p.sharpness;
      document.querySelectorAll('[data-card-filter]').forEach(b => b.classList.toggle('active', b === btn));
    };
  });
  for (const [id, outId] of [
    ['cardAdjustBrightness', 'cardAdjustBrightnessVal'],
    ['cardAdjustContrast', 'cardAdjustContrastVal'],
    ['cardAdjustSharpness', 'cardAdjustSharpnessVal']
  ]) {
    $(id).oninput = e => {
      $(outId).textContent = e.target.value;
      $('cardAdjustEnable').checked = true;
    };
  }
  $('cardAdjustReset').onclick = () => {
    if (!cardAdjustTarget) return;
    const { row, side } = cardAdjustTarget;
    if (row[side]) {
      delete row[side].adjust;
      commit();
      toast('تمت استعادة التحسين العام لهذه البطاقة');
    }
    $('cardAdjustModal').classList.add('hidden');
  };
  $('cardAdjustSave').onclick = () => {
    if (!cardAdjustTarget) return;
    const { row, side } = cardAdjustTarget;
    const item = row[side];
    if (!item) return;
    if (!$('cardAdjustEnable').checked) {
      delete item.adjust;
    } else {
      const activeModeBtn = document.querySelector('[data-card-filter].active');
      item.adjust = {
        custom: true,
        mode: activeModeBtn ? activeModeBtn.dataset.cardFilter : 'none',
        brightness: Number($('cardAdjustBrightness').value) || 0,
        contrast: Number($('cardAdjustContrast').value) || 0,
        sharpness: Number($('cardAdjustSharpness').value) || 0
      };
    }
    $('cardAdjustModal').classList.add('hidden');
    commit();
    toast('تم تطبيق التحسين المخصص على البطاقة', 'ok');
  };
}
wireCardAdjustModal();

/* ===== تهيئة القص المنظوري ===== */
cropper.initCropper((row, side, updatedItem) => {
  row[side] = updatedItem;
  commit();
  toast('تم قص البطاقة وتعديل منظورها بنجاح', 'ok');
});

/* ===== أحداث السطور والبطاقات ===== */
async function rotateSlot(row, side, deg) {
  const it = row[side];
  if (!it) return;
  const srcCanvas = await cv.canvasFromSrc(it.src);
  const rotatedSrc = cv.turn(srcCanvas, deg);
  let nextOrig = it.orig;
  let nextQuad = it.quad;
  if (it.orig) {
    try {
      const origCanvas = await cv.canvasFromSrc(it.orig);
      const rotatedOrig = cv.turn(origCanvas, deg);
      nextOrig = cv.toURL(rotatedOrig);
      nextQuad = cv.rotateQuad(it.quad, origCanvas.width, origCanvas.height, deg);
    } catch (e) {}
  }
  const portrait = rotatedSrc.height > rotatedSrc.width * 1.06;
  const quarterTurn = Math.abs(Number(deg) % 180) === 90;
  row[side] = {
    ...it,
    src: cv.toURL(rotatedSrc),
    orig: nextOrig,
    quad: nextQuad,
    sourceWidth: quarterTurn ? it.sourceHeight : it.sourceWidth,
    sourceHeight: quarterTurn ? it.sourceWidth : it.sourceHeight,
    portrait
  };
  if (row.size === 'standard' && portrait) row.size = 'standardPortrait';
  else if (row.size === 'standardPortrait' && !portrait) row.size = 'standard';
  else if (row.size === 'a7' && portrait) row.size = 'a7Portrait';
  else if (row.size === 'a7Portrait' && !portrait) row.size = 'a7';
  commit();
}

async function splitSlot(row, side) {
  const it = row[side];
  if (!it) return;
  setBusy('جارٍ تقسيم الصورة إلى وجه وظهر…');
  try {
    const canvas = await cv.canvasFromSrc(it.src);
    const [first, second] = cv.splitCanvas(canvas, 'auto');
    const classifications = await Promise.all([cv.classifyCardSide(first), cv.classifyCardSide(second)]);
    const mkItem = (c, classification) => ({
      src: cv.toURL(c),
      orig: cv.toURL(c),
      quad: [{ x: 0, y: 0 }, { x: c.width, y: 0 }, { x: c.width, y: c.height }, { x: 0, y: c.height }],
      review: false,
      fullFrame: true,
      side: classification.side,
      sideConfidence: classification.confidence,
      sideReason: classification.reason,
      sourceWidth: c.width,
      sourceHeight: c.height,
      portrait: c.height > c.width * 1.06
    });
    const firstItem = mkItem(first, classifications[0]);
    const secondItem = mkItem(second, classifications[1]);
    const otherSide = side === 'front' ? 'back' : 'front';
    if (!row[otherSide]) {
      const [frontItem, backItem] = orientPair([firstItem, secondItem]);
      row.front = frontItem;
      row.back = backItem;
      row.check = pairNeedsReview(frontItem, backItem) || !!frontItem.review || !!backItem.review;
      row.pairPending = false;
    } else {
      row[side] = firstItem;
      row.check = true;
      const idx = state.rows.indexOf(row);
      const created = {
        id: uid(),
        type: row.type,
        size: row.size,
        customW: row.customW,
        customH: row.customH,
        label: row.label,
        copies: row.copies || 1,
        front: secondItem,
        back: null,
        check: false,
        pairPending: true
      };
      state.rows.splice(idx + 1, 0, created);
    }
    commit();
    toast('تم تقسيم الصورة إلى جزأين بنجاح', 'ok');
  } catch (e) {
    console.error(e);
    toast('تعذر تقسيم الصورة', 'err');
  } finally {
    setBusy('');
  }
}

$('rows').addEventListener('click', async e => {
  const empty = e.target.closest('[data-empty]');
  if (empty) {
    const [id, side] = empty.dataset.slot.split(':');
    pickFile(false, f => f[0] && fillSlot(rowById(id), side, f[0]));
    return;
  }
  const confirmPair = e.target.closest('[data-confirm-pair]');
  if (confirmPair) {
    const row = rowById(confirmPair.dataset.confirmPair);
    if (row) {
      row.check = false;
      commit();
      toast('تم اعتماد مطابقة الوجه والظهر بعد المراجعة', 'ok');
    }
    return;
  }
  const b = e.target.closest('button');
  if (!b) return;

  const { act, side, id, move, swap, dup, removeRow, copyDelta } = b.dataset;
  const r = rowById(id || swap || dup || removeRow);
  if (!r) return;

  if (act === 'right') return rotateSlot(r, side, 90);
  if (act === 'left') return rotateSlot(r, side, -90);
  if (act === 'crop') return cropper.openCrop(r, side, layout.getSizeMm(r));
  if (act === 'split') return splitSlot(r, side);
  if (act === 'card-adjust') return openCardAdjustModal(r, side);
  if (act === 'save-card') {
    if (r[side]) {
      await layout.downloadSingleCard(r[side], state.adjust, `sahl-${r.type || 'card'}-${side}.png`);
      toast('تم تنزيل البطاقة بصيغة PNG', 'ok');
    }
    return;
  }
  if (act === 'delete') r[side] = null;

  if (copyDelta) {
    r.copies = Math.max(1, Math.min(20, (r.copies || 1) + Number(copyDelta)));
  }
  if (swap) {
    [r.front, r.back] = [r.back, r.front];
    r.check = false;
  }
  if (dup) {
    const idx = state.rows.indexOf(r);
    const copy = JSON.parse(JSON.stringify(r));
    copy.id = uid();
    state.rows.splice(idx + 1, 0, copy);
    toast('تم نسخ السطر بنجاح', 'ok');
  }
  if (removeRow) {
    state.rows = state.rows.filter(x => x !== r);
    if (!state.rows.length) showWorkspace(false);
  }
  if (move) {
    const i = state.rows.indexOf(r);
    const j = move === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < state.rows.length) {
      [state.rows[i], state.rows[j]] = [state.rows[j], state.rows[i]];
    }
  }
  commit();
});

$('rows').addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const empty = e.target.closest('[data-empty]');
  if (!empty) return;
  e.preventDefault();
  const [id, side] = empty.dataset.slot.split(':');
  pickFile(false, f => f[0] && fillSlot(rowById(id), side, f[0]));
});

$('rows').addEventListener('change', e => {
  if (e.target.dataset.label) pushHistory();
  if (e.target.dataset.type) {
    const r = rowById(e.target.dataset.type);
    if (r) { r.type = e.target.value; commit(); }
  }
  if (e.target.dataset.sizeSel) {
    const r = rowById(e.target.dataset.sizeSel);
    if (r) { r.size = e.target.value; commit(); }
  }
  if (e.target.dataset.customW) {
    const r = rowById(e.target.dataset.customW);
    if (r) { r.customW = Math.max(25, Math.min(190, Number(e.target.value) || 85.6)); commit(); }
  }
  if (e.target.dataset.customH) {
    const r = rowById(e.target.dataset.customH);
    if (r) { r.customH = Math.max(25, Math.min(265, Number(e.target.value) || 54)); commit(); }
  }
});

$('rows').addEventListener('input', e => {
  if (e.target.dataset.label) {
    const r = rowById(e.target.dataset.label);
    if (r) {
      r.label = e.target.value;
      persist();
      if (state.showLabels) {
        const label = r.label.trim() || r.type || '';
        document.querySelectorAll('#preview [data-label-row]').forEach(el => {
          if (el.dataset.labelRow === r.id) el.textContent = label;
        });
      }
    }
  }
});

$('warningText').addEventListener('click', e => {
  const chip = e.target.closest('[data-jump]');
  if (!chip) return;
  const slotEl = document.querySelector(`[data-slot="${chip.dataset.jump}"]`);
  if (slotEl) {
    slotEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    slotEl.classList.add('slot-flash');
    setTimeout(() => slotEl.classList.remove('slot-flash'), 1300);
  }
});

$('smartTips').addEventListener('click', e => {
  const button = e.target.closest('[data-smart-jump]');
  if (!button) return;
  const slotEl = document.querySelector(`[data-slot="${button.dataset.smartJump}"]`);
  if (slotEl) {
    slotEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    slotEl.classList.add('slot-flash');
    setTimeout(() => slotEl.classList.remove('slot-flash'), 1300);
  }
});

$('smartAutoBtn').onclick = () => {
  const preset = cv.PRESETS.auto;
  state.adjust = {
    mode: 'auto',
    brightness: preset.brightness,
    contrast: preset.contrast,
    sharpness: preset.sharpness
  };
  commit();
  toast('تم تطبيق التحسين الذكي على الصور', 'ok');
};

/* ===== إجراءات مجمعة وتخصيص المشروع ===== */
if ($('projectNameInput')) {
  $('projectNameInput').oninput = e => {
    state.projectName = e.target.value;
    persist();
  };
  $('projectNameInput').onchange = () => pushHistory();
}

if ($('swapAllBtn')) {
  $('swapAllBtn').onclick = () => {
    if (!state.rows.length) return;
    state.rows.forEach(r => {
      [r.front, r.back] = [r.back, r.front];
      r.check = false;
    });
    commit();
    toast('تم تبديل الوجه والظهر لجميع البطاقات', 'ok');
  };
}

if ($('cleanEmptyBtn')) {
  $('cleanEmptyBtn').onclick = () => {
    const before = state.rows.length;
    state.rows = state.rows.filter(r => r.front || r.back);
    const removed = before - state.rows.length;
    if (!removed) return toast('لا توجد أسطر فارغة لحذفها');
    if (!state.rows.length) showWorkspace(false);
    commit();
    toast(`تم حذف ${removed === 1 ? 'سطر فارغ واحد' : `${removed} أسطر فارغة`}`, 'ok');
  };
}

/* ===== السحب والإفلات (ملفات + شاشة إفلات + تبديل خانات + إعادة ترتيب أسطر) ===== */
let draggedRowId = null;
let dragDepth = 0;

function hasExternalFiles(e) {
  return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
}

document.addEventListener('dragenter', e => {
  if (hasExternalFiles(e)) {
    dragDepth++;
    $('globalDropOverlay').classList.remove('hidden');
  }
});

document.addEventListener('dragleave', e => {
  if (hasExternalFiles(e)) {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $('globalDropOverlay').classList.add('hidden');
  }
});

$('rows').addEventListener('dragstart', e => {
  const rowHandle = e.target.closest('[data-row-drag]');
  if (rowHandle) {
    draggedRowId = rowHandle.dataset.rowDrag;
    e.dataTransfer.setData('text/plain', `row:${draggedRowId}`);
    const card = rowHandle.closest('.row-card');
    if (card) card.classList.add('row-dragging');
    return;
  }
  const slotEl = e.target.closest('[data-slot]');
  if (slotEl) {
    draggedRowId = null;
    e.dataTransfer.setData('text/plain', `slot:${slotEl.dataset.slot}`);
    document.body.classList.add('dragging');
  }
});

['dragend', 'drop'].forEach(evt => {
  document.addEventListener(evt, () => {
    dragDepth = 0;
    $('globalDropOverlay').classList.add('hidden');
    document.body.classList.remove('dragging');
    document.querySelectorAll('.row-dragging,.row-drop-target,.slot-drop-hover').forEach(el => {
      el.classList.remove('row-dragging', 'row-drop-target', 'slot-drop-hover');
    });
  });
});

document.addEventListener('dragover', e => {
  e.preventDefault();
  document.querySelectorAll('.row-drop-target,.slot-drop-hover').forEach(el => {
    el.classList.remove('row-drop-target', 'slot-drop-hover');
  });
  if (draggedRowId) {
    const targetCard = e.target.closest && e.target.closest('.row-card');
    if (targetCard && targetCard.dataset.rowId !== draggedRowId) {
      targetCard.classList.add('row-drop-target');
    }
  } else {
    const targetSlot = e.target.closest && e.target.closest('[data-slot]');
    if (targetSlot) targetSlot.classList.add('slot-drop-hover');
  }
});

document.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('globalDropOverlay').classList.add('hidden');
  const files = e.dataTransfer.files;
  const targetSlot = e.target.closest && e.target.closest('[data-slot]');
  if (files && files.length) {
    if (targetSlot && files.length === 1) {
      const [id, side] = targetSlot.dataset.slot.split(':');
      fillSlot(rowById(id), side, files[0]);
    } else {
      importFiles(files);
    }
    return;
  }

  const payload = e.dataTransfer.getData('text/plain') || '';
  if (payload.startsWith('row:')) {
    const fromId = payload.slice(4);
    const targetCard = e.target.closest && e.target.closest('.row-card');
    if (targetCard && targetCard.dataset.rowId !== fromId) {
      const fromIdx = state.rows.findIndex(r => r.id === fromId);
      const toIdx = state.rows.findIndex(r => r.id === targetCard.dataset.rowId);
      if (fromIdx >= 0 && toIdx >= 0) {
        const [moved] = state.rows.splice(fromIdx, 1);
        state.rows.splice(toIdx, 0, moved);
        commit();
      }
    }
    draggedRowId = null;
    return;
  }

  if (payload.startsWith('slot:') && targetSlot) {
    const [a, as] = payload.slice(5).split(':');
    const [b, bs] = targetSlot.dataset.slot.split(':');
    const from = rowById(a);
    const to = rowById(b);
    if (from && to && from[as] && (from !== to || as !== bs)) {
      [from[as], to[bs]] = [to[bs], from[as]];
      commit();
    }
  }
});

/* ===== منطقة الرفع ولصق الحافظة ===== */
const zone = $('dropZone');
['dragenter', 'dragover'].forEach(n => zone.addEventListener(n, e => { e.preventDefault(); zone.classList.add('drag'); }));
['dragleave', 'drop'].forEach(n => zone.addEventListener(n, () => zone.classList.remove('drag')));

for (const id of ['fileInput', 'moreFiles', 'cameraInput', 'moreCamera']) {
  $(id).onchange = e => {
    if (e.target.files.length) importFiles(e.target.files);
    e.target.value = '';
  };
}

document.addEventListener('paste', e => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    importFiles(files);
  }
});

/* ===== إعدادات الطباعة والتحسين والعلامة المائية ===== */
$('addRow').onclick = () => { newRow(); commit(); };
$('addRowTop').onclick = () => { newRow(); commit(); };
$('modeSingle').onclick = () => { state.mode = 'single'; commit(); };
$('modePack').onclick = () => { state.mode = 'pack'; commit(); };
$('modeDuplex1').onclick = () => { state.mode = 'duplex1'; commit(); };
$('modeDuplex2').onclick = () => { state.mode = 'duplex2'; commit(); };

document.querySelectorAll('[data-flip]').forEach(btn => {
  btn.onclick = () => {
    state.duplexFlip = btn.dataset.flip === 'short' ? 'short' : 'long';
    commit();
  };
});

document.querySelectorAll('[data-filter]').forEach(btn => {
  btn.onclick = () => {
    const mode = btn.dataset.filter;
    const preset = cv.PRESETS[mode] || cv.PRESETS.none;
    state.adjust = {
      mode,
      brightness: preset.brightness,
      contrast: preset.contrast,
      sharpness: preset.sharpness
    };
    commit();
  };
});

document.querySelectorAll('[data-dpi]').forEach(btn => {
  btn.onclick = () => {
    state.dpi = Number(btn.dataset.dpi) === 300 ? 300 : 200;
    commit();
    toast(`تم ضبط دقة التصدير على ${state.dpi} DPI`, 'ok');
  };
});

$('adjBrightness').oninput = e => {
  state.adjust.brightness = Number(e.target.value);
  $('adjBrightnessVal').textContent = state.adjust.brightness;
  scheduleLiveAdjustRender();
};
$('adjBrightness').onchange = () => commit();

$('adjContrast').oninput = e => {
  state.adjust.contrast = Number(e.target.value);
  $('adjContrastVal').textContent = state.adjust.contrast;
  scheduleLiveAdjustRender();
};
$('adjContrast').onchange = () => commit();

$('adjSharpness').oninput = e => {
  state.adjust.sharpness = Number(e.target.value);
  $('adjSharpnessVal').textContent = state.adjust.sharpness;
  scheduleLiveAdjustRender();
};
$('adjSharpness').onchange = () => commit();

$('resetAdjustBtn').onclick = () => {
  state.adjust = { ...DEFAULT_ADJUST };
  commit();
};

$('cutMarks').onchange = e => { state.cutMarks = e.target.checked; commit(); };
$('cardBorder').onchange = e => { state.cardBorder = e.target.checked; commit(); };
$('showLabels').onchange = e => { state.showLabels = e.target.checked; commit(); };
if ($('roundedCorners')) $('roundedCorners').onchange = e => { state.roundedCorners = e.target.checked; commit(); };
if ($('cardFitCover')) $('cardFitCover').onchange = e => { state.cardFit = e.target.checked ? 'cover' : 'contain'; commit(); };

if ($('watermarkToggle')) {
  $('watermarkToggle').onchange = e => {
    state.watermark.enabled = e.target.checked;
    commit();
  };
}
if ($('watermarkText')) {
  $('watermarkText').oninput = e => {
    state.watermark.text = e.target.value;
    scheduleLiveAdjustRender();
    persist();
  };
  $('watermarkText').onchange = () => commit();
}
if ($('watermarkOpacity')) {
  $('watermarkOpacity').oninput = e => {
    state.watermark.opacity = Number(e.target.value);
    $('watermarkOpacityVal').textContent = `${Math.round(state.watermark.opacity * 100)}%`;
    scheduleLiveAdjustRender();
  };
  $('watermarkOpacity').onchange = () => commit();
}
document.querySelectorAll('[data-wm-preset]').forEach(btn => {
  btn.onclick = () => {
    state.watermark.enabled = true;
    state.watermark.text = btn.dataset.wmPreset;
    if ($('watermarkText')) $('watermarkText').value = state.watermark.text;
    commit();
  };
});

$('offsetX').oninput = e => {
  state.offsetX = Number(e.target.value);
  $('offsetXVal').textContent = `${state.offsetX} مم`;
  scheduleLiveAdjustRender();
};
$('offsetX').onchange = () => commit();

$('offsetY').oninput = e => {
  state.offsetY = Number(e.target.value);
  $('offsetYVal').textContent = `${state.offsetY} مم`;
  scheduleLiveAdjustRender();
};
$('offsetY').onchange = () => commit();

$('resetCalibBtn').onclick = () => {
  state.offsetX = 0;
  state.offsetY = 0;
  commit();
};

if ($('calibTestBtn')) {
  $('calibTestBtn').onclick = async () => {
    setBusy('جارٍ تجهيز ورقة اختبار المعايرة…');
    try {
      await layout.printCalibrationSheet();
      setBusy('');
      window.print();
    } catch (e) {
      console.error(e);
      setBusy('');
      toast('تعذر طباعة ورقة اختبار المعايرة', 'err');
    }
  };
}

$('preview').addEventListener('click', e => {
  const wrap = e.target.closest('[data-zoom-page]');
  if (wrap) openZoomPage(Number(wrap.dataset.zoomPage));
});
$('preview').addEventListener('keydown', e => {
  const wrap = e.target.closest('[data-zoom-page]');
  if (wrap && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    openZoomPage(Number(wrap.dataset.zoomPage));
  }
});

/* ===== التصدير والطباعة ===== */
let preflightRunning = false;

function showPreflight(report, forOutput) {
  const dialog = $('preflightDialog');
  const list = $('preflightIssues');
  $('preflightSummary').textContent = report.issues.length
    ? `توجد ${report.issues.length} ملاحظات للمراجعة · ${pageWord(report.pages)}`
    : `لا توجد ملاحظات · ${report.images} صور · ${pageWord(report.pages)}`;
  list.replaceChildren();
  if (!report.issues.length) {
    const ok = document.createElement('p');
    ok.className = 'preflight-ok';
    ok.textContent = 'الصور والتوزيع جاهزان وفق الفحص الحالي.';
    list.appendChild(ok);
  }
  for (const issue of report.issues) {
    const item = document.createElement(issue.rowId ? 'button' : 'p');
    item.className = `preflight-issue ${issue.severity === 'error' ? 'is-error' : ''}`;
    item.textContent = issue.message;
    if (issue.rowId) {
      item.type = 'button';
      item.onclick = () => {
        dialog.close('review');
        const row = Array.from($('rows').querySelectorAll('[data-row-id]'))
          .find(el => el.dataset.rowId === issue.rowId);
        const target = issue.side && row
          ? Array.from(row.querySelectorAll('[data-slot]')).find(el => el.dataset.slot === `${issue.rowId}:${issue.side}`)
          : row;
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('preflight-flash');
          setTimeout(() => target.classList.remove('preflight-flash'), 1600);
        }
      };
    }
    list.appendChild(item);
  }
  $('continuePreflight').classList.toggle('hidden', !forOutput);
  $('continuePreflight').textContent = 'متابعة رغم الملاحظات';
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'continue'), { once: true });
    dialog.showModal();
  });
}

$('closePreflight').onclick = $('cancelPreflight').onclick = () => $('preflightDialog').close('cancel');
$('continuePreflight').onclick = () => $('preflightDialog').close('continue');

async function runPreflight(forOutput) {
  if (preflightRunning) return false;
  preflightRunning = true;
  try {
    await busyQueue;
    setBusy('جارٍ فحص جاهزية الطباعة…');
    const pages = layout.computeLayout(state);
    const report = await printCheck.analyze(state, layout.SIZE_PRESETS, async src => {
      const dims = await resolveImageDim(src);
      if (!dims) throw new Error('image');
      return dims;
    }, pages);
    setBusy('');
    if (forOutput && !report.issues.length) return true;
    return await showPreflight(report, forOutput);
  } catch (e) {
    console.error(e);
    toast('تعذر إكمال فحص الطباعة. حاول مرة أخرى.', 'err');
    return false;
  } finally {
    setBusy('');
    preflightRunning = false;
  }
}

$('preflightBtn').onclick = () => runPreflight(false);

function ensureHasCards() {
  const pages = layout.computeLayout(state);
  if (!pages.some(p => p.cards.length)) {
    toast('أضف صورة واحدة على الأقل قبل التصدير أو الطباعة', 'err');
    return false;
  }
  return true;
}

async function triggerPrint() {
  await busyQueue;
  if (!ensureHasCards()) return;
  if (!await runPreflight(true)) return;
  setBusy('جارٍ تجهيز صفحات A4 للطباعة…');
  try {
    await layout.printBuild(state);
    setBusy('');
    window.print();
  } catch (e) {
    console.error(e);
    setBusy('');
    toast('تعذر تجهيز الطباعة', 'err');
  }
}

$('printBtn').onclick = triggerPrint;

function wireExporter(id, libName, buildFn, defaultFilename, ext) {
  const btn = $(id);
  const origHtml = btn.innerHTML;
  btn.onclick = async () => {
    await busyQueue;
    if (!ensureHasCards()) return;
    if (!await runPreflight(true)) return;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner sm"></span><span>جارٍ الإنشاء…</span>`;
    try {
      if (libName) await libs.ensure(libName);
      const onProgress = (cur, total) => {
        btn.innerHTML = `<span class="spinner sm"></span><span>صفحة ${cur}/${total}</span>`;
      };
      const result = await buildFn(state, onProgress);
      if (Array.isArray(result)) {
        for (const item of result) layout.downloadBlob(item.blob, item.name);
        toast(`تم تنزيل ${result.length} ${result.length === 1 ? 'صورة' : 'صور'} A4 بدقة ${state.dpi} DPI`, 'ok');
      } else {
        const fname = ext
          ? `${layout.sanitizeFilename(state.projectName, defaultFilename.replace(/\.\w+$/, ''))}.${ext}`
          : defaultFilename;
        layout.downloadBlob(result, fname);
        toast('تم إنشاء وتنزيل الملف بنجاح', 'ok');
      }
    } catch (e) {
      console.error(e);
      toast(e.message || 'حدث خطأ أثناء إنشاء الملف. حاول مرة أخرى.', 'err');
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  };
}

wireExporter('pdfBtn', 'PDFLib', layout.buildPDF, 'sahl-documents.pdf', 'pdf');
wireExporter('wordBtn', 'docx', layout.buildWord, 'sahl-documents.docx', 'docx');
wireExporter('pngBtn', null, layout.buildPNGSheets, null, null);

/* ===== مشاريع .sahl والمثال التجريبي والتراجع/المحو ===== */
$('demoBtn').onclick = () => {
  busyQueue = busyQueue.then(async () => {
    setBusy('جارٍ إنشاء بطاقتين تجريبيتين وقصهما تلقائياً…');
    await new Promise(r => setTimeout(r, 40));
    try {
      const c = demo.createDemoCanvas();
      const cards = await cv.extractCards(c);
      if (cards.length === 2 && cards.every(card => !card.review)) {
        cards[0].side = 'front';
        cards[0].sideConfidence = 1;
        cards[0].sideReason = 'ترتيب المثال التجريبي المعروف';
        cards[1].side = 'back';
        cards[1].sideConfidence = 1;
        cards[1].sideReason = 'ترتيب المثال التجريبي المعروف';
      }
      placeCards(cards);
      if (state.rows.length) {
        state.rows[state.rows.length - 1].label = 'بطاقة نموذجية';
      }
      showWorkspace(true);
      commit();
      toast('تم إنشاء ومعالجة المثال التجريبي! جرّب أنماط الطباعة والمعاينة.', 'ok');
    } catch (e) {
      console.error(e);
      toast('تعذر إنشاء المثال التجريبي', 'err');
    } finally {
      setBusy('');
    }
  });
};

$('exportProjectBtn').onclick = () => {
  if (!state.rows.length) return toast('لا توجد بيانات لحفظها', 'err');
  storage.exportProjectFile(state);
  toast('تم تنزيل ملف المشروع (.sahl)', 'ok');
};

async function handleProjectImport(e) {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = await storage.importProjectFile(f);
    state.projectName = data.projectName || '';
    state.rows = data.rows || [];
    state.mode = data.mode || 'duplex1';
    state.duplexFlip = data.duplexFlip === 'short' ? 'short' : 'long';
    state.adjust = { ...DEFAULT_ADJUST, ...(data.adjust || {}) };
    state.cutMarks = !!data.cutMarks;
    state.cardBorder = !!data.cardBorder;
    state.showLabels = !!data.showLabels;
    state.cardFit = data.cardFit === 'cover' ? 'cover' : 'contain';
    state.roundedCorners = !!data.roundedCorners;
    state.watermark = { ...DEFAULT_WATERMARK, ...(data.watermark || {}) };
    state.offsetX = Number(data.offsetX) || 0;
    state.offsetY = Number(data.offsetY) || 0;
    state.dpi = data.dpi === 300 ? 300 : 200;
    showWorkspace(state.rows.length > 0);
    commit();
    toast('تم استيراد المشروع بنجاح', 'ok');
  } catch (err) {
    toast(err.message || 'تعذر قراءة ملف المشروع', 'err');
  }
}

$('importProjectInput').onchange = handleProjectImport;
$('importProjectSide').onchange = handleProjectImport;

async function clearAllData(title, msg) {
  const ok = await askConfirm(title, msg, 'نعم، احذف الكل');
  if (!ok) return;
  state.projectName = '';
  state.rows = [];
  state.offsetX = 0;
  state.offsetY = 0;
  state.adjust = { ...DEFAULT_ADJUST };
  state.watermark = { ...DEFAULT_WATERMARK };
  showWorkspace(false);
  commit();
  toast('تم مسح مساحة العمل والبيانات المحلية');
}

$('reset').onclick = () => clearAllData('البدء من جديد', 'هل تريد حذف جميع المستمسكات الحالية من مساحة العمل؟');
$('exitBtn').onclick = () => clearAllData('مسح والبدء من جديد', 'سيتم إغلاق مساحة العمل وحذف جميع صور المستمسكات المحفوظة على هذا المتصفح.');

$('undoBtn').onclick = undo;
$('redoBtn').onclick = redo;

/* ===== اختصارات لوحة المفاتيح ===== */
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    $('cropModal').classList.add('hidden');
    $('pageZoomModal').classList.add('hidden');
    $('helpModal').classList.add('hidden');
    if ($('cardAdjustModal')) $('cardAdjustModal').classList.add('hidden');
    closeConfirm(false);
    return;
  }
  if (!$('pageZoomModal').classList.contains('hidden')) {
    if (e.key === 'ArrowRight') { e.preventDefault(); openZoomPage(zoomPageIdx - 1); return; }
    if (e.key === 'ArrowLeft') { e.preventDefault(); openZoomPage(zoomPageIdx + 1); return; }
  }
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const key = e.key.toLowerCase();
  if (key === 'z' && !e.shiftKey) {
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag !== 'INPUT') {
      e.preventDefault();
      undo();
    }
  } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag !== 'INPUT') {
      e.preventDefault();
      redo();
    }
  } else if (key === 'p') {
    if (state.rows.length) {
      e.preventDefault();
      triggerPrint();
    }
  }
});

/* ===== التشغيل الأولي ===== */
(async () => {
  try {
    await storage.openDB();
    const saved = await storage.loadState();
    if (saved) {
      state.projectName = saved.projectName || '';
      state.rows = (saved.rows || []).map(r => ({
        ...r,
        type: r.type === 'هوية' ? 'بطاقة وطنية' : r.type === 'سكن' ? 'بطاقة سكن' : (r.type || 'بطاقة وطنية'),
        size: r.size || 'standard',
        customW: r.customW || 85.6,
        customH: r.customH || 54,
        label: r.label || '',
        copies: r.copies || 1
      }));
      state.mode = saved.mode || (saved.duplex === false ? 'single' : 'duplex1');
      state.duplexFlip = saved.duplexFlip === 'short' ? 'short' : 'long';
      state.adjust = saved.adjust ? { ...DEFAULT_ADJUST, ...saved.adjust } : (saved.enhance ? { ...cv.PRESETS.auto, mode: 'auto' } : { ...DEFAULT_ADJUST });
      state.cutMarks = !!saved.cutMarks;
      state.cardBorder = !!saved.cardBorder;
      state.showLabels = !!saved.showLabels;
      state.cardFit = saved.cardFit === 'cover' ? 'cover' : 'contain';
      state.roundedCorners = !!saved.roundedCorners;
      state.watermark = saved.watermark ? { ...DEFAULT_WATERMARK, ...saved.watermark } : { ...DEFAULT_WATERMARK };
      state.offsetX = Number(saved.offsetX) || 0;
      state.offsetY = Number(saved.offsetY) || 0;
      state.dpi = saved.dpi === 300 ? 300 : 200;
    }
    if (state.rows.length) showWorkspace(true);
    pushHistory();
    await render();
  } catch (e) {
    console.error(e);
    toast('التخزين المحلي غير متاح في هذا المتصفح.');
    pushHistory();
    render();
  }

  cv.loadCV().catch(() => {
    // Offline fallback already announced in engine badge
  });
})();
})();
