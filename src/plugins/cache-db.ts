import knex, { Knex } from 'knex';
import path = require('path');
import fs = require('fs');
import dayjs from '../utils/dayjs';
const DATA_DIR = path.join(__dirname, '../../data');
const DB_PATH = path.join(DATA_DIR, 'moph_alert_cache.db');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

let cacheDb: Knex = null;
let cacheAvailable = true;
let cacheDisabledMessageLogged = false;

function isNativeModuleError(error: any): boolean {
  const message = error?.message || String(error || '');
  return message.includes('Module did not self-register')
    || message.includes('better_sqlite3.node')
    || message.includes('NODE_MODULE_VERSION');
}

function getCacheDb(): Knex | null {
  if (!cacheAvailable) {
    return null;
  }

  if (cacheDb) {
    return cacheDb;
  }

  try {
    cacheDb = knex({
      client: 'better-sqlite3',
      connection: {
        filename: DB_PATH
      },
      useNullAsDefault: true
    });
    return cacheDb;
  } catch (error) {
    cacheAvailable = false;
    console.error('Cache DB disabled: failed to initialize better-sqlite3:', error?.message || error);
    return null;
  }
}

function handleCacheError(action: string, error: any) {
  const message = error?.message || 'unknown error';
  if (isNativeModuleError(error)) {
    cacheAvailable = false;
    if (!cacheDisabledMessageLogged) {
      console.error(`Cache DB disabled due to native module error while ${action}: ${message}`);
      cacheDisabledMessageLogged = true;
    }
    return;
  }

  console.error(`Error ${action}:`, message);
}

/**
 * Initialize the cache database and create table if not exists
 */
export const initializeCacheDb = async () => {
  try {
    const db = getCacheDb();
    if (!db) {
      return false;
    }

    const hasTable = await db.schema.hasTable('moph_alert_sent');
    
    if (!hasTable) {
      await db.schema.createTable('moph_alert_sent', (table) => {
        table.increments('id').primary();
        table.string('vn', 50).notNullable();
        table.string('hospcode', 10).notNullable();
        table.datetime('date_sent').notNullable();
        
        // Create index on vn for faster lookups
        table.index(['vn'], 'idx_vn');
        // Composite index for vn + hospcode for better filtering
        table.index(['vn', 'hospcode'], 'idx_vn_hospcode');
      });
      
      console.log('Cache table "moph_alert_sent" created successfully');
    }
    
    return true;
  } catch (error) {
    handleCacheError('initializing cache database', error);
    return false;
  }
};

/**
 * Check if VNs exist in cache
 * @param vns Array of VN strings
 * @param hospcode Hospital code
 * @returns Array of VNs that exist in cache
 */
export const getExistingVns = async (vns: string[], hospcode: string): Promise<string[]> => {
  try {
    const db = getCacheDb();
    if (!db) {
      return [];
    }

    if (!vns || vns.length === 0) {
      return [];
    }
    
    const results = await db('moph_alert_sent')
      .select('vn')
      .whereIn('vn', vns)
      .andWhere('hospcode', hospcode);
    
    return results.map(row => row.vn);
  } catch (error) {
    handleCacheError('checking existing VNs in cache', error);
    return [];
  }
};

/**
 * Insert sent VNs into cache
 * @param vns Array of VN strings
 * @param hospcode Hospital code
 */
export const insertSentVns = async (vns: string[], hospcode: string): Promise<boolean> => {
  try {
    const db = getCacheDb();
    if (!db) {
      return false;
    }

    if (!vns || vns.length === 0) {
      return true;
    }
    
    const dateSent = dayjs().format('YYYY-MM-DD HH:mm:ss');
    const records = vns.map(vn => ({
      vn,
      hospcode,
      date_sent: dateSent
    }));
    
    await db('moph_alert_sent').insert(records);
    console.log(`Inserted ${vns.length} VNs into cache`);
    
    return true;
  } catch (error) {
    handleCacheError('inserting VNs into cache', error);
    return false;
  }
};

/**
 * Clean up old records (older than specified days)
 * @param days Number of days to keep records (default: 2)
 */
export const cleanupOldRecords = async (days: number = 2): Promise<number> => {
  try {
    const db = getCacheDb();
    if (!db) {
      return 0;
    }

    const cutoffDate = dayjs().subtract(days, 'days').format('YYYY-MM-DD HH:mm:ss');
    
    const deletedCount = await db('moph_alert_sent')
      .where('date_sent', '<', cutoffDate)
      .del();
    
    if (deletedCount > 0) {
      console.log(`Cleaned up ${deletedCount} old records from cache (older than ${days} days)`);
    }
    
    return deletedCount;
  } catch (error) {
    handleCacheError('cleaning up old records', error);
    return 0;
  }
};

/**
 * Get cache statistics
 */
export const getCacheStats = async () => {
  try {
    const db = getCacheDb();
    if (!db) {
      return null;
    }

    const totalRecords = await db('moph_alert_sent').count('id as count').first();
    const oldestRecord = await db('moph_alert_sent')
      .select('date_sent')
      .orderBy('date_sent', 'asc')
      .first();
    const newestRecord = await db('moph_alert_sent')
      .select('date_sent')
      .orderBy('date_sent', 'desc')
      .first();
    
    return {
      totalRecords: totalRecords?.count || 0,
      oldestRecord: oldestRecord?.date_sent || null,
      newestRecord: newestRecord?.date_sent || null
    };
  } catch (error) {
    handleCacheError('getting cache stats', error);
    return null;
  }
};

// ประวัติการส่ง service time ================================================
const RUN_TABLE = 'service_time_run';
const RUN_BUSY_MINUTES = 15;      // running นานกว่านี้ถือว่า process หยุดกลางคัน
const RUN_KEEP_DAYS = 180;
const RUN_COLUMNS = ['id', 'visit_date', 'source', 'client_ip', 'started_at', 'finished_at',
  'outcome', 'total', 'sent', 'rejected', 'replied', 'message'];

let runTableReady = false;
const getRunDb = async (): Promise<Knex | null> => {
  const db = getCacheDb();
  if (db && !runTableReady) {
    await db.raw(`CREATE TABLE IF NOT EXISTS ${RUN_TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_date TEXT NOT NULL,
      source TEXT NOT NULL,
      client_ip TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      outcome TEXT NOT NULL,
      total INTEGER, sent INTEGER, rejected INTEGER, replied INTEGER,
      message TEXT,
      rejected_rows TEXT
    )`);
    await db.raw(`CREATE INDEX IF NOT EXISTS idx_service_time_run_date ON ${RUN_TABLE} (visit_date, id)`);
    runTableReady = true;
  }
  return db;
};

const runBusySince = () => dayjs().subtract(RUN_BUSY_MINUTES, 'minutes').format('YYYY-MM-DD HH:mm:ss');

// running ที่ค้างเกินเวลา แสดงเป็น interrupted
const toRun = (row: any) => ({
  ...row,
  outcome: row.outcome === 'running' && row.started_at < runBusySince() ? 'interrupted' : row.outcome
});

/**
 * เริ่มบันทึกการส่ง 1 วัน คืน busy=true เมื่อสั่งจากเว็บแล้วมีการส่งวันเดียวกันค้างอยู่
 * ตรวจและ insert ในคำสั่งเดียวเพื่อกันการส่งซ้อนข้าม process ของ pm2
 * ถ้าใช้ SQLite ไม่ได้จะคืน id=null และยังส่งข้อมูลต่อได้
 */
export const startServiceTimeRun = async (visitDate: string, source: 'auto' | 'web', clientIp = ''):
  Promise<{ id: number | null; busy: boolean }> => {
  try {
    const db = await getRunDb();
    if (!db) return { id: null, busy: false };

    await db(RUN_TABLE)
      .where('started_at', '<', dayjs().subtract(RUN_KEEP_DAYS, 'days').format('YYYY-MM-DD HH:mm:ss')).del();
    const rows: any = await db.raw(
      `INSERT INTO ${RUN_TABLE} (visit_date, source, client_ip, started_at, outcome)
       SELECT ?, ?, ?, ?, 'running'
       WHERE ? = 'auto' OR NOT EXISTS (
         SELECT 1 FROM ${RUN_TABLE} WHERE visit_date = ? AND outcome = 'running' AND started_at >= ?)
       RETURNING id`,
      [visitDate, source, clientIp, dayjs().format('YYYY-MM-DD HH:mm:ss'), source, visitDate, runBusySince()]
    );
    return rows.length > 0 ? { id: rows[0].id, busy: false } : { id: null, busy: true };
  } catch (error) {
    handleCacheError('starting service time run', error);
    return { id: null, busy: false };
  }
};

export const finishServiceTimeRun = async (id: number | null, summary: any, rejectedRows: any[]): Promise<void> => {
  if (!id) return;
  try {
    const db = await getRunDb();
    const message = String(summary.message || '');
    await db(RUN_TABLE).where({ id }).update({
      ...summary,
      // error ของ knex ขึ้นต้นด้วย SQL ทั้งชุด สาเหตุอยู่ท้ายข้อความ
      message: message.length > 300 ? '…' + message.slice(-300) : message,
      rejected_rows: JSON.stringify(rejectedRows),
      finished_at: dayjs().format('YYYY-MM-DD HH:mm:ss')
    });
  } catch (error) {
    handleCacheError('finishing service time run', error);
  }
};

/** การส่งครั้งล่าสุดของแต่ละวันในช่วงที่ระบุ, null = ใช้ SQLite ไม่ได้ */
export const getLatestServiceTimeRuns = async (from: string, to: string): Promise<any[] | null> => {
  try {
    const db = await getRunDb();
    if (!db) return null;
    const rows = await db(RUN_TABLE).select(RUN_COLUMNS)
      .whereIn('id', db(RUN_TABLE).max('id').whereBetween('visit_date', [from, to]).groupBy('visit_date'));
    return rows.map(toRun);
  } catch (error) {
    handleCacheError('getting latest service time runs', error);
    return null;
  }
};

/** ประวัติการส่งของ 1 วัน (ใหม่ไปเก่า) พร้อม visit ที่ถูกปฏิเสธ, null = ใช้ SQLite ไม่ได้ */
export const getServiceTimeRuns = async (visitDate: string): Promise<any[] | null> => {
  try {
    const db = await getRunDb();
    if (!db) return null;
    const rows = await db(RUN_TABLE).select([...RUN_COLUMNS, 'rejected_rows'])
      .where({ visit_date: visitDate }).orderBy('id', 'desc').limit(50);
    return rows.map((row) => ({ ...toRun(row), rejected_rows: JSON.parse(row.rejected_rows || '[]') }));
  } catch (error) {
    handleCacheError('getting service time runs', error);
    return null;
  }
};

export default cacheDb;
