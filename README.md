# Alcovia Assistant Tool Layer

HTTP tool-execution service (Node.js + Express + Zod + Luxon) enforcing access control, data integrity, and operational safety behind Alcovia's AI assistant.

## How to Run

```bash
npm install   # first time only
npm start     # starts on http://0.0.0.0:3000 (override with PORT=...)
npm test      # runs the 16-test Vitest + Supertest suite
```

Exposes `GET /tools`, `POST /tools/<tool_name>`, and `POST /reset` (centralized rules in `src/policy.js`, registry in `src/tools.js`, in-memory store + `actions_log.jsonl` in `src/store.js`).

## What I Found in `data/`

- **Messy text, IDs & duplicates:** `ST011` is `" aarav khanna"` (leading space + lowercase), colliding on first name with `ST003` (`Aarav Mehta`) under coach `C02`; `progress_logs.json` `L010` uses lowercase `"st003"`; `sessions.json` duplicates `S057` identically.
- **Timezone & status mismatches (`meta.json` `now` = `2026-12-21T10:00:00+05:30`):** `S007` (`06:00Z` = `11:30+05:30`, 1.5h after `now`) and `S008` (`12:30Z`) use UTC instead of `+05:30`; `S006` (`2026-12-15`) still has `status: "scheduled"` despite being past; `S009` (`2026-12-23`) is future with `status: "cancelled"`; `S068` (`2027-01-03`) is pre-scheduled inside the winter break.
- **Student states & multi-links:** `ST015` (joined `2026-12-14`) has no roadmap and no progress logs; `ST013` has `status: "paused"`; `P004` links to two students (`ST005`, `ST006`) and `ST008` links to two parents (`P006`, `P007`).
- **Private fields & conflicting FAQs:** `sessions.json` has `internal_note` and `mentor_id`, and `progress_logs.json` has `logged_by` (all omitted in `sample_calls.json`); `faqs.json` includes `audience: "internal"` entries (`F020`, `F021`) and outdated duplicates (`F002` superseded by `F017`; `F003` superseded by `F018`).

## Assumptions & Decisions

- **Strict privacy & non-enumeration:** Callers are verified against `students`/`parents`/`coaches` with two-way link checks. Teens and parents receive `forbidden` for any unlinked `student_id` (even nonexistent IDs) to prevent ID probing; coaches get `not_found` for unknown IDs and `forbidden` for another coach's students.
- **Redaction & FAQ visibility:** `internal_note`, `mentor_id`, and `logged_by` are stripped (`summary_for_family` maps to `summary` or `null`). `audience: "internal"` FAQs are only visible to `coach` callers.
- **No guessing:** `ST015`'s missing roadmap and unmatched FAQ queries return `not_found`. `reschedule_session` timestamps lacking a time or explicit timezone offset return `needs_clarification` rather than guessing IST vs. UTC.
- **Current FAQ policy selection:** Duplicate normalized FAQ questions keep only the newest `updated_at` (`F017`: 12h notice, 3 reschedules/month; `F018`: 14-day pro-rata refund).
- **Time & rescheduling safety:** `upcoming` sessions require `start > now && status === "scheduled"` (excluding past `S006` and cancelled `S009`); `past` includes `start <= now || status === "completed"`. `reschedule_session` blocks paused students (`ST013`), non-`scheduled` or past sessions (`S006`, `S009`), `<12h` notice (`S007`), winter break (`30 Dec`–`3 Jan` IST), `>3` reschedules/month per student, and student or mentor overlaps (pre-existing `S068` remains readable).
