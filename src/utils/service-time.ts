import dayjs from './dayjs';

/**
 * ค่าคงที่และการตรวจข้อมูล service time ตามเอกสาร "การพัฒนาลดรอคอย" ของ MOPH
 */
export const isHosxpV4Pg = (process.env.HIS_PROVIDER || '').trim().toLowerCase() === 'hosxpv4'
  && (process.env.HIS_DB_CLIENT || '').trim().toLowerCase() === 'pg';

const SERVICE_TYPES = ['1', '2', '5', '99'];
const CLINIC_TYPES = ['G', 'E', 'O', 'S', 'P', 'V', 'N'];
const TRIAGE_LEVELS = ['1', '2', '3', '4', '5', 'N'];
const STAGE_CODES = ['SCR', 'PE', 'OBSV', 'LAB', 'XRAY', 'PATHO', 'CYTO', 'NEXIT', 'CONS', 'DRUG', 'CASH', 'OTHER'];

export const ISSUE_LABELS: Record<string, string> = {
  time_regis: 'ไม่มีเวลาลงทะเบียน',
  time_finished: 'ไม่มีเวลาสิ้นสุดบริการ',
  finished_before_regis: 'เวลาสิ้นสุดบริการอยู่ก่อนเวลาลงทะเบียน',
  finished_before_stage: 'เวลาสิ้นสุดบริการอยู่ก่อนเวลาสิ้นสุดของบางขั้นตอน',
  clinic_code: 'ไม่มีรหัสห้องตรวจ',
  clinic_type: 'ประเภทห้องตรวจไม่ตรงเอกสาร',
  service_type: 'ประเภทการรับบริการไม่ตรงเอกสาร',
  triage_level: 'ไม่มีระดับ triage หรือไม่ตรงเอกสาร',
  no_stage: 'ไม่มีเวลาของขั้นตอนใดเลย',
  stage_code: 'รหัสขั้นตอนไม่ตรงเอกสาร',
  stage_clinic: 'ขั้นตอนไม่มีรหัสหรือประเภทห้องตรวจ',
  stage_start: 'ขั้นตอนไม่มีเวลาเริ่ม',
  stage_end: 'ขั้นตอนไม่มีเวลาสิ้นสุด',
  stage_order: 'ขั้นตอนสิ้นสุดก่อนเริ่ม',
  diag_type: 'ไม่มีประเภทการวินิจฉัย (diagtype)',
  diagcode_type: 'ไม่มีชนิดรหัสวินิจฉัย (diagcode_type)'
};

const has = (list: string[], value: any) => list.includes(String(value ?? ''));

/** คืนรหัสปัญหาของ visit (ไม่ซ้ำ) ใช้เตือนเท่านั้น ไม่ได้ห้ามส่ง */
export function checkVisit(visit: any): string[] {
  const issues = new Set<string>();
  const stages: any[] = visit.opd_visit_timestamp || [];

  if (!visit.time_regis || visit.time_regis === 'Invalid Date') issues.add('time_regis');
  if (!visit.time_finished) {
    issues.add('time_finished');
  } else {
    if (visit.time_regis && visit.time_finished < visit.time_regis) issues.add('finished_before_regis');
    if (stages.some((stage) => stage.time_end && stage.time_end > visit.time_finished)) issues.add('finished_before_stage');
  }
  if (!visit.clinic_code) issues.add('clinic_code');
  if (!has(CLINIC_TYPES, visit.clinic_type)) issues.add('clinic_type');
  if (!has(SERVICE_TYPES, visit.service_type)) issues.add('service_type');
  if (!has(TRIAGE_LEVELS, visit.triage_level)) issues.add('triage_level');

  if (stages.length === 0) issues.add('no_stage');
  for (const stage of stages) {
    if (!has(STAGE_CODES, stage.stage_code)) issues.add('stage_code');
    if (!stage.clinic_code || !has(CLINIC_TYPES, stage.clinic_type)) issues.add('stage_clinic');
    if (!stage.time_start) issues.add('stage_start');
    if (!stage.time_end) issues.add('stage_end');
    if (stage.time_start && stage.time_end && stage.time_end < stage.time_start) issues.add('stage_order');
  }

  for (const diag of visit.diagnosis_opd || []) {
    if (!diag.diagtype) issues.add('diag_type');
    if (!diag.diagcode_type) issues.add('diagcode_type');
  }
  return [...issues];
}

export const WAITING_COLUMNS = ['screen_wait', 'doctor_wait', 'doctor', 'lab', 'xray', 'drug', 'total'] as const;
type WaitingColumn = typeof WAITING_COLUMNS[number];
type WaitingMinutes = Record<WaitingColumn, number | null>;

const toMinutes = (value: any): number | null => {
  const time = value ? dayjs(value).valueOf() : NaN;
  return Number.isNaN(time) ? null : time / 60000;
};

const elapsed = (start: number | null, end: number | null): number | null =>
  start === null || end === null || end < start ? null : end - start;

/** นาทีรวมของขั้นตอนเดียวกันใน visit ช่วงที่ซ้อนกัน (เช่น lab หลายใบ) นับครั้งเดียว ไม่นับช่วงที่ไม่มีเวลาเริ่มหรือสิ้นสุด */
function stageMinutes(stages: any[], stageCode: string): number | null {
  const spans = stages
    .filter((stage) => stage.stage_code === stageCode)
    .map((stage) => [toMinutes(stage.time_start), toMinutes(stage.time_end)])
    .filter(([start, end]) => elapsed(start, end) !== null)
    .sort((a: any, b: any) => a[0] - b[0]) as [number, number][];
  if (spans.length === 0) return null;
  let total = 0;
  let coveredUntil = -Infinity;
  for (const [start, end] of spans) {
    total += Math.max(0, end - Math.max(start, coveredUntil));
    coveredUntil = Math.max(coveredUntil, end);
  }
  return total;
}

/** เวลารอคอยของ 1 visit เป็นนาที (null = ไม่มีเวลาให้คำนวณ) */
export function waitingMinutes(visit: any): WaitingMinutes {
  const stages: any[] = visit.opd_visit_timestamp || [];
  const firstStart = (stageCode: string) => stages
    .filter((stage) => stage.stage_code === stageCode)
    .map((stage) => toMinutes(stage.time_start))
    .filter((time) => time !== null)
    .sort((a: any, b: any) => a - b)[0] ?? null;

  const regis = toMinutes(visit.time_regis);
  const screen = firstStart('SCR');
  const doctor = firstStart('PE');
  return {
    screen_wait: elapsed(regis, screen),
    // ไม่ได้คัดกรองก่อนพบแพทย์ นับจากเวลาลงทะเบียน
    doctor_wait: elapsed(screen, doctor) ?? elapsed(regis, doctor),
    doctor: stageMinutes(stages, 'PE'),
    lab: stageMinutes(stages, 'LAB'),
    xray: stageMinutes(stages, 'XRAY'),
    drug: stageMinutes(stages, 'DRUG'),
    total: elapsed(regis, toMinutes(visit.time_finished))
  };
}

/** ค่าเฉลี่ยแยกตามห้องตรวจ เรียงตามเวลารวมจากน้อยไปมาก แต่ละช่องเฉลี่ยเฉพาะ visit ที่มีเวลานั้น */
export function summarizeWaiting(visits: any[]) {
  const groups = new Map<string, any[]>();
  for (const visit of visits) {
    const code = visit.clinic_code || '';
    groups.set(code, [...(groups.get(code) || []), visit]);
  }
  const summarize = (items: any[]) => {
    const rows = items.map(waitingMinutes);
    const average = {} as WaitingMinutes;
    for (const column of WAITING_COLUMNS) {
      const values = rows.map((row) => row[column]).filter((value) => value !== null) as number[];
      average[column] = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    }
    return { visits: items.length, average };
  };
  const clinics = [...groups.entries()]
    .map(([clinic_code, items]) => ({ clinic_code, clinic_name: items[0].clinic_name || null, ...summarize(items) }))
    .sort((a, b) => (a.average.total ?? Infinity) - (b.average.total ?? Infinity) || b.visits - a.visits);
  return { all: summarize(visits), clinics };
}
