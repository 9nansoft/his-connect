'use strict';

const TOKEN_KEY = 'service-time-token';
const PAGE_SIZE = 100;
const GOOD_TOTAL_MINUTES = 90;
const REPORT_COLUMNS = ['screen_wait', 'doctor_wait', 'doctor', 'lab', 'xray', 'drug'];
const OUTCOME = {
  success: 'สำเร็จ', partial: 'สำเร็จบางส่วน', failed: 'ไม่สำเร็จ', empty: 'ไม่มีข้อมูล',
  running: 'กำลังส่ง', interrupted: 'หยุดกลางคัน'
};
const $ = (id) => document.getElementById(id);
const state = {
  info: null, days: [], checked: new Set(), date: null,
  preview: null, issue: '', page: 0, sending: false, stop: false
};

// สร้าง element ด้วย textContent เสมอ เพราะข้อความมาจากฐาน HIS และส่วนกลาง
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const thaiDate = (date) => new Date(date + 'T00:00:00')
  .toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

// แสดงเฉพาะเวลา ถ้าเป็นคนละวันกับวันรับบริการให้แสดงวันที่ด้วย
const clock = (value) => {
  if (!value) return '-';
  const [date, time = ''] = String(value).split(' ');
  return (date === state.date ? '' : date + ' ') + time.slice(0, 5);
};

async function api(path, options = {}) {
  const response = await fetch('api/' + path, {
    method: options.body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + (sessionStorage.getItem(TOKEN_KEY) || ''),
      ...(options.body && { 'Content-Type': 'application/json' })
    },
    body: options.body && JSON.stringify(options.body)
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== 'login') showLogin(data.message);
  if (!response.ok) throw new Error(data.message || 'เกิดข้อผิดพลาด (' + response.status + ')');
  return data;
}

function showLogin(message = '') {
  sessionStorage.removeItem(TOKEN_KEY);
  $('app').hidden = true;
  $('login').hidden = false;
  $('login-error').textContent = message;
  $('password').focus();
}

async function start() {
  if (!sessionStorage.getItem(TOKEN_KEY)) return showLogin();
  try {
    state.info = await api('info');
  } catch (error) {
    return showLogin(error.message);
  }
  $('login').hidden = true;
  $('app').hidden = false;
  $('hospcode').textContent = 'รหัสสถานพยาบาล ' + state.info.hospcode;
  if (!state.info.sendEnabled) {
    showNotice('ปิดการส่งไว้ด้วย SEND_SERVICE_TIME=false จึงดูข้อมูลได้อย่างเดียว');
  }
  const day = (offset) => {
    const date = new Date(state.info.today + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  };
  $('from').max = $('to').max = state.info.today;
  $('from').value = day(-14);
  $('to').value = day(-1);
  await loadDays();
}

function showNotice(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

async function loadDays() {
  try {
    const data = await api('days?' + new URLSearchParams({ from: $('from').value, to: $('to').value }));
    state.days = data.days;
    const dates = new Set(data.days.map((day) => day.date));
    state.checked = new Set([...state.checked].filter((date) => dates.has(date)));
    if (!data.historyAvailable) {
      showNotice('เก็บประวัติการส่งไม่ได้ (SQLite ใช้งานไม่ได้) แต่ยังส่งข้อมูลได้');
    }
    renderDays();
  } catch (error) {
    $('progress').textContent = error.message;
  }
}

function renderDays() {
  $('days').replaceChildren(...state.days.map(({ date, run }) => {
    const check = el('input', { type: 'checkbox', checked: state.checked.has(date), disabled: state.sending });
    check.setAttribute('aria-label', 'เลือก ' + thaiDate(date));
    check.onchange = () => {
      if (check.checked) state.checked.add(date); else state.checked.delete(date);
      renderSelection();
    };
    const open = el('button', { type: 'button', className: 'link', textContent: thaiDate(date) });
    open.onclick = () => openDay(date);
    const outcome = run
      ? el('span', { className: run.outcome, textContent: OUTCOME[run.outcome] })
      : el('span', { className: 'muted', textContent: 'ไม่มีประวัติ' });
    const row = el('tr', { className: date === state.date ? 'selected' : '' },
      el('td', {}, check),
      el('td', { className: 'nowrap' }, open),
      el('td', {}, outcome, run ? el('div', { className: 'muted nowrap', textContent: run.started_at.slice(0, 16) }) : ''),
      el('td', { className: 'num', textContent: run && run.total != null ? run.sent + '/' + run.total : '-' }),
      el('td', { className: 'num', textContent: run && run.rejected != null ? run.rejected : '-' }));
    return row;
  }));
  renderSelection();
}

function renderSelection() {
  const count = state.checked.size;
  $('check-all').checked = count > 0 && count === state.days.length;
  $('check-all').indeterminate = count > 0 && count < state.days.length;
  $('check-all').disabled = state.sending;
  $('send').textContent = 'ส่งวันที่เลือก' + (count ? ' (' + count + ' วัน)' : '');
  $('send').disabled = !count || state.sending || !state.info.sendEnabled;
  $('stop').hidden = !state.sending;
}

async function openDay(date) {
  state.date = date;
  state.preview = null;
  $('detail').hidden = false;
  $('preview').hidden = true;
  $('preview-status').textContent = '';
  $('load-preview').disabled = false;
  $('detail-title').textContent = thaiDate(date);
  $('runs').replaceChildren();
  renderDays();
  await loadRuns(date);
}

async function loadRuns(date) {
  let nodes;
  try {
    const { runs } = await api('runs?date=' + date);
    nodes = runs.length ? runs.map(renderRun) : [el('p', { className: 'muted', textContent: 'ยังไม่มีประวัติการส่งในเครื่องนี้' })];
  } catch (error) {
    nodes = [el('p', { className: 'error', textContent: error.message })];
  }
  if (state.date === date) $('runs').replaceChildren(...nodes);
}

function renderRun(run) {
  const source = run.source === 'web' ? 'ส่งจากหน้าเว็บ' + (run.client_ip ? ' (' + run.client_ip + ')' : '') : 'ส่งอัตโนมัติ';
  const node = el('div', { className: 'run' },
    el('p', {},
      el('strong', { className: run.outcome, textContent: OUTCOME[run.outcome] }),
      ' ' + run.started_at + ' ' + source));
  if (run.total) {
    let text = 'ส่ง ' + run.sent + ' จาก ' + run.total + ' visit';
    if (run.sent) text += run.replied ? ', ถูกปฏิเสธ ' + run.rejected : ', ส่วนกลางไม่ได้ตอบผลราย visit';
    node.append(el('p', { textContent: text }));
  }
  if (run.message) node.append(el('p', { className: 'error', textContent: run.message }));
  if (run.rejected_rows.length) {
    node.append(el('details', {},
      el('summary', { textContent: 'visit ที่ถูกปฏิเสธ' }),
      el('ul', {}, ...run.rejected_rows.map((row) => el('li', { textContent: row.vn + ': ' + row.message })))));
  }
  return node;
}

async function loadPreview() {
  const date = state.date;
  $('load-preview').disabled = true;
  $('preview').hidden = true;
  $('preview-status').textContent = 'กำลังดึงข้อมูลจาก HIS…';
  try {
    const preview = await api('preview?date=' + date);
    if (state.date !== date) return;
    Object.assign(state, { preview, issue: '', page: 0 });
    $('preview-status').textContent = preview.total
      ? preview.total + ' visit ข้อควรตรวจเป็นคำเตือน ไม่ได้ห้ามส่ง'
      : 'ไม่พบ visit ของวันนี้ใน HIS';
    $('preview').hidden = !preview.total;
    renderReport();
    renderPreview();
  } catch (error) {
    if (state.date === date) $('preview-status').textContent = error.message;
  } finally {
    if (state.date === date) $('load-preview').disabled = false;
  }
}

function renderReport() {
  const { all, clinics } = state.preview.report;
  const minutes = (value) => value == null ? '-' : value.toFixed(1);
  const row = (name, { visits, average }, className = '') => {
    const total = average.total == null ? '-' : el('span', {
      className: 'pill ' + (average.total <= GOOD_TOTAL_MINUTES ? 'good' : 'slow'), textContent: minutes(average.total)
    });
    return el('tr', { className },
      el('td', { textContent: name }),
      el('td', { className: 'num', textContent: visits.toLocaleString('th-TH') }),
      ...REPORT_COLUMNS.map((column) => el('td', { className: 'num', textContent: minutes(average[column]) })),
      el('td', { className: 'num' }, total));
  };
  $('report').replaceChildren(
    row('ทุกห้องตรวจ', all, 'summary'),
    ...clinics.map((clinic) => row([clinic.clinic_code, clinic.clinic_name].filter(Boolean).join(' ') || 'ไม่ระบุ', clinic)));
}

function renderPreview() {
  const { preview, issue } = state;
  const labels = state.info.issueLabels;
  const filter = (code, text) => {
    const button = el('button', { type: 'button', textContent: text });
    button.setAttribute('aria-pressed', String(issue === code));
    button.onclick = () => { Object.assign(state, { issue: code, page: 0 }); renderPreview(); };
    return button;
  };
  $('issues').replaceChildren(
    filter('', 'ทั้งหมด ' + preview.total),
    ...Object.entries(preview.issues).sort((a, b) => b[1] - a[1])
      .map(([code, count]) => filter(code, labels[code] + ' ' + count)));

  const visits = issue ? preview.visits.filter((visit) => visit.issues.includes(issue)) : preview.visits;
  const pages = Math.max(1, Math.ceil(visits.length / PAGE_SIZE));
  $('visits').replaceChildren(...visits.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE).map((visit) =>
    el('tr', {},
      el('td', { className: 'nowrap', textContent: visit.vn }),
      el('td', { textContent: [visit.clinic_code, visit.clinic_name].filter(Boolean).join(' ') || '-' }),
      el('td', { className: 'nowrap', textContent: clock(visit.time_regis) }),
      el('td', { className: 'nowrap', textContent: clock(visit.time_finished) }),
      el('td', { className: 'nowrap' }, ...visit.stages.map((stage) =>
        el('div', { textContent: (stage.stage_code || '?') + ' ' + clock(stage.time_start) + ' – ' + clock(stage.time_end) }))),
      el('td', {}, el('ul', {}, ...visit.issues.map((code) => el('li', { textContent: labels[code] })))))));
  $('page').textContent = 'หน้า ' + (state.page + 1) + ' จาก ' + pages;
  $('prev').disabled = state.page === 0;
  $('next').disabled = state.page >= pages - 1;
}

function confirmSend(dates) {
  const range = dates.length === 1 ? thaiDate(dates[0]) : dates.length + ' วัน (' + thaiDate(dates[0]) + ' ถึง ' + thaiDate(dates[dates.length - 1]) + ')';
  const lines = ['วันที่รับบริการ: ' + range];
  if (dates.length === 1 && state.preview && state.preview.date === dates[0]) lines.push('จำนวน ' + state.preview.total + ' visit');
  if (dates.includes(state.info.today)) lines.push('วันนี้ยังให้บริการไม่จบ ข้อมูลอาจไม่ครบ');
  lines.push('ข้อมูลที่เคยส่งแล้วจะถูกส่งซ้ำ');
  $('confirm-text').replaceChildren(...lines.map((line) => el('div', { textContent: line })));
  $('confirm').showModal();
  return new Promise((resolve) => {
    $('confirm').onclose = () => resolve($('confirm').returnValue === 'yes');
  });
}

async function sendSelected() {
  const dates = [...state.checked].sort();
  $('confirm').returnValue = '';
  if (!await confirmSend(dates)) return;

  Object.assign(state, { sending: true, stop: false });
  $('stop').disabled = false;
  renderDays();
  let message = '';
  let done = 0;
  let partial = 0;
  for (const date of dates) {
    $('progress').textContent = 'กำลังส่ง ' + thaiDate(date) + ' (' + (done + 1) + '/' + dates.length + ') กรุณาเปิดหน้านี้ไว้';
    let result;
    try {
      result = await api('send', { body: { date } });
    } catch (error) {
      result = { outcome: 'failed', message: error.message };
    }
    // หยุดเมื่อไม่สำเร็จ เพราะวันถัดไปมักติดสาเหตุเดียวกัน
    if (result.outcome === 'failed' || result.outcome === 'running') {
      message = 'หยุดที่ ' + thaiDate(date) + ': ' + (result.message || OUTCOME[result.outcome]);
      break;
    }
    done += 1;
    if (result.outcome === 'partial') partial += 1;
    state.checked.delete(date);
    if (state.stop) break;
    if (!$('app').hidden) await loadDays();
  }
  state.sending = false;
  $('progress').textContent = 'ดำเนินการแล้ว ' + done + ' จาก ' + dates.length + ' วัน '
    + (partial ? 'สำเร็จบางส่วน ' + partial + ' วัน ควรดูรายละเอียดแล้วส่งซ้ำ ' : '') + message;
  if ($('app').hidden) return;
  await loadDays();
  if (state.date) await loadRuns(state.date);
}

$('login-form').onsubmit = async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  try {
    const { token } = await api('login', { body: { password: $('password').value } });
    sessionStorage.setItem(TOKEN_KEY, token);
    $('password').value = '';
    await start();
  } catch (error) {
    $('login-error').textContent = error.message;
  }
};
$('logout').onclick = () => showLogin();
$('range').onsubmit = (event) => { event.preventDefault(); $('progress').textContent = ''; loadDays(); };
$('check-all').onchange = () => {
  state.checked = new Set($('check-all').checked ? state.days.map((day) => day.date) : []);
  renderDays();
};
$('send').onclick = sendSelected;
$('stop').onclick = () => { state.stop = true; $('stop').disabled = true; };
$('confirm-yes').onclick = () => $('confirm').close('yes');
$('confirm-no').onclick = () => $('confirm').close('no');
$('load-preview').onclick = loadPreview;
$('prev').onclick = () => { state.page -= 1; renderPreview(); };
$('next').onclick = () => { state.page += 1; renderPreview(); };
window.addEventListener('beforeunload', (event) => { if (state.sending) event.preventDefault(); });
start();
