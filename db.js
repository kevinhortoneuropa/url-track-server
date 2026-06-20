import sqlite3 from "sqlite3";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dbPath = path.join(__dirname, "tracker.sqlite");
const db = new sqlite3.Database(dbPath);

export function initDb() {
  db.serialize(() => {
    // Store URL visits.
    // UNIQUE(url) means: only one record per URL globally (regardless of profile).
    db.run(`
      CREATE TABLE IF NOT EXISTS visits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL UNIQUE,
        profile_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // Simple key/value store for app settings (also used for per-profile last sync time).
    db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    // Default excluded domains
    db.get(`SELECT value FROM settings WHERE key='excluded_domains'`, (err, row) => {
      if (err) return;
      if (!row) {
        db.run(
          `INSERT INTO settings(key, value) VALUES('excluded_domains', ?)`,
          [JSON.stringify(["google.com"])]
        );
      }
    });

    // Helpful index for hostname LIKE searches
    db.run(`CREATE INDEX IF NOT EXISTS idx_visits_url ON visits(url)`);
  });
}

function settingKeyForLastSync(profileName) {
  return `last_sync::${profileName}`;
}

// ---------- Settings ----------
export function getExcludedDomains() {
  return new Promise((resolve, reject) => {
    db.get(`SELECT value FROM settings WHERE key='excluded_domains'`, (err, row) => {
      if (err) return reject(err);
      try {
        resolve(row ? JSON.parse(row.value) : ["google.com"]);
      } catch {
        resolve(["google.com"]);
      }
    });
  });
}

export function setExcludedDomains(domains) {
  return new Promise((resolve, reject) => {
    const value = JSON.stringify(domains);
    db.run(
      `INSERT INTO settings(key, value) VALUES('excluded_domains', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [value],
      (err) => {
        if (err) return reject(err);
        resolve(true);
      }
    );
  });
}

export function getLastSyncAt(profileName) {
  return new Promise((resolve, reject) => {
    const key = settingKeyForLastSync(profileName);
    db.get(`SELECT value FROM settings WHERE key=?`, [key], (err, row) => {
      if (err) return reject(err);
      const n = row ? Number(row.value) : 0;
      resolve(Number.isFinite(n) ? n : 0);
    });
  });
}

export function setLastSyncAt(profileName, lastSyncAt) {
  return new Promise((resolve, reject) => {
    const key = settingKeyForLastSync(profileName);
    const value = String(Math.max(0, Number(lastSyncAt) || 0));
    db.run(
      `INSERT INTO settings(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [key, value],
      (err) => {
        if (err) return reject(err);
        resolve(true);
      }
    );
  });
}

// ---------- Visits ----------
export function getByUrl(url) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT url, profile_name, created_at FROM visits WHERE url=? LIMIT 1`,
      [url],
      (err, row) => {
        if (err) return reject(err);
        resolve(row || null);
      }
    );
  });
}

// Upsert: if URL exists, overwrite profile/time with latest.
export function upsertVisit(url, profileName, whenMs) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO visits(url, profile_name, created_at)
       VALUES(?,?,?)
       ON CONFLICT(url) DO UPDATE SET
         profile_name=excluded.profile_name,
         created_at=excluded.created_at`,
      [url, profileName, whenMs],
      (err) => {
        if (err) return reject(err);
        resolve(true);
      }
    );
  });
}

// Bulk upsert, transactional.
export function upsertVisitsBulk(rows) {
  // rows: [{url, profileName, when}]
  return new Promise((resolve, reject) => {
    if (!rows || rows.length === 0) return resolve({ attempted: 0 });

    db.serialize(() => {
      db.run("BEGIN TRANSACTION");
      const stmt = db.prepare(
        `INSERT INTO visits(url, profile_name, created_at)
         VALUES(?,?,?)
         ON CONFLICT(url) DO UPDATE SET
           profile_name=excluded.profile_name,
           created_at=excluded.created_at`
      );

      for (const r of rows) {
        stmt.run([r.url, r.profileName, r.when]);
      }

      stmt.finalize((err) => {
        if (err) {
          db.run("ROLLBACK");
          return reject(err);
        }
        db.run("COMMIT", (err2) => {
          if (err2) return reject(err2);
          resolve({ attempted: rows.length });
        });
      });
    });
  });
}

export function searchCandidatesByHostname(hostname, limit = 2000) {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT url, profile_name, created_at
       FROM visits
       WHERE url LIKE ?
       ORDER BY created_at DESC
       LIMIT ?`,
      [`%://${hostname}/%`, limit],
      (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      }
    );
  });
}

export function getLastVisitAtForProfile(profileName) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT MAX(created_at) AS lastAt
       FROM visits
       WHERE profile_name = ?`,
      [profileName],
      (err, row) => {
        if (err) return reject(err);
        const lastAt = row?.lastAt ? Number(row.lastAt) : 0;
        resolve(Number.isFinite(lastAt) ? lastAt : 0);
      }
    );
  });
}

