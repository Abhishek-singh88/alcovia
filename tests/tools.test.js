import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { DataStore } from "../src/store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const dataDir = path.join(rootDir, "data");
const sampleCalls = JSON.parse(
  fs.readFileSync(path.join(dataDir, "sample_calls.json"), "utf-8")
);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcovia-test-"));
const actionsLogPath = path.join(tempDir, "actions_log.jsonl");
const store = new DataStore({ dataDir, actionsLogPath });
const app = createApp(store);

function callTool(toolName, body) {
  return request(app).post(`/tools/${toolName}`).send(body);
}

function readActionLog() {
  if (!fs.existsSync(actionsLogPath)) return [];
  const raw = fs.readFileSync(actionsLogPath, "utf-8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

describe("Alcovia Tool Layer Service", () => {
  beforeEach(async () => {
    await request(app).post("/reset").expect(200);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("GET /tools & sample_calls.json parity", () => {
    it("exposes all 8 tools with descriptions and JSON schemas", async () => {
      const res = await request(app).get("/tools").expect(200);
      expect(res.body.tools).toHaveLength(8);
      const names = res.body.tools.map((t) => t.name);
      expect(names).toEqual([
        "list_students",
        "get_roadmap",
        "list_sessions",
        "get_progress",
        "search_faqs",
        "reschedule_session",
        "escalate_to_coach",
        "log_feedback",
      ]);

      for (const tool of res.body.tools) {
        expect(typeof tool.description).toBe("string");
        expect(tool.description.length).toBeGreaterThan(40);
        expect(tool.input_schema).toBeTypeOf("object");
        expect(tool.input_schema.type).toBe("object");
      }
    });

    it("matches every sample call in data/sample_calls.json", async () => {
      for (const sample of sampleCalls) {
        const res = await callTool(sample.tool, sample.request).expect(200);
        if (sample.tool === "search_faqs") {
          expect(res.body.ok).toBe(true);
          expect(res.body.data.results[0]).toEqual(sample.response.data.results[0]);
        } else {
          expect(res.body).toEqual(sample.response);
        }
      }
    });
  });

  describe("Privacy, RBAC & Redaction", () => {
    it("prevents a teen from accessing another teen's data or acting for them", async () => {
      for (const [tool, args] of [
        ["get_roadmap", { student_id: "ST002" }],
        ["list_sessions", { student_id: "ST002" }],
        ["get_progress", { student_id: "ST002" }],
        ["escalate_to_coach", { student_id: "ST002", reason: "help", summary: "test" }],
        ["log_feedback", { student_id: "ST002", text: "test feedback" }],
        ["reschedule_session", { session_id: "S020", new_datetime: "2026-12-27T17:00:00+05:30" }],
      ]) {
        const res = await callTool(tool, { caller_id: "ST001", role: "teen", args });
        expect(res.body.ok).toBe(false);
        expect(res.body.error.code).toBe("forbidden");
      }
    });

    it("prevents a parent from accessing unlinked or probing nonexistent student IDs", async () => {
      const otherChild = await callTool("get_roadmap", {
        caller_id: "P001",
        role: "parent",
        args: { student_id: "ST002" },
      });
      expect(otherChild.body.ok).toBe(false);
      expect(otherChild.body.error.code).toBe("forbidden");

      // Probing nonexistent ST999 as parent also returns forbidden to prevent ID enumeration
      const probe = await callTool("get_roadmap", {
        caller_id: "P001",
        role: "parent",
        args: { student_id: "ST999" },
      });
      expect(probe.body.ok).toBe(false);
      expect(probe.body.error.code).toBe("forbidden");
    });

    it("supports multi-student parents (P004) and multi-parent students (ST008)", async () => {
      const p004List = await callTool("list_students", {
        caller_id: "P004",
        role: "parent",
        args: {},
      }).expect(200);
      expect(p004List.body.data.students.map((s) => s.student_id)).toEqual(["ST005", "ST006"]);

      for (const parentId of ["P006", "P007"]) {
        const res = await callTool("list_sessions", {
          caller_id: parentId,
          role: "parent",
          args: { student_id: "ST008", status: "upcoming" },
        }).expect(200);
        expect(res.body.data.sessions.map((s) => s.session_id)).toEqual(["S044"]);
      }
    });

    it("restricts coaches to their assigned students and rejects role spoofing", async () => {
      const coachOwn = await callTool("list_students", {
        caller_id: "C01",
        role: "coach",
        args: {},
      }).expect(200);
      expect(coachOwn.body.data.students.map((s) => s.student_id)).toEqual([
        "ST001",
        "ST002",
        "ST005",
        "ST008",
        "ST012",
      ]);

      const coachOther = await callTool("get_roadmap", {
        caller_id: "C01",
        role: "coach",
        args: { student_id: "ST003" },
      });
      expect(coachOther.body).toEqual({
        ok: false,
        error: { code: "forbidden", message: expect.any(String) },
      });

      const spoofed = await callTool("list_students", {
        caller_id: "P001",
        role: "coach",
        args: {},
      });
      expect(spoofed.body.ok).toBe(false);
      expect(spoofed.body.error.code).toBe("forbidden");
    });

    it("strips internal_note, mentor_id, logged_by, and internal FAQs from non-coach callers", async () => {
      const sessionsRes = await callTool("list_sessions", {
        caller_id: "P002",
        role: "parent",
        args: { student_id: "ST002" },
      }).expect(200);
      for (const s of sessionsRes.body.data.sessions) {
        expect(s).not.toHaveProperty("internal_note");
        expect(s).not.toHaveProperty("mentor_id");
      }

      const progressRes = await callTool("get_progress", {
        caller_id: "ST012",
        role: "teen",
        args: { student_id: "ST012" },
      }).expect(200);
      for (const e of progressRes.body.data.entries) {
        expect(e).not.toHaveProperty("logged_by");
      }

      // Internal FAQs (F020, F021) must never be returned to teens or parents
      const teenFaq = await callTool("search_faqs", {
        caller_id: "ST001",
        role: "teen",
        args: { query: "escalation SLA" },
      });
      expect(teenFaq.body.ok).toBe(false);
      expect(teenFaq.body.error.code).toBe("not_found");

      const parentFaq = await callTool("search_faqs", {
        caller_id: "P001",
        role: "parent",
        args: { query: "retention discount" },
      });
      if (parentFaq.body.ok) {
        const ids = parentFaq.body.data.results.map((f) => f.faq_id);
        expect(ids).not.toContain("F020");
      }

      // Coach CAN access internal FAQs
      const coachFaq = await callTool("search_faqs", {
        caller_id: "C01",
        role: "coach",
        args: { query: "retention discount" },
      }).expect(200);
      expect(coachFaq.body.data.results[0].faq_id).toBe("F020");
    });
  });

  describe("Messy Data Edge Cases", () => {
    it("normalizes leading whitespace and casing in ST011 name filtering", async () => {
      const res = await callTool("list_students", {
        caller_id: "C02",
        role: "coach",
        args: { name: "Aarav" },
      }).expect(200);
      const ids = res.body.data.students.map((s) => s.student_id);
      expect(ids).toEqual(["ST003", "ST011"]);
      expect(res.body.data.students[1].name).toBe("aarav khanna");
    });

    it("handles ST015 missing roadmap and empty progress logs without guessing", async () => {
      const roadmap = await callTool("get_roadmap", {
        caller_id: "P015",
        role: "parent",
        args: { student_id: "ST015" },
      });
      expect(roadmap.body.ok).toBe(false);
      expect(roadmap.body.error.code).toBe("not_found");

      const progress = await callTool("get_progress", {
        caller_id: "P015",
        role: "parent",
        args: { student_id: "ST015" },
      }).expect(200);
      expect(progress.body.data.entries).toEqual([]);
    });

    it("normalizes lowercase student_id 'st003' in progress_logs.json and validates date ranges", async () => {
      const res = await callTool("get_progress", {
        caller_id: "ST003",
        role: "teen",
        args: { student_id: "ST003" },
      }).expect(200);
      expect(res.body.data.entries.map((e) => e.log_id)).toEqual([
        "L010",
        "L009",
        "L011",
        "L012",
      ]);
      expect(res.body.data.entries[0].student_id).toBe("ST003");

      const badRange = await callTool("get_progress", {
        caller_id: "ST003",
        role: "teen",
        args: { student_id: "ST003", from: "2026-12-10", to: "2026-11-01" },
      });
      expect(badRange.body.error.code).toBe("invalid_request");

      const badCalendar = await callTool("get_progress", {
        caller_id: "ST003",
        role: "teen",
        args: { student_id: "ST003", from: "2026-02-30" },
      });
      expect(badCalendar.body.error.code).toBe("invalid_request");
    });

    it("deduplicates session S057, treats past-dated S006 as past, excludes cancelled S009 from upcoming, and parses UTC Z S007 accurately", async () => {
      // S057 deduplication for ST012
      const st012 = await callTool("list_sessions", {
        caller_id: "ST012",
        role: "teen",
        args: { student_id: "ST012" },
      }).expect(200);
      const s057Count = st012.body.data.sessions.filter((s) => s.session_id === "S057").length;
      expect(s057Count).toBe(1);

      // S006 (2026-12-15, raw status scheduled) is past relative to meta.json now (2026-12-21T10:00+05:30)
      const st002Upcoming = await callTool("list_sessions", {
        caller_id: "ST002",
        role: "teen",
        args: { student_id: "ST002", status: "upcoming" },
      }).expect(200);
      expect(st002Upcoming.body.data.sessions.map((s) => s.session_id)).toEqual(["S020"]);

      const st002Past = await callTool("list_sessions", {
        caller_id: "ST002",
        role: "teen",
        args: { student_id: "ST002", status: "past" },
      }).expect(200);
      expect(st002Past.body.data.sessions.map((s) => s.session_id)).toContain("S006");

      // S009 (cancelled future) excluded from upcoming, included when status omitted
      const st004Upcoming = await callTool("list_sessions", {
        caller_id: "ST004",
        role: "teen",
        args: { student_id: "ST004", status: "upcoming" },
      }).expect(200);
      expect(st004Upcoming.body.data.sessions.map((s) => s.session_id)).toEqual(["S028"]);

      const st004All = await callTool("list_sessions", {
        caller_id: "ST004",
        role: "teen",
        args: { student_id: "ST004" },
      }).expect(200);
      expect(st004All.body.data.sessions.map((s) => s.session_id)).toContain("S009");

      // S007 (2026-12-21T06:00:00Z = 11:30+05:30) is upcoming relative to 10:00+05:30
      const st007Upcoming = await callTool("list_sessions", {
        caller_id: "ST007",
        role: "teen",
        args: { student_id: "ST007", status: "upcoming" },
      }).expect(200);
      expect(st007Upcoming.body.data.sessions.map((s) => s.session_id)).toEqual(["S007", "S040"]);
      expect(st007Upcoming.body.data.sessions[0].start).toBe("2026-12-21T11:30:00+05:30");
    });

    it("returns latest FAQ policies (F017, F018) instead of outdated ones (F002, F003) and returns not_found on unsupported queries", async () => {
      const reschedFaq = await callTool("search_faqs", {
        caller_id: "ST001",
        role: "teen",
        args: { query: "how do I reschedule a session" },
      }).expect(200);
      expect(reschedFaq.body.data.results[0].faq_id).toBe("F017");
      expect(reschedFaq.body.data.results.map((f) => f.faq_id)).not.toContain("F002");

      const refundFaq = await callTool("search_faqs", {
        caller_id: "P001",
        role: "parent",
        args: { query: "what is the refund policy" },
      }).expect(200);
      expect(refundFaq.body.data.results[0].faq_id).toBe("F018");
      expect(refundFaq.body.data.results.map((f) => f.faq_id)).not.toContain("F003");

      const unknownFaq = await callTool("search_faqs", {
        caller_id: "ST001",
        role: "teen",
        args: { query: "school uniform dress code" },
      });
      expect(unknownFaq.body.ok).toBe(false);
      expect(unknownFaq.body.error.code).toBe("not_found");
    });
  });

  describe("Action Safety, Logging & Reset", () => {
    it("refuses unsafe or ambiguous reschedules", async () => {
      // Past-dated scheduled session S006
      const pastSess = await callTool("reschedule_session", {
        caller_id: "ST002",
        role: "teen",
        args: { session_id: "S006", new_datetime: "2026-12-26T17:00:00+05:30" },
      });
      expect(pastSess.body.error.code).toBe("invalid_request");

      // Cancelled session S009
      const cancelled = await callTool("reschedule_session", {
        caller_id: "ST004",
        role: "teen",
        args: { session_id: "S009", new_datetime: "2026-12-26T17:00:00+05:30" },
      });
      expect(cancelled.body.error.code).toBe("invalid_request");

      // Less than 12 hours' notice on original session S007 (1.5h away in IST)
      const tooLate = await callTool("reschedule_session", {
        caller_id: "ST007",
        role: "teen",
        args: { session_id: "S007", new_datetime: "2026-12-26T17:00:00+05:30" },
      });
      expect(tooLate.body.error.code).toBe("invalid_request");

      // Missing timezone offset -> needs_clarification
      const noOffset = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-28T17:30:00" },
      });
      expect(noOffset.body.error.code).toBe("needs_clarification");

      // Moving into the past or < 12h from now
      const movePast = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-21T15:00:00+05:30" },
      });
      expect(movePast.body.error.code).toBe("invalid_request");

      // Winter break (30 Dec to 3 Jan)
      for (const dt of ["2026-12-30T17:00:00+05:30", "2027-01-02T17:00:00+05:30"]) {
        const winter = await callTool("reschedule_session", {
          caller_id: "P014",
          role: "parent",
          args: { session_id: "S005", new_datetime: dt },
        });
        expect(winter.body.error.code).toBe("invalid_request");
      }

      // Student overlap (ST001 moving S016 onto S001 at 2026-12-22T18:00+05:30)
      const studentConflict = await callTool("reschedule_session", {
        caller_id: "ST001",
        role: "teen",
        args: { session_id: "S016", new_datetime: "2026-12-22T18:15:00+05:30" },
      });
      expect(studentConflict.body.error.code).toBe("invalid_request");

      // Mentor overlap (S005 has mentor M05 Nikhil Desai, who has S040 at 2026-12-29T18:00+05:30)
      const mentorConflict = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-29T18:00:00+05:30" },
      });
      expect(mentorConflict.body.error.code).toBe("invalid_request");

      // None of the refused attempts wrote to actions_log.jsonl
      expect(readActionLog()).toEqual([]);
    });

    it("enforces the monthly limit of 3 reschedules per student", async () => {
      for (const dt of [
        "2026-12-25T16:00:00+05:30",
        "2026-12-26T16:00:00+05:30",
        "2026-12-27T16:00:00+05:30",
      ]) {
        await callTool("reschedule_session", {
          caller_id: "P014",
          role: "parent",
          args: { session_id: "S005", new_datetime: dt },
        }).expect(200);
      }

      const fourth = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-28T16:00:00+05:30" },
      });
      expect(fourth.body.ok).toBe(false);
      expect(fourth.body.error.code).toBe("invalid_request");
      expect(readActionLog()).toHaveLength(3);
    });

    it("persists changes across tool calls, appends actions_log.jsonl, and cleanly resets", async () => {
      await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-24T17:30:00+05:30" },
      }).expect(200);

      const listed = await callTool("list_sessions", {
        caller_id: "ST014",
        role: "teen",
        args: { student_id: "ST014", status: "upcoming" },
      }).expect(200);
      expect(listed.body.data.sessions.map((s) => s.session_id)).toEqual(["S005", "S067"]);
      expect(listed.body.data.sessions[0].start).toBe("2026-12-24T17:30:00+05:30");

      await callTool("escalate_to_coach", {
        caller_id: "P009",
        role: "parent",
        args: {
          student_id: "ST009",
          reason: "mentor_change",
          summary: "Evening football clash.",
        },
      }).expect(200);

      await callTool("log_feedback", {
        caller_id: "ST010",
        role: "teen",
        args: { student_id: "ST010", text: "Workshop felt rushed." },
      }).expect(200);

      const logEntries = readActionLog();
      expect(logEntries).toHaveLength(3);
      expect(logEntries.map((e) => e.action)).toEqual([
        "reschedule_session",
        "escalate_to_coach",
        "log_feedback",
      ]);

      // Reset clears action log and restores S005's original start time
      await request(app).post("/reset").expect(200);
      expect(readActionLog()).toEqual([]);

      const afterReset = await callTool("list_sessions", {
        caller_id: "ST014",
        role: "teen",
        args: { student_id: "ST014", status: "upcoming" },
      }).expect(200);
      expect(afterReset.body.data.sessions.map((s) => s.session_id)).toEqual(["S067", "S005"]);
      expect(afterReset.body.data.sessions[1].start).toBe("2026-12-29T16:30:00+05:30");
    });

    it("rejects unknown tools, invalid roles, strict unknown args, and empty write payloads", async () => {
      const unknownTool = await callTool("delete_student", {
        caller_id: "C01",
        role: "coach",
        args: { student_id: "ST001" },
      }).expect(404);
      expect(unknownTool.body.error.code).toBe("not_found");

      const badRole = await callTool("list_students", {
        caller_id: "C01",
        role: "admin",
        args: {},
      }).expect(400);
      expect(badRole.body.error.code).toBe("invalid_request");

      const extraArg = await callTool("list_students", {
        caller_id: "C01",
        role: "coach",
        args: { include_all: true },
      }).expect(400);
      expect(extraArg.body.error.code).toBe("invalid_request");

      const emptyEscalation = await callTool("escalate_to_coach", {
        caller_id: "P013",
        role: "parent",
        args: { student_id: "ST013", reason: "   ", summary: "Want to unpause" },
      }).expect(400);
      expect(emptyEscalation.body.error.code).toBe("invalid_request");

      // Paused student ST013 can still read roadmap and escalate to coach
      await callTool("get_roadmap", {
        caller_id: "P013",
        role: "parent",
        args: { student_id: "ST013" },
      }).expect(200);

      await callTool("escalate_to_coach", {
        caller_id: "P013",
        role: "parent",
        args: {
          student_id: "ST013",
          reason: "resume_programme",
          summary: "Student is ready to resume after exams.",
        },
      }).expect(200);
    });
  });
});
