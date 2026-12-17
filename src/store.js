import fs from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";

export const DEFAULT_TIMEZONE = "Asia/Kolkata";

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function normalizeName(name) {
  return String(name ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function normalizeId(id) {
  return String(id ?? "").trim().toUpperCase();
}

/**
 * Loads, normalizes, and holds the operational dataset in memory.
 * Original files in data/ are never mutated; POST /reset reloads from disk
 * and clears actions_log.jsonl.
 */
export class DataStore {
  constructor({ dataDir, actionsLogPath }) {
    this.dataDir = dataDir;
    this.actionsLogPath = actionsLogPath;
    this.loadBaseline();
  }

  loadBaseline() {
    const meta = readJsonFile(path.join(this.dataDir, "meta.json"));
    this.timezone = meta.timezone || DEFAULT_TIMEZONE;
    this.now = DateTime.fromISO(meta.now, { setZone: true }).setZone(this.timezone);

    const rawStudents = readJsonFile(path.join(this.dataDir, "students.json"));
    const rawParents = readJsonFile(path.join(this.dataDir, "parents.json"));
    const rawCoaches = readJsonFile(path.join(this.dataDir, "coaches.json"));
    const rawRoadmaps = readJsonFile(path.join(this.dataDir, "roadmaps.json"));
    const rawSessions = readJsonFile(path.join(this.dataDir, "sessions.json"));
    const rawProgress = readJsonFile(path.join(this.dataDir, "progress_logs.json"));
    const rawFaqs = readJsonFile(path.join(this.dataDir, "faqs.json"));

    this.students = new Map();
    for (const s of rawStudents) {
      const studentId = normalizeId(s.student_id);
      this.students.set(studentId, {
        ...s,
        student_id: studentId,
        name: normalizeName(s.name),
        coach_id: normalizeId(s.coach_id),
        parent_ids: (s.parent_ids || []).map(normalizeId),
      });
    }

    this.parents = new Map();
    for (const p of rawParents) {
      const parentId = normalizeId(p.parent_id);
      this.parents.set(parentId, {
        ...p,
        parent_id: parentId,
        name: normalizeName(p.name),
        student_ids: (p.student_ids || []).map(normalizeId),
      });
    }

    this.coaches = new Map();
    for (const c of rawCoaches) {
      const coachId = normalizeId(c.coach_id);
      this.coaches.set(coachId, {
        ...c,
        coach_id: coachId,
        name: normalizeName(c.name),
        student_ids: (c.student_ids || []).map(normalizeId),
      });
    }

    this.roadmaps = new Map();
    for (const r of rawRoadmaps) {
      const studentId = normalizeId(r.student_id);
      this.roadmaps.set(studentId, {
        ...r,
        student_id: studentId,
      });
    }

    // Deduplicate identical session_id entries (e.g., S057) and normalize timestamps to IST
    this.sessions = new Map();
    for (const sess of rawSessions) {
      const sessionId = normalizeId(sess.session_id);
      if (this.sessions.has(sessionId)) {
        continue;
      }
      const startDt = DateTime.fromISO(sess.start, { setZone: true }).setZone(this.timezone);
      this.sessions.set(sessionId, {
        ...sess,
        session_id: sessionId,
        student_id: normalizeId(sess.student_id),
        mentor_id: normalizeId(sess.mentor_id),
        start: startDt.toISO({ suppressMilliseconds: true }),
      });
    }

    // Normalize lowercase student_id (e.g., "st003" -> "ST003")
    this.progressLogs = rawProgress.map((entry) => ({
      ...entry,
      log_id: normalizeId(entry.log_id),
      student_id: normalizeId(entry.student_id),
      logged_by: normalizeId(entry.logged_by),
    }));

    // Keep only the latest FAQ per normalized question so outdated policies do not override current ones
    const latestFaqByQuestion = new Map();
    for (const faq of rawFaqs) {
      const key = normalizeName(faq.question).toLowerCase();
      const existing = latestFaqByQuestion.get(key);
      if (!existing || faq.updated_at > existing.updated_at) {
        latestFaqByQuestion.set(key, { ...faq });
      }
    }
    this.faqs = Array.from(latestFaqByQuestion.values());

    this.taskSeq = 0;
    this.feedbackSeq = 0;
    this.rescheduleCounts = new Map();
    this.tasks = [];
    this.feedbacks = [];
  }

  reset() {
    this.loadBaseline();
    fs.writeFileSync(this.actionsLogPath, "", "utf-8");
  }

  nextTaskId() {
    this.taskSeq += 1;
    return `T-${String(this.taskSeq).padStart(4, "0")}`;
  }

  nextFeedbackId() {
    this.feedbackSeq += 1;
    return `FB-${String(this.feedbackSeq).padStart(4, "0")}`;
  }

  getMonthlyRescheduleCount(studentId, yearMonth) {
    return this.rescheduleCounts.get(`${studentId}:${yearMonth}`) || 0;
  }

  incrementMonthlyRescheduleCount(studentId, yearMonth) {
    const key = `${studentId}:${yearMonth}`;
    this.rescheduleCounts.set(key, this.getMonthlyRescheduleCount(studentId, yearMonth) + 1);
  }

  appendActionLog(record) {
    const line = JSON.stringify({
      timestamp: this.now.toISO({ suppressMilliseconds: true }),
      ...record,
    });
    fs.appendFileSync(this.actionsLogPath, `${line}\n`, "utf-8");
  }
}
