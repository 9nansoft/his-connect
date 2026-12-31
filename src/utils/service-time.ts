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
