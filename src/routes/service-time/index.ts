/**
 * หน้าเว็บตรวจและส่ง service time (HOSxP v4 PostgreSQL)
 * เปิดใช้เมื่อกำหนด SERVICE_TIME_WEB_PASSWORD ใน config
 */
import path = require('path');
import fs = require('fs');
import crypto = require('crypto');
import { FastifyInstance } from 'fastify';
import { StatusCodes } from 'http-status-codes';
import dayjs from '../../utils/dayjs';
import { checkVisit, ISSUE_LABELS, summarizeWaiting } from '../../utils/service-time';
import { getServiceTimeVisits, isSendTimeService, sendServiceTime } from '../../task/service-time';
import { getLatestServiceTimeRuns, getServiceTimeRuns } from '../../plugins/cache-db';

const jwt = require('jsonwebtoken');

const MIN_PASSWORD_LENGTH = 10;
const MAX_RANGE_DAYS = 62;
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
const password = (process.env.SERVICE_TIME_WEB_PASSWORD || '').trim();
const secret = process.env.SECRET_KEY || '';

// key เฉพาะหน้านี้: token ของหน้านี้ใช้กับ API อื่นไม่ได้ และ token ของ API อื่นใช้กับหน้านี้ไม่ได้
const tokenKey = crypto.createHmac('sha256', secret).update('service-time-web:' + password).digest('hex');

const assetDir = path.join(__dirname, '../../../public/service-time');
const assets: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8'
};

// ไม่ใช้ค่าเริ่มต้นของ helmet เพราะ upgrade-insecure-requests ทำให้หน้าเว็บเสียเมื่อเปิดผ่าน http://<ip>
const pageOptions: any = {
  helmet: {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], connectSrc: ["'self'"],
        imgSrc: ["'self'"], baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'none'"]
      }
    }
  }
};

const today = () => dayjs().format('YYYY-MM-DD');
const isValidDate = (value: any): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && dayjs(value).isValid() && dayjs(value).format('YYYY-MM-DD') === value && value <= today();
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest();

const authenticate = async (request: any, reply: any) => {
  const token = String(request.headers.authorization || '').replace(/^Bearer /, '');
  try {
    jwt.verify(token, tokenKey, { algorithms: ['HS256'] });
  } catch (_error) {
    return reply.status(StatusCodes.UNAUTHORIZED).send({ message: 'กรุณาเข้าสู่ระบบใหม่' });
  }
};

// server ตั้ง connectionTimeout ไว้ 10 วินาที ซึ่งสั้นเกินไปสำหรับ query และส่งข้อมูลทั้งวัน
const allowSlowRequest = async (request: any) => {
  request.raw.socket.setTimeout(REQUEST_TIMEOUT_MS);
};

const requireDate = async (request: any, reply: any) => {
  if (!isValidDate(request.query?.date || request.body?.date)) {
    return reply.status(StatusCodes.BAD_REQUEST).send({ message: 'วันที่ไม่ถูกต้อง หรือเป็นวันในอนาคต' });
  }
};

// ส่งให้หน้าเว็บเฉพาะข้อมูลที่ใช้ตรวจ ไม่มีชื่อ เลขบัตรประชาชน หรือยอดเงิน
const toPreview = (visit: any) => ({
  vn: visit.vn,
  clinic_code: visit.clinic_code,
  clinic_name: visit.clinic_name,
  clinic_type: visit.clinic_type,
  service_type: visit.service_type,
  triage_level: visit.triage_level,
  time_regis: visit.time_regis,
  time_finished: visit.time_finished,
  diagnosis_count: visit.diagnosis_opd.length,
  stages: visit.opd_visit_timestamp.map((stage: any) => ({
    stage_code: stage.stage_code,
    clinic_code: stage.clinic_code,
    time_start: stage.time_start,
    time_end: stage.time_end
  })),
  issues: checkVisit(visit)
});

export default async function serviceTimeRoute(fastify: FastifyInstance) {
  if (!password) return;
  if (password.length < MIN_PASSWORD_LENGTH || !secret) {
    console.error(`❗Service time web is disabled: SERVICE_TIME_WEB_PASSWORD ต้องมีอย่างน้อย ${MIN_PASSWORD_LENGTH} ตัวอักษร และต้องกำหนด SECRET_KEY`);
    return;
  }

  const sendAsset = async (name: string, reply: any) =>
    reply.type(assets[name]).send(await fs.promises.readFile(path.join(assetDir, name)));

  fastify.get('/', pageOptions, async (request: any, reply: any) => {
    // หน้าเว็บอ้างไฟล์แบบ relative จึงต้องลงท้ายด้วย /
    const pathname = request.url.split('?')[0];
    if (!pathname.endsWith('/')) {
      return reply.redirect(pathname.split('/').pop() + '/');
    }
    return sendAsset('index.html', reply);
  });
  fastify.get('/app.js', async (_request, reply) => sendAsset('app.js', reply));
  fastify.get('/style.css', async (_request, reply) => sendAsset('style.css', reply));

  fastify.post('/api/login', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
  }, async (request: any, reply: any) => {
    if (!crypto.timingSafeEqual(sha256(String(request.body?.password || '')), sha256(password))) {
      return reply.status(StatusCodes.UNAUTHORIZED).send({ message: 'รหัสผ่านไม่ถูกต้อง' });
    }
    return { token: jwt.sign({ scope: 'service-time-web' }, tokenKey, { algorithm: 'HS256', expiresIn: '8h' }) };
  });

  fastify.get('/api/info', { preHandler: [authenticate] }, async () => ({
    hospcode: process.env.HOSPCODE,
    today: today(),
    sendEnabled: isSendTimeService,
    issueLabels: ISSUE_LABELS
  }));

  // ผลการส่งล่าสุดของแต่ละวันในช่วงที่เลือก
  fastify.get('/api/days', { preHandler: [authenticate] }, async (request: any, reply: any) => {
    const { from, to } = request.query;
    if (!isValidDate(from) || !isValidDate(to) || from > to || dayjs(to).diff(dayjs(from), 'day') >= MAX_RANGE_DAYS) {
      return reply.status(StatusCodes.BAD_REQUEST).send({ message: `ช่วงวันที่ไม่ถูกต้อง (ไม่เกิน ${MAX_RANGE_DAYS} วัน และไม่เป็นวันในอนาคต)` });
    }
    const runs = await getLatestServiceTimeRuns(from, to);
    const runByDate = new Map((runs || []).map((run) => [run.visit_date, run]));
    const days: any[] = [];
    for (let day = dayjs(to); day.format('YYYY-MM-DD') >= from; day = day.subtract(1, 'day')) {
      const date = day.format('YYYY-MM-DD');
      days.push({ date, run: runByDate.get(date) || null });
    }
    return { historyAvailable: runs !== null, days };
  });

  fastify.get('/api/runs', { preHandler: [authenticate, requireDate] }, async (request: any) => {
    const runs = await getServiceTimeRuns(request.query.date);
    return { historyAvailable: runs !== null, runs: runs || [] };
  });

  // อ่านจาก HIS อย่างเดียว ไม่ส่งข้อมูลออก
  fastify.get('/api/preview', {
    preHandler: [authenticate, requireDate, allowSlowRequest]
  }, async (request: any, reply: any) => {
    const { date } = request.query;
    try {
      const rows = await getServiceTimeVisits(date);
      const visits = rows.map(toPreview);
      const issues: Record<string, number> = {};
      visits.forEach((visit) => visit.issues.forEach((code) => issues[code] = (issues[code] || 0) + 1));
      return { date, total: visits.length, issues, visits, report: summarizeWaiting(rows) };
    } catch (error: any) {
      console.error('service-time preview', date, error.message);
      const message = String(error.message || '').split(' - ').pop();
      return reply.status(StatusCodes.INTERNAL_SERVER_ERROR).send({ message: 'อ่านข้อมูลจาก HIS ไม่สำเร็จ: ' + message });
    }
  });

  // ส่งครั้งละ 1 วัน หน้าเว็บเป็นผู้วนส่งทีละวัน
  fastify.post('/api/send', {
    preHandler: [authenticate, requireDate, allowSlowRequest]
  }, async (request: any, reply: any) => {
    if (!isSendTimeService) {
      return reply.status(StatusCodes.CONFLICT).send({ message: 'ปิดการส่งไว้ด้วย SEND_SERVICE_TIME=false' });
    }
    const result = await sendServiceTime(request.body.date, 'web', request.ip);
    return { ...result, message: String(result.message || '').split(' - ').pop() };
  });
}
