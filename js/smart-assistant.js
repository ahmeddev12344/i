// Local, explainable guidance for preparing document photos for print.
((root, factory) => {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.Sahl = root.Sahl || {};
    root.Sahl.smartAssistant = api;
  }
})(typeof window !== 'undefined' ? window : null, () => {
  'use strict';

  function analyze(state, dimensions, sizes, printCheck) {
    const rows = state.rows || [];
    const duplex = state.mode === 'duplex1' || state.mode === 'duplex2';
    const missing = [];
    const review = [];
    const lowResolution = [];
    const pending = [];
    const emptyRows = [];
    const pairChecks = [];
    const uncertainSides = [];
    const placementConflicts = [];
    let images = 0;

    rows.forEach((row, index) => {
      if (row.pairPending) pending.push({ rowId: row.id, side: row.front ? 'back' : 'front', row: index + 1 });
      if (!row.front && !row.back) emptyRows.push({ rowId: row.id, side: 'front', row: index + 1 });
      if (row.check) pairChecks.push({ rowId: row.id, side: row.front ? 'front' : row.back ? 'back' : 'front', row: index + 1 });
      if (duplex) {
        if (!row.front) missing.push({ rowId: row.id, side: 'front', row: index + 1 });
        if (!row.back) missing.push({ rowId: row.id, side: 'back', row: index + 1 });
      }

      for (const side of ['front', 'back']) {
        const item = row[side];
        if (!item) continue;
        images++;
        if (item.review) review.push({ rowId: row.id, side, row: index + 1 });
        if (!row.check && item.sideConfidence !== undefined && Number(item.sideConfidence) < 0.78) {
          uncertainSides.push({ rowId: row.id, side, row: index + 1 });
        }
        if (Number(item.sideConfidence) >= 0.78 && ['front', 'back'].includes(item.side) && item.side !== side) {
          placementConflicts.push({ rowId: row.id, side, row: index + 1 });
        }
        const imageSize = dimensions && dimensions.get(item.src);
        if (!imageSize) continue;
        const custom = row.size === 'custom';
        const preset = sizes[row.size] || sizes.standard || { w: 85.6, h: 54 };
        const rawW = Number(row.customW), rawH = Number(row.customH);
        const box = custom ? {
          w: Number.isFinite(rawW) && rawW > 0 ? Math.max(25, Math.min(190, rawW)) : 85.6,
          h: Number.isFinite(rawH) && rawH > 0 ? Math.max(25, Math.min(265, rawH)) : 54
        } : preset;
        const dpi = printCheck.effectiveDpi(item, imageSize, box);
        const threshold = (state.dpi === 300 ? 300 : 200) * 0.8;
        if (dpi !== null && dpi < threshold) lowResolution.push({ rowId: row.id, side, row: index + 1, dpi });
      }
    });

    const recommendations = [];
    if (emptyRows.length) {
      recommendations.push({
        kind: 'warn',
        text: `هناك ${emptyRows.length} سطر فارغ لن يظهر في الطباعة. أضف صورة أو احذف السطر.`,
        target: emptyRows[0]
      });
    }
    if (pending.length) {
      const target = pending[0];
      recommendations.push({
        kind: 'warn',
        text: `هناك ${pending.length} سطر بانتظار الجهة الأخرى. أكمل رفع الصور المقترنة قبل الطباعة.`,
        target
      });
    }
    if (missing.length) {
      recommendations.push({
        kind: 'warn',
        text: `وضع الوجهين يحتاج إلى ${missing.length} خانة إضافية. أضف الصور الناقصة أو راجع نمط الطباعة.`,
        target: missing[0]
      });
    }
    if (review.length) {
      recommendations.push({
        kind: 'warn',
        text: `تحقق من حدود القص في ${review.length} صورة قبل اعتمادها.`,
        target: review[0]
      });
    }
    if (pairChecks.length) {
      recommendations.push({
        kind: 'warn',
        text: `تأكد من ترتيب الوجه والظهر في ${pairChecks.length} سطر قبل الطباعة.`,
        target: pairChecks[0]
      });
    } else if (placementConflicts.length) {
      recommendations.push({
        kind: 'warn',
        text: `تصنيف الوجه/الظهر لا يطابق خانة ${placementConflicts.length} صورة. راجعها أو بدّل ترتيب الزوج.`,
        target: placementConflicts[0]
      });
    } else if (uncertainSides.length) {
      recommendations.push({
        kind: 'warn',
        text: `لم يحسم التحليل المحلي جهة ${uncertainSides.length} صورة. راجع الوجه والظهر يدويًا قبل الطباعة.`,
        target: uncertainSides[0]
      });
    }
    if (lowResolution.length) {
      recommendations.push({
        kind: 'warn',
        text: `دقة ${lowResolution.length} صورة أقل من المطلوب عند المقاس الحالي (الأدنى ${lowResolution[0].dpi} DPI). جرّب صورة أصلية أكبر أو مقاسًا أصغر.`,
        target: lowResolution[0]
      });
    }
    if (!recommendations.length) {
      recommendations.push({
        kind: 'ok',
        text: images ? 'لا توجد ملاحظات واضحة على القص أو دقة الصور. يمكنك مراجعة المعاينة ثم الطباعة.' : 'أضف الصور ليحلل المساعد القص والدقة والإعدادات.'
      });
    }

    return {
      images,
      missingCount: missing.length,
      reviewCount: review.length,
      lowResolutionCount: lowResolution.length,
      sideReviewCount: uncertainSides.length,
      recommendations
    };
  }

  return { analyze };
});
