import dayjs from '../utils/dayjs';
import { Knex } from 'knex';
import axios from 'axios';
import { toLowerColumnName, gzip } from '../utils/utils';
import { getNReferToken } from '../middleware/authenticate';
import { sendingError } from '../middleware/moph-refer';
import { finishServiceTimeRun, startServiceTimeRun } from '../plugins/cache-db';
import { isHosxpV4Pg } from '../utils/service-time';

import hisModel from './../routes/his/hismodel';
const dbConnection = require('../plugins/db');
let db: Knex = dbConnection('HIS');

export const isSendTimeService: boolean = process.env.SEND_SERVICE_TIME?.trim().toLowerCase() !== 'false';

let token: string;
const sendUrl = process.env.NREFER_API_URL || 'https://nrefer.moph.go.th/api/his';

export const opdTimeService = async (date: any = null) => {
  if (!isSendTimeService) {
    console.log(dayjs().format('HH:mm:ss'), 'opdTimeService is disabled by SEND_SERVICE_TIME=false');
    return { status: 200 };
  }
  date = date || dayjs().subtract(25, 'hours').format('YYYY-MM-DD');
  // HOSxP v4 (PostgreSQL): แจ้งผลล้มเหลวตามจริงและเก็บประวัติ ส่วน HIS อื่นยังทำงานแบบเดิม
  if (isHosxpV4Pg) {
    return sendServiceTime(date, 'auto');
  }
  return opdVisit(date);
}

interface SendProgress {
  total: number;      // visit ทั้งหมดของวันนั้น
  sent: number;       // visit ใน chunk ที่ส่วนกลางรับแล้ว
  responses: any[];   // response ของแต่ละ chunk
}

/**
 * ส่ง service time ของ 1 วันพร้อมเก็บประวัติ (HOSxP v4 PostgreSQL)
 * outcome: success | partial | failed | empty | running (มีการส่งวันเดียวกันค้างอยู่)
 */
export const sendServiceTime = async (date: string, source: 'auto' | 'web', clientIp: string = '') => {
  const run = await startServiceTimeRun(date, source, clientIp);
  if (run.busy) {
    return { status: 409, outcome: 'running', message: 'กำลังส่งข้อมูลของวันนี้อยู่' };
  }

  const progress: SendProgress = { total: 0, sent: 0, responses: [] };
  const result: any = await opdVisit(date, progress);

  const resultRows = getResultRows(progress.responses);
  const rejectedRows = resultRows.filter(isRejected)
    .map((row: any) => ({ vn: row.vn || row.visit_id || '', message: String(row.message || row.messag || row.status) }));
  const { total, sent } = progress;
  const rejected = rejectedRows.length;

  let outcome = 'success';
  if (result.status !== 200) {
    outcome = sent > rejected ? 'partial' : 'failed';
  } else if (total === 0) {
    outcome = 'empty';
  } else if (rejected > 0) {
    outcome = 'partial';
  }

  const summary = { outcome, total, sent, rejected, replied: resultRows.length, message: result.message || '' };
  await finishServiceTimeRun(run.id, summary, rejectedRows);
  return { status: result.status, ...summary };
}

const opdVisit = async (date: any, progress: SendProgress = { total: 0, sent: 0, responses: [] }) => {
  try {
    const data = await getServiceTimeVisits(date);
    progress.total = data.length;
    if (data.length > 0) {
      const resultSent = await sendMoph(data, progress);
      // console.log(resultSent);
      if (isHosxpV4Pg) {
        return checkRejectedRows(date, resultSent);
      }
      return { status: 200, resultSent };
    }
    return { status: 200 };
  } catch (error: any) {
    console.error('==> opdTimeService', `Error processing OPD visit for date: ${date}`, error);
    sendingError({
      route_name: 'opdTimeService/opdVisit', error_code: error.status || '500',
      error_message: error.message || ''
    });
    return { status: error?.status || 500, message: error?.message || 'Error processing OPD visit error' };
  }
}

/** เตรียมข้อมูล visit ของ 1 วันในรูปแบบที่ส่งส่วนกลาง (ไม่ส่งข้อมูลออก) */
export const getServiceTimeVisits = async (date: any): Promise<any[]> => {
  const result = await hisModel.getService(db, 'date_serv', date);
  console.log(dayjs().format('HH:mm:ss'), 'Get opd time service', date, result.length)

  if (result && result.length > 0) {
    // convert column names to lower case
    let rows = await toLowerColumnName(result);
    // sort rows by time_serv in ascending order
    rows = rows.sort((a: any, b: any) => (a.time_serv > b.time_serv ? 1 : -1));

    // get list of vn from rows
    const vnList = rows.map((item: any) => item.vn);

    // initialize result arrays for stage and diagnosis
    let resultStage: any[] = [];
    let opdDiagnosis: any[] = [];

    // loop ครั้งละ 200 vn
    const chunkSize = 200;
    for (let i = 0; i < vnList.length; i += chunkSize) {
      const chunk = vnList.slice(i, i + chunkSize);

      // process each chunk
      // console.log('==> Processing chunk', i + 1, i / chunkSize + 1, chunk.length);
      const { rowsStage, rowsDx } = await getOpdVisitTimestamp(chunk);
      resultStage.push(...rowsStage);
      opdDiagnosis.push(...rowsDx);
    }

    resultStage = await toLowerColumnName(resultStage);
    opdDiagnosis = await toLowerColumnName(opdDiagnosis);

    let data: any[] = [];
    for (let row of rows) {
      let opd_visit_timestamp = resultStage.filter((item: any) => item.vn === row.vn && !['SERVICE', 'ADMIT'].includes(item.stage_code));

      let time_finished = row?.er_leave_datetime || row?.disc_date_er || null;
      if (isHosxpV4Pg && time_finished instanceof Date) {
        time_finished = dayjs(time_finished).format('YYYY-MM-DD HH:mm:ss');
      }
      row.opd_clinic_type = time_finished ? 'E' : 'G'; // กรณีมีเวลาใน ER ให้ถือว่าเป็น Case ER

      // HOSxP v4 (PostgreSQL): visit ที่ admit นับจบที่ออกจาก ER ถ้าไม่มีใช้เวลาแพทย์ตรวจเสร็จ
      // นอกนั้นนับจบที่รับยาเสร็จ ถ้าไม่มีใช้เวลาชำระเงิน แล้วจึงใช้เวลาอื่นตามลำดับเดิม
      const admission = isHosxpV4Pg
        && resultStage.find((item: any) => item.vn === row.vn && item.stage_code === 'ADMIT');
      if (isHosxpV4Pg) {
        const lastEnd = (stageCode: string, date: string = '') => resultStage
          .filter((item: any) => item.vn === row.vn && item.stage_code === stageCode && item.time_end?.startsWith(date))
          .map((item: any) => item.time_end)
          .sort()
          .pop();
        // เฉพาะใบเสร็จวันเดียวกับวันรับบริการ (ไม่รวมค่าค้างชำระ) และถ้าจ่ายก่อนตรวจเสร็จให้ใช้เวลาตรวจเสร็จ
        const paidAt = lastEnd('CASH', row.date_serv);
        const paidOrServed = paidAt && [paidAt, lastEnd('SERVICE') || ''].sort().pop();
        const erLeave = row.er_leave_datetime ? dayjs(row.er_leave_datetime).format('YYYY-MM-DD HH:mm:ss') : '';
        const isErLeaveValid = erLeave >= `${row.date_serv} ${row.time_serv}`;
        const admittedEnd = admission && ((isErLeaveValid && erLeave) || lastEnd('PE'));
        row.time_finished = admittedEnd || lastEnd('DRUG') || paidOrServed || null;
      }

      if (!row?.time_finished) {
        let timeService: any = resultStage.filter((item: any) => item.vn === row.vn && item.stage_code === 'SERVICE')
          .sort((a, b) => (a.time_check > b.time_check ? -1 : 1));
        row.time_finished = timeService.length > 0 ? timeService[0].time_end : null;
      }

      // กรณีไม่พบในตาราง Times
      if (!row?.time_finished) {
        row.time_finished = time_finished;
      }

      let diagnosis_opd = opdDiagnosis.filter((item: any) => item.vn === row.vn);
      if (isHosxpV4Pg) {
        // HOSxP v4 (PostgreSQL): รหัสวินิจฉัยเป็น ICD-10-TM
        diagnosis_opd = diagnosis_opd.map((item: any) => ({ ...item, diagcode_type: 'TM' }));
      }
      // HOSxP v4 (PostgreSQL): main_dep คือแผนกที่มารับบริการ ส่วน cur_dep คือที่อยู่ล่าสุด เช่น กลับบ้าน หรือหอผู้ป่วย
      if (isHosxpV4Pg && row.clinic_local_code2) {
        row.clinic_local_code = row.clinic_local_code2;
        row.clinic_local_name = row.clinic_local_name2;
      }
      const date_serv = dayjs(row.date_serv).format('YYYY-MM-DD');
      let visit = {
        visit_id: row.hospcode + '-' + (row.vn || row.seq),
        hospcode: row.hospcode || process.env.HOSPCODE,
        vn: row.vn || row.seq,
        visit_date: date_serv,
        time_regis: dayjs(date_serv + ' ' + row.time_serv).format('YYYY-MM-DD HH:mm:ss'),
        time_finished: row.time_finished,
        service_type: row.typein,
        // HOSxP v4 (PostgreSQL): ไม่มีระดับจาก ER ให้ส่ง N (ระบุไม่ได้)
        triage_level: row.triage_level || row.emergency || row.triage || (isHosxpV4Pg ? 'N' : null),
        clinic: row?.clinic_code || row?.clinic || null,
        clinic_code: row.clinic_local_code,
        clinic_name: row.clinic_local_name || row.clinic_name || null,
        clinic_code_standard: row.clinic_code || null,
        clinic_type: row.clinic_type || row.opd_clinic_type || 'G',
        result_code: admission ? '2' : (row?.type_out || row.typeout || null), // 2 = Admit
        result_code_local: row.result_code_local || null,
        opd_visit_timestamp, diagnosis_opd,
        data_source: 'HIS Connect',
      };
      const rowBytes = Buffer.byteLength(JSON.stringify(visit), 'utf8');
      data.push({ ...visit, rowBytes });
    }
    return data;
  }
  return [];
}

// API ตอบ 200 แต่บาง visit อาจถูกปฏิเสธ (result.rows[].status)
const getResultRows = (responses: any[]): any[] => responses.flatMap((item: any) => item?.result?.rows || []);
const isRejected = (row: any) => Number(row?.status) >= 400;

function checkRejectedRows(date: any, resultSent: any) {
  const resultRows = getResultRows(resultSent);
  const rejected = resultRows.filter(isRejected);
  if (rejected.length === 0) return { status: 200, resultSent };

  const reason = rejected[0].message || rejected[0].messag || rejected[0].status;
  const message = `rejected ${rejected.length}/${resultRows.length} visits: ${reason}`;
  console.error('==> opdTimeService', date, message);
  if (rejected.length === resultRows.length) {
    throw Object.assign(new Error(message), { status: Number(rejected[0].status) });
  }
  return { status: 200, message, resultSent };
}

async function getOpdVisitTimestamp(vn: string[]) {
  let rowsStage: any[] = [];
  let rowsDx: any[] = [];
  try {
    // search stage
    rowsStage = await hisModel.opdVisitTime(db, vn);

    // search opd diagnosis
    rowsDx = await hisModel.getDiagnosisOpd(db, vn);
  } catch (error) {
    // ไม่ส่ง visit ที่ข้อมูล stage/วินิจฉัยไม่ครบ ให้ opdVisit แจ้ง error แทน
    if (isHosxpV4Pg) throw error;
    console.error('getOpdVisitTimestamp (2)', error.message || error);
    sendingError({
      route_name: 'getOpdVisitTimestamp', error_code: error.status || '500',
      error_message: error.message || ''
    });
  }
  return { rowsStage, rowsDx };
}

// เอกสาร MOPH: data ต่อครั้งไม่ควรเกิน 5 MiB (นับก่อน gzip เผื่อส่วนกลางตรวจหลังคลายข้อมูล)
const MAX_VISITS_PER_REQUEST = 200;
const MAX_BYTES_PER_REQUEST = 5 * 1024 * 1024;

/** แบ่ง visit เป็นชุดตามจำนวนและขนาด visit เดียวที่เกินขนาดจะแยกออกมาใน oversized และไม่ถูกส่ง */
function splitBySize(rows: any[]) {
  const wrapperBytes = Buffer.byteLength(JSON.stringify({ data: [] }), 'utf8');
  const chunks: any[][] = [];
  const oversized: any[] = [];
  let chunk: any[] = [];
  let bytes = wrapperBytes;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1; // +1 = comma
    if (wrapperBytes + rowBytes > MAX_BYTES_PER_REQUEST) {
      oversized.push(row);
      continue;
    }
    if (chunk.length === MAX_VISITS_PER_REQUEST || bytes + rowBytes > MAX_BYTES_PER_REQUEST) {
      chunks.push(chunk);
      chunk = [];
      bytes = wrapperBytes;
    }
    chunk.push(row);
    bytes += rowBytes;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return { chunks, oversized };
}

function splitByCount(rows: any[]) {
  const chunks: any[][] = [];
  for (let i = 0; i < rows.length; i += MAX_VISITS_PER_REQUEST) {
    chunks.push(rows.slice(i, i + MAX_VISITS_PER_REQUEST));
  }
  return { chunks, oversized: [] as any[] };
}

async function sendMoph(rows: any[], progress: SendProgress) {
  if (!rows || rows.length === 0) return 0;

  try {
    token = await getNReferToken();
    if (!token) throw new Error('Failed to get NRefer token');

    const url = `${sendUrl}/service-time/save-service-time`;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'Content-Encoding': 'gzip'
    };

    // ตัดส่งทีละไม่เกิน 200 rows (HOSxP v4 PostgreSQL จำกัดขนาดต่อครั้งด้วย)
    const sentResult = progress.responses;
    const { chunks, oversized } = isHosxpV4Pg ? splitBySize(rows) : splitByCount(rows);
    if (oversized.length > 0) {
      // รายงานเป็น visit ที่ถูกปฏิเสธ เพื่อให้เห็นในประวัติการส่ง
      sentResult.push({
        result: { rows: oversized.map((row) => ({ vn: row.vn, status: 413, message: 'ข้อมูล visit เกิน 5 MiB จึงไม่ได้ส่ง' })) }
      });
    }
    let start = 1;
    for (const chunk of chunks) {
      const chunkGzip = await gzip({ data: chunk });
      const response = await axios.post(url, chunkGzip, isHosxpV4Pg ? { headers, timeout: 120000 } : { headers });
      const bodyStatus = Number(response.data?.statusCode || response.data?.status);
      if (isHosxpV4Pg && bodyStatus >= 400) {
        throw Object.assign(new Error(response.data?.message || 'save-service-time failed'), { status: bodyStatus });
      }
      sentResult.push(response.data);
      progress.sent += chunk.length;
      console.log('sent opdTimeService to moph',
        `start:${start}: ${chunk.length} rows size:${(JSON.stringify(chunk).length / 1024).toFixed(2)}KiB compressed:${(chunkGzip.length / 1024).toFixed(2)}KiB response:`,
        response?.status, response?.data?.result?.rows?.slice(0, 2));
      start += chunk.length;
    }
    return sentResult;
  } catch (error) {
    if (isHosxpV4Pg) throw error;
    sendingError({
      route_name: 'opdTimeService', error_code: error.status || '500',
      error_message: error.message || ''
    });
    console.error('==> sendMoph', error.status || '', error.message || error);
    return 0;
  }
}
