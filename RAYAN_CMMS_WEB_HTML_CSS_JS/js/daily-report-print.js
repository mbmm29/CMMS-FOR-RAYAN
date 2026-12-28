function escapeHtml(value) {
  const node = document.createElement('span');
  node.textContent = value == null || value === '' ? '—' : String(value);
  return node.innerHTML;
}

function clock(value) {
  return value ? String(value).slice(0, 5) : '—';
}

function reportDate(value) {
  const date = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return date || '—';
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

function reportParts(raw) {
  return String(raw || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line, index) => {
    const [description, number, quantity] = line.split('|').map((value) => value.trim());
    return `<tr><td class="lube-no">${index + 1}</td><td>${escapeHtml(description)}</td><td>${escapeHtml(number?.replace(/^No:\s*/i, ''))}</td><td>${escapeHtml(quantity?.replace(/^Qty:\s*/i, ''))}</td></tr>`;
  }).join('') || '<tr><td class="lube-no">1</td><td>—</td><td>—</td><td>—</td></tr>';
}

function activityRows(items, plants, lines) {
  const rows = items.map((item, index) => {
    const lineRecord = lines.find((row) => row.line_id === item.line_id);
    const line = item.line_name || lineRecord?.name || item.entered_line_number || lineRecord?.line_number || item.line_number;
    const plant = item.plant_name || plants.find((row) => row.plant_id === (item.plant_id || lineRecord?.plant_id))?.name || item.plant_id;
    const machine = `<div class="lube-machine"><input value="${escapeHtml(item.equipment_code || item.equipment_id)}" readonly><input value="${escapeHtml(item.equipment_name)}" readonly><span>${escapeHtml(plant)}</span><input value="${escapeHtml(line)}" readonly></div>`;
    const work = `<div class="daily-work"><input value="${escapeHtml(item.failure_reason)}" readonly><input value="${escapeHtml(item.action_taken)}" readonly></div>`;
    const downtime = item.downtime_h == null ? '—' : `${Number(item.downtime_h).toFixed(2)} h`;
    return `<tr><td class="lube-no">${index + 1}</td><td class="lube-machine-cell">${machine}</td><td>${escapeHtml(item.maintenance_type)}</td><td>${escapeHtml(item.work_order_number || item.wo_id || '—')}</td><td>${work}</td><td>${clock(item.downtime_start || item.maintenance_start)}</td><td>${clock(item.downtime_end || item.maintenance_end)}</td><td>${escapeHtml(downtime)}</td></tr>`;
  });
  const rowCount = Math.max(6, rows.length);
  while (rows.length < rowCount) {
    rows.push(`<tr class="report-empty-row"><td class="lube-no">${rows.length + 1}</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>`);
  }
  return rows.join('');
}

function reportMarkup(report, items, formNo, plantName, photos, plants, lines) {
  const technician = report.technician_name || report.technician_id;
  const total = items.reduce((sum, item) => sum + (Number(item.downtime_h) || 0), 0);
  const spareParts = items.find((item) => item.spare_parts)?.spare_parts || '';
  const date = reportDate(report.report_date);
  const activity = `<section class="report-activities"><h3 class="report-section-title">MAINTENANCE ACTIVITIES / الأعمال المنفذة</h3><table class="lube-table"><thead><tr><th>Seq.</th><th>Machine / Equipment</th><th>Type</th><th>Work Order</th><th>Repair Actions / إجراءات الصيانة</th><th>Start</th><th>End</th><th>Downtime</th></tr></thead><tbody id="daily-rows">${activityRows(items, plants, lines)}</tbody></table></section>`;
  const partsRows = reportParts(spareParts);
  const partCount = String(spareParts).split('\n').map((line) => line.trim()).filter(Boolean).length;
  const paddedParts = partsRows + Array.from({ length: Math.max(0, 3 - Math.max(1, partCount)) }, (_, index) => `<tr class="report-empty-row"><td class="lube-no">${Math.max(1, partCount) + index + 1}</td><td></td><td></td><td></td></tr>`).join('');
  const parts = `<section class="report-bottom-card"><h3 class="report-section-title">SPARE PARTS USED / قطع الغيار المستخدمة</h3><table class="lube-table"><thead><tr><th>No.</th><th>Part Description</th><th>Part No.</th><th>Qty</th></tr></thead><tbody>${paddedParts}</table></section>`;
  const notes = `<section class="report-bottom-card report-notes-card"><h3 class="report-section-title">GENERAL NOTES / الملاحظات العامة</h3><table class="lube-table report-note-table"><tbody><tr><td class="report-note-text">${escapeHtml(report.general_notes || '—')}</td></tr><tr><td class="report-note-total"><div><b>Total Downtime (TDT): ${total.toFixed(2)} hrs</b><b dir="rtl">إجمالي وقت التوقف: ${Math.floor(total)} ساعة و ${Math.round((total % 1) * 60)} دقيقة</b></div></td></tr></tbody></table></section>`;
  const bottom = `<div class="report-bottom-grid">${parts}${notes}</div>`;
  const signoff = `<div class="report-signatures"><div><span>TECHNICIAN'S NAME / اسم الفني</span><strong>${escapeHtml(technician)}</strong></div><div><span>APPROVED BY / المهندس المعتمد</span><strong>${escapeHtml(report.approved_by || '—')}</strong></div></div>`;
  const footer = `<footer class="report-footer"><span>RAYAN CMMS — Mechanical Maintenance Department | Form No.: ${escapeHtml(formNo)}</span><span>Page 1 of 1</span></footer>`;
  const shift = escapeHtml(report.shift || '—');
  return `<section class="daily-paper selected-report" data-report-kind="daily" data-report-id="${escapeHtml(report.report_id)}" data-report-date="${escapeHtml(String(report.report_date || '').slice(0, 10))}" data-report-shift="${escapeHtml(report.shift || '')}"><div class="individual-export no-print"><span>PDF: ${escapeHtml(String(report.report_date || '').slice(0, 10))} · ${escapeHtml(report.shift || 'Shift')}</span><button type="button" data-report-print>Download this report</button></div><header class="lube-head report-head"><img src="logo-rayan.png?v=4" alt="Rayan"><div class="report-head-title"><h2>DAILY MAINTENANCE REPORT</h2><p>تقرير الصيانة اليومي</p></div><dl><div><dt>Report No.:</dt><dd>${escapeHtml(report.report_id)}</dd></div><div><dt>Form No.:</dt><dd>${escapeHtml(formNo)}</dd></div><div><dt>Date:</dt><dd>${escapeHtml(date)}</dd></div></dl></header><div class="report-summary-strip"><div><span>SHIFT / الوردية</span><strong>${shift}</strong></div><div><span>TOTAL JOBS / إجمالي الأعمال</span><strong>${items.length} Activities</strong></div><div><span>TOTAL DOWNTIME (TDT)</span><strong>${total.toFixed(2)} (${Math.floor(total)} h ${Math.round((total % 1) * 60)} min)</strong></div><div><span>STATUS / الحالة</span><strong>${escapeHtml(report.status || '—')}</strong></div></div>${activity}${bottom}${signoff}${footer}${photos}</section>`;
}

function lubricationReportMarkup(report, formNo, plants) {
  const lines = report.lines || [];
  const rows = lines.map((line, index) => {
    const plantName = line.plant_name || plants.find(plant => plant.plant_id === line.plant_id)?.name || line.plant_id || '';
    return `<tr><td class="lube-no">${index + 1}</td><td><div class="lube-machine"><input value="${escapeHtml(line.equipment_code || '')}" readonly><input value="${escapeHtml(line.equipment_name || '')}" readonly><span>${escapeHtml(plantName)}</span></div></td><td>${escapeHtml(line.work_type || '—')}${line.work_order_id ? `<br><small>${escapeHtml(line.work_order_id)}</small>` : ''}</td><td>${escapeHtml(line.component || '—')}</td><td>${escapeHtml(line.quantity || '—')}</td><td>${escapeHtml(line.lubricant_name || '—')}</td><td>${escapeHtml(line.notes || '—')}</td></tr>`;
  }).join('') || '<tr><td class="lube-no">1</td><td colspan="6">—</td></tr>';
  const date = String(report.report_date || '').slice(0, 10);
  return `<section class="daily-paper lube-paper lube-sheet selected-report" data-report-kind="lubrication" data-report-id="${escapeHtml(report.report_id)}" data-report-date="${escapeHtml(date)}" data-report-shift="${escapeHtml(report.shift || '')}"><div class="individual-export no-print"><span>PDF: ${escapeHtml(date)} · ${escapeHtml(report.shift || 'Shift')}</span></div><header class="lube-head"><img src="logo-rayan.png?v=4" alt="Rayan"><div><h2>DAILY LUBRICATION REPORT</h2><p>Approved</p><small>Mechanical Maintenance Department</small></div><dl><div><dt>Form No.:</dt><dd>${escapeHtml(formNo)}</dd></div><div><dt>Report No.:</dt><dd>${escapeHtml(report.report_id)}</dd></div></dl></header><div class="lube-meta"><label><span>Shift</span><input value="${escapeHtml(report.shift || '')}" readonly></label><label><span>Technician's name</span><input value="${escapeHtml(report.technician_name || report.technician_id || '')}" readonly></label><label><span>Day</span><input value="${escapeHtml(report.day_name || '')}" readonly></label><label><span>Date</span><input value="${escapeHtml(date)}" readonly></label></div><table class="lube-table"><thead><tr><th>Seq.</th><th>Machine</th><th>Work type</th><th>Component</th><th>Qty</th><th>Oil or grease name</th><th>Remarks</th></tr></thead><tbody>${rows}</tbody></table><p class="lube-help">Approved by ${escapeHtml(report.approved_by || 'the system')}</p></section>`;
}

async function photoPages(reportId, photos) {
  const pages = [];
  for (const photo of photos) {
    const blob = await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}/photos/${photo.id}`, { blob: true });
    const sized = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = () => resolve({ url, width: image.naturalWidth || 1, height: image.naturalHeight || 1 });
      image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('The photo could not be read.')); };
      image.src = url;
    });
    pages.push(`<section class="report-photo-page${sized.width > sized.height ? ' landscape' : ''}"><img src="${sized.url}" alt=""></section>`);
  }
  return pages.join('');
}

async function loadPrintReport() {
  const query = new URLSearchParams(location.search);
  const reportIds = query.getAll('report').concat((query.get('reports') || '').split(',').filter(Boolean));
  const lubricationIds = query.getAll('lubrication_report').concat((query.get('lubrication_reports') || '').split(',').filter(Boolean));
  if (!reportIds.length && !lubricationIds.length) throw new Error('Report number is missing.');

  const [plants, forms, lines] = await Promise.all([apiRequest('/plants'), apiRequest('/form-numbers').catch(() => ({})), apiRequest('/lines').catch(() => [])]);
  const paper = document.getElementById('print-paper');
  const rendered = [];
  for (const reportId of reportIds) {
    const data = await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}`);
    const report = data.report;
    if (report.status !== 'Approved') throw new Error(`Report ${report.report_id} must be approved before export.`);
    const items = data.items || [];
    const plantId = report.plant_id || items[0]?.plant_id || '';
    const plantName = plants.find((plant) => plant.plant_id === plantId)?.name || plantId || '—';
    const photos = await photoPages(report.report_id, data.photos || []);
    rendered.push(reportMarkup(report, items, forms.daily || 'DR', plantName, photos, plants, lines));
  }
  for (const reportId of lubricationIds) {
    const report = await apiRequest(`/lubrication-reports/${encodeURIComponent(reportId)}`);
    if (report.status !== 'Approved') throw new Error(`Report ${report.report_id} must be approved before export.`);
    rendered.push(lubricationReportMarkup(report, forms.lubrication || 'PMF 17-05 rev.a', plants));
  }
  paper.classList.toggle('single-sheet', rendered.length === 1);
  paper.innerHTML = rendered.join('');
  const printMessage = document.getElementById('print-message');
  printMessage.textContent = rendered.length === 1
    ? `Approved report: ${reportIds[0] || lubricationIds[0]}`
    : `${rendered.length} separate reports · use each report's Download button`;
  const toolbarPrint = document.querySelector('.tool-bar button');
  if (toolbarPrint) toolbarPrint.hidden = rendered.length > 1;
  paper.querySelectorAll('[data-report-print]').forEach((button) => button.addEventListener('click', async () => {
    const section = button.closest('.selected-report');
    if (!section) return;
    const safePart = (value) => String(value || '').normalize('NFKD').replace(/[^\p{L}\p{N}-]+/gu, '-').replace(/^-+|-+$/g, '');
    const filename = `${safePart(section.dataset.reportDate)}-${safePart(section.dataset.reportShift) || 'Shift'}`;
    if (section.dataset.reportKind === 'daily') {
      const originalLabel = button.textContent;
      try {
        button.disabled = true;
        button.textContent = 'Preparing PDF…';
        const blob = await apiRequest(`/daily-reports/${encodeURIComponent(section.dataset.reportId)}/pdf`, { blob: true });
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = `${filename}.pdf`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
      } catch (error) {
        document.getElementById('print-message').textContent = error?.message || 'PDF export failed.';
      } finally {
        button.disabled = false;
        button.textContent = originalLabel;
      }
      return;
    }
    const originalTitle = document.title;
    document.title = filename;
    document.body.classList.add('print-only-selected');
    section.classList.add('print-target');
    const cleanup = () => {
      document.body.classList.remove('print-only-selected');
      section.classList.remove('print-target');
      document.title = originalTitle;
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
    setTimeout(cleanup, 60000);
  }));
  if (query.get('autoprint') === '1' && rendered.length === 1) {
    await Promise.all([...paper.querySelectorAll('img')].map((image) => image.complete ? Promise.resolve() : new Promise((resolve) => {
      image.addEventListener('load', resolve, { once: true });
      image.addEventListener('error', resolve, { once: true });
      setTimeout(resolve, 2500);
    })));
    setTimeout(() => paper.querySelector('[data-report-print]')?.click(), 300);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  loadPrintReport().catch((error) => {
    document.getElementById('print-message').textContent = error.message;
  });
});
