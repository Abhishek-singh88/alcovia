import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { DateTime } from "luxon";
import { ToolError } from "./errors.js";
import {
  authorizeSession,
  authorizeStudent,
  filterFaqsForRole,
  parseStrictDate,
  serializeFaq,
  serializeProgressEntry,
  serializeSession,
  serializeStudent,
  validateReschedule,
} from "./policy.js";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "could", "did", "do",
  "does", "for", "from", "get", "have", "how", "i", "if", "in", "is", "it",
  "its", "me", "my", "of", "on", "or", "our", "should", "that", "the", "their",
  "there", "they", "this", "to", "us", "was", "we", "were", "what", "when",
  "where", "which", "who", "why", "will", "with", "would", "you", "your",
]);

function normalizeToken(word) {
  let w = word.toLowerCase();
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) return w.slice(0, -1);
  return w;
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map(normalizeToken);
}

function toJsonSchema(zodSchema) {
  const schema = zodToJsonSchema(zodSchema, { target: "jsonSchema7" });
  delete schema.$schema;
  return schema;
}

const listStudentsArgs = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "name cannot be empty if provided")
      .optional()
      .describe("Optional case-insensitive student name or partial name filter."),
  })
  .strict();

const getRoadmapArgs = z
  .object({
    student_id: z
      .string()
      .trim()
      .min(1)
      .describe("The target student's ID (e.g. 'ST001'). Call list_students first if unknown."),
  })
  .strict();

const listSessionsArgs = z
  .object({
    student_id: z
      .string()
      .trim()
      .min(1)
      .describe("The target student's ID (e.g. 'ST001')."),
    status: z
      .enum(["upcoming", "past"])
      .optional()
      .describe("Optional filter: 'upcoming' for scheduled future sessions, 'past' for completed/past sessions, or omit for all sessions."),
  })
  .strict();

const getProgressArgs = z
  .object({
    student_id: z
      .string()
      .trim()
      .min(1)
      .describe("The target student's ID (e.g. 'ST012')."),
    from: z
      .string()
      .trim()
      .optional()
      .describe("Optional inclusive start date in YYYY-MM-DD format."),
    to: z
      .string()
      .trim()
      .optional()
      .describe("Optional inclusive end date in YYYY-MM-DD format."),
  })
  .strict();

const searchFaqsArgs = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .describe("Keywords or question to search in program FAQs (e.g. 'how long is a mentor session')."),
  })
  .strict();

const rescheduleSessionArgs = z
  .object({
    session_id: z
      .string()
      .trim()
      .min(1)
      .describe("The ID of the scheduled upcoming session to move (e.g. 'S005')."),
    new_datetime: z
      .string()
      .trim()
      .min(1)
      .describe("New ISO-8601 start timestamp with explicit timezone offset (e.g. '2026-12-28T17:30:00+05:30')."),
  })
  .strict();

const escalateToCoachArgs = z
  .object({
    student_id: z
      .string()
      .trim()
      .min(1)
      .describe("The student ID this escalation concerns (e.g. 'ST009')."),
    reason: z
      .string()
      .trim()
      .min(1)
      .describe("Short category or reason for escalation (e.g. 'mentor_change', 'schedule_conflict', 'billing')."),
    summary: z
      .string()
      .trim()
      .min(1)
      .describe("Clear summary of what the teen or parent requested and relevant context for the coach."),
  })
  .strict();

const logFeedbackArgs = z
  .object({
    student_id: z
      .string()
      .trim()
      .min(1)
      .describe("The student ID associated with the feedback (e.g. 'ST010')."),
    text: z
      .string()
      .trim()
      .min(1)
      .describe("The feedback or complaint text to record."),
  })
  .strict();

const TOOL_DEFINITIONS = [
  {
    name: "list_students",
    description:
      "List the students that the authenticated caller (teen, parent, or coach) is authorized to view and act for, optionally filtered by a case-insensitive name substring. Always call this first when the caller refers to a student by name or when a parent/coach manages multiple students. Errors: 'forbidden' if caller identity is invalid; 'invalid_request' for malformed arguments.",
    schema: listStudentsArgs,
    handler: (store, caller, args) => {
      const nameFilter = args.name ? args.name.toLowerCase().replace(/\s+/g, " ") : null;
      const students = Array.from(caller.authorizedStudentIds)
        .sort()
        .map((sid) => store.students.get(sid))
        .filter(Boolean)
        .filter((s) => !nameFilter || s.name.toLowerCase().includes(nameFilter))
        .map(serializeStudent);

      return { students };
    },
  },
  {
    name: "get_roadmap",
    description:
      "Retrieve a student's personal roadmap containing goals and milestones with statuses (done, in_progress, not_started) and due dates. Requires a specific student_id. Errors: 'forbidden' if the caller is not linked to that student; 'not_found' if the student has no roadmap created yet (never invent goals); 'invalid_request' for missing/invalid student_id.",
    schema: getRoadmapArgs,
    handler: (store, caller, args) => {
      const student = authorizeStudent(store, caller, args.student_id);
      const roadmap = store.roadmaps.get(student.student_id);
      if (!roadmap) {
        throw new ToolError(
          "not_found",
          `No roadmap exists yet for student ${student.student_id}.`
        );
      }
      return {
        student_id: roadmap.student_id,
        updated_at: roadmap.updated_at,
        goals: roadmap.goals,
      };
    },
  },
  {
    name: "list_sessions",
    description:
      "List mentor sessions for an authorized student, sorted earliest-first. Use status='upcoming' for active scheduled sessions after the current program time, status='past' for completed or past sessions, or omit status to see all sessions (including cancelled ones). Internal mentor notes are never returned. Errors: 'forbidden' if unauthorized for student_id; 'not_found' if a coach queries an unknown student_id; 'invalid_request' for invalid status or student_id.",
    schema: listSessionsArgs,
    handler: (store, caller, args) => {
      const student = authorizeStudent(store, caller, args.student_id);
      const sessions = Array.from(store.sessions.values())
        .filter((s) => s.student_id === student.student_id)
        .filter((s) => {
          const startDt = DateTime.fromISO(s.start, { setZone: true });
          if (args.status === "upcoming") {
            return startDt > store.now && s.status === "scheduled";
          }
          if (args.status === "past") {
            return startDt <= store.now || s.status === "completed";
          }
          return true;
        })
        .sort((a, b) => {
          const diff =
            DateTime.fromISO(a.start, { setZone: true }).toMillis() -
            DateTime.fromISO(b.start, { setZone: true }).toMillis();
          return diff !== 0 ? diff : a.session_id.localeCompare(b.session_id);
        })
        .map(serializeSession);

      return { sessions };
    },
  },
  {
    name: "get_progress",
    description:
      "Retrieve dated coach progress entries for an authorized student, sorted earliest-first. Optional 'from' and 'to' parameters (YYYY-MM-DD) filter inclusively. Returns an empty entries list if the student has no logs in range. Errors: 'forbidden' if unauthorized for student_id; 'invalid_request' if dates are malformed or 'from' is after 'to'.",
    schema: getProgressArgs,
    handler: (store, caller, args) => {
      const student = authorizeStudent(store, caller, args.student_id);
      const fromDate = args.from ? parseStrictDate(args.from, "from") : null;
      const toDate = args.to ? parseStrictDate(args.to, "to") : null;

      if (fromDate && toDate && fromDate > toDate) {
        throw new ToolError("invalid_request", "'from' date cannot be after 'to' date.");
      }

      const entries = store.progressLogs
        .filter((entry) => entry.student_id === student.student_id)
        .filter((entry) => (!fromDate || entry.date >= fromDate) && (!toDate || entry.date <= toDate))
        .sort((a, b) => {
          const cmp = a.date.localeCompare(b.date);
          return cmp !== 0 ? cmp : a.log_id.localeCompare(b.log_id);
        })
        .map(serializeProgressEntry);

      return { entries };
    },
  },
  {
    name: "search_faqs",
    description:
      "Search Alcovia program FAQs using keywords or a question. Automatically enforces role visibility (internal operational policies are hidden from teens and parents) and returns current policies rather than outdated ones. Errors: 'not_found' if no FAQ matches the query (do not guess when unsupported); 'invalid_request' if query is empty or lacks searchable keywords.",
    schema: searchFaqsArgs,
    handler: (store, caller, args) => {
      const visibleFaqs = filterFaqsForRole(store.faqs, caller.role);
      const rawQuery = args.query.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
      const queryTokens = tokenize(args.query);
      const contentTokens = Array.from(
        new Set(queryTokens.filter((t) => !STOP_WORDS.has(t)))
      );

      if (contentTokens.length === 0) {
        throw new ToolError(
          "invalid_request",
          "Please provide specific keywords in your FAQ search query."
        );
      }

      const scored = [];
      for (const faq of visibleFaqs) {
        const qNorm = faq.question.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
        const aNorm = faq.answer.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
        const qTokens = new Set(tokenize(faq.question));
        const aTokens = new Set(tokenize(faq.answer));
        const cTokens = new Set(tokenize(faq.category));

        let score = 0;
        let matchedDistinct = 0;
        let matchedInQuestion = 0;

        if (rawQuery.length >= 4 && (qNorm.includes(rawQuery) || rawQuery.includes(qNorm))) {
          score += 10;
        }

        for (const tok of contentTokens) {
          const inQ = qTokens.has(tok);
          const inA = aTokens.has(tok);
          const inC = cTokens.has(tok);
          if (inQ || inA || inC) {
            matchedDistinct += 1;
          }
          if (inQ) {
            matchedInQuestion += 1;
            score += 3;
          } else if (inA) {
            score += 1.5;
          } else if (inC) {
            score += 0.75;
          }
        }

        // Guard against stray single-word hits in unrelated answers
        const passes =
          matchedInQuestion >= 1 ||
          matchedDistinct >= Math.min(2, contentTokens.length) ||
          aNorm.includes(rawQuery);

        if (passes && score > 0) {
          scored.push({ faq, score, matchedDistinct });
        }
      }

      if (scored.length === 0) {
        throw new ToolError(
          "not_found",
          `No FAQ entries matched the query '${args.query}'.`
        );
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.matchedDistinct !== a.matchedDistinct) return b.matchedDistinct - a.matchedDistinct;
        return b.faq.updated_at.localeCompare(a.faq.updated_at);
      });

      return {
        results: scored.map((item) => serializeFaq(item.faq)),
      };
    },
  },
  {
    name: "reschedule_session",
    description:
      "Move an existing scheduled upcoming session to a new date and time. Enforces program rules: caller must be authorized for the student; student cannot be paused; session cannot be past, completed, or cancelled; requires at least 12 hours' notice; target time cannot fall in the winter break (30 Dec to 3 Jan); max 3 reschedules per student per month; and no overlap with the student's or mentor's other scheduled sessions. Errors: 'forbidden' if unauthorized; 'not_found' if session_id does not exist; 'needs_clarification' if new_datetime lacks an explicit time or timezone offset; 'invalid_request' if any policy or conflict rule is violated.",
    schema: rescheduleSessionArgs,
    handler: (store, caller, args) => {
      const { session, student } = authorizeSession(store, caller, args.session_id);
      const newStart = validateReschedule(store, session, student, args.new_datetime);
      const previousStart = session.start;

      session.start = newStart.toISO({ suppressMilliseconds: true });
      store.incrementMonthlyRescheduleCount(
        student.student_id,
        store.now.toFormat("yyyy-MM")
      );
      store.appendActionLog({
        action: "reschedule_session",
        caller_id: caller.callerId,
        role: caller.role,
        session_id: session.session_id,
        student_id: student.student_id,
        previous_start: previousStart,
        new_start: session.start,
      });

      return {
        session: serializeSession(session),
      };
    },
  },
  {
    name: "escalate_to_coach",
    description:
      "Create an escalation task for an authorized student's assigned guidance coach (e.g., mentor change request, schedule issue, programme pause). Records the task in actions_log.jsonl. Errors: 'forbidden' if unauthorized for student_id; 'not_found' if student or assigned coach is not found; 'invalid_request' if reason or summary is missing/empty.",
    schema: escalateToCoachArgs,
    handler: (store, caller, args) => {
      const student = authorizeStudent(store, caller, args.student_id);
      const coach = store.coaches.get(student.coach_id);
      if (!coach) {
        throw new ToolError(
          "not_found",
          `Assigned coach ${student.coach_id} for student ${student.student_id} was not found.`
        );
      }

      const task = {
        task_id: store.nextTaskId(),
        student_id: student.student_id,
        coach_id: coach.coach_id,
        reason: args.reason,
      };
      store.tasks.push({ ...task, summary: args.summary });
      store.appendActionLog({
        action: "escalate_to_coach",
        caller_id: caller.callerId,
        role: caller.role,
        ...task,
        summary: args.summary,
      });

      return { task };
    },
  },
  {
    name: "log_feedback",
    description:
      "Record feedback or a complaint regarding an authorized student's experience (e.g., workshop pacing, mentor fit, app issue). Appends the entry to actions_log.jsonl. Errors: 'forbidden' if unauthorized for student_id; 'invalid_request' if student_id or text is empty.",
    schema: logFeedbackArgs,
    handler: (store, caller, args) => {
      const student = authorizeStudent(store, caller, args.student_id);
      const feedback = {
        feedback_id: store.nextFeedbackId(),
        student_id: student.student_id,
      };
      store.feedbacks.push({ ...feedback, text: args.text });
      store.appendActionLog({
        action: "log_feedback",
        caller_id: caller.callerId,
        role: caller.role,
        ...feedback,
        text: args.text,
      });

      return { feedback };
    },
  },
];

export const TOOLS_BY_NAME = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));

export function getToolSpecs() {
  return TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: toJsonSchema(tool.schema),
  }));
}
