(() => {
  'use strict';

  const MODEL = 'onnx-community/grounding-dino-tiny-ONNX';
  const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
  const LABELS = [
    'identity card',
    'front side of an identity card with a portrait photo',
    'back side of an identity card with a barcode or machine readable zone',
    'plastic identification card'
  ];
  let detector = null;
  let loading = null;
  let pipelineLib = null;
  let status = { stage: 'idle', message: 'النموذج اختياري (~230 MB)؛ تبقى الصور على هذا الجهاز', progress: null };

  function isEnabled() {
    try { return localStorage.getItem('sahl-ai-card-detection') === 'on'; } catch (e) { return false; }
  }

  function emit(stage, message, progress = null) {
    status = { stage, message, progress };
    window.dispatchEvent(new CustomEvent('sahl:ai-status', { detail: { ...status, enabled: isEnabled() } }));
  }

  function setEnabled(enabled) {
    try { localStorage.setItem('sahl-ai-card-detection', enabled ? 'on' : 'off'); } catch (e) {}
    emit(enabled ? 'enabled' : 'disabled', enabled ? 'سيعمل كشف AI عند رفع الصورة' : 'القص المحلي يعمل؛ كشف AI متوقف');
  }

  function reportProgress(info) {
    if (!info || typeof info !== 'object') return;
    const total = Number(info.total), loaded = Number(info.loaded);
    const percent = total > 0 && Number.isFinite(loaded) ? Math.max(0, Math.min(100, Math.round(loaded * 100 / total))) : null;
    const file = String(info.file || '');
    const downloading = /download|progress/i.test(String(info.status || '')) || percent !== null;
    emit(downloading ? 'downloading' : 'loading', downloading
      ? `تنزيل نموذج البطاقات${percent === null ? '…' : ` · ${percent}%`}`
      : (file ? `تهيئة ${file}` : 'تهيئة نموذج البطاقات…'), percent);
  }

  async function getPipelineLibrary() {
    if (!pipelineLib) {
      pipelineLib = import(CDN).catch(error => {
        pipelineLib = null;
        throw error;
      });
    }
    return pipelineLib;
  }

  async function initialize() {
    if (detector) return detector;
    if (loading) return loading;
    if (!isEnabled()) throw new Error('فعّل كشف AI أولاً.');
    loading = (async () => {
      emit('loading', 'تحميل محرك ONNX داخل المتصفح…');
      const { pipeline, env } = await getPipelineLibrary();
      env.allowRemoteModels = true;
      env.allowLocalModels = false;
      if (env.backends?.onnx?.wasm) {
        env.backends.onnx.wasm.numThreads = Math.max(1, Math.min(4, Number(navigator.hardwareConcurrency) || 2));
      }

      const attempts = [];
      if (navigator.gpu) attempts.push({ device: 'webgpu', dtype: 'q4' });
      attempts.push({ device: 'wasm', dtype: 'int8' });
      let lastError;
      for (const options of attempts) {
        try {
          emit('loading', options.device === 'webgpu' ? 'تشغيل نموذج البطاقات على WebGPU…' : 'تشغيل النموذج على WASM…');
          detector = await pipeline('zero-shot-object-detection', MODEL, {
            ...options,
            progress_callback: reportProgress
          });
          emit('ready', options.device === 'webgpu' ? 'كشف AI جاهز · WebGPU' : 'كشف AI جاهز · WASM');
          return detector;
        } catch (error) {
          lastError = error;
          detector = null;
          if (options.device === 'webgpu') emit('loading', 'تعذر WebGPU؛ جارٍ التحويل إلى WASM…');
        }
      }
      throw lastError || new Error('تعذر تهيئة نموذج كشف البطاقات.');
    })().catch(error => {
      emit('error', `تعذر تحميل نموذج AI: ${error?.message || 'تحقق من الاتصال'}`);
      throw error;
    }).finally(() => { loading = null; });
    return loading;
  }

  function createInputCanvas(canvas) {
    const scale = Math.min(1, 1600 / Math.max(canvas.width, canvas.height));
    if (scale === 1) return { canvas, scale };
    const resized = document.createElement('canvas');
    resized.width = Math.max(1, Math.round(canvas.width * scale));
    resized.height = Math.max(1, Math.round(canvas.height * scale));
    resized.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0, resized.width, resized.height);
    return { canvas: resized, scale };
  }

  async function canvasUrl(canvas) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    return blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/jpeg', 0.9);
  }

  function iou(a, b) {
    const x1 = Math.max(a.xmin, b.xmin), y1 = Math.max(a.ymin, b.ymin);
    const x2 = Math.min(a.xmax, b.xmax), y2 = Math.min(a.ymax, b.ymax);
    const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const areaA = Math.max(0, a.xmax - a.xmin) * Math.max(0, a.ymax - a.ymin);
    const areaB = Math.max(0, b.xmax - b.xmin) * Math.max(0, b.ymax - b.ymin);
    return intersection / Math.max(1, areaA + areaB - intersection);
  }

  async function detect(canvas) {
    if (!isEnabled()) return [];
    const model = await initialize();
    emit('running', 'الذكاء الاصطناعي يحلل حدود البطاقات…');
    const input = createInputCanvas(canvas);
    const url = await canvasUrl(input.canvas);
    try {
      const output = await model(url, LABELS, { threshold: 0.28 });
      const width = input.canvas.width, height = input.canvas.height;
      const candidates = (Array.isArray(output) ? output : []).map(result => {
        const box = result.box || {};
        const x0 = Math.max(0, Math.min(width, Number(box.xmin)));
        const y0 = Math.max(0, Math.min(height, Number(box.ymin)));
        const x1 = Math.max(0, Math.min(width, Number(box.xmax)));
        const y1 = Math.max(0, Math.min(height, Number(box.ymax)));
        const w = x1 - x0, h = y1 - y0;
        const ratio = Math.max(w, h) / Math.max(1, Math.min(w, h));
        const coverage = (w * h) / Math.max(1, width * height);
        const label = String(result.label || '').toLowerCase();
        const side = /front side/.test(label) ? 'front' : /back side/.test(label) ? 'back' : 'unknown';
        return {
          box: { xmin: x0, ymin: y0, xmax: x1, ymax: y1 },
          score: Number(result.score) || 0,
          side,
          sideConfidence: side === 'unknown' ? 0 : Math.min(0.76, 0.48 + (Number(result.score) || 0) * 0.28),
          ratio,
          coverage
        };
      }).filter(item => item.box.xmax > item.box.xmin && item.box.ymax > item.box.ymin &&
        item.ratio >= 1.12 && item.ratio <= 2.2 && item.coverage >= 0.012 && item.coverage <= 0.9 &&
        // Avoid treating an A4 page as one giant card when the model matched "document".
        !(item.coverage > 0.38 && item.ratio <= 1.5));

      candidates.sort((a, b) => b.score - a.score);
      const unique = [];
      for (const item of candidates) {
        if (unique.some(existing => iou(item.box, existing.box) > 0.42)) continue;
        unique.push(item);
      }
      emit('ready', `كشف AI جاهز · ${unique.length} بطاقة`);
      return unique.map(item => {
        const padX = (item.box.xmax - item.box.xmin) * 0.012;
        const padY = (item.box.ymax - item.box.ymin) * 0.012;
        const x0 = Math.max(0, item.box.xmin - padX) / input.scale;
        const x1 = Math.min(width, item.box.xmax + padX) / input.scale;
        const y0 = Math.max(0, item.box.ymin - padY) / input.scale;
        const y1 = Math.min(height, item.box.ymax + padY) / input.scale;
        return {
          quad: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }],
          aiScore: item.score,
          side: item.side,
          sideConfidence: item.sideConfidence
        };
      });
    } finally {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
    }
  }

  window.Sahl = window.Sahl || {};
  window.Sahl.aiCardDetector = { isEnabled, setEnabled, initialize, detect, getStatus: () => ({ ...status }) };
})();
