import { DateTime } from "luxon";
import { ToolError } from "./errors.js";

export const VALID_ROLES = new Set(["teen", "parent", "coach"]);

const EXPLICIT_OFFSET_RE = /(Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_RESCHEDULE_NOTICE_HOURS = 12;
const MAX_RESCHEDULES_PER_MONTH = 3;

/**
 * Authenticates the caller against the role table and returns their normalized identity
 * along with the exact set of student_ids they are permitted to access.
 */
export function authenticateCaller(store, callerId, role) {
  if (typeof callerId !== "string" || !callerId.trim()) {
    throw new ToolError("invalid_request", "caller_id must be a non-empty string.");
  }
  if (typeof role !== "string" || !VALID_ROLES.has(role)) {
    throw new ToolError("invalid_request", "role must be one of: teen, parent, coach.");
  }

  const normalizedCallerId = callerId.trim().toUpperCase();
  const authorizedStudentIds = new Set();

  if (role === "teen") {
    const student = store.students.get(normalizedCallerId);
    if (!student) {
      throw new ToolError("forbidden", "Caller is not a recognized teen account.");
    }
    authorizedStudentIds.add(student.student_id);
  } else if (role === "parent") {
    const parent = store.parents.get(normalizedCallerId);
    if (!parent) {
      throw new ToolError("forbidden", "Caller is not a recognized parent account.");
    }
    for (const sid of parent.student_ids) {
      const student = store.students.get(sid);
      if (student && student.parent_ids.includes(normalizedCallerId)) {
        authorizedStudentIds.add(sid);
      }
    }
  } else if (role === "coach") {
    const coach = store.coaches.get(normalizedCallerId);
    if (!coach) {
      throw new ToolError("forbidden", "Caller is not a recognized coach account.");
    }
    for (const sid of coach.student_ids) {
      const student = store.students.get(sid);
      if (student && student.coach_id === normalizedCallerId) {
        authorizedStudentIds.add(sid);
      }
    }
  }

  return {
    callerId: normalizedCallerId,
    role,
    authorizedStudentIds,
  };
}

/**
 * Enforces student-level RBAC in one place.
 * Teens and parents receive `forbidden` for any unlinked ID (avoiding ID enumeration).
 * Coaches receive `not_found` for nonexistent IDs and `forbidden` for another coach's student.
 */
export function authorizeStudent(store, caller, rawStudentId) {
  if (typeof rawStudentId !== "string" || !rawStudentId.trim()) {
    throw new ToolError("invalid_request", "student_id must be a non-empty string.");
  }
  const studentId = rawStudentId.trim().toUpperCase();
  const student = store.students.get(studentId);

  if (!caller.authorizedStudentIds.has(studentId)) {
    if (!student && caller.role === "coach") {
      throw new ToolError("not_found", `Student ${studentId} was not found.`);
    }
    throw new ToolError(
      "forbidden",
      `You are not authorized to access records for student ${studentId}.`
    );
  }

  if (!student) {
    throw new ToolError("not_found", `Student ${studentId} was not found.`);
  }

  return student;
}

/**
 * Enforces session lookup + student-level RBAC.
 */
export function authorizeSession(store, caller, rawSessionId) {
  if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
    throw new ToolError("invalid_request", "session_id must be a non-empty string.");
  }
  const sessionId = rawSessionId.trim().toUpperCase();
  const session = store.sessions.get(sessionId);

  if (!session) {
    throw new ToolError("not_found", `Session ${sessionId} was not found.`);
  }

  const student = authorizeStudent(store, caller, session.student_id);
  return { session, student };
}

/**
 * Validates strict YYYY-MM-DD calendar date strings.
 */
export function parseStrictDate(dateStr, fieldName) {
  if (typeof dateStr !== "string" || !ISO_DATE_ONLY_RE.test(dateStr.trim())) {
    throw new ToolError("invalid_request", `${fieldName} must be a valid YYYY-MM-DD date.`);
  }
  const trimmed = dateStr.trim();
  const dt = DateTime.fromISO(trimmed, { zone: "Asia/Kolkata" });
  if (!dt.isValid) {
    throw new ToolError("invalid_request", `${fieldName} is not a valid calendar date.`);
  }
  return trimmed;
}

/**
 * Checks whether an IST DateTime falls in the winter break (30 Dec to 3 Jan inclusive).
 */
function isWinterBreak(dt) {
  return (dt.month === 12 && dt.day >= 30) || (dt.month === 1 && dt.day <= 3);
}

/**
 * Enforces all operational safety and policy rules before rescheduling a session.
 */
export function validateReschedule(store, session, student, rawNewDatetime) {
  if (typeof rawNewDatetime !== "string" || !rawNewDatetime.trim()) {
    throw new ToolError("invalid_request", "new_datetime must be a non-empty ISO-8601 string.");
  }
  const newDatetimeStr = rawNewDatetime.trim();

  // Require an explicit time and timezone offset rather than guessing IST vs UTC
  if (!newDatetimeStr.includes("T") || !EXPLICIT_OFFSET_RE.test(newDatetimeStr)) {
    throw new ToolError(
      "needs_clarification",
      "Please provide new_datetime with both a time and an explicit timezone offset (e.g. 2026-12-28T17:30:00+05:30)."
    );
  }

  const parsedNew = DateTime.fromISO(newDatetimeStr, { setZone: true });
  if (!parsedNew.isValid) {
    throw new ToolError("invalid_request", "new_datetime is not a valid ISO-8601 date/time.");
  }
  const newStart = parsedNew.setZone(store.timezone);

  if (student.status === "paused") {
    throw new ToolError(
      "invalid_request",
      `Cannot reschedule session ${session.session_id} while student ${student.student_id}'s programme is paused.`
    );
  }

  if (session.status !== "scheduled") {
    throw new ToolError(
      "invalid_request",
      `Session ${session.session_id} cannot be rescheduled because its status is '${session.status}'.`
    );
  }

  const origStart = DateTime.fromISO(session.start, { setZone: true }).setZone(store.timezone);
  if (origStart <= store.now) {
    throw new ToolError(
      "invalid_request",
      `Session ${session.session_id} is already in the past and cannot be rescheduled.`
    );
  }

  // Per FAQ F017: at least 12 hours' notice
  const hoursUntilOrig = origStart.diff(store.now, "hours").hours;
  if (hoursUntilOrig < MIN_RESCHEDULE_NOTICE_HOURS) {
    throw new ToolError(
      "invalid_request",
      `Sessions can only be rescheduled with at least ${MIN_RESCHEDULE_NOTICE_HOURS} hours' notice.`
    );
  }

  if (newStart <= store.now) {
    throw new ToolError("invalid_request", "Cannot reschedule a session into the past.");
  }

  const hoursUntilNew = newStart.diff(store.now, "hours").hours;
  if (hoursUntilNew < MIN_RESCHEDULE_NOTICE_HOURS) {
    throw new ToolError(
      "invalid_request",
      `New session time must be at least ${MIN_RESCHEDULE_NOTICE_HOURS} hours from now.`
    );
  }

  if (newStart.toMillis() === origStart.toMillis()) {
    throw new ToolError(
      "invalid_request",
      "new_datetime matches the session's current scheduled start time."
    );
  }

  // Per FAQ F016: no sessions from 30 December to 3 January
  const newEnd = newStart.plus({ minutes: Math.max(0, session.duration_min - 1) });
  if (isWinterBreak(newStart) || isWinterBreak(newEnd)) {
    throw new ToolError(
      "invalid_request",
      "No sessions can be scheduled during the winter break (30 December to 3 January)."
    );
  }

  // Per FAQ F017: up to 3 reschedules per student per month
  const actionMonth = store.now.toFormat("yyyy-MM");
  if (store.getMonthlyRescheduleCount(student.student_id, actionMonth) >= MAX_RESCHEDULES_PER_MONTH) {
    throw new ToolError(
      "invalid_request",
      `Student ${student.student_id} has reached the monthly limit of ${MAX_RESCHEDULES_PER_MONTH} reschedules.`
    );
  }

  // Prevent overlapping active sessions for the student or the mentor
  const newStartMs = newStart.toMillis();
  const newEndMs = newStartMs + session.duration_min * 60_000;

  for (const other of store.sessions.values()) {
    if (other.session_id === session.session_id || other.status !== "scheduled") {
      continue;
    }
    const otherStartMs = DateTime.fromISO(other.start, { setZone: true }).toMillis();
    const otherEndMs = otherStartMs + other.duration_min * 60_000;

    if (newStartMs < otherEndMs && otherStartMs < newEndMs) {
      if (other.student_id === session.student_id) {
        throw new ToolError(
          "invalid_request",
          `Student ${student.student_id} already has another scheduled session (${other.session_id}) overlapping that time.`
        );
      }
      if (other.mentor_id === session.mentor_id) {
        throw new ToolError(
          "invalid_request",
          `Mentor ${session.mentor_name} already has another scheduled session overlapping that time.`
        );
      }
    }
  }

  return newStart;
}

/**
 * Strips internal-only fields and formats responses to match sample_calls.json.
 */
export function serializeStudent(student) {
  return {
    student_id: student.student_id,
    name: student.name,
    grade: student.grade,
    coach_id: student.coach_id,
    status: student.status,
  };
}

export function serializeSession(session) {
  return {
    session_id: session.session_id,
    student_id: session.student_id,
    type: session.type,
    mentor_name: session.mentor_name,
    start: session.start,
    duration_min: session.duration_min,
    status: session.status,
    summary: session.summary_for_family ? session.summary_for_family : null,
  };
}

export function serializeProgressEntry(entry) {
  return {
    log_id: entry.log_id,
    student_id: entry.student_id,
    date: entry.date,
    text: entry.text,
  };
}

export function serializeFaq(faq) {
  return {
    faq_id: faq.faq_id,
    question: faq.question,
    answer: faq.answer,
    updated_at: faq.updated_at,
  };
}

export function filterFaqsForRole(faqs, role) {
  if (role === "coach") {
    return faqs;
  }
  return faqs.filter((f) => f.audience !== "internal");
}
