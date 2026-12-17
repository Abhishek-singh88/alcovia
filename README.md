# Alcovia Assistant Tool Layer

HTTP tool-execution service (Node.js + Express + Zod + Luxon) enforcing authorization, data integrity, and operational safety behind Alcovia's AI assistant.

## Running & Testing

```bash
npm install   # first time only
npm start     # starts HTTP service on http://0.0.0.0:3000 (override with PORT=...)
npm test      # runs the Vitest + Supertest suite
```

Endpoints: `GET /tools`, `POST /tools/<tool_name>`, and `POST /reset`.

---

## Architecture

- **`src/store.js`**: Loads `data/*.json` and `meta.json` (`now`) into an isolated, normalized in-memory store on startup and on `POST /reset`, never mutating `data/*.json` on disk. Appends successful write actions to `actions_log.jsonl`.
- **`src/policy.js`**: Single enforcement point for caller authentication (`teen` / `parent` / `coach`), student/session RBAC, field redaction, strict date parsing, and all rescheduling safety rules.
- **`src/tools.js`**: Central registry defining each tool's Zod schema (converted to JSON Schema for `GET /tools`), LLM-oriented description, and handler.
- **`src/app.js` & `src/server.js`**: Express HTTP layer mapping `ToolError` codes (`forbidden`, `not_found`, `invalid_request`, `needs_clarification`) to the required `{ ok, data / error }` envelope.

---

## What I Found in `data/`

1. **Messy IDs, whitespace, and duplicates:**
   - `students.json`: `ST011` is `" aarav khanna"` (leading space + lowercase), colliding on first name with `ST003` (`Aarav Mehta`), both under coach `C02`.
   - `progress_logs.json`: `L010` uses lowercase `"student_id": "st003"`.
   - `sessions.json`: `S057` appears twice identically.
2. **Timezone & status mismatches (`meta.json` `now` = `2026-12-21T10:00:00+05:30`):**
   - `S007` (`2026-12-21T06:00:00Z`) and `S008` (`2026-12-20T12:30:00Z`) are in UTC (`Z`), not `+05:30`. In IST, `S007` is `11:30+05:30` (1.5 hours after `now`).
   - `S006` (`ST002`, `2026-12-15T17:00:00+05:30`) still has `status: "scheduled"` even though it is in the past and its `internal_note` says it already happened.
   - `S009` (`ST004`, `2026-12-23`) is in the future with `status: "cancelled"`.
   - `S068` (`ST015`) is already scheduled on `2027-01-03`, inside the winter break noted in `F016`.
3. **Missing / special student states & multi-links:**
   - `ST015` (joined `2026-12-14`) has no roadmap in `roadmaps.json` and no entries in `progress_logs.json`.
   - `ST013` has `status: "paused"`.
   - `P004` has two linked students (`ST005`, `ST006`); `ST008` has two linked parents (`P006`, `P007`).
4. **Sensitive fields & conflicting/internal FAQs:**
   - `sessions.json` contains `internal_note` and `mentor_id`; `progress_logs.json` contains `logged_by` (all omitted in `sample_calls.json`).
   - `faqs.json` has `audience: "internal"` entries (`F020`, `F021`) and outdated duplicate questions (`F002` superseded by `F017`; `F003` superseded by `F018`).

---

## Assumptions & Decisions

- **Strict privacy & non-enumeration:** Callers are verified against their role table (`students`, `parents`, `coaches`), and links are cross-checked on both sides. Teens and parents receive `forbidden` for any unlinked `student_id` (even nonexistent IDs) so callers cannot probe valid IDs; coaches receive `not_found` for unknown IDs and `forbidden` for another coach's students.
- **Field redaction & audience filtering:** `internal_note`, `mentor_id`, and `logged_by` are stripped at serialization time (`summary_for_family` maps to `summary` or `null`). `audience: "internal"` FAQs are hidden from `teen` and `parent` callers.
- **No guessing:** Missing roadmaps (`ST015`) and unmatched FAQ queries return `not_found` instead of fabricating goals or returning a nearest unrelated FAQ. Ambiguous `reschedule_session` timestamps without a time or explicit timezone offset return `needs_clarification`.
- **Up-to-date FAQ deduplication:** When `faqs.json` has multiple entries for the same normalized question, only the most recent `updated_at` entry is indexed (`F017` over `F002`, `F018` over `F003`).
- **Time & rescheduling rules (from `meta.json` and FAQs `F016`/`F017`):**
  - `list_sessions(status="upcoming")` requires `start > now` and `status === "scheduled"` (excluding past `S006` and cancelled `S009`); `past` checks `start <= now || status === "completed"`.
  - `reschedule_session` refuses paused students (`ST013`), non-`scheduled` or past sessions (`S006`, `S009`), sessions/targets with `< 12` hours' notice from `now` (`S007`), targets during the winter break (`30 Dec`–`3 Jan` IST), >3 reschedules per student in the current month, and student or mentor time overlaps. (Existing `S068` is left readable as baseline data.)
