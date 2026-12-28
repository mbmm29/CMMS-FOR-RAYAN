const LIVE_PAGES = new Set(['dashboard', 'work-orders', 'pm-schedule', 'work-schedule', 'plants', 'new-equipment', 'equipment', 'sop', 'machine-records', 'lubrication', 'daily-reports', 'motor-condition', 'iso', 'spare-parts', 'orders']);
const DEFAULT_TAB = {
  dashboard: 'All',
  'work-orders': 'All Work Orders',
  'pm-schedule': 'Annual plan',
  'work-schedule': 'Week',
  plants: 'All Plants',
  'new-equipment': 'Pending',
  equipment: 'All Equipment',
  sop: 'All SOPs',
  'machine-records': 'All',
  lubrication: 'Report',
  'daily-reports': 'My Reports',
  'motor-condition': 'Sheet',
  iso: 'All',
  'spare-parts': 'All parts',
  orders: 'All orders',
};
const shellRender = render;
const ui = { page: 'dashboard', tab: 'All', rowKey: '', mode: 'view', plantId: '', plantIds: [], lineId: '', sectionId: '', equipmentId: '', sopCategory: '', equipmentQuery: '', workOrderQuery: '', spareEquipment: '', spareQuery: '', technicianId: '', dateFrom: '', dateTo: '', annualPlant: '', annualYear: new Date().getFullYear(), annualItems: [], annualWeek: '', annualCopy: null, weekTasks: [], scheduleWeek: '', lubeId: '', dailyId: '', dailyFilter: '', spareOrderId: '' };
const ANNUAL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_MAINTENANCE_TYPES = ['Preventive', 'Corrective', 'Emergency', 'Routine', 'Inspection', 'Lubrication', 'Motor condition'];
let store = null;
let isoForms = null;
let paintToken = 0;
const FORM_DEFAULTS = {
  daily: 'DR',
  job_order: 'PMF 17-04',
  lubrication: 'PMF 17-05 rev.a',
  motor: 'PMF 25-6',
  equipment_log: '',
  annual_plan: '',
};
function formNo(key) {
  const value = isoForms && Object.prototype.hasOwnProperty.call(isoForms, key) ? isoForms[key] : FORM_DEFAULTS[key];
  const normalized = String(value ?? '').trim();
  return normalized || FORM_DEFAULTS[key] || (key === 'daily' ? 'DR' : '');
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

const CRITICALITY_LEVELS = ['Critical', 'Very important', 'Important'];

function criticalityLabel(value) {
  return { A: 'Critical', B: 'Very important', C: 'Important' }[value] || value || '—';
}

function isCriticalAsset(item) {
  const level = criticalityLabel(item?.criticality);
  return level === 'Critical';
}

function liveBadge(text) {
  const value = text == null || text === '' ? '—' : String(text);
  let tone = 'blue';
  if (/Completed|Operational|Published|Good|Running|Closed|Active|Approved/i.test(value)) tone = 'green';
  else if (/Overdue|Out of|High|Rejected|Cancelled|^Critical$/i.test(value)) tone = 'red';
  else if (/Progress|Maintenance|Due|Medium|Upcoming|Returned|Submitted|Very important/i.test(value)) tone = 'orange';
  else if (/Draft|Approval|Hold|Inactive|Low/i.test(value)) tone = 'purple';
  return `<span class="badge ${tone}">${esc(t(value))}</span>`;
}

function fmtDate(value) {
  if (!value) return '—';
  const [year, month, day] = String(value).slice(0, 10).split('-');
  return day ? `${day}/${month}/${year}` : esc(value);
}

function todayStamp() {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  return now;
}

function dayDiff(value) {
  if (!value) return null;
  const due = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  return Math.round((due - todayStamp()) / 86400000);
}

function equipmentRowKey(item) {
  if (!item) return '';
  return `${item.plant_id || ''}::${item.line_id || ''}::${item.equipment_id || ''}`;
}

function parseEquipmentRowKey(key) {
  const parts = String(key || '').split('::');
  if (parts.length >= 3) {
    return { plant_id: parts[0], line_id: parts[1], equipment_id: parts.slice(2).join('::') };
  }
  return { plant_id: '', line_id: '', equipment_id: String(key || '') };
}

function equipmentScopeQuery(item) {
  const params = new URLSearchParams();
  if (item?.plant_id) params.set('plant_id', item.plant_id);
  if (item?.line_id) params.set('line_id', item.line_id);
  const text = params.toString();
  return text ? `?${text}` : '';
}

function equipmentApiPath(item, suffix = '') {
  const code = item?.equipment_id || '';
  return `/equipment/${encodeURIComponent(code)}${suffix}${equipmentScopeQuery(item)}`;
}

function equipmentPublicLinkApiPath(item) {
  const params = new URLSearchParams();
  if (item?.id != null) params.set('equipment_row_id', String(item.id));
  else {
    const query = new URLSearchParams(equipmentScopeQuery(item).replace(/^\?/, ''));
    query.forEach((value, key) => params.set(key, value));
  }
  const query = params.toString();
  return `${equipmentApiPath(item, '/public-link').split('?')[0]}${query ? `?${query}` : ''}`;
}

function matchEquipment(text) {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw || !store?.equipment) return null;
  const byId = store.equipment.filter((item) => String(item.equipment_id).toLowerCase() === raw);
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) {
    return byId.find((item) => item.plant_id === ui.plantId || item.plant_id === ui.annualPlant) || byId[0];
  }
  const labeled = store.equipment.find((item) => `${item.equipment_id} — ${item.name}`.toLowerCase() === raw || `${item.equipment_id} - ${item.name}`.toLowerCase() === raw);
  if (labeled) return labeled;
  const byName = store.equipment.filter((item) => String(item.name || '').trim().toLowerCase() === raw);
  return byName.length === 1 ? byName[0] : null;
}

function equipmentLineNumber(found) {
  if (!found?.line_id || !store?.lines) return '';
  const line = store.lines.find((row) => row.line_id === found.line_id);
  return line?.line_number != null && line.line_number !== '' ? String(line.line_number) : '';
}

function equipmentByCode(code) {
  const needle = String(code || '').trim().toLowerCase();
  if (!needle) return null;
  const rows = store.equipment.filter((item) => String(item.equipment_id).toLowerCase() === needle);
  return rows.find((item) => item.plant_id === ui.annualPlant) || rows[0] || null;
}

function openEquipmentPlantPicker(row, codeInput, nameInput, matches) {
  let dialog = document.getElementById('equipment-plant-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'equipment-plant-dialog';
    dialog.className = 'equipment-plant-dialog';
    document.body.append(dialog);
  }
  dialog.innerHTML = `<section class="equipment-plant-picker" role="document"><header><div><h2>${esc(t('Choose equipment plant'))}</h2><p>${esc(t('This equipment number exists at multiple plants. Select the correct plant and line to continue.'))}</p></div><button type="button" class="equipment-picker-close" aria-label="${esc(t('Close'))}">×</button></header><div class="equipment-picker-code">${esc(t('Equipment No.'))}: <b>${esc(codeInput.value.trim())}</b></div><div class="equipment-picker-options">${matches.map((equipment, index) => {
    const plant = store.plants.find((item) => item.plant_id === equipment.plant_id)?.name || equipment.plant_name || equipment.plant_id || t('Unknown plant');
    const lineNumber = equipmentLineNumber(equipment) || equipment.line_number;
    const line = lineNumber != null && lineNumber !== '' ? `${t('Line')} ${lineNumber}` : (equipment.line_name || t('Unknown line'));
    return `<button type="button" class="equipment-picker-option" data-equipment-option="${index}"><span>${esc(plant)}</span><small>${esc(line)}</small></button>`;
  }).join('')}</div></section>`;
  row.dataset.equipmentNeedsPlant = 'true';
  row.dataset.equipmentMatches = JSON.stringify(matches.map((item) => ({ equipment_id: item.equipment_id, plant_id: item.plant_id, line_id: item.line_id })));
  row.classList.add('equipment-plant-pending');
  dialog.querySelector('.equipment-picker-close')?.addEventListener('click', () => dialog.close());
  dialog.querySelectorAll('[data-equipment-option]').forEach((button) => button.addEventListener('click', () => {
    const equipment = matches[Number(button.dataset.equipmentOption)];
    if (!equipment) return;
    row.dataset.equipmentNeedsPlant = 'false';
    row.dataset.resolvedEquipmentId = equipment.equipment_id || '';
    row.dataset.resolvedPlantId = equipment.plant_id || '';
    row.classList.remove('equipment-plant-pending');
    nameInput.value = equipment.name || equipment.equipment_name || '';
    codeInput.value = equipment.equipment_id || codeInput.value;
    const plantSelect = row.querySelector('[data-field="plant"], [data-field="plant_id"]');
    if (plantSelect) {
      plantSelect.value = equipment.plant_id || '';
      plantSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const lineNumber = equipmentLineNumber(equipment) || equipment.line_number;
    const lineInput = row.querySelector('[data-field="line"]');
    if (lineInput && lineNumber != null && lineNumber !== '') {
      lineInput.dataset.resolved = '';
      lineInput.value = String(lineNumber);
      if (typeof applyDailyLine === 'function') applyDailyLine(row, lineNumber);
    }
    if (equipment.line_id) fillLubePlace(row, equipment.plant_id || '', equipment.line_id);
    dialog.close();
    screenNotice(`${t('Selected equipment')}: ${nameInput.value} · ${store.plants.find((item) => item.plant_id === equipment.plant_id)?.name || equipment.plant_name || equipment.plant_id} · ${lineNumber != null && lineNumber !== '' ? `${t('Line')} ${lineNumber}` : equipment.line_name || ''}`);
    row.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }));
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[data-equipment-option]')?.focus();
}

function bindEquipmentCode(codeInput, nameInput) {
  let timer = 0;
  const applyKnown = (found) => {
    if (!found) return false;
    const row = codeInput.closest('tr');
    if (row) {
      row.dataset.equipmentNeedsPlant = 'false';
      row.dataset.resolvedEquipmentId = found.equipment_id || '';
      row.dataset.resolvedPlantId = found.plant_id || '';
      row.classList.remove('equipment-plant-pending');
    }
    nameInput.value = found.name || found.equipment_name || '';
    if (found.equipment_id) codeInput.value = found.equipment_id;
    const lineInput = row?.querySelector('[data-field="line"]');
    const lineNumber = equipmentLineNumber(found);
    if (lineInput && lineNumber) {
      lineInput.dataset.resolved = '';
      lineInput.value = lineNumber;
    }
    if (row) {
      showDailyLineName(row);
      fillLubePlace(row, found.plant_id || '', found.line_id || '');
    }
    if (found.plant_id) {
      const rowPlant = row?.querySelector('[data-field="plant"]');
      if (rowPlant) rowPlant.value = found.plant_id;
    }
    return true;
  };
  const run = async () => {
    const code = codeInput.value.trim();
    if (!code) return;
    const row = codeInput.closest('tr');
    const localMatches = store.equipment.filter((item) => String(item.equipment_id).trim().toLowerCase() === code.toLowerCase());
    if (localMatches.length > 1) {
      const resolved = row?.dataset.resolvedEquipmentId && row?.dataset.resolvedPlantId
        ? localMatches.find((item) => item.equipment_id === row.dataset.resolvedEquipmentId && item.plant_id === row.dataset.resolvedPlantId)
        : null;
      if (resolved) { applyKnown(resolved); return; }
      openEquipmentPlantPicker(row, codeInput, nameInput, localMatches);
      return;
    }
    if (localMatches.length === 1 && applyKnown(localMatches[0])) return;
    try {
      const data = await apiRequest(`/equipment/lookup?code=${encodeURIComponent(code)}`);
      if (codeInput.value.trim().toLowerCase() !== code.toLowerCase()) return;
      const matches = data.matches || [];
      if (matches.length > 1) { openEquipmentPlantPicker(row, codeInput, nameInput, matches); return; }
      const match = matches[0];
      if (!match) return;
      const normalized = { ...match, name: match.name || match.equipment_name };
      applyKnown(normalized);
      if (!store.equipment.some((item) => item.equipment_id === match.equipment_id && item.plant_id === match.plant_id && item.line_id === match.line_id)) store.equipment.push(normalized);
    } catch (exception) {
      /* an unknown number keeps the name typed on the task */
    }
  };
  codeInput.addEventListener('input', () => {
    const row = codeInput.closest('tr');
    if (row) {
      const oldPlant = row.dataset.resolvedPlantId || '';
      const plantSelect = row.querySelector('[data-field="plant"], [data-field="plant_id"]');
      if (oldPlant && plantSelect?.value === oldPlant) {
        plantSelect.value = '';
        plantSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      row.dataset.equipmentNeedsPlant = 'false';
      row.dataset.resolvedEquipmentId = '';
      row.dataset.resolvedPlantId = '';
      row.classList.remove('equipment-plant-pending');
      const lineInput = row.querySelector('[data-field="line"]');
      if (lineInput) { lineInput.value = ''; delete lineInput.dataset.resolved; }
      if (row.dataset.lineNumber) delete row.dataset.lineNumber;
      row.dataset.lineId = '';
      nameInput.value = '';
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(run, 250);
  });
  codeInput.addEventListener('change', run);
}

function lubeLineOptions(plantId, selected = '') {
  const lines = (store.lines || []).filter((line) => !plantId || line.plant_id === plantId);
  return `<option value="">${esc(t(plantId ? 'Select line number' : 'Select a plant first'))}</option>${lines.map((line) => `<option value="${esc(line.line_id)}"${line.line_id === selected ? ' selected' : ''}>${esc(jobLineLabel(line))}</option>`).join('')}`;
}

function fillLubePlace(row, plantId = '', lineId = '') {
  const plantSelect = row?.querySelector('[data-field="plant_id"]');
  const lineSelect = row?.querySelector('[data-field="line_id"]');
  if (!plantSelect || !lineSelect) return;
  if (plantId) plantSelect.value = plantId;
  lineSelect.innerHTML = lubeLineOptions(plantSelect.value, lineId || lineSelect.value);
  if (lineId) lineSelect.value = lineId;
}

function lubeQtyUnit(workType) {
  if (workType === 'Oil change') return t('Litre');
  if (workType === 'Grease change') return t('Gram');
  return '';
}

function syncLubeQtyUnit(row) {
  const unit = row?.querySelector('[data-qty-unit]');
  if (!unit) return;
  unit.textContent = lubeQtyUnit(row.querySelector('[data-field="work_type"]')?.value);
}

function bindLubeRow(row) {
  const code = row.querySelector('[data-field="equipment_code"]');
  const name = row.querySelector('[data-field="equipment_name"]');
  if (code && name) bindEquipmentCode(code, name);
  const plantSelect = row.querySelector('[data-field="plant_id"]');
  const lineSelect = row.querySelector('[data-field="line_id"]');
  plantSelect?.addEventListener('change', () => {
    lineSelect.innerHTML = lubeLineOptions(plantSelect.value, '');
  });
  const codeMatches = store.equipment.filter((item) => String(item.equipment_id).trim().toLowerCase() === String(code?.value || '').trim().toLowerCase());
  const selectedPlant = plantSelect?.value || '';
  const scopedMatches = codeMatches.length > 1 ? codeMatches.filter((item) => item.plant_id === selectedPlant) : codeMatches;
  const found = scopedMatches.length === 1 ? scopedMatches[0] : (codeMatches.length ? null : matchEquipment(code?.value));
  if (found) fillLubePlace(row, found.plant_id || plantSelect?.value || '', found.line_id || lineSelect?.value || '');
  else if (plantSelect) lineSelect.innerHTML = lubeLineOptions(plantSelect.value, lineSelect.value);
  row.querySelector('[data-field="work_type"]')?.addEventListener('change', () => syncLubeQtyUnit(row));
  syncLubeQtyUnit(row);
}

function toast(message) {
  const node = document.getElementById('toast');
  node.textContent = message;
  node.classList.add('show');
  setTimeout(() => node.classList.remove('show'), 2800);
}

let screenNoticeTimer = 0;
function screenNotice(message, kind = 'ok') {
  let node = document.getElementById('screen-notice');
  if (!node) {
    node = document.createElement('div');
    node.id = 'screen-notice';
    node.setAttribute('role', 'status');
    document.body.appendChild(node);
  }
  node.textContent = message;
  node.classList.remove('has-action');
  node.querySelectorAll('.screen-notice-action').forEach((button) => button.remove());
  node.classList.toggle('error', kind === 'error');
  node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  node.classList.add('show');
  window.clearTimeout(screenNoticeTimer);
  screenNoticeTimer = window.setTimeout(() => {
    node.classList.remove('show');
    node.classList.remove('error');
  }, kind === 'error' ? 7000 : 4500);
}

function showReportAlert(message, formId = 'daily') {
  const text = t(message || '');
  const alert = document.getElementById(`${formId}-alert`);
  if (alert) {
    alert.hidden = !text;
    alert.textContent = text;
    if (text) {
      alert.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const paper = alert.closest('.lube-paper');
      if (paper) paper.scrollTop = 0;
    }
  }
  if (text) screenNotice(text, 'error');
}

function clearReportAlert(formId = 'daily') {
  const alert = document.getElementById(`${formId}-alert`);
  if (!alert) return;
  alert.hidden = true;
  alert.textContent = '';
}

function canMaintain() {
  const user = getSavedUser();
  return Boolean(user && (user.role === 'SYSTEM_DEVELOPER' || user.role === 'MAINTENANCE_ENGINEER'));
}

function isLubricationTechnician() {
  return getSavedUser()?.role === 'LUBRICATION_TECHNICIAN';
}

function canSeeMotor() {
  const role = getSavedUser()?.role;
  return role === 'SYSTEM_DEVELOPER' || role === 'MAINTENANCE_ENGINEER' || role === 'LUBRICATION_TECHNICIAN';
}

function isTechnician() {
  const role = getSavedUser()?.role;
  return role === 'TECHNICIAN' || role === 'LUBRICATION_TECHNICIAN';
}

function equipmentOf(code, plantId = '', lineId = '') {
  const rows = (store.equipment || []).filter((item) => item.equipment_id === code);
  if (!rows.length) return null;
  if (plantId) {
    const inPlant = rows.filter((item) => item.plant_id === plantId);
    if (lineId) {
      const onLine = inPlant.find((item) => item.line_id === lineId);
      if (onLine) return onLine;
    }
    if (inPlant.length) return inPlant[0];
  }
  return rows[0];
}

function technicianName(code) {
  return store.technicians.find((item) => item.technician_id === code)?.name || code || '—';
}

function assigneeIds(order) {
  const listed = Array.isArray(order?.assigned_technician_ids) ? order.assigned_technician_ids.filter(Boolean) : [];
  if (listed.length) return listed;
  return order?.assigned_technician_id ? [order.assigned_technician_id] : [];
}

function assigneeNames(order) {
  const states = new Map((order?.assignment_states || []).map((row) => [row.technician_id, row.response]));
  const names = assigneeIds(order).map((id) => {
    const name = technicianName(id);
    const response = states.get(id);
    return response && name !== '—' ? `${name} (${response})` : name;
  }).filter((name) => name && name !== '—');
  return names.length ? names.join(', ') : '—';
}

function acceptedTechnicianNames(order) {
  const accepted = (order?.assignment_states || [])
    .filter((row) => row.response === 'Accepted')
    .map((row) => technicianName(row.technician_id))
    .filter((name) => name && name !== '—');
  if (accepted.length) return accepted.join(', ');
  const fallbackId = order?.assigned_technician_id;
  if (fallbackId && !(order?.assignment_states || []).some((row) => row.response === 'Rejected' && row.technician_id === fallbackId)) {
    const name = technicianName(fallbackId);
    if (name && name !== '—') return name;
  }
  return '';
}

function myResponse(order) {
  const me = getSavedUser()?.technician_id;
  if (!me || !order || !assigneeIds(order).includes(me)) return '';
  return (order.assignment_states || []).find((row) => row.technician_id === me)?.response || 'Pending';
}

function workOrderNumberText(order) {
  if (order?.work_order_number) return order.work_order_number;
  return myResponse(order) === 'Accepted' ? t('Number issued after submission') : t('Pending acceptance');
}

function technicianChecks(selectedIds) {
  const chosen = new Set(selectedIds || []);
  const boxes = store.technicians.map((item) => `<label><input type="checkbox" name="assigned_technician_ids" value="${esc(item.technician_id)}"${chosen.has(item.technician_id) ? ' checked' : ''}> ${esc(item.name)}</label>`).join('');
  return `<div class="assignee-list">${boxes || `<span>${esc(t('No technicians'))}</span>`}</div>`;
}

function lineText(line) {
  if (!line) return '';
  if (line.line_number != null && line.line_number !== '') return `Line ${line.line_number}`;
  return line.name || line.line_id || '';
}

function lineSections(lineId) {
  return (store.sections || []).filter((section) => section.line_id === lineId).sort((a, b) => Number(a.sort_order) - Number(b.sort_order) || String(a.name).localeCompare(String(b.name)));
}

function sectionName(sectionId) {
  return (store.sections || []).find((section) => section.section_id === sectionId)?.name || '';
}

function sectionOptions(lineId, selected = '', emptyLabel = 'No section') {
  return `<option value="">${esc(t(emptyLabel))}</option>${lineSections(lineId).map((section) => `<option value="${esc(section.section_id)}"${section.section_id === selected ? ' selected' : ''}>${esc(section.name)}</option>`).join('')}`;
}

function placeOf(item) {
  if (!item) return '—';
  const plant = store.plants.find((row) => row.plant_id === item.plant_id)?.name || item.plant_id;
  const line = lineText(store.lines.find((row) => row.line_id === item.line_id));
  const section = sectionName(item.section_id);
  return [plant, line, section].filter(Boolean).join(' / ') || '—';
}

function equipmentText(row) {
  const code = row.equipment_id || row.manual_equipment_code;
  const known = equipmentOf(code);
  const name = known?.name || row.manual_equipment_name || row.equipment_name;
  if (!code && !name) return '—';
  return name ? `${name} (${code || 'manual'})` : code;
}

function equipmentMatchesQuery(item, query = ui.equipmentQuery) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  const fields = [
    item?.equipment_id,
    item?.name,
    item?.equipment_type,
    item?.category,
    item?.model,
    item?.serial_number,
  ];
  return fields.some((value) => String(value || '').toLowerCase().includes(needle));
}

function visibleEquipment(query = ui.equipmentQuery) {
  const plants = selectedPlantIds();
  return store.equipment.filter((item) => {
    if (plants.length && !plants.includes(item.plant_id)) return false;
    if (!plants.length && ui.plantId && item.plant_id !== ui.plantId) return false;
    if (ui.lineId && item.line_id !== ui.lineId) return false;
    if (ui.sectionId && item.section_id !== ui.sectionId) return false;
    if (ui.equipmentId && item.equipment_id !== ui.equipmentId) return false;
    if (!equipmentMatchesQuery(item, query)) return false;
    return true;
  });
}

function scoped(rows) {
  if (!(ui.plantIds || []).length && !ui.plantId && !ui.lineId && !ui.sectionId && !ui.equipmentId) return rows;
  const ids = new Set(visibleEquipment().map((item) => item.equipment_id));
  return rows.filter((row) => ids.has(row.equipment_id || row.manual_equipment_code));
}

function scopedWorkOrders(rows) {
  if (!(ui.plantIds || []).length && !ui.plantId && !ui.lineId && !ui.sectionId && !ui.equipmentId) return rows;
  const visibleIds = new Set(visibleEquipment('').map((item) => item.equipment_id));
  const plants = selectedPlantIds();
  return rows.filter((order) => {
    const code = order.equipment_id || order.manual_equipment_code;
    if (code && visibleIds.has(code)) return true;
    if (!order.manual_equipment_code || ui.equipmentId || ui.sectionId) return false;
    if (plants.length && !plants.includes(order.manual_plant_id)) return false;
    if (!plants.length && ui.plantId && order.manual_plant_id !== ui.plantId) return false;
    if (ui.lineId && order.manual_line_id !== ui.lineId) return false;
    return true;
  });
}

function closed(order) {
  return order.status === 'Closed' || order.status === 'Completed';
}

function overdue(order) {
  if (order.status === 'Overdue') return true;
  const diff = dayDiff(order.planned_date);
  return diff !== null && diff < 0 && !closed(order) && order.status !== 'Cancelled';
}

function workOrderSearchMatches(order, rawQuery = ui.workOrderQuery) {
  const query = String(rawQuery || '').trim().toLowerCase();
  if (!query) return true;
  const fields = [
    order?.work_order_id,
    order?.work_order_type,
    order?.equipment_id,
    order?.manual_equipment_code,
    equipmentText(order),
    order?.problem_description,
    order?.work_description,
    order?.failure_mode,
    order?.failure_cause,
    order?.priority,
    order?.status,
    assigneeNames(order),
    order?.planned_date,
    order?.request_date,
  ];
  return fields.some((value) => String(value || '').toLowerCase().includes(query));
}

function pmStatus(plan) {
  if (!plan.active) return 'Inactive';
  const diff = dayDiff(plan.next_due_date);
  if (diff === null) return 'Unscheduled';
  if (diff < 0) return 'Overdue';
  if (diff === 0) return 'Due Today';
  if (diff <= 7) return 'Due This Week';
  if (diff <= 31) return 'Due This Month';
  return 'Upcoming';
}

function numberText(value, digits = 0) {
  const amount = Number(value) || 0;
  return digits ? amount.toFixed(digits) : String(Math.round(amount));
}

function sum(rows, field) {
  return rows.reduce((total, row) => total + (Number(row[field]) || 0), 0);
}

async function loadStore() {
  const [plants, lines, sections, equipment, orders, plans, sops, records, technicians, pending, forms] = await Promise.all([
    apiRequest('/plants'),
    apiRequest('/lines'),
    apiRequest('/sections'),
    apiRequest('/equipment'),
    apiRequest('/work-orders'),
    apiRequest('/pm'),
    apiRequest('/sops'),
    apiRequest('/machine-records'),
    apiRequest('/technicians'),
    canMaintain() ? apiRequest('/pending-equipment') : Promise.resolve([]),
    apiRequest('/form-numbers'),
  ]);
  isoForms = forms;
  store = { plants, lines, sections, equipment, orders, plans, sops, records, technicians, pending };
}

function setHeader(page) {
  if (page !== 'work-schedule') ui.scheduleEditing = false;
  const spec = pages[page] || pages.dashboard;
  document.getElementById('page-title').textContent = t(page === 'daily-reports' && isTechnician() ? 'Technician Reports' : spec.title);
  const subtitle = page === 'equipment' && isTechnician()
    ? 'Browse equipment details in view-only mode.'
    : spec.sub;
  document.getElementById('page-subtitle').textContent = t(subtitle);
  const action = document.getElementById('primary-action');
  let downloadAllLogs = document.getElementById('download-all-machine-logs');
  if (!downloadAllLogs && action?.parentElement) {
    downloadAllLogs = document.createElement('button');
    downloadAllLogs.id = 'download-all-machine-logs';
    downloadAllLogs.type = 'button';
    downloadAllLogs.className = 'primary';
    downloadAllLogs.dataset.i18n = 'Download all files';
    downloadAllLogs.textContent = t('Download all files');
    downloadAllLogs.addEventListener('click', downloadAllMachineLogs);
    action.insertAdjacentElement('afterend', downloadAllLogs);
  }
  let downloadAllOrders = document.getElementById('download-all-work-orders');
  if (!downloadAllOrders && action?.parentElement) {
    downloadAllOrders = document.createElement('button');
    downloadAllOrders.id = 'download-all-work-orders';
    downloadAllOrders.type = 'button';
    downloadAllOrders.className = 'primary';
    downloadAllOrders.dataset.i18n = 'Download all files';
    downloadAllOrders.textContent = t('Download all files');
    downloadAllOrders.addEventListener('click', downloadAllWorkOrders);
    action.insertAdjacentElement('afterend', downloadAllOrders);
  }
  const draft = document.getElementById('draft-action');
  const importFile = document.getElementById('import-file-action');
  let printEquipmentQr = document.getElementById('print-all-equipment-qr');
  if (!printEquipmentQr && importFile?.parentElement) {
    printEquipmentQr = document.createElement('button');
    printEquipmentQr.id = 'print-all-equipment-qr';
    printEquipmentQr.type = 'button';
    printEquipmentQr.className = 'primary ghost';
    printEquipmentQr.dataset.i18n = 'Print all equipment barcodes';
    printEquipmentQr.textContent = t('Print all equipment barcodes');
    printEquipmentQr.addEventListener('click', printAllEquipmentQrLabels);
    importFile.insertAdjacentElement('afterend', printEquipmentQr);
  }
  if (draft) {
    draft.hidden = !(page === 'daily-reports' && isTechnician());
    draft.textContent = t('Save draft');
  }
  if (importFile) {
    importFile.hidden = !((page === 'spare-parts' || page === 'equipment') && canMaintain());
    importFile.textContent = t('Import file');
  }
  if (printEquipmentQr) {
    printEquipmentQr.hidden = page !== 'equipment' || !canMaintain();
    printEquipmentQr.disabled = false;
    printEquipmentQr.textContent = t('Print all equipment barcodes');
  }
  if (page === 'daily-reports' && isTechnician()) {
    action.hidden = false;
    action.textContent = t('Send report');
  } else if (page === 'lubrication' || page === 'motor-condition') {
    action.hidden = true;
  } else if (page === 'sop') {
    action.hidden = true;
  } else if (page === 'work-schedule' && canMaintain()) {
    action.hidden = !ui.scheduleEditing;
    action.textContent = t('Save schedule');
  } else if (isTechnician()) {
    action.hidden = true;
    action.textContent = t('+ Add Equipment');
  } else {
    action.hidden = false;
    action.textContent = t(page === 'machine-records' ? 'Export Excel' : spec.action);
  }
  if (downloadAllLogs) {
    downloadAllLogs.hidden = page !== 'machine-records' || isTechnician();
    downloadAllLogs.disabled = false;
    downloadAllLogs.textContent = t('Download all files');
  }
  if (downloadAllOrders) {
    downloadAllOrders.hidden = page !== 'work-orders' || (!canMaintain() && !isTechnician());
    downloadAllOrders.disabled = false;
    downloadAllOrders.textContent = t('Download all files');
  }
  document.querySelectorAll('.engineer-only').forEach((link) => {
    link.hidden = !canMaintain() && !(link.dataset.page === 'equipment' && isTechnician());
  });
  document.querySelectorAll('.motor-nav').forEach((link) => {
    link.hidden = !canSeeMotor();
  });
  document.querySelectorAll('.schedule-nav').forEach((link) => {
    link.hidden = !canMaintain() && !isTechnician();
  });
  document.querySelectorAll('.nav-link').forEach((link) => link.classList.toggle('active', link.dataset.page === page));
  if (location.hash !== `#${page}`) location.hash = page;
}

function dateLabel(dates) {
  const button = document.querySelector('.date-button span');
  if (!button) return;
  const valid = dates.filter(Boolean).map((value) => String(value).slice(0, 10)).sort();
  button.textContent = valid.length ? `${fmtDate(valid[0])} - ${fmtDate(valid[valid.length - 1])}` : t('No dated records');
}

function technicianAllowedPlantIds() {
  if (!isTechnician()) return null;
  const ids = getSavedUser()?.plant_ids;
  if (!Array.isArray(ids) || !ids.length) return null;
  return ids;
}

function openPlants(keepId = '') {
  const allowed = technicianAllowedPlantIds();
  return (store?.plants || []).filter((plant) => {
    const keep = keepId && plant.plant_id === keepId;
    if (plant.active === false && !keep) return false;
    if (allowed && !allowed.includes(plant.plant_id) && !keep) return false;
    return true;
  });
}

function currentFilters() {
  return {
    plantId: ui.plantId || '',
    lineId: ui.lineId || '',
    sectionId: ui.sectionId || '',
    equipmentId: ui.equipmentId || '',
  };
}

function selectedPlantIds() {
  const openIds = new Set((store.plants || []).filter((plant) => plant.active !== false).map((plant) => plant.plant_id));
  const chosen = (ui.plantIds || []).filter((id) => openIds.has(id));
  if (chosen.length !== (ui.plantIds || []).length) ui.plantIds = chosen;
  if (ui.plantId && !chosen.includes(ui.plantId)) {
    if (chosen.length === 1) ui.plantId = chosen[0];
    else if (!chosen.length) ui.plantId = '';
  }
  return chosen;
}

function syncPlantSelection(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  ui.plantIds = unique;
  ui.plantId = unique.length === 1 ? unique[0] : '';
}

function equipmentIdsWithSopFile() {
  const ids = new Set();
  (store?.sops || []).filter((sop) => /Published|Approved/i.test(sop.status || '') || sop.document_path)
    .forEach((sop) => (sop.equipment_ids || [sop.equipment_id]).filter(Boolean).forEach((id) => ids.add(id)));
  return ids;
}

function sopHasManual(manual) {
  const doc = manual?.document;
  if (!doc || typeof doc !== 'object') return false;
  return Boolean(
    manual.filename
    || doc.title
    || (doc.steps || []).length
    || (doc.safety || []).length
    || (doc.paragraphs || []).length
    || doc.document_no
    || doc.equipment_name,
  );
}

function filtersHtml(options = {}) {
  const multiPlant = Boolean(options.multiPlant);
  const sopOnly = Boolean(options.sopOnly);
  const equipmentQuery = options.equipmentQuery ?? ui.equipmentQuery;
  const openIds = new Set((store.plants || []).filter((plant) => plant.active !== false).map((plant) => plant.plant_id));
  const plants = selectedPlantIds();
  if (ui.plantId && !openIds.has(ui.plantId) && !plants.length) {
    ui.plantId = '';
    ui.plantIds = [];
    ui.lineId = '';
    ui.sectionId = '';
    ui.equipmentId = '';
  }
  const plantScope = plants.length ? new Set(plants) : openIds;
  const scopedLines = plants.length > 1
    ? store.lines.filter((line) => plantScope.has(line.plant_id))
    : store.lines.filter((line) => openIds.has(line.plant_id) && (!ui.plantId || line.plant_id === ui.plantId));
  const lineIds = new Set(scopedLines.map((line) => line.line_id));
  const sections = (store.sections || []).filter((section) => lineIds.has(section.line_id) && (!ui.lineId || section.line_id === ui.lineId));
  if (ui.sectionId && !sections.some((section) => section.section_id === ui.sectionId)) ui.sectionId = '';
  if (ui.lineId && !lineIds.has(ui.lineId)) ui.lineId = '';
  const withSop = sopOnly ? equipmentIdsWithSopFile() : null;
  const equipment = store.equipment.filter((item) => (!item.plant_id || openIds.has(item.plant_id)) && (!plants.length || plantScope.has(item.plant_id)) && (!ui.lineId || item.line_id === ui.lineId) && (!ui.sectionId || item.section_id === ui.sectionId) && (!withSop || withSop.has(item.equipment_id)) && equipmentMatchesQuery(item, equipmentQuery));
  if (ui.equipmentId && !equipment.some((item) => item.equipment_id === ui.equipmentId) && !String(equipmentQuery || '').trim()) ui.equipmentId = '';
  const option = (value, label, selected) => `<option value="${esc(value)}"${selected === value ? ' selected' : ''}>${esc(label)}</option>`;
  const plantSummary = plants.length
    ? (plants.length === 1
      ? (openPlants().find((plant) => plant.plant_id === plants[0])?.name || plants[0])
      : `${plants.length} ${t('plants selected')}`)
    : t('All plants');
  const plantFilter = multiPlant
    ? `<div class="plant-menu">
        <span class="plant-menu-label">${esc(t('Plants'))}</span>
        <button type="button" class="plant-menu-toggle" id="plant-menu-toggle" aria-expanded="false" aria-haspopup="listbox">
          <span class="plant-menu-summary" id="plant-menu-summary">${esc(plantSummary)}</span>
          <span class="plant-menu-caret" aria-hidden="true">▾</span>
        </button>
        <div class="plant-menu-panel" id="plant-menu-panel" data-filter="plants" hidden role="listbox" aria-label="${esc(t('Plants'))}">
          ${openPlants().map((plant) => `<label class="plant-menu-item"><input type="checkbox" value="${esc(plant.plant_id)}"${plants.includes(plant.plant_id) ? ' checked' : ''}><span>${esc(plant.name)}</span></label>`).join('') || `<p class="plant-menu-empty">${esc(t('No plants'))}</p>`}
          <button type="button" class="plant-menu-clear" id="plant-menu-clear">${esc(t('All plants'))}</button>
        </div>
      </div>`
    : `<label>${t('Plant')}<select data-filter="plant">${option('', t('All plants'), ui.plantId)}${openPlants().map((plant) => option(plant.plant_id, plant.name, ui.plantId)).join('')}</select></label>`;
  const searchFilter = options.equipmentSearch === false
    ? ''
    : `<label class="equipment-query">${esc(t('Search'))}<span class="equipment-query-row"><input id="equipment-query" type="search" value="${esc(ui.equipmentQuery || '')}" placeholder="${esc(t('Number, name, or category'))}" autocomplete="off"><button type="button" class="detail-button" id="equipment-query-go">${esc(t('Search'))}</button></span></label>`;
  const className = options.className ? ` ${esc(options.className)}` : '';
  return `<div class="live-filters${className}">
    ${plantFilter}
    <label>${t('Line')}<select data-filter="line">${option('', t('All lines'), ui.lineId)}${scopedLines.map((line) => option(line.line_id, line.name, ui.lineId)).join('')}</select></label>
    <label>${t('Section')}<select data-filter="section">${option('', t('All sections'), ui.sectionId)}${sections.map((section) => option(section.section_id, section.name, ui.sectionId)).join('')}</select></label>
    <label>${t('Equipment')}<select data-filter="equipment">${option('', t('All equipment'), ui.equipmentId)}${equipment.map((item) => option(item.equipment_id, `${item.equipment_id} — ${item.name}`, ui.equipmentId)).join('')}</select></label>
    ${searchFilter}
    ${options.extra || ''}
  </div>`;
}

function applyEquipmentQuery(raw) {
  const query = String(raw || '').trim();
  ui.equipmentQuery = query;
  if (ui.page === 'machine-records') {
    ui.equipmentId = '';
    if (query) {
      const matches = visibleEquipment();
      if (matches.length === 1) {
        ui.equipmentId = matches[0].equipment_id;
        ui.rowKey = equipmentRowKey(matches[0]);
      } else {
        ui.rowKey = '';
        if (!matches.length) toast(t('No equipment found'));
      }
    } else {
      ui.rowKey = '';
    }
    draw(ui.page);
    return;
  }
  if (!query) {
    ui.rowKey = ui.equipmentId || '';
    draw(ui.page);
    return;
  }
  const openIds = new Set((store.plants || []).filter((plant) => plant.active !== false).map((plant) => plant.plant_id));
  const plants = selectedPlantIds();
  const plantFilterOn = plants.length > 0 || Boolean(ui.plantId);
  // With no plant filter, search every active plant by number, name, or category.
  const matches = (store.equipment || []).filter((item) => {
    if (!item.plant_id || !openIds.has(item.plant_id)) return false;
    if (plants.length && !plants.includes(item.plant_id)) return false;
    if (!plants.length && ui.plantId && item.plant_id !== ui.plantId) return false;
    if (plantFilterOn) {
      if (ui.lineId && item.line_id !== ui.lineId) return false;
      if (ui.sectionId && item.section_id !== ui.sectionId) return false;
    }
    return equipmentMatchesQuery(item, query);
  });
  if (!matches.length) {
    ui.equipmentId = '';
    ui.rowKey = '';
    toast(t('No equipment found'));
    draw(ui.page);
    return;
  }
  const needle = query.toLowerCase();
  const exactCode = matches.find((item) => String(item.equipment_id || '').toLowerCase() === needle);
  const exactName = matches.find((item) => String(item.name || '').toLowerCase() === needle);
  const exactCategory = matches.find((item) => {
    const type = String(item.equipment_type || '').toLowerCase();
    const model = String(item.model || '').toLowerCase();
    return type === needle || model === needle;
  });
  const pick = exactCode || (matches.length === 1 ? matches[0] : null);
  if (pick) {
    ui.equipmentId = pick.equipment_id;
    ui.rowKey = pick.equipment_id;
    if (pick.plant_id) {
      ui.plantId = pick.plant_id;
      syncPlantSelection([pick.plant_id]);
    }
    if (pick.line_id) ui.lineId = pick.line_id;
    if (pick.section_id) ui.sectionId = pick.section_id || '';
  } else {
    // Multiple hits (name/category): keep the list open across plants; do not lock one plant.
    ui.equipmentId = '';
    ui.rowKey = '';
    if (!plantFilterOn) {
      ui.lineId = '';
      ui.sectionId = '';
    }
    if (exactName || exactCategory) {
      toast(`${matches.length} ${t('matches')}`);
    }
  }
  draw(ui.page);
}

function tableShell(columns, rows, footer) {
  const body = rows.length ? rows.join('') : `<tr><td class="live-note" colspan="${columns.length}">${esc(t('No records yet'))}</td></tr>`;
  return `<div class="table-wrap"><table class="data-table"><thead><tr>${columns.map((column) => `<th>${esc(t(column))}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div><footer class="pagination"><span>${footer}</span></footer>`;
}

function cell(value, code = false) {
  return `<td${code ? ' class="code"' : ''}>${value}</td>`;
}

function detailRows(pairs) {
  return pairs.map(([label, value]) => `<div><b>${esc(t(label))}</b><span>${esc(value == null || value === '' ? '—' : t(value))}</span></div>`).join('');
}

function detailPanel(title, badgeText, heading, sub, pairs) {
  return `<aside class="panel detail"><h2>${esc(t(title))}</h2><div class="detail-top"><div class="machine">⚙</div>${liveBadge(badgeText)}<h3>${esc(heading || '—')}</h3><p>${esc(sub || '')}</p></div><div class="detail-list">${detailRows(pairs)}</div></aside>`;
}

function formPanel(title, fields) {
  return `<aside class="panel detail"><h2>${esc(t(title))}</h2><form class="live-form" id="live-form">${fields}<p id="live-form-error" class="form-error"></p><button class="detail-button primary" type="submit">${esc(t('Save'))}</button></form></aside>`;
}

function field(label, html) {
  return `<label>${esc(t(label))}${html}</label>`;
}

function selectField(name, options, required = true) {
  return `<select name="${name}"${required ? ' required' : ''}><option value="">${esc(t('Select'))}</option>${options}</select>`;
}

function equipmentOptions() {
  return store.equipment.map((item) => `<option value="${esc(item.equipment_id)}">${esc(item.equipment_id)} — ${esc(item.name)}</option>`).join('');
}

function paretoChart(rows, options = {}) {
  const settings = options && typeof options === 'object' ? options : {};
  const items = (rows || [])
    .map((row) => ({
      id: row.id || row.name,
      name: row.name || '—',
      count: Number(row.count) || 0,
      hours: Number(row.hours) || 0,
      availability: row.availability == null || row.availability === '' ? null : Number(row.availability),
      cumulative_pct: Number(row.cumulative_pct),
    }))
    .sort((left, right) => right.hours - left.hours || right.count - left.count);
  if (!items.length) return '';
  const totalHours = items.reduce((sum, row) => sum + row.hours, 0) || 1;
  let running = 0;
  items.forEach((row) => {
    running += row.hours;
    if (!Number.isFinite(row.cumulative_pct)) {
      row.cumulative_pct = Math.round((1000 * running) / totalHours) / 10;
    }
    if (row.availability == null || !Number.isFinite(row.availability)) {
      row.availability = row.hours > 0 ? row.cumulative_pct : 100;
    }
  });
  const width = 760;
  const height = 390;
  const pad = { left: 62, right: 62, top: 34, bottom: 96 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const maxHours = Math.max(...items.map((row) => row.hours), 1);
  const slot = innerW / items.length;
  const barW = Math.max(12, Math.min(46, slot * 0.55));
  const xAt = (index) => pad.left + (slot * index) + (slot / 2);
  const yHours = (value) => pad.top + innerH - (value / maxHours) * innerH;
  const yPct = (value) => pad.top + innerH - (Math.min(100, Math.max(0, value)) / 100) * innerH;
  const labelLines = (value) => {
    const words = String(value || '—').trim().split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (candidate.length > 13 && line) { lines.push(line); line = word; }
      else line = candidate;
    }
    if (line) lines.push(line);
    if (lines.length > 2) lines.splice(2, lines.length - 2, `${lines[1].slice(0, 10)}…`);
    return lines.length ? lines : ['—'];
  };
  const hourTicks = [0, 0.25, 0.5, 0.75, 1].map((step) => Math.round(maxHours * step * 10) / 10);
  const pctTicks = [0, 25, 50, 75, 100];
  const grid = hourTicks.map((value) => `<line x1="${pad.left}" y1="${yHours(value).toFixed(1)}" x2="${(width - pad.right).toFixed(1)}" y2="${yHours(value).toFixed(1)}"></line><text class="pareto-left" x="${pad.left - 8}" y="${(yHours(value) + 4).toFixed(1)}" text-anchor="end">${numberText(value, value % 1 ? 1 : 0)}</text>`).join('');
  const rightAxis = pctTicks.map((value) => `<text class="pareto-right" x="${(width - pad.right + 8).toFixed(1)}" y="${(yPct(value) + 4).toFixed(1)}">${value}%</text>`).join('');
  const bars = items.map((row, index) => {
    const x = xAt(index) - (barW / 2);
    const y = yHours(row.hours);
    const h = row.hours > 0 ? Math.max(1, pad.top + innerH - y) : 0;
    const label = labelLines(row.name).map((part, lineIndex) => `<tspan x="${xAt(index).toFixed(1)}" dy="${lineIndex ? 13 : 0}">${esc(part)}</tspan>`).join('');
    return `<rect class="pareto-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}"><title>${esc(row.name)} · ${numberText(row.hours, 1)} ${esc(t('h'))} · ${esc(t('Availability'))} ${numberText(row.availability, 1)}%</title></rect>
      <text class="pareto-label" x="${xAt(index).toFixed(1)}" y="${height - 48}" text-anchor="middle">${label}</text>`;
  }).join('');
  let line = '';
  items.forEach((row, index) => {
    line += `${index ? 'L' : 'M'}${xAt(index).toFixed(1)},${yPct(row.availability).toFixed(1)}`;
  });
  const dots = items.map((row, index) => {
    const cx = xAt(index);
    const cy = yPct(row.availability);
    return `<circle class="pareto-dot" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2"><title>${esc(row.name)} · ${esc(t('Availability'))} ${numberText(row.availability, 1)}%</title></circle>
      <text class="pareto-pct" x="${cx.toFixed(1)}" y="${(cy - 10).toFixed(1)}" text-anchor="middle">${numberText(row.availability, 0)}%</text>`;
  }).join('');
  return `<div class="pareto-wrap">
    <svg class="pareto-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(settings.label || t('Downtime (Hours)'))}">
      <g class="pareto-grid">${grid}</g>
      ${rightAxis}
      ${bars}
      <path class="pareto-line" d="${line}"></path>
      ${dots}
      <text class="pareto-axis" x="16" y="${(pad.top + innerH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 16 ${(pad.top + innerH / 2).toFixed(1)})">${esc(t('Downtime (Hours)'))}</text>
      <text class="pareto-axis" x="${(width - 14).toFixed(1)}" y="${(pad.top + innerH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(90 ${width - 14} ${(pad.top + innerH / 2).toFixed(1)})">${esc(t('Availability'))}</text>
    </svg>
    <ul class="area-legend pareto-legend">
      <li><i class="pareto-legend-bar"></i><span>${esc(t(settings.barLabel || 'Plants / lines'))}</span></li>
      <li><i class="pareto-legend-line"></i><span>${esc(t('Availability'))}</span></li>
    </ul>
  </div>`;
}

function tempTrendChart(seriesList, options = {}) {
  const settings = options && typeof options === 'object' ? options : {};
  const palette = ['#60a5fa', '#34d399'];
  const rows = (seriesList || [])
    .filter((row) => (row.points || []).some((point) => point.hours != null && point.hours !== ''))
    .slice(0, 2)
    .map((row, index) => ({
      id: row.id || `t${index + 1}`,
      name: row.name || t(`Temperature ${index + 1}`),
      color: palette[index % palette.length],
      points: (row.points || []).map((point) => ({
        date: point.date,
        hours: point.hours == null || point.hours === '' ? null : Number(point.hours),
        equipment: point.equipment || '',
        high: point.high === true,
      })),
    }));
  if (!rows.length) return '';
  const dates = rows[0].points.map((point) => point.date);
  const temps = rows.flatMap((row) => row.points.map((point) => point.hours).filter((value) => value != null));
  const yMin = Math.min(...temps, 0);
  const yMax = Math.max(...temps, Number(settings.limit) || 0, 1);
  const chartId = `temp${Math.random().toString(36).slice(2, 9)}`;
  const names = (settings.equipmentNames || []).filter(Boolean);
  const payload = encodeURIComponent(JSON.stringify({
    id: chartId,
    unit: settings.unit || '°C',
    limit: Number(settings.limit),
    yMin,
    yMax,
    dates,
    series: rows,
    equipmentNames: names,
  }));
  const nameNote = names.length
    ? `<p class="temp-trend-equip">${esc(t('Equipment on the chart'))}: ${esc(names.join(' · '))}</p>`
    : '';
  return `<div class="temp-trend-wrap" data-temp-trend="${chartId}" data-trend="${payload}">
    <div class="temp-trend-toolbar">
      <button type="button" class="detail-button" data-trend-zoom="in">${esc(t('Zoom in'))}</button>
      <button type="button" class="detail-button" data-trend-zoom="out">${esc(t('Zoom out'))}</button>
      <button type="button" class="detail-button" data-trend-zoom="reset">${esc(t('Reset zoom'))}</button>
      <span class="temp-trend-hint">${esc(t('Click the chart to read the temperature at that point.'))}</span>
    </div>
    ${nameNote}
    <div class="temp-trend-stage" id="${chartId}-stage"></div>
    <p class="temp-trend-readout" id="${chartId}-readout">${esc(t('Click a point on the curve to show its temperature.'))}</p>
    <ul class="area-legend">${rows.map((row) => `<li><i style="background:${row.color}"></i><span>${esc(t(row.name))}</span></li>`).join('')}</ul>
  </div>`;
}

function renderTempTrendStage(host, state) {
  if (!host || !state) return;
  const width = 760;
  const height = 360;
  const pad = { left: 52, right: 128, top: 20, bottom: 46 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const start = Math.max(0, state.startIndex || 0);
  const end = Math.min(state.dates.length - 1, state.endIndex == null ? state.dates.length - 1 : state.endIndex);
  const sliceDates = state.dates.slice(start, end + 1);
  const count = sliceDates.length;
  if (!count) {
    host.innerHTML = `<p class="chart-empty">${esc(t('No motor readings in this period.'))}</p>`;
    return;
  }
  const series = state.series.map((row) => ({
    ...row,
    points: row.points.slice(start, end + 1),
  }));
  const visibleTemps = series.flatMap((row) => row.points.map((point) => point.hours).filter((value) => value != null));
  const yMin = Math.min(...visibleTemps, 0);
  let yMax = Math.max(...visibleTemps, Number.isFinite(state.limit) && state.limit > 0 ? state.limit : 0, 1);
  if (yMax <= yMin) yMax = yMin + 1;
  const xAt = (index) => pad.left + (count === 1 ? innerW / 2 : (index / (count - 1)) * innerW);
  const yAt = (value) => pad.top + innerH - ((Number(value) - yMin) / (yMax - yMin)) * innerH;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((step) => yMin + ((yMax - yMin) * step));
  const grid = yTicks.map((value) => `<line x1="${pad.left}" y1="${yAt(value).toFixed(1)}" x2="${(width - pad.right).toFixed(1)}" y2="${yAt(value).toFixed(1)}"></line><text x="${pad.left - 8}" y="${(yAt(value) + 4).toFixed(1)}" text-anchor="end">${numberText(value, value >= 100 ? 0 : 1)}</text>`).join('');
  const xLabels = sliceDates.map((day, index) => {
    if (count > 8 && index !== 0 && index !== count - 1 && index !== Math.floor((count - 1) / 2)) return '';
    return `<text x="${xAt(index).toFixed(1)}" y="${height - 14}" text-anchor="middle">${esc(fmtDate(day).slice(0, 5))}</text>`;
  }).join('');
  const shapes = series.map((row) => {
    let path = '';
    let drawing = false;
    row.points.forEach((point, index) => {
      if (point.hours == null) {
        drawing = false;
        return;
      }
      path += `${drawing ? 'L' : 'M'}${xAt(index).toFixed(1)},${yAt(point.hours).toFixed(1)}`;
      drawing = true;
    });
    const dots = row.points.map((point, index) => {
      if (point.hours == null) return '';
      const label = point.equipment
        ? `<text class="temp-trend-equip-label" x="${xAt(index).toFixed(1)}" y="${(yAt(point.hours) - 10).toFixed(1)}" text-anchor="middle" fill="${row.color}">${esc(point.equipment)}</text>`
        : '';
      return `<circle cx="${xAt(index).toFixed(1)}" cy="${yAt(point.hours).toFixed(1)}" r="4.2" fill="${point.high ? '#fa3038' : '#fff'}" stroke="${point.high ? '#fa3038' : row.color}"></circle>${label}`;
    }).join('');
    let endLabel = '';
    for (let index = row.points.length - 1; index >= 0; index -= 1) {
      if (row.points[index].hours == null) continue;
      endLabel = `<text class="temp-trend-name" x="${(xAt(index) + 8).toFixed(1)}" y="${(yAt(row.points[index].hours) + 4).toFixed(1)}" fill="${row.color}">${esc(t(row.name))}</text>`;
      break;
    }
    return `<path class="temp-trend-line" d="${path}" stroke="${row.color}"></path>${dots}${endLabel}`;
  }).join('');
  const limitLine = Number.isFinite(state.limit) && state.limit > 0
    ? `<line class="temp-trend-limit" x1="${pad.left}" y1="${yAt(state.limit).toFixed(1)}" x2="${(width - pad.right).toFixed(1)}" y2="${yAt(state.limit).toFixed(1)}"></line>`
    : '';
  const cursor = state.cursorIndex == null || state.cursorIndex < 0 || state.cursorIndex >= count ? '' : (() => {
    const x = xAt(state.cursorIndex);
    return `<line class="temp-trend-cursor" x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${(pad.top + innerH).toFixed(1)}"></line>`;
  })();
  host.innerHTML = `<svg class="temp-trend-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t('Motor temperature'))}">
    <g class="temp-trend-grid">${grid}</g>
    ${limitLine}${shapes}${xLabels}${cursor}
    <text class="temp-trend-axis" x="${(pad.left + innerW / 2).toFixed(1)}" y="${height - 2}" text-anchor="middle">${esc(t('Date'))}</text>
    <text class="temp-trend-axis" transform="translate(14 ${(pad.top + innerH / 2).toFixed(1)}) rotate(-90)" text-anchor="middle">${esc(t('Temperature'))} (${esc(state.unit)})</text>
  </svg>`;
}

function bindTempTrendCharts(root = document) {
  root.querySelectorAll('[data-temp-trend]').forEach((wrap) => {
    if (wrap.dataset.bound === '1') return;
    wrap.dataset.bound = '1';
    let payload;
    try {
      payload = JSON.parse(decodeURIComponent(wrap.dataset.trend || ''));
    } catch (_) {
      return;
    }
    const stage = wrap.querySelector(`#${payload.id}-stage`) || wrap.querySelector('.temp-trend-stage');
    const readout = wrap.querySelector(`#${payload.id}-readout`) || wrap.querySelector('.temp-trend-readout');
    const state = {
      ...payload,
      startIndex: 0,
      endIndex: Math.max(0, (payload.dates || []).length - 1),
      cursorIndex: null,
    };
    const redraw = () => { renderTempTrendStage(stage, state); };
    const zoomBy = (factor) => {
      const total = state.dates.length;
      if (total < 2) return;
      const span = Math.max(1, Math.round((state.endIndex - state.startIndex + 1) * factor));
      const center = state.cursorIndex != null
        ? state.startIndex + state.cursorIndex
        : Math.round((state.startIndex + state.endIndex) / 2);
      let nextStart = Math.max(0, center - Math.floor(span / 2));
      let nextEnd = Math.min(total - 1, nextStart + span - 1);
      nextStart = Math.max(0, nextEnd - span + 1);
      state.startIndex = nextStart;
      state.endIndex = nextEnd;
      state.cursorIndex = null;
      redraw();
    };
    stage?.addEventListener('click', (event) => {
      const svg = stage.querySelector('svg');
      if (!svg) return;
      const point = svg.createSVGPoint();
      point.x = event.clientX;
      point.y = event.clientY;
      const local = point.matrixTransform(svg.getScreenCTM().inverse());
      const padLeft = 52;
      const padRight = 128;
      const innerW = 760 - padLeft - padRight;
      const count = state.endIndex - state.startIndex + 1;
      const ratio = Math.min(1, Math.max(0, (local.x - padLeft) / innerW));
      const index = count <= 1 ? 0 : Math.round(ratio * (count - 1));
      state.cursorIndex = index;
      redraw();
      const absolute = state.startIndex + index;
      const day = state.dates[absolute];
      const lines = state.series.map((row) => {
        const sample = row.points[absolute];
        if (!sample || sample.hours == null) return `${t(row.name)}: —`;
        const who = sample.equipment ? ` · ${sample.equipment}` : '';
        return `${t(row.name)}: ${numberText(sample.hours, 1)} ${state.unit}${who}`;
      });
      if (readout) {
        readout.textContent = `${t('Date')}: ${fmtDate(day)} — ${lines.join(' | ')}`;
      }
    });
    stage?.addEventListener('wheel', (event) => {
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 0.7 : 1.4);
    }, { passive: false });
    wrap.querySelector('[data-trend-zoom="in"]')?.addEventListener('click', () => zoomBy(0.65));
    wrap.querySelector('[data-trend-zoom="out"]')?.addEventListener('click', () => zoomBy(1.45));
    wrap.querySelector('[data-trend-zoom="reset"]')?.addEventListener('click', () => {
      state.startIndex = 0;
      state.endIndex = Math.max(0, state.dates.length - 1);
      state.cursorIndex = null;
      if (readout) readout.textContent = t('Click a point on the curve to show its temperature.');
      redraw();
    });
    redraw();
  });
}

function areaChart(series, unit = 'h', options = {}) {
  const settings = options && typeof options === 'object' ? options : {};
  const palette = ['#318653', '#c5a72e', '#1d6040', '#e0c85a', '#5b8064', '#8c7922', '#7c9b7f', '#d6bd49', '#426e4f', '#a18e35'];
  const rows = (series || []).filter((row) => row.points?.length);
  if (!rows.length) return '';
  const large = Boolean(settings.large);
  const namesOnChart = settings.namesOnChart !== false;
  const width = large ? 720 : 420;
  const height = large ? 320 : 200;
  const namePad = namesOnChart ? Math.min(168, 28 + Math.max(...rows.map((row) => String(row.name || '').length)) * 6.2) : 12;
  const pad = { left: 36, right: namePad, top: 16, bottom: 32 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const dates = rows[0].points.map((point) => point.date);
  const count = dates.length;
  const limit = Number(settings.limit);
  const hasLimit = Number.isFinite(limit) && limit > 0;
  const max = Math.max(...rows.flatMap((row) => row.points.map((point) => Number(point.hours) || 0)), hasLimit ? limit : 0, 1);
  const chartId = `area${Math.random().toString(36).slice(2, 8)}`;
  const xAt = (index) => pad.left + (count === 1 ? innerW / 2 : (index / (count - 1)) * innerW);
  const yAt = (value) => pad.top + innerH - ((Number(value) || 0) / max) * innerH;
  const base = (pad.top + innerH).toFixed(1);
  const shortName = (value) => {
    const text = String(value || '');
    return text.length > 22 ? `${text.slice(0, 21)}…` : text;
  };
  const grid = [0, 0.5, 1].map((step) => {
    const value = max * (1 - step);
    const y = yAt(value);
    return `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${(width - pad.right).toFixed(1)}" y2="${y.toFixed(1)}"></line><text x="${pad.left - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${numberText(value, max >= 10 ? 0 : 1)}</text>`;
  }).join('');
  const labels = dates.map((day, index) => {
    if (count > 8 && index !== 0 && index !== count - 1 && index !== Math.floor((count - 1) / 2)) return '';
    return `<text x="${xAt(index).toFixed(1)}" y="${height - 8}" text-anchor="middle">${esc(fmtDate(day).slice(0, 5))}</text>`;
  }).join('');
  const shapes = rows.map((row, seriesIndex) => {
    const color = palette[seriesIndex % palette.length];
    const coords = row.points.map((point, index) => [
      xAt(index),
      point.hours == null || point.hours === '' ? null : yAt(point.hours),
    ]);
    let line = '';
    let drawing = false;
    coords.forEach((coord) => {
      if (coord[1] == null) {
        drawing = false;
        return;
      }
      line += `${drawing ? 'L' : 'M'}${coord[0].toFixed(1)},${coord[1].toFixed(1)}`;
      drawing = true;
    });
    const missing = coords.some((coord) => coord[1] == null);
    const area = missing || !line ? '' : `${line} L${coords[count - 1][0].toFixed(1)},${base} L${coords[0][0].toFixed(1)},${base} Z`;
    const dots = coords.map((coord, index) => {
      if (coord[1] == null) return '';
      const point = row.points[index];
      if (point.hours == null || point.hours === '') return '';
      const hours = Number(point.hours) || 0;
      const hot = point.high === true;
      const stroke = hot ? '#fa3038' : color;
      const title = point.status
        ? `${esc(row.name)} · ${esc(fmtDate(point.date))}: ${esc(t(point.status))}`
        : `${esc(row.name)} · ${esc(fmtDate(point.date))}: ${numberText(hours, 1)} ${esc(unit)}`;
      return `<circle cx="${coord[0].toFixed(1)}" cy="${coord[1].toFixed(1)}" r="${large ? 4 : 3.2}" fill="${hot ? '#fa3038' : '#fff'}" stroke="${stroke}"><title>${title}</title></circle>`;
    }).join('');
    let endLabel = '';
    if (namesOnChart) {
      let last = null;
      coords.forEach((coord) => { if (coord[1] != null) last = coord; });
      if (last) {
        endLabel = `<text class="area-name" x="${(last[0] + 8).toFixed(1)}" y="${(last[1] + 4).toFixed(1)}" fill="${color}">${esc(shortName(row.name))}</text>`;
      }
    }
    const fill = area ? `<path class="area-fill" d="${area}" style="fill:url(#${chartId}${seriesIndex})"></path>` : '';
    return `${fill}<path class="area-line" d="${line}" style="stroke:${color}"></path>${dots}${endLabel}`;
  }).join('');
  const gradients = rows.map((row, seriesIndex) => {
    const color = palette[seriesIndex % palette.length];
    return `<linearGradient id="${chartId}${seriesIndex}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.34"></stop><stop offset="100%" stop-color="${color}" stop-opacity="0.03"></stop></linearGradient>`;
  }).join('');
  const legend = rows.map((row, seriesIndex) => `<li><i style="background:${palette[seriesIndex % palette.length]}"></i><span>${esc(row.name)}</span></li>`).join('');
  const limitLine = hasLimit
    ? `<line x1="${pad.left}" y1="${yAt(limit).toFixed(1)}" x2="${(width - pad.right).toFixed(1)}" y2="${yAt(limit).toFixed(1)}" stroke="#fa3038" stroke-width="1.4" stroke-dasharray="4 3"><title>${esc(t('Allowed temperature (°C)'))}: ${numberText(limit, 1)}</title></line>`
    : '';
  const sizeClass = large ? ' area-chart-large' : '';
  return `<svg class="area-chart${sizeClass}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(settings.label || 'Downtime trend')}"><defs>${gradients}</defs><g class="area-grid">${grid}</g>${limitLine}${shapes}${labels}</svg><ul class="area-legend">${legend}</ul>`;
}

function donut(parts, total, digits = 1) {
  const active = parts.filter((part) => part.value > 0);
  let cursor = 0;
  const stops = active.map((part) => {
    const start = cursor;
    cursor += (part.value / total) * 100;
    return `${part.color} ${start}% ${cursor}%`;
  });
  const style = total ? `background:conic-gradient(${stops.join(',')})` : 'background:#e7ebf3';
  const legend = active.map((part) => `<li><i style="background:${part.color}"></i><span>${esc(t(part.name))}${digits ? '' : ` ${esc(numberText(part.value, 0))}`}</span></li>`).join('');
  return `<div class="donut live" data-label="${esc(numberText(total, digits))}&#10;${esc(t('Total'))}" style="${style}"></div><ul class="area-legend">${legend}</ul>`;
}

function bumpChart(series, title) {
  const rows = (series || []).filter((row) => (row.points || []).some((point) => point.score != null));
  if (!rows.length) return '';
  const dates = rows[0].points.map((point) => point.date);
  const count = dates.length;
  const ranks = dates.map(() => ({}));
  dates.forEach((day, index) => {
    rows
      .map((row) => ({ name: row.name, score: row.points[index]?.score }))
      .filter((item) => item.score != null)
      .sort((left, right) => right.score - left.score || String(left.name).localeCompare(String(right.name)))
      .forEach((item, order) => { ranks[index][item.name] = order + 1; });
  });
  const maxRank = Math.max(1, ...ranks.flatMap((day) => Object.values(day)));
  const width = 640;
  const rowH = 28;
  const pad = { left: 132, right: 148, top: 14, bottom: 28 };
  const innerW = width - pad.left - pad.right;
  const innerH = maxRank * rowH;
  const height = pad.top + innerH + pad.bottom;
  const xAt = (index) => pad.left + (count === 1 ? innerW / 2 : (index / (count - 1)) * innerW);
  const yAt = (rank) => pad.top + (rank - 0.5) * rowH;
  const shortName = (value) => {
    const text = String(value || '');
    return text.length > 18 ? `${text.slice(0, 17)}…` : text;
  };
  const lastRank = rows.map((row) => {
    let rank = 0;
    row.points.forEach((point, index) => {
      if (ranks[index][row.name]) rank = ranks[index][row.name];
    });
    return { name: row.name, rank };
  }).sort((left, right) => right.rank - left.rank || String(left.name).localeCompare(String(right.name)));
  const focus = lastRank[0]?.name || '';
  const grid = Array.from({ length: maxRank }, (_, index) => {
    const y = yAt(index + 1);
    const badge = width - 22;
    return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}"></line><circle cx="${badge}" cy="${y}" r="9"></circle><text class="bump-rank" x="${badge}" y="${y + 3}" text-anchor="middle">${index + 1}</text>`;
  }).join('');
  const labels = dates.map((day, index) => {
    if (count > 6 && index !== 0 && index !== count - 1 && index !== Math.floor((count - 1) / 2)) return '';
    return `<text class="bump-date" x="${xAt(index)}" y="${height - 8}" text-anchor="middle">${esc(fmtDate(day).slice(0, 5))}</text>`;
  }).join('');
  const shapes = rows.map((row) => {
    const coords = row.points.map((point, index) => {
      const rank = ranks[index][row.name];
      return rank ? [xAt(index), yAt(rank), rank, point] : null;
    });
    let line = '';
    let drawing = false;
    coords.forEach((coord) => {
      if (!coord) {
        drawing = false;
        return;
      }
      line += `${drawing ? 'L' : 'M'}${coord[0].toFixed(1)},${coord[1].toFixed(1)}`;
      drawing = true;
    });
    const dots = coords.map((coord) => {
      if (!coord) return '';
      const point = coord[3];
      return `<circle cx="${coord[0].toFixed(1)}" cy="${coord[1].toFixed(1)}" r="4.5"><title>${esc(t(row.name))} · ${esc(fmtDate(point.date))}: ${esc(t(point.status || ''))} · ${coord[2]}</title></circle>`;
    }).join('');
    const left = coords[0];
    const right = coords[count - 1];
    const start = left ? `<text class="bump-name" x="${pad.left - 12}" y="${(left[1] + 4).toFixed(1)}" text-anchor="end">${esc(shortName(t(row.name)))}</text>` : '';
    const end = right ? `<text class="bump-name" x="${width - pad.right + 12}" y="${(right[1] + 4).toFixed(1)}" text-anchor="start">${esc(shortName(t(row.name)))}</text>` : '';
    return `<g class="bump-series${row.name === focus ? ' focus' : ''}">${line ? `<path d="${line}"></path>` : ''}${dots}${start}${end}</g>`;
  }).join('');
  return `<svg class="bump-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t(title || 'Oil level'))}"><g class="bump-grid">${grid}</g>${labels}${shapes}</svg>`;
}

function motorScopeNote() {
  if (ui.equipmentId) return 'Selected equipment';
  if (ui.lineId) return 'Each equipment';
  if ((ui.plantIds || []).length > 1) return 'Each plant';
  if (ui.plantId) return 'Each line';
  return 'Each plant';
}

function kpiText(value, digits = 1, suffix = '') {
  if (value == null || value === '') return '—';
  return `${numberText(value, digits)}${suffix}`;
}

function kpiMove(actual, previous, higher) {
  if (actual == null || previous == null) return '';
  const delta = Number(actual) - Number(previous);
  if (!delta) return t('Same as the previous period');
  return `${delta > 0 ? '▲' : '▼'} ${numberText(Math.abs(delta), 1)} ${t('vs previous period')}`;
}

function kpiTargetText(actual, target, higher) {
  if (target == null) return t('Target not set for this level');
  if (actual == null) return `${t('Target')} ${numberText(target, 1)}`;
  const variance = higher ? Number(actual) - Number(target) : Number(target) - Number(actual);
  return `${t('Target')} ${numberText(target, 1)} · ${t('variance')} ${variance > 0 ? '+' : ''}${numberText(variance, 1)}`;
}

function shown(count, total, noun) {
  return `${t('Showing')} ${count} ${t('of')} ${total} ${t(noun)}`;
}

function kpiSparkline(history, metric, title, goodWhenRising = true, digits = 1, paired = null) {
  const rows = (Array.isArray(history) ? history : []).map((row) => ({
    date: row.date,
    to: row.to,
    value: row[metric] == null || row[metric] === '' ? null : Number(row[metric]),
    source: row,
  }));
  const points = rows.map((row, index) => ({ ...row, index })).filter((row) => Number.isFinite(row.value));
  const pairedSeries = Array.isArray(paired) ? paired.map((item) => ({
    ...item,
    points: rows.map((row, index) => ({
      index,
      date: row.date,
      value: row.source[item.metric] == null ? null : Number(row.source[item.metric]),
    })).filter((point) => Number.isFinite(point.value)),
  })) : [];
  const allValues = pairedSeries.length ? pairedSeries.flatMap((series) => series.points.map((point) => point.value)) : points.map((point) => point.value);
  if (!allValues.length) return `<div class="kpi-spark-empty">${esc(t('No trend data in this period'))}</div>`;
  const min = pairedSeries.length ? Math.min(0, ...allValues) : Math.min(...allValues);
  const max = Math.max(...allValues);
  const span = max - min || Math.max(Math.abs(max) * 0.08, 1);
  const x = (index) => 30 + (rows.length <= 1 ? 420 : (index / (rows.length - 1)) * 420);
  const y = (value) => 96 - ((value - min) / span) * 72;
  const first = points[0]?.value;
  const last = points.at(-1)?.value;
  const improving = first == null || last == null ? false : goodWhenRising ? last > first : last < first;
  const declining = first == null || last == null ? false : goodWhenRising ? last < first : last > first;
  const color = improving ? '#22d3a6' : declining ? '#fb7185' : '#36c8f3';
  const chartSeries = pairedSeries.length ? pairedSeries : [{ name: title, metric, points, color }];
  const gradients = chartSeries.map((series, index) => {
    const gradientId = `kpi-fill-${metric.replace(/[^a-z0-9-]/gi, '')}-${index}`;
    return `<linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${series.color || color}" stop-opacity=".16"></stop><stop offset="100%" stop-color="${series.color || color}" stop-opacity="0"></stop></linearGradient>`;
  }).join('');
  const shapes = chartSeries.map((series, seriesIndex) => {
    const seriesColor = series.color || color;
    const path = series.points.reduce((curve, point, index) => {
      const px = x(point.index);
      const py = y(point.value);
      if (!index) return `M${px.toFixed(1)},${py.toFixed(1)}`;
      const previous = series.points[index - 1];
      const middleX = (x(previous.index) + px) / 2;
      return `${curve} C${middleX.toFixed(1)},${y(previous.value).toFixed(1)} ${middleX.toFixed(1)},${py.toFixed(1)} ${px.toFixed(1)},${py.toFixed(1)}`;
    }, '');
    const gradientId = `kpi-fill-${metric.replace(/[^a-z0-9-]/gi, '')}-${seriesIndex}`;
    const areaPath = series.points.length ? `${path} L${x(series.points.at(-1).index).toFixed(1)},104 L${x(series.points[0].index).toFixed(1)},104 Z` : '';
    const dots = series.points.map((point) => `<circle cx="${x(point.index).toFixed(1)}" cy="${y(point.value).toFixed(1)}" r="3.5" style="fill:${seriesColor}"><title>${esc(t(series.name))} · ${esc(fmtDate(point.date))}: ${esc(numberText(point.value, digits))} ${pairedSeries.length ? esc(t('h')) : ''}</title></circle>`).join('');
    return `${areaPath ? `<path class="kpi-spark-area" d="${areaPath}" style="fill:url(#${gradientId})"></path>` : ''}<path class="kpi-spark-line" d="${path}" style="stroke:${seriesColor}"></path>${dots}`;
  }).join('');
  const firstDate = fmtDate(rows[0]?.date);
  const lastDate = fmtDate(rows.at(-1)?.to);
  const tickStep = rows.length <= 14 ? 1 : Math.max(1, Math.ceil(rows.length / 10));
  const dateLabels = rows.map((row, index) => {
    if (index % tickStep !== 0 && index !== rows.length - 1) return '';
    const label = fmtDate(row.date).slice(0, 5);
    return `<text class="kpi-spark-date" x="${x(index).toFixed(1)}" y="122" text-anchor="middle">${esc(label)}</text>`;
  }).join('');
  const pairedLegend = pairedSeries.length ? `<div class="kpi-spark-legend">${pairedSeries.map((series) => `<span><i style="--series-color:${series.color}"></i><b>${esc(t(series.name))}</b><em>${esc(numberText(series.total, digits))} ${esc(t('h'))}</em></span>`).join('')}</div>` : '';
  return `<svg class="kpi-sparkline" viewBox="0 0 480 130" role="img" aria-label="${esc(t(title))}: ${esc(firstDate)} — ${esc(lastDate)}"><defs>${gradients}</defs><g class="kpi-spark-grid"><line x1="26" y1="24" x2="458" y2="24"></line><line x1="26" y1="60" x2="458" y2="60"></line><line x1="26" y1="96" x2="458" y2="96"></line></g><text class="kpi-spark-scale" x="22" y="20" text-anchor="end">${esc(numberText(max, digits))}</text><text class="kpi-spark-scale" x="22" y="99" text-anchor="end">${esc(numberText(min, digits))}</text>${shapes}${dateLabels}${pairedSeries.length ? '' : `<text class="kpi-spark-trend" x="458" y="17" text-anchor="end" style="fill:${color}">${improving ? '↑' : declining ? '↓' : '→'}</text>`}</svg>${pairedLegend}`;
}

async function drawDashboard() {
  const params = new URLSearchParams();
  const plants = selectedPlantIds();
  plants.forEach((id) => params.append('plant_id', id));
  if (ui.lineId) params.set('line_id', ui.lineId);
  if (ui.equipmentId) params.set('equipment_id', ui.equipmentId);
  if (ui.technicianId) params.set('technician_id', ui.technicianId);
  if (ui.dateFrom) params.set('date_from', ui.dateFrom);
  if (ui.dateTo) params.set('date_to', ui.dateTo);
  const kpi = await apiRequest(`/kpi${params.toString() ? `?${params}` : ''}`);
  const previous = kpi.previous || {};
  const targets = kpi.targets || {};
  const hours = kpi.hours || {};
  const workDay = kpi.work_day || { hours_per_day: 24, editable: false, locked: true, lock_hour: 8 };
  const dayHours = Number(workDay.hours_per_day) === 16 ? 16 : 24;
  const mtbfNote = kpi.mtbf == null
    ? t('No operating time in this period')
    : `${kpiText(kpi.operating_h, 1)} ${t('h operating')} ÷ (${kpiText(kpi.operating_h, 1)} + ${kpiText(kpi.repair_hours, 1)}) · ${kpi.mtbf_h == null ? t('No failure downtime in this period') : `${kpiText(kpi.mtbf_h, 1)} ${t('h')} · ${kpi.failures || 0} ${t('failures')}`} · ${kpiMove(kpi.mtbf, previous.mtbf, true)}`;
  const mttrNote = kpi.mttr == null
    ? t('No repair downtime in this period')
    : `${kpiText(kpi.repair_hours ?? kpi.corrective_hours, 1)} ${t('h repair')} ÷ ${kpi.repair_events ?? kpi.failures ?? 0} ${t('incidents')} · ${kpiMove(kpi.mttr, previous.mttr, false)}`;
  const availabilityNote = kpi.availability == null
    ? t('No expected work time in this period')
    : `${kpiText(kpi.tracked_work_h ?? kpi.uptime_h, 1)} ÷ ${kpiText(kpi.expected_work_h ?? kpi.available_h, 1)} · ${t('Downtime')} ${kpiText(kpi.downtime_h, 1)} ${t('h')} · ${kpiMove(kpi.availability, previous.availability, true)}`;
  const downtimeNote = `${t('Raises downtime → lowers Availability')} · ${kpiMove(kpi.downtime_h, previous.downtime_h, false)}`;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Availability', kpiText(kpi.availability, 1, '%'), '✓', 'green', availabilityNote],
    ['MTBF %', kpiText(kpi.mtbf, 1, '%'), '▥', 'blue', mtbfNote],
    ['MTTR (Hours)', kpiText(kpi.mttr, 2), '⚒', 'orange', mttrNote],
    ['PM Compliance', kpiText(kpi.pm_compliance, 1, '%'), '◷', 'blue', kpiMove(kpi.pm_compliance, previous.pm_compliance, true)],
    ['Downtime (Hours)', kpiText(kpi.downtime_h, 1), '◉', 'red', downtimeNote],
    ['WO Completion', kpiText(kpi.wo_completion, 1, '%'), '▣', 'purple', kpiMove(kpi.wo_completion, previous.wo_completion, true)],
  ]);
  dateLabel([kpi.period?.from, kpi.period?.to]);
  const hourParts = [
    { name: 'Preventive', value: hours.Preventive || 0, color: '#22c7f2' },
    { name: 'Corrective', value: hours.Corrective || 0, color: '#3276ff' },
    { name: 'Emergency', value: hours.Emergency || 0, color: '#ffb82e' },
    { name: 'Routine', value: hours.Routine || 0, color: '#16d6a0' },
    { name: 'Inspection', value: hours.Inspection || 0, color: '#ef4d83' },
  ];
  const counts = kpi.order_counts || {};
  const orderParts = [
    { name: 'Preventive', value: counts.Preventive || 0, color: '#22c7f2' },
    { name: 'Corrective', value: counts.Corrective || 0, color: '#3276ff' },
    { name: 'Emergency', value: counts.Emergency || 0, color: '#ffb82e' },
    { name: 'Routine', value: counts.Routine || 0, color: '#16d6a0' },
    { name: 'Inspection', value: counts.Inspection || 0, color: '#ef4d83' },
    { name: 'Lubrication', value: counts.Lubrication || 0, color: '#8b75ff' },
  ];
  const orderTotal = orderParts.reduce((sum, part) => sum + part.value, 0);
  const technicianOptions = store.technicians.map((row) => `<option value="${esc(row.technician_id)}"${ui.technicianId === row.technician_id ? ' selected' : ''}>${esc(row.name)}</option>`).join('');
  const shiftLocked = Boolean(workDay.locked) || !workDay.editable;
  const shiftFilter = canMaintain()
    ? `<label class="kpi-shift">${esc(t('Work day'))}<span class="kpi-shift-toggle" role="group" aria-label="${esc(t('Work day'))}"><button type="button" data-kpi-hours="24" class="${dayHours === 24 ? 'active' : ''}"${shiftLocked ? ' disabled' : ''}>24 ${esc(t('h'))}</button><button type="button" data-kpi-hours="16" class="${dayHours === 16 ? 'active' : ''}"${shiftLocked ? ' disabled' : ''}>16 ${esc(t('h'))}</button></span><small class="kpi-shift-note">${esc(shiftLocked ? t('Work day locked at 08:00. Opens again tomorrow before 08:00.') : t('Saved for today. Selection locks at 08:00.'))}</small></label>`
    : '';
  const extraFilters = `<label>${t('Technician')}<select data-filter="technician"><option value="">${esc(t('All technicians'))}</option>${technicianOptions}</select></label><label>${t('From')}<input data-filter="from" type="date" value="${esc(ui.dateFrom)}"></label><label>${t('To')}<input data-filter="to" type="date" value="${esc(ui.dateTo)}"></label>${shiftFilter}`;
  const card = (title, value, detail, note, metric, goodWhenRising = true, digits = 1, paired = null) => `<article class="kpi-card"><h3>${esc(t(title))}</h3><b>${value}</b><small>${esc(detail)}</small><small>${esc(note)}</small>${kpiSparkline(kpi.history, metric, title, goodWhenRising, digits, paired)}</article>`;
  const metricOption = (value, label) => `<option value="${value}">${esc(t(label))}</option>`;
  const targetForm = canMaintain() && plants.length <= 1 ? `<form id="kpi-target" class="live-form kpi-target"><b>${esc(t('KPI target for this plant / line / equipment'))}</b><label>${t('Metric')}<select name="metric">${metricOption('availability', 'Availability %')}${metricOption('utilization', 'Utilization %')}${metricOption('reliability', 'Reliability %')}${metricOption('mtbf', 'MTBF %')}${metricOption('mttr', 'MTTR hours')}${metricOption('pm_compliance', 'PM compliance %')}${metricOption('downtime_h', 'Downtime hours')}${metricOption('planned_pm_pct', 'Planned PM %')}${metricOption('preventive_pct', 'Preventive %')}${metricOption('emergency_to_routine', 'Emergency to routine %')}${metricOption('emergency_to_preventive', 'Emergency to preventive %')}${metricOption('corrective_pct', 'Corrective %')}${metricOption('wo_schedule', 'Schedule compliance %')}${metricOption('wo_completion', 'WO completion %')}${metricOption('backlog', 'Backlog %')}${metricOption('failure_rate_1000h', 'Failures / 1,000 h')}</select></label><label>${t('Target')}<input name="target_value" type="number" min="0" step="0.1" required></label><button class="detail-button primary" type="submit">${esc(t('Save target'))}</button><p id="kpi-target-error" class="form-error"></p></form>` : '';
  const components = (kpi.components || []).map((row) => `<div class="summary-row"><span>${esc(row.component_id)} · ${esc(row.name)}</span><b>${row.life_days} ${t('days')}${row.in_service ? '' : ` ${t('removed')}`}</b></div>`).join('') || `<p class="chart-empty">${esc(t('No component installation dates yet'))}</p>`;
  const workspace = document.getElementById('workspace');
  workspace.className = 'workspace kpi-layout';
  workspace.innerHTML = `${filtersHtml({ multiPlant: true, equipmentSearch: false, extra: extraFilters })}
    <p class="kpi-period">${esc(t('Period'))} ${esc(fmtDate(kpi.period?.from))} – ${esc(fmtDate(kpi.period?.to))} · ${kpi.period?.days || 0} ${esc(t('days'))} · ${kpi.equipment_count || 0} ${esc(t('equipment'))} · ${esc(t('Work day'))} ${kpi.hours_per_day || dayHours} ${esc(t('h'))} · ${esc(t('idle time is 0 because it is not recorded'))}</p>
    <section class="kpi-board">
      ${card('PM overdue', String(kpi.pm_overdue ?? 0), kpiTargetText(kpi.pm_overdue_pct, null, false), `${kpiText(kpi.pm_overdue_pct, 1, '%')} ${t('of')} ${kpi.pm_due || 0} ${t('due PM plans')}`, 'pm_overdue', false, 0)}
      ${card('Planned PM', kpiText(kpi.planned_pm_pct, 1, '%'), kpiTargetText(kpi.planned_pm_pct, targets.planned_pm_pct, true), `${kpi.planned_pm || 0} ${t('planned of')} ${kpi.pm_total || 0}`, 'planned_pm_pct')}
      ${card('Unplanned PM', kpiText(kpi.unplanned_pm_pct, 1, '%'), t('Added from an identified need'), `${kpi.unplanned_pm || 0} ${t('unplanned of')} ${kpi.pm_total || 0}`, 'unplanned_pm_pct', false)}
      ${card('Corrective maintenance', kpiText(kpi.corrective_pct, 1, '%'), kpiTargetText(kpi.corrective_pct, targets.corrective_pct, false), `${kpiText(hours.Corrective, 1)} ${t('h of')} ${kpiText(kpi.total_hours, 1)}`, 'corrective_pct', false)}
      ${card('Preventive maintenance', kpiText(kpi.preventive_pct, 1, '%'), kpiTargetText(kpi.preventive_pct, targets.preventive_pct, true), `${kpiText(hours.Preventive, 1)} ${t('h of')} ${kpiText(kpi.total_hours, 1)}`, 'preventive_pct')}
      ${card('Utilization', kpiText(kpi.utilization, 1, '%'), kpiTargetText(kpi.utilization, targets.utilization, true), `${kpiText(kpi.utilization_operating_h, 1)} ${t('h operating of')} ${kpiText(kpi.utilization_available_h, 1)} · ${kpi.utilization_reports || 0} ${t('reports × 8 h')}`, 'utilization')}
      ${card('Reliability', kpiText(kpi.reliability, 1, '%'), kpiTargetText(kpi.reliability, targets.reliability, true), kpi.mtbf_h == null ? t('No failures in this operating time') : `e^(− ${kpiText(kpi.operating_h, 1)} / ${kpiText(kpi.mtbf_h, 1)})`, 'reliability')}
      ${card('Emergency to routine', kpiText(kpi.emergency_to_routine, 1, '%'), kpiTargetText(kpi.emergency_to_routine, targets.emergency_to_routine, false), `${kpiText(hours.Emergency, 1)} ${t('h emergency /')} ${kpiText(hours.Routine, 1)} ${t('h routine')}`, 'emergency_to_routine', false, 1, [{ name: 'Emergency', metric: 'emergency_hours', total: hours.Emergency || 0, color: '#fb7185' }, { name: 'Routine', metric: 'routine_hours', total: hours.Routine || 0, color: '#22c7f2' }])}
      ${card('Emergency to preventive', kpiText(kpi.emergency_to_preventive, 1, '%'), kpiTargetText(kpi.emergency_to_preventive, targets.emergency_to_preventive, false), `${kpiText(hours.Emergency, 1)} ${t('h emergency /')} ${kpiText(hours.Preventive, 1)} ${t('h preventive')}`, 'emergency_to_preventive', false, 1, [{ name: 'Emergency', metric: 'emergency_hours', total: hours.Emergency || 0, color: '#fb7185' }, { name: 'Preventive', metric: 'preventive_hours', total: hours.Preventive || 0, color: '#22d3a6' }])}
      ${card('Schedule compliance', kpiText(kpi.wo_schedule, 1, '%'), kpiTargetText(kpi.wo_schedule, targets.wo_schedule, true), `${kpi.wo_scheduled_done || 0} ${t('completed of')} ${kpi.wo_scheduled || 0} ${t('scheduled')} · ${t('emergency excluded')}`, 'wo_schedule')}
      ${card('Overdue work orders', String(kpi.wo_overdue ?? 0), `${kpiText(kpi.wo_overdue_pct, 1, '%')} ${t('of issued orders')}`, `${t('Aging')} 1–7: ${kpi.wo_aging?.['1-7'] || 0} · 8–30: ${kpi.wo_aging?.['8-30'] || 0} · 31+: ${kpi.wo_aging?.['31+'] || 0}`, 'wo_overdue', false, 0)}
      ${card('Backlog', kpiText(kpi.backlog, 1, '%'), kpiTargetText(kpi.backlog, targets.backlog, false), `${kpi.wo_open || 0} ${t('unexecuted of')} ${kpi.wo_issued || 0}`, 'backlog', false)}
      ${card('Failure count', String(kpi.failures ?? 0), t('Corrective and emergency events only'), t('PM, inspection and lubrication are not counted'), 'failures', false, 0)}
      ${card('Failure rate', kpiText(kpi.failure_rate_1000h, 2), kpiTargetText(kpi.failure_rate_1000h, targets.failure_rate_1000h, false), t('Failures per 1,000 operating hours'), 'failure_rate_1000h', false, 2)}
    </section>
    <div class="kpi-pair">
    <section class="panel chart-panel"><h2>${esc(t('Maintenance hours'))}</h2><p class="kpi-note">${esc(t('Total'))} ${kpiText(kpi.total_hours, 1)} ${esc(t('from daily reports and work orders.'))}</p>${kpi.total_hours ? donut(hourParts, kpi.total_hours) : `<p class="chart-empty">${esc(t('No maintenance hours yet'))}</p>`}</section>
    <section class="panel chart-panel"><h2>${esc(t('Work orders by type'))}</h2><p class="kpi-note">${esc(t('Total'))} ${numberText(orderTotal, 0)} ${esc(t('work orders in this period.'))}</p>${orderTotal ? donut(orderParts, orderTotal, 0) : `<p class="chart-empty">${esc(t('No work orders in this period'))}</p>`}</section>
    </div>
    <section class="panel chart-panel chart-wide"><h2>${esc(t('Downtime (Hours)'))}</h2><p class="kpi-note">${esc(t(kpi.trend_by === 'line' ? 'Each line' : kpi.trend_by === 'equipment' ? 'Selected equipment' : 'Each plant'))} · ${esc(t('Green bars show downtime by plant (or line when one plant is selected); the gold line shows availability.'))} · ${esc(fmtDate(kpi.period?.from))} – ${esc(fmtDate(kpi.period?.to))} · ${esc(t('scheduled'))} ${kpiText(kpi.scheduled_downtime_h, 1)} · ${esc(t('unscheduled'))} ${kpiText(kpi.unscheduled_downtime_h, 1)}</p>${(kpi.pareto || []).length ? paretoChart(kpi.pareto, { barLabel: kpi.trend_by === 'line' ? 'Lines' : kpi.trend_by === 'equipment' ? 'Equipment' : 'Plants' }) : `<p class="chart-empty">${esc(t('No downtime in this period'))}</p>`}</section>
    <section class="panel chart-panel chart-wide"><h2>${esc(t('Oil level'))}</h2><p class="kpi-note">${esc(t(motorScopeNote()))} · ${esc(t('Rank 1 is the best reading on that day.'))}</p>${bumpChart(kpi.motor?.oil_level, 'Oil level') || `<p class="chart-empty">${esc(t('No motor readings in this period.'))}</p>`}</section>
    <section class="panel chart-panel chart-wide"><h2>${esc(t('Oil condition'))}</h2><p class="kpi-note">${esc(t(motorScopeNote()))} · ${esc(t('Rank 1 is the best reading on that day.'))}</p>${bumpChart(kpi.motor?.oil_condition, 'Oil condition') || `<p class="chart-empty">${esc(t('No motor readings in this period.'))}</p>`}</section>
    <section class="panel chart-panel"><h2>${esc(t('Availability basis'))}</h2><div class="summary-row"><span>${esc(t('Tracked work time'))}</span><b>${kpiText(kpi.tracked_work_h ?? kpi.uptime_h, 1)} ${esc(t('h'))}</b></div><div class="summary-row"><span>${esc(t('Expected work time'))}</span><b>${kpiText(kpi.expected_work_h ?? kpi.available_h, 1)} ${esc(t('h'))}</b></div><div class="summary-row"><span>${esc(t('Active equipment-days'))}</span><b>${kpi.activity_equipment_days ?? 0} × ${kpi.hours_per_day || dayHours} ${esc(t('h'))}</b></div><div class="summary-row"><span>${esc(t('Work day'))}</span><b>${kpi.hours_per_day || dayHours} ${esc(t('h'))}</b></div><div class="summary-row"><span>${esc(t('Downtime'))}</span><b>${kpiText(kpi.downtime_h, 1)} ${esc(t('h'))}</b></div><small class="kpi-note">${esc(t('Availability uses daily operating time: each day’s work-day hours minus that day’s downtime (minimum 0), divided by total expected work time.'))}</small></section>
    <section class="panel chart-panel"><h2>${esc(t('Work orders and PM'))}</h2><div class="summary-row"><span>${esc(t('Issued / completed'))}</span><b>${kpi.wo_issued || 0} / ${kpi.wo_completed || 0}</b></div><div class="summary-row"><span>${esc(t('PM due / on time'))}</span><b>${kpi.pm_due || 0} / ${kpi.pm_on_time || 0}</b></div><div class="summary-row"><span>${esc(t('Repair incidents'))}</span><b>${kpi.repair_events ?? kpi.failures ?? 0}</b></div><div class="summary-row"><span>${esc(kpiTargetText(kpi.availability, targets.availability, true))}</span><b>${esc(t('Availability'))}</b></div><div class="summary-row"><span>${esc(kpiTargetText(kpi.mtbf, targets.mtbf, true))}</span><b>${esc(t('MTBF'))}</b></div><div class="summary-row"><span>${esc(kpiTargetText(kpi.mttr, targets.mttr, false))}</span><b>${esc(t('MTTR'))}</b></div><small class="kpi-note">${esc(t('MTTR = total repair/downtime hours ÷ number of repair incidents. Scope follows the plant / line / equipment filter.'))}</small>${targetForm}</section>
    <section class="panel chart-panel"><h2>${esc(t('Component life'))}</h2><p class="kpi-note">${esc(t('Removal date − installation date. In-service components use today.'))}</p>${components}<div class="summary-row"><span>${esc(t('Average life'))}</span><b>${kpi.component_life_avg == null ? '—' : `${kpi.component_life_avg} ${t('days')}`}</b></div></section>`;
  bindFilters();
  document.querySelectorAll('[data-kpi-hours]').forEach((button) => {
    button.addEventListener('click', async () => {
      if (!canMaintain() || button.disabled) return;
      const hours = Number(button.dataset.kpiHours) === 16 ? 16 : 24;
      try {
        await apiRequest('/kpi/work-day', { method: 'PUT', body: JSON.stringify({ hours_per_day: hours }) });
        toast(t('Work day saved for today.'));
        await drawDashboard();
      } catch (exception) {
        toast(t(exception.message || 'Could not save the work day'));
      }
    });
  });
  document.getElementById('kpi-target')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = document.getElementById('kpi-target-error');
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      await apiRequest('/kpi/targets', { method: 'PUT', body: JSON.stringify({ metric: data.metric, target_value: Number(data.target_value), plant_id: ui.plantId || null, line_id: ui.lineId || null, equipment_id: ui.equipmentId || null }) });
      toast(t('KPI target saved.'));
      await drawDashboard();
    } catch (err) {
      if (error) error.textContent = err.message || t('Could not save the target.');
    }
  });
}

function tabsHtml(labels) {
  return `<div class="tabs">${labels.map((label) => `<button class="tab${ui.tab === label ? ' active' : ''}" data-tab="${esc(label)}" type="button">${esc(t(label))}</button>`).join('')}</div>`;
}

function assetList(selectedCode, options = {}) {
  const requireSop = Boolean(options.requireSop);
  const markMissingSop = Boolean(options.markMissingSop);
  const withSop = (requireSop || markMissingSop) ? equipmentIdsWithSopFile() : null;
  const plants = selectedPlantIds();
  const counts = options.counts || null;
  const heading = options.heading || 'Select Equipment';
  const emptyNote = options.emptyNote || (requireSop ? 'No equipment with an SOP file.' : 'No equipment');
  let items = Array.isArray(options.items)
    ? options.items.slice()
    : (store?.equipment || []).filter((item) => {
      if (plants.length && !plants.includes(item.plant_id)) return false;
      if (!plants.length && ui.plantId && item.plant_id !== ui.plantId) return false;
      if (ui.lineId && item.line_id !== ui.lineId) return false;
      if (ui.sectionId && item.section_id !== ui.sectionId) return false;
      if (ui.equipmentId && item.equipment_id !== ui.equipmentId && options.narrowToEquipment) return false;
      if (requireSop && withSop && !withSop.has(item.equipment_id)) return false;
      return true;
    });
  if (options.onlyIds) {
    const allowed = options.onlyIds instanceof Set ? options.onlyIds : new Set(options.onlyIds);
    items = items.filter((item) => allowed.has(item.equipment_id));
  }
  if (Array.isArray(options.orderIds) && options.orderIds.length) {
    const order = new Map(options.orderIds.map((id, index) => [id, index]));
    const identityOf = (item) => options.identityKey ? equipmentRowKey(item) : item.equipment_id;
    items.sort((a, b) => (order.get(identityOf(a)) ?? 9999) - (order.get(identityOf(b)) ?? 9999));
  }
  items = items.filter((item) => equipmentMatchesQuery(item));
  return `<aside class="equipment-list">${options.recordFilters ? filtersHtml({ className: 'record-filters' }) : ''}<h3>${esc(t(heading))}</h3><label class="mini-search">⌕ <input id="asset-search" placeholder="${esc(t('Search equipment...'))}"></label>${items.map((item) => {
    const identity = options.identityKey ? equipmentRowKey(item) : item.equipment_id;
    const missing = markMissingSop && withSop && !withSop.has(item.equipment_id);
    const classes = `asset${identity === selectedCode ? ' selected' : ''}${missing ? ' missing-sop' : ''}`;
    const title = missing ? ` title="${esc(t('No SOP file'))}"` : '';
    const count = counts ? counts[identity] : null;
    const countBadge = count != null ? `<em class="asset-count" title="${esc(t('Maintenance actions'))}">${esc(String(count))}</em>` : '';
    return `<div class="${classes}" data-asset="${esc(identity)}"${title}><span class="asset-icon">⚙</span><span><b>${esc(item.equipment_id)}</b><small>${esc(item.name)}</small>${missing ? `<em class="sop-missing-tag">${esc(t('No SOP'))}</em>` : ''}</span>${countBadge}</div>`;
  }).join('') || `<p class="live-note">${esc(t(emptyNote))}</p>`}</aside>`;
}

function preventiveDispatchDetails(dispatch, engineer = false) {
  const technicianOptions = (store.technicians || []).filter((person) => person.status === 'Active').map((person) => `<label><input type="checkbox" name="assigned_technician_ids" value="${esc(person.technician_id)}"> ${esc(person.name)}</label>`).join('');
  const assignments = (dispatch.assignment_states || []).map((row) => `${esc(technicianName(row.technician_id))}: ${esc(t(row.response))}`).join(', ');
  return `<aside class="panel detail pm-dispatch-detail"><h2>${esc(t(engineer ? 'Preventive task approval' : 'Preventive task details'))}</h2><div class="detail-top"><div class="machine" aria-hidden="true">⚙</div><h3>${esc(dispatch.machine_code || '—')} — ${esc(dispatch.machine_name || '—')}</h3><p>${esc(dispatch.plant_name || '')}${dispatch.line_name ? ` · ${esc(dispatch.line_name)}` : ''}</p></div><div class="detail-list"><div><b>${esc(t('Maintenance type'))}</b><span>${esc(t(dispatch.maintenance_type || 'Preventive'))}</span></div><div><b>${esc(t('Planned date'))}</b><span>${esc(fmtDate(dispatch.work_date))}</span></div><div><b>${esc(t('Task description'))}</b><span>${esc(dispatch.task || '—')}</span></div><div><b>${esc(t('Frequency days'))}</b><span>${esc(dispatch.frequency_time || '—')}</span></div><div><b>${esc(t('Running hours'))}</b><span>${esc(dispatch.frequency_hours || '—')}</span></div><div><b>${esc(t('Accept before'))}</b><span>${esc(fmtDate(String(dispatch.expires_at || '').slice(0, 10)))}</span></div>${assignments ? `<div><b>${esc(t('Technicians'))}</b><span>${assignments}</span></div>` : ''}</div>${engineer ? `<div class="pm-dispatch-technicians"><b>${esc(t('Select technicians to send this order'))}</b><div class="assignee-list">${technicianOptions || `<span>${esc(t('No technicians'))}</span>`}</div><button type="button" class="detail-button primary" id="pm-dispatch-send"${technicianOptions ? '' : ' disabled'}>${esc(t('Send to technicians'))}</button><p id="pm-dispatch-error" class="form-error"></p></div>` : `<button type="button" class="detail-button primary" id="pm-dispatch-accept">${esc(t('Open and accept work order'))}</button><p id="pm-dispatch-error" class="form-error"></p>`}</aside>`;
}

function drawPreventiveDispatchApprovals(dispatches) {
  const rows = dispatches.filter((item) => item.status === 'Needs Approval');
  const selected = rows.find((item) => item.id === Number(ui.pmDispatchId)) || rows[0];
  if (selected) ui.pmDispatchId = selected.id;
  const body = rows.map((item) => `<tr data-pm-dispatch="${item.id}" class="${selected?.id === item.id ? 'selected' : ''}">${cell(esc(item.machine_code || '—'), true)}${cell(esc(item.machine_name || '—'))}${cell(esc(item.task || '—'))}${cell(esc(item.plant_name || '—'))}${cell(fmtDate(item.work_date))}${cell(liveBadge('Needs Approval'))}</tr>`);
  document.getElementById('workspace').className = 'workspace work-orders-board pm-dispatch-board';
  document.getElementById('workspace').innerHTML = `<section class="panel">${tabsHtml(['All Work Orders', 'In Progress', 'Overdue', 'Completed', 'On Hold', 'Work orders needing approval and dispatch'])}${tableShell(['Equipment no.', 'Equipment name', 'Preventive task', 'Plant', 'Scheduled date', 'Status'], body, shown(rows.length, rows.length, 'preventive orders waiting for approval'))}</section>${selected ? preventiveDispatchDetails(selected, true) : `<aside class="panel detail"><h2>${esc(t('Preventive task approval'))}</h2><p class="live-note">${esc(t('No preventive work orders need approval and dispatch.'))}</p></aside>`}`;
  bindRows();
  document.querySelectorAll('[data-pm-dispatch]').forEach((row) => row.addEventListener('click', () => {
    ui.pmDispatchId = Number(row.dataset.pmDispatch);
    drawWorkOrders();
  }));
  document.getElementById('pm-dispatch-send')?.addEventListener('click', async () => {
    const error = document.getElementById('pm-dispatch-error');
    const technicianIds = [...document.querySelectorAll('.pm-dispatch-detail input[name="assigned_technician_ids"]:checked')].map((input) => input.value);
    try {
      await apiRequest(`/preventive-dispatches/${selected.id}/send`, { method: 'POST', body: JSON.stringify({ technician_ids: technicianIds }) });
      ui.pmDispatchId = '';
      toast(t('Preventive work order sent to technicians.'));
      await paint('work-orders');
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
    }
  });
}

async function drawWorkOrders() {
  const pmDispatches = (canMaintain() || isTechnician()) ? await apiRequest('/preventive-dispatches') : [];
  const visibleOrders = scopedWorkOrders(store.orders);
  const technicianId = getSavedUser()?.technician_id;
  const scopeOrders = isTechnician()
    ? visibleOrders.filter((order) => technicianId && assigneeIds(order).includes(technicianId))
    : visibleOrders;
  const issuedOrders = scopeOrders.filter((order) => order.work_order_number);
  const queryOrders = scopeOrders.filter((order) => workOrderSearchMatches(order));
  const rows = queryOrders.filter((order) => {
    if (ui.tab === 'Overdue') return overdue(order);
    if (ui.tab === 'Completed') return closed(order);
    if (ui.tab === 'On Hold') return order.status === 'On Hold';
    if (ui.tab === 'In Progress') return order.status === 'In Progress';
    return true;
  });
  const selected = rows.find((order) => order.work_order_id === ui.rowKey) || rows[0];
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Total Work Orders', String(issuedOrders.length), '▤', 'blue', ''],
    ['Completed', String(issuedOrders.filter(closed).length), '✓', 'green', ''],
    ['In Progress', String(issuedOrders.filter((order) => order.status === 'In Progress').length), '◷', 'orange', ''],
    ['On Hold', String(issuedOrders.filter((order) => order.status === 'On Hold').length), 'Ⅱ', 'blue', ''],
    ['Overdue', String(issuedOrders.filter(overdue).length), '◉', 'red', ''],
    ['Avg. Labor (hrs)', numberText(issuedOrders.length ? sum(issuedOrders, 'labor_hours') / issuedOrders.length : 0, 1), '◷', 'green', ''],
  ]);
  dateLabel(issuedOrders.map((order) => order.request_date));
  if (ui.mode === 'create' && canMaintain()) {
    document.getElementById('workspace').className = 'workspace';
    document.getElementById('workspace').innerHTML = workOrderForm();
    bindForm();
    bindJobPlace(document.getElementById('live-form'));
    document.getElementById('job-back')?.addEventListener('click', () => {
      ui.mode = 'view';
      drawWorkOrders();
    });
    return;
  }
  if (ui.mode === 'job') {
    const order = store.orders.find((row) => row.work_order_id === ui.rowKey);
    if (order) {
      document.getElementById('workspace').className = 'workspace';
      document.getElementById('workspace').innerHTML = workOrderForm(order);
      bindForm();
      document.getElementById('job-pdf-export')?.addEventListener('click', () => exportJobOrderPdf(order));
      document.getElementById('job-back')?.addEventListener('click', () => {
        ui.mode = isTechnician() && window.matchMedia('(max-width: 760px)').matches ? 'mobile-detail' : 'view';
        drawWorkOrders().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
      });
      return;
    }
    ui.mode = 'view';
  }
  if (canMaintain() && ui.tab === 'Work orders needing approval and dispatch') {
    drawPreventiveDispatchApprovals(pmDispatches);
    return;
  }
  const myPmDispatch = isTechnician() ? pmDispatches.find((item) => item.id === Number(ui.pmDispatchId)) : null;
  if (ui.pmDispatchId && !myPmDispatch) ui.pmDispatchId = '';
  const body = rows.map((order) => `<tr data-row="${esc(order.work_order_id)}" class="${selected && selected.work_order_id === order.work_order_id ? 'selected' : ''}"><td class="code" data-label="${esc(t('WO No.'))}">${esc(workOrderNumberText(order))}</td><td data-label="${esc(t('Type'))}">${liveBadge(order.work_order_type)}</td><td data-label="${esc(t('Equipment'))}">${esc(equipmentText(order))}</td><td data-label="${esc(t('Problem / Description'))}">${esc(order.problem_description || order.work_description || '—')}</td><td data-label="${esc(t('Priority'))}">${liveBadge(order.priority)}</td><td data-label="${esc(t('Status'))}">${isTechnician() ? `<button type="button" class="badge blue job-open" data-open="${esc(order.work_order_id)}">${esc(t(order.status || 'Open'))}</button>` : liveBadge(order.status)}</td><td data-label="${esc(t('Assigned To'))}">${esc(assigneeNames(order))}</td><td data-label="${esc(t('Due Date'))}">${esc(fmtDate(order.planned_date))}</td><td data-label="${esc(t('Created On'))}">${esc(fmtDate(order.request_date))}</td></tr>`);
  let detail = myPmDispatch ? preventiveDispatchDetails(myPmDispatch, false) : ui.mode === 'create' ? workOrderForm() : detailPanel('Work Order Details', selected?.status || '—', workOrderNumberText(selected), equipmentText(selected || {}), [
    ['Type', selected?.work_order_type], ['Priority', selected?.priority], ['Equipment', equipmentText(selected || {})],
    ['Problem', selected?.problem_description], ['Work', selected?.work_description], ['PM details', selected?.pm_details], ['Technicians', assigneeNames(selected)],
    ['Planned', fmtDate(selected?.planned_date)], ['Downtime (h)', selected?.downtime_h ?? '—'], ['Parts', selected?.parts_used],
  ]);
  const mobileOrderDetail = isTechnician() && ui.mode === 'mobile-detail' && !myPmDispatch && Boolean(selected);
  if (mobileOrderDetail) detail = detail.replace('<aside class="panel detail">', `<aside class="panel detail"><button type="button" class="detail-button work-order-mobile-back" id="work-order-mobile-back">← ${esc(t('Back'))}</button>`);
  const workOrderFilters = filtersHtml({ className: 'work-order-filters', equipmentSearch: false, equipmentQuery: '', extra: `<label class="equipment-query">${esc(t('Search'))}<span class="equipment-query-row"><input id="work-order-query" type="search" value="${esc(ui.workOrderQuery || '')}" placeholder="${esc(t('Search...'))}" autocomplete="off"><button type="button" class="detail-button" id="work-order-query-go">${esc(t('Search'))}</button></span></label>` });
  const technicianDispatches = isTechnician() && pmDispatches.length
    ? `<div class="pm-dispatch-inbox"><b>${esc(t('Preventive work orders awaiting acceptance'))}</b>${pmDispatches.map((item) => `<button type="button" class="pm-dispatch-item${myPmDispatch?.id === item.id ? ' selected' : ''}" data-open-pm="${item.id}"><strong>${esc(item.machine_code)} — ${esc(item.machine_name)}</strong><small>${esc(item.task)}</small><small>${esc(fmtDate(item.work_date))} · ${esc(t('Accept before'))}: ${esc(fmtDate(String(item.expires_at || '').slice(0, 10)))}</small></button>`).join('')}</div>` : '';
  document.getElementById('workspace').className = `workspace work-orders-board${mobileOrderDetail ? ' mobile-order-detail' : ''}`;
  const workOrderTabs = ['All Work Orders', 'In Progress', 'Overdue', 'Completed', 'On Hold', ...(canMaintain() ? ['Work orders needing approval and dispatch'] : [])];
  document.getElementById('workspace').innerHTML = `${workOrderFilters}<section class="panel">${technicianDispatches}${tabsHtml(workOrderTabs)}${tableShell(['WO No.', 'Type', 'Equipment', 'Problem / Description', 'Priority', 'Status', 'Assigned To', 'Due Date', 'Created On'], body, shown(rows.length, scopeOrders.length, 'work orders'))}</section>${detail}`;
  bindFilters();
  const workOrderQuery = document.getElementById('work-order-query');
  const applyWorkOrderQuery = () => {
    ui.workOrderQuery = String(workOrderQuery?.value || '').trim();
    ui.rowKey = '';
    drawWorkOrders();
  };
  document.getElementById('work-order-query-go')?.addEventListener('click', applyWorkOrderQuery);
  workOrderQuery?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applyWorkOrderQuery();
  });
  if (!myPmDispatch && ui.mode !== 'create' && selected) {
    document.querySelector('.detail')?.insertAdjacentHTML('beforeend', `<button type="button" class="detail-button primary job-open-detail" data-open="${esc(selected.work_order_id)}" title="${esc(t('Open maintenance order'))}"><span class="job-open-glyph" aria-hidden="true">▣</span><span>${esc(t('Open maintenance order'))}</span></button><button type="button" class="detail-button" id="job-pdf-export">${esc(t('Export PDF'))}</button>`);
    document.getElementById('job-pdf-export')?.addEventListener('click', () => exportJobOrderPdf(selected));
  }
  if (!myPmDispatch && ui.mode !== 'create' && selected && canMaintain()) {
    document.querySelector('.detail')?.insertAdjacentHTML('beforeend', `<button type="button" class="detail-button danger" data-delete="/work-orders" data-delete-id="${esc(selected.work_order_id)}">${esc(t('Delete'))}</button>`);
  }
  document.getElementById('work-order-mobile-back')?.addEventListener('click', () => {
    ui.mode = 'view';
    drawWorkOrders().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  });
  bindRows();
  bindDeletes();
  document.querySelectorAll('[data-open]').forEach((button) => button.addEventListener('click', (event) => {
    event.stopPropagation();
    ui.rowKey = button.dataset.open;
    ui.mode = 'job';
    drawWorkOrders();
  }));
  document.querySelectorAll('[data-open-pm]').forEach((button) => button.addEventListener('click', () => {
    ui.pmDispatchId = Number(button.dataset.openPm);
    drawWorkOrders();
  }));
  document.getElementById('pm-dispatch-accept')?.addEventListener('click', async () => {
    const error = document.getElementById('pm-dispatch-error');
    try {
      const result = await apiRequest(`/preventive-dispatches/${myPmDispatch.id}/respond`, { method: 'POST', body: JSON.stringify({ decision: 'Accepted' }) });
      store = null;
      ui.pmDispatchId = '';
      ui.rowKey = result.work_order_id;
      ui.mode = 'job';
      toast(t('Preventive work order accepted. Enter the repair action, then submit it.'));
      await paint('work-orders');
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
    }
  });
  bindForm();
  if (!myPmDispatch && ui.mode !== 'create' && selected && isTechnician()) {
    const response = myResponse(selected);
    const panel = document.querySelector('.detail');
    if (response === 'Pending') {
      panel?.insertAdjacentHTML('beforeend', `<div class="response-actions"><button class="detail-button primary" id="accept-order" type="button">Accept</button><button class="detail-button danger" id="reject-order" type="button">Reject</button><p id="response-error" class="form-error"></p></div>`);
      const send = async (decision) => {
        try {
          await apiRequest(`/work-orders/${encodeURIComponent(selected.work_order_id)}/respond`, { method: 'POST', body: JSON.stringify({ decision }) });
          store = null;
          ui.rowKey = selected.work_order_id;
          if (decision === 'Accepted') ui.mode = 'job';
          toast(decision === 'Accepted' ? 'Work order accepted. Enter the repair action, then submit it.' : 'Work order rejected.');
          await paint('work-orders');
        } catch (error) {
          document.getElementById('response-error').textContent = error.message;
        }
      };
      document.getElementById('accept-order')?.addEventListener('click', () => send('Accepted'));
      document.getElementById('reject-order')?.addEventListener('click', () => send('Rejected'));
    } else if (response) {
      panel?.insertAdjacentHTML('beforeend', `<p class="live-note">Your response: ${esc(response)}</p>`);
    }
  }
}

function annualMarks(weeks) {
  return new Set(String(weeks || '').split(',').map((part) => part.trim()).filter(Boolean));
}

function isoDate(value) {
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${value.getFullYear()}-${month}-${day}`;
}

function weekDates(year, month, week) {
  const last = new Date(year, month, 0).getDate();
  const start = (week - 1) * 7 + 1;
  const end = week === 4 ? last : Math.min(start + 6, last);
  const dates = [];
  for (let day = start; day <= end; day += 1) dates.push(new Date(year, month - 1, day));
  return dates;
}

function repeatDates(year, every) {
  const step = Number(String(every || '').trim());
  if (!Number.isInteger(step) || step < 1 || step > 366) return [];
  const dates = [];
  const cursor = new Date(year, 0, 1);
  const end = new Date(year, 11, 31);
  while (cursor <= end) {
    dates.push(new Date(cursor));
    cursor.setDate(cursor.getDate() + step);
  }
  return dates;
}

function weekKeyFor(value) {
  const day = value.getDate();
  const week = day <= 7 ? 1 : day <= 14 ? 2 : day <= 21 ? 3 : 4;
  return `${value.getMonth() + 1}-${week}`;
}

function annualLineKey(item) {
  if (item.line_key) return item.line_key;
  item.line_key = `L${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  return item.line_key;
}

function applyRowRepeat(row) {
  const every = row.querySelector('[data-field="frequency_time"]')?.value;
  const dates = repeatDates(ui.annualYear, every);
  const driven = dates.length > 0;
  const weeks = new Set(dates.map(weekKeyFor));
  if (driven) {
    row.dataset.driven = '1';
    row.dataset.days = dates.map(isoDate).join(',');
  } else if (row.dataset.driven === '1') {
    row.dataset.driven = '';
    row.dataset.days = '';
  }
  row.querySelectorAll('[data-week]').forEach((box) => {
    if (driven) {
      box.checked = weeks.has(box.dataset.week);
      box.disabled = true;
      return;
    }
    if (row.dataset.driven !== '1' && box.disabled && canMaintain() && !row.dataset.wasDriven) box.disabled = false;
    if (!driven && row.dataset.wasDriven === '1') {
      box.checked = false;
      if (canMaintain()) box.disabled = false;
    }
  });
  row.dataset.wasDriven = driven ? '1' : '';
}

function annualLineSelect(selected, locked) {
  const lines = (store.lines || []).filter((line) => line.plant_id === ui.annualPlant)
    .sort((a, b) => String(a.line_number ?? '').localeCompare(String(b.line_number ?? ''), undefined, { numeric: true, sensitivity: 'base' }) || String(a.name).localeCompare(String(b.name)));
  const lock = locked ? ' disabled' : '';
  const options = [`<option value="">${esc(t('No line'))}</option>`].concat(lines.map((line) => {
    const label = line.name ? `${line.line_number} · ${line.name}` : String(line.line_number ?? '');
    return `<option value="${esc(line.line_id)}"${line.line_id === selected ? ' selected' : ''}>${esc(label)}</option>`;
  }));
  return `<select data-field="line_id"${lock}>${options.join('')}</select>`;
}

function annualRowHtml(item = {}, locked = false) {
  const marks = annualMarks(item.weeks);
  const lock = locked ? ' disabled' : '';
  const kind = DAY_MAINTENANCE_TYPES.includes(item.maintenance_type) ? item.maintenance_type : 'Preventive';
  const typeOptions = DAY_MAINTENANCE_TYPES.map((value) => `<option value="${value}"${kind === value ? ' selected' : ''}>${esc(t(value))}</option>`).join('');
  const weeks = ANNUAL_MONTHS.map((_, monthIndex) => [1, 2, 3, 4].map((week) => {
    const key = `${monthIndex + 1}-${week}`;
    return `<td><input type="checkbox" data-week="${key}"${marks.has(key) ? ' checked' : ''}${lock}></td>`;
  }).join('')).join('');
  const field = (name, value, placeholder) => `<input data-field="${name}" value="${esc(value || '')}" placeholder="${esc(placeholder)}"${lock}>`;
  return `<tr data-line="${esc(annualLineKey(item))}" data-days="${esc(item.days || '')}">
    <td class="annual-machine">${field('machine_code', item.machine_code, 'B-1001')}${field('machine_name', item.machine_name, t('Machine name'))}</td>
    <td class="annual-line">${annualLineSelect(item.line_id || '', locked)}</td>
    <td>${field('task', item.task, t('Task description'))}</td>
    <td><select data-field="maintenance_type"${lock}>${typeOptions}</select></td>
    <td>${field('frequency_time', item.frequency_time, '7')}</td>
    <td>${field('frequency_hours', item.frequency_hours, '500 h')}</td>
    ${weeks}
    <td>${locked ? '' : `<button type="button" class="annual-remove" data-i18n="Remove">${esc(t('Remove'))}</button>`}</td>
  </tr>`;
}

function readAnnualRows() {
  return [...document.querySelectorAll('#annual-rows tr')].map((row) => {
    const value = (name) => row.querySelector(`[data-field="${name}"]`)?.value.trim() || '';
    const weeks = [...row.querySelectorAll('[data-week]:checked')].map((box) => box.dataset.week).join(',');
    return { line_key: row.dataset.line || '', line_id: value('line_id'), machine_code: value('machine_code'), machine_name: value('machine_name'), task: value('task'), frequency_time: value('frequency_time'), frequency_hours: value('frequency_hours'), maintenance_type: value('maintenance_type') || 'Preventive', weeks, days: row.dataset.days || '' };
  });
}

function readWeekTasks() {
  const items = [];
  document.querySelectorAll('.week-day').forEach((day) => {
    const workDate = day.dataset.date;
    day.querySelectorAll('.day-task').forEach((row) => {
      const value = (name) => row.querySelector(`[data-field="${name}"]`)?.value.trim() || '';
      items.push({
        id: Number(row.dataset.id) || null,
        work_order_id: row.dataset.workOrder || '',
        released_at: row.dataset.released || '',
        work_date: workDate,
        machine_code: value('machine_code'),
        machine_name: value('machine_name'),
        task: value('task'),
        maintenance_type: value('maintenance_type') || 'Preventive',
      });
    });
  });
  return items;
}

function captureAnnual() {
  if (document.querySelector('.week-day')) ui.weekTasks = readWeekTasks();
  else if (document.getElementById('annual-rows')) ui.annualItems = readAnnualRows();
}

async function loadAnnualPlan() {
  if (!ui.annualPlant) { ui.annualItems = []; return; }
  const data = await apiRequest(`/annual-pm?plant_id=${encodeURIComponent(ui.annualPlant)}&year=${ui.annualYear}`);
  ui.annualItems = data.items || [];
  ui.annualYear = data.year || ui.annualYear;
}

async function saveAnnualPlan() {
  const error = document.getElementById('annual-error');
  if (!ui.annualPlant) {
    if (error) error.textContent = t('Choose a plant, then set the plan.');
    return;
  }
  captureAnnual();
  const items = ui.annualItems;
  try {
    const saved = await apiRequest('/annual-pm', { method: 'PUT', body: JSON.stringify({ plant_id: ui.annualPlant, year: Number(ui.annualYear), items }) });
    ui.annualItems = saved.items || [];
    store.equipment = await apiRequest('/equipment');
    toast(t(saved.new_equipment?.length ? 'The plan was saved. New equipment was added and the engineer was notified.' : 'Annual plan saved.'));
    await drawAnnualPlan();
  } catch (exception) {
    if (error) error.textContent = t(exception.message);
  }
}

function filledAnnualRows(rows) {
  return rows.filter((row) => row.task || row.machine_code || row.machine_name || row.frequency_time || row.frequency_hours);
}

function copyAnnualPlan() {
  const error = document.getElementById('annual-error');
  if (!ui.annualPlant) {
    if (error) error.textContent = t('Choose a plant, then set the plan.');
    return;
  }
  const items = filledAnnualRows(readAnnualRows());
  if (!items.length) {
    if (error) error.textContent = t('This plan has no tasks to copy.');
    return;
  }
  const plant = store.plants.find((item) => item.plant_id === ui.annualPlant);
  ui.annualCopy = {
    year: Number(ui.annualYear),
    plantId: ui.annualPlant,
    plantName: plant?.name || ui.annualPlant,
    items: items.map((item) => ({
      ...item,
      line_number: store.lines.find((line) => line.line_id === item.line_id)?.line_number ?? '',
      line_key: '',
    })),
  };
  toast(t('Plan copied. Open the other plant and paste it.'));
  drawAnnualPlan();
}

async function pasteAnnualPlan() {
  const error = document.getElementById('annual-error');
  const copy = ui.annualCopy;
  if (!copy) return;
  if (!ui.annualPlant) {
    if (error) error.textContent = t('Choose a plant, then set the plan.');
    return;
  }
  if (ui.annualPlant === copy.plantId && Number(ui.annualYear) === Number(copy.year)) {
    if (error) error.textContent = t('Paste into the other plant.');
    return;
  }
  const existing = filledAnnualRows(readAnnualRows());
  if (existing.length && !window.confirm(t('Replace the annual plan of this plant with the copied plan?'))) return;
  const lines = (store.lines || []).filter((line) => line.plant_id === ui.annualPlant);
  ui.annualWeek = '';
  ui.annualItems = copy.items.map((item) => {
    const match = lines.find((line) => String(line.line_number) === String(item.line_number) && item.line_number !== '');
    return {
      machine_code: item.machine_code,
      machine_name: item.machine_name,
      task: item.task,
      frequency_time: item.frequency_time,
      frequency_hours: item.frequency_hours,
      maintenance_type: item.maintenance_type || 'Preventive',
      weeks: item.weeks || '',
      days: Number(ui.annualYear) === Number(copy.year) ? (item.days || '') : '',
      line_id: match?.line_id || '',
      line_key: '',
    };
  });
  await drawAnnualPlan();
  await saveAnnualPlan();
}

function dayTaskHtml(task = {}, locked = false) {
  const sent = Boolean(task.released_at);
  const lock = locked ? ' disabled' : '';
  const sentLock = locked || sent ? ' disabled' : '';
  const kind = DAY_MAINTENANCE_TYPES.includes(task.maintenance_type) ? task.maintenance_type : 'Preventive';
  const equipment = store.equipment.filter((item) => item.plant_id === ui.annualPlant);
  const options = equipment.map((item) => `<option value="${esc(item.equipment_id)}">${esc(item.equipment_id)} — ${esc(item.name)}</option>`).join('');
  const field = (name, value, placeholder) => `<input data-field="${name}" value="${esc(value || '')}" placeholder="${esc(placeholder)}"${lock}>`;
  const typeOptions = DAY_MAINTENANCE_TYPES.map((value) => `<option value="${value}"${kind === value ? ' selected' : ''}>${esc(t(value))}</option>`).join('');
  return `<div class="day-task" data-id="${esc(task.id || '')}" data-work-order="${esc(task.work_order_id || '')}" data-released="${esc(task.released_at || '')}">
    ${locked ? '' : `<label>${esc(t('Registered equipment'))}<select class="equip-pick"><option value="">${esc(t('Choose registered equipment'))}</option>${options}</select></label>`}
    <label>${esc(t('Equipment number'))}${field('machine_code', task.machine_code, 'B-1001')}</label>
    <label>${esc(t('Equipment name'))}${field('machine_name', task.machine_name, t('Equipment name'))}</label>
    <label>${esc(t('Maintenance type'))}<select data-field="maintenance_type"${sentLock}>${typeOptions}</select></label>
    <label class="day-work">${esc(t('Work to be done'))}<textarea data-field="task" rows="2" placeholder="${esc(t('Work to be done'))}"${lock}>${esc(task.task || '')}</textarea></label>
    <p class="day-release" hidden></p>
    ${locked ? '' : `<button type="button" class="annual-remove day-remove">${esc(t('Remove'))}</button>`}
  </div>`;
}

function bindDayTask(row) {
  const codeInput = row.querySelector('[data-field="machine_code"]');
  const nameInput = row.querySelector('[data-field="machine_name"]');
  if (codeInput && nameInput) bindEquipmentCode(codeInput, nameInput);
  row.querySelector('.equip-pick')?.addEventListener('change', (event) => {
    const found = store.equipment.find((item) => item.equipment_id === event.target.value);
    if (!found) return;
    row.querySelector('[data-field="machine_code"]').value = found.equipment_id;
    row.querySelector('[data-field="machine_name"]').value = found.name;
  });
  row.querySelector('[data-field="maintenance_type"]')?.addEventListener('change', () => refreshDayNote(row));
  refreshDayNote(row);
  row.querySelector('.day-remove')?.addEventListener('click', () => {
    const list = row.parentElement;
    row.remove();
    if (!list.querySelector('.day-task')) {
      list.insertAdjacentHTML('beforeend', dayTaskHtml());
      bindDayTask(list.lastElementChild);
    }
  });
}

async function loadWeekTasks() {
  const [month, week] = String(ui.annualWeek || '').split('-').map(Number);
  const dates = weekDates(ui.annualYear, month, week);
  if (!ui.annualPlant || !dates.length) { ui.weekTasks = []; return; }
  const from = isoDate(dates[0]);
  const to = isoDate(dates[dates.length - 1]);
  ui.weekTasks = await apiRequest(`/annual-pm/days?plant_id=${encodeURIComponent(ui.annualPlant)}&year=${ui.annualYear}&date_from=${from}&date_to=${to}`);
}

async function saveWeekTasks() {
  const error = document.getElementById('annual-error');
  const [month, week] = String(ui.annualWeek || '').split('-').map(Number);
  const dates = weekDates(ui.annualYear, month, week);
  if (!ui.annualPlant || !dates.length) return;
  const items = readWeekTasks();
  const unknown = items.filter((item) => (item.maintenance_type || 'Preventive') === 'Preventive' && item.machine_code && item.machine_name && !equipmentByCode(item.machine_code));
  try {
    ui.weekTasks = await apiRequest('/annual-pm/days', { method: 'PUT', body: JSON.stringify({ plant_id: ui.annualPlant, year: Number(ui.annualYear), date_from: isoDate(dates[0]), date_to: isoDate(dates[dates.length - 1]), items }) });
    store.equipment = await apiRequest('/equipment');
    toast(t(unknown.length ? 'The plan was saved. New equipment was added and the engineer was notified.' : 'Week tasks saved.'));
    drawWeekForm();
  } catch (exception) {
    if (error) error.textContent = t(exception.message);
  }
}

function dayBefore(iso) {
  const [year, month, day] = String(iso).slice(0, 10).split('-').map(Number);
  const value = new Date(year, month - 1, day);
  value.setDate(value.getDate() - 1);
  return isoDate(value);
}

function refreshDayNote(row) {
  const note = row.querySelector('.day-release');
  const type = row.querySelector('[data-field="maintenance_type"]')?.value || 'Preventive';
  if (!note) return;
  if (type !== 'Corrective') {
    note.hidden = true;
    return;
  }
  note.hidden = false;
  if (row.dataset.released) {
    note.textContent = `${row.dataset.workOrder} · ${t('Sent to all technicians')}`;
    return;
  }
  if (row.dataset.workOrder) {
    const day = row.closest('.week-day')?.dataset.date;
    note.textContent = `${row.dataset.workOrder} · ${t('Sends to all technicians on')} ${fmtDate(dayBefore(day))}`;
    return;
  }
  note.textContent = t('Saving creates the work order and sends it to all technicians one day before this date.');
}

function drawWeekForm() {
  const locked = !canMaintain();
  const [month, week] = String(ui.annualWeek).split('-').map(Number);
  const dates = weekDates(ui.annualYear, month, week);
  const plant = store.plants.find((item) => item.plant_id === ui.annualPlant);
  const first = dates[0];
  const last = dates[dates.length - 1];
  const taskCount = ui.weekTasks.filter((item) => item.task).length;
  document.getElementById('page-subtitle').textContent = t('Add one or more tasks for each day: equipment number, equipment name, maintenance type, and the work to be done.');
  const action = document.getElementById('primary-action');
  action.hidden = true;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Week', String(week), '◷', 'blue', ''],
    [ANNUAL_MONTHS[month - 1], String(dates.length), '▧', 'orange', ''],
    ['Year', String(ui.annualYear), '▣', 'purple', ''],
    ['Plant', plant?.name || '—', '▣', 'blue', ''],
    ['Day tasks', String(taskCount), '⚙', 'green', ''],
    ['From', first ? fmtDate(isoDate(first)) : '—', '◷', 'orange', ''],
  ]);
  const days = dates.map((value) => {
    const key = isoDate(value);
    const tasks = ui.weekTasks.filter((item) => String(item.work_date).slice(0, 10) === key);
    const rows = (tasks.length ? tasks : [{}]).map((task) => dayTaskHtml(task, locked)).join('');
    return `<section class="week-day" data-date="${key}">
      <header><div><b>${esc(t(WEEKDAYS[value.getDay()]))}</b><small>${esc(fmtDate(key))}</small></div>${locked ? '' : `<button type="button" class="detail-button day-add">${esc(t('Add another task'))}</button>`}</header>
      <div class="day-tasks">${rows}</div>
    </section>`;
  }).join('');
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<section class="panel annual-plan">
    <div class="annual-bar">
      <button type="button" id="week-back" class="detail-button">${esc(t('Back to annual plan'))}</button>
      <b class="annual-title">${esc(t('Week'))} ${week} · ${esc(t(ANNUAL_MONTHS[month - 1]))} ${esc(ui.annualYear)}${formNo('annual_plan') ? ` · ${esc(formNo('annual_plan'))}` : ''}</b>
    </div>
    <p class="kpi-note">${esc(fmtDate(isoDate(first)))} – ${esc(fmtDate(isoDate(last)))} · ${dates.length} ${esc(t('days'))}</p>
    <div class="week-days">${days}</div>
    ${locked ? '' : `<div class="week-save-bar"><button type="button" class="detail-button primary" id="week-save-bottom">${esc(t('Save'))}</button><p class="live-note">${esc(t('Saves every task entered on the days of this week.'))}</p></div>`}
    <p id="annual-error" class="form-error"></p>
  </section>`;
  document.querySelectorAll('.day-task').forEach(bindDayTask);
  document.querySelectorAll('.day-add').forEach((button) => button.addEventListener('click', () => {
    const list = button.closest('.week-day').querySelector('.day-tasks');
    list.insertAdjacentHTML('beforeend', dayTaskHtml());
    bindDayTask(list.lastElementChild);
  }));
  document.getElementById('week-save-bottom')?.addEventListener('click', () => { saveWeekTasks(); });
  document.getElementById('week-back')?.addEventListener('click', () => {
    ui.annualWeek = '';
    ui.weekTasks = [];
    drawAnnualPlan();
  });
}

const PLAN_COLORS = ['#318653', '#c5a72e', '#1d6040', '#e0c85a', '#5b8064', '#8c7922', '#7c9b7f', '#d6bd49'];

function horizonTasks(bucket, emptyText, showPlant = false) {
  const rows = bucket?.items || [];
  if (!rows.length) return `<p class="empty">${esc(t(emptyText))}</p>`;
  const list = rows.map((item) => `<li><b>${esc(item.machine_code || '—')} — ${esc(item.machine_name || '—')}</b><small>${esc(fmtDate(item.work_date))} · ${esc(t(item.maintenance_type || 'Preventive'))}${showPlant && item.plant_name ? ` · ${esc(item.plant_name)}` : ''}</small><span>${esc(item.task || '')}</span></li>`).join('');
  const more = (bucket.count || rows.length) > rows.length ? `<p class="empty">${esc(t('Showing'))} ${rows.length} ${esc(t('of'))} ${bucket.count}</p>` : '';
  return `<ol>${list}</ol>${more}`;
}

function annualHorizon(overview, viewOnly = false) {
  const plants = overview?.plants || [];
  const parts = plants.filter((item) => item.tasks > 0).map((item, index) => ({
    name: `${item.name} · ${item.tasks}`,
    value: item.tasks,
    color: PLAN_COLORS[index % PLAN_COLORS.length],
  }));
  const total = parts.reduce((sum, item) => sum + item.value, 0);
  const chart = total
    ? donut(parts, total)
    : `<p class="empty">${esc(t('No annual tasks for this year.'))}</p>`;
  const quiet = plants.filter((item) => !item.tasks).map((item) => item.name).join(', ');
  const outside = overview && overview.in_year === false
    ? `<p class="empty">${esc(t('Today is outside the selected year.'))}</p>`
    : '';
  const needsPlant = !viewOnly && !ui.annualPlant
    ? `<p class="empty">${esc(t('Choose a plant, then set the plan.'))}</p>`
    : '';
  const block = (title, detail, body) => `<section class="plan-panel"><h3>${esc(t(title))}</h3>${detail ? `<small>${detail}</small>` : ''}${needsPlant || outside || body}</section>`;
  const weekDetail = overview?.week_from ? `${t('Week')} ${overview.week_number} · ${fmtDate(overview.week_from)} – ${fmtDate(overview.week_to)}` : '';
  const monthName = ANNUAL_MONTHS[(overview?.month_number || 1) - 1] || '';
  const yearLabel = viewOnly ? new Date().getFullYear() : ui.annualYear;
  const cards = `
    ${block("Today's task", fmtDate(overview?.on), horizonTasks(overview?.today, 'No task falls on this day.', viewOnly))}
    ${block("This week's plan", weekDetail, horizonTasks(overview?.week, 'No tasks fall in this week.', viewOnly))}
    ${block("This month's plan", `${t(monthName)} ${yearLabel}`, horizonTasks(overview?.month, 'No tasks fall in this month.', viewOnly))}`;
  if (viewOnly) return `<div class="plan-horizon">${cards}</div>`;
  return `<div class="plan-horizon">${cards}
    <section class="plan-panel plan-donut"><h3>${esc(t('Annual plans by plant'))}</h3><p class="empty">${esc(t('Each slice is a plant. Its size is the number of maintenance tasks in that plant annual plan.'))}</p>${chart}${quiet ? `<p class="empty">${esc(quiet)} · 0</p>` : ''}</section>
  </div>`;
}

async function drawTechnicianSchedule() {
  ui.annualWeek = '';
  document.getElementById('primary-action').hidden = true;
  document.getElementById('page-subtitle').textContent = t('Tasks for today, this week, and this month.');
  const year = new Date().getFullYear();
  let overview = { today: { count: 0, items: [] }, week: { count: 0, items: [] }, month: { count: 0, items: [] }, in_year: true, on: isoDate(new Date()), month_number: new Date().getMonth() + 1 };
  try {
    overview = await apiRequest(`/annual-pm/overview?year=${year}`);
  } catch (exception) {
    document.getElementById('metric-grid').innerHTML = '';
    const workspace = document.getElementById('workspace');
    workspace.hidden = false;
    workspace.className = 'workspace';
    workspace.innerHTML = `<section class="panel"><p class="live-note">${esc(t(exception.message))}</p></section>`;
    return;
  }
  document.getElementById('metric-grid').innerHTML = annualHorizon(overview, true);
  const workspace = document.getElementById('workspace');
  workspace.className = 'workspace';
  workspace.innerHTML = '';
  workspace.hidden = true;
}

function enableAnnualPlanEdgeScroll() {
  const scroller = document.querySelector('.annual-scroll');
  if (!scroller) return;
  scroller.style.scrollBehavior = 'auto';
  const edgeSize = 48;
  let direction = 0;
  let speed = 0;
  let frame = 0;
  const stop = () => {
    direction = 0;
    speed = 0;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };
  const step = () => {
    if (!direction) { frame = 0; return; }
    const before = scroller.scrollLeft;
    scroller.scrollLeft += direction * speed;
    if (scroller.scrollLeft === before) { stop(); return; }
    frame = requestAnimationFrame(step);
  };
  scroller.addEventListener('mousemove', (event) => {
    const bounds = scroller.getBoundingClientRect();
    const maxScroll = scroller.scrollWidth - scroller.clientWidth;
    if (maxScroll <= 0) { stop(); return; }
    const fromLeft = event.clientX - bounds.left;
    const fromRight = bounds.right - event.clientX;
    if (fromRight <= edgeSize && scroller.scrollLeft < maxScroll) {
      direction = 1;
      speed = 2 + 8 * Math.min(1, (edgeSize - fromRight) / edgeSize);
    } else if (fromLeft <= edgeSize && scroller.scrollLeft > 0) {
      direction = -1;
      speed = 2 + 8 * Math.min(1, (edgeSize - fromLeft) / edgeSize);
    } else {
      stop();
      return;
    }
    if (!frame) frame = requestAnimationFrame(step);
  });
  scroller.addEventListener('mouseleave', stop);
}

async function drawAnnualPlan() {
  if (isTechnician()) return drawTechnicianSchedule();
  if (ui.annualPlant && store?.plants && !store.plants.some((plant) => plant.plant_id === ui.annualPlant && plant.active !== false)) {
    ui.annualPlant = '';
    ui.annualItems = [];
    ui.annualWeek = '';
  }
  if (ui.annualWeek && ui.annualPlant) return drawWeekForm();
  ui.annualWeek = '';
  const locked = !canMaintain();
  const items = ui.annualItems.length || !ui.annualPlant || locked ? ui.annualItems : [{}];
  document.getElementById('page-subtitle').textContent = t('Choose a plant, then set the annual plan.');
  document.getElementById('primary-action').hidden = true;
  let overview = { today: { count: 0, items: [] }, week: { count: 0, items: [] }, month: { count: 0, items: [] }, plants: [], in_year: true, on: isoDate(new Date()), month_number: new Date().getMonth() + 1 };
  try {
    const params = new URLSearchParams({ year: String(ui.annualYear) });
    if (ui.annualPlant) params.set('plant_id', ui.annualPlant);
    overview = await apiRequest(`/annual-pm/overview?${params}`);
  } catch (exception) {
    overview.error = exception.message;
  }
  document.getElementById('metric-grid').innerHTML = annualHorizon(overview);
  const monthHead = ANNUAL_MONTHS.map((month) => `<th colspan="4">${esc(t(month))}</th>`).join('');
  const weekHead = ANNUAL_MONTHS.map((_, monthIndex) => [1, 2, 3, 4].map((week) => `<th><button type="button" class="week-open" data-open-week="${monthIndex + 1}-${week}">${week}</button></th>`).join('')).join('');
  const options = openPlants().map((item) => `<option value="${esc(item.plant_id)}"${item.plant_id === ui.annualPlant ? ' selected' : ''}>${esc(item.name)}</option>`).join('');
  const rows = !ui.annualPlant
    ? `<tr><td class="annual-empty" colspan="55">${esc(t('Choose a plant, then set the plan.'))}</td></tr>`
    : (items.length ? items.map((item) => annualRowHtml(item, locked)).join('') : `<tr><td class="annual-empty" colspan="55">${esc(t('No records yet'))}</td></tr>`);
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<section class="panel annual-plan"><div class="annual-plan-header">${tabsHtml(['Annual plan', 'Due tasks'])}
    <div class="annual-bar">
      <label>${esc(t('Plant'))}<select id="annual-plant"><option value="">${esc(t('Choose a plant'))}</option>${options}</select></label>
      <label>${esc(t('Year'))}<input id="annual-year" type="number" min="2000" max="2100" value="${esc(ui.annualYear)}"${locked ? ' disabled' : ''}></label>
      ${locked ? '' : `<button type="button" id="annual-add" class="detail-button">${esc(t('Add task'))}</button><button type="button" id="annual-copy" class="detail-button">${esc(t('Copy plan'))}</button><button type="button" id="annual-paste" class="detail-button"${ui.annualCopy ? '' : ' disabled'}>${esc(ui.annualCopy ? `${t('Paste plan')} · ${ui.annualCopy.plantName}` : t('Paste plan'))}</button>`}
      <button type="button" id="annual-export" class="detail-button">${esc(t('Export'))}</button>
      ${locked ? '' : `<button type="button" id="annual-save" class="detail-button primary">${esc(t('Save plan'))}</button>`}
    </div>
    <h2 class="annual-title">${esc(t('Annual preventive maintenance plan'))}${formNo('annual_plan') ? ` · ${esc(formNo('annual_plan'))}` : ''}</h2></div>
    <div class="annual-scroll"><table class="annual-sheet">
      <thead><tr><th rowspan="2">${esc(t('Machine name'))}</th><th rowspan="2">${esc(t('Line number'))}</th><th rowspan="2">${esc(t('Task description'))}</th><th rowspan="2">${esc(t('Maintenance type'))}</th><th colspan="2">${esc(t('Frequency'))}</th>${monthHead}<th rowspan="2"></th></tr>
      <tr><th>${esc(t('Every (days)'))}</th><th>${esc(t('By running hours'))}</th>${weekHead}</tr></thead>
      <tbody id="annual-rows">${rows}</tbody>
    </table></div>
    <p class="kpi-note">${esc(t('Enter how many days between each repeat. The task is placed on those dates with its maintenance type.'))}</p>
    <p id="annual-error" class="form-error"></p>
  </section>`;
  enableAnnualPlanEdgeScroll();
  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => {
    captureAnnual();
    ui.tab = button.dataset.tab;
    ui.mode = 'view';
    draw(ui.page);
  }));
  document.querySelectorAll('.week-open').forEach((button) => button.addEventListener('click', () => {
    if (!ui.annualPlant) {
      const error = document.getElementById('annual-error');
      if (error) error.textContent = t('Choose a plant, then set the plan.');
      return;
    }
    captureAnnual();
    ui.annualWeek = button.dataset.openWeek;
    loadWeekTasks().then(() => drawAnnualPlan()).catch((exception) => {
      const error = document.getElementById('annual-error');
      if (error) error.textContent = exception.message;
    });
  }));
  document.getElementById('annual-plant')?.addEventListener('change', async (event) => {
    ui.annualWeek = '';
    ui.annualPlant = event.target.value;
    try { await loadAnnualPlan(); await drawAnnualPlan(); }
    catch (exception) { const error = document.getElementById('annual-error'); if (error) error.textContent = exception.message; }
  });
  document.getElementById('annual-year')?.addEventListener('change', async (event) => {
    ui.annualWeek = '';
    ui.annualYear = Number(event.target.value) || new Date().getFullYear();
    try { await loadAnnualPlan(); await drawAnnualPlan(); }
    catch (exception) { const error = document.getElementById('annual-error'); if (error) error.textContent = exception.message; }
  });
  document.getElementById('annual-add')?.addEventListener('click', () => {
    ui.annualItems = readAnnualRows();
    ui.annualItems.push({ machine_code: '', machine_name: '', task: '', frequency_time: '', frequency_hours: '', maintenance_type: 'Preventive', line_id: '', weeks: '' });
    drawAnnualPlan();
  });
  document.getElementById('annual-copy')?.addEventListener('click', copyAnnualPlan);
  document.getElementById('annual-paste')?.addEventListener('click', () => { pasteAnnualPlan(); });
  document.getElementById('annual-export')?.addEventListener('click', () => { exportAnnualPlan(); });
  document.getElementById('annual-save')?.addEventListener('click', () => { saveAnnualPlan(); });
  document.querySelectorAll('#annual-rows tr[data-line]').forEach((row) => {
    applyRowRepeat(row);
    row.querySelector('[data-field="frequency_time"]')?.addEventListener('input', () => applyRowRepeat(row));
    const codeInput = row.querySelector('[data-field="machine_code"]');
    const nameInput = row.querySelector('[data-field="machine_name"]');
    if (codeInput && nameInput) bindEquipmentCode(codeInput, nameInput);
  });
  document.querySelectorAll('.annual-remove').forEach((button) => button.addEventListener('click', () => {
    const rows = readAnnualRows();
    const index = [...document.querySelectorAll('.annual-remove')].indexOf(button);
    rows.splice(index, 1);
    ui.annualItems = rows;
    drawAnnualPlan();
  }));
}

async function drawPlans() {
  if (isTechnician()) return drawTechnicianSchedule();
  if (!['Due tasks', 'Due Today', 'Due This Week', 'Due This Month', 'Overdue', 'Completed', 'All PM Tasks'].includes(ui.tab)) return drawAnnualPlan();
  const action = document.getElementById('primary-action');
  action.hidden = true;
  document.getElementById('page-subtitle').textContent = t('Scheduled tasks from the annual plan.');
  const params = new URLSearchParams({ year: String(ui.annualYear || new Date().getFullYear()) });
  if (ui.annualPlant) params.set('plant_id', ui.annualPlant);
  const due = await apiRequest(`/annual-pm/due?${params}`);
  const all = due.items || [];
  const rows = all.filter((item) => {
    if (ui.tab === 'Due Today') return item.status === 'Due Today';
    if (ui.tab === 'Due This Week') return item.status === 'Due Today' || item.status === 'Due This Week';
    if (ui.tab === 'Due This Month') return ['Due Today', 'Due This Week', 'Due This Month'].includes(item.status);
    if (ui.tab === 'Overdue') return item.status === 'Overdue';
    if (ui.tab === 'Missed') return item.status === 'Missed';
    if (ui.tab === 'Completed') return item.status === 'Completed';
    return true;
  });
  const compliance = due.compliance == null ? '—' : `${numberText(due.compliance, 1)}%`;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Total PM Tasks', String(due.total || 0), '▣', 'blue', ''],
    ['Due This Month', String(due.due_month || 0), '▧', 'orange', ''],
    ['Overdue', String(due.overdue || 0), '◷', 'red', ''],
    ['Completed', String(due.completed || 0), '✓', 'green', ''],
    ['Compliance (%)', compliance, '◈', 'purple', ''],
  ]);
  const body = rows.map((item) => `<tr data-row="${esc(item.id)}">${cell(esc(item.machine_code || '—'), true)}${cell(esc(item.machine_name || '—'))}${cell(esc(item.task || '—'))}${cell(liveBadge(item.maintenance_type))}${cell(fmtDate(item.work_date))}${cell(liveBadge(item.status))}${cell(esc(item.plant_name || '—'))}</tr>`);
  document.getElementById('metric-grid').insertAdjacentHTML('beforeend', metrics([['Missed', String(due.missed || 0), '×', 'red', '']]));
  document.getElementById('workspace').className = 'workspace due-board';
  document.getElementById('workspace').innerHTML = `<section class="panel">${tabsHtml(['Annual plan', 'Due tasks', 'Due Today', 'Due This Week', 'Due This Month', 'Overdue', 'Missed', 'Completed'])}${tableShell(['Equipment number', 'Equipment name', 'Task description', 'Maintenance type', 'Date', 'Status', 'Plant'], body, shown(rows.length, all.length, 'PM tasks'))}</section>`;
  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => {
    ui.tab = button.dataset.tab;
    ui.mode = 'view';
    ui.rowKey = '';
    draw(ui.page);
  }));
}

function drawPlants() {
  const rows = store.plants.filter((plant) => ui.tab === 'All Plants' || (ui.tab === 'Active' ? plant.active !== false : plant.active === false));
  const selected = rows.find((plant) => plant.plant_id === ui.rowKey) || rows[0];
  const plantLines = store.lines.filter((line) => line.plant_id === selected?.plant_id).sort((a, b) => String(a.line_number ?? '').localeCompare(String(b.line_number ?? ''), undefined, { numeric: true, sensitivity: 'base' }));
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Plants', String(store.plants.length), '▣', 'blue', ''],
    ['Active Plants', String(store.plants.filter((plant) => plant.active !== false).length), '✓', 'green', ''],
    ['Production Lines', String(store.lines.length), '☰', 'orange', ''],
    ['Lines In View', String(selected ? plantLines.length : 0), '№', 'purple', ''],
    ['Equipment', String(store.equipment.length), '⚙', 'blue', ''],
    ['Plants Without Lines', String(store.plants.filter((plant) => !store.lines.some((line) => line.plant_id === plant.plant_id)).length), '!', 'red', ''],
  ]);
  const body = rows.map((plant) => {
    const count = store.lines.filter((line) => line.plant_id === plant.plant_id).length;
    return `<tr data-row="${esc(plant.plant_id)}" class="${selected && selected.plant_id === plant.plant_id ? 'selected' : ''}">${cell(esc(plant.plant_id), true)}${cell(esc(plant.name))}${cell(esc(plant.order_code || '—'), true)}${cell(String(count))}${cell(liveBadge(plant.active === false ? 'Inactive' : 'Active'))}</tr>`;
  });
  const lineRows = plantLines.map((line) => {
    const sections = lineSections(line.line_id);
    const chips = sections.map((section) => {
      const count = store.equipment.filter((item) => item.section_id === section.section_id).length;
      const remove = canMaintain() ? `<button type="button" class="detail-button danger" data-delete="/sections" data-delete-id="${esc(section.section_id)}" data-delete-keep="1" data-delete-note="Delete this section? Equipment stays on the line.">${esc(t('Delete'))}</button>` : '';
      return `<span class="section-chip"><b>${esc(section.name)}</b><small>${count}</small>${remove}</span>`;
    }).join('') || `<p class="live-note">${esc(t('No sections on this line yet.'))}</p>`;
    const add = canMaintain() ? `<form class="section-form" data-line="${esc(line.line_id)}"><input name="name" required placeholder="${esc(t('Section name'))}"><button class="detail-button primary" type="submit">${esc(t('Add section'))}</button><p class="form-error section-error"></p></form>` : '';
    const title = `${esc(t('Line'))} ${esc(line.line_number ?? '—')}${line.name ? ` · ${esc(line.name)}` : ''}`;
    return `<div class="line-block"><div class="line-head"><b>${title}</b>${canMaintain() ? `<button type="button" class="detail-button danger" data-delete="/lines" data-delete-id="${esc(line.line_id)}" data-delete-keep="1">${esc(t('Delete'))}</button>` : ''}</div><div class="section-list">${chips}</div>${add}</div>`;
  }).join('') || `<p class="live-note">${esc(t('No records yet'))}</p>`;
  const lineForm = selected && canMaintain() ? `<form id="line-form" class="live-form"><div class="assign-block"><b>Add production line</b></div><label>Line number<input name="line_number" type="text" maxlength="40" pattern="[A-Za-z0-9]+" title="Use English letters and numbers only" autocomplete="off" required></label><label>Name<input name="name" placeholder="Optional"></label><button class="detail-button primary" type="submit">Add line</button><p id="line-error" class="form-error"></p></form>` : '';
  const statusForm = selected && canMaintain() ? `<form id="plant-status" class="live-form"><label>${esc(t('Plant name'))}<input name="name" value="${esc(selected.name || '')}" required maxlength="150"></label><label>${esc(t('Work order code'))}<input name="order_code" value="${esc(selected.order_code || '')}" required maxlength="12" placeholder="FM1"></label><label>${esc(t('Status'))}<select name="active">${plantStatusOptions(selected.active)}</select></label><button class="detail-button primary" type="submit">${esc(t('Save'))}</button><p class="live-note">${esc(t('Each plant keeps its own sequence. FM1 in 2026 starts at FM12026-001.'))}</p><p id="plant-status-error" class="form-error"></p></form>` : '';
  const accessBoxes = (store.technicians || []).map((tech) => {
    const checked = (tech.plant_ids || []).includes(selected?.plant_id);
    return `<label><input type="checkbox" name="technician_ids" value="${esc(tech.technician_id)}"${checked ? ' checked' : ''}> ${esc(tech.name)}</label>`;
  }).join('') || `<span>${esc(t('No technicians'))}</span>`;
  const accessForm = selected && canMaintain()
    ? `<form id="plant-access" class="live-form"><div class="assign-block"><b>${esc(t('Technician plant access'))}</b></div><p class="live-note">${esc(t('Checked technicians can select this plant on daily and lubrication reports.'))}</p><div class="assignee-list">${accessBoxes}</div><button class="detail-button primary" type="submit">${esc(t('Save access'))}</button><p id="plant-access-error" class="form-error"></p></form>`
    : '';
  const detail = ui.mode === 'create' ? plantForm() : `<aside class="panel detail"><h2>Plant Details</h2><div class="detail-top"><div class="machine">▣</div>${liveBadge(selected?.active === false ? 'Inactive' : 'Active')}<h3>${esc(selected?.plant_id || '—')}</h3><p>${esc(selected?.name || '')}</p></div><div class="detail-list">${lineRows}</div>${lineForm}${statusForm}${accessForm}</aside>`;
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<section class="panel">${tabsHtml(['All Plants', 'Active', 'Inactive'])}${tableShell(['Plant Code', 'Plant Name', 'Work order code', 'Production Lines', 'Status'], body, shown(rows.length, store.plants.length, 'plants'))}</section>${detail}`;
  if (selected && canMaintain() && ui.mode !== 'create') {
    document.querySelector('.detail')?.insertAdjacentHTML('beforeend', `<button type="button" class="detail-button danger" data-delete="/plants" data-delete-id="${esc(selected.plant_id)}" data-delete-note="Delete this plant? Its equipment, maintenance history, and KPI charts will be removed.">${esc(t('Delete'))}</button>`);
  }
  bindRows();
  bindForm();
  bindDeletes();
  document.getElementById('line-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = document.getElementById('line-error');
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      await apiRequest('/lines', { method: 'POST', body: JSON.stringify({ plant_id: selected.plant_id, line_number: data.line_number.trim().toUpperCase(), name: data.name || null, active: true }) });
      store = null;
      ui.rowKey = selected.plant_id;
      ui.mode = 'view';
      toast(t('Production line added.'));
      await paint('plants');
    } catch (exception) {
      error.textContent = t(exception.message);
    }
  });
  document.querySelectorAll('.section-form').forEach((form) => form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.section-error');
    const name = String(new FormData(form).get('name') || '').trim();
    try {
      await apiRequest('/sections', { method: 'POST', body: JSON.stringify({ line_id: form.dataset.line, name }) });
      store = null;
      ui.rowKey = selected.plant_id;
      ui.mode = 'view';
      toast(t('Section added.'));
      await paint('plants');
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
    }
  }));
  document.getElementById('plant-status')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = document.getElementById('plant-status-error');
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      await apiRequest(`/plants/${encodeURIComponent(selected.plant_id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: String(data.name || '').trim(),
          active: data.active !== 'false',
          order_code: data.order_code,
        }),
      });
      store = null;
      ui.rowKey = selected.plant_id;
      ui.mode = 'view';
      toast(t('Saved.'));
      await paint('plants');
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
    }
  });
  document.getElementById('plant-access')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = document.getElementById('plant-access-error');
    const technicianIds = [...event.currentTarget.querySelectorAll('input[name="technician_ids"]:checked')].map((box) => box.value);
    try {
      await apiRequest(`/plants/${encodeURIComponent(selected.plant_id)}/technicians`, {
        method: 'PUT',
        body: JSON.stringify({ technician_ids: technicianIds }),
      });
      store.technicians = await apiRequest('/technicians');
      ui.rowKey = selected.plant_id;
      ui.mode = 'view';
      toast(t('Technician plant access saved.'));
      await paint('plants');
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
    }
  });
}

function plantStatusOptions(active) {
  const current = active === false ? 'false' : 'true';
  return [['true', 'Active plant'], ['false', 'Inactive plant']].map(([value, label]) => `<option value="${value}"${value === current ? ' selected' : ''}>${esc(t(label))}</option>`).join('');
}

function plantForm() {
  return formPanel('Add Plant', [
    field('Plant code', '<input name="plant_id" required>'),
    field('Plant name', '<input name="name" required>'),
    field('Work order code', '<input name="order_code" required maxlength="12" placeholder="FM1">'),
    field('Status', `<select name="active">${plantStatusOptions(true)}</select>`),
  ].join(''));
}

function equipmentTabs() {
  const pending = (store.pending || []).length;
  const labels = ['All Equipment', ...(canMaintain() ? ['From reports'] : []), 'Critical Assets', 'Out of Service', 'Under Maintenance'];
  return `<div class="tabs">${labels.map((label) => {
    const text = label === 'From reports' ? `${t(label)} (${pending})` : t(label);
    return `<button class="tab${ui.tab === label ? ' active' : ''}" data-tab="${esc(label)}" type="button">${esc(text)}</button>`;
  }).join('')}</div>`;
}

function categoryEquipmentForPlan() {
  const needle = String(ui.equipmentQuery || '').trim().toLowerCase();
  if (!needle) return { categories: [], equipment: [] };
  const scopedEquipment = visibleEquipment('');
  const categories = [...new Set(scopedEquipment.map((item) => String(item.equipment_type || item.category || '').trim())
    .filter((category) => category && category.toLowerCase().includes(needle)))];
  const categoryKeys = new Set(categories.map((category) => category.toLowerCase()));
  return {
    categories,
    equipment: scopedEquipment.filter((item) => categoryKeys.has(String(item.equipment_type || item.category || '').trim().toLowerCase())),
  };
}

function openCategoryPmPlan(categories, equipment) {
  const plantName = (item) => store.plants.find((plant) => plant.plant_id === item.plant_id)?.name || item.plant_id || t('No plant');
  const options = equipment.map((item, index) => {
    const line = lineText(store.lines.find((row) => row.line_id === item.line_id));
    return `<label class="category-pm-equipment"><input type="checkbox" value="${index}" checked><span><b>${esc(item.equipment_id)} — ${esc(item.name)}</b><small>${esc(item.equipment_type || item.category || '')} · ${esc(plantName(item))}${line ? ` · ${esc(line)}` : ''}</small></span></label>`;
  }).join('');
  const overlay = document.createElement('div');
  overlay.className = 'category-pm-overlay';
  const maintenanceTypeOptions = DAY_MAINTENANCE_TYPES.map((type) => `<option value="${esc(type)}"${type === 'Preventive' ? ' selected' : ''}>${esc(t(type))}</option>`).join('');
  overlay.innerHTML = `<section class="category-pm-dialog" role="dialog" aria-modal="true" aria-labelledby="category-pm-title"><header><div><h2 id="category-pm-title">${esc(t('Create maintenance plan for category'))}</h2><p>${esc(categories.join(' · '))} · ${equipment.length} ${esc(t('equipment'))}</p></div><button type="button" class="category-pm-close" aria-label="${esc(t('Close'))}">×</button></header><form id="category-pm-form" class="live-form"><div class="category-pm-fields"><label>${esc(t('Year'))}<input name="year" type="number" min="2000" max="2100" value="${new Date().getFullYear()}" required></label><label>${esc(t('Maintenance type'))}<select name="maintenance_type" required>${maintenanceTypeOptions}</select></label><label>${esc(t('Every (days)'))}<input name="frequency_time" type="number" min="1" max="366" required placeholder="30"></label><label>${esc(t('By running hours'))}<input name="frequency_hours" inputmode="decimal" maxlength="40" placeholder="500 h"></label></div><label class="category-pm-task">${esc(t('Task description'))}<textarea name="task" rows="3" required placeholder="${esc(t('Task description'))}"></textarea></label><div class="category-pm-list-head"><b>${esc(t('Equipment in this category'))}</b><button type="button" id="category-pm-toggle">${esc(t('Select none'))}</button></div><div class="category-pm-list">${options}</div><p id="category-pm-error" class="form-error"></p><footer><button type="button" class="detail-button" id="category-pm-cancel">${esc(t('Cancel'))}</button><button type="submit" class="detail-button primary" id="category-pm-save">${esc(t('Save to plant annual plans'))}</button></footer></form></section>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('.category-pm-close')?.addEventListener('click', close);
  overlay.querySelector('#category-pm-cancel')?.addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  overlay.querySelector('#category-pm-toggle')?.addEventListener('click', (event) => {
    const boxes = [...overlay.querySelectorAll('.category-pm-list input[type="checkbox"]')];
    const select = boxes.some((box) => !box.checked);
    boxes.forEach((box) => { box.checked = select; });
    event.currentTarget.textContent = t(select ? 'Select none' : 'Select all');
  });
  overlay.querySelector('#category-pm-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const error = overlay.querySelector('#category-pm-error');
    const button = overlay.querySelector('#category-pm-save');
    const data = new FormData(form);
    const year = Number(data.get('year'));
    const frequency = Number(data.get('frequency_time'));
    const task = String(data.get('task') || '').trim();
    const frequencyHours = String(data.get('frequency_hours') || '').trim();
    const maintenanceType = String(data.get('maintenance_type') || 'Preventive');
    const chosen = [...overlay.querySelectorAll('.category-pm-list input[type="checkbox"]:checked')]
      .map((box) => equipment[Number(box.value)]).filter(Boolean);
    if (!chosen.length) { error.textContent = t('Select at least one equipment.'); return; }
    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(frequency) || frequency < 1 || frequency > 366 || !task) {
      error.textContent = t('Enter a task, a valid year, and a frequency between 1 and 366 days.');
      return;
    }
    const grouped = new Map();
    chosen.forEach((item) => {
      if (!item.plant_id) return;
      if (!grouped.has(item.plant_id)) grouped.set(item.plant_id, []);
      grouped.get(item.plant_id).push(item);
    });
    if (!grouped.size) { error.textContent = t('The selected equipment must belong to a plant.'); return; }
    button.disabled = true;
    let added = 0;
    try {
      for (const [plantId, plantEquipment] of grouped) {
        const existing = await apiRequest(`/annual-pm?plant_id=${encodeURIComponent(plantId)}&year=${year}`);
        const items = [...(existing.items || [])];
        let plantAdded = 0;
        plantEquipment.forEach((item) => {
          const duplicate = items.some((row) => row.machine_code === item.equipment_id
            && String(row.task || '').trim().toLowerCase() === task.toLowerCase()
            && row.frequency_time === String(frequency)
            && (row.maintenance_type || 'Preventive') === maintenanceType);
          if (duplicate) return;
          items.push({
            machine_code: item.equipment_id,
            machine_name: item.name,
            task,
            frequency_time: String(frequency),
            frequency_hours: frequencyHours,
            maintenance_type: maintenanceType,
            line_id: item.line_id || '',
            line_key: '',
            weeks: '',
            days: '',
          });
          plantAdded += 1;
        });
        if (plantAdded) {
          await apiRequest('/annual-pm', { method: 'PUT', body: JSON.stringify({ plant_id: plantId, year, items }) });
          added += plantAdded;
        }
      }
      close();
      store = null;
      toast(added ? t('Category plan added to {count} equipment.').replace('{count}', String(added)) : t('These category tasks are already in the annual plan.'));
      await paint('equipment');
    } catch (exception) {
      button.disabled = false;
      error.textContent = added ? `${t(exception.message)} · ${t('Saved for')} ${added}` : t(exception.message);
    }
  });
}

let equipmentSopToken = 0;
let equipmentAnnualToken = 0;

async function loadEquipmentSop(selected, boxId = 'equipment-sop-box') {
  const box = document.getElementById(boxId);
  const token = ++equipmentSopToken;
  if (!box || !selected?.equipment_type) return;
  box.innerHTML = `<p class="live-note">${esc(t('Loading SOP...'))}</p>`;
  try {
    const manual = await apiRequest(`/sop-category-manual?category=${encodeURIComponent(selected.equipment_type)}`);
    if (token !== equipmentSopToken || !box.isConnected) return;
    box.innerHTML = sopManualHtml(manual) || `<p class="live-note">${esc(t('No SOP is published for this category.'))}</p>`;
  } catch (exception) {
    if (token === equipmentSopToken && box.isConnected) box.innerHTML = `<p class="live-note">${esc(t(exception.message || 'No SOP is published for this category.'))}</p>`;
  }
}

function equipmentAnnualMatches(item, selected) {
  return item.machine_code === selected.equipment_id
    && (!item.line_id || !selected.line_id || item.line_id === selected.line_id);
}

function equipmentAnnualTable(items, selected, year) {
  if (!items.length) return `<p class="live-note">${esc(t('No annual maintenance tasks for this equipment and year.'))}</p>`;
  const months = ANNUAL_MONTHS.map((month) => `<th colspan="4">${esc(t(month))}</th>`).join('');
  const weeks = ANNUAL_MONTHS.map(() => [1, 2, 3, 4].map((week) => `<th>${week}</th>`).join('')).join('');
  const rows = items.map((item, index) => {
    const marks = new Set(String(item.weeks || '').split(',').map((part) => part.trim()).filter(Boolean));
    const dates = ANNUAL_MONTHS.flatMap((_, month) => [1, 2, 3, 4].map((week) => `<td>${marks.has(`${month + 1}-${week}`) ? '✓' : ''}</td>`)).join('');
    const line = store.lines.find((row) => row.line_id === item.line_id);
    return `<tr><td>${index + 1}</td><td>${esc(item.machine_code)}</td><td>${esc(item.machine_name || selected.name)}</td><td>${esc(line?.line_number ?? '')}</td><td>${esc(line?.name || '')}</td><td>${esc(item.task)}</td><td>${esc(t(item.maintenance_type || 'Preventive'))}</td><td>${esc(item.frequency_time)}</td><td>${esc(item.frequency_hours)}</td>${dates}</tr>`;
  }).join('');
  return `<div class="equipment-annual-scroll"><table class="annual-sheet equipment-annual-sheet"><thead><tr><th rowspan="2">${esc(t('No.'))}</th><th rowspan="2">${esc(t('Machine number'))}</th><th rowspan="2">${esc(t('Machine name'))}</th><th rowspan="2">${esc(t('Line number'))}</th><th rowspan="2">${esc(t('Line name'))}</th><th rowspan="2">${esc(t('Task description'))}</th><th rowspan="2">${esc(t('Maintenance type'))}</th><th rowspan="2">${esc(t('Every (days)'))}</th><th rowspan="2">${esc(t('By running hours'))}</th>${months}</tr><tr>${weeks}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

async function loadEquipmentAnnualPlan(selected, year, boxId = 'equipment-annual-box') {
  const box = document.getElementById(boxId);
  const token = ++equipmentAnnualToken;
  if (!box || !selected?.plant_id) return;
  box.innerHTML = `<p class="live-note">${esc(t('Loading annual plan...'))}</p>`;
  try {
    const plan = await apiRequest(`/annual-pm?plant_id=${encodeURIComponent(selected.plant_id)}&year=${year}`);
    if (token !== equipmentAnnualToken || !box.isConnected) return;
    const items = (plan.items || []).filter((item) => equipmentAnnualMatches(item, selected));
    box.innerHTML = equipmentAnnualTable(items, selected, year);
  } catch (exception) {
    if (token === equipmentAnnualToken && box.isConnected) box.innerHTML = `<p class="form-error">${esc(exception.message || t('Could not load annual plan.'))}</p>`;
  }
}

async function exportEquipmentAnnualPlan(selected, year) {
  if (!selected?.plant_id) return;
  const plan = await apiRequest(`/annual-pm?plant_id=${encodeURIComponent(selected.plant_id)}&year=${year}`);
  const items = (plan.items || []).filter((item) => equipmentAnnualMatches(item, selected));
  const line = store.lines.find((row) => row.line_id === selected.line_id);
  const lines = items.map((item, index) => ({
    values: [index + 1, item.machine_code || selected.equipment_id, item.machine_name || selected.name, line?.line_number ?? '', line?.name || '', item.task || '', t(item.maintenance_type || 'Preventive'), item.frequency_time || '', item.frequency_hours || ''],
    marks: String(item.weeks || '').split(',').map((part) => part.trim()).filter(Boolean),
  }));
  let logo = null;
  try { const response = await fetch('logo-rayan.png?v=3'); if (response.ok) logo = new Uint8Array(await response.arrayBuffer()); } catch (_) { }
  const plant = store.plants.find((row) => row.plant_id === selected.plant_id);
  const blob = buildAnnualPlanWorkbook({
    rtl: document.documentElement.dir === 'rtl', sheetName: excelSheetName(t('Annual preventive maintenance plan')),
    title: t('Annual preventive maintenance plan'),
    subtitle: `${plant?.name || selected.plant_id} · ${selected.equipment_id} — ${selected.name} · ${year}`,
    headings: [t('No.'), t('Machine number'), t('Machine name'), t('Line number'), t('Line name'), t('Task description'), t('Maintenance type'), t('Every (days)'), t('By running hours')],
    months: ANNUAL_MONTHS.map((month) => t(month)), lines, empty: t('No records yet'), logo,
  });
  downloadBlob(blob, `annual-plan-${year}-${String(selected.equipment_id).replace(/[^A-Za-z0-9_-]/g, '-')}.xlsx`);
}

async function loadEquipmentCategoryFile(selected, documentType, content, objectUrls = []) {
  content.innerHTML = `<p class="live-note">${esc(t('Loading document...'))}</p>`;
  try {
    const docs = await apiRequest(`/equipment-category-documents?category=${encodeURIComponent(selected.equipment_type || '')}`);
    const files = (docs || []).filter((item) => item.document_type === documentType);
    if (!files.length) throw new Error(t('No file is published for this category.'));
    content.innerHTML = `<nav class="equipment-category-file-list" aria-label="${esc(t('Published files'))}">${files.map((item, index) => `<button type="button" class="equipment-category-file-choice${index === 0 ? ' active' : ''}" data-category-file-choice="${item.file_id == null ? 'legacy' : esc(item.file_id)}"><span>▤</span><b>${esc(item.filename)}</b><small>${esc((Number(item.size || 0) / 1048576).toFixed(1))} MB · ${esc(fmtDate(item.updated_at) || '')}</small></button>`).join('')}</nav><div class="equipment-category-file-viewer"><p class="live-note">${esc(t('Loading document...'))}</p></div>`;
    const viewer = content.querySelector('.equipment-category-file-viewer');
    const openFile = (info) => renderEquipmentCategoryDocument(selected, documentType, info, viewer, objectUrls);
    content.querySelectorAll('[data-category-file-choice]').forEach((button, index) => button.addEventListener('click', () => {
      content.querySelectorAll('[data-category-file-choice]').forEach((item) => item.classList.toggle('active', item === button));
      openFile(files[index]);
    }));
    await openFile(files[0]);
  } catch (exception) {
    if (content.isConnected) content.innerHTML = `<p class="live-note">${esc(t(exception.message || 'Could not load document.'))}</p>`;
  }
}

async function renderEquipmentCategoryDocument(selected, documentType, info, content, objectUrls) {
  if (!content?.isConnected) return;
  content.innerHTML = `<p class="live-note">${esc(t('Loading document...'))}</p>`;
  const fileId = info.file_id == null ? '&legacy=true' : `&file_id=${encodeURIComponent(info.file_id)}`;
  try {
    const blob = await apiRequest(`/equipment-category-documents/file?category=${encodeURIComponent(info.category)}&document_type=${encodeURIComponent(documentType)}${fileId}`, { blob: true });
    if (!content.isConnected) return;
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    const download = `<a class="detail-button primary equipment-file-download" href="${url}" download="${esc(info.filename)}">${esc(t('Download file'))}</a>`;
    const infoLine = `<div class="equipment-category-file-info"><b>${esc(info.filename)}</b><span>${esc(info.category)} · ${esc(fmtDate(info.updated_at) || '')}</span></div>`;
    if (info.content_type === 'application/pdf') {
      const pdf = await apiRequest(`/equipment-category-documents/pdf-info?category=${encodeURIComponent(info.category)}&document_type=${encodeURIComponent(documentType)}${fileId}`);
      if (!content.isConnected) return;
      content.innerHTML = `${infoLine}<div class="equipment-pdf-toolbar"><div class="equipment-pdf-pages"><button type="button" data-pdf-prev aria-label="${esc(t('Previous page'))}">‹</button><span data-pdf-count>—</span><button type="button" data-pdf-next aria-label="${esc(t('Next page'))}">›</button></div><div class="equipment-pdf-zoom"><button type="button" data-pdf-zoom-out aria-label="${esc(t('Zoom out'))}">−</button><span data-pdf-zoom-label>100%</span><button type="button" data-pdf-zoom-in aria-label="${esc(t('Zoom in'))}">+</button></div>${download}</div><div class="equipment-pdf-stage"><div class="equipment-pdf-page"><p class="live-note" data-pdf-status>${esc(t('Loading document...'))}</p><img data-pdf-image alt="${esc(info.filename)}" hidden></div></div>`;
      const stage = content.querySelector('.equipment-pdf-stage');
      const image = content.querySelector('[data-pdf-image]');
      const status = content.querySelector('[data-pdf-status]');
      const count = content.querySelector('[data-pdf-count]');
      const zoomLabel = content.querySelector('[data-pdf-zoom-label]');
      let currentPage = 1;
      let zoom = 100;
      let renderToken = 0;
      let currentPageUrl = '';
      const renderPage = async (page) => {
        const token = ++renderToken;
        currentPage = Math.max(1, Math.min(Number(pdf.pages) || 1, page));
        if (stage) stage.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
        if (count) count.textContent = `${currentPage} / ${pdf.pages}`;
        content.querySelector('[data-pdf-prev]').disabled = currentPage <= 1;
        content.querySelector('[data-pdf-next]').disabled = currentPage >= pdf.pages;
        if (status) { status.hidden = false; status.textContent = t('Loading document...'); }
        if (image) image.hidden = true;
        try {
          const pageBlob = await apiRequest(`/equipment-category-documents/pdf-page?category=${encodeURIComponent(info.category)}&document_type=${encodeURIComponent(documentType)}&page=${currentPage}${fileId}`, { blob: true });
          if (!stage?.isConnected || token !== renderToken) return;
          const nextUrl = URL.createObjectURL(pageBlob);
          objectUrls.push(nextUrl);
          if (currentPageUrl) URL.revokeObjectURL(currentPageUrl);
          currentPageUrl = nextUrl;
          image.src = nextUrl;
          image.style.width = `${zoom}%`;
          image.hidden = false;
          if (status) status.hidden = true;
        } catch (exception) {
          if (stage?.isConnected && token === renderToken && status) {
            status.hidden = false;
            status.textContent = t(exception.message || 'Could not render this PDF page.');
          }
        }
      };
      content.querySelector('[data-pdf-prev]')?.addEventListener('click', () => renderPage(currentPage - 1));
      content.querySelector('[data-pdf-next]')?.addEventListener('click', () => renderPage(currentPage + 1));
      stage?.addEventListener('wheel', (event) => {
        const atBottom = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 12;
        const atTop = stage.scrollTop <= 4;
        if (event.deltaY > 0 && atBottom && currentPage < Number(pdf.pages || 1)) {
          event.preventDefault();
          renderPage(currentPage + 1);
        } else if (event.deltaY < 0 && atTop && currentPage > 1) {
          event.preventDefault();
          renderPage(currentPage - 1);
        }
      }, { passive: false });
      content.querySelector('[data-pdf-zoom-out]')?.addEventListener('click', () => { zoom = Math.max(50, zoom - 10); zoomLabel.textContent = `${zoom}%`; image.style.width = `${zoom}%`; });
      content.querySelector('[data-pdf-zoom-in]')?.addEventListener('click', () => { zoom = Math.min(160, zoom + 10); zoomLabel.textContent = `${zoom}%`; image.style.width = `${zoom}%`; });
      renderPage(1);
    } else if (String(info.content_type || '').startsWith('image/')) {
      content.innerHTML = `${infoLine}${download}<div class="equipment-file-image-wrap"><img class="equipment-file-image" src="${url}" alt="${esc(info.filename)}"></div>`;
    } else if (info.content_type === 'text/plain' || info.content_type === 'text/csv') {
      const text = await blob.text();
      if (!content.isConnected) return;
      content.innerHTML = `${infoLine}${download}<pre class="equipment-file-text"></pre>`;
      content.querySelector('.equipment-file-text').textContent = text;
    } else if (String(info.filename || '').toLowerCase().endsWith('.xlsx')) {
      const preview = await apiRequest(`/equipment-category-documents/preview?category=${encodeURIComponent(info.category)}&document_type=${encodeURIComponent(documentType)}${fileId}`);
      if (!content.isConnected) return;
      const rows = (preview.rows || []).map((row) => `<tr>${row.map((value) => `<td>${esc(value)}</td>`).join('')}</tr>`).join('');
      content.innerHTML = `${infoLine}${download}<div class="equipment-xlsx-preview"><table class="data-table"><tbody>${rows || `<tr><td>${esc(t('No records yet'))}</td></tr>`}</tbody></table></div>`;
    } else {
      content.innerHTML = `${infoLine}<div class="equipment-file-download-card"><div class="machine">▤</div><h3>${esc(t(documentType === 'manual' ? 'Equipment manual' : 'Spare parts file'))}</h3><p>${esc(t('This file format opens in its matching application. Download it to view the full document.'))}</p>${download}</div>`;
    }
  } catch (exception) {
    if (content.isConnected) content.innerHTML = `<p class="live-note">${esc(t(exception.message || 'Could not load document.'))}</p>`;
  }
}

async function loadEquipmentSpareTab(selected, content, objectUrls = []) {
  content.innerHTML = `<section class="equipment-spare-list"><h3>${esc(t('Spare parts linked to this equipment'))}</h3><div id="equipment-linked-parts-list"><p class="live-note">${esc(t('Loading spare parts...'))}</p></div></section><section class="equipment-category-spare-file"><h3>${esc(t('Category spare parts file'))}</h3><div id="equipment-category-spare-file-content"><p class="live-note">${esc(t('Loading document...'))}</p></div></section>`;
  const list = content.querySelector('#equipment-linked-parts-list');
  const categoryFile = content.querySelector('#equipment-category-spare-file-content');
  try {
    const parts = await apiRequest(`/spare-parts?equipment_id=${encodeURIComponent(selected.equipment_id)}`);
    if (list?.isConnected) {
      const body = (parts || []).map((part, index) => `<tr><td>${index + 1}</td><td>${esc(part.part_number || '—')}</td><td>${esc(part.name || '—')}</td><td>${esc(hasStockBalance(part) ? stockAmount(part.stock_qty) : t('No warehouse balance'))}</td><td>${esc(part.critical_qty == null ? '—' : stockAmount(part.critical_qty))}</td><td>${esc(part.unit || 'pcs')}</td></tr>`).join('');
      list.innerHTML = parts?.length
        ? `<div class="equipment-linked-parts-table"><table class="data-table"><thead><tr>${['No.', 'Part No.', 'Part name', 'Stock', 'Critical balance', 'Unit'].map((label) => `<th>${esc(t(label))}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`
        : `<p class="live-note">${esc(t('No spare parts are linked to this equipment.'))}</p>`;
    }
  } catch (exception) {
    if (list?.isConnected) list.innerHTML = `<p class="live-note">${esc(t(exception.message || 'Could not load spare parts.'))}</p>`;
  }
  if (categoryFile?.isConnected) loadEquipmentCategoryFile(selected, 'spare-parts', categoryFile, objectUrls);
}

function openEquipmentCategoryFilePublish(selected) {
  const categories = [...new Set((store.equipment || []).map((item) => String(item.equipment_type || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (!categories.length) return;
  const overlay = document.createElement('div');
  overlay.className = 'category-pm-overlay';
  overlay.innerHTML = `<section class="category-pm-dialog equipment-category-file-dialog" role="dialog" aria-modal="true" aria-labelledby="equipment-category-file-title"><header><div><h2 id="equipment-category-file-title">${esc(t('Publish category document'))}</h2><p>${esc(t('Upload multiple manuals or spare parts files. They will be available for every machine in the selected category.'))}</p></div><button type="button" class="category-pm-close" aria-label="${esc(t('Close'))}">×</button></header><form class="live-form" id="equipment-category-file-form"><label>${esc(t('Category'))}<select name="category" required>${categories.map((category) => `<option value="${esc(category)}"${category === selected?.equipment_type ? ' selected' : ''}>${esc(category)}</option>`).join('')}</select></label><label>${esc(t('Document type'))}<select name="document_type" required><option value="manual">${esc(t('Equipment manual'))}</option><option value="spare-parts">${esc(t('Spare parts file'))}</option></select></label><label class="category-pm-task">${esc(t('Choose files'))}<input name="files" type="file" multiple accept=".pdf,.xlsx,.xls,.docx,.doc,.png,.jpg,.jpeg,.txt,.csv" required></label><div class="equipment-selected-files" id="equipment-category-selected-files">${esc(t('No files selected'))}</div><p class="live-note">${esc(t('Supported files: PDF, Excel, Word, images, CSV, and text. Up to 20 files; each file can be up to 100 MB. Uploading adds files to the category list.'))}</p><p class="form-error" id="equipment-category-file-error"></p><footer><button type="button" class="detail-button" id="equipment-category-file-cancel">${esc(t('Cancel'))}</button><button class="detail-button primary" id="equipment-category-file-submit" type="submit">${esc(t('Upload files'))}</button></footer></form></section>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('.category-pm-close').addEventListener('click', close);
  overlay.querySelector('#equipment-category-file-cancel').addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  const fileInput = overlay.querySelector('input[name="files"]');
  const selectedFiles = overlay.querySelector('#equipment-category-selected-files');
  fileInput.addEventListener('change', () => {
    const files = [...fileInput.files];
    selectedFiles.innerHTML = files.length
      ? `<ul>${files.map((item) => `<li><b>${esc(item.name)}</b><small>${(item.size / 1048576).toFixed(1)} MB</small></li>`).join('')}</ul>`
      : esc(t('No files selected'));
  });
  overlay.querySelector('#equipment-category-file-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const formData = new FormData();
    formData.append('category', overlay.querySelector('[name="category"]').value);
    formData.append('document_type', overlay.querySelector('[name="document_type"]').value);
    [...fileInput.files].forEach((item) => formData.append('files', item, item.name));
    const button = overlay.querySelector('#equipment-category-file-submit');
    const error = overlay.querySelector('#equipment-category-file-error');
    button.disabled = true;
    try {
      const result = await apiRequest('/equipment-category-documents', { method: 'POST', body: formData });
      close();
      toast(`${result.files?.length || 1} ${t('files published for category')}: ${result.category}.`);
    } catch (exception) {
      error.textContent = t(exception.message || 'Could not upload file.');
      button.disabled = false;
    }
  });
}

function openEquipmentDocumentTab(selected, initialTab = 'sop') {
  document.querySelector('.equipment-document-overlay')?.remove();
  const objectUrls = [];
  const overlay = document.createElement('div');
  overlay.className = 'equipment-document-overlay';
  overlay.innerHTML = `<section class="equipment-document-page" role="dialog" aria-modal="true" aria-labelledby="equipment-document-title"><header class="equipment-document-header"><div><h2 id="equipment-document-title">${esc(t('Equipment documents'))}</h2><p>${esc(selected.equipment_id)} — ${esc(selected.name)} · ${esc(selected.equipment_type || '')}</p></div><button type="button" id="equipment-document-close" aria-label="${esc(t('Close'))}">×</button></header><nav class="equipment-document-tabs" role="tablist"><button type="button" data-document-tab="sop">${esc(t('SOP'))}</button><button type="button" data-document-tab="manual">${esc(t('Manual'))}</button><button type="button" data-document-tab="spare-parts">${esc(t('Spare parts'))}</button><button type="button" data-document-tab="annual">${esc(t('Annual maintenance plan'))}</button></nav><main id="equipment-document-content" class="equipment-document-content"></main></section>`;
  document.body.appendChild(overlay);
  const previousOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    document.body.style.overflow = previousOverflow;
    objectUrls.forEach((url) => URL.revokeObjectURL(url));
    overlay.remove();
  };
  const onKeyDown = (event) => { if (event.key === 'Escape') close(); };
  document.addEventListener('keydown', onKeyDown);
  overlay.querySelector('#equipment-document-close')?.addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  const showTab = (tab) => {
    overlay.querySelectorAll('[data-document-tab]').forEach((button) => {
      const active = button.dataset.documentTab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const content = overlay.querySelector('#equipment-document-content');
    if (tab === 'sop') {
      content.innerHTML = `<div id="equipment-sop-box"><p class="live-note">${esc(t('Loading SOP...'))}</p></div>`;
      loadEquipmentSop(selected, 'equipment-sop-box');
      return;
    }
    if (tab === 'manual') {
      loadEquipmentCategoryFile(selected, tab, content, objectUrls);
      return;
    }
    if (tab === 'spare-parts') {
      loadEquipmentSpareTab(selected, content, objectUrls);
      return;
    }
    content.innerHTML = `<div class="equipment-document-plan-controls"><label>${esc(t('Year'))}<input id="equipment-document-year" type="number" min="2000" max="2100" value="${new Date().getFullYear()}"></label><button type="button" class="detail-button" id="equipment-document-show-plan">${esc(t('Show plan'))}</button><button type="button" class="detail-button primary" id="equipment-document-export-plan">${esc(t('Export Excel'))}</button></div><div id="equipment-document-annual-box"><p class="live-note">${esc(t('Loading annual plan...'))}</p></div>`;
    const yearInput = content.querySelector('#equipment-document-year');
    const loadPlan = () => loadEquipmentAnnualPlan(selected, Number(yearInput.value), 'equipment-document-annual-box');
    content.querySelector('#equipment-document-show-plan')?.addEventListener('click', loadPlan);
    content.querySelector('#equipment-document-export-plan')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      try {
        button.disabled = true;
        await exportEquipmentAnnualPlan(selected, Number(yearInput.value));
      } catch (exception) {
        toast(t(exception.message || 'Could not export annual plan.'));
      } finally { button.disabled = false; }
    });
    loadPlan();
  };
  overlay.querySelectorAll('[data-document-tab]').forEach((button) => button.addEventListener('click', () => showTab(button.dataset.documentTab)));
  showTab(initialTab);
}

async function openEquipmentPublicQr(selected) {
  const overlay = document.createElement('div');
  overlay.className = 'equipment-document-overlay';
  overlay.innerHTML = `<section class="equipment-document-page" role="dialog" aria-modal="true"><header class="equipment-document-header"><div><h2>${esc(t('Equipment QR code'))}</h2><p>${esc(selected.equipment_id)} — ${esc(selected.name)}</p></div><button type="button" aria-label="${esc(t('Close'))}">×</button></header><main class="equipment-document-content"><p>${esc(t('Scan this code to open the equipment manual, SOP, and maintenance log without signing in.'))}</p><div id="equipment-public-qr" class="equipment-public-qr">${esc(t('Preparing QR code…'))}</div></main><footer class="equipment-public-qr-actions"><button type="button" class="detail-button" data-qr-copy disabled>${esc(t('Copy link'))}</button><button type="button" class="detail-button primary" data-qr-print disabled>${esc(t('Print QR code'))}</button></footer></section>`;
  const close = () => overlay.remove();
  overlay.querySelector('header button').addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  document.body.appendChild(overlay);
  try {
    const result = await apiRequest(equipmentPublicLinkApiPath(selected), { method: 'POST' });
    const url = new URL(result.url, location.href).href;
    const qr = overlay.querySelector('#equipment-public-qr');
    qr.innerHTML = `<img alt="${esc(t('Equipment QR code'))}" src="data:image/svg+xml;base64,${btoa(result.qr_svg)}"><p>${esc(url)}</p>`;
    const copy = overlay.querySelector('[data-qr-copy]');
    const print = overlay.querySelector('[data-qr-print]');
    copy.disabled = print.disabled = false;
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(url);
      toast(t('Link copied.'));
    });
    print.addEventListener('click', () => {
      const popup = window.open('', '_blank');
      if (!popup) return toast(t('Allow pop-ups to print the QR code.'));
      popup.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(selected.equipment_id)} QR</title><style>body{font:16px Arial,sans-serif;text-align:center;color:#203b2a;padding:30px}img{width:260px;height:260px}h1{font-size:24px}p{overflow-wrap:anywhere}</style></head><body><h1>${esc(selected.equipment_id)} — ${esc(selected.name)}</h1><img src="data:image/svg+xml;base64,${btoa(result.qr_svg)}"><p>${esc(url)}</p><script>window.onload=()=>window.print()<\/script></body></html>`);
      popup.document.close();
    });
  } catch (error) {
    overlay.querySelector('#equipment-public-qr').textContent = t(error.message || 'Could not create QR code.');
  }
}

function equipmentQrLabel(item, qrSvg) {
  const code = item.equipment_id || '—';
  const category = item.equipment_type || item.category || '—';
  const location = placeOf(item);
  const direction = currentLang() === 'ar' ? 'rtl' : 'ltr';
  return `<article class="equipment-qr-label" dir="${direction}"><div class="equipment-qr-info"><strong class="equipment-qr-heading">${esc(t('Equipment identification'))}</strong><div><span>${esc(t('Equipment No.'))}</span><b>${esc(code)}</b></div><div><span>${esc(t('Equipment Name'))}</span><b>${esc(item.name || '—')}</b></div><div><span>${esc(t('Category'))}</span><b>${esc(category)}</b></div><div><span>${esc(t('Location'))}</span><b>${esc(location)}</b></div></div><img class="equipment-qr-image" alt="${esc(t('Equipment QR code'))} ${esc(code)}" src="data:image/svg+xml;base64,${btoa(qrSvg)}"></article>`;
}

async function printAllEquipmentQrLabels() {
  const button = document.getElementById('print-all-equipment-qr');
  const equipmentItems = [...(store?.equipment || [])].sort((a, b) =>
    String(placeOf(a)).localeCompare(String(placeOf(b))) || String(a.equipment_id).localeCompare(String(b.equipment_id), undefined, { numeric: true })
  );
  if (!equipmentItems.length) {
    toast(t('No equipment is available to print.'));
    return;
  }

  // Open the print window directly from the button gesture so the browser does not block it.
  const popup = window.open('', '_blank');
  if (!popup) {
    toast(t('Allow pop-ups to print the QR code.'));
    return;
  }
  popup.document.open();
  popup.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(t('Equipment QR labels'))}</title></head><body>${esc(t('Preparing equipment QR labels'))}</body></html>`);
  popup.document.close();

  let progressPanel;
  let progressTitle;
  let progressCounts;
  let progressFill;
  let progressCurrent;
  const updateProgress = (prepared, current = '') => {
    if (!progressPanel) return;
    const remaining = Math.max(0, equipmentItems.length - prepared);
    progressCounts.textContent = `${prepared} ${t('prepared')} · ${remaining} ${t('remaining')}`;
    progressFill.style.width = `${Math.round((prepared / equipmentItems.length) * 100)}%`;
    progressPanel.setAttribute('aria-valuenow', String(prepared));
    progressCurrent.textContent = current || (remaining ? t('Preparing the next QR labels…') : t('All equipment QR labels are ready.'));
  };

  if (button) button.disabled = true;
  try {
    progressPanel = document.createElement('section');
    progressPanel.className = 'machine-log-download-progress';
    progressPanel.setAttribute('role', 'status');
    progressPanel.setAttribute('aria-live', 'polite');
    progressPanel.setAttribute('aria-valuemin', '0');
    progressPanel.setAttribute('aria-valuemax', String(equipmentItems.length));
    progressPanel.innerHTML = `<div class="machine-log-progress-heading"><span class="machine-log-progress-spinner" aria-hidden="true"></span><strong>${esc(t('Preparing equipment QR labels'))}</strong></div><div class="machine-log-progress-counts"></div><div class="machine-log-progress-track"><span></span></div><small class="machine-log-progress-current"></small>`;
    progressCounts = progressPanel.querySelector('.machine-log-progress-counts');
    progressFill = progressPanel.querySelector('.machine-log-progress-track span');
    progressCurrent = progressPanel.querySelector('.machine-log-progress-current');
    progressTitle = progressPanel.querySelector('.machine-log-progress-heading strong');
    document.body.append(progressPanel);
    updateProgress(0);

    const labeledItems = [];
    for (let index = 0; index < equipmentItems.length; index += 10) {
      const batch = equipmentItems.slice(index, index + 10);
      const results = await Promise.all(batch.map(async (item) => {
        const result = await apiRequest(equipmentPublicLinkApiPath(item), { method: 'POST' });
        return { item, qrSvg: result.qr_svg };
      }));
      labeledItems.push(...results);
      updateProgress(labeledItems.length, `${t('Prepared')} ${labeledItems.length} / ${equipmentItems.length}`);
    }

    const sheets = [];
    for (let index = 0; index < labeledItems.length; index += 8) {
      const labels = labeledItems.slice(index, index + 8).map(({ item, qrSvg }) => equipmentQrLabel(item, qrSvg)).join('');
      sheets.push(`<section class="equipment-qr-sheet">${labels}</section>`);
    }
    popup.document.open();
    const fontFamily = currentLang() === 'ar' ? 'IBM Plex Sans Arabic, Tahoma, Arial, sans-serif' : 'Plus Jakarta Sans, Arial, sans-serif';
    popup.document.write(`<!doctype html><html lang="${currentLang()}" dir="${currentLang() === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><title>${esc(t('Equipment QR labels'))}</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet"><link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&display=swap" rel="stylesheet"><style>
      @page{size:A4 portrait;margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;color:#173b2a;font-family:${fontFamily};-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .equipment-qr-sheet{width:210mm;height:297mm;padding:6mm;display:grid;grid-template-columns:repeat(2,99mm);grid-template-rows:repeat(4,71.25mm);page-break-after:always;break-after:page;overflow:hidden}
      .equipment-qr-sheet:last-child{page-break-after:auto;break-after:auto}.equipment-qr-label{min-width:0;min-height:0;border:1px dashed #9aa79e;padding:5mm;display:flex;align-items:center;justify-content:space-between;gap:3mm;overflow:hidden;direction:ltr}
      .equipment-qr-info{min-width:0;flex:1;display:grid;align-content:center;gap:2.4mm}.equipment-qr-heading{color:#236d47;font-size:9pt;letter-spacing:.4px;border-bottom:1px solid #d1ac25;padding-bottom:2mm;margin-bottom:.5mm}
      .equipment-qr-info div{display:grid;gap:.5mm;min-width:0}.equipment-qr-info span{font-size:7.5pt;color:#5f6f63}.equipment-qr-info b{font-size:10pt;line-height:1.2;overflow-wrap:anywhere;color:#172f22}
      .equipment-qr-image{width:34mm;height:34mm;object-fit:contain;flex:0 0 34mm;background:#fff}
      @media screen{body{background:#e8ece9}.equipment-qr-sheet{margin:12px auto;background:#fff;box-shadow:0 2px 12px #0002}}
      @media print{.equipment-qr-sheet{margin:0;box-shadow:none}}
    </style></head><body>${sheets.join('')}</body></html>`);
    popup.document.close();
    await popup.document.fonts.ready;
    await Promise.all([...popup.document.images].map((image) => image.decode()));
    progressPanel.classList.add('is-complete');
    progressTitle.textContent = t('Ready to print');
    progressCurrent.textContent = `${equipmentItems.length} ${t('equipment QR labels ready')}`;
    setTimeout(() => progressPanel?.remove(), 5000);
    popup.focus();
    setTimeout(() => popup.print(), 250);
  } catch (error) {
    popup.close();
    if (progressPanel) {
      progressPanel.classList.add('is-error');
      progressTitle.textContent = t('Preparation stopped');
      progressCurrent.textContent = error.message || t('Could not prepare equipment QR labels.');
      setTimeout(() => progressPanel?.remove(), 8000);
    }
    toast(t(error.message || 'Could not prepare equipment QR labels.'));
  } finally {
    if (button) button.disabled = false;
  }
}

function equipmentDetail(selected) {
  const capacity = selected?.capacity == null ? '—' : `${selected.capacity}${selected.capacity_unit ? ` ${selected.capacity_unit}` : ''}`;
  const actions = selected?.equipment_id && canMaintain()
    ? `<div class="equipment-actions"><button type="button" class="detail-button primary" id="equipment-edit">${esc(t('Edit'))}</button><button type="button" class="detail-button danger" data-delete="/equipment" data-delete-id="${esc(selected.equipment_id)}" data-delete-query="${esc(equipmentScopeQuery(selected).replace(/^\?/, ''))}" data-delete-note="Delete this equipment? Its maintenance history and KPI charts will be removed.">${esc(t('Delete'))}</button></div>`
    : '';
  const documents = selected?.equipment_id
    ? `<div class="equipment-doc-actions"><button type="button" class="detail-button primary" id="equipment-open-sop">${esc(t('Open SOP'))}</button><button type="button" class="detail-button" id="equipment-open-manual">${esc(t('Open manual'))}</button><button type="button" class="detail-button" id="equipment-open-spare-file">${esc(t('Spare parts'))}</button><button type="button" class="detail-button" id="equipment-open-annual-plan">${esc(t('Open annual plan'))}</button>${canMaintain() ? `<button type="button" class="detail-button" id="equipment-open-qr">${esc(t('Equipment QR code'))}</button>` : ''}</div>`
    : '';
  return `<aside class="panel detail"><h2>${esc(t('Equipment Details'))}</h2><div class="detail-top"><div class="machine">⚙</div>${liveBadge(selected?.status || '—')}<h3>${esc(selected?.equipment_id || '—')}</h3><p>${esc(selected?.name || '')}</p></div>${actions}<div class="detail-list">${detailRows([
    ['Category', selected?.equipment_type], ['Location', placeOf(selected)], ['Section', sectionName(selected?.section_id) || '—'], ['Area', selected?.area],
    ['Manufacturer', selected?.manufacturer], ['Model', selected?.model], ['Serial number', selected?.serial_number],
    ['Criticality', criticalityLabel(selected?.criticality)], ['Condition', selected?.condition], ['Capacity', capacity],
    ['Motor power (kW)', selected?.motor_power_kw ?? '—'],
    ['Notes', selected?.notes],
  ])}</div>${documents}</aside>`;
}

let equipmentMotorToken = 0;

function motorChartBlock(title, svg, status) {
  if (!svg && !status) return '';
  const latest = status ? `<p class="motor-status">${esc(t(status))}</p>` : '';
  const chart = svg || `<p class="chart-empty">${esc(t('No temperature or oil readings yet.'))}</p>`;
  return `<section class="motor-chart"><h4>${esc(t(title))}</h4>${latest}${chart}</section>`;
}

function motorTempStateHtml(latest = {}) {
  if (latest.state === 'high') {
    return `<p class="temp-state high">${esc(t('Temperature is high'))}${latest.date ? ` · ${esc(fmtDate(latest.date))}` : ''}</p>`;
  }
  if (latest.state === 'within') {
    return `<p class="temp-state ok">${esc(t('Within the allowed limit'))}${latest.date ? ` · ${esc(fmtDate(latest.date))}` : ''}</p>`;
  }
  return '';
}

function equipmentTempChart(data) {
  return tempTrendChart(data.temperature || [], {
    unit: '°C',
    limit: data.temp_limit_c,
    equipmentNames: data.equipment_names || [],
  }) || areaChart(data.temperature || [], '°C', {
    limit: data.temp_limit_c,
    large: true,
    namesOnChart: true,
    label: t('Temperature'),
  });
}

function equipmentLogTempHtml(data) {
  const temperature = equipmentTempChart(data);
  if (!temperature) {
    return `<h3>${esc(t('Motor temperature'))}</h3><p class="live-note">${esc(t('No motor readings in this period.'))}</p>`;
  }
  return `<h3>${esc(t('Motor temperature'))}</h3><p class="kpi-note">${esc(t('Two lines only: Temperature 1 and Temperature 2. Date is horizontal, temperature is vertical, and equipment names appear on the points.'))}</p>${motorTempStateHtml(data.latest || {})}${motorChartBlock('Temperature', temperature, '')}`;
}

function equipmentMotorHtml(data) {
  const limit = data.temp_limit_c;
  const latest = data.latest || {};
  const form = canMaintain()
    ? `<form id="motor-limit" class="live-form"><label>${esc(t('Allowed temperature (°C)'))}<input name="temp_limit_c" type="number" min="1" max="400" step="0.1" value="${limit == null ? '' : esc(String(limit))}"></label><button class="detail-button primary" type="submit">${esc(t('Save'))}</button><p class="live-note">${esc(t('A reading above this value is high. Leave it empty to clear the limit.'))}</p><p id="motor-limit-error" class="form-error"></p></form>`
    : (limit == null ? '' : `<p class="motor-status">${esc(t('Allowed temperature (°C)'))}: ${esc(String(limit))}</p>`);
  const temperature = equipmentTempChart(data);
  const level = areaChart(data.oil_level || [], '', { label: t('Oil level'), namesOnChart: true });
  const condition = areaChart(data.oil_condition || [], '', { label: t('Oil condition'), namesOnChart: true });
  const charts = [
    motorChartBlock('Temperature', temperature, ''),
    motorChartBlock('Oil level', level, latest.oil_level || ''),
    motorChartBlock('Oil condition', condition, latest.oil_condition || ''),
  ].join('');
  const empty = charts.trim() ? '' : `<p class="live-note">${esc(t('No temperature or oil readings yet.'))}</p>`;
  return `<h3>${esc(t('Motor condition'))}</h3>${form}${motorTempStateHtml(latest)}${charts}${empty}`;
}

async function loadEquipmentMotor(selected, options = {}) {
  const token = ++equipmentMotorToken;
  const box = document.getElementById(options.boxId || 'equipment-motor');
  if (!box || !selected?.equipment_id) return;
  try {
    const data = await apiRequest(equipmentApiPath(selected, '/motor-history'));
    if (token !== equipmentMotorToken || !box.isConnected) return;
    if (!data?.included) {
      if (options.tempOnly) {
        box.innerHTML = `<h3>${esc(t('Motor temperature'))}</h3><p class="live-note">${esc(t('No temperature or oil readings yet.'))}</p>`;
        return;
      }
      box.remove();
      return;
    }
    box.innerHTML = options.tempOnly ? equipmentLogTempHtml(data) : equipmentMotorHtml(data);
    bindTempTrendCharts(box);
    if (!options.tempOnly) {
      document.getElementById('motor-limit')?.addEventListener('submit', (event) => saveEquipmentTempLimit(event, selected));
    }
  } catch (exception) {
    if (token === equipmentMotorToken && box.isConnected) box.innerHTML = `<p class="form-error">${esc(t(exception.message || 'Could not load the chart'))}</p>`;
  }
}

async function saveEquipmentTempLimit(event, equipment) {
  event.preventDefault();
  const error = document.getElementById('motor-limit-error');
  const raw = String(new FormData(event.currentTarget).get('temp_limit_c') || '').trim().replace(',', '.');
  const value = raw === '' ? null : Number(raw);
  if (value !== null && (!Number.isFinite(value) || value < 1 || value > 400)) {
    if (error) error.textContent = t('Enter an allowed temperature between 1 and 400');
    return;
  }
  try {
    await apiRequest(equipmentApiPath(equipment, '/temp-limit'), {
      method: 'PUT',
      body: JSON.stringify({ temp_limit_c: value }),
    });
    toast(t('Saved.'));
    const selected = (store.equipment || []).find((item) => equipmentRowKey(item) === equipmentRowKey(equipment))
      || (store.equipment || []).find((item) => item.equipment_id === equipment?.equipment_id);
    if (selected) loadEquipmentMotor(selected);
  } catch (exception) {
    if (error) error.textContent = t(exception.message);
  }
}

function drawEquipment() {
  if (isTechnician()) {
    ui.mode = 'view';
    if (ui.tab === 'From reports') ui.tab = 'All Equipment';
  }
  if (ui.tab === 'From reports') {
    drawEquipmentFromReports();
    return;
  }
  const rows = visibleEquipment().filter((item) => {
    if (ui.tab === 'Critical Assets') return isCriticalAsset(item);
    if (ui.tab === 'Out of Service') return item.status === 'Out of Service';
    if (ui.tab === 'Under Maintenance') return item.status === 'Under Maintenance';
    return true;
  });
  const selected = rows.find((item) => equipmentRowKey(item) === ui.rowKey)
    || rows.find((item) => item.equipment_id === ui.rowKey)
    || rows[0];
  const all = visibleEquipment();
  const categoryPlan = categoryEquipmentForPlan();
  const categoryAction = canMaintain() && categoryPlan.equipment.length
    ? `<div class="category-plan-action"><div><b>${esc(t('Category preventive plan'))}</b><small>${esc(categoryPlan.categories.join(' · '))} · ${categoryPlan.equipment.length} ${esc(t('equipment'))}</small></div><button type="button" class="detail-button primary" id="category-pm-open">${esc(t('Set preventive plan'))}</button></div>`
    : '';
  const categoryDocumentAction = canMaintain()
    ? `<div class="equipment-category-doc-publish"><div><b>${esc(t('Category manuals and spare parts'))}</b><small>${esc(t('Upload shared documents for a category. They appear in each machine’s document tabs.'))}</small></div><button type="button" class="detail-button" id="equipment-publish-category-files">${esc(t('Publish category files'))}</button></div>`
    : '';
  const equipmentMetrics = [
    ['Total Equipment', String(all.length), '▣', 'blue', ''],
    ['Operational', String(all.filter((item) => item.status === 'Running' || item.status === 'Operational').length), '✓', 'green', ''],
    ['Under Maintenance', String(all.filter((item) => item.status === 'Under Maintenance').length), '⚒', 'orange', ''],
    ['Out of Service', String(all.filter((item) => item.status === 'Out of Service').length), '×', 'red', ''],
    ['Critical Assets', String(all.filter(isCriticalAsset).length), '◈', 'red', ''],
  ];
  if (canMaintain()) equipmentMetrics.splice(4, 0, ['From reports', String((store.pending || []).length), '＋', 'purple', '']);
  document.getElementById('metric-grid').innerHTML = metrics(equipmentMetrics);
  const body = rows.map((item) => `<tr data-row="${esc(equipmentRowKey(item))}" class="${selected && equipmentRowKey(selected) === equipmentRowKey(item) ? 'selected' : ''}"><td class="code" data-label="${esc(t('Equipment Code'))}">${esc(item.equipment_id)}</td><td data-label="${esc(t('Equipment Name'))}">${esc(item.name)}</td><td data-label="${esc(t('Category'))}">${esc(item.equipment_type)}</td><td data-label="${esc(t('Location (Plant / Line)'))}">${esc(placeOf(item))}</td><td data-label="${esc(t('Status'))}">${liveBadge(item.status)}</td><td data-label="${esc(t('Condition'))}">${liveBadge(item.condition || '—')}</td><td data-label="${esc(t('Criticality'))}">${liveBadge(criticalityLabel(item.criticality))}</td></tr>`);
  const detail = ui.mode === 'create'
    ? equipmentForm()
    : ui.mode === 'edit' && selected
      ? equipmentForm(selected)
      : equipmentDetail(selected);
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<section class="panel">${categoryDocumentAction}${filtersHtml()}${categoryAction}${equipmentTabs()}${tableShell(['Equipment Code', 'Equipment Name', 'Category', 'Location (Plant / Line)', 'Status', 'Condition', 'Criticality'], body, shown(rows.length, all.length, 'equipment'))}</section>${detail}`;
  document.getElementById('category-pm-open')?.addEventListener('click', () => openCategoryPmPlan(categoryPlan.categories, categoryPlan.equipment));
  document.getElementById('equipment-publish-category-files')?.addEventListener('click', () => openEquipmentCategoryFilePublish(selected));
  if (selected && ui.mode === 'view') {
    if (canMaintain()) {
      const sectionForm = lineSections(selected.line_id).length
        ? `<form id="equipment-section" class="live-form"><label>${esc(t('Section'))}<select name="section_id">${sectionOptions(selected.line_id, selected.section_id || '')}</select></label><button class="detail-button primary" type="submit">${esc(t('Save'))}</button><p id="equipment-section-error" class="form-error"></p></form>`
        : `<p class="live-note">${esc(t('No sections on this line yet.'))}</p>`;
      document.querySelector('.detail')?.insertAdjacentHTML('beforeend', sectionForm);
    }
    document.querySelector('.detail')?.insertAdjacentHTML('beforeend', '<div id="equipment-motor" class="equipment-motor"></div>');
    loadEquipmentMotor(selected);
    document.getElementById('equipment-open-sop')?.addEventListener('click', () => openEquipmentDocumentTab(selected, 'sop'));
    document.getElementById('equipment-open-manual')?.addEventListener('click', () => openEquipmentDocumentTab(selected, 'manual'));
    document.getElementById('equipment-open-spare-file')?.addEventListener('click', () => openEquipmentDocumentTab(selected, 'spare-parts'));
    document.getElementById('equipment-open-annual-plan')?.addEventListener('click', () => openEquipmentDocumentTab(selected, 'annual'));
    document.getElementById('equipment-open-qr')?.addEventListener('click', () => openEquipmentPublicQr(selected));
  }
  bindFilters();
  bindRows();
  bindForm(selected);
  bindDeletes();
  document.getElementById('equipment-edit')?.addEventListener('click', () => {
    if (!selected?.equipment_id) return;
    ui.mode = 'edit';
    ui.rowKey = equipmentRowKey(selected);
    draw('equipment');
  });
  document.getElementById('equipment-cancel')?.addEventListener('click', () => {
    ui.mode = 'view';
    draw('equipment');
  });
  document.getElementById('equipment-section')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selected?.equipment_id) return;
    const error = document.getElementById('equipment-section-error');
    const sectionId = new FormData(event.currentTarget).get('section_id') || null;
    try {
      await apiRequest(equipmentApiPath(selected, '/section'), { method: 'PUT', body: JSON.stringify({ section_id: sectionId || null }) });
      store = null;
      ui.rowKey = equipmentRowKey(selected);
      toast(t('Saved.'));
      await paint('equipment');
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
    }
  });
}

function readSopParagraphs() {
  const fields = [...document.querySelectorAll('[data-sop-paragraph]')];
  if (fields.length) return fields.map((field) => field.value);
  return [...document.querySelectorAll('.sop-text')].map((node) => (node.textContent === '—' ? '' : node.textContent));
}

function sopManualHtml(manual) {
  const doc = manual?.document || {};
  if (!doc || (!doc.title && !(doc.steps || []).length && !(doc.safety || []).length && !(doc.paragraphs || []).length)) return '';
  const paragraphs = (doc.paragraphs || []).map((body, index) => `<p class="sop-manual-paragraph"><b>${index + 1}.</b> ${esc(body)}</p>`).join('');
  if (paragraphs && !(doc.steps || []).length && !(doc.safety || []).length) {
    return `<article class="sop-manual" dir="rtl" lang="ar"><header class="sop-manual-head"><h2>${esc(doc.title || t('Standard operating procedure'))}</h2><small class="sop-manual-file">${esc(t('Imported file'))}: ${esc(manual.filename || '')}</small></header><div class="sop-manual-section"><div class="sop-manual-section-title">${esc(t('SOP paragraphs'))}</div>${paragraphs}</div></article>`;
  }
  const safetyHeaders = doc.safety_headers || {};
  const stepsHeaders = doc.steps_headers || {};
  const safetyDetail = safetyHeaders.detail || t('Detailed standards');
  const safetyDesc = safetyHeaders.description || t('Requirement description');
  const safetyCat = safetyHeaders.category || t('Category');
  const stepAction = stepsHeaders.action || t('Procedure and steps');
  const stepStandard = stepsHeaders.standard || t('Standards and measurements');
  const stepNotes = stepsHeaders.notes || t('Safety and quality notes');
  const stepPhase = stepsHeaders.phase || t('Main phase');
  const meta = `
    <div class="sop-manual-section">
      <div class="sop-manual-section-title">${esc(doc.meta_heading || t('Document and equipment information'))}</div>
      <div class="sop-manual-meta">
        <div class="sop-manual-meta-row"><span>${esc(doc.document_no_label || t('Document No.:'))}</span><b>${esc(doc.document_no || '—')}</b></div>
        <div class="sop-manual-meta-row"><span>${esc(doc.equipment_name_label || t('Equipment name:'))}</span><b>${esc(doc.equipment_name || '—')}</b></div>
        <div class="sop-manual-meta-row"><span>${esc(doc.location_label || t('Location / section:'))}</span><b>${esc(doc.location || '—')}</b></div>
      </div>
    </div>`;
  const safetyRows = (doc.safety || []).map((row) => `<tr>
      <td data-label="${esc(safetyDetail)}">${esc(row.detail || '—')}</td>
      <td data-label="${esc(safetyDesc)}">${esc(row.description || '—')}</td>
      <td data-label="${esc(safetyCat)}">${esc(row.category || '—')}</td>
    </tr>`).join('') || `<tr><td data-label="${esc(t('Category'))}" colspan="3">${esc(t('No records yet'))}</td></tr>`;
  const safety = `
    <div class="sop-manual-section">
      <div class="sop-manual-section-title">${esc(doc.safety_heading || t('Safety, LOTO and tools'))}</div>
      <div class="sop-manual-table-wrap">
        <table class="sop-manual-table">
          <thead><tr>
            <th>${esc(safetyDetail)}</th>
            <th>${esc(safetyDesc)}</th>
            <th>${esc(safetyCat)}</th>
          </tr></thead>
          <tbody>${safetyRows}</tbody>
        </table>
      </div>
    </div>`;
  const stepRows = (doc.steps || []).map((row) => `<tr>
      <td data-label="${esc(stepAction)}">${esc(row.action || '—')}</td>
      <td data-label="${esc(stepStandard)}">${esc(row.standard || '—')}</td>
      <td data-label="${esc(stepNotes)}">${esc(row.notes || '—')}</td>
      <td data-label="${esc(stepPhase)}">${esc(row.phase || '—')}</td>
    </tr>`).join('') || `<tr><td data-label="${esc(stepPhase)}" colspan="4">${esc(t('No records yet'))}</td></tr>`;
  const steps = `
    <div class="sop-manual-section">
      <div class="sop-manual-section-title">${esc(doc.steps_heading || t('Detailed maintenance steps'))}</div>
      <div class="sop-manual-table-wrap">
        <table class="sop-manual-table sop-manual-steps">
          <thead><tr>
            <th>${esc(stepAction)}</th>
            <th>${esc(stepStandard)}</th>
            <th>${esc(stepNotes)}</th>
            <th>${esc(stepPhase)}</th>
          </tr></thead>
          <tbody>${stepRows}</tbody>
        </table>
      </div>
    </div>`;
  const fileNote = manual.filename ? `<small class="sop-manual-file">${esc(t('Imported file'))}: ${esc(manual.filename)}</small>` : '';
  return `<article class="sop-manual" dir="rtl" lang="ar">
    <header class="sop-manual-head">
      <h2>${esc(doc.title || t('Standard operating procedure'))}</h2>
      <p>${esc(doc.subtitle || '')}</p>
      ${fileNote}
    </header>
    ${meta}${safety}${steps}${paragraphs ? `<div class="sop-manual-section"><div class="sop-manual-section-title">${esc(t('SOP paragraphs'))}</div>${paragraphs}</div>` : ''}
  </article>`;
}

function sopParagraphEditor(equipment, manual) {
  const locked = !canMaintain();
  const hasManual = sopHasManual(manual);
  const write = locked
    ? ''
    : `<button type="button" id="sop-import" class="detail-button primary">${esc(t(hasManual ? 'Replace SOP file' : 'Publish SOP file'))}</button><input id="sop-import-file" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>${hasManual ? `<button type="button" class="detail-button danger" data-delete="/equipment" data-delete-id="${esc(equipment.equipment_id)}" data-delete-suffix="/sop" data-delete-note="Delete this equipment SOP? The published file will be removed.">${esc(t('Delete SOP'))}</button>` : ''}`;
  const emptyNote = isTechnician()
    ? t('Select a machine that has a published SOP file.')
    : t('Each category has one shared SOP. Publish it from the category list.');
  const empty = `<p class="kpi-note">${esc(emptyNote)}</p>`;
  const viewer = hasManual
    ? `${sopManualHtml(manual)}${locked ? '' : `<p class="kpi-note">${esc(t('This operating manual opens inside the site in the same form as the imported Excel file.'))}</p>`}`
    : empty;
  return `<section class="sop-sheet">
    <div class="sop-sheet-bar">
      <h3>${esc(t('Operating manual'))} · ${esc(equipment.equipment_id)} · ${esc(equipment.name || '')}</h3>
      ${write}
    </div>
    ${viewer}
    <p id="sop-error" class="form-error"></p>
  </section>`;
}

async function loadSopBundle(equipmentId) {
  const data = await apiRequest(`/equipment/${encodeURIComponent(equipmentId)}/sop-paragraphs`);
  return {
    paragraphs: (data.items || []).map((item) => item.body || ''),
    manual: data.manual || null,
  };
}

async function loadSopParagraphs(equipmentId) {
  const data = await loadSopBundle(equipmentId);
  return data.paragraphs;
}

async function importSopParagraphs(file) {
  const equipmentId = ui.equipmentId;
  const error = document.getElementById('sop-error');
  if (!equipmentId || !canMaintain() || !file) return;
  if (error) error.textContent = '';
  const body = new FormData();
  body.append('file', file);
  try {
    await apiRequest(`/equipment/${encodeURIComponent(equipmentId)}/sop-paragraphs/import`, { method: 'POST', body });
    store = null;
    ui.rowKey = '';
    toast(t('SOP file imported.'));
    await paint('sop');
  } catch (exception) {
    if (error) error.textContent = t(exception.message);
  }
}

function openCategorySopPublish() {
  const groups = new Map();
  (store.equipment || []).forEach((item) => {
    const category = String(item.equipment_type || item.category || '').trim();
    if (!category) return;
    const key = category.toLowerCase();
    if (!groups.has(key)) groups.set(key, { name: category, equipment: [] });
    groups.get(key).equipment.push(item);
  });
  const categories = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (!categories.length) { toast(t('No equipment categories found.')); return; }
  const overlay = document.createElement('div');
  overlay.className = 'category-pm-overlay';
  const equipment = [...(store.equipment || [])].sort((a, b) => `${a.equipment_id} ${a.name}`.localeCompare(`${b.equipment_id} ${b.name}`));
  overlay.innerHTML = `<section class="category-pm-dialog sop-publish-dialog" role="dialog" aria-modal="true" aria-labelledby="category-sop-title"><header><div><h2 id="category-sop-title">${esc(t('Publish SOP'))}</h2><p>${esc(t('Choose whether this file is shared by a category or assigned to one equipment item.'))}</p></div><button type="button" class="category-pm-close" aria-label="${esc(t('Close'))}">×</button></header><form id="category-sop-form" class="live-form"><label>${esc(t('Publish scope'))}<select name="scope" id="sop-publish-scope"><option value="category">${esc(t('One shared SOP for a category'))}</option><option value="equipment">${esc(t('One SOP for one equipment'))}</option></select></label><label class="sop-publish-category-field">${esc(t('Category'))}<select name="category" id="category-sop-category">${categories.map((group) => `<option value="${esc(group.name)}">${esc(group.name)} · ${group.equipment.length} ${esc(t('equipment'))}</option>`).join('')}</select></label><label class="sop-publish-equipment-field" hidden>${esc(t('Equipment'))}<select name="equipment_id" id="sop-publish-equipment">${equipment.map((item) => `<option value="${esc(item.equipment_id)}">${esc(item.equipment_id)} — ${esc(item.name)} · ${esc(item.equipment_type || '')}</option>`).join('')}</select></label><label class="category-pm-task">${esc(t('SOP Excel file (.xlsx)'))}<input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required></label><p class="sop-publish-help">${esc(t('For category publishing, the same file applies to every machine in that category. For equipment publishing, it applies to the selected machine only.'))}</p><p id="category-sop-error" class="form-error"></p><footer><button type="button" class="detail-button" id="category-sop-cancel">${esc(t('Cancel'))}</button><button type="submit" class="detail-button primary" id="category-sop-publish">${esc(t('Publish SOP'))}</button></footer></form></section>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('.category-pm-close').addEventListener('click', close);
  overlay.querySelector('#category-sop-cancel').addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  const scope = overlay.querySelector('#sop-publish-scope');
  const syncScope = () => {
    overlay.querySelector('.sop-publish-category-field').hidden = scope.value !== 'category';
    overlay.querySelector('.sop-publish-equipment-field').hidden = scope.value !== 'equipment';
  };
  scope.addEventListener('change', syncScope);
  syncScope();
  overlay.querySelector('#category-sop-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const isEquipment = scope.value === 'equipment';
    const category = event.currentTarget.elements.category.value;
    const equipmentId = event.currentTarget.elements.equipment_id.value;
    const file = event.currentTarget.elements.file.files?.[0];
    const error = overlay.querySelector('#category-sop-error');
    const button = overlay.querySelector('#category-sop-publish');
    if (!file) { error.textContent = t('Choose a file to import.'); return; }
    const body = new FormData();
    if (isEquipment) body.append('equipment_id', equipmentId);
    else body.append('category', category);
    body.append('file', file);
    button.disabled = true;
    try {
      const result = await apiRequest(isEquipment ? '/sops/publish-equipment' : '/sops/publish-category', { method: 'POST', body });
      close();
      store = null;
      ui.equipmentId = isEquipment ? equipmentId : '';
      ui.sopCategory = isEquipment ? '' : category;
      ui.rowKey = '';
      toast(isEquipment ? `${t('SOP published for equipment')}: ${result.equipment_id}.` : `${t('Published one SOP for category')}: ${result.category}.`);
      await paint('sop');
    } catch (exception) {
      error.textContent = t(exception.message || 'Could not publish SOP.');
      button.disabled = false;
    }
  });
}

async function openPublishedSop(sop) {
  const overlay = document.createElement('div');
  overlay.className = 'equipment-document-overlay';
  const targetEquipment = (store.equipment || []).find((item) => item.equipment_id === sop.equipment_id);
  const subtitle = sop.category_sop
    ? `${t('Shared category SOP')} · ${sop.category}`
    : `${sop.equipment_id} — ${sop.equipment_name || targetEquipment?.name || ''} · ${sop.category || targetEquipment?.equipment_type || ''}`;
  overlay.innerHTML = `<section class="equipment-document-page sop-document-viewer" role="dialog" aria-modal="true" aria-labelledby="published-sop-title"><header class="equipment-document-header"><div><h2 id="published-sop-title">${esc(sop.title || t('Standard operating procedure'))}</h2><p>${esc(subtitle)} · ${esc(t('Revision'))} ${esc(sop.revision || '—')}</p></div><button type="button" id="published-sop-close" aria-label="${esc(t('Close'))}">×</button></header><main class="equipment-document-content" id="published-sop-content"><p class="live-note">${esc(t('Loading SOP...'))}</p></main></section>`;
  document.body.appendChild(overlay);
  const previousOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  const close = () => { document.removeEventListener('keydown', onKeyDown); document.body.style.overflow = previousOverflow; overlay.remove(); };
  const onKeyDown = (event) => { if (event.key === 'Escape') close(); };
  document.addEventListener('keydown', onKeyDown);
  overlay.querySelector('#published-sop-close').addEventListener('click', close);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  try {
    const payload = sop.category_sop
      ? await apiRequest(`/sop-category-manual?category=${encodeURIComponent(sop.category)}`)
      : await apiRequest(`/equipment/${encodeURIComponent(sop.equipment_id)}/sop-paragraphs`);
    if (overlay.isConnected) overlay.querySelector('#published-sop-content').innerHTML = sopManualHtml(payload?.manual || payload) || `<p class="live-note">${esc(t('No SOP document is available.'))}</p>`;
  } catch (exception) {
    if (overlay.isConnected) overlay.querySelector('#published-sop-content').innerHTML = `<p class="live-note">${esc(t(exception.message || 'Could not load SOP.'))}</p>`;
  }
}

async function drawSops() {
  if (!store) await loadStore();
  const techView = isTechnician();
  const withSop = equipmentIdsWithSopFile();
  if (techView && ui.equipmentId && !withSop.has(ui.equipmentId)) {
    ui.equipmentId = '';
    ui.rowKey = '';
  }
  const chosen = ui.equipmentId;
  const equipment = equipmentOf(chosen);
  let manual = null;
  if (chosen) {
    try {
      const bundle = await loadSopBundle(chosen);
      manual = bundle.manual;
    } catch (_) {
      manual = null;
    }
  }
  const all = store.sops || [];
  const machines = (store.equipment || []).filter((item) => {
    if (selectedPlantIds().length && !selectedPlantIds().includes(item.plant_id)) return false;
    if (!selectedPlantIds().length && ui.plantId && item.plant_id !== ui.plantId) return false;
    if (ui.lineId && item.line_id !== ui.lineId) return false;
    if (ui.sectionId && item.section_id !== ui.sectionId) return false;
    if (!equipmentMatchesQuery(item)) return false;
    return true;
  });
  const published = all.filter((sop) => /Published|Approved/i.test(sop.status || '') || sop.document_path);
  const machineIds = new Set(machines.map((item) => item.equipment_id));
  const publishedScoped = published.filter((sop) => (sop.equipment_ids || [sop.equipment_id]).some((id) => machineIds.has(id)));
  const publishedEquipmentIds = new Set(publishedScoped.flatMap((sop) => (sop.equipment_ids || [sop.equipment_id]).filter((id) => machineIds.has(id))));
  const categoriesInScope = new Set(machines.map((item) => String(item.equipment_type || '').trim().toLowerCase()).filter(Boolean));
  const rows = all.filter((sop) => {
    const category = String(sop.category || sop.sop_type || '').trim().toLowerCase();
    if (!category || !categoriesInScope.has(category)) return false;
    if (ui.equipmentId && !(sop.equipment_ids || []).includes(ui.equipmentId) && sop.equipment_id !== ui.equipmentId) return false;
    if (ui.tab === 'Published') return /Published|Approved/i.test(sop.status || '') || sop.document_path;
    return true;
  });
  const selected = rows.find((sop) => sop.category === ui.sopCategory)
    || rows.find((sop) => sop.sop_id === ui.rowKey)
    || rows[0];
  if (!techView && selected && selected.category !== ui.sopCategory) ui.sopCategory = selected.category;
  if (!techView && selected) {
    try {
      const payload = await apiRequest(`/sop-category-manual?category=${encodeURIComponent(selected.category)}`);
      manual = payload?.document ? payload : null;
    } catch (_) {
      manual = null;
    }
  }
  const missing = Math.max(0, categoriesInScope.size - new Set(publishedScoped.map((sop) => sop.category.toLowerCase())).size);
  document.getElementById('metric-grid').innerHTML = techView
    ? metrics([
      ['Equipment with SOP', String(publishedEquipmentIds.size), '⚙', 'blue', ''],
      ['Published SOPs', String(publishedScoped.length), '✓', 'green', ''],
      ['Open published SOP', String(publishedEquipmentIds.size), '▤', 'purple', ''],
    ])
    : metrics([
      ['Equipment', String(machines.length), '⚙', 'blue', ''],
      ['Categories', String(categoriesInScope.size), '▦', 'purple', ''],
      ['Published SOPs', String(publishedScoped.length), '✓', 'green', ''],
      ['Categories without SOP', String(missing), '!', 'red', ''],
      ['File publish only', 'xlsx', '◈', 'blue', ''],
      ['Compliance', `${categoriesInScope.size ? numberText((publishedScoped.length / categoriesInScope.size) * 100) : 0}%`, '◈', 'green', ''],
    ]);
  const pickNote = techView
    ? t('Select a machine that has a published SOP file.')
    : t('Select a published SOP to open the full document.');
  const hasManual = sopHasManual(manual);
  const filterBar = filtersHtml({ sopOnly: techView });
  const categoryPublishAction = !techView && canMaintain()
    ? `<div class="sop-category-action"><div><b>${esc(t('Publish an SOP'))}</b><small>${esc(t('Publish one shared file for a category or a separate file for one equipment item.'))}</small></div><button type="button" class="detail-button primary" id="category-sop-open">${esc(t('Publish SOP'))}</button></div>`
    : '';
  let markup;
  if (techView) {
    const list = assetList(chosen, { requireSop: true });
    const sheet = equipment
      ? sopParagraphEditor(equipment, manual)
      : `<p class="live-note">${esc(pickNote)}</p>`;
    markup = `<section class="panel sop-tech-panel">${filterBar}<div class="sop-tech-layout">${list}<div class="sop-tech-view">${sheet}</div></div></section>`;
  } else {
    const body = rows.map((sop) => `<tr data-open-sop="${esc(sop.sop_id)}" tabindex="0" role="button" title="${esc(t('Open SOP document'))}">${cell(esc(sop.sop_id), true)}${cell(esc(sop.title || '—'))}${cell(esc(sop.category || '—'))}${cell(esc(sop.category_sop ? t('All equipment in category') : `${sop.equipment_id || ''} — ${sop.equipment_name || ''}`))}${cell(esc(sop.revision || '—'))}${cell(liveBadge(sop.status))}${cell(esc(sop.document_path || '—'))}</tr>`);
    const emptyHint = rows.length ? '' : `<p class="live-note sop-list-empty">${esc(t('No published SOP files match these filters.'))}</p>`;
    markup = `<section class="panel sop-published-board">${categoryPublishAction}${filterBar}${tabsHtml(['All SOPs', 'Published'])}<p class="sop-open-hint">${esc(pickNote)}</p>${emptyHint}${tableShell(['SOP Code', 'SOP Title', 'Category', 'Applies to', 'Version', 'Status', 'Imported file'], body, shown(rows.length, rows.length, 'SOPs'))}</section>`;
  }
  document.getElementById('workspace').className = `workspace sop-board${techView ? '' : ' sop-published-workspace'}`;
  document.getElementById('workspace').innerHTML = markup;
  bindFilters();
  bindAssets();
  if (!techView) {
    const openRow = (row) => {
      const sop = (store.sops || []).find((item) => item.sop_id === row.dataset.openSop);
      if (sop) openPublishedSop(sop);
    };
    document.querySelectorAll('[data-open-sop]').forEach((row) => {
      row.addEventListener('click', () => openRow(row));
      row.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openRow(row); } });
    });
  }
  bindDeletes();
  document.getElementById('category-sop-open')?.addEventListener('click', openCategorySopPublish);
  document.querySelector('.asset.selected')?.scrollIntoView({ block: 'nearest' });
  const importButton = document.getElementById('sop-import');
  const importFile = document.getElementById('sop-import-file');
  importButton?.addEventListener('click', () => importFile?.click());
  importFile?.addEventListener('change', async () => {
    const file = importFile.files?.[0];
    importFile.value = '';
    if (file) await importSopParagraphs(file);
  });
}

function workOrderFor(row) {
  if (!row) return null;
  if (row.wo_id) {
    const linked = store.orders.find((order) => order.work_order_id === row.wo_id);
    if (linked) return linked;
  }
  const code = row.equipment_id;
  const matches = store.orders.filter((order) => order.equipment_id === code || order.manual_equipment_code === code);
  const recordDay = String(row.record_date || '').slice(0, 10);
  const sameDay = matches.filter((order) => order.planned_date === recordDay || order.request_date === recordDay);
  return sameDay[0] || matches[0] || null;
}

function workOrderNumber(row) {
  return workOrderFor(row)?.work_order_number || row?.wo_id || workOrderFor(row)?.work_order_id || '';
}

function maintenanceKind(row) {
  const type = String(row?.record_type || workOrderFor(row)?.work_order_type || '').trim();
  if (/Oil change/i.test(type)) return 'Oil change';
  if (/Emergency/i.test(type)) return 'Emergency';
  if (/Corrective/i.test(type)) return 'Corrective';
  if (/Preventive/i.test(type)) return 'Preventive';
  if (/Routine/i.test(type)) return 'Routine';
  if (/Inspection/i.test(type)) return 'Inspection';
  if (/Lubrication/i.test(type)) return 'Lubrication';
  return type || '';
}

function isLogEntry(row) {
  return Boolean(maintenanceKind(row));
}

function machineRecordMatchesEquipment(row, equipment) {
  if (!row || !equipment || row.equipment_id !== equipment.equipment_id) return false;
  if (row.plant_id && row.plant_id !== equipment.plant_id) return false;
  if (row.line_id && row.line_id !== equipment.line_id) return false;
  if (row.plant_id && row.line_id) return true;
  const candidates = (store?.equipment || []).filter((item) => item.equipment_id === row.equipment_id
    && (!row.plant_id || item.plant_id === row.plant_id)
    && (!row.line_id || item.line_id === row.line_id));
  return candidates.length === 1 && equipmentRowKey(candidates[0]) === equipmentRowKey(equipment);
}

function logRowFillScore(row) {
  return (
    (row?.daily_report_id ? 4 : 0)
    + (row?.action || row?.description ? 2 : 0)
    + (row?.downtime_h != null && row?.downtime_h !== '' ? 1 : 0)
    + (row?.spare_parts ? 1 : 0)
    + (Number(row?.id) || 0) / 1e9
  );
}

function dedupeLogRows(rows) {
  const bestByKey = new Map();
  const order = [];
  for (const row of rows || []) {
    const wo = workOrderNumber(row);
    const key = wo ? `wo:${wo}` : `id:${row.id}`;
    const previous = bestByKey.get(key);
    if (!previous) {
      bestByKey.set(key, row);
      order.push(key);
      continue;
    }
    if (logRowFillScore(row) > logRowFillScore(previous)) bestByKey.set(key, row);
  }
  return order.map((key) => bestByKey.get(key)).filter(Boolean);
}

function topEquipmentByLogCount(limit = 10) {
  const records = dedupeLogRows(scoped(store.records || []).filter(isLogEntry));
  const plants = selectedPlantIds();
  const ranked = (store?.equipment || [])
    .filter((item) => {
      if (!records.some((row) => machineRecordMatchesEquipment(row, item))) return false;
      if (plants.length && !plants.includes(item.plant_id)) return false;
      if (!plants.length && ui.plantId && item.plant_id !== ui.plantId) return false;
      if (ui.lineId && item.line_id !== ui.lineId) return false;
      if (ui.sectionId && item.section_id !== ui.sectionId) return false;
      return true;
    })
    .map((item) => ({
      item,
      count: records.filter((row) => machineRecordMatchesEquipment(row, item)).length,
    }))
    .sort((a, b) => b.count - a.count || String(a.item.equipment_id).localeCompare(String(b.item.equipment_id)))
    .slice(0, limit);
  return ranked;
}

function logCode(kind) {
  if (kind === 'Emergency') return 'EM';
  if (kind === 'Oil change') return 'OC';
  if (kind === 'Corrective') return 'CM';
  if (kind === 'Preventive') return 'PM';
  if (kind === 'Routine') return 'RT';
  if (kind === 'Inspection') return 'IN';
  if (kind === 'Lubrication') return 'LU';
  return kind ? String(kind).slice(0, 2).toUpperCase() : '';
}

function logParts(text) {
  const names = [];
  const numbers = [];
  const quantities = [];
  String(text || '').split('\n').map((line) => line.trim()).filter(Boolean).forEach((line) => {
    const match = line.match(/^\d+\s*\|\s*(.*?)\s*\|\s*No:\s*([^|]*?)(?:\s*\|\s*Qty:\s*(.*))?$/i);
    if (!match) {
      names.push(line);
      return;
    }
    if (match[1] && match[1] !== '—') names.push(match[1]);
    if (match[2] && match[2] !== '—') numbers.push(match[2]);
    const quantity = String(match[3] || '').trim();
    if (quantity && quantity !== '—' && quantity !== '-') quantities.push(quantity);
  });
  return {
    names: names.join('، ') || '—',
    numbers: numbers.join('، ') || '—',
    quantity: quantities.join('، ') || '—',
  };
}

function oilChangeParts(row) {
  const text = String(row?.description || row?.action || '').replace(/^Oil change:\s*/, '');
  const bits = text.split(' — ').map((part) => part.trim()).filter(Boolean);
  return {
    names: bits[0] || '—',
    numbers: '—',
    quantity: bits[1] || '—',
    work: bits[3] || bits[2] || t('Oil change'),
  };
}

function machinePlace(equipment) {
  if (!equipment) return '—';
  const plant = store.plants.find((row) => row.plant_id === equipment.plant_id)?.name || '';
  const line = store.lines.find((row) => row.line_id === equipment.line_id);
  const lineLabel = line?.name || (line?.line_number != null && line.line_number !== '' ? `${t('Line')} ${line.line_number}` : '');
  const section = sectionName(equipment.section_id);
  return [plant, lineLabel, section, equipment.area].filter(Boolean).join(' / ') || '—';
}

function machineLogPaper(equipment, rows) {
  const body = rows.map((row, index) => {
    const kind = maintenanceKind(row);
    const parts = kind === 'Oil change' ? oilChangeParts(row) : { ...logParts(row.spare_parts), work: row.action || row.description || '—' };
    const reason = kind === 'Oil change' ? t('Oil change') : (row.cause || '—');
    const downtime = row.downtime_h == null || row.downtime_h === '' ? '—' : numberText(row.downtime_h, 2);
    const remove = canMaintain() ? `<td class="no-print"><button type="button" class="detail-button danger log-delete" data-delete="/machine-records" data-delete-id="${esc(row.id)}" data-delete-keep="1">${esc(t('Delete'))}</button></td>` : '';
    return `<tr><td>${index + 1}</td><td>${esc(fmtDate(row.record_date))}</td><td>${esc(logCode(kind))}</td><td>${esc(reason)}</td><td>${esc(parts.work)}</td><td>${esc(workOrderNumber(row) || '—')}</td><td>${esc(parts.names)}</td><td>${esc(parts.numbers)}</td><td>${esc(parts.quantity)}</td><td>${esc(downtime)}</td><td>${esc([technicianName(row.technician_id), row.team_technicians].filter(Boolean).join(', ') || '—')}</td>${remove}</tr>`;
  }).join('') || `<tr><td colspan="${canMaintain() ? 12 : 11}">${esc(t('No log lines for this machine yet.'))}</td></tr>`;
  const commissioned = String(equipment?.commissioning_date || '').slice(0, 10);
  const lock = canMaintain() ? '' : ' readonly';
  const saveFacts = canMaintain() ? `<button class="detail-button primary no-print log-facts-save" type="submit">${esc(t('Save'))}</button>` : '';
  return `<form class="lube-paper machine-log" id="machine-log"><header class="lube-head"><img src="logo-rayan.png?v=3" alt="Rayan"><div><h2>${esc(t('Equipment maintenance log'))}</h2><p>${esc(t('Mechanical Maintenance Department'))}</p></div><dl>${formNo('equipment_log') ? `<div><dt>${esc(t('Form No.:'))}</dt><dd>${esc(formNo('equipment_log'))}</dd></div>` : ''}<div><dt>${esc(t('Document no.'))}</dt><dd>${esc(equipment?.equipment_id || '—')}</dd></div><div><dt>${esc(t('Revision no.'))}</dt><dd>00</dd></div><div><dt>${esc(t('Issue date'))}</dt><dd>${esc(fmtDate(rows[0]?.record_date) || '—')}</dd></div></dl></header><p class="log-approve">${esc(t('Approved according to'))}: ${esc(t('Mechanical Maintenance Department'))}</p><div class="log-facts"><section><h3>${esc(t('Equipment data'))}</h3><dl><div><dt>${esc(t('Log machine name'))}</dt><dd>${esc(equipment?.name || '—')}</dd></div><div><dt>${esc(t('Machine number'))}</dt><dd>${esc(equipment?.equipment_id || '—')}</dd></div><div><dt>${esc(t('Location / section'))}</dt><dd>${esc(machinePlace(equipment))}</dd></div><div><dt>${esc(t('Commissioning date'))}</dt><dd><input name="commissioning_date" type="date" value="${esc(commissioned)}"${lock}></dd></div><div><dt>${esc(t('Manufacturer'))}</dt><dd><input name="manufacturer" value="${esc(equipment?.manufacturer || '')}"${lock}></dd></div></dl>${saveFacts}</section><section><h3>${esc(t('Maintenance type key'))}</h3><table class="log-key"><thead><tr><th>${esc(t('Maintenance type'))}</th><th>${esc(t('Symbol'))}</th></tr></thead><tbody><tr><td>${esc(t('Preventive'))}</td><td>PM</td></tr><tr><td>${esc(t('Corrective'))}</td><td>CM</td></tr><tr><td>${esc(t('Emergency'))}</td><td>EM</td></tr><tr><td>${esc(t('Routine'))}</td><td>RT</td></tr><tr><td>${esc(t('Inspection'))}</td><td>IN</td></tr><tr><td>${esc(t('Oil change'))}</td><td>OC</td></tr><tr><td>${esc(t('Lubrication'))}</td><td>LU</td></tr></tbody></table></section></div><h3 class="log-table-title">${esc(t('Maintenance work and details'))}</h3><div class="sheet-scroll"><table class="lube-table log-table"><colgroup><col class="c-no"><col class="c-date"><col class="c-type"><col class="c-reason"><col class="c-work"><col class="c-order"><col class="c-parts"><col class="c-partno"><col class="c-qty"><col class="c-down"><col class="c-tech">${canMaintain() ? '<col class="c-remove no-print">' : ''}</colgroup><thead><tr><th>${esc(t('No.'))}</th><th>${esc(t('Maintenance date'))}</th><th>${esc(t('Maintenance type'))}</th><th>${esc(t('Reason for maintenance'))}</th><th>${esc(t('Work performed'))}</th><th>${esc(t('Work order no.'))}</th><th>${esc(t('Parts used'))}</th><th>${esc(t('Part No.'))}</th><th>${esc(t('Quantity'))}</th><th>${esc(t('Downtime time'))}</th><th>${esc(t('Technician name'))}</th>${canMaintain() ? `<th class="no-print">${esc(t('Delete'))}</th>` : ''}</tr></thead><tbody>${body}</tbody></table></div></form>`;
}

function drawRecords() {
  const ranked = topEquipmentByLogCount(Number.MAX_SAFE_INTEGER);
  const top = ranked.slice(0, 10);
  const topKeys = top.map((row) => equipmentRowKey(row.item));
  const countByKey = Object.fromEntries(ranked.map((row) => [equipmentRowKey(row.item), row.count]));
  const previousMatches = visibleEquipment('').filter((item) => item.equipment_id === ui.equipmentId);
  let chosenKey = ui.rowKey.includes('::')
    ? ui.rowKey
    : (previousMatches.length === 1 ? equipmentRowKey(previousMatches[0]) : '');
  const searching = Boolean(String(ui.equipmentQuery || '').trim());
  const listItems = searching || (chosenKey && !topKeys.includes(chosenKey))
    ? visibleEquipment()
    : top.map((row) => row.item);
  const visibleKeys = listItems.map(equipmentRowKey);
  if (chosenKey && !visibleKeys.includes(chosenKey)) {
    chosenKey = '';
    ui.equipmentId = '';
    ui.rowKey = '';
  }
  const equipment = listItems.find((item) => equipmentRowKey(item) === chosenKey) || null;
  if (equipment) {
    ui.equipmentId = equipment.equipment_id;
    ui.rowKey = chosenKey;
  }
  const listed = dedupeLogRows(scoped(store.records).filter(isLogEntry).filter((row) => {
    return machineRecordMatchesEquipment(row, equipment);
  }));
  const rows = listed.filter((row) => ui.tab === 'All' || maintenanceKind(row) === ui.tab)
    .slice()
    .sort((a, b) => String(a.record_date || '').localeCompare(String(b.record_date || '')) || a.id - b.id);
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Total', String(listed.length), '▤', 'blue', ''],
    ['Preventive', String(listed.filter((row) => maintenanceKind(row) === 'Preventive').length), '◷', 'blue', ''],
    ['Corrective', String(listed.filter((row) => maintenanceKind(row) === 'Corrective').length), '⚒', 'orange', ''],
    ['Emergency', String(listed.filter((row) => maintenanceKind(row) === 'Emergency').length), '◉', 'red', ''],
    ['Routine', String(listed.filter((row) => maintenanceKind(row) === 'Routine').length), '▣', 'purple', ''],
    ['Inspection', String(listed.filter((row) => maintenanceKind(row) === 'Inspection').length), '✓', 'green', ''],
  ]);
  dateLabel(listed.map((row) => row.record_date));
  document.getElementById('workspace').className = 'workspace log-board';
  document.getElementById('workspace').innerHTML = `<section class="panel"><div class="split">${assetList(chosenKey, {
    items: listItems,
    orderIds: ranked.map((row) => equipmentRowKey(row.item)),
    counts: countByKey,
    identityKey: true,
    heading: 'Top 10 by maintenance',
    emptyNote: searching ? 'No equipment found' : 'No equipment with maintenance actions yet.',
    recordFilters: true,
  })}<div class="asset-view">${tabsHtml(['All', 'Preventive', 'Corrective', 'Emergency', 'Routine', 'Inspection', 'Oil change'])}${equipment ? `${machineLogPaper(equipment, rows)}<div id="equipment-log-motor" class="equipment-motor log-temp-panel"></div>` : `<p class="live-note">${esc(t('Select a machine to open its maintenance log.'))}</p>`}</div></div></section>`;
  bindAssets();
  bindFilters();
  bindRows();
  bindDeletes();
  if (equipment) loadEquipmentMotor(equipment, { boxId: 'equipment-log-motor', tempOnly: true });
  document.getElementById('machine-log')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!canMaintain() || !equipment) return;
    const form = event.currentTarget;
    const error = form.querySelector('.form-error');
    const manufacturer = form.querySelector('[name="manufacturer"]').value.trim();
    const commissioning = form.querySelector('[name="commissioning_date"]').value;
    try {
      const saved = await apiRequest(equipmentApiPath(equipment, '/log-facts'), {
        method: 'PUT',
        body: JSON.stringify({ manufacturer: manufacturer || null, commissioning_date: commissioning || null }),
      });
      equipment.manufacturer = saved.manufacturer;
      equipment.commissioning_date = saved.commissioning_date;
      toast(t('Saved.'));
    } catch (exception) {
      if (error) error.textContent = t(exception.message);
      else toast(t(exception.message));
    }
  });
}

function jobPartRows(text) {
  const parsed = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = line.match(/^\d+ \| (.*?) \| No: (.*)$/);
    if (!match) return { name: line, number: '' };
    return { name: match[1] === '—' ? '' : match[1], number: match[2] === '—' ? '' : match[2] };
  });
  while (parsed.length < 5) parsed.push({ name: '', number: '' });
  return parsed.map((part, index) => `<tr><td class="lube-no">${index + 1}</td><td><input data-job-part="name" value="${esc(part.name)}"></td><td><input data-job-part="number" value="${esc(part.number)}"></td></tr>`).join('');
}

function jobTypeLabel(type) {
  if (type === 'Corrective') return t('Curative');
  return t(type || '');
}

function jobTypeOptions(selected = 'Corrective') {
  return [
    ['Preventive', 'Preventive'],
    ['Corrective', 'Curative'],
    ['Emergency', 'Emergency'],
    ['Routine', 'Routine'],
    ['Inspection', 'Inspection'],
  ].map(([value, label]) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(t(label))}</option>`).join('');
}

function jobLineLabel(line) {
  if (!line) return '';
  const numbered = line.line_number != null && line.line_number !== '' ? `${t('Line')} ${line.line_number}` : '';
  const ownName = line.name && line.name !== `Line ${line.line_number}` ? line.name : '';
  if (numbered && ownName) return `${numbered} · ${ownName}`;
  return numbered || ownName || line.line_id || '';
}

function jobLocation(order) {
  const equipment = store.equipment.find((item) => item.equipment_id === order?.equipment_id);
  const plantId = equipment?.plant_id || order?.manual_plant_id;
  const lineId = equipment?.line_id || order?.manual_line_id;
  const sectionId = equipment?.section_id || '';
  const plant = store.plants.find((item) => item.plant_id === plantId)?.name || '';
  const line = jobLineLabel(store.lines.find((item) => item.line_id === lineId));
  return { plant, line, section: sectionName(sectionId) };
}

function jobOrderNumber(plantId, when) {
  const plant = (store.plants || []).find((item) => item.plant_id === plantId);
  const code = String(plant?.order_code || '').trim().toUpperCase();
  if (!code) return '';
  const year = String(when || '').slice(0, 4) || String(new Date().getFullYear());
  const stem = `${code}${year}-`;
  let highest = 0;
  (store.orders || []).forEach((order) => {
    const id = String(order.work_order_id || '');
    if (!id.startsWith(stem)) return;
    const tail = id.slice(stem.length);
    if (/^\d+$/.test(tail)) highest = Math.max(highest, Number(tail));
  });
  return `${stem}${String(highest + 1).padStart(3, '0')}`;
}

function jobField(label, control, extra = '') {
  return `<label class="${extra}"><span>${esc(t(label))}</span>${control}</label>`;
}

function jobHead() {
  return `<header class="lube-head"><img src="logo-rayan.png?v=3" alt="Rayan"><div><h2>${esc(t('Maintenance Job Order'))}</h2><small>Maintenance Job Order</small></div><dl><div><dt>${esc(t('Form No.:'))}</dt><dd>${esc(formNo('job_order'))}</dd></div><div><dt>${esc(t('Rev.'))}</dt><dd>a</dd></div></dl></header>`;
}

function bindJobPlace(form) {
  const plantSelect = form.querySelector('#job-plant');
  const lineSelect = form.querySelector('#job-line');
  const sectionSelect = form.querySelector('#job-section');
  const machine = form.querySelector('#job-equipment');
  const list = form.querySelector('#job-equipment-list');
  if (!plantSelect || !lineSelect || !sectionSelect || !machine || !list) return;
  let syncing = false;
  const fillLines = (keep) => {
    const lines = store.lines
      .filter((line) => line.plant_id === plantSelect.value && line.active !== false)
      .sort((a, b) => String(a.line_number ?? '').localeCompare(String(b.line_number ?? ''), undefined, { numeric: true, sensitivity: 'base' }));
    lineSelect.innerHTML = `<option value="">${esc(t(plantSelect.value ? 'Select line number' : 'Select a plant first'))}</option>${lines.map((line) => `<option value="${esc(line.line_id)}"${line.line_id === keep ? ' selected' : ''}>${esc(jobLineLabel(line))}</option>`).join('')}`;
  };
  const fillSections = (keep) => {
    sectionSelect.innerHTML = sectionOptions(lineSelect.value, keep, lineSelect.value ? 'No section' : 'Select a line first');
  };
  const fillMachines = () => {
    const rows = store.equipment.filter((item) => {
      const plant = store.plants.find((row) => row.plant_id === item.plant_id);
      if (plant && plant.active === false) return false;
      if (plantSelect.value && item.plant_id !== plantSelect.value) return false;
      if (lineSelect.value && item.line_id !== lineSelect.value) return false;
      if (lineSelect.value && (item.section_id || '') !== sectionSelect.value) return false;
      return true;
    });
    list.innerHTML = rows.map((item) => `<option value="${esc(item.equipment_id)}"></option><option value="${esc(item.name)}"></option>`).join('');
  };
  const applyMachine = () => {
    const item = matchEquipment(machine.value);
    if (!item || syncing) return;
    syncing = true;
    if (item.plant_id && openPlants().some((plant) => plant.plant_id === item.plant_id)) plantSelect.value = item.plant_id;
    fillLines(item.line_id || '');
    fillSections(item.section_id || '');
    syncing = false;
    fillMachines();
    refreshJobNumber();
  };
  plantSelect.addEventListener('change', () => {
    if (syncing) return;
    fillLines('');
    fillSections('');
    fillMachines();
    refreshJobNumber();
  });
  lineSelect.addEventListener('change', () => {
    if (syncing) return;
    fillSections('');
    fillMachines();
  });
  sectionSelect.addEventListener('change', () => { if (!syncing) fillMachines(); });
  machine.addEventListener('input', applyMachine);
  machine.addEventListener('change', applyMachine);
  const refreshJobNumber = () => {
    const box = form.querySelector('#job-number');
    if (!box) return;
    const next = jobOrderNumber(plantSelect.value, form.querySelector('[name="planned_date"]')?.value);
    box.value = next || t(plantSelect.value ? 'Set the work order code for this plant.' : 'Created when saved');
  };
  form.querySelector('[name="planned_date"]')?.addEventListener('change', refreshJobNumber);
  fillLines('');
  fillSections('');
  fillMachines();
  refreshJobNumber();
}

function jobActions(order) {
  const pdf = order ? `<button type="button" id="job-pdf-export">${esc(t('Export PDF'))}</button>` : '';
  const submitLabel = order && isTechnician() ? t('Submit order') : t('Save');
  return `<p id="live-form-error" class="form-error"></p><div class="lube-actions no-print">${pdf}<button type="button" id="job-back">${esc(t('Back'))}</button><button type="submit">${esc(submitLabel)}</button></div>`;
}

function orderForPdf(order) {
  const form = document.getElementById('live-form');
  if (!form || form.dataset.orderId !== order.work_order_id) return order;
  const parts = [...form.querySelectorAll('#job-parts tr')].map((row) => {
    const name = row.querySelector('[data-job-part="name"]')?.value.trim() || '';
    const number = row.querySelector('[data-job-part="number"]')?.value.trim() || '';
    if (!name && !number) return '';
    return `1 | ${name || '—'} | No: ${number || '—'}`;
  }).filter(Boolean);
  return {
    ...order,
    corrective_action: form.querySelector('[name="corrective_action"]')?.value ?? order.corrective_action,
    verification: form.querySelector('[name="verification"]')?.value ?? order.verification,
    parts_used: parts.join('\n'),
  };
}

function installPdfPrintStyles() {
  const existing = document.getElementById('pdf-export-print-rules');
  if (existing) return existing;
  const theme = [...document.styleSheets].find((sheet) => sheet.href?.includes('/css/theme.css'));
  if (!theme) throw new Error('The document print layout is not available.');
  const printRules = [...theme.cssRules].find((rule) => rule.type === CSSRule.MEDIA_RULE && /print/.test(rule.conditionText));
  if (!printRules) throw new Error('The document print layout is not available.');
  const style = document.createElement('style');
  style.id = 'pdf-export-print-rules';
  style.textContent = [...printRules.cssRules].map((rule) => rule.cssText).join('\n');
  document.head.append(style);
  return style;
}

async function downloadStyledPdf(element, filename, { format = 'a3', orientation = 'landscape', margin = 7 } = {}) {
  if (typeof html2pdf !== 'function') throw new Error('PDF export library did not load. Refresh and try again.');
  await document.fonts?.ready;
  await Promise.all([...element.querySelectorAll('img')].map((image) => image.complete ? Promise.resolve() : new Promise((resolve) => {
    image.addEventListener('load', resolve, { once: true });
    image.addEventListener('error', resolve, { once: true });
    setTimeout(resolve, 10000);
  })));
  const blob = await html2pdf().set({
    margin,
    image: { type: 'jpeg', quality: 0.96 },
    html2canvas: { scale: 1.5, useCORS: true, logging: false, backgroundColor: '#ffffff' },
    jsPDF: { unit: 'mm', format, orientation },
    pagebreak: { mode: ['css', 'legacy'] },
  }).from(element).outputPdf('blob');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${String(filename || 'export').replace(/[\\/:*?"<>|]+/g, '-')}.pdf`;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function exportJobOrderPdf(order) {
  if (!order?.work_order_id) return false;
  let root = document.getElementById('job-pdf');
  if (!root) {
    root = document.createElement('div');
    root.id = 'job-pdf';
    document.body.appendChild(root);
  }
  root.innerHTML = workOrderForm(orderForPdf(order));
  root.querySelectorAll('.lube-actions, #live-form-error').forEach((node) => node.remove());
  const form = root.querySelector('form');
  form?.classList.add('job-sheet');
  root.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
  root.querySelectorAll('textarea, input').forEach((field) => {
    if (field.type === 'radio' || field.type === 'checkbox' || field.type === 'hidden') return;
    const block = document.createElement('div');
    block.className = field.closest('table') ? 'job-print-cell' : (field.tagName === 'TEXTAREA' ? 'job-print-text' : 'job-print-line');
    const text = field.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(field.value || '') ? fmtDate(field.value) : (field.value || '');
    block.textContent = text;
    field.replaceWith(block);
  });
  let printStyles;
  let exported = false;
  try {
    printStyles = installPdfPrintStyles();
    document.body.classList.add('job-printing');
    await downloadStyledPdf(root, `work-order-${order.work_order_number || order.work_order_id}`, { format: 'a3', orientation: 'portrait', margin: 12 });
    exported = true;
  } catch (error) {
    toast(t(error.message || 'Could not export the work order.'));
  } finally {
    document.body.classList.remove('job-printing');
    root.innerHTML = '';
    printStyles?.remove();
  }
  return exported;
}

function approvalDateField(order) {
  const raw = String(order?.closing_date || '').slice(0, 10);
  const shown = raw ? fmtDate(raw) : '';
  return `<label class="job-result-date"><span>${esc(t('Order approval date'))}</span><input class="job-code" value="${esc(shown)}" readonly placeholder="${esc(t('Set when the order is approved'))}"></label>`;
}

function workOrderForm(order) {
  const today = isoDate(new Date());
  const partRows = order ? jobPartRows(order.parts_used) : Array.from({ length: 5 }, (_, index) => `<tr><td class="lube-no">${index + 1}</td><td><input data-job-part="name"></td><td><input data-job-part="number"></td></tr>`).join('');
  const parts = `<section class="daily-parts"><h3>${esc(t('Parts used'))}</h3><table class="lube-table"><thead><tr><th>${esc(t('No.'))}</th><th>${esc(t('Parts used'))}</th><th>${esc(t('Part No.'))}</th></tr></thead><tbody id="job-parts">${partRows}</tbody></table></section>`;
  const actions = jobActions();
  if (order) {
    const place = jobLocation(order);
    const crew = order.crew_type === 'External' ? t('External maintenance team') : t('Company maintenance team');
    const fields = [
      jobField('Plant', `<input value="${esc(place.plant)}" readonly>`),
      jobField('Line', `<input value="${esc(place.line)}" readonly>`),
      jobField('Section', `<input value="${esc(place.section)}" readonly>`),
      jobField('Maintenance type', `<input value="${esc(jobTypeLabel(order.work_order_type))}" readonly>`),
      jobField('Machine name', `<input class="job-code" value="${esc(equipmentText(order))}" readonly>`, 'job-wide'),
      jobField('Repair order no.', `<input class="job-code" value="${esc(workOrderNumberText(order))}" readonly>`),
      jobField('Date', `<input type="date" value="${esc(String(order.planned_date || '').slice(0, 10))}" readonly>`),
      ...(order.pm_details ? [jobField('PM details', `<input class="job-code" value="${esc(order.pm_details)}" readonly>`, 'job-wide')] : []),
    ].join('');
    return `<form id="live-form" class="lube-paper job-order" data-order-id="${esc(order.work_order_id)}">${jobHead()}<div class="job-fields">${fields}</div><div class="job-crew"><b>${esc(crew)}</b></div><label class="job-block"><span>${esc(t('Fault'))}</span><textarea readonly>${esc(order.problem_description || '')}</textarea></label><label class="job-block"><span>${esc(t('Action taken'))}</span><textarea name="corrective_action">${esc(order.corrective_action || '')}</textarea></label><div class="job-block"><span>${esc(t('Technician signature'))}</span><input value="${esc(acceptedTechnicianNames(order))}" readonly placeholder="${esc(t('Shows the technician who accepted this work order'))}"></div>${parts}<label class="job-block"><span>${esc(t('Result'))}</span><textarea name="verification">${esc(order.verification || '')}</textarea></label>${approvalDateField(order)}${jobActions(order)}</form>`;
  }
  const plants = openPlants().map((plant) => `<option value="${esc(plant.plant_id)}">${esc(plant.name)}</option>`).join('');
  const fields = [
    jobField('Plant', `<select name="plant_id" id="job-plant" required><option value="">${esc(t('Select a plant first'))}</option>${plants}</select>`),
    jobField('Line', `<select name="line_id" id="job-line" required><option value="">${esc(t('Select a plant first'))}</option></select>`),
    jobField('Section', `<select name="section_id" id="job-section"><option value="">${esc(t('Select a line first'))}</option></select>`),
    jobField('Maintenance type', `<select name="work_order_type" required>${jobTypeOptions('Corrective')}</select>`),
    jobField('Machine name', `<input class="job-code" name="machine_name" id="job-equipment" list="job-equipment-list" required autocomplete="off" placeholder="${esc(t('Equipment name or number'))}"><datalist id="job-equipment-list"></datalist>`, 'job-wide'),
    jobField('Repair order no.', `<input id="job-number" class="job-code" value="${esc(t('Number issued after technician acceptance'))}" readonly>`),
    jobField('Date', `<input name="planned_date" type="date" value="${today}" required>`),
  ].join('');
  return `<form id="live-form" class="lube-paper job-order">${jobHead()}<div class="job-fields">${fields}</div><div class="job-crew"><label><input type="radio" name="crew_type" value="Company" checked> ${esc(t('Company maintenance team'))}</label><label><input type="radio" name="crew_type" value="External"> ${esc(t('External maintenance team'))}</label></div><label class="job-block"><span>${esc(t('Fault'))}</span><textarea name="problem_description" required></textarea></label><label class="job-block"><span>${esc(t('Action taken'))}</span><textarea name="corrective_action"></textarea></label><div class="job-block"><span>${esc(t('Technician signature'))}</span>${technicianChecks([])}</div>${parts}<label class="job-block"><span>${esc(t('Result'))}</span><textarea name="verification"></textarea></label>${approvalDateField()}${actions}</form>`;
}

function planForm() {
  return formPanel('New PM Task', [
    field('Equipment', selectField('equipment_id', equipmentOptions())),
    field('Task', '<textarea name="task" rows="3" required></textarea>'),
    field('Frequency', selectField('frequency', ['Daily', 'Weekly', 'Monthly', 'Annual'].map((type) => `<option>${type}</option>`).join(''))),
    field('Next due date', '<input name="next_due_date" type="date">'),
    field('Priority', selectField('priority', ['High', 'Medium', 'Low'].map((type) => `<option${type === 'Medium' ? ' selected' : ''}>${type}</option>`).join(''))),
    field('Estimated hours', '<input name="estimated_time_h" type="number" min="0" step="0.1">'),
  ].join(''));
}

function equipmentChoice(values, selected = '') {
  return values.map((type) => `<option value="${esc(type)}"${type === selected ? ' selected' : ''}>${esc(t(type))}</option>`).join('');
}

function equipmentForm(item) {
  const editing = Boolean(item?.equipment_id);
  const val = (name, fallback = '') => {
    const raw = item?.[name];
    return raw == null || raw === '' ? fallback : String(raw);
  };
  const statuses = ['Running', 'Under Maintenance', 'Out of Service'];
  if (item?.status && !statuses.includes(item.status)) statuses.unshift(item.status);
  const plants = openPlants().map((plant) => `<option value="${esc(plant.plant_id)}"${plant.plant_id === item?.plant_id ? ' selected' : ''}>${esc(plant.name)}</option>`).join('');
  const codeField = editing
    ? `<input name="equipment_id" value="${esc(item.equipment_id)}" readonly>`
    : `<input name="equipment_id" required inputmode="numeric" pattern="[0-9]+" placeholder="${esc(t('Numbers only'))}">`;
  const panel = formPanel(editing ? 'Edit equipment' : 'Add Equipment', [
    field('Equipment code', codeField),
    field('Name', `<input name="name" value="${esc(val('name'))}" required>`),
    field('Category', `<input name="equipment_type" value="${esc(val('equipment_type'))}" required>`),
    field('Plant', selectField('plant_id', plants, true)),
    field('Line number', '<select name="line_id" required><option value=""></option></select>'),
    field('Section', '<select name="section_id"><option value=""></option></select>'),
    field('Criticality', selectField('criticality', equipmentChoice(CRITICALITY_LEVELS, item?.criticality || 'Important'))),
    field('Area', `<input name="area" value="${esc(val('area'))}">`),
    field('Manufacturer', `<input name="manufacturer" value="${esc(val('manufacturer'))}">`),
    field('Model', `<input name="model" value="${esc(val('model'))}">`),
    field('Serial number', `<input name="serial_number" value="${esc(val('serial_number'))}">`),
    field('Status', selectField('status', equipmentChoice(statuses, item?.status || 'Running'))),
    field('Condition', selectField('condition', equipmentChoice(['Good', 'Fair', 'Poor'], item?.condition || ''), false)),
    field('Capacity', `<input name="capacity" type="number" min="0" step="any" value="${esc(val('capacity'))}">`),
    field('Capacity unit', `<input name="capacity_unit" value="${esc(val('capacity_unit'))}">`),
    field('Motor power (kW)', `<input name="motor_power_kw" type="number" min="0" step="any" value="${esc(val('motor_power_kw'))}">`),
    field('Notes', `<textarea name="notes" rows="3">${esc(val('notes'))}</textarea>`),
  ].join(''));
  if (!editing) return panel;
  return panel.replace(
    '</form>',
    `<button type="button" class="detail-button" id="equipment-cancel">${esc(t('Cancel'))}</button></form>`,
  );
}

function bindEquipmentLines(form, selected = null) {
  const plantSelect = form.querySelector('[name="plant_id"]');
  const lineSelect = form.querySelector('[name="line_id"]');
  const sectionSelect = form.querySelector('[name="section_id"]');
  if (!plantSelect || !lineSelect) return;
  const fillSections = (sectionId = '') => {
    if (!sectionSelect) return;
    sectionSelect.innerHTML = sectionOptions(lineSelect.value, sectionId, lineSelect.value ? 'No section' : 'Select a line first');
  };
  const fill = (lineId = '', sectionId = '') => {
    const lines = store.lines.filter((line) => line.plant_id === plantSelect.value).sort((a, b) => String(a.line_number ?? '').localeCompare(String(b.line_number ?? ''), undefined, { numeric: true, sensitivity: 'base' }));
    lineSelect.innerHTML = `<option value="">${esc(t(plantSelect.value ? 'Select line number' : 'Select a plant first'))}</option>${lines.map((line) => {
      const label = lineText(line);
      const extra = line.name && line.name !== label ? ` — ${line.name}` : '';
      return `<option value="${esc(line.line_id)}"${line.line_id === lineId ? ' selected' : ''}>${esc(label + extra)}</option>`;
    }).join('')}`;
    fillSections(sectionId);
  };
  plantSelect.addEventListener('change', () => fill());
  lineSelect.addEventListener('change', () => fillSections());
  if (selected?.plant_id) plantSelect.value = selected.plant_id;
  fill(selected?.line_id || '', selected?.section_id || '');
}

function sopForm() {
  return formPanel('Add SOP', [
    field('Equipment', selectField('equipment_id', equipmentOptions())),
    field('Title', '<input name="title" required>'),
    field('Category', '<input name="sop_type">'),
    field('Revision', '<input name="revision" value="00">'),
    field('Status', selectField('status', ['Draft', 'Under Review', 'Published'].map((type) => `<option>${type}</option>`).join(''))),
  ].join(''));
}

function plantMenuSummaryText() {
  const plants = selectedPlantIds();
  if (!plants.length) return t('All plants');
  if (plants.length === 1) {
    return openPlants().find((plant) => plant.plant_id === plants[0])?.name || plants[0];
  }
  return `${plants.length} ${t('plants selected')}`;
}

function setPlantMenuOpen(open) {
  const toggle = document.getElementById('plant-menu-toggle');
  const panel = document.getElementById('plant-menu-panel');
  if (!toggle || !panel) return;
  ui.plantMenuOpen = Boolean(open);
  panel.hidden = !open;
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggle.classList.toggle('open', Boolean(open));
}

function applyPlantMenuSelection(ids, { redraw = true, keepOpen = false } = {}) {
  syncPlantSelection(ids);
  ui.lineId = '';
  ui.sectionId = '';
  ui.equipmentId = '';
  ui.rowKey = '';
  const summary = document.getElementById('plant-menu-summary');
  if (summary) summary.textContent = plantMenuSummaryText();
  if (!redraw) return;
  ui.plantMenuOpen = keepOpen;
  draw(ui.page);
}

function bindPlantMenu() {
  const toggle = document.getElementById('plant-menu-toggle');
  const panel = document.getElementById('plant-menu-panel');
  if (!toggle || !panel) return;
  if (ui.plantMenuOpen) setPlantMenuOpen(true);
  toggle.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    setPlantMenuOpen(panel.hidden);
  });
  panel.addEventListener('click', (event) => event.stopPropagation());
  panel.querySelectorAll('input[type="checkbox"]').forEach((box) => {
    box.addEventListener('change', () => {
      const ids = [...panel.querySelectorAll('input:checked')].map((item) => item.value);
      applyPlantMenuSelection(ids, { redraw: true, keepOpen: true });
    });
  });
  document.getElementById('plant-menu-clear')?.addEventListener('click', (event) => {
    event.preventDefault();
    applyPlantMenuSelection([], { redraw: true, keepOpen: true });
  });
  if (!ui._plantMenuDocBound) {
    ui._plantMenuDocBound = true;
    document.addEventListener('click', (event) => {
      if (!ui.plantMenuOpen) return;
      if (event.target.closest?.('.plant-menu')) return;
      setPlantMenuOpen(false);
    });
  }
}

function bindFilters() {
  const fields = { plant: 'plantId', line: 'lineId', section: 'sectionId', equipment: 'equipmentId', technician: 'technicianId', from: 'dateFrom', to: 'dateTo' };
  bindPlantMenu();
  document.querySelectorAll('[data-filter]').forEach((select) => {
    if (select.dataset.filter === 'plants') return;
    select.addEventListener('change', () => {
      ui[fields[select.dataset.filter] || 'equipmentId'] = select.value;
      if (select.dataset.filter === 'plant') {
        syncPlantSelection(select.value ? [select.value] : []);
        ui.lineId = '';
        ui.sectionId = '';
        ui.equipmentId = '';
        ui.equipmentQuery = '';
      }
      if (select.dataset.filter === 'line') { ui.sectionId = ''; ui.equipmentId = ''; ui.equipmentQuery = ''; }
      if (select.dataset.filter === 'section') { ui.equipmentId = ''; ui.equipmentQuery = ''; }
      if (select.dataset.filter === 'equipment') ui.equipmentQuery = '';
      ui.rowKey = select.dataset.filter === 'equipment' ? select.value : '';
      draw(ui.page);
    });
  });
  const queryInput = document.getElementById('equipment-query');
  const queryGo = document.getElementById('equipment-query-go');
  queryGo?.addEventListener('click', () => applyEquipmentQuery(queryInput?.value || ''));
  queryInput?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applyEquipmentQuery(queryInput.value || '');
  });
}

function bindDeletes() {
  document.querySelectorAll('[data-delete]').forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!canMaintain()) return;
      const note = button.dataset.deleteNote || 'Delete this record? This cannot be undone.';
      if (!window.confirm(t(note))) return;
      try {
        const suffix = button.dataset.deleteSuffix || '';
        const query = button.dataset.deleteQuery ? `?${button.dataset.deleteQuery}` : '';
        const path = button.dataset.deleteId
          ? `${button.dataset.delete}/${encodeURIComponent(button.dataset.deleteId)}${suffix}${query}`
          : button.dataset.delete;
        await apiRequest(path, { method: 'DELETE' });
        store = null;
        if (!button.dataset.deleteKeep) ui.rowKey = '';
        if (button.dataset.delete === '/lubrication-reports') ui.lubeId = '';
        toast(t('Deleted.'));
        await paint(ui.page);
      } catch (error) {
        toast(error.message);
      }
    });
  });
}

function bindRows() {
  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => {
    ui.tab = button.dataset.tab;
    ui.mode = 'view';
    if (ui.page !== 'machine-records') ui.rowKey = '';
    draw(ui.page);
  }));
  document.querySelectorAll('[data-row]').forEach((row) => row.addEventListener('click', () => {
    ui.rowKey = row.dataset.row;
    ui.mode = ui.page === 'work-orders' && isTechnician() && window.matchMedia('(max-width: 760px)').matches
      ? 'mobile-detail'
      : 'view';
    if (ui.page === 'sop') {
      const sop = (store.sops || []).find((item) => item.category === row.dataset.row || item.sop_id === row.dataset.row);
      if (sop?.category_sop) {
        ui.sopCategory = sop.category;
        ui.equipmentId = '';
      } else if (sop?.equipment_id) ui.equipmentId = sop.equipment_id;
    }
    if (ui.page === 'work-orders' && isTechnician() && window.matchMedia('(max-width: 760px)').matches) {
      draw(ui.page).then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    } else draw(ui.page);
  }));
}

function bindAssets() {
  document.querySelectorAll('[data-asset]').forEach((item) => item.addEventListener('click', () => {
    if (ui.page === 'machine-records') {
      const nextKey = item.dataset.asset;
      const next = parseEquipmentRowKey(nextKey);
      ui.rowKey = ui.rowKey === nextKey ? '' : nextKey;
      ui.equipmentId = ui.rowKey ? next.equipment_id : '';
    } else {
      ui.equipmentId = ui.equipmentId === item.dataset.asset ? '' : item.dataset.asset;
    }
    if (ui.page !== 'machine-records') ui.rowKey = '';
    draw(ui.page);
  }));
  document.getElementById('asset-search')?.addEventListener('input', (event) => {
    const query = event.target.value.toLowerCase();
    document.querySelectorAll('[data-asset]').forEach((item) => { item.hidden = !item.textContent.toLowerCase().includes(query); });
  });
}

function bindForm(selectedEquipment = null) {
  const form = document.getElementById('live-form');
  if (!form) return;
  if (ui.page === 'equipment') bindEquipmentLines(form, ui.mode === 'edit' ? selectedEquipment : null);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = document.getElementById('live-form-error');
    const formData = new FormData(form);
    const data = Object.fromEntries(formData.entries());
    Object.keys(data).forEach((key) => { if (data[key] === '') data[key] = null; });
    try {
      if (ui.page === 'work-orders') {
        const parts = [...document.querySelectorAll('#job-parts tr')].map((row) => ({
          name: row.querySelector('[data-job-part="name"]').value.trim(),
          number: row.querySelector('[data-job-part="number"]').value.trim(),
        })).filter((part) => part.name || part.number);
        const partsUsed = parts.length ? parts.map((part, index) => `${index + 1} | ${part.name || '—'} | No: ${part.number || '—'}`).join('\n') : null;
        if (form.dataset.orderId) {
          const jobPayload = {
            corrective_action: data.corrective_action,
            verification: data.verification,
            parts_used: partsUsed,
          };
          if (isTechnician()) {
            if (!String(data.corrective_action || '').trim()) throw new Error(t('Enter the repair action before submitting the work order'));
            await apiRequest(`/work-orders/${encodeURIComponent(form.dataset.orderId)}/submit`, { method: 'POST', body: JSON.stringify(jobPayload) });
          } else {
            await apiRequest(`/work-orders/${encodeURIComponent(form.dataset.orderId)}`, { method: 'PUT', body: JSON.stringify(jobPayload) });
          }
        } else {
          const technicians = formData.getAll('assigned_technician_ids').filter(Boolean);
          const knownMachine = matchEquipment(data.machine_name);
          if (!data.plant_id || !data.line_id) throw new Error(t('Select a plant and then a line number.'));
          if (knownMachine && data.plant_id !== knownMachine.plant_id) throw new Error(t('The machine does not belong to the selected plant'));
          if (knownMachine && data.line_id && knownMachine.line_id && data.line_id !== knownMachine.line_id) throw new Error(t('The machine does not belong to the selected line'));
          if (knownMachine && data.section_id && knownMachine.section_id && data.section_id !== knownMachine.section_id) throw new Error(t('The machine does not belong to the selected section'));
          await apiRequest('/work-orders', {
            method: 'POST', body: JSON.stringify({
              work_order_type: data.work_order_type,
              equipment_id: knownMachine ? knownMachine.equipment_id : null,
              manual_equipment_code: knownMachine ? null : String(data.machine_name || '').trim(),
              manual_equipment_name: knownMachine ? null : data.machine_name,
              manual_plant_id: knownMachine ? null : data.plant_id,
              manual_line_id: knownMachine ? null : data.line_id,
              priority: 'Medium',
              status: 'Open',
              problem_description: data.problem_description,
              corrective_action: data.corrective_action,
              verification: data.verification,
              parts_used: partsUsed,
              crew_type: data.crew_type,
              planned_date: data.planned_date,
              assigned_technician_ids: technicians,
            })
          });
        }
      } else if (ui.page === 'pm-schedule') {
        data.frequency_value = 1;
        data.pm_type = 'Preventive';
        data.active = true;
        if (data.estimated_time_h) data.estimated_time_h = Number(data.estimated_time_h);
        await apiRequest('/pm', { method: 'POST', body: JSON.stringify(data) });
      } else if (ui.page === 'equipment') {
        if (!data.plant_id || !data.line_id) throw new Error('Select a plant and then a line number.');
        ['capacity', 'motor_power_kw'].forEach((key) => {
          if (data[key] != null) data[key] = Number(data[key]);
        });
        if (ui.mode === 'edit' && ui.rowKey) {
          const scoped = parseEquipmentRowKey(ui.rowKey);
          data.equipment_id = scoped.equipment_id;
          const query = equipmentScopeQuery({
            plant_id: scoped.plant_id || data.plant_id,
            line_id: scoped.line_id || data.line_id,
          });
          await apiRequest(`/equipment/${encodeURIComponent(scoped.equipment_id)}${query}`, { method: 'PUT', body: JSON.stringify(data) });
          ui.rowKey = equipmentRowKey({ plant_id: data.plant_id, line_id: data.line_id, equipment_id: scoped.equipment_id });
        } else {
          data.equipment_id = String(data.equipment_id || '').trim().replace(/^[A-Za-z]+-?/, '');
          if (!data.equipment_id || !/^\d+(-\d+)*$/.test(data.equipment_id)) {
            throw new Error(t('Equipment code must be numbers only'));
          }
          await apiRequest('/equipment', { method: 'POST', body: JSON.stringify(data) });
        }
      } else if (ui.page === 'plants') {
        data.active = data.active !== 'false';
        await apiRequest('/plants', { method: 'POST', body: JSON.stringify(data) });
      } else if (ui.page === 'sop') {
        throw new Error('Publish one SOP per equipment by importing an Excel file.');
      }
      store = null;
      ui.mode = 'view';
      toast(form.dataset.orderId ? t('Work order submitted and added to your daily report.') : 'Saved.');
      await paint(ui.page);
    } catch (exception) {
      error.textContent = exception.message;
    }
  });
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(entries) {
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const bytesOf = (values) => new Uint8Array(values);
  const u16 = (value) => [value & 255, (value >> 8) & 255];
  const u32 = (value) => [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >> 24) & 255];
  entries.forEach((entry) => {
    const name = encoder.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);
    const local = bytesOf([
      0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), 0, 0,
    ]);
    parts.push(local, name, data);
    // Central directory: extra(2)+comment(2)+disk(2)+internal(2)+external(4)+offset(4) = 16 bytes after name length.
    central.push(bytesOf([
      0x50, 0x4b, 0x01, 0x02, 20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length),
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u32(offset),
    ]), name);
    offset += local.length + name.length + data.length;
  });
  const centralStart = offset;
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = bytesOf([
    0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0,
    ...u16(entries.length), ...u16(entries.length), ...u32(centralSize), ...u32(centralStart), 0, 0,
  ]);
  return new Blob([...parts, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function xmlText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function excelSheetName(value) {
  const clean = String(value ?? 'Sheet1').replace(/[\\/?*[\]:]/g, ' ').replace(/\s+/g, ' ').trim();
  return (clean || 'Sheet1').slice(0, 31);
}

function downloadBlob(blob, filename) {
  const link = document.createElement('a');
  const href = URL.createObjectURL(blob);
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoking immediately can truncate the download and produce a corrupt .xlsx in Excel.
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

function columnLetters(index) {
  let number = index;
  let letters = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    number = Math.floor((number - 1) / 26);
  }
  return letters;
}

function workbookStyles() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="0.##"/></numFmts>
<fonts count="7">
<font><sz val="11"/><color rgb="FF102D60"/><name val="Calibri"/></font>
<font><b/><sz val="18"/><color rgb="FF102D60"/><name val="Calibri"/></font>
<font><b/><sz val="12"/><color rgb="FF102D60"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FF102D60"/><name val="Calibri"/></font>
<font><b/><sz val="10"/><color rgb="FF102D60"/><name val="Calibri"/></font>
<font><sz val="10"/><color rgb="FF102D60"/><name val="Calibri"/></font>
<font><b/><sz val="12"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
</fonts>
<fills count="4">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE7F0FF"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF102D60"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="3">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FF2A5287"/></left><right style="thin"><color rgb="FF2A5287"/></right><top style="thin"><color rgb="FF2A5287"/></top><bottom style="thin"><color rgb="FF2A5287"/></bottom><diagonal/></border>
<border><left/><right/><top/><bottom style="thin"><color rgb="FF8EABDA"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="22">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="6" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="4" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="164" fontId="4" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="164" fontId="3" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="4" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
</cellXfs>
</styleSheet>`;
}

function excelNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value ?? '').trim();
  if (!text || text === '—' || !/^-?\d+(\.\d+)?$/.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function worksheetRows(cells, heights) {
  const byRow = new Map();
  cells.forEach((cell) => {
    if (!byRow.has(cell.r)) byRow.set(cell.r, []);
    byRow.get(cell.r).push(cell);
  });
  return [...byRow.keys()].sort((a, b) => a - b).map((row) => {
    const body = byRow.get(row).sort((a, b) => a.c - b.c).map((cell) => {
      const ref = `${columnLetters(cell.c)}${row}`;
      if (typeof cell.v === 'number' && Number.isFinite(cell.v)) return `<c r="${ref}" s="${cell.s}"><v>${cell.v}</v></c>`;
      if (cell.v === '' || cell.v == null) return `<c r="${ref}" s="${cell.s}"/>`;
      return `<c r="${ref}" s="${cell.s}" t="inlineStr"><is><t xml:space="preserve">${xmlText(cell.v)}</t></is></c>`;
    }).join('');
    return `<row r="${row}" ht="${heights[row] || 20}" customHeight="1">${body}</row>`;
  }).join('');
}

function packWorkbook(sheet, sheetName, logo, logoRows = 4) {
  const encoder = new TextEncoder();
  const safeName = excelSheetName(sheetName);
  const pngLogo = logo && logo.length > 8 && logo[0] === 0x89 && logo[1] === 0x50 && logo[2] === 0x4e && logo[3] === 0x47
    ? logo
    : null;
  const files = [
    {
      name: '[Content_Types].xml', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${pngLogo ? '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : ''}
</Types>`)
    },
    {
      name: '_rels/.rels', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`)
    },
    {
      name: 'xl/workbook.xml', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="${xmlText(safeName)}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`)
    },
    {
      name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`)
    },
    { name: 'xl/styles.xml', data: encoder.encode(workbookStyles()) },
    { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(pngLogo ? sheet : String(sheet).replace(/<drawing\b[^>]*\/>/g, '')) },
  ];
  if (pngLogo) {
    files.push(
      {
        name: 'xl/worksheets/_rels/sheet1.xml.rels', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
</Relationships>`)
      },
      {
        name: 'xl/drawings/drawing1.xml', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<xdr:twoCellAnchor editAs="oneCell">
<xdr:from><xdr:col>0</xdr:col><xdr:colOff>80000</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>40000</xdr:rowOff></xdr:from>
<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${Math.max(1, Number(logoRows) || 2)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
<xdr:pic>
<xdr:nvPicPr><xdr:cNvPr id="1" name="Logo"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>
<xdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>
<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1200000" cy="600000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>
</xdr:pic>
<xdr:clientData/>
</xdr:twoCellAnchor>
</xdr:wsDr>`)
      },
      {
        name: 'xl/drawings/_rels/drawing1.xml.rels', data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
</Relationships>`)
      },
      { name: 'xl/media/logo.png', data: pngLogo },
    );
  }
  return zipStore(files);
}

function buildMaintenanceLogWorkbook(model) {
  const rtl = model.rtl;
  const labelStyle = rtl ? 12 : 5;
  const valueStyle = rtl ? 13 : 6;
  const textStyle = rtl ? 14 : 11;
  const cells = [];
  const merges = [];
  const place = (row, column, value, style) => cells.push({ r: row, c: column, v: value, s: style });
  const merge = (row, column, rowTo, columnTo, value, style) => {
    place(row, column, value, style);
    if (row !== rowTo || column !== columnTo) merges.push(`${columnLetters(column)}${row}:${columnLetters(columnTo)}${rowTo}`);
  };
  const lastCol = 11;
  // Use the available worksheet width so the maintenance table does not sit
  // in a narrow block with a large unused area to its right.
  const columnWidths = [7, 15, 14, 25, 28, 19, 23, 17, 12, 14, 20];
  let row = 1;
  const heights = {};

  // Mirror the page layout: logo/title/form details across the top.
  const meta = model.meta || [];
  merge(1, 1, 4, 3, '', 21);
  merge(1, 4, 1, 7, model.title, 17);
  merge(2, 4, 2, 7, model.department, 18);
  meta.slice(0, 4).forEach((item, index) => {
    const metaRow = index + 1;
    merge(metaRow, 8, metaRow, 9, item.label, 19);
    merge(metaRow, 10, metaRow, lastCol, item.value == null || item.value === '' ? '—' : item.value, 20);
    heights[metaRow] = Math.max(heights[metaRow] || 0, 22);
  });
  heights[1] = Math.max(heights[1] || 0, 30);
  heights[2] = Math.max(heights[2] || 0, 24);
  heights[3] = Math.max(heights[3] || 0, 22);
  heights[4] = Math.max(heights[4] || 0, 22);

  row = 5;
  merge(row, 1, row, lastCol, model.approved, 21);
  heights[row] = 22;
  row += 1;

  merge(row, 1, row, 5, model.equipmentTitle, 21);
  merge(row, 6, row, lastCol, model.keyTitle, 21);
  heights[row] = 24;
  const factStart = row + 1;
  (model.facts || []).forEach((item, index) => {
    const factRow = factStart + index;
    merge(factRow, 1, factRow, 3, item.label, labelStyle);
    merge(factRow, 4, factRow, 5, item.value == null || item.value === '' ? '—' : item.value, valueStyle);
    heights[factRow] = Math.max(heights[factRow] || 0, 22);
  });

  const keyHeaderRow = factStart;
  merge(keyHeaderRow, 6, keyHeaderRow, 10, model.typeHeading, 9);
  place(keyHeaderRow, 11, model.symbolHeading, 9);
  heights[keyHeaderRow] = Math.max(heights[keyHeaderRow] || 0, 24);
  (model.key || []).forEach((item, index) => {
    const keyRow = keyHeaderRow + 1 + index;
    merge(keyRow, 6, keyRow, 10, item.label, 8);
    place(keyRow, 11, item.value, 10);
    heights[keyRow] = Math.max(heights[keyRow] || 0, 22);
  });

  row = Math.max(factStart + (model.facts || []).length - 1, keyHeaderRow + (model.key || []).length) + 1;
  merge(row, 1, row, lastCol, model.tableTitle, 3);
  heights[row] = 24;
  row += 1;

  const headerRow = row;
  (model.headings || []).forEach((heading, index) => place(headerRow, index + 1, heading, 9));
  heights[headerRow] = 32;
  row += 1;

  const dataStart = row;
  (model.lines || []).forEach((line, index) => {
    const current = dataStart + index;
    // Give wrapped text enough room so long reasons, repair actions, parts,
    // and technician teams remain readable instead of being clipped.
    let visualLines = 1;
    line.forEach((value, column) => {
      const numeric = column === 0 || column === 8 || column === 9;
      const number = numeric ? excelNumber(value) : null;
      const textColumn = column === 3 || column === 4 || column === 6 || column === 10;
      if (textColumn) {
        const capacity = Math.max(8, Math.floor(columnWidths[column] * 1.08));
        const wrappedLines = String(value ?? '—').split(/\r?\n/).reduce((total, part) => {
          const length = [...part].length;
          return total + Math.max(1, Math.ceil(length / capacity));
        }, 0);
        visualLines = Math.max(visualLines, wrappedLines);
      }
      place(current, column + 1, number == null ? value : number, number == null ? (textColumn ? textStyle : 10) : 16);
    });
    heights[current] = Math.min(120, Math.max(30, visualLines * 15 + 10));
  });
  if (!(model.lines || []).length) {
    heights[dataStart] = 24;
    merge(dataStart, 1, dataStart, lastCol, model.empty, textStyle);
  }

  const lastRow = Math.max(dataStart, dataStart + Math.max(0, (model.lines || []).length) - 1);
  const sheetRows = worksheetRows(cells, heights);
  const drawing = model.logo ? '<drawing r:id="rId1"/>' : '';
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
    : '';
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<dimension ref="A1:K${lastRow}"/>
<sheetViews><sheetView showGridLines="0" rightToLeft="${rtl ? 1 : 0}" workbookViewId="0" zoomScale="85"/></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>
${columnWidths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}
</cols>
<sheetData>${sheetRows}</sheetData>
${mergeXml}
<pageMargins left="0.4" right="0.4" top="0.4" bottom="0.4" header="0.2" footer="0.2"/>
<pageSetup orientation="landscape" paperSize="9" fitToWidth="1" fitToHeight="0"/>
${drawing}
</worksheet>`;
  return packWorkbook(sheet, model.sheetName, model.logo, 2);
}

async function loadMaintenanceLogLogo() {
  try {
    const response = await fetch('logo-rayan.png?v=3');
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  } catch (_) {
    return null;
  }
}

function maintenanceLogWorkbook(equipment, rows, logo) {
  const form = ui.equipmentId === equipment.equipment_id ? document.getElementById('machine-log') : null;
  const commissioningDate = form?.querySelector('[name="commissioning_date"]')?.value || equipment.commissioning_date || '';
  const manufacturer = form?.querySelector('[name="manufacturer"]')?.value || equipment.manufacturer || '';
  const lines = rows.map((record, index) => {
    const kind = maintenanceKind(record);
    const parts = kind === 'Oil change' ? oilChangeParts(record) : { ...logParts(record.spare_parts), work: record.action || record.description || '—' };
    const reason = kind === 'Oil change' ? t('Oil change') : (record.cause || '—');
    const team = [technicianName(record.technician_id), record.team_technicians].filter(Boolean).join(', ') || '—';
    return [
      index + 1,
      fmtDate(record.record_date) || '—',
      logCode(kind),
      reason,
      parts.work,
      workOrderNumber(record) || '—',
      parts.names,
      parts.numbers,
      parts.quantity,
      record.downtime_h == null || record.downtime_h === '' ? '—' : Number(record.downtime_h),
      team,
    ];
  });
  return buildMaintenanceLogWorkbook({
    rtl: document.documentElement.dir === 'rtl',
    sheetName: excelSheetName(`${equipment.equipment_id} Maintenance`),
    title: t('Equipment maintenance log'),
    department: t('Mechanical Maintenance Department'),
    meta: [
      { label: t('Form No.:'), value: formNo('equipment_log') || '—' },
      { label: t('Document no.'), value: equipment.equipment_id },
      { label: t('Revision no.'), value: '00' },
      { label: t('Issue date'), value: fmtDate(rows[0]?.record_date) || '—' },
    ],
    approved: `${t('Approved according to')}: ${t('Mechanical Maintenance Department')}`,
    equipmentTitle: t('Equipment data'),
    facts: [
      { label: t('Log machine name'), value: equipment.name || '—' },
      { label: t('Machine number'), value: equipment.equipment_id || '—' },
      { label: t('Location / section'), value: machinePlace(equipment) },
      { label: t('Commissioning date'), value: fmtDate(commissioningDate) || '—' },
      { label: t('Manufacturer'), value: manufacturer || '—' },
    ],
    keyTitle: t('Maintenance type key'),
    typeHeading: t('Maintenance type'),
    symbolHeading: t('Symbol'),
    key: [
      { label: t('Preventive'), value: 'PM' }, { label: t('Corrective'), value: 'CM' },
      { label: t('Emergency'), value: 'EM' }, { label: t('Routine'), value: 'RT' },
      { label: t('Inspection'), value: 'IN' }, { label: t('Oil change'), value: 'OC' },
      { label: t('Lubrication'), value: 'LU' },
    ],
    tableTitle: t('Maintenance work and details'),
    headings: [t('No.'), t('Maintenance date'), t('Maintenance type'), t('Reason for maintenance'), t('Work performed'), t('Work order no.'), t('Parts used'), t('Part No.'), t('Quantity'), t('Downtime time'), t('Technician name')],
    lines,
    empty: t('No log lines for this machine yet.'),
    logo,
  });
}

async function exportRecords() {
  const selected = parseEquipmentRowKey(ui.rowKey);
  const chosen = selected.equipment_id || ui.equipmentId;
  const equipment = (store.equipment || []).find((item) => item.equipment_id === chosen
    && (!selected.plant_id || item.plant_id === selected.plant_id)
    && (!selected.line_id || item.line_id === selected.line_id)) || null;
  if (!equipment) {
    toast(t('Select a machine to open its maintenance log.'));
    return;
  }
  const rows = dedupeLogRows(scoped(store.records || []).filter((row) => machineRecordMatchesEquipment(row, equipment) && isLogEntry(row)))
    .filter((row) => ui.tab === 'All' || maintenanceKind(row) === ui.tab)
    .sort((a, b) => String(a.record_date || '').localeCompare(String(b.record_date || '')) || Number(a.id) - Number(b.id));
  const blob = maintenanceLogWorkbook(equipment, rows, await loadMaintenanceLogLogo());
  downloadBlob(blob, `maintenance-log-${String(equipment.equipment_id).replace(/[^A-Za-z0-9_-]/g, '-')}.xlsx`);
}

async function downloadAllMachineLogs() {
  const button = document.getElementById('download-all-machine-logs');
  const groups = new Map();
  for (const row of store.records || []) {
    if (!row.equipment_id || !isLogEntry(row)) continue;
    if (!groups.has(row.equipment_id)) groups.set(row.equipment_id, []);
    groups.get(row.equipment_id).push(row);
  }
  const equipmentItems = (store.equipment || []).filter((item) => groups.has(item.equipment_id));
  if (!equipmentItems.length) {
    toast(t('No maintenance records are available to download.'));
    return;
  }

  const previousLabel = button?.textContent || t('Download all files');
  let logo;
  let progressPanel;
  let progressTitle;
  let progressCounts;
  let progressFill;
  let progressCurrent;
  const updateProgress = (downloaded, current = '') => {
    if (!progressPanel) return;
    const remaining = Math.max(0, equipmentItems.length - downloaded);
    progressCounts.textContent = `${downloaded} downloaded · ${remaining} remaining`;
    progressFill.style.width = `${Math.round((downloaded / equipmentItems.length) * 100)}%`;
    progressPanel.setAttribute('aria-valuenow', String(downloaded));
    progressCurrent.textContent = current || (remaining ? 'Preparing the next equipment log…' : 'All maintenance logs are ready.');
  };
  button && (button.disabled = true);
  try {
    progressPanel = document.createElement('section');
    progressPanel.className = 'machine-log-download-progress';
    progressPanel.setAttribute('role', 'status');
    progressPanel.setAttribute('aria-live', 'polite');
    progressPanel.setAttribute('aria-valuemin', '0');
    progressPanel.setAttribute('aria-valuemax', String(equipmentItems.length));
    progressPanel.innerHTML = '<div class="machine-log-progress-heading"><span class="machine-log-progress-spinner" aria-hidden="true"></span><strong>Downloading maintenance logs</strong></div><div class="machine-log-progress-counts"></div><div class="machine-log-progress-track"><span></span></div><small class="machine-log-progress-current"></small>';
    [progressCounts, progressFill, progressCurrent] = [
      progressPanel.querySelector('.machine-log-progress-counts'),
      progressPanel.querySelector('.machine-log-progress-track span'),
      progressPanel.querySelector('.machine-log-progress-current'),
    ];
    progressTitle = progressPanel.querySelector('.machine-log-progress-heading strong');
    document.body.append(progressPanel);
    updateProgress(0);
    logo = await loadMaintenanceLogLogo();
    for (let index = 0; index < equipmentItems.length; index += 1) {
      const equipment = equipmentItems[index];
      const rows = dedupeLogRows(groups.get(equipment.equipment_id))
        .sort((a, b) => String(a.record_date || '').localeCompare(String(b.record_date || '')) || Number(a.id) - Number(b.id));
      if (button) button.textContent = `${t('Download all files')} (${index + 1}/${equipmentItems.length})`;
      updateProgress(index, `Downloading ${equipment.equipment_id} — ${equipment.name || 'Equipment'}…`);
      const blob = maintenanceLogWorkbook(equipment, rows, logo);
      downloadBlob(blob, `maintenance-log-${String(equipment.equipment_id).replace(/[^A-Za-z0-9_-]/g, '-')}.xlsx`);
      updateProgress(index + 1, index + 1 === equipmentItems.length ? '' : `Downloaded ${equipment.equipment_id}.`);
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
    progressPanel.classList.add('is-complete');
    progressTitle.textContent = 'Download complete';
    toast(`${equipmentItems.length} ${t('maintenance logs downloaded')}`);
    setTimeout(() => progressPanel?.remove(), 5000);
  } catch (error) {
    if (progressPanel) {
      progressPanel.classList.add('is-error');
      progressTitle.textContent = 'Download stopped';
      progressCurrent.textContent = error.message || 'Could not download all maintenance logs.';
      setTimeout(() => progressPanel?.remove(), 8000);
    }
    toast(t(error.message || 'Could not download all maintenance logs.'));
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = previousLabel;
    }
  }
}

async function downloadAllWorkOrders() {
  const button = document.getElementById('download-all-work-orders');
  const technicianId = getSavedUser()?.technician_id;
  const orders = scopedWorkOrders(store?.orders || []).filter((order) =>
    order.work_order_id && (!isTechnician() || (technicianId && assigneeIds(order).includes(technicianId)))
  );
  if (!orders.length) {
    toast(t('No work orders are available to download.'));
    return;
  }

  const previousLabel = button?.textContent || t('Download all files');
  let progressPanel;
  let progressTitle;
  let progressCounts;
  let progressFill;
  let progressCurrent;
  const updateProgress = (downloaded, current = '') => {
    if (!progressPanel) return;
    const remaining = Math.max(0, orders.length - downloaded);
    progressCounts.textContent = `${downloaded} ${t('downloaded')} · ${remaining} ${t('remaining')}`;
    progressFill.style.width = `${Math.round((downloaded / orders.length) * 100)}%`;
    progressPanel.setAttribute('aria-valuenow', String(downloaded));
    progressCurrent.textContent = current || (remaining ? t('Preparing the next work order…') : t('All work orders are ready.'));
  };

  if (button) button.disabled = true;
  try {
    progressPanel = document.createElement('section');
    progressPanel.className = 'machine-log-download-progress';
    progressPanel.setAttribute('role', 'status');
    progressPanel.setAttribute('aria-live', 'polite');
    progressPanel.setAttribute('aria-valuemin', '0');
    progressPanel.setAttribute('aria-valuemax', String(orders.length));
    progressPanel.innerHTML = `<div class="machine-log-progress-heading"><span class="machine-log-progress-spinner" aria-hidden="true"></span><strong>${esc(t('Downloading work orders'))}</strong></div><div class="machine-log-progress-counts"></div><div class="machine-log-progress-track"><span></span></div><small class="machine-log-progress-current"></small>`;
    progressCounts = progressPanel.querySelector('.machine-log-progress-counts');
    progressFill = progressPanel.querySelector('.machine-log-progress-track span');
    progressCurrent = progressPanel.querySelector('.machine-log-progress-current');
    progressTitle = progressPanel.querySelector('.machine-log-progress-heading strong');
    document.body.append(progressPanel);
    updateProgress(0);

    for (let index = 0; index < orders.length; index += 1) {
      const order = orders[index];
      const number = workOrderNumberText(order) || order.work_order_id;
      if (button) button.textContent = `${t('Download all files')} (${index + 1}/${orders.length})`;
      updateProgress(index, `${t('Downloading work order')} ${number}…`);
      const exported = await exportJobOrderPdf(order);
      if (!exported) throw new Error(`${t('Could not export work order')} ${number}.`);
      updateProgress(index + 1, index + 1 === orders.length ? '' : `${t('Downloaded work order')} ${number}.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    progressPanel.classList.add('is-complete');
    progressTitle.textContent = t('Download complete');
    toast(`${orders.length} ${t('work orders downloaded')}`);
    setTimeout(() => progressPanel?.remove(), 5000);
  } catch (error) {
    if (progressPanel) {
      progressPanel.classList.add('is-error');
      progressTitle.textContent = t('Download stopped');
      progressCurrent.textContent = error.message || t('Could not download all work orders.');
      setTimeout(() => progressPanel?.remove(), 8000);
    }
    toast(t(error.message || 'Could not download all work orders.'));
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = previousLabel;
    }
  }
}

function buildAnnualPlanWorkbook(model) {
  const rtl = model.rtl;
  const textStyle = rtl ? 14 : 11;
  const cells = [];
  const merges = [];
  const place = (row, column, value, style) => cells.push({ r: row, c: column, v: value, s: style });
  const merge = (row, column, rowTo, columnTo, value, style) => {
    place(row, column, value, style);
    if (row !== rowTo || column !== columnTo) merges.push(`${columnLetters(column)}${row}:${columnLetters(columnTo)}${rowTo}`);
  };
  const lastColumn = 57;
  merge(1, 3, 1, 9, model.title, 1);
  merge(2, 3, 2, 9, model.subtitle, 2);
  model.headings.forEach((heading, index) => merge(4, index + 1, 5, index + 1, heading, 9));
  model.months.forEach((month, index) => {
    const start = 10 + index * 4;
    merge(4, start, 4, start + 3, month, index % 2 ? 9 : 4);
    for (let week = 1; week <= 4; week += 1) place(5, start + week - 1, week, 16);
  });
  const heights = { 1: 26, 2: 22, 4: 24, 5: 20 };
  model.lines.forEach((line, index) => {
    const row = 6 + index;
    heights[row] = 22;
    line.values.forEach((value, column) => {
      const number = excelNumber(value);
      const numericColumn = column === 0 || column === 3 || column === 7 || column === 8;
      const useNumber = numericColumn && number != null;
      const textColumn = column === 2 || column === 4 || column === 5;
      place(row, column + 1, useNumber ? number : (value || ''), useNumber ? 16 : (textColumn ? textStyle : 10));
    });
    const marks = new Set(line.marks || []);
    for (let month = 1; month <= 12; month += 1) {
      for (let week = 1; week <= 4; week += 1) {
        const on = marks.has(`${month}-${week}`);
        place(row, 9 + (month - 1) * 4 + week, on ? week : '', on ? 15 : 10);
      }
    }
  });
  const lastData = model.lines.length ? 5 + model.lines.length : 6;
  if (!model.lines.length) {
    heights[6] = 24;
    merge(6, 1, 6, lastColumn, model.empty, textStyle);
  }
  const end = columnLetters(lastColumn);
  const drawing = model.logo ? '<drawing r:id="rId1"/>' : '';
  const cols = [6, 16, 22, 10, 18, 32, 16, 12, 14].map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')
    + `<col min="10" max="${lastColumn}" width="4.5" customWidth="1"/>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<dimension ref="A1:${end}${lastData}"/>
<sheetViews><sheetView showGridLines="0" rightToLeft="${rtl ? 1 : 0}" workbookViewId="0"><pane xSplit="9" ySplit="5" topLeftCell="J6" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${cols}</cols>
<sheetData>${worksheetRows(cells, heights)}</sheetData>
<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>
<pageMargins left="0.35" right="0.35" top="0.4" bottom="0.4" header="0.2" footer="0.2"/>
<pageSetup orientation="landscape" paperSize="8" fitToWidth="1" fitToHeight="0"/>
${drawing}
</worksheet>`;
  return packWorkbook(sheet, model.sheetName, model.logo, 2);
}

async function exportAnnualPlan() {
  if (!ui.annualPlant) {
    toast(t('Choose a plant, then set the plan.'));
    return;
  }
  const source = document.getElementById('annual-rows') ? readAnnualRows() : (ui.annualItems || []);
  const items = filledAnnualRows(source);
  const plant = (store.plants || []).find((item) => item.plant_id === ui.annualPlant);
  const formNumber = formNo('annual_plan');
  const subtitle = [
    `${t('Plant')}: ${plant?.name || ui.annualPlant}`,
    `${t('Year')}: ${ui.annualYear}`,
    formNumber ? `${t('Form No.:')} ${formNumber}` : '',
  ].filter(Boolean).join('    ');
  const lines = items.map((item, index) => {
    const line = (store.lines || []).find((row) => row.line_id === item.line_id);
    return {
      values: [
        index + 1,
        item.machine_code || '',
        item.machine_name || '',
        line ? (line.line_number ?? '') : '',
        line?.name || '',
        item.task || '',
        t(item.maintenance_type || 'Preventive'),
        item.frequency_time || '',
        item.frequency_hours || '',
      ],
      marks: String(item.weeks || '').split(',').map((part) => part.trim()).filter(Boolean),
    };
  });
  let logo = null;
  try {
    const response = await fetch('logo-rayan.png?v=3');
    if (response.ok) logo = new Uint8Array(await response.arrayBuffer());
  } catch (_) {
    logo = null;
  }
  const blob = buildAnnualPlanWorkbook({
    rtl: document.documentElement.dir === 'rtl',
    sheetName: excelSheetName(t('Annual preventive maintenance plan')),
    title: t('Annual preventive maintenance plan'),
    subtitle,
    headings: [t('No.'), t('Machine number'), t('Machine name'), t('Line number'), t('Line name'), t('Task description'), t('Maintenance type'), t('Every (days)'), t('By running hours')],
    months: ANNUAL_MONTHS.map((month) => t(month)),
    lines,
    empty: t('No records yet'),
    logo,
  });
  const safe = String(plant?.name || ui.annualPlant).replace(/[\\/:*?"<>|]/g, '-').slice(0, 40);
  downloadBlob(blob, `annual-plan-${ui.annualYear}-${safe}.xlsx`);
}

function pendingSource(row) {
  const reportId = String(row?.report_id || '');
  if (reportId.startsWith('LR-')) return t('Oil and grease report');
  if (reportId.startsWith('DR-')) return t('Daily maintenance report');
  return t('Report');
}

function drawEquipmentFromReports() {
  const rows = store.pending || [];
  const selected = rows.find((row) => String(row.id) === String(ui.rowKey)) || rows[0];
  const all = visibleEquipment();
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Total Equipment', String(all.length), '▣', 'blue', ''],
    ['From reports', String(rows.length), '＋', 'orange', ''],
    ['Pending Approval', String(rows.length), '⌛', 'purple', ''],
  ]);
  const body = rows.map((row) => {
    const plant = store.plants.find((item) => item.plant_id === row.plant_id)?.name || row.plant_id || '—';
    return `<tr data-row="${esc(row.id)}" class="${selected && selected.id === row.id ? 'selected' : ''}">${cell(esc(row.equipment_code), true)}${cell(esc(row.equipment_name))}${cell(esc(plant))}${cell(esc(row.line_number || '—'))}${cell(esc(technicianName(row.technician_id)))}</tr>`;
  });
  const reviewForm = `<form class="live-form" id="pending-review"><label>${esc(t('Equipment name'))}<input id="pending-name" value="${esc(selected?.equipment_name || '')}" required></label><label>${esc(t('Plant'))}<select id="pending-plant"><option value="">${esc(t('Select'))}</option>${openPlants().map((plant) => `<option value="${esc(plant.plant_id)}"${plant.plant_id === selected?.plant_id ? ' selected' : ''}>${esc(plant.name)}</option>`).join('')}</select></label><label>${esc(t('Line number'))}<select id="pending-line"><option value="">${esc(t('Select'))}</option></select></label><label>${esc(t('Section'))}<select id="pending-section"><option value="">${esc(t('No section'))}</option></select></label><label>${esc(t('Criticality'))}<select id="pending-criticality" required><option value="">${esc(t('Select'))}</option>${equipmentChoice(CRITICALITY_LEVELS)}</select></label><div class="summary-row"><span>${esc(t('Technician'))}</span><b>${esc(technicianName(selected?.technician_id))}</b></div><div class="summary-row"><span>${esc(t('Report'))}</span><b>${esc(pendingSource(selected))} ${esc(selected?.report_id || '')}</b></div></form><div class="assign-block"><button class="detail-button primary" type="button" id="approve-equipment">${esc(t('Approve'))}</button><button class="detail-button" type="button" id="reject-equipment">${esc(t('Reject'))}</button><p id="pending-error" class="form-error"></p></div>`;
  const review = selected ? reviewForm : `<p class="live-note">${esc(t('No new equipment'))}</p>`;
  const detail = ui.mode === 'create' ? equipmentForm() : `<aside class="panel detail pending-review"><h2>${esc(t('From reports'))}</h2><div class="detail-top"><div class="machine">⚙</div>${selected ? liveBadge('Pending') : ''}<h3>${esc(selected?.equipment_code || '—')}</h3></div>${review}</aside>`;
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<section class="panel">${equipmentTabs()}${tableShell(['Code', 'Name', 'Plant', 'Line No.', 'Technician'], body, shown(rows.length, rows.length, 'new equipment'))}</section>${detail}`;
  bindRows();
  bindForm();
  const pendingPlant = document.getElementById('pending-plant');
  const pendingLine = document.getElementById('pending-line');
  const pendingSection = document.getElementById('pending-section');
  const fillPendingSections = () => {
    if (!pendingSection) return;
    pendingSection.innerHTML = sectionOptions(pendingLine?.value || '', selected?.section_id || '');
  };
  const fillPendingLines = () => {
    if (!pendingLine) return;
    const lines = store.lines.filter((line) => line.plant_id === pendingPlant.value);
    pendingLine.innerHTML = `<option value="">${esc(t('Select'))}</option>${lines.map((line) => `<option value="${esc(line.line_id)}"${line.line_id === selected?.line_id ? ' selected' : ''}>${esc(line.line_number ?? '')} — ${esc(line.name || '')}</option>`).join('')}`;
    fillPendingSections();
  };
  pendingPlant?.addEventListener('change', fillPendingLines);
  pendingLine?.addEventListener('change', fillPendingSections);
  fillPendingLines();
  document.getElementById('pending-review')?.addEventListener('submit', (event) => {
    event.preventDefault();
    decidePending(selected, 'approve');
  });
  document.getElementById('approve-equipment')?.addEventListener('click', () => decidePending(selected, 'approve'));
  document.getElementById('reject-equipment')?.addEventListener('click', () => decidePending(selected, 'reject'));
}

async function decidePending(row, decision) {
  const error = document.getElementById('pending-error');
  try {
    let path = `/pending-equipment/${row.id}/${decision}`;
    if (decision === 'approve') {
      const plant = document.getElementById('pending-plant')?.value || '';
      const line = document.getElementById('pending-line')?.value || '';
      const section = document.getElementById('pending-section')?.value || '';
      const criticality = document.getElementById('pending-criticality')?.value || '';
      const name = document.getElementById('pending-name')?.value.trim() || '';
      if (!name || !plant || !line || !criticality) {
        if (error) error.textContent = t(!criticality ? 'Choose the equipment importance' : 'Enter the name, plant, and line before approving this equipment.');
        return;
      }
      const params = new URLSearchParams({ plant_id: plant, line_id: line, name, criticality });
      if (section) params.set('section_id', section);
      path += `?${params}`;
    }
    await apiRequest(path, { method: 'POST' });
    store = null;
    ui.rowKey = '';
    toast(decision === 'approve' ? 'Equipment added to the plant register.' : 'Equipment was rejected.');
    ui.tab = 'From reports';
    await paint('equipment');
  } catch (err) {
    if (error) error.textContent = err.message || 'Could not update this equipment.';
  }
}

const LUBE_SHIFTS = ['Morning (07:00 - 15:00)', 'Evening (15:00 - 23:00)', 'Night (23:00 - 07:00)'];
const DAILY_SHIFTS = [
  'Morning (07:00 - 15:00)',
  'Evening (15:00 - 23:00)',
  'Night (23:00 - 07:00)',
  'Morning 12h (07:00 - 19:00)',
  'Night 12h (19:00 - 07:00)',
];

function dailyShiftOptions(selected, times = null) {
  const chosen = String(selected || '').trim();
  const shifts = [...DAILY_SHIFTS];
  if (chosen && !shifts.includes(chosen)) shifts.unshift(chosen);
  const keys = ['Morning', 'Evening', 'Night', 'Morning12', 'Night12'];
  return shifts.map((shift) => {
    const key = shift.startsWith('Morning 12h') ? 'Morning12'
      : shift.startsWith('Night 12h') ? 'Night12'
        : keys.find((name) => !name.endsWith('12') && shift.startsWith(name));
    const range = key && times?.[key] ? ` (${times[key].start} - ${times[key].end})` : '';
    const title = range ? `${t(key === 'Morning12' ? 'Morning 12h' : key === 'Night12' ? 'Night 12h' : key)}${range}` : t(shift);
    return `<option value="${esc(shift)}"${shift === (chosen || DAILY_SHIFTS[0]) ? ' selected' : ''}>${esc(title)}</option>`;
  }).join('');
}
let lubeCache = [];
let dailyCache = [];
let dailyPhotoItems = [];
let dailyPhotoToken = 0;
let dailyPhotoLoad = Promise.resolve();
let dailyPhotosEditable = false;
let dailyOpenTimer = 0;
const DAILY_TYPES = ['Preventive', 'Corrective', 'Emergency', 'Routine', 'Inspection'];

function lubeDayName(value) {
  const date = new Date(`${value}T00:00:00`);
  return WEEKDAYS[date.getDay()] || '';
}

function lubeTypeCell(line) {
  const types = ['Oil change', 'Grease change', 'Other'];
  const options = [`<option value="">${esc(t('Select'))}</option>`, ...types.map((type) => `<option value="${esc(type)}"${line.work_type === type ? ' selected' : ''}>${esc(t(type))}</option>`)];
  const order = line.work_order_id ? `<small class="lube-order">${esc(t('Work order'))} ${esc(line.work_order_id)}</small>` : '';
  return `<td class="lube-type"><select data-field="work_type">${options.join('')}</select>${order}</td>`;
}

function lubeRow(line = {}, index = 0) {
  const field = (name, value, placeholder) => `<input data-field="${name}" value="${esc(value || '')}" placeholder="${esc(t(placeholder))}">`;
  const plantId = line.plant_id || '';
  const lineId = line.line_id || '';
  const plants = `<select data-field="plant_id"><option value="">${esc(t('Select plant'))}</option>${openPlants(plantId).map((plant) => `<option value="${esc(plant.plant_id)}"${plant.plant_id === plantId ? ' selected' : ''}>${esc(plant.name)}</option>`).join('')}</select>`;
  const lines = `<select data-field="line_id">${lubeLineOptions(plantId, lineId)}</select>`;
  const qtyUnit = lubeQtyUnit(line.work_type);
  const qty = `<td class="lube-qty">${field('quantity', line.quantity, 'Qty')}<span class="lube-qty-unit" data-qty-unit>${esc(qtyUnit)}</span></td>`;
  return `<tr><td class="lube-no">${index + 1}</td><td class="lube-machine">${field('equipment_code', line.equipment_code, 'Equipment number')}${field('equipment_name', line.equipment_name, 'Equipment name')}${plants}${lines}</td>${lubeTypeCell(line)}<td>${field('component', line.component, 'Component')}</td>${qty}<td>${field('lubricant_name', line.lubricant_name, 'Oil or grease name')}</td><td>${field('notes', line.notes, 'Remarks')}</td></tr>`;
}

function lubeLinesFromForm() {
  return [...document.querySelectorAll('#lube-rows tr')].map((row) => ({
    equipment_code: row.querySelector('[data-field="equipment_code"]').value.trim(),
    equipment_name: row.querySelector('[data-field="equipment_name"]').value.trim(),
    plant_id: row.querySelector('[data-field="plant_id"]')?.value || null,
    line_id: row.querySelector('[data-field="line_id"]')?.value || null,
    component: row.querySelector('[data-field="component"]').value.trim(),
    quantity: row.querySelector('[data-field="quantity"]').value.trim(),
    lubricant_name: row.querySelector('[data-field="lubricant_name"]').value.trim(),
    notes: row.querySelector('[data-field="notes"]').value.trim(),
    work_type: row.querySelector('[data-field="work_type"]').value,
  })).filter((line) => [line.equipment_code, line.equipment_name, line.plant_id, line.line_id, line.component, line.quantity, line.lubricant_name, line.notes, line.work_type].some(Boolean));
}

async function saveLubrication() {
  const form = document.getElementById('lube-form');
  if (!form) return;
  clearReportAlert('lube');
  const technicianId = isTechnician() ? (getSavedUser()?.technician_id || '') : form.querySelector('#lube-tech').value;
  try {
    const saved = await apiRequest('/lubrication-reports', {
      method: 'PUT',
      body: JSON.stringify({
        report_date: form.querySelector('#lube-date').value,
        shift: form.querySelector('#lube-shift').value,
        technician_id: technicianId,
        lines: lubeLinesFromForm(),
      }),
    });
    ui.lubeId = saved.report_id;
    if (isLubricationTechnician()) screenNotice(t('The report was sent to the maintenance engineer.'));
    else toast(t(saved.new_equipment?.length ? 'The equipment was sent to the maintenance engineer for approval.' : 'The lubrication report was saved.'));
    await drawLubrication();
  } catch (exception) {
    showReportAlert(exception.message, 'lube');
  }
}

async function drawLubrication() {
  const viewer = getSavedUser()?.role === 'ADMINISTRATOR_VIEWER';
  lubeCache = await apiRequest('/lubrication-reports');
  const today = isoDate(new Date());
  let current = null;
  if (ui.lubeId && ui.lubeId !== 'new') {
    current = await apiRequest(`/lubrication-reports/${encodeURIComponent(ui.lubeId)}`);
  } else if (!ui.lubeId) {
    const user = getSavedUser();
    const mine = lubeCache.find((row) => row.report_date === today && (!isTechnician() || row.technician_id === user?.technician_id));
    if (mine && isTechnician()) current = await apiRequest(`/lubrication-reports/${encodeURIComponent(mine.report_id)}`);
  }
  const reportDate = current?.report_date || today;
  const lines = current?.lines?.length ? current.lines : [];
  while (lines.length < 10) lines.push({});
  const monthKey = today.slice(0, 7);
  const monthCount = lubeCache.filter((row) => String(row.report_date).startsWith(monthKey)).length;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Reports', String(lubeCache.length), '▣', 'blue', ''],
    ['Lines recorded', String(lubeCache.reduce((total, row) => total + (Number(row.line_count) || 0), 0)), '▤', 'green', ''],
    ['This month', String(monthCount), '◷', 'orange', ''],
  ]);
  const techField = isTechnician()
    ? `<input id="lube-tech-name" value="${esc(current?.technician_name || getSavedUser()?.full_name || '')}" readonly>`
    : `<select id="lube-tech">${store.technicians.map((item) => `<option value="${esc(item.technician_id)}"${item.technician_id === current?.technician_id ? ' selected' : ''}>${esc(item.name)}</option>`).join('')}</select>`;
  const list = lubeCache.map((row) => `<button type="button" class="lube-open${current?.report_id === row.report_id ? ' selected' : ''}" data-lube="${esc(row.report_id)}"><b>${esc(fmtDate(row.report_date))}</b><small>${esc(row.technician_name)} · ${esc(t(row.shift))} · ${row.line_count}</small></button>`).join('') || `<p class="live-note">${esc(t('No lubrication reports yet.'))}</p>`;
  document.getElementById('workspace').className = 'workspace lube-board';
  document.getElementById('workspace').innerHTML = `<aside class="panel lube-list"><div class="lube-list-head"><b>${esc(t('Reports'))}</b><button type="button" class="detail-button" id="lube-new">${esc(t('New report'))}</button></div>${list}</aside><form id="lube-form" class="lube-paper lube-sheet"><div id="lube-alert" class="report-alert no-print" hidden role="alert"></div><header class="lube-head"><img src="logo-rayan.png?v=3" alt="Rayan"><div><h2>${esc(t('Daily report for the lubrication technician'))}</h2><p>${esc(t('Oil and grease change log'))}</p><small>${esc(t('Mechanical Maintenance Department'))}</small></div><dl><div><dt>${esc(t('Form No.:'))}</dt><dd>${esc(formNo('lubrication'))}</dd></div><div><dt>${esc(t('Report No.'))}</dt><dd>${esc(current?.report_id || t('New'))}</dd></div></dl></header><div class="lube-meta"><label><span>${esc(t('Shift'))}</span><select id="lube-shift">${LUBE_SHIFTS.map((shift) => `<option value="${esc(shift)}"${shift === (current?.shift || LUBE_SHIFTS[0]) ? ' selected' : ''}>${esc(t(shift))}</option>`).join('')}</select></label><label><span>${esc(t("Technician's name"))}</span>${techField}</label><label><span>${esc(t('Day'))}</span><input id="lube-day" value="${esc(t(current?.day_name || lubeDayName(reportDate)))}" readonly></label><label><span>${esc(t('Date'))}</span><input id="lube-date" type="date" value="${esc(reportDate)}" required></label></div><table class="lube-table"><thead><tr><th>${esc(t('Seq.'))}</th><th>${esc(t('Machine'))}</th><th>${esc(t('Work type'))}</th><th>${esc(t('Component'))}</th><th>${esc(t('Qty'))}</th><th>${esc(t('Oil or grease name'))}</th><th>${esc(t('Remarks'))}</th></tr></thead><tbody id="lube-rows">${lines.map(lubeRow).join('')}</tbody></table><div class="lube-foot"><span>PMF 17-05 rev.a</span><span>${esc(t('Mechanical Maintenance Department'))}</span></div><p class="lube-help no-print">${esc(t('An equipment number that is not registered is sent to the maintenance engineer for approval.'))}</p><div class="lube-actions lube-form-actions no-print"><button type="button" id="lube-add">${esc(t('Add row'))}</button>${viewer ? '' : `<button type="submit" id="lube-save" class="detail-button primary">${esc(t(isLubricationTechnician() ? 'Send report' : 'Save report'))}</button>`}<button type="button" id="lube-print">${esc(t('Print'))}</button>${current && canMaintain() ? `<button type="button" class="detail-button danger" data-delete="/lubrication-reports" data-delete-id="${esc(current.report_id)}">${esc(t('Delete'))}</button>` : ''}</div></form>`;
  if (viewer) document.querySelectorAll('#lube-form input, #lube-form select, #lube-add').forEach((node) => { node.disabled = true; });
  document.querySelectorAll('#lube-rows tr').forEach(bindLubeRow);
  document.getElementById('lube-date')?.addEventListener('change', (event) => {
    document.getElementById('lube-day').value = t(lubeDayName(event.target.value));
    const technicianId = isTechnician() ? getSavedUser()?.technician_id : document.getElementById('lube-tech')?.value;
    const found = lubeCache.find((row) => row.report_date === event.target.value && row.technician_id === technicianId);
    if (found) {
      ui.lubeId = found.report_id;
      drawLubrication();
    }
  });
  document.getElementById('lube-new')?.addEventListener('click', () => { ui.lubeId = 'new'; drawLubrication(); });
  document.querySelectorAll('[data-lube]').forEach((button) => button.addEventListener('click', () => { ui.lubeId = button.dataset.lube; drawLubrication(); }));
  document.getElementById('lube-add')?.addEventListener('click', () => {
    const body = document.getElementById('lube-rows');
    body.insertAdjacentHTML('beforeend', lubeRow({}, body.children.length));
    bindLubeRow(body.lastElementChild);
  });
  document.getElementById('lube-print')?.addEventListener('click', () => window.print());
  bindDeletes();
  document.getElementById('lube-form')?.addEventListener('submit', (event) => { event.preventDefault(); saveLubrication(); });
}

function dailyHours(start, end) {
  if (!start || !end) return '';
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  if ([sh, sm, eh, em].some((part) => Number.isNaN(part))) return '';
  let minutes = (eh * 60 + em) - (sh * 60 + sm);
  if (minutes < 0) minutes += 24 * 60;
  return (minutes / 60).toFixed(2);
}

function parseClockHHmm(value) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function to12HourParts(value) {
  const parsed = parseClockHHmm(value);
  if (!parsed) return { hour: '', minute: '', period: 'AM' };
  const period = parsed.hour >= 12 ? 'PM' : 'AM';
  let hour = parsed.hour % 12;
  if (hour === 0) hour = 12;
  return {
    hour: String(hour),
    minute: String(parsed.minute).padStart(2, '0'),
    period,
  };
}

function from12HourParts(hour, minute, period) {
  const h = Number(hour);
  const m = Number(minute);
  if (!h || Number.isNaN(h) || Number.isNaN(m) || h < 1 || h > 12 || m < 0 || m > 59) return '';
  let hour24 = h % 12;
  if (String(period).toUpperCase() === 'PM') hour24 += 12;
  return `${String(hour24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatTime12(value) {
  const parts = to12HourParts(value);
  if (!parts.hour) return '';
  return `${parts.hour}:${parts.minute} ${t(parts.period)}`;
}

function time12SelectHtml(field, value) {
  const parts = to12HourParts(value);
  const blank = !parts.hour;
  const hours = [`<option value=""${blank ? ' selected' : ''}>—</option>`].concat(Array.from({ length: 12 }, (_, index) => {
    const hour = String(index + 1);
    return `<option value="${hour}"${!blank && parts.hour === hour ? ' selected' : ''}>${hour}</option>`;
  })).join('');
  const minutes = [`<option value=""${blank ? ' selected' : ''}>—</option>`].concat(Array.from({ length: 60 }, (_, index) => {
    const minute = String(index).padStart(2, '0');
    return `<option value="${minute}"${!blank && parts.minute === minute ? ' selected' : ''}>${minute}</option>`;
  })).join('');
  return `<span class="time-12h" data-time-wrap="${esc(field)}"><select data-time-h aria-label="${esc(t('Hour'))}">${hours}</select><span>:</span><select data-time-m aria-label="${esc(t('Minute'))}">${minutes}</select><select data-time-p aria-label="${esc(t('AM/PM'))}"><option value="AM"${parts.period === 'AM' ? ' selected' : ''}>${esc(t('AM'))}</option><option value="PM"${parts.period === 'PM' ? ' selected' : ''}>${esc(t('PM'))}</option></select><input type="hidden" data-field="${esc(field)}" value="${esc(value || '')}"></span>`;
}

function syncTime12Wrap(wrap) {
  if (!wrap) return '';
  const hidden = wrap.querySelector('[data-field]');
  const value = from12HourParts(
    wrap.querySelector('[data-time-h]')?.value,
    wrap.querySelector('[data-time-m]')?.value,
    wrap.querySelector('[data-time-p]')?.value,
  );
  if (hidden) hidden.value = value;
  return value;
}

function dailyPartsText(parts) {
  const rows = parts.filter((part) => part.description || part.number || part.quantity);
  return rows.length
    ? rows.map((part) => `${part.description || 'Part'} | No: ${part.number || '—'} | Qty: ${part.quantity || '—'}`).join('\n')
    : null;
}

function dailyPartsFromText(text) {
  const rows = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = line.match(/^(.*?) \| No: (.*?) \| Qty: (.*?)(?: \| .*)?$/);
    if (!match) return { description: line, number: '', quantity: '' };
    return {
      description: match[1] === 'Part' ? '' : match[1],
      number: match[2] === '—' ? '' : match[2],
      quantity: match[3] === '—' ? '' : match[3],
    };
  });
  while (rows.length < 2) rows.push({ description: '', number: '', quantity: '' });
  return rows;
}

function dailyPartRow(part, index) {
  return `<tr><td class="lube-no">${index + 1}</td><td><input data-part="description" list="spare-part-names" value="${esc(part.description || '')}" placeholder="${esc(t('Part'))}"></td><td><input data-part="number" list="spare-part-numbers" value="${esc(part.number || '')}" placeholder="${esc(t('Part No.'))}"></td><td><input data-part="quantity" value="${esc(part.quantity || '')}" placeholder="${esc(t('Qty'))}"></td></tr>`;
}

let spareCatalog = [];

function spareDataLists() {
  const numbers = (spareCatalog || []).map((part) => `<option value="${esc(part.part_number)}">${esc(part.name)}</option>`).join('');
  const names = (spareCatalog || []).map((part) => `<option value="${esc(part.name)}">${esc(part.part_number)}</option>`).join('');
  return `<datalist id="spare-part-numbers">${numbers}</datalist><datalist id="spare-part-names">${names}</datalist>`;
}

function dailyPartsFromForm() {
  return [...document.querySelectorAll('#daily-parts tr')].map((row) => ({
    description: row.querySelector('[data-part="description"]').value.trim(),
    number: row.querySelector('[data-part="number"]').value.trim(),
    quantity: row.querySelector('[data-part="quantity"]').value.trim(),
  }));
}

function openReportDate() {
  return isoDate(new Date());
}

function fmtStamp(value) {
  if (!value) return '—';
  const text = String(value);
  const stamp = new Date(/Z|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
  if (Number.isNaN(stamp.getTime())) return '—';
  return stamp.toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
}

function rejectedFieldHtml(rows, openId) {
  const rejected = rows.filter((row) => row.status === 'Returned');
  if (!rejected.length) return '';
  const items = rejected.map((row) => {
    const selected = openId === row.report_id;
    const detail = selected ? `<div class="daily-rejected-detail"><div><span>${esc(t('Submitted to the engineer'))}</span><p>${esc(fmtStamp(row.submitted_at))}</p></div><div><span>${esc(t('Rejected by the engineer'))}</span><p>${esc(fmtStamp(row.returned_at))}</p></div><div><span>${esc(t('Rejection reason'))}</span><p>${esc(row.return_reason || t('No reason was entered.'))}</p></div></div>` : '';
    return `<button type="button" class="daily-rejected-item${selected ? ' selected' : ''}" data-daily="${esc(row.report_id)}"><b>${esc(row.report_id)}</b><small>${esc(fmtDate(String(row.report_date).slice(0, 10)))}</small></button>${detail}`;
  }).join('');
  return `<section class="daily-rejected no-print"><h3>${esc(t('Rejected reports'))}</h3>${items}</section>`;
}

function dailyListHtml(rows, openId, techName) {
  return rows.map((row) => {
    const day = String(row.report_date).slice(0, 10);
    const who = store.technicians.find((item) => item.technician_id === row.technician_id)?.name || row.technician_id || techName;
    return `<button type="button" class="lube-open${openId === row.report_id ? ' selected' : ''}" data-daily="${esc(row.report_id)}"><b>${esc(fmtDate(day))}</b><small>${esc(who)} · ${esc(t(row.status || 'Draft'))}</small></button>`;
  }).join('') || `<p class="live-note">${esc(t(ui.dailyFilter ? 'No reports on this date.' : 'No daily reports yet.'))}</p>`;
}

function formatDecimalHours(hours) {
  const value = Math.max(0, Number(hours) || 0);
  let whole = Math.floor(value + 1e-9);
  let minutes = Math.round((value - whole) * 60);
  if (minutes === 60) {
    whole += 1;
    minutes = 0;
  }
  return {
    decimal: value.toFixed(2),
    clock: `${whole} ${t('h')} ${t('and')} ${minutes} ${t('min')}`,
    compact: `${whole}${t('h')} ${minutes}${t('min')}`,
  };
}

function downtimeHoursFromInput(input) {
  if (!input) return 0;
  const raw = input.dataset.hours != null && input.dataset.hours !== '' ? input.dataset.hours : input.value;
  return Number(raw) || 0;
}

function setDowntimeDisplay(input, hoursText) {
  if (!input) return;
  const value = hoursText === '' || hoursText == null ? '' : String(hoursText);
  input.dataset.hours = value;
  if (!value) {
    input.value = '';
    input.title = '';
    return;
  }
  const shown = formatDecimalHours(value);
  input.value = shown.compact;
  input.title = `${shown.decimal} ${t('h')}`;
}

function refreshDailyTotal() {
  const total = [...document.querySelectorAll('#daily-rows [data-field="downtime"]')].reduce(
    (sum, input) => sum + downtimeHoursFromInput(input),
    0,
  );
  const node = document.getElementById('daily-total');
  if (!node) return;
  const shown = formatDecimalHours(total);
  // Show hours + minutes (60-min clock), not decimal tenths that look like minutes.
  node.textContent = shown.clock;
  node.title = `${shown.decimal} ${t('h')}`;
}

function dailyPlantLines(plantId = '') {
  if (!plantId || !store?.lines) return [];
  return store.lines.filter((line) => line.plant_id === plantId);
}

function applyDailyLine(row, number) {
  const input = row.querySelector('[data-field="line"]');
  if (!input) return;
  const value = String(number ?? '').trim();
  const plantId = row.querySelector('[data-field="plant"]')?.value || '';
  const lines = dailyPlantLines(plantId);
  const exact = lines.filter((line) => String(line.line_number) === value);
  const longer = lines.some((line) => {
    const text = String(line.line_number);
    return text !== value && text.startsWith(value);
  });
  const named = exact.length === 1 && !longer && exact[0].name ? exact[0] : null;
  row.dataset.lineNumber = value;
  row.dataset.lineId = exact.length === 1 ? (exact[0].line_id || '') : '';
  if (named) {
    input.value = named.name;
    input.dataset.resolved = '1';
    if (!plantId && named.plant_id) {
      const plant = row.querySelector('[data-field="plant"]');
      if (plant) plant.value = named.plant_id;
    }
    return;
  }
  input.dataset.resolved = '';
  if (input.value !== value) input.value = value;
}

function showDailyLineName(row) {
  const input = row.querySelector('[data-field="line"]');
  if (!input) return;
  const number = input.dataset.resolved === '1' ? (row.dataset.lineNumber || '') : input.value.trim();
  applyDailyLine(row, number);
}

function dailyRow(item = {}, index = 0) {
  const options = [`<option value="">${esc(t('Select'))}</option>`, ...DAILY_TYPES.map((type) => `<option value="${esc(type)}"${item.maintenance_type === type ? ' selected' : ''}>${esc(t(type))}</option>`)];
  const order = item.wo_id ? `<small class="lube-order">${esc(item.work_order_number || t('Pending acceptance'))}</small>` : '';
  const plantId = item.plant_id || '';
  const line = store.lines.find((row) => row.line_id === item.line_id)
    || store.lines.find((row) => String(row.line_number) === String(item.entered_line_number || '') && (!plantId || row.plant_id === plantId));
  const lineNumber = item.entered_line_number || (line?.line_number ?? '');
  const lineLabel = line?.name || lineNumber;
  const start = item.maintenance_start ? String(item.maintenance_start).slice(0, 5) : '';
  const end = item.maintenance_end ? String(item.maintenance_end).slice(0, 5) : '';
  const rowPlant = plantId || line?.plant_id || '';
  const plants = `<select data-field="plant"><option value="">${esc(t('Select plant'))}</option>${openPlants(rowPlant).map((plant) => `<option value="${esc(plant.plant_id)}"${plant.plant_id === rowPlant ? ' selected' : ''}>${esc(plant.name)}</option>`).join('')}</select>`;
  const downtimeShown = item.downtime_h != null && item.downtime_h !== ''
    ? formatDecimalHours(item.downtime_h).compact
    : '';
  const downtimeValue = item.downtime_h != null && item.downtime_h !== '' ? Number(item.downtime_h).toFixed(2) : '';
  return `<tr data-wo="${esc(item.wo_id || '')}" data-line-number="${esc(lineNumber)}" data-line-id="${esc(line?.line_id || '')}"><td class="lube-no">${index + 1}</td><td class="lube-machine"><input data-field="code" placeholder="${esc(t('Equipment number'))}" value="${esc(item.equipment_code || item.equipment_id || '')}"><input data-field="name" placeholder="${esc(t('Equipment name'))}" value="${esc(item.equipment_name || '')}">${plants}<input data-field="line" data-resolved="${line?.name ? '1' : ''}" placeholder="${esc(t('Line'))}" value="${esc(lineLabel)}"></td><td class="lube-type"><select data-field="type">${options.join('')}</select>${order}</td><td class="daily-work"><input data-field="failure" placeholder="${esc(t('Failure Reason'))}" value="${esc(item.failure_reason || '')}"><input data-field="action" placeholder="${esc(t('Repair Actions'))}" value="${esc(item.action_taken || '')}"></td><td>${time12SelectHtml('start', start)}</td><td>${time12SelectHtml('end', end)}</td><td><input data-field="downtime" data-hours="${esc(downtimeValue)}" value="${esc(downtimeShown)}" title="${esc(downtimeValue ? `${downtimeValue} ${t('h')}` : '')}" readonly></td></tr>`;
}

function dailyItemsFromForm() {
  const items = [];
  document.querySelectorAll('#daily-rows tr').forEach((row) => {
    const get = (field) => row.querySelector(`[data-field="${field}"]`)?.value.trim() || '';
    const code = get('code');
    const name = get('name');
    const touched = [code, name, get('type'), get('failure'), get('action'), get('start'), get('end'), get('plant')].some(Boolean);
    if (!touched) return;
    if (row.dataset.equipmentNeedsPlant === 'true') throw new Error(`${t('Activity row')} ${row.querySelector('.lube-no')?.textContent || ''}: ${t('Choose the correct plant and line for this equipment number before saving.')}`);
    if (!code || !name || !get('type')) throw new Error('Each activity needs an equipment number, a name, and a maintenance type.');
    const sameCode = store.equipment.filter((item) => String(item.equipment_id).trim().toLowerCase() === code.toLowerCase());
    const plantChoice = get('plant');
    const selectedLineNumber = row.dataset.lineNumber || get('line');
    const known = sameCode.length > 1
      ? (sameCode.find((item) => item.plant_id === plantChoice && item.equipment_id === row.dataset.resolvedEquipmentId && item.plant_id === row.dataset.resolvedPlantId)
        || sameCode.find((item) => item.plant_id === plantChoice && String(equipmentLineNumber(item)) === String(selectedLineNumber))
        || null)
      : (sameCode[0] || null);
    const plantId = plantChoice || known?.plant_id || '';
    if (!plantId) throw new Error('Each activity needs a plant.');
    const start = get('start') || null;
    const end = get('end') || null;
    const lineNumber = row.dataset.lineNumber || get('line');
    const line = store.lines.find((item) => item.plant_id === plantId && String(item.line_number) === String(lineNumber));
    items.push({
      equipment_id: known ? known.equipment_id : code,
      equipment_code: code,
      equipment_name: name,
      plant_id: plantId,
      line_id: line?.line_id || null,
      entered_line_number: lineNumber || null,
      is_manual_entry: !known,
      maintenance_type: get('type'),
      maintenance_start: start,
      maintenance_end: end,
      downtime_start: start,
      downtime_end: end,
      downtime_h: (() => {
        const downtimeInput = row.querySelector('[data-field="downtime"]');
        const hours = downtimeHoursFromInput(downtimeInput);
        return downtimeInput && (downtimeInput.dataset.hours || downtimeInput.value) ? hours : null;
      })(),
      failure_reason: get('failure') || null,
      action_taken: get('action') || null,
      wo_id: row.dataset.wo || null,
      spare_parts: dailyPartsText(dailyPartsFromForm()),
      maintenance_completed: true,
    });
  });
  if (!items.length) throw new Error('Enter at least one maintenance activity.');
  return items;
}

function fillKnownEquipmentRow(row) {
  const code = row.querySelector('[data-field="code"]');
  const name = row.querySelector('[data-field="name"]');
  const line = row.querySelector('[data-field="line"]');
  if (!code || !name) return;
  const codeMatches = store.equipment.filter((item) => String(item.equipment_id).trim().toLowerCase() === String(code.value || '').trim().toLowerCase());
  const selectedPlant = row.querySelector('[data-field="plant"]')?.value || '';
  const selectedLine = row.dataset.lineNumber || line?.value || '';
  const scopedMatches = codeMatches.length > 1
    ? codeMatches.filter((item) => item.plant_id === selectedPlant && (!selectedLine || String(equipmentLineNumber(item)) === String(selectedLine)))
    : codeMatches;
  const found = scopedMatches.length === 1 ? scopedMatches[0] : (codeMatches.length ? null : matchEquipment(name.value));
  if (!found) return;
  row.dataset.resolvedEquipmentId = found.equipment_id || '';
  row.dataset.resolvedPlantId = found.plant_id || '';
  row.dataset.equipmentNeedsPlant = 'false';
  if (!code.value) code.value = found.equipment_id || '';
  if (!name.value) name.value = found.name || '';
  if (found.plant_id) {
    const plant = row.querySelector('[data-field="plant"]');
    if (plant) plant.value = found.plant_id;
  }
  const lineNumber = equipmentLineNumber(found);
  if (line && lineNumber && !row.dataset.lineNumber && !line.value) {
    line.dataset.resolved = '';
    line.value = lineNumber;
  }
  showDailyLineName(row);
}

function syncDailyOrder(row) {
  const type = row.querySelector('[data-field="type"]')?.value || '';
  if (type === 'Corrective' || type === 'Emergency') return;
  row.dataset.wo = '';
  row.querySelector('.lube-order')?.remove();
}

function bindDailyRow(row) {
  const code = row.querySelector('[data-field="code"]');
  const name = row.querySelector('[data-field="name"]');
  if (code && name) bindEquipmentCode(code, name);
  fillKnownEquipmentRow(row);
  row.querySelector('[data-field="plant"]')?.addEventListener('change', () => showDailyLineName(row));
  const lineInput = row.querySelector('[data-field="line"]');
  lineInput?.addEventListener('beforeinput', (event) => {
    if (lineInput.dataset.resolved !== '1' || !row.dataset.lineNumber) return;
    if (event.inputType === 'insertText') {
      event.preventDefault();
      lineInput.dataset.resolved = '';
      applyDailyLine(row, `${row.dataset.lineNumber}${event.data || ''}`);
    } else if (event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward') {
      event.preventDefault();
      lineInput.dataset.resolved = '';
      applyDailyLine(row, String(row.dataset.lineNumber).slice(0, -1));
    }
  });
  lineInput?.addEventListener('input', () => {
    lineInput.dataset.resolved = '';
    applyDailyLine(row, lineInput.value.trim());
  });
  showDailyLineName(row);
  row.querySelector('[data-field="type"]')?.addEventListener('change', () => syncDailyOrder(row));
}

function readPhotoSize(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => resolve({ url, width: image.naturalWidth || 1, height: image.naturalHeight || 1 });
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('The photo could not be read.'));
    };
    image.src = url;
  });
}

function canvasJpeg(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

async function compressReportPhoto(file) {
  const source = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error('The photo could not be read.'));
      node.src = source;
    });
    const maxSide = 2480;
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    let blob = await canvasJpeg(canvas, 0.82);
    if (blob && blob.size > 2400000) blob = await canvasJpeg(canvas, 0.6);
    if (blob && blob.size > 2400000) blob = await canvasJpeg(canvas, 0.45);
    if (!blob) throw new Error('The photo could not be read.');
    return { blob, width, height, url: URL.createObjectURL(blob) };
  } finally {
    URL.revokeObjectURL(source);
  }
}

function dailyPrintStyles() {
  return `
@page{size:A4 landscape;margin:7mm}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#102d60;font:8pt Arial,sans-serif}
.daily-paper{width:283mm;max-width:none;margin:0 auto;color:#102d60}
.no-print,.print-hide,.send-watch,.report-alert,.lube-actions,.daily-photos{display:none!important}
.lube-head{display:grid;grid-template-columns:42mm minmax(0,1fr) 55mm;gap:3mm;align-items:center;padding-bottom:2mm;border-bottom:0.4mm solid #2a5287}
.lube-head img{width:40mm;max-width:40mm;max-height:14mm;object-fit:contain;display:block;background:transparent!important;mix-blend-mode:multiply}
.lube-head h2{margin:0;font-size:11pt;line-height:1.15;text-align:center}
.lube-head p{margin:0.5mm 0 0;font-size:8pt;font-weight:800;text-align:center}
.lube-head small{display:block;margin-top:0.3mm;font-size:7pt;text-align:center;color:#31517f}
.lube-head dl{min-width:0;margin:0;border:0.3mm solid #2a5287;overflow:hidden}
.lube-head dl div{display:flex;align-items:center;justify-content:space-between;gap:2mm;min-height:6mm;padding:0 2mm;font-size:8pt;font-weight:700;border-bottom:0.3mm solid #2a5287}
.lube-head dl div:last-child{border-bottom:0}
.lube-head dt{grid-column:1;margin:0;color:#102d60;white-space:nowrap}
.lube-head dd{display:block;min-width:0;margin:0;color:#000!important;-webkit-text-fill-color:#000!important;text-align:end;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.daily-document-box{width:100%;min-width:0;border:0.3mm solid #2a5287;color:#102d60;direction:ltr}
.daily-document-row{display:grid;grid-template-columns:max-content minmax(0,1fr);align-items:start;gap:2mm;min-height:8mm;padding:1.5mm 2mm;border-bottom:0.3mm solid #2a5287;font-size:8pt;line-height:1.2;font-weight:700}
.daily-document-row:last-child{border-bottom:0}
.daily-document-row>span{white-space:nowrap;color:#102d60}
.daily-document-row>strong{display:block;min-width:0;color:#000!important;-webkit-text-fill-color:#000!important;text-align:start;font-weight:800;white-space:normal;overflow:visible;overflow-wrap:anywhere;word-break:normal}
.lube-meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1mm 6mm;margin:2mm 0 1.5mm}
.lube-meta label{display:grid;grid-template-columns:28mm minmax(0,1fr);gap:1.5mm;align-items:center;font-size:8pt;font-weight:800}
.lube-meta input,.lube-meta select{width:100%;height:5mm;border:0;border-bottom:0.25mm solid #8eabda;background:transparent;font:8pt Arial,sans-serif;color:#102d60}
.sheet-scroll{overflow:visible;max-height:none}
.lube-table{width:100%;border-collapse:collapse;table-layout:fixed}
.daily-paper .lube-table:has(#daily-rows) th:nth-child(1){width:6%}.daily-paper .lube-table:has(#daily-rows) th:nth-child(2){width:20%}.daily-paper .lube-table:has(#daily-rows) th:nth-child(3){width:14%}.daily-paper .lube-table:has(#daily-rows) th:nth-child(4){width:34%}.daily-paper .lube-table:has(#daily-rows) th:nth-child(5){width:9%}.daily-paper .lube-table:has(#daily-rows) th:nth-child(6){width:9%}.daily-paper .lube-table:has(#daily-rows) th:nth-child(7){width:8%}
.lube-table th,.lube-table td{border:0.25mm solid #2a5287;padding:0.4mm 0.6mm;font-size:7pt;vertical-align:top;color:#102d60}
.lube-table th{height:6mm;background:#e7f0ff;vertical-align:middle}
.lube-table input,.lube-table select,.lube-table textarea{width:100%;border:0;background:transparent;font:7pt Arial,sans-serif;color:#102d60;padding:0;margin:0;height:3.6mm}
.lube-machine{display:grid;grid-template-columns:1fr 1fr;gap:0.2mm}
.lube-machine input[data-field="code"],.lube-machine input[data-field="name"]{grid-column:1/-1}
.daily-work{display:grid;gap:0.2mm}
.lube-no{text-align:center;font-weight:800;width:6%}
.daily-parts,.daily-notes{margin-top:1.5mm}
.daily-parts h3,.daily-notes>span{display:block;margin:0 0 0.8mm;font-size:8pt}
.daily-note-box{position:relative}
.daily-notes textarea{width:100%;height:12mm;min-height:12mm;border:0.25mm solid #2a5287;padding:1mm 1.5mm 4mm 1.5mm;font:7.5pt Arial,sans-serif;resize:none}
.daily-tdt{position:absolute;left:1.5mm;bottom:1mm;font-size:7pt;font-weight:800;max-width:70%;line-height:1.2}
`;
}

function freezeDailyPrintFields(root) {
  root.querySelectorAll('.time-12h').forEach((wrap) => {
    const hidden = wrap.querySelector('[data-field]');
    const span = root.ownerDocument.createElement('span');
    span.textContent = formatTime12(hidden?.value || '') || '—';
    span.style.cssText = 'display:block;min-height:3.6mm;font:7pt Arial,sans-serif;white-space:nowrap';
    wrap.replaceWith(span);
  });
  root.querySelectorAll('select').forEach((select) => {
    const text = select.options[select.selectedIndex]?.text || select.value || '';
    const span = root.ownerDocument.createElement('span');
    span.textContent = text;
    span.style.cssText = 'display:block;min-height:3.6mm;font:7pt Arial,sans-serif';
    select.replaceWith(span);
  });
  root.querySelectorAll('input, textarea').forEach((field) => {
    field.setAttribute('value', field.value);
    if (field.tagName === 'TEXTAREA') field.textContent = field.value;
  });
}

function printDailyReportSheet(exportPdf = false) {
  const form = document.getElementById('daily-form');
  if (!form) return;
  const clone = form.cloneNode(true);
  clone.querySelectorAll('.no-print, .send-watch, .report-alert, .lube-actions, .daily-photos').forEach((node) => node.remove());
  clone.querySelectorAll('#daily-rows tr, #daily-parts tr').forEach((row) => {
    const filled = [...row.querySelectorAll('input, select, textarea')].some((field) => String(field.value || '').trim());
    if (!filled) row.remove();
  });
  let seq = 1;
  clone.querySelectorAll('#daily-rows .lube-no').forEach((cell) => {
    cell.textContent = String(seq);
    seq += 1;
  });
  seq = 1;
  clone.querySelectorAll('#daily-parts .lube-no').forEach((cell) => {
    cell.textContent = String(seq);
    seq += 1;
  });
  freezeDailyPrintFields(clone);
  clone.querySelectorAll('img').forEach((img) => {
    try {
      img.src = new URL(img.getAttribute('src') || 'logo-rayan.png', window.location.href).href;
    } catch (_) {
      /* keep relative src */
    }
  });

  const previous = document.getElementById('daily-print-frame');
  if (previous) previous.remove();
  const frame = document.createElement('iframe');
  frame.id = 'daily-print-frame';
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  doc.open();
  const reportName = (form.dataset.reportId || document.getElementById('daily-date')?.value || 'daily-report').replace(/[^a-zA-Z0-9._-]+/g, '-');
  const printTitle = exportPdf ? `RAYAN-CMMS-Daily-Report-${reportName}` : 'RAYAN CMMS - Daily Report';
  doc.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${printTitle}</title><style>${dailyPrintStyles()}</style></head><body>${clone.outerHTML}</body></html>`);
  doc.close();

  const cleanup = () => {
    window.setTimeout(() => frame.remove(), 800);
  };
  const runPrint = () => {
    try {
      frame.contentWindow.focus();
      frame.contentWindow.print();
    } finally {
      cleanup();
    }
  };
  const images = [...doc.images];
  if (!images.length) {
    window.setTimeout(runPrint, 50);
    return;
  }
  let left = images.length;
  const tick = () => {
    left -= 1;
    if (left <= 0) window.setTimeout(runPrint, 50);
  };
  images.forEach((img) => {
    if (img.complete) tick();
    else {
      img.addEventListener('load', tick, { once: true });
      img.addEventListener('error', tick, { once: true });
    }
  });
}

function paintDailyPhotos() {
  const strip = document.getElementById('daily-photo-strip');
  const printBox = document.getElementById('daily-photo-print');
  const add = document.getElementById('daily-add-photo');
  if (!strip || !printBox) return;
  if (add) add.hidden = !dailyPhotosEditable;
  strip.innerHTML = dailyPhotoItems.length
    ? dailyPhotoItems.map((photo, index) => `<figure><img src="${photo.url}" alt="">${dailyPhotosEditable ? `<button type="button" data-photo-remove="${index}" aria-label="${esc(t('Remove photo'))}">×</button>` : ''}</figure>`).join('')
    : `<p class="photo-hint">${esc(t('No photos attached.'))}</p>`;
  printBox.innerHTML = dailyPhotoItems.map((photo) => `<section class="report-photo-page${photo.width > photo.height ? ' landscape' : ''}"><img src="${photo.url}" alt=""></section>`).join('');
  strip.querySelectorAll('[data-photo-remove]').forEach((button) => {
    button.addEventListener('click', () => removeDailyPhoto(Number(button.dataset.photoRemove)));
  });
}

async function fetchDailyPhotos(token, reportId, photos) {
  const loaded = [];
  try {
    for (const photo of photos || []) {
      const blob = await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}/photos/${photo.id}`, { blob: true });
      if (token !== dailyPhotoToken) {
        loaded.forEach((item) => URL.revokeObjectURL(item.url));
        return;
      }
      const sized = await readPhotoSize(blob);
      if (token !== dailyPhotoToken) {
        URL.revokeObjectURL(sized.url);
        loaded.forEach((item) => URL.revokeObjectURL(item.url));
        return;
      }
      loaded.push({ id: photo.id, blob: null, url: sized.url, width: sized.width, height: sized.height });
    }
  } catch (exception) {
    loaded.forEach((photo) => URL.revokeObjectURL(photo.url));
    if (token === dailyPhotoToken) showReportAlert(exception.message);
    return;
  }
  if (token !== dailyPhotoToken) {
    loaded.forEach((photo) => URL.revokeObjectURL(photo.url));
    return;
  }
  const pending = dailyPhotoItems.filter((photo) => !photo.id);
  dailyPhotoItems = loaded.concat(pending);
  paintDailyPhotos();
}

function startDailyPhotos(reportId, photos) {
  dailyPhotoToken += 1;
  const token = dailyPhotoToken;
  dailyPhotoItems.forEach((photo) => URL.revokeObjectURL(photo.url));
  dailyPhotoItems = [];
  paintDailyPhotos();
  dailyPhotoLoad = reportId ? fetchDailyPhotos(token, reportId, photos) : Promise.resolve();
}

async function uploadPendingPhotos(reportId) {
  for (const photo of dailyPhotoItems) {
    if (photo.id || !photo.blob) continue;
    const body = new FormData();
    body.append('file', photo.blob, 'report-photo.jpg');
    const saved = await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}/photos`, { method: 'POST', body });
    photo.id = saved.id;
    photo.blob = null;
  }
}

async function removeDailyPhoto(index) {
  const photo = dailyPhotoItems[index];
  if (!photo || !dailyPhotosEditable) return;
  const reportId = document.getElementById('daily-form')?.dataset.reportId || '';
  try {
    if (photo.id && reportId) {
      await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}/photos/${photo.id}`, { method: 'DELETE' });
    }
    URL.revokeObjectURL(photo.url);
    dailyPhotoItems.splice(index, 1);
    paintDailyPhotos();
  } catch (exception) {
    showReportAlert(exception.message);
  }
}

async function addDailyPhotos(files) {
  clearReportAlert();
  await dailyPhotoLoad;
  for (const file of files) {
    if (!dailyPhotosEditable) return;
    if (dailyPhotoItems.length >= 12) {
      showReportAlert('A report can hold 12 photos.');
      break;
    }
    if (file.type && !file.type.startsWith('image/')) {
      showReportAlert('Choose an image file.');
      continue;
    }
    const photo = await compressReportPhoto(file);
    if (photo.blob.size > 2500000) {
      URL.revokeObjectURL(photo.url);
      showReportAlert('Each photo must be smaller than 2.5 MB.');
      continue;
    }
    const reportId = document.getElementById('daily-form')?.dataset.reportId || '';
    if (reportId) {
      const body = new FormData();
      body.append('file', photo.blob, 'report-photo.jpg');
      try {
        const saved = await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}/photos`, { method: 'POST', body });
        photo.id = saved.id;
        photo.blob = null;
      } catch (exception) {
        URL.revokeObjectURL(photo.url);
        throw exception;
      }
    }
    dailyPhotoItems.push(photo);
    paintDailyPhotos();
  }
}

async function saveDailyReport(submit) {
  const form = document.getElementById('daily-form');
  if (!form) return;
  clearReportAlert();
  const reportId = form.dataset.reportId || '';
  const status = form.dataset.status || 'Draft';
  if (reportId && status !== 'Draft' && status !== 'Returned') {
    showReportAlert('This report can no longer be edited.');
    return;
  }
  try {
    const items = dailyItemsFromForm();
    const itemPlants = [...new Set(items.map((item) => item.plant_id).filter(Boolean))];
    const payload = {
      report_date: form.querySelector('#daily-date').value,
      plant_id: itemPlants.length === 1 ? itemPlants[0] : null,
      shift: form.querySelector('#daily-shift').value,
      general_notes: form.querySelector('#daily-notes').value.trim() || null,
      items,
    };
    if (!payload.report_date) throw new Error('Report date is required.');
    const response = reportId
      ? await apiRequest(`/daily-reports/${encodeURIComponent(reportId)}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await apiRequest('/daily-reports', { method: 'POST', body: JSON.stringify(payload) });
    const savedId = response.report.report_id;
    form.dataset.reportId = savedId;
    ui.dailyId = savedId;
    await dailyPhotoLoad;
    await uploadPendingPhotos(savedId);
    if (submit) await apiRequest(`/daily-reports/${encodeURIComponent(savedId)}/submit`, { method: 'POST' });
    ui.dailyId = submit ? 'new' : savedId;
    if (submit) screenNotice(t('The report was sent to the maintenance engineer.'));
    else toast(t('Draft saved.'));
    await drawDailyReport();
  } catch (exception) {
    showReportAlert(exception.message);
  }
}

async function drawDailyReport() {
  dailyCache = await apiRequest('/daily-reports');
  try {
    spareCatalog = await apiRequest('/spare-parts/catalog');
  } catch (_) {
    spareCatalog = [];
  }
  const missingReason = dailyCache.filter((row) => row.status === 'Returned' && (row.return_reason == null || row.returned_at == null));
  await Promise.all(missingReason.map(async (row) => {
    const detail = await apiRequest(`/daily-reports/${encodeURIComponent(row.report_id)}`);
    const source = detail.report || {};
    row.return_reason = source.return_reason || row.return_reason || '';
    row.returned_at = source.returned_at || row.returned_at || '';
    row.submitted_at = row.submitted_at || source.submitted_at || '';
  }));
  const today = isoDate(new Date());
  window.clearTimeout(dailyOpenTimer);
  let detail = null;
  if (ui.dailyId && ui.dailyId !== 'new') {
    detail = await apiRequest(`/daily-reports/${encodeURIComponent(ui.dailyId)}`);
  } else if (!ui.dailyId) {
    const mine = dailyCache.find((row) => String(row.report_date).slice(0, 10) === today && row.status === 'Draft');
    if (mine) detail = await apiRequest(`/daily-reports/${encodeURIComponent(mine.report_id)}`);
  }
  const report = detail?.report || null;
  const technicianId = getSavedUser()?.technician_id;
  const ownReport = Boolean(report && (!isTechnician() || (report.technician_code || report.technician_id) === technicianId));
  const readOnlyReport = Boolean(report && isTechnician() && !ownReport);
  const items = detail?.items?.length ? detail.items.slice() : [];
  const parts = dailyPartsFromText(items.find((item) => item.spare_parts)?.spare_parts || '');
  while (items.length < 10) items.push({});
  const monthKey = today.slice(0, 7);
  const monthCount = dailyCache.filter((row) => String(row.report_date).startsWith(monthKey)).length;
  const approved = dailyCache.filter((row) => row.status === 'Approved').length;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Reports', String(dailyCache.length), '▣', 'blue', ''],
    ['Approved', String(approved), '✓', 'green', ''],
    ['This month', String(monthCount), '◷', 'orange', ''],
  ]);
  const locked = Boolean(report && (!ownReport || !['Draft', 'Returned'].includes(report.status)));
  const returned = Boolean(ownReport && report?.status === 'Returned');
  const draftButton = document.getElementById('draft-action');
  const sendButton = document.getElementById('primary-action');
  if (draftButton) draftButton.hidden = locked || returned;
  if (sendButton) {
    sendButton.hidden = locked || returned;
    if (!sendButton.hidden) sendButton.textContent = t('Send report');
  }
  const reportDate = String(report?.report_date || openReportDate(dailyCache)).slice(0, 10);
  let reportShiftTimes = null;
  const reportPlantId = report?.plant_id || (() => {
    const itemPlants = [...new Set(items.map((item) => String(item.plant_id || '')).filter(Boolean))];
    return itemPlants.length === 1 ? itemPlants[0] : '';
  })();
  if (reportPlantId) {
    try {
      const shiftResult = await apiRequest(`/work-schedule/shift-times?week_start=${encodeURIComponent(reportDate)}&plant_id=${encodeURIComponent(reportPlantId)}`);
      reportShiftTimes = shiftResult.shifts || null;
    } catch (_) { reportShiftTimes = null; }
  }
  const techName = report?.technician_name || getSavedUser()?.full_name || '';
  const visibleReports = () => (ui.dailyFilter
    ? dailyCache.filter((row) => String(row.report_date).slice(0, 10) === ui.dailyFilter)
    : dailyCache);
  const list = dailyListHtml(visibleReports(), report?.report_id || '', techName);
  const workspace = document.getElementById('workspace');
  workspace.className = `workspace lube-board${isTechnician() && ui.dailyReportDetail ? ' daily-report-detail-view' : ''}`;
  workspace.innerHTML = `<aside class="panel lube-list"><div class="lube-list-head"><b>${esc(t(isTechnician() ? 'Technician reports' : 'Reports'))}</b><button type="button" class="detail-button" id="daily-new">${esc(t('New report'))}</button></div><label class="daily-filter"><span>${esc(t('Date'))}</span><input id="daily-filter" type="date" value="${esc(ui.dailyFilter || '')}"></label>${rejectedFieldHtml(dailyCache, report?.report_id || '')}<div id="daily-report-list">${list}</div></aside><form id="daily-form" class="lube-paper daily-paper" data-report-id="${esc(report?.report_id || '')}" data-status="${esc(report?.status || 'Draft')}">${isTechnician() && ui.dailyReportDetail ? `<div class="daily-read-toolbar no-print"><button type="button" class="detail-button" id="daily-report-back">← ${esc(t('Back to reports'))}</button><span>${esc(report?.technician_name || techName)} · ${esc(fmtDate(reportDate))}</span></div>` : ''}${isTechnician() && locked ? `<p class="daily-read-only-note no-print">${esc(t('Read-only report submitted by a technician.'))}</p>` : ''}<div id="daily-alert" class="report-alert no-print" hidden role="alert"></div><header class="lube-head"><img src="logo-rayan.png?v=4" alt="Rayan"><div><h2>${esc(t('DAILY MAINTENANCE REPORT'))}</h2><p>${esc(t(report?.status || 'Draft report'))}</p><small>${esc(t('Mechanical Maintenance Department'))}</small></div><dl><div><dt>${esc(t('Form No.:'))}</dt><dd class="form-no">${esc(formNo('daily'))}</dd></div><div><dt>${esc(t('Approved by'))}</dt><dd class="approved-name">${esc(String(report?.approved_by || '').trim() || '—')}</dd></div></dl></header><div class="lube-meta"><label><span>${esc(t('Shift'))}</span><select id="daily-shift">${dailyShiftOptions(report?.shift, reportShiftTimes)}</select></label><label><span>${esc(t("Technician's name"))}</span><input id="daily-tech" value="${esc(techName)}" readonly></label><label><span>${esc(t('Date'))}</span><input id="daily-date" type="date" value="${esc(reportDate)}" required></label></div><div class="sheet-scroll"><table class="lube-table"><thead><tr><th>${esc(t('Seq.'))}</th><th>${esc(t('Machine'))}</th><th>${esc(t('Maintenance Type'))}</th><th>${esc(t('Repair Actions'))}</th><th>${esc(t('Start Time'))}</th><th>${esc(t('End Time'))}</th><th>${esc(t('Downtime (hrs)'))}</th></tr></thead><tbody id="daily-rows">${items.map(dailyRow).join('')}</tbody></table></div><section class="daily-parts"><div class="lube-list-head"><h3>${esc(t('SPARE PARTS USED'))}</h3><button type="button" class="no-print" id="daily-add-part">${esc(t('Add part'))}</button></div><div class="sheet-scroll"><table class="lube-table"><thead><tr><th>${esc(t('No.'))}</th><th>${esc(t('Part'))}</th><th>${esc(t('Part No.'))}</th><th>${esc(t('Qty'))}</th></tr></thead><tbody id="daily-parts">${parts.map(dailyPartRow).join('')}</tbody></table></div></section><label class="daily-notes"><span>${esc(t('GENERAL NOTES'))}</span><div class="daily-note-box"><textarea id="daily-notes">${esc(report?.general_notes || '')}</textarea><b class="daily-tdt">${esc(t('TDT'))}: <span id="daily-total">0.00 ${esc(t('h'))}</span></b></div></label><section class="daily-photos no-print"><div class="lube-list-head"><h3>${esc(t('Photos'))}</h3><button type="button" id="daily-add-photo">${esc(t('Add photo'))}</button></div><p class="photo-hint">${esc(t('Each photo prints on a full A3 page.'))}</p><div class="photo-strip" id="daily-photo-strip"></div><input id="daily-photo-file" type="file" accept="image/*" multiple hidden></section><div class="lube-actions no-print"><button type="button" id="daily-add">${esc(t('Add row'))}</button>${returned ? `<button type="button" id="daily-resend">${esc(t('Resend the report'))}</button>` : ''}<button type="button" id="daily-print">${esc(t('Print'))}</button></div></form><div id="daily-photo-print"></div>`;
  const dailyHeaderDl = workspace.querySelector('#daily-form .lube-head dl');
  if (dailyHeaderDl) {
    const headerBox = document.createElement('div');
    headerBox.className = 'daily-document-box';
    headerBox.innerHTML = `<div class="daily-document-row"><span>${esc(t('Form No.:'))}</span><strong>${esc(formNo('daily') || 'DR')}</strong></div><div class="daily-document-row"><span>${esc(t('Approved by'))}</span><strong>${esc(String(report?.approved_by || '').trim() || '—')}</strong></div>`;
    dailyHeaderDl.replaceWith(headerBox);
  }
  workspace.querySelector('#daily-print')?.insertAdjacentHTML('beforebegin', `<button type="button" class="no-print" id="daily-export">${esc(t('Export PDF'))}</button>`);
  workspace.insertAdjacentHTML('beforeend', spareDataLists());
  dailyPhotosEditable = !locked;
  startDailyPhotos(report?.report_id || '', detail?.photos || []);
  if (locked) {
    document.querySelectorAll('#daily-form input, #daily-form select, #daily-form textarea, #daily-add, #daily-add-part, #daily-add-photo').forEach((node) => { node.disabled = true; });
    document.querySelectorAll('#daily-form button').forEach((button) => {
      if (!['daily-print', 'daily-export'].includes(button.id)) button.disabled = true;
    });
  }
  if (returned) {
    ['daily-shift', 'daily-date', 'daily-notes'].forEach((id) => {
      const node = document.getElementById(id);
      if (node) node.disabled = true;
    });
    document.querySelectorAll('#daily-parts input, #daily-add-part').forEach((node) => { node.disabled = true; });
  }
  document.querySelectorAll('#daily-rows tr').forEach(bindDailyRow);
  document.getElementById('daily-rows')?.addEventListener('change', (event) => {
    const wrap = event.target.closest('.time-12h');
    if (!wrap) return;
    const row = wrap.closest('tr');
    if (!row) return;
    syncTime12Wrap(wrap);
    setDowntimeDisplay(
      row.querySelector('[data-field="downtime"]'),
      dailyHours(row.querySelector('[data-field="start"]').value, row.querySelector('[data-field="end"]').value),
    );
    refreshDailyTotal();
  });
  refreshDailyTotal();
  document.getElementById('daily-date')?.addEventListener('change', (event) => {
    const found = ui.dailyId === 'new' ? null : dailyCache.find((row) => String(row.report_date).slice(0, 10) === event.target.value && row.status === 'Draft');
    if (found && found.report_id !== document.getElementById('daily-form')?.dataset.reportId) {
      ui.dailyId = found.report_id;
      drawDailyReport();
    }
  });
  const bindDailyList = () => {
    document.querySelectorAll('#daily-report-list [data-daily]').forEach((button) => button.addEventListener('click', () => {
      ui.dailyId = button.dataset.daily;
      ui.dailyReportDetail = true;
      drawDailyReport().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    }));
  };
  document.querySelectorAll('.daily-rejected [data-daily]').forEach((button) => button.addEventListener('click', () => {
    ui.dailyId = button.dataset.daily;
    ui.dailyReportDetail = true;
    drawDailyReport().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  }));
  document.getElementById('daily-report-back')?.addEventListener('click', () => {
    ui.dailyId = '';
    ui.dailyReportDetail = false;
    drawDailyReport().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  });
  document.getElementById('daily-filter')?.addEventListener('change', (event) => {
    ui.dailyFilter = event.target.value;
    const box = document.getElementById('daily-report-list');
    if (!box) return;
    box.innerHTML = dailyListHtml(visibleReports(), document.getElementById('daily-form')?.dataset.reportId || '', techName);
    bindDailyList();
  });
  const newReport = document.getElementById('daily-new');
  if (newReport) newReport.hidden = false;
  newReport?.addEventListener('click', () => {
    ui.dailyId = 'new';
    ui.dailyReportDetail = false;
    drawDailyReport();
  });
  bindDailyList();
  document.getElementById('daily-add')?.addEventListener('click', () => {
    const body = document.getElementById('daily-rows');
    body.insertAdjacentHTML('beforeend', dailyRow({}, body.children.length));
    bindDailyRow(body.lastElementChild);
  });
  document.getElementById('daily-resend')?.addEventListener('click', () => saveDailyReport(true));
  document.getElementById('daily-add-part')?.addEventListener('click', () => {
    const body = document.getElementById('daily-parts');
    body.insertAdjacentHTML('beforeend', dailyPartRow({}, body.children.length));
  });
  document.getElementById('daily-print')?.addEventListener('click', () => printDailyReportSheet());
  document.getElementById('daily-export')?.addEventListener('click', () => printDailyReportSheet(true));
  document.getElementById('daily-add-photo')?.addEventListener('click', () => document.getElementById('daily-photo-file')?.click());
  document.getElementById('daily-photo-file')?.addEventListener('change', (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    addDailyPhotos(files).catch((exception) => {
      showReportAlert(exception.message);
    });
  });
  document.getElementById('daily-form')?.addEventListener('submit', (event) => { event.preventDefault(); saveDailyReport(false); });
}

const ISO_DOCUMENTS = [
  ['daily', 'DAILY MAINTENANCE REPORT'],
  ['job_order', 'Maintenance Job Order'],
  ['lubrication', 'Oil and grease change log'],
  ['motor', 'Motor condition'],
  ['equipment_log', 'Equipment maintenance log'],
  ['annual_plan', 'Annual preventive maintenance plan'],
];

function stockAmount(value) {
  if (value === null || value === undefined || value === '') return '';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '';
  // Keep literal 0 (do not coerce to empty).
  return String(Math.round(amount * 1000) / 1000);
}

function hasStockBalance(part) {
  return part != null && part.stock_qty !== null && part.stock_qty !== undefined && part.stock_qty !== '';
}

function stockClass(part) {
  if (!hasStockBalance(part)) return '';
  const stock = Number(part.stock_qty);
  if (stock <= 0) return 'stock-out';
  if (part.critical_qty != null && part.critical_qty !== '' && stock <= Number(part.critical_qty)) return 'stock-critical';
  return '';
}

function isCriticalSpare(part) {
  if (!hasStockBalance(part) || part?.critical_qty == null || part?.critical_qty === '') return false;
  return Number(part.stock_qty) <= Number(part.critical_qty);
}

function spareEquipmentIds(form) {
  return String(form.querySelector('[name="equipment_ids"]')?.value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function spareEquipmentCategory(row) {
  return String(row?.equipment_type || row?.model || '').trim();
}

function spareEquipmentInCategory(row, category) {
  const cat = String(category || '').trim().toLocaleLowerCase('ar');
  if (!cat) return false;
  return String(row?.equipment_type || '').trim().toLocaleLowerCase('ar') === cat
    || String(row?.model || '').trim().toLocaleLowerCase('ar') === cat;
}

function spareEquipmentSearchMatch(row, query) {
  const needle = String(query || '').trim().toLocaleLowerCase('ar');
  if (!needle) return false;
  return [
    row?.equipment_id,
    row?.name,
    row?.equipment_type,
    row?.model,
  ].some((value) => String(value || '').toLocaleLowerCase('ar').includes(needle));
}

function setSpareEquipmentIds(form, ids) {
  const hidden = form.querySelector('[name="equipment_ids"]');
  if (!hidden) return;
  const unique = [];
  ids.forEach((id) => {
    const code = String(id || '').trim();
    if (code && !unique.includes(code)) unique.push(code);
  });
  hidden.value = unique.join(',');
}

function spareLinkHtml(ids) {
  const items = ids.map((id) => {
    const equipment = (store.equipment || []).find((row) => row.equipment_id === id);
    const category = spareEquipmentCategory(equipment);
    return `<li><b>${esc(id)}</b><span>${esc(equipment?.name || '')}${category ? ` · ${esc(category)}` : ''}</span><button type="button" data-remove-equipment="${esc(id)}">${esc(t('Remove'))}</button></li>`;
  }).join('');
  const categories = [...new Set(
    (store.equipment || [])
      .map((row) => spareEquipmentCategory(row))
      .filter(Boolean),
  )].sort((a, b) => a.localeCompare(b));
  const categoryOptions = categories.map((cat) => `<option value="${esc(cat)}">${esc(cat)}</option>`).join('');
  return `<ul class="spare-links">${items || `<li class="live-note">${esc(t('Choose the equipment for this part'))}</li>`}</ul>
    <label class="spare-equip-search-label">${esc(t('Search equipment'))}<input id="spare-equip-search" type="search" placeholder="${esc(t('Number, name, or category'))}" autocomplete="off"></label>
    <div id="spare-equip-results" class="spare-equip-results" hidden></div>
    <label>${esc(t('Link by Category'))}<select id="spare-add-category"><option value="">${esc(t('Select'))}</option>${categoryOptions}</select></label>
    <p class="live-note">${esc(t('Choosing a Category links this part to every machine in that Category.'))}</p>`;
}

function paintSpareEquipResults(form, query) {
  const box = form.querySelector('#spare-equip-results');
  if (!box) return;
  const linked = new Set(spareEquipmentIds(form));
  const needle = String(query || '').trim();
  if (!needle) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const rows = (store.equipment || [])
    .filter((row) => !linked.has(row.equipment_id) && spareEquipmentSearchMatch(row, needle))
    .sort((a, b) => String(a.equipment_id).localeCompare(String(b.equipment_id)))
    .slice(0, 40);
  if (!rows.length) {
    box.hidden = false;
    box.innerHTML = `<p class="live-note">${esc(t('No equipment match this search.'))}</p>`;
    return;
  }
  box.hidden = false;
  box.innerHTML = rows.map((row) => {
    const category = spareEquipmentCategory(row);
    return `<button type="button" class="spare-equip-hit" data-add-equipment="${esc(row.equipment_id)}"><b>${esc(row.equipment_id)}</b><span>${esc(row.name || '')}${category ? ` · ${esc(category)}` : ''}</span></button>`;
  }).join('');
  box.querySelectorAll('[data-add-equipment]').forEach((button) => {
    button.addEventListener('click', () => {
      setSpareEquipmentIds(form, [...spareEquipmentIds(form), button.dataset.addEquipment]);
      paintSpareEquipment(form);
    });
  });
}

function paintSpareEquipment(form) {
  const box = form.querySelector('#spare-equipment-box');
  if (!box) return;
  const keepSearch = document.activeElement?.id === 'spare-equip-search';
  const caret = keepSearch && typeof document.activeElement.selectionStart === 'number'
    ? document.activeElement.selectionStart
    : null;
  const previousQuery = form.querySelector('#spare-equip-search')?.value || '';
  box.innerHTML = spareLinkHtml(spareEquipmentIds(form));
  const search = box.querySelector('#spare-equip-search');
  if (search && previousQuery) search.value = previousQuery;
  search?.addEventListener('input', (event) => {
    paintSpareEquipResults(form, event.target.value);
  });
  box.querySelector('#spare-add-category')?.addEventListener('change', (event) => {
    const category = event.target.value;
    if (!category) return;
    const extra = (store.equipment || [])
      .filter((row) => spareEquipmentInCategory(row, category))
      .map((row) => row.equipment_id);
    setSpareEquipmentIds(form, [...spareEquipmentIds(form), ...extra]);
    paintSpareEquipment(form);
  });
  box.querySelectorAll('[data-remove-equipment]').forEach((button) => {
    button.addEventListener('click', () => {
      setSpareEquipmentIds(form, spareEquipmentIds(form).filter((id) => id !== button.dataset.removeEquipment));
      paintSpareEquipment(form);
    });
  });
  if (previousQuery) paintSpareEquipResults(form, previousQuery);
  if (keepSearch && search) {
    search.focus();
    const pos = caret == null ? search.value.length : Math.min(caret, search.value.length);
    search.setSelectionRange(pos, pos);
  }
}

function spareForm(part) {
  const ids = part?.equipment?.map((row) => row.equipment_id) || (ui.spareEquipment ? [ui.spareEquipment] : []);
  const stock = part?.stock_qty == null || part?.stock_qty === '' ? '' : stockAmount(part.stock_qty);
  const critical = part?.critical_qty == null || part?.critical_qty === '' ? '' : stockAmount(part.critical_qty);
  return `<aside class="panel detail"><h2>${esc(t(part ? 'Spare parts' : '+ Add part'))}</h2><form id="spare-form" class="live-form spare-form"><label>${esc(t('Part No.'))}<input name="part_number" required maxlength="100" value="${esc(part?.part_number || '')}"></label><label>${esc(t('Part name'))}<input name="name" required maxlength="200" value="${esc(part?.name || '')}"></label><label>${esc(t('Stock'))}<input name="stock_qty" type="number" step="0.001" value="${esc(stock)}"></label><p class="live-note">${esc(t('0 is a valid stock. Leave empty only when this part has no warehouse balance.'))}</p><p class="live-note">${esc(t('A daily report quantity reduces this balance when the part number matches.'))}</p><label>${esc(t('Critical balance'))}<input name="critical_qty" type="number" min="0" step="0.001" value="${esc(critical)}"></label><p class="live-note">${esc(t('Leave empty when this part has no critical balance.'))}</p><p class="live-note">${esc(t('The maintenance engineer is notified when the warehouse balance reaches this level.'))}</p><div class="spare-location-fields"><label>${esc(t('Shelf'))}<input name="shelf" maxlength="40" value="${esc(part?.shelf || '')}"></label><label>${esc(t('Column'))}<input name="column_code" maxlength="40" value="${esc(part?.column_code || '')}"></label></div><label>${esc(t('Unit'))}<input name="unit" maxlength="30" value="${esc(part?.unit || 'pcs')}"></label><input type="hidden" name="equipment_ids" value="${esc(ids.join(','))}"><div id="spare-equipment-box"></div><button class="detail-button primary" type="submit">${esc(t('Save'))}</button>${part ? `<button type="button" class="detail-button danger" data-delete="/spare-parts" data-delete-id="${esc(part.part_id)}" data-delete-note="Delete this spare part?">${esc(t('Delete'))}</button>` : ''}<p id="spare-error" class="form-error"></p></form></aside>`;
}

async function saveSparePart(event, partId) {
  event.preventDefault();
  const form = event.currentTarget;
  const error = document.getElementById('spare-error');
  const data = new FormData(form);
  // Read .value so stock 0 is kept (FormData/|| must not treat 0 as empty).
  const stockRaw = form.elements.namedItem('stock_qty')?.value;
  const stockText = String(stockRaw ?? '').trim().replace(',', '.');
  const stock = stockText === '' ? null : Number(stockText);
  if (stock !== null && !Number.isFinite(stock)) {
    if (error) error.textContent = t('Enter a warehouse balance');
    return;
  }
  const criticalRaw = form.elements.namedItem('critical_qty')?.value;
  const criticalText = String(criticalRaw ?? '').trim().replace(',', '.');
  const critical = criticalText === '' ? null : Number(criticalText);
  if (critical !== null && (!Number.isFinite(critical) || critical < 0)) {
    if (error) error.textContent = t('Enter a critical balance');
    return;
  }
  const equipmentIds = spareEquipmentIds(form);
  if (!equipmentIds.length) {
    if (error) error.textContent = t('Choose the equipment for this part');
    return;
  }
  const payload = {
    part_number: String(data.get('part_number') || '').trim(),
    name: String(data.get('name') || '').trim(),
    stock_qty: stock,
    critical_qty: critical,
    shelf: String(data.get('shelf') || '').trim() || null,
    column_code: String(data.get('column_code') || '').trim() || null,
    unit: String(data.get('unit') || '').trim() || 'pcs',
    equipment_ids: equipmentIds,
  };
  try {
    const saved = await apiRequest(partId ? `/spare-parts/${encodeURIComponent(partId)}` : '/spare-parts', {
      method: partId ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    });
    ui.mode = 'view';
    ui.rowKey = saved.part_id;
    toast(t('Saved.'));
    await drawSpareParts();
  } catch (exception) {
    if (error) error.textContent = t(exception.message);
  }
}

let sparePartsCache = [];

function spareSearchKey(value) {
  // Ignore spaces between letters/words so "pipe265" matches "Protection Pipe 265".
  return String(value || '')
    .toLocaleLowerCase('ar')
    .replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, '');
}

function sparePartMatches(part, query) {
  const needle = spareSearchKey(query);
  if (!needle) return true;
  const number = spareSearchKey(part?.part_number);
  const name = spareSearchKey(part?.name);
  return number.includes(needle) || name.includes(needle);
}

function paintSparePartsList(parts) {
  const keepSearchFocus = document.activeElement?.id === 'spare-search';
  const caret = keepSearchFocus && typeof document.activeElement.selectionStart === 'number'
    ? document.activeElement.selectionStart
    : null;
  if (!['All parts', 'Critical balance'].includes(ui.tab)) ui.tab = 'All parts';
  const matched = parts.filter((item) => sparePartMatches(item, ui.spareQuery));
  const criticalAll = matched.filter(isCriticalSpare)
    .slice()
    .sort((a, b) => Number(a.stock_qty) - Number(b.stock_qty) || String(a.part_number).localeCompare(String(b.part_number)));
  const filtered = ui.tab === 'Critical balance' ? criticalAll : matched;
  const selected = ui.mode === 'create' ? null : (filtered.find((item) => item.part_id === ui.rowKey) || filtered[0] || null);
  if (selected) ui.rowKey = selected.part_id;
  else if (ui.mode !== 'create') ui.rowKey = '';
  const tracked = matched.filter((item) => hasStockBalance(item)).length;
  const empty = matched.filter((item) => hasStockBalance(item) && Number(item.stock_qty) <= 0).length;
  const criticalCount = criticalAll.length;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Spare parts', String(matched.length), '□', 'blue', ui.spareQuery ? `${parts.length} ${t('total')}` : ''],
    ['With a balance', String(tracked), '▣', 'green', ''],
    ['Out of stock', String(empty), '×', 'red', ''],
    ['Critical balance', String(criticalCount), '!', 'orange', ''],
    ['Linked equipment', String(new Set(matched.flatMap((item) => (item.equipment || []).map((row) => row.equipment_id))).size), '⚙', 'orange', ''],
  ]);
  const equipmentOptions = [`<option value="">${esc(t('All equipment'))}</option>`].concat(
    (store.equipment || [])
      .slice()
      .sort((a, b) => String(a.equipment_id).localeCompare(String(b.equipment_id)))
      .map((item) => `<option value="${esc(item.equipment_id)}"${item.equipment_id === ui.spareEquipment ? ' selected' : ''}>${esc(item.equipment_id)} — ${esc(item.name)}</option>`),
  );
  const emptyMessage = ui.tab === 'Critical balance'
    ? (ui.spareQuery ? t('No critical spare parts match this search.') : t('No parts at critical balance.'))
    : (ui.spareQuery ? t('No spare parts match this search.') : t('No spare parts yet.'));
  const body = filtered.map((item) => {
    const machines = (item.equipment || []).map((row) => row.equipment_id).join(', ') || '—';
    const stock = hasStockBalance(item) ? stockAmount(item.stock_qty) : t('No warehouse balance');
    const tone = stockClass(item) || (isCriticalSpare(item) ? 'stock-critical' : '');
    const stockCell = tone ? `<span class="${tone}">${esc(stock)}</span>` : esc(stock);
    const critical = item.critical_qty == null ? '—' : stockAmount(item.critical_qty);
    const rowClass = [
      selected && selected.part_id === item.part_id ? 'selected' : '',
      isCriticalSpare(item) ? 'spare-critical-row' : '',
    ].filter(Boolean).join(' ');
    return `<tr data-row="${esc(item.part_id)}" class="${rowClass}">${cell(esc(item.part_number), true)}${cell(esc(item.name))}${cell(esc(item.shelf || '—'))}${cell(esc(item.column_code || '—'))}${cell(esc(machines))}${cell(stockCell)}${cell(esc(critical))}${cell(esc(item.unit || 'pcs'))}</tr>`;
  });
  const criticalBanner = criticalCount && ui.tab !== 'Critical balance'
    ? `<button type="button" class="spare-critical-banner" data-tab="Critical balance"><b>${esc(String(criticalCount))}</b> ${esc(t('parts at critical balance or below'))} — ${esc(t('Open critical list'))}</button>`
    : '';
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<section class="panel spare-board">${tabsHtml(['All parts', 'Critical balance'])}${criticalBanner}<div class="spare-toolbar"><label class="spare-filter spare-search">${esc(t('Search'))}<input id="spare-search" type="search" value="${esc(ui.spareQuery || '')}" placeholder="${esc(t('Part No. or part name'))}" autocomplete="off"></label><label class="spare-filter">${esc(t('Linked equipment'))}<select id="spare-equipment">${equipmentOptions.join('')}</select></label></div>${tableShell(['Part No.', 'Part name', 'Shelf', 'Column', 'Linked equipment', 'Stock', 'Critical balance', 'Unit'], body.length ? body : [`<tr><td colspan="8">${esc(emptyMessage)}</td></tr>`], shown(filtered.length, matched.length, 'parts'))}</section>${ui.mode === 'create' ? spareForm(null) : (selected ? spareForm(selected) : `<aside class="panel detail"><h2>${esc(t(ui.tab === 'Critical balance' ? 'Critical balance' : 'Spare parts'))}</h2><p class="live-note">${esc(emptyMessage)}</p></aside>`)}`;
  document.getElementById('spare-equipment')?.addEventListener('change', (event) => {
    ui.spareEquipment = event.target.value;
    ui.rowKey = '';
    ui.mode = 'view';
    drawSpareParts();
  });
  const search = document.getElementById('spare-search');
  search?.addEventListener('input', (event) => {
    ui.spareQuery = event.target.value;
    ui.rowKey = '';
    ui.mode = 'view';
    paintSparePartsList(sparePartsCache);
  });
  if (keepSearchFocus && search) {
    search.focus();
    const pos = caret == null ? search.value.length : Math.min(caret, search.value.length);
    search.setSelectionRange(pos, pos);
  }
  const form = document.getElementById('spare-form');
  if (form) {
    paintSpareEquipment(form);
    form.addEventListener('submit', (event) => saveSparePart(event, ui.mode === 'create' ? '' : (selected?.part_id || '')));
  }
  bindRows();
  bindDeletes();
}

function setSpareImportProgress(percent, phase) {
  const overlay = document.getElementById('spare-import-overlay');
  if (!overlay) return;
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const fill = overlay.querySelector('.spare-import-fill');
  const value = overlay.querySelector('.spare-import-pct');
  const label = overlay.querySelector('.spare-import-label');
  if (fill) fill.style.width = `${pct}%`;
  if (value) value.textContent = `${pct}%`;
  if (label) {
    const equipmentMode = ui.page === 'equipment';
    if (phase === 'done') {
      label.textContent = t(equipmentMode ? 'Updating equipment list…' : 'Saving spare part updates…');
    } else if (phase === 'processing') {
      label.textContent = t(equipmentMode ? 'Reading the file and adding equipment…' : 'Reading rows, fixing Arabic names, and updating stock…');
    } else {
      label.textContent = t(equipmentMode ? 'Uploading equipment file…' : 'Uploading stock PDF…');
    }
  }
}

function showSpareImportOverlay() {
  let overlay = document.getElementById('spare-import-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'spare-import-overlay';
    overlay.className = 'spare-import-overlay';
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-live', 'polite');
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `<div class="spare-import-card">
    <div class="spare-import-mark" aria-hidden="true">▤</div>
    <p class="spare-import-label">${esc(t('Reading the file…'))}</p>
    <p class="spare-import-detail">${esc(t(ui.page === 'equipment' ? 'The system reads equipment details from this file.' : 'The system reads material numbers, Arabic names, shelf, column, and final balance.'))}</p>
    <div class="spare-import-bar"><span class="spare-import-fill"></span></div>
    <b class="spare-import-pct">0%</b>
  </div>`;
  overlay.classList.remove('spare-import-report-mode');
  overlay.hidden = false;
  setSpareImportProgress(0, 'upload');
  const importBtn = document.getElementById('import-file-action');
  if (importBtn) importBtn.disabled = true;
}

function showSpareImportReport(result, filename) {
  let overlay = document.getElementById('spare-import-overlay');
  if (!overlay) return;
  const links = result?.category_links || {};
  const metrics = [
    ['Rows read', result?.rows],
    ['New materials', result?.created],
    ['Updated materials', result?.updated],
    ['Rows skipped', result?.skipped],
    ['Rows with shelf', result?.with_shelf],
    ['Rows with column', result?.with_column],
    ['Shelf values saved', result?.saved_with_shelf],
    ['Column values saved', result?.saved_with_column],
    ['Category matches', links?.matched_parts],
    ['Equipment in matched categories', links?.equipment_matched],
    ['New equipment links', links?.links_added],
  ];
  overlay.classList.add('spare-import-report-mode');
  overlay.innerHTML = `<section class="spare-import-report" role="dialog" aria-modal="true" aria-labelledby="spare-import-report-title">
    <div class="spare-import-report-head"><span class="spare-import-mark">✓</span><div><h2 id="spare-import-report-title">${esc(t('Stock import complete'))}</h2><p>${esc(filename || t('Stock PDF'))}</p></div></div>
    <p class="spare-import-report-note">${esc(t('Arabic names were normalized. Existing materials were matched by material number; new numbers were added.'))}</p>
    <div class="spare-import-report-grid">${metrics.map(([label, value]) => `<div><span>${esc(t(label))}</span><b>${esc(value == null ? '0' : Number(value).toLocaleString())}</b></div>`).join('')}</div>
    <p class="spare-import-report-foot">${esc(t('Parts are linked to equipment when their category is identified in the material data.'))}</p>
    <button class="primary spare-import-report-close" type="button">${esc(t('Done'))}</button>
  </section>`;
  overlay.hidden = false;
  overlay.querySelector('.spare-import-report-close')?.addEventListener('click', () => {
    overlay.hidden = true;
    overlay.classList.remove('spare-import-report-mode');
  });
  overlay.querySelector('.spare-import-report-close')?.focus();
}

function hideSpareImportOverlay() {
  const overlay = document.getElementById('spare-import-overlay');
  if (overlay) overlay.hidden = true;
  const importBtn = document.getElementById('import-file-action');
  if (importBtn) importBtn.disabled = false;
}

async function uploadSpareStockPdf(file) {
  if (!canMaintain()) return;
  if (!file || !/\.pdf$/i.test(file.name || '')) {
    toast(t('Upload a PDF file in the same form as ميكانيك.pdf.'));
    return;
  }
  const body = new FormData();
  body.append('file', file, file.name);
  showSpareImportOverlay();
  try {
    const upload = typeof apiUploadWithProgress === 'function'
      ? apiUploadWithProgress('/spare-parts/upload-stock-pdf', body, setSpareImportProgress)
      : apiRequest('/spare-parts/upload-stock-pdf', { method: 'POST', body });
    const result = await upload;
    setSpareImportProgress(100, 'done');
    await drawSpareParts();
    hideSpareImportOverlay();
    showSpareImportReport(result, file.name);
  } catch (exception) {
    hideSpareImportOverlay();
    toast(t(exception.message) || t('Could not import the stock PDF.'));
  }
}

function closeEquipmentImportReport() {
  document.getElementById('equipment-import-report')?.remove();
}

function showEquipmentImportReport(result) {
  const created = Number(result?.created) || 0;
  const rejected = Array.isArray(result?.rejected) ? result.rejected : [];
  const rejectedCount = Number(result?.rejected_count) || rejected.length;
  if (created > 0) {
    toast(t('Equipment PDF imported: {created} added successfully.').replace('{created}', String(created)));
  } else if (!rejectedCount) {
    toast(t('No equipment was added from this file.'));
  }
  if (!rejectedCount) return;
  if (created > 0) {
    screenNotice(
      t('{count} row(s) were not added — see details.').replace('{count}', String(rejectedCount)),
      'error',
    );
  } else {
    screenNotice(t('No equipment was added from this file.'), 'error');
  }
  closeEquipmentImportReport();
  const rows = rejected.slice(0, 200).map((item) => {
    const code = item.equipment_id || '—';
    const name = item.name || '—';
    const place = [item.plant_name, item.line_name].filter(Boolean).join(' / ') || '—';
    const reason = t(item.reason || 'Could not save this equipment row');
    return `<tr>
      <td><b>${esc(code)}</b></td>
      <td>${esc(name)}</td>
      <td>${esc(place)}</td>
      <td>${esc(reason)}</td>
    </tr>`;
  }).join('');
  const overlay = document.createElement('div');
  overlay.id = 'equipment-import-report';
  overlay.className = 'equipment-import-report';
  overlay.innerHTML = `<div class="equipment-import-card" role="dialog" aria-modal="true" aria-labelledby="equipment-import-title">
    <div class="equipment-import-head">
      <h2 id="equipment-import-title">${esc(t('Equipment import report'))}</h2>
      <button type="button" class="equipment-import-close" data-close-import-report aria-label="${esc(t('Close'))}">×</button>
    </div>
    <p class="equipment-import-summary">${esc(t('Equipment PDF imported: {created} added successfully.').replace('{created}', String(created)))}
      · ${esc(t('Not added'))}: <b>${esc(String(rejectedCount))}</b></p>
    <div class="equipment-import-table-wrap">
      <table class="equipment-import-table">
        <thead><tr>
          <th>${esc(t('Equipment code'))}</th>
          <th>${esc(t('Equipment Name'))}</th>
          <th>${esc(t('Location (Plant / Line)'))}</th>
          <th>${esc(t('Reason'))}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="equipment-import-actions">
      <button type="button" class="detail-button primary" data-close-import-report>${esc(t('Close'))}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || event.target.closest('[data-close-import-report]')) {
      closeEquipmentImportReport();
    }
  });
}

async function uploadEquipmentCatalogPdf(file) {
  if (!canMaintain()) return;
  if (!file || !/\.(xlsx|pdf)$/i.test(file.name || '')) {
    toast(t('Upload an Excel (.xlsx) file in the same form as Add Equipment.xlsx.'));
    return;
  }
  const body = new FormData();
  body.append('file', file, file.name);
  showSpareImportOverlay();
  try {
    const upload = typeof apiUploadWithProgress === 'function'
      ? apiUploadWithProgress('/equipment/upload-catalog', body, setSpareImportProgress)
      : apiRequest('/equipment/upload-catalog', { method: 'POST', body });
    const result = await upload;
    setSpareImportProgress(100, 'done');
    const [equipment, plants, lines, sections, pending] = await Promise.all([
      apiRequest('/equipment'),
      apiRequest('/plants'),
      apiRequest('/lines'),
      apiRequest('/sections'),
      canMaintain() ? apiRequest('/pending-equipment') : Promise.resolve(store.pending || []),
    ]);
    store.equipment = equipment;
    store.plants = plants;
    store.lines = lines;
    store.sections = sections;
    store.pending = pending;
    drawEquipment();
    hideSpareImportOverlay();
    showEquipmentImportReport(result || {});
  } catch (exception) {
    hideSpareImportOverlay();
    screenNotice(t(exception.message) || t('Could not import the equipment PDF.'), 'error');
  }
}

async function drawSpareParts() {
  const query = ui.spareEquipment ? `?equipment_id=${encodeURIComponent(ui.spareEquipment)}` : '';
  sparePartsCache = await apiRequest(`/spare-parts${query}`);
  paintSparePartsList(sparePartsCache);
}

let spareOrderImageUrls = [];
let spareOrderPartCatalog = null;

function spareOrderItemRow(sequence, item = null) {
  const id = item?.id ? ` data-item-id="${esc(item.id)}"` : '';
  const filename = item?.image_filename ? ` data-image-filename="${esc(item.image_filename)}"` : '';
  const image = item?.image_available ? `<img class="sawa-order-image" data-order-image="${esc(item.id)}" alt="${esc(item.image_filename || t('Image'))}"><small>${esc(item.image_filename || t('Image'))}</small>` : '';
  return `<tr class="spare-order-edit-row"${id}${filename}><td class="spare-order-seq">${sequence}</td><td><input class="sawa-description" maxlength="250" value="${esc(item?.description || '')}" placeholder="${esc(t('Description'))}"></td><td><input class="sawa-position" maxlength="80" value="${esc(item?.position || '')}" placeholder="POS."></td><td><input class="sawa-material" maxlength="100" value="${esc(item?.material_number || '')}" placeholder="${esc(t('Material number'))}"></td><td><input class="sawa-barcode" maxlength="120" value="${esc(item?.barcode || '')}" placeholder="${esc(t('Barcode'))}" title="${esc(t('Enter barcode to search by Part No.'))}"><small class="sawa-barcode-status" aria-live="polite"></small></td><td><input class="sawa-quantity" type="number" min="0.001" step="any" inputmode="decimal" value="${esc(item?.quantity ?? '')}" required></td><td>${image}<input class="sawa-image" type="file" accept="image/png,image/jpeg,image/webp" aria-label="${esc(t('Image'))}"><button class="detail-button danger sawa-remove-row" type="button" aria-label="${esc(t('Remove row'))}">×</button></td></tr>`;
}

async function lookupSpareOrderBarcode(input) {
  const barcode = input.value.trim();
  const row = input.closest('.spare-order-edit-row');
  if (!barcode || !row) return;
  const description = row.querySelector('.sawa-description');
  const status = row.querySelector('.sawa-barcode-status');
  try {
    status.textContent = t('Searching spare parts…');
    if (!spareOrderPartCatalog) spareOrderPartCatalog = await apiRequest('/spare-parts/catalog');
    if (input.value.trim() !== barcode) return;
    const key = barcode.trim().toLocaleUpperCase();
    const part = spareOrderPartCatalog.find((item) => String(item.part_number || '').trim().toLocaleUpperCase() === key);
    if (part) {
      status.className = 'sawa-barcode-status is-found';
      if (description && (row.dataset.barcodeEdited === 'true' || description.dataset.fromBarcode === 'true' || !description.value.trim())) {
        description.value = part.name || '';
        description.dataset.fromBarcode = 'true';
      }
      status.textContent = part.name ? t('Part found') : t('Part found; enter its description.');
    } else {
      status.className = 'sawa-barcode-status is-missing';
      status.textContent = t('Part number not found; enter the description manually.');
    }
    row.dataset.barcodeEdited = 'false';
  } catch (_) {
    status.className = 'sawa-barcode-status is-error';
    status.textContent = t('Could not search spare parts.');
  }
}

function spareOrderMachineSection(sequence, machine = null) {
  const id = machine?.id ? ` data-machine-id="${esc(machine.id)}"` : '';
  const items = machine?.items?.length ? machine.items : [null];
  return `<section class="sawa-order-machine-group"${id}><header><h3>${esc(t('Machine'))} ${sequence}</h3><button type="button" class="detail-button danger sawa-remove-machine">${esc(t('Remove machine'))}</button></header><div class="sawa-order-machine-fields"><label>${esc(t('Machine'))}<input class="sawa-machine-name" maxlength="180" value="${esc(machine?.machine || '')}" required></label><label>${esc(t('Serial No.'))}<input class="sawa-machine-serial" maxlength="100" value="${esc(machine?.serial_number || '')}" placeholder="${esc(t('Serial number'))}"></label></div><div class="sawa-order-table-wrap"><table class="data-table sawa-order-table"><thead><tr><th>${esc(t('No.'))}</th><th>${esc(t('Description'))}</th><th>POS.</th><th>${esc(t('Material number'))}</th><th>${esc(t('Barcode'))}</th><th>${esc(t('Qty.'))}</th><th>${esc(t('Image'))}</th></tr></thead><tbody class="sawa-order-lines">${items.map((item, index) => spareOrderItemRow(index + 1, item)).join('')}</tbody></table></div><button type="button" class="detail-button sawa-add-machine-item">${esc(t('Add item'))}</button></section>`;
}

function bindSpareOrderRows() {
  const groups = document.getElementById('sawa-order-machine-groups');
  if (!groups) return;
  const renumber = (group) => group.querySelectorAll('.spare-order-seq').forEach((cell, index) => { cell.textContent = String(index + 1); });
  const renumberGroups = () => groups.querySelectorAll('.sawa-order-machine-group').forEach((group, index) => {
    group.querySelector('h3').textContent = `${t('Machine')} ${index + 1}`;
    group.querySelector('.sawa-remove-machine').hidden = groups.children.length === 1;
  });
  document.getElementById('sawa-order-add-machine')?.addEventListener('click', () => {
    groups.insertAdjacentHTML('beforeend', spareOrderMachineSection(groups.children.length + 1));
    renumberGroups();
  });
  groups.addEventListener('click', (event) => {
    const group = event.target.closest('.sawa-order-machine-group');
    if (event.target.closest('.sawa-add-machine-item') && group) {
      const rows = group.querySelector('.sawa-order-lines');
      rows.insertAdjacentHTML('beforeend', spareOrderItemRow(rows.children.length + 1));
      renumber(group);
    } else if (event.target.closest('.sawa-remove-row') && group) {
      const rows = group.querySelector('.sawa-order-lines');
      if (rows.children.length > 1) event.target.closest('tr').remove();
      else if (event.target.closest('tr').dataset.itemId) {
        rows.innerHTML = spareOrderItemRow(1);
      } else event.target.closest('tr').querySelectorAll('input').forEach((input) => { input.value = ''; });
      renumber(group);
    } else if (event.target.closest('.sawa-remove-machine') && groups.children.length > 1) {
      group.remove();
      renumberGroups();
    }
  });
  groups.addEventListener('input', (event) => {
    const target = event.target;
    if (target.matches('.sawa-description')) {
      delete target.dataset.fromBarcode;
      return;
    }
    if (target.matches('.sawa-barcode')) {
      const row = target.closest('.spare-order-edit-row');
      const description = row.querySelector('.sawa-description');
      const status = row.querySelector('.sawa-barcode-status');
      target.removeAttribute('aria-invalid');
      row.dataset.barcodeEdited = 'true';
      status.className = 'sawa-barcode-status';
      status.textContent = '';
      delete status.dataset.duplicate;
      if (description.dataset.fromBarcode === 'true') {
        description.value = '';
        delete description.dataset.fromBarcode;
      }
    }
  });
  groups.addEventListener('focusout', (event) => {
    if (event.target.matches('.sawa-barcode')) lookupSpareOrderBarcode(event.target);
  });
  groups.addEventListener('keydown', (event) => {
    if (event.target.matches('.sawa-barcode') && event.key === 'Enter') {
      event.preventDefault();
      event.target.blur();
    }
  });
  renumberGroups();
}

function fileDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve(null);
    if (file.size > 4 * 1024 * 1024) return reject(new Error(t('Each item image must be 4 MB or smaller.')));
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(t('Could not read item image.')));
    reader.readAsDataURL(file);
  });
}

function validateSpareOrderBarcodeFields(form) {
  const firstByBarcode = new Map();
  const groups = [...form.querySelectorAll('.sawa-order-machine-group')];
  for (const group of groups) {
    group.querySelectorAll('.sawa-barcode').forEach((input) => {
      input.removeAttribute('aria-invalid');
      const status = input.closest('.spare-order-edit-row')?.querySelector('.sawa-barcode-status');
      if (status?.dataset.duplicate === 'true') {
        status.textContent = '';
        status.className = 'sawa-barcode-status';
        delete status.dataset.duplicate;
      }
    });
  }

  for (const [machineIndex, group] of groups.entries()) {
    const rows = [...group.querySelectorAll('.spare-order-edit-row')];
    for (const [itemIndex, row] of rows.entries()) {
      const input = row.querySelector('.sawa-barcode');
      const barcode = input.value.trim();
      if (!barcode) continue;
      const key = barcode.toLocaleUpperCase();
      const first = firstByBarcode.get(key);
      if (first) {
        for (const duplicate of [first, { input, machine: machineIndex + 1, item: itemIndex + 1 }]) {
          duplicate.input.setAttribute('aria-invalid', 'true');
          const status = duplicate.input.closest('.spare-order-edit-row')?.querySelector('.sawa-barcode-status');
          if (status) {
            status.className = 'sawa-barcode-status is-error';
            status.dataset.duplicate = 'true';
            status.textContent = `${t('Duplicate barcode')}: ${barcode} · ${t('Item')} ${duplicate.item} (${t('Machine')} ${duplicate.machine})`;
          }
        }
        return {
          row,
          message: `${t('Duplicate barcode')}: ${barcode}. ${t('First used at')} ${t('Machine')} ${first.machine}, ${t('Item')} ${first.item}; ${t('Repeated at')} ${t('Machine')} ${machineIndex + 1}, ${t('Item')} ${itemIndex + 1}.`,
        };
      }
      firstByBarcode.set(key, { input, machine: machineIndex + 1, item: itemIndex + 1 });
    }
  }
  return '';
}

function showDuplicateSpareOrderBarcodeNotice(issue) {
  screenNotice(issue.message, 'error');
  const notice = document.getElementById('screen-notice');
  if (!notice || !issue.row) return;
  notice.classList.add('has-action');
  const removeButton = document.createElement('button');
  removeButton.type = 'button';
  removeButton.className = 'screen-notice-action';
  removeButton.textContent = t('Delete duplicate item');
  removeButton.addEventListener('click', () => {
    const row = issue.row;
    const group = row.closest('.sawa-order-machine-group');
    if (!group || !row.isConnected) return;
    row.remove();
    group.querySelectorAll('.spare-order-seq').forEach((cell, index) => { cell.textContent = String(index + 1); });
    notice.classList.remove('has-action');
    screenNotice(t('Duplicate item removed.'), 'ok');
  }, { once: true });
  notice.append(removeButton);
}

function spareOrderFormHtml(order = null) {
  const machines = order?.machines?.length ? order.machines : [null];
  return `<form id="sawa-order-form" class="panel sawa-order-form"><div class="sawa-order-title"><div><h2>${esc(order ? t('Edit order') : t('Sawa pump spare parts order'))}</h2><p>${esc(t('Enter one order name, then add each machine and its spare parts.'))}</p></div><button type="button" class="detail-button" id="sawa-order-cancel">${esc(t('Cancel'))}</button></div><div class="sawa-order-order-name"><label>${esc(t('Order name'))}<input name="order_name" maxlength="180" value="${esc(order?.order_name || '')}" required></label></div><div id="sawa-order-machine-groups">${machines.map((machine, index) => spareOrderMachineSection(index + 1, machine)).join('')}</div><div class="sawa-order-actions"><button type="button" class="detail-button" id="sawa-order-add-machine">${esc(t('Add machine'))}</button><span>${esc(t('Each image can be up to 4 MB.'))}</span><button type="submit" class="detail-button primary" id="sawa-order-save">${esc(t(order ? 'Save changes' : 'Save order'))}</button></div><p class="form-error" id="sawa-order-error"></p></form>`;
}

function formatSpareOrderTimestamp(value) {
  if (!value) return '—';
  const raw = String(value);
  const date = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(raw) ? raw : `${raw}Z`);
  if (Number.isNaN(date.getTime())) return raw.replace('T', ' ').slice(0, 19);
  return new Intl.DateTimeFormat(document.documentElement.lang === 'ar' ? 'ar-IQ' : 'en-GB', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Baghdad',
  }).format(date);
}

async function exportSparePartsOrderPdf(order) {
  const printWindow = window.open('', '_blank');
  if (!printWindow) {
    toast(t('Allow pop-ups to export this order.'));
    return;
  }
  printWindow.document.write(`<title>${esc(order.order_name || order.order_id)}</title><body style="font:16px Arial;padding:30px">${esc(t('Preparing PDF…'))}</body>`);
  const machines = order.machines || [];
  const imageUrls = new Map();
  const images = machines.flatMap((machine) => machine.items || []).filter((item) => item.image_available);
  await Promise.all(images.map(async (item) => {
    try {
      const blob = await apiRequest(`/spare-parts-orders/${encodeURIComponent(order.order_id)}/items/${encodeURIComponent(item.id)}/image`, { blob: true });
      imageUrls.set(item.id, await fileDataUrl(blob));
    } catch (_) { /* Keep the image cell empty if a saved image is unavailable. */ }
  }));

  const machinePages = machines.map((machine, machineIndex) => {
    const itemRows = (machine.items || []).map((item, itemIndex) => `<tr><td class="number">${itemIndex + 1}</td><td>${esc(item.description)}</td><td>${esc(item.position || '—')}</td><td>${esc(item.material_number || '—')}</td><td>${esc(item.barcode || '—')}</td><td class="number">${esc(item.quantity)}</td><td class="image-cell">${imageUrls.has(item.id) ? `<div class="image-frame"><img src="${imageUrls.get(item.id)}" alt=""></div>` : '—'}</td></tr>`).join('');
    return `<section class="machine-page"><div class="machine-heading"><div><span>${esc(t('Machine'))} ${machineIndex + 1}</span><h2>${esc(machine.machine || '—')}</h2></div><div class="serial"><small>${esc(t('Serial No.'))}</small><b>${esc(machine.serial_number || '—')}</b></div></div><h3>${esc(t('Spare parts'))}</h3><table><thead><tr><th>${esc(t('No.'))}</th><th>${esc(t('Description'))}</th><th>POS.</th><th>${esc(t('Material number'))}</th><th>${esc(t('Barcode'))}</th><th>${esc(t('Qty.'))}</th><th>${esc(t('Image'))}</th></tr></thead><tbody>${itemRows}</tbody></table></section>`;
  }).join('');
  const rtl = document.documentElement.lang === 'ar';
  const logo = new URL('logo-rayan.png', location.href).href;
  printWindow.document.open();
  printWindow.document.write(`<!doctype html><html lang="${rtl ? 'ar' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><title>${esc(order.order_name || order.order_id)}</title><style>
    @page{size:A4 portrait;margin:0}*{box-sizing:border-box}body{margin:16mm;color:#183325;font:11pt Arial,'IBM Plex Sans Arabic',sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}.cover{display:flex;flex-direction:column;align-items:center;text-align:center;padding:2mm 4mm 9mm;margin-bottom:10mm;border-bottom:1px solid #d6e1d2}.logo{width:125px;max-height:68px;object-fit:contain;margin-bottom:4mm}.department{margin-top:3px;color:#607064;font-size:9pt}.cover-rule{width:34mm;height:2px;margin:5mm auto 0;background:#c8a72e}.cover h1{max-width:100%;margin:6mm 0 6mm;color:#183325;font-size:21pt;font-weight:800;line-height:1.2;overflow-wrap:anywhere}.cover-meta{width:100%;max-width:130mm;display:grid;grid-template-columns:1fr 1fr;gap:8mm;justify-items:center}.cover-meta>div{min-width:0;display:flex;flex-direction:column;align-items:center;gap:3px;padding:0 4mm;text-align:center}.cover-meta small{color:#68776a;font-size:8pt}.cover-meta b{color:#183325;font-size:10pt;overflow-wrap:anywhere}.order-no{margin-top:5mm;color:#667468;font-size:8pt}.machine-page{break-before:auto;page-break-before:auto}.machine-page+.machine-page{margin-top:9mm;padding-top:7mm;border-top:1px solid #d6e1d2}.machine-heading{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:8px;padding:11px 13px;border:1px solid #bfd3bf;border-inline-start:4px solid #c8a72e;border-radius:7px;background:#f5f8f2;break-after:avoid;page-break-after:avoid}.machine-heading span{font-size:9pt;color:#59705d}.machine-heading h2{margin:4px 0 0;color:#183325;font-size:15pt;overflow-wrap:anywhere}.serial{min-width:42mm;display:grid;gap:4px;padding:8px;border:1px solid #dbe4d7;background:white}.serial small{font-size:8pt;color:#68776a}.serial b{overflow-wrap:anywhere}.machine-page>h3{margin:8px 0 6px;color:#1e6d46;font-size:11pt;break-after:avoid;page-break-after:avoid}table{width:100%;border-collapse:collapse;table-layout:fixed}thead{display:table-header-group}tr{break-inside:avoid;page-break-inside:avoid}th,td{border:1px solid #cad7c7;padding:8px 6px;text-align:start;vertical-align:top;overflow-wrap:anywhere;word-break:normal}th{background:#eaf1e6;color:#203b2a;font-size:8pt}td{font-size:9pt;line-height:1.35}tbody tr:nth-child(even){background:#f8faf6}th:nth-child(1){width:6%}th:nth-child(2){width:22%}th:nth-child(3){width:10%}th:nth-child(4){width:14%}th:nth-child(5){width:13%}th:nth-child(6){width:8%}th:nth-child(7){width:27%}.number{text-align:center;white-space:nowrap}.image-cell{text-align:center;vertical-align:middle;overflow:hidden}.image-frame{width:100%;height:36mm;min-height:36mm;max-height:36mm;padding:2mm;display:flex;align-items:center;justify-content:center;overflow:hidden;border:1px solid #d6e1d2;border-radius:4px;background:#fff}.image-frame img{display:block;width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain}.machine-heading{break-inside:avoid}@media print{.machine-page{margin:0}}
  </style></head><body><section class="cover"><img class="logo" src="${logo}" alt="RAYAN"><div class="department">${esc(t('Mechanical Maintenance Department'))}</div><div class="cover-rule"></div><h1>${esc(order.order_name || t('Sawa pump spare parts order'))}</h1><div class="cover-meta"><div><small>${esc(t('Original date'))}</small><b>${esc(formatSpareOrderTimestamp(order.created_at))}</b></div><div><small>${esc(t('Prepared by engineer'))}</small><b>${esc(order.last_modified_by || order.created_by || '—')}</b></div></div><div class="order-no">${esc(order.order_id)}</div></section>${machinePages}</body></html>`);
  printWindow.document.close();
  const logoImage = printWindow.document.querySelector('.logo');
  if (logoImage && !logoImage.complete) await new Promise((resolve) => { logoImage.onload = resolve; logoImage.onerror = resolve; setTimeout(resolve, 1200); });
  setTimeout(() => { printWindow.focus(); printWindow.print(); }, 250);
}

async function saveSparePartsOrder(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const error = form.querySelector('#sawa-order-error');
  const save = form.querySelector('#sawa-order-save');
  const editing = ui.mode === 'edit';
  error.textContent = '';
  const machines = [];
  try {
    const duplicateBarcodeIssue = validateSpareOrderBarcodeFields(form);
    if (duplicateBarcodeIssue) {
      showDuplicateSpareOrderBarcodeNotice(duplicateBarcodeIssue);
      return;
    }
    for (const group of form.querySelectorAll('.sawa-order-machine-group')) {
      const machine = group.querySelector('.sawa-machine-name').value.trim();
      const serial_number = group.querySelector('.sawa-machine-serial').value.trim();
      if (!machine) throw new Error(t('Enter a machine name for each group.'));
      const items = [];
      for (const row of group.querySelectorAll('.spare-order-edit-row')) {
        const descriptionField = row.querySelector('.sawa-description');
        const barcodeField = row.querySelector('.sawa-barcode');
        if (barcodeField.value.trim() && (row.dataset.barcodeEdited === 'true' || !descriptionField.value.trim())) {
          await lookupSpareOrderBarcode(barcodeField);
        }
        const description = descriptionField.value.trim();
        const position = row.querySelector('.sawa-position').value.trim();
        const material = row.querySelector('.sawa-material').value.trim();
        const barcode = barcodeField.value.trim();
        const quantityText = row.querySelector('.sawa-quantity').value.trim();
        const file = row.querySelector('.sawa-image').files?.[0];
        if (![description, position, material, barcode, quantityText, file].some(Boolean)) continue;
        if (!description || !quantityText || !(Number(quantityText) > 0)) throw new Error(t('Enter a description and a quantity greater than zero for each item.'));
        items.push({ item_id: row.dataset.itemId ? Number(row.dataset.itemId) : null, sequence: items.length + 1, description, position: position || null, material_number: material || null, barcode: barcode || null, quantity: Number(quantityText), image_data: await fileDataUrl(file), image_filename: file?.name || row.dataset.imageFilename || null });
      }
      if (!items.length) throw new Error(t('Add at least one spare part for each machine.'));
      machines.push({ machine_id: group.dataset.machineId ? Number(group.dataset.machineId) : null, machine, serial_number, items });
    }
    save.disabled = true;
    const orderId = ui.spareOrderId;
    const saved = await apiRequest(editing ? `/spare-parts-orders/${encodeURIComponent(orderId)}` : '/spare-parts-orders', {
      method: editing ? 'PUT' : 'POST',
      body: JSON.stringify({ order_name: form.elements.namedItem('order_name').value.trim(), machines }),
    });
    ui.spareOrderId = saved.order_id;
    ui.mode = 'view';
    toast(`${t(editing ? 'Order updated' : 'Order saved')}: ${saved.order_id}`);
    await drawSparePartsOrders();
  } catch (exception) {
    error.textContent = t(exception.message || 'Could not save order.');
  } finally {
    if (save?.isConnected) save.disabled = false;
  }
}

async function drawSparePartsOrders() {
  if (!canMaintain()) return;
  const orders = await apiRequest('/spare-parts-orders');
  const selected = orders.find((order) => order.order_id === ui.spareOrderId) || null;
  if (!selected && ui.mode !== 'create' && orders.length) ui.spareOrderId = orders[0].order_id;
  const current = orders.find((order) => order.order_id === ui.spareOrderId) || null;
  document.getElementById('metric-grid').innerHTML = metrics([
    ['Total Orders', String(orders.length), '▤', 'blue', ''],
    ['Machines', String(orders.reduce((total, order) => total + (order.machines || []).length, 0)), '⚙', 'green', ''],
    ['Parts ordered', String(orders.reduce((total, order) => total + (order.items || []).length, 0)), '□', 'orange', ''],
  ]);
  const list = `<aside class="panel sawa-order-list"><h2>${esc(t('Orders'))}</h2>${orders.length ? orders.map((order) => `<button type="button" class="sawa-order-choice${order.order_id === ui.spareOrderId && ui.mode !== 'create' ? ' active' : ''}" data-sawa-order="${esc(order.order_id)}"><b>${esc(order.order_name || order.order_id)}</b><span>${esc((order.machines || []).map((machine) => machine.machine).join(' · ') || order.machine || '—')}</span><small>${esc(order.order_id)} · ${esc(fmtDate(String(order.created_at || '').slice(0, 10)))}</small></button>`).join('') : `<p class="live-note">${esc(t('No spare parts orders yet.'))}</p>`}</aside>`;
  let detail = `<section class="panel sawa-order-empty"><p>${esc(t('Choose an order to view its details, or create a new order.'))}</p></section>`;
  if (ui.mode === 'create') detail = spareOrderFormHtml();
  else if (ui.mode === 'edit' && current) detail = spareOrderFormHtml(current);
  else if (current) {
    const machineGroups = (current.machines || []).map((machine) => {
      const itemRows = machine.items.map((item, index) => `<tr><td>${index + 1}</td><td>${esc(item.description)}</td><td>${esc(item.position || '—')}</td><td>${esc(item.material_number || '—')}</td><td>${esc(item.barcode || '—')}</td><td>${esc(item.quantity)}</td><td>${item.image_available ? `<img class="sawa-order-image" data-order-image="${item.id}" alt="${esc(item.image_filename || t('Image'))}">` : '—'}</td></tr>`).join('');
      return `<section class="sawa-order-machine-view"><header><h3>${esc(t('Machine'))}: ${esc(machine.machine || '—')}</h3><span>${esc(t('Serial No.'))}: ${esc(machine.serial_number || '—')}</span></header><div class="sawa-order-table-wrap"><table class="data-table sawa-order-table"><thead><tr><th>${esc(t('No.'))}</th><th>${esc(t('Description'))}</th><th>POS.</th><th>${esc(t('Material number'))}</th><th>${esc(t('Barcode'))}</th><th>${esc(t('Qty.'))}</th><th>${esc(t('Image'))}</th></tr></thead><tbody>${itemRows}</tbody></table></div></section>`;
    }).join('');
    const historyRows = [{ changed_at: current.created_at, changed_by: current.created_by, action: t('Original creation') }, ...(current.change_history || []).map((change) => ({ changed_at: change.changed_at, changed_by: change.changed_by, action: t('Order updated') }))].map((entry) => `<tr><td>${esc(t(entry.action))}</td><td>${esc(formatSpareOrderTimestamp(entry.changed_at))}</td><td>${esc(entry.changed_by || '—')}</td></tr>`).join('');
    detail = `<section class="panel sawa-order-details"><header><div><h2>${esc(current.order_name || t('Sawa pump spare parts order'))}</h2><p>${esc(current.order_id)} · ${esc(t('Original date'))}: ${esc(formatSpareOrderTimestamp(current.created_at))} · ${esc(t('Created by'))}: ${esc(current.created_by)}</p></div><div class="sawa-order-detail-actions"><span class="status-pill">${esc(t(current.status))}</span><button type="button" class="detail-button" id="sawa-order-edit">${esc(t('Edit order'))}</button><button type="button" class="detail-button primary" id="sawa-order-export-pdf">${esc(t('Export PDF'))}</button></div></header>${machineGroups}<section class="sawa-order-history"><h3>${esc(t('Order history'))}</h3><div class="sawa-order-table-wrap"><table class="data-table sawa-order-table"><thead><tr><th>${esc(t('Event'))}</th><th>${esc(t('Date and time'))}</th><th>${esc(t('Engineer'))}</th></tr></thead><tbody>${historyRows}</tbody></table></div></section></section>`;
  }
  document.getElementById('workspace').className = 'workspace sawa-orders-layout';
  document.getElementById('workspace').innerHTML = `${list}${detail}`;
  document.querySelectorAll('[data-sawa-order]').forEach((button) => button.addEventListener('click', () => {
    ui.mode = 'view';
    ui.spareOrderId = button.dataset.sawaOrder;
    drawSparePartsOrders().catch((exception) => screenNotice(exception.message, 'error'));
  }));
  if (ui.mode === 'create') {
    bindSpareOrderRows();
    document.getElementById('sawa-order-form')?.addEventListener('submit', saveSparePartsOrder);
    document.getElementById('sawa-order-cancel')?.addEventListener('click', () => { ui.mode = 'view'; drawSparePartsOrders(); });
  }
  if (ui.mode === 'edit') {
    bindSpareOrderRows();
    document.getElementById('sawa-order-form')?.addEventListener('submit', saveSparePartsOrder);
    document.getElementById('sawa-order-cancel')?.addEventListener('click', () => { ui.mode = 'view'; drawSparePartsOrders(); });
  }
  document.getElementById('sawa-order-edit')?.addEventListener('click', () => { ui.mode = 'edit'; drawSparePartsOrders(); });
  document.getElementById('sawa-order-export-pdf')?.addEventListener('click', () => {
    const order = orders.find((row) => row.order_id === ui.spareOrderId);
    if (order) exportSparePartsOrderPdf(order).catch(() => toast(t('Could not export this order.')));
  });
  spareOrderImageUrls.forEach((url) => URL.revokeObjectURL(url));
  spareOrderImageUrls = [];
  const selectedOrder = orders.find((order) => order.order_id === ui.spareOrderId);
  await Promise.all([...document.querySelectorAll('[data-order-image]')].map(async (image) => {
    try {
      const blob = await apiRequest(`/spare-parts-orders/${encodeURIComponent(selectedOrder.order_id)}/items/${encodeURIComponent(image.dataset.orderImage)}/image`, { blob: true });
      const url = URL.createObjectURL(blob);
      spareOrderImageUrls.push(url);
      image.src = url;
    } catch (_) { image.alt = t('Image unavailable'); }
  }));
}

function drawIso() {
  document.getElementById('metric-grid').innerHTML = '';
  document.getElementById('workspace').className = 'workspace';
  document.getElementById('workspace').innerHTML = `<form id="iso-form" class="panel iso-form"><div class="iso-head"><span>${esc(t('Document'))}</span><span>${esc(t('Form No.:'))}</span></div>${ISO_DOCUMENTS.map(([key, label]) => `<label class="iso-row"><span>${esc(t(label))}</span><input name="${esc(key)}" maxlength="80" value="${esc(formNo(key))}" autocomplete="off" aria-label="${esc(t(label))}"></label>`).join('')}</form>`;
  document.getElementById('iso-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveIsoForms();
  });
}

function scheduleSaturday(value = '') {
  const date = value ? new Date(`${value}T00:00:00`) : new Date();
  date.setHours(0, 0, 0, 0);
  if (!value && (date.getDay() === 4 || date.getDay() === 5)) {
    date.setDate(date.getDate() + (6 - date.getDay()));
    return isoDate(date);
  }
  const offset = (date.getDay() + 1) % 7;
  date.setDate(date.getDate() - offset);
  return isoDate(date);
}

function scheduleDays(weekStart) {
  const monday = new Date(`${weekStart}T00:00:00`);
  return Array.from({ length: 6 }, (_, index) => {
    const day = new Date(monday);
    day.setDate(day.getDate() + index);
    return isoDate(day);
  });
}

async function drawWorkSchedule() {
  if (!ui.scheduleWeek) ui.scheduleWeek = scheduleSaturday();
  const weekStart = scheduleSaturday(ui.scheduleWeek);
  ui.scheduleWeek = weekStart;
  const days = scheduleDays(weekStart);
  const technicianMode = isTechnician();
  const currentTechId = getSavedUser()?.technician_id;
  const plants = (store.plants || []).filter((plant) => plant.active !== false);
  const currentTechnician = (store.technicians || []).find((item) => item.technician_id === currentTechId);
  const allowedPlantIds = (currentTechnician?.plant_ids || []).map(String);
  const visiblePlants = technicianMode && allowedPlantIds.length
    ? plants.filter((plant) => allowedPlantIds.includes(String(plant.plant_id)))
    : plants;
  if (!visiblePlants.some((plant) => String(plant.plant_id) === String(ui.schedulePlant))) {
    ui.schedulePlant = visiblePlants[0]?.plant_id || '';
  }
  const selectedPlantId = String(ui.schedulePlant || '');
  const selectedPlant = visiblePlants.find((plant) => String(plant.plant_id) === selectedPlantId);
  const technicians = (store.technicians || []).filter((item) => technicianMode
    ? item.technician_id === currentTechId
    : item.status !== 'Inactive');
  const plantTechnicians = technicians.filter((item) => {
    const plantIds = (item.plant_ids || []).map(String);
    return !plantIds.length || plantIds.includes(selectedPlantId);
  });
  const entries = selectedPlantId
    ? await apiRequest(`/work-schedule?week_start=${encodeURIComponent(weekStart)}&plant_id=${encodeURIComponent(selectedPlantId)}`)
    : [];
  const shiftTimeResult = selectedPlantId
    ? await apiRequest(`/work-schedule/shift-times?week_start=${encodeURIComponent(weekStart)}&plant_id=${encodeURIComponent(selectedPlantId)}`)
    : { shifts: {} };
  const shiftTimes = shiftTimeResult.shifts || {};
  const shiftKeys = ['Morning', 'Evening', 'Night', 'Morning12', 'Night12', 'Off'];
  const shiftNames = { Morning: 'Morning', Evening: 'Evening', Night: 'Night', Morning12: 'Morning 12h', Night12: 'Night 12h' };
  const savedShiftValue = { Morning: 'Morning (07:00 - 15:00)', Evening: 'Evening (15:00 - 23:00)', Night: 'Night (23:00 - 07:00)', Morning12: 'Morning 12h (07:00 - 19:00)', Night12: 'Night 12h (19:00 - 07:00)' };
  const shiftText = (key) => {
    if (key === 'Off') return t('Off');
    const times = shiftTimes[key] || {};
    return `${t(shiftNames[key])} (${times.start || '—'} - ${times.end || '—'})`;
  };
  const entryMap = new Map();
  const shiftVotesByTechnician = new Map();
  const legacyShiftNames = {
    Morning: 'Morning (07:00 - 15:00)',
    Evening: 'Evening (15:00 - 23:00)',
    Night: 'Night (23:00 - 07:00)',
  };
  entries.forEach((item) => {
    const rawShift = legacyShiftNames[item.shift] || item.shift;
    const key = rawShift.startsWith('Morning 12h') ? 'Morning12'
      : rawShift.startsWith('Night 12h') ? 'Night12'
        : rawShift.startsWith('Morning') ? 'Morning'
          : rawShift.startsWith('Evening') ? 'Evening'
            : rawShift.startsWith('Night') ? 'Night' : rawShift;
    const technicianId = String(item.technician_id);
    if (!shiftVotesByTechnician.has(technicianId)) shiftVotesByTechnician.set(technicianId, new Map());
    const votes = shiftVotesByTechnician.get(technicianId);
    votes.set(key, (votes.get(key) || 0) + 1);
  });
  shiftVotesByTechnician.forEach((votes, technicianId) => {
    const shift = [...votes.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
    if (!shift) return;
    if (!entryMap.has(shift)) entryMap.set(shift, new Set());
    entryMap.get(shift).add(technicianId);
  });
  const shifts = shiftKeys;
  const assignedTechnicians = (shift) => {
    const selected = entryMap.get(shift) || new Set();
    return (store.technicians || []).filter((technician) => selected.has(String(technician.technician_id)));
  };
  const selectShift = (shift) => {
    const selected = entryMap.get(shift) || new Set();
    const options = plantTechnicians.map((technician) => `<label><input type="checkbox" value="${esc(technician.technician_id)}" data-schedule-shift="${esc(shift)}" data-schedule-plant="${esc(selectedPlantId)}"${selected.has(String(technician.technician_id)) ? ' checked' : ''}><span>${esc(technician.name)}<small>${esc(technician.technician_id)}</small></span></label>`).join('');
    return `<div class="schedule-tech-list" aria-label="${esc(t(shift))}">${options || `<span class="schedule-no-tech">${esc(t('No active technicians found.'))}</span>`}</div>`;
  };
  const scheduleEditing = !technicianMode && Boolean(ui.scheduleEditing);
  const rosterRows = (editor) => shifts.map((shift) => {
    const assigned = assignedTechnicians(shift);
    if (editor) return `<tr><th scope="row">${esc(shiftText(shift))}</th><td>${esc(selectedPlant?.name || t('No plant selected'))}</td><td>${selectShift(savedShiftValue[shift] || shift)}</td></tr>`;
    if (technicianMode) {
      if (!assigned.some((item) => String(item.technician_id) === String(currentTechId))) return '';
      return `<tr><th scope="row">${esc(shiftText(shift))}</th><td>${esc(selectedPlant?.name || t('No plant selected'))}</td><td><span class="schedule-shift${shift === 'Off' ? ' off' : ''}">${esc(t('Assigned to you for the whole week'))}</span></td></tr>`;
    }
    return `<tr><th scope="row">${esc(shiftText(shift))}</th><td>${esc(selectedPlant?.name || t('No plant selected'))}</td><td><div class="schedule-roster-names">${assigned.map((item) => `<span>${esc(item.name)}</span>`).join('') || `<small>${esc(t('No technicians assigned'))}</small>`}</div></td></tr>`;
  }).join('');
  document.getElementById('metric-grid').innerHTML = '';
  document.getElementById('workspace').className = 'workspace schedule-workspace';
  const plantOptions = visiblePlants.map((plant) => `<option value="${esc(plant.plant_id)}"${String(plant.plant_id) === selectedPlantId ? ' selected' : ''}>${esc(plant.name)}</option>`).join('');
  const table = (editor) => `<div class="schedule-scroll"><table class="schedule-table"><thead><tr><th>${esc(t('Shift'))}</th><th>${esc(t('Plant'))}</th><th>${esc(t('Technicians'))}</th></tr></thead><tbody>${rosterRows(editor) || `<tr><td colspan="3" class="schedule-empty">${esc(t(technicianMode ? 'No schedule is linked to this account.' : 'No active technicians found.'))}</td></tr>`}</tbody></table></div>`;
  const timeFields = ['Morning', 'Evening', 'Night', 'Morning12', 'Night12'].map((shift) => {
    const values = shiftTimes[shift] || {};
    return `<label class="shift-time-row"><span>${esc(t(shiftNames[shift]))}<small>${esc(t('Shift duration'))}: ${esc(String(values.duration_hours ?? '—'))} ${esc(t('hours'))}</small></span><div><input type="time" data-shift-time-start="${shift}" value="${esc(values.start || '')}"${technicianMode ? ' readonly' : ''} aria-label="${esc(t(shiftNames[shift]))} ${esc(t('Start time'))}"><b>–</b><input type="time" data-shift-time-end="${shift}" value="${esc(values.end || '')}"${technicianMode ? ' readonly' : ''} aria-label="${esc(t(shiftNames[shift]))} ${esc(t('End time'))}"></div></label>`;
  }).join('');
  document.getElementById('workspace').innerHTML = `<section class="panel schedule-panel"><div class="schedule-toolbar"><label>${esc(t('Schedule week starts Saturday'))}<input id="schedule-week" type="date" value="${esc(weekStart)}"></label><label>${esc(t('Plant'))}<select id="schedule-plant"${scheduleEditing ? ' disabled' : ''}>${plantOptions || `<option value="">${esc(t('No plants available'))}</option>`}</select></label><p>${esc(fmtDate(days[0]))} – ${esc(fmtDate(days[days.length - 1]))} · ${esc(t('Seven-day period; Friday has no shift'))}</p></div>${technicianMode ? '' : `<div class="schedule-view-actions"><p>${esc(t('Weekly technician roster'))} · ${esc(selectedPlant?.name || '')}</p><button id="schedule-edit" class="detail-button primary" type="button">${esc(t(scheduleEditing ? 'Close editor' : 'Edit schedule'))}</button></div>`}${table(false)}${scheduleEditing ? `<section class="schedule-editor"><div class="schedule-editor-heading"><h3>${esc(t('Edit weekly shifts'))}</h3><p>${esc(t('Choose a plant, then select technicians once for each shift. Repeat for each plant; assignments stay active all week.'))}</p><button id="schedule-edit-cancel" class="detail-button" type="button">${esc(t('Cancel'))}</button></div>${table(true)}</section>` : ''}${technicianMode ? `<p class="live-note">${esc(t('Your weekly work schedule is shown here. Contact the engineer if it needs to change.'))}</p>` : `<p id="schedule-message" class="form-error" role="status"></p>`}</section><aside class="panel schedule-times-panel"><h2>${esc(t('Shift times'))}</h2><p>${esc(t('Set when each shift starts and ends. This optional setting stays active for this plant until changed.'))}</p><div class="shift-time-list">${timeFields}</div>${technicianMode ? '' : `<button id="save-shift-times" class="detail-button primary" type="button">${esc(t('Save shift times'))}</button>`}<small>${esc(t('Overnight shifts can end on the next day.'))}</small><p id="shift-time-message" class="form-error" role="status"></p></aside>`;
  const primaryAction = document.getElementById('primary-action');
  if (canMaintain()) {
    primaryAction.hidden = !scheduleEditing;
    primaryAction.textContent = t('Save schedule');
  }
  document.getElementById('schedule-edit')?.addEventListener('click', () => {
    ui.scheduleEditing = !ui.scheduleEditing;
    drawWorkSchedule();
  });
  document.getElementById('schedule-edit-cancel')?.addEventListener('click', () => {
    ui.scheduleEditing = false;
    drawWorkSchedule();
  });
  document.getElementById('schedule-week')?.addEventListener('change', (event) => {
    ui.scheduleWeek = scheduleSaturday(event.currentTarget.value);
    drawWorkSchedule().catch((error) => screenNotice(error.message, 'error'));
  });
  document.getElementById('schedule-plant')?.addEventListener('change', (event) => {
    ui.schedulePlant = event.currentTarget.value;
    drawWorkSchedule().catch((error) => screenNotice(error.message, 'error'));
  });
  document.getElementById('save-shift-times')?.addEventListener('click', async () => {
    const shifts = {};
    ['Morning', 'Evening', 'Night', 'Morning12', 'Night12'].forEach((shift) => {
      shifts[shift] = {
        start: document.querySelector(`[data-shift-time-start="${shift}"]`)?.value,
        end: document.querySelector(`[data-shift-time-end="${shift}"]`)?.value,
      };
    });
    const message = document.getElementById('shift-time-message');
    try {
      await apiRequest('/work-schedule/shift-times', { method: 'PUT', body: JSON.stringify({ week_start: weekStart, plant_id: selectedPlantId, shifts }) });
      toast(t('Shift times saved.'));
      await drawWorkSchedule();
    } catch (error) {
      if (message) message.textContent = error.message;
    }
  });
  if (!technicianMode) {
    document.querySelectorAll('[data-schedule-shift]').forEach((field) => field.addEventListener('change', () => {
      if (!field.checked) return;
      document.querySelectorAll('[data-schedule-shift]:checked').forEach((other) => {
        if (other !== field && other.value === field.value) other.checked = false;
      });
    }));
  }
}

async function saveWorkSchedule() {
  if (!canMaintain()) return;
  const weekStart = ui.scheduleWeek || scheduleSaturday();
  const plantId = String(ui.schedulePlant || '');
  if (!plantId) {
    screenNotice(t('Select a plant before saving the schedule.'), 'error');
    return;
  }
  const entries = [];
  const assignedByTechnician = new Map();
  let hasDuplicateAssignment = false;
  document.querySelectorAll('[data-schedule-shift]:checked').forEach((field) => {
    if (assignedByTechnician.has(field.value)) {
      hasDuplicateAssignment = true;
      return;
    }
    assignedByTechnician.set(field.value, field.dataset.scheduleShift);
    entries.push({ technician_id: field.value, work_date: weekStart, shift: field.dataset.scheduleShift });
  });
  if (hasDuplicateAssignment) {
    screenNotice(t('A technician can only be assigned to one shift per week.'), 'error');
    return;
  }
  try {
    await apiRequest('/work-schedule', { method: 'PUT', body: JSON.stringify({ week_start: weekStart, plant_id: plantId, entries }) });
    ui.scheduleEditing = false;
    toast(t('Work schedule saved.'));
    await drawWorkSchedule();
  } catch (error) {
    screenNotice(error.message, 'error');
  }
}

async function saveIsoForms() {
  const form = document.getElementById('iso-form');
  if (!form || !canMaintain()) return;
  const forms = {};
  [...form.elements].forEach((field) => {
    if (field.name) forms[field.name] = field.value.trim();
  });
  try {
    isoForms = await apiRequest('/form-numbers', { method: 'PUT', body: JSON.stringify({ forms }) });
    toast(t('Saved.'));
    drawIso();
  } catch (error) {
    toast(error.message);
  }
}

async function draw(page) {
  if (page === 'dashboard') await drawDashboard();
  else if (page === 'work-orders') await drawWorkOrders();
  else if (page === 'pm-schedule') await drawPlans();
  else if (page === 'work-schedule') await drawWorkSchedule();
  else if (page === 'plants') drawPlants();
  else if (page === 'new-equipment' || page === 'equipment') drawEquipment();
  else if (page === 'sop') await drawSops();
  else if (page === 'lubrication') await drawLubrication();
  else if (page === 'motor-condition') await drawMotorCondition();
  else if (page === 'daily-reports') await drawDailyReport();
  else if (page === 'iso') drawIso();
  else if (page === 'spare-parts') await drawSpareParts();
  else if (page === 'orders') await drawSparePartsOrders();
  else drawRecords();
}

async function paint(page) {
  const token = ++paintToken;
  ui.page = page;
  setHeader(page);
  document.getElementById('metric-grid').innerHTML = metrics([['Loading', '…', '◷', 'blue', '']]);
  const workspace = document.getElementById('workspace');
  workspace.hidden = false;
  workspace.className = 'workspace';
  workspace.innerHTML = `<section class="panel"><p class="live-note">${esc(t('Loading live records…'))}</p></section>`;
  try {
    if (page === 'machine-records' && canMaintain()) {
      await apiRequest('/machine-records/reconcile-approved-daily-reports', { method: 'POST' });
      if (store) store.records = await apiRequest('/machine-records');
    }
    if (!store) await loadStore();
    if (token !== paintToken) return;
    await draw(page);
    startLiveSync();
  } catch (error) {
    if (token !== paintToken) return;
    document.getElementById('workspace').innerHTML = `<section class="panel"><p class="live-note">${esc(error.message)}</p></section>`;
  }
}

const liveSync = {
  timer: 0,
  busy: false,
  started: false,
  orderMark: null,
  dispatchMark: null,
  noticeMark: null,
};

function liveSyncEditing() {
  if (ui.mode === 'create' || ui.mode === 'job') return true;
  if (ui.page === 'daily-reports' || ui.page === 'lubrication' || ui.page === 'motor-condition') return true;
  if (ui.page === 'pm-schedule' && (document.getElementById('annual-rows') || document.querySelector('.week-day'))) return true;
  if (ui.page === 'iso' || ui.page === 'spare-parts' || ui.page === 'work-schedule' || ui.page === 'orders') return true;
  return false;
}

function ordersLiveMark(orders) {
  return (orders || [])
    .map((order) => {
      const reply = typeof myResponse === 'function' ? (myResponse(order) || '') : '';
      const people = (order.assigned_technician_ids || []).join(',');
      return `${order.work_order_id}:${order.status || ''}:${reply}:${people}`;
    })
    .sort()
    .join('|');
}

function noticesLiveMark(rows) {
  return (rows || [])
    .filter((row) => !row.is_read)
    .map((row) => String(row.id))
    .sort()
    .join('|');
}

function showLivePhoneNotice(title, body, workOrderId = '', pmDispatchId = '') {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const text = String(body || '').slice(0, 180);
    if (window.cmmsPush?.playTone) window.cmmsPush.playTone();
    const options = {
      body: text,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      lang: 'ar',
      dir: 'rtl',
      data: { url: '/index.html#work-orders', workOrderId: workOrderId || null, pmDispatchId: pmDispatchId || null },
      tag: `cmms-live-${Date.now()}`,
      renotify: true,
      silent: false,
      requireInteraction: true,
      vibrate: [180, 80, 180, 80, 280],
      timestamp: Date.now(),
    };
    if (workOrderId || pmDispatchId) options.actions = [
      { action: 'accept-work-order', title: 'قبول الأمر' },
      { action: 'reject-work-order', title: 'رفض الأمر' },
    ];
    if (navigator.serviceWorker?.ready) {
      navigator.serviceWorker.ready.then((registration) => {
        registration.showNotification(title, options);
      }).catch(() => {
        new Notification(title, options);
      });
      return;
    }
    new Notification(title, options);
  } catch (_) { }
}

function announceLiveWorkOrders(orders, previousMark) {
  if (!previousMark) return;
  const known = new Set(String(previousMark).split('|').map((part) => part.split(':')[0]).filter(Boolean));
  const fresh = (orders || []).filter((order) => order.work_order_id && !known.has(order.work_order_id));
  if (!fresh.length) {
    screenNotice(t('Work orders were updated.'), 'ok');
    return;
  }
  const first = fresh[0];
  const title = fresh.length === 1
    ? `${t('New work order')}: ${first.work_order_number || t('Pending acceptance')}`
    : `${fresh.length} ${t('new work orders')}`;
  const detail = first.problem_description || first.work_description || equipmentText(first) || '';
  screenNotice(detail ? `${title} — ${detail}` : title, 'ok');
  showLivePhoneNotice(title, detail || t('Open Work Orders'), first.work_order_id);
}

async function pollLiveUpdates(force) {
  if (!getSavedUser?.() || liveSync.busy) return;
  if (!force && document.hidden) return;
  liveSync.busy = true;
  try {
    const [orders, notices, dispatches] = await Promise.all([
      apiRequest('/work-orders'),
      apiRequest('/notifications').catch(() => []),
      ui.page === 'work-orders' && (canMaintain() || isTechnician()) ? apiRequest('/preventive-dispatches').catch(() => []) : Promise.resolve([]),
    ]);
    const orderMark = ordersLiveMark(orders);
    const dispatchMark = (dispatches || []).map((item) => `${item.id}:${item.status}:${(item.technician_ids || []).join(',')}`).sort().join('|');
    const noticeMark = noticesLiveMark(notices);
    const firstPass = liveSync.orderMark == null;
    const ordersChanged = !firstPass && orderMark !== liveSync.orderMark;
    const dispatchesChanged = ui.page === 'work-orders' && liveSync.dispatchMark != null && dispatchMark !== liveSync.dispatchMark;
    const noticesChanged = !firstPass && noticeMark !== liveSync.noticeMark;
    const previousOrders = liveSync.orderMark;
    liveSync.orderMark = orderMark;
    liveSync.dispatchMark = dispatchMark;
    liveSync.noticeMark = noticeMark;
    if (store) store.orders = orders;
    if (firstPass) {
      const weeklyReminder = (notices || []).find((row) => row.kind === 'work_schedule_reminder' && !row.is_read);
      if (weeklyReminder) screenNotice(`${t(weeklyReminder.title || 'Work schedule reminder')} — ${t(weeklyReminder.message || 'Please set the technician shifts for the week starting Saturday.')}`, 'ok');
      return;
    }
    if (ordersChanged) {
      announceLiveWorkOrders(orders, previousOrders);
    }
    if ((ordersChanged || dispatchesChanged) && ui.page === 'work-orders' && !liveSyncEditing()) drawWorkOrders();
    if (noticesChanged) {
      const newest = (notices || []).find((row) => !row.is_read);
      if (newest) {
        screenNotice(`${t(newest.title || 'New notice')}${newest.message ? ` — ${t(newest.message)}` : ''}`, 'ok');
        const actionableOrder = newest.kind === 'work_order' && newest.title === 'Work Order Assigned' ? newest.related_id : '';
        const actionableDispatch = newest.kind === 'pm_dispatch' && newest.title === 'Preventive maintenance work order' ? newest.related_id : '';
        showLivePhoneNotice(t(newest.title || 'New notice'), t(newest.message || ''), actionableOrder || '', actionableDispatch || '');
      }
    }
  } catch (_) {
    // Keep the page usable when the network blips.
  } finally {
    liveSync.busy = false;
  }
}

function startLiveSync() {
  if (liveSync.started) return;
  liveSync.started = true;
  const tick = () => { pollLiveUpdates(false); };
  liveSync.timer = window.setInterval(tick, 10000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollLiveUpdates(true);
  });
  window.addEventListener('focus', () => { pollLiveUpdates(true); });
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'cmms-push') pollLiveUpdates(true);
    });
  }
  pollLiveUpdates(true);
}

async function handleWorkOrderNotificationAction(workOrderId, decision) {
  if (!workOrderId || !['Accepted', 'Rejected'].includes(decision) || !isTechnician()) return;
  try {
    await apiRequest(`/work-orders/${encodeURIComponent(workOrderId)}/respond`, {
      method: 'POST', body: JSON.stringify({ decision }),
    });
    const url = new URL(window.location.href);
    url.searchParams.delete('workOrderAction');
    url.searchParams.delete('workOrderId');
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    ui.rowKey = workOrderId;
    ui.mode = decision === 'Accepted' ? 'job' : 'view';
    store = null;
    toast(decision === 'Accepted' ? 'Work order accepted. Enter the repair action, then submit it.' : 'Work order rejected.');
    await paint('work-orders');
  } catch (error) {
    toast(t(error.message || 'Unable to respond to the work order'));
    await paint('work-orders');
  }
}

async function handlePreventiveNotificationAction(dispatchId, decision) {
  if (!dispatchId || !['Accepted', 'Rejected'].includes(decision) || !isTechnician()) return;
  try {
    const result = await apiRequest(`/preventive-dispatches/${encodeURIComponent(dispatchId)}/respond`, {
      method: 'POST', body: JSON.stringify({ decision }),
    });
    const url = new URL(window.location.href);
    url.searchParams.delete('dispatchAction');
    url.searchParams.delete('dispatchId');
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    store = null;
    ui.pmDispatchId = '';
    if (decision === 'Accepted' && result.work_order_id) {
      ui.rowKey = result.work_order_id;
      ui.mode = 'job';
      toast(t('Preventive work order accepted. Enter the repair action, then submit it.'));
    } else {
      ui.mode = 'view';
      toast(decision === 'Rejected' ? t('Work order rejected.') : t('Unable to respond to the work order'));
    }
    await paint('work-orders');
  } catch (error) {
    toast(t(error.message || 'Unable to respond to the work order'));
    await paint('work-orders');
  }
}

function openCreate() {
  if (isTechnician()) {
    toast(t('Equipment is available in view-only mode for technicians.'));
    return;
  } else if (!canMaintain()) {
    toast(t('Only a maintenance engineer can add this record.'));
    return;
  }
  ui.mode = 'create';
  draw(ui.page);
}

document.getElementById('primary-action').addEventListener('click', (event) => {
  if (!document.body.dataset.livePage) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (ui.page === 'machine-records') exportRecords();
  else if (ui.page === 'work-schedule' && canMaintain()) saveWorkSchedule();
  else if (ui.page === 'dashboard') (document.getElementById('plant-menu-toggle') || document.querySelector('[data-filter="plant"]'))?.focus();
  else if (ui.page === 'pm-schedule' && isTechnician()) return;
  else if (ui.page === 'pm-schedule' && document.querySelector('.week-day')) saveWeekTasks();
  else if (ui.page === 'pm-schedule' && document.getElementById('annual-rows')) saveAnnualPlan();
  else if (ui.page === 'pm-schedule') return;
  else if (ui.page === 'lubrication') saveLubrication();
  else if (ui.page === 'motor-condition') saveMotorCondition();
  else if (ui.page === 'daily-reports') saveDailyReport(true);
  else if (ui.page === 'iso') saveIsoForms();
  else openCreate();
}, true);

document.getElementById('draft-action')?.addEventListener('click', (event) => {
  if (ui.page !== 'daily-reports') return;
  event.preventDefault();
  saveDailyReport(false);
});

document.getElementById('import-file-action')?.addEventListener('click', (event) => {
  if (!canMaintain()) return;
  event.preventDefault();
  if (ui.page === 'spare-parts') document.getElementById('spare-upload-file')?.click();
  else if (ui.page === 'equipment') document.getElementById('equipment-upload-file')?.click();
});

document.getElementById('spare-upload-file')?.addEventListener('change', async (event) => {
  if (ui.page !== 'spare-parts' || !canMaintain()) return;
  const input = event.currentTarget;
  const file = input.files?.[0];
  input.value = '';
  if (file) await uploadSpareStockPdf(file);
});

document.getElementById('equipment-upload-file')?.addEventListener('change', async (event) => {
  if (ui.page !== 'equipment' || !canMaintain()) return;
  const input = event.currentTarget;
  const file = input.files?.[0];
  input.value = '';
  if (file) await uploadEquipmentCatalogPdf(file);
});

render = function liveRender(page) {
  if (page === 'users' || page === 'user') {
    document.body.dataset.livePage = '';
    shellRender(page);
    return;
  }
  if (page === 'daily-reports' && !isTechnician()) {
    location.href = 'daily-reports.html';
    return;
  }
  let name = LIVE_PAGES.has(page) ? page : 'dashboard';
  const lubricationPages = ['lubrication', 'work-orders', 'sop', 'motor-condition', 'equipment', 'work-schedule'];
  const maintenancePages = ['daily-reports', 'work-orders', 'pm-schedule', 'sop', 'equipment', 'work-schedule'];
  const openReports = name === 'new-equipment' && canMaintain();
  if (isLubricationTechnician()) {
    if (!lubricationPages.includes(name)) name = 'lubrication';
  } else if (getSavedUser()?.role === 'TECHNICIAN') {
    if (!maintenancePages.includes(name)) name = 'work-orders';
  } else if (name === 'motor-condition' && !canSeeMotor()) {
    name = 'dashboard';
  } else if (name === 'new-equipment' || name === 'equipment') {
    name = canMaintain() || isTechnician() ? 'equipment' : 'dashboard';
  } else if (name === 'iso' && !canMaintain()) {
    name = 'dashboard';
  } else if (name === 'spare-parts' && !canMaintain()) {
    name = 'dashboard';
  } else if (name === 'orders' && !canMaintain()) {
    name = 'dashboard';
  }
  if (name !== ui.page) {
    ui.tab = openReports ? 'From reports' : DEFAULT_TAB[name];
    ui.rowKey = '';
    ui.mode = 'view';
  }
  document.body.dataset.livePage = name;
  paint(name);
};

const boot = location.hash.slice(1);
render(boot === 'users' || boot === 'user' || boot === 'daily-reports' || LIVE_PAGES.has(boot) ? boot : 'dashboard');
const notificationParams = new URLSearchParams(location.search);
const notificationDecision = notificationParams.get('workOrderAction');
const notificationOrderId = notificationParams.get('workOrderId');
const dispatchDecision = notificationParams.get('dispatchAction');
const dispatchId = notificationParams.get('dispatchId');
if (notificationDecision && notificationOrderId) {
  window.setTimeout(() => handleWorkOrderNotificationAction(notificationOrderId, notificationDecision), 0);
}
if (dispatchDecision && dispatchId) {
  window.setTimeout(() => handlePreventiveNotificationAction(dispatchId, dispatchDecision), 0);
}
document.addEventListener('cmms-language', () => {
  captureAnnual();
  if (document.body.dataset.livePage) paint(ui.page);
  else if (location.hash === '#user' && typeof renderMyAccount === 'function') renderMyAccount();
  else if (location.hash === '#users' && typeof renderUsers === 'function') renderUsers();
});
