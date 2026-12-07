# CBT module — integration notes

The Computer-Based Testing (CBT) module from the `Cbt_app` project is now part of
this school management system: same server, same login, same design system, same
database. There is no second application and no second authentication system.

---

## 1. Why new tables

`Cbt_app` runs on a `school_management` database whose CBT tables are the
`assessment_*` family. This application runs on `schoolapp`, which **did not have
those tables**; it only had the older, empty `exams` / `questions` /
`exam_attempts` tables (all with zero rows).

The module therefore ships its own additive schema:

| Table | Purpose |
| --- | --- |
| `assessments` | one paper per class/subject/term, owned by a teacher |
| `assessment_questions` | objective and theory questions, numbered 1..n |
| `assessment_question_options` | options for objective questions |
| `assessment_attempts` | one attempt per student per assessment |
| `assessment_answers` | per-question answer, marks, feedback |
| `assessment_results` | marking, approval and publication record |

Created with `CREATE TABLE IF NOT EXISTS` only — no existing table is altered or
dropped. The legacy `exams`/`questions` tables and the orphaned pages
(`create-test.ejs`, `take-test.ejs`, `test-result.ejs`) are left untouched and
unused; they can be archived or dropped after review.

Apply the schema once per database:

```bash
npm run db:cbt          # node scripts/apply-cbt-schema.js  (idempotent)
```

---

## 2. Routes

All routes are mounted at the application root from `routes/index.js`, after the
existing routers, so every pre-existing route keeps precedence.

### Admin

| Route | Purpose |
| --- | --- |
| `GET /cbt-admin-dashboard` | school-wide CBT overview |
| `GET /admin/assessments` | all assessments, search + status filter, paginated |
| `GET /admin/assessments/:id` | paper, questions and student attempts |
| `POST /admin/assessments/:id/cancel` | cancel a draft/scheduled/published paper |
| `POST /admin/assessments/:id/delete` | delete a paper that has no student attempts |
| `GET /admin/results` | result approval queue (awaiting / marked / review / approved / published) |
| `POST /admin/assessment-results/:id/approve` | marked \| review → approved |
| `POST /admin/assessment-results/:id/review` | marked → review |
| `POST /admin/assessment-results/:id/publish` | approved → published (only) |
| `GET /cbt-system-settings` | test/exam maxima, durations, current period |
| `POST /cbt-update-settings` | save the score settings |

### Teacher

| Route | Purpose |
| --- | --- |
| `GET /teacher/assessments` | own assessments, status filter, paginated |
| `GET /teacher/assessments/create` | creation form (class-driven subject list) |
| `POST /teacher/assessments` | create a draft |
| `GET /teacher/assessments/:id/questions` | question authoring |
| `POST /teacher/assessments/:id/questions` | add objective or theory question |
| `POST /teacher/assessments/:id/questions/:qid/delete` | delete + renumber |
| `POST /teacher/assessments/:id/publish` | publish when counts and marks are complete |
| `POST /teacher/assessments/:id/delete` | delete own draft/scheduled/cancelled paper with no attempts |
| `GET /teacher/assessments/marking` | submissions waiting for marking |
| `GET /teacher/assessments/:id/submissions` | monitor attempts |
| `GET /teacher/assessments/attempt/:attemptId/mark` | theory marking form |
| `POST /teacher/assessments/attempt/:attemptId/mark` | save marks + finalise |
| `GET /teacher/assessments/:id/results` | results and official record |
| `GET /api/classes/:classId/subjects` | subjects taught in a class (JSON) |

### Student

| Route | Purpose |
| --- | --- |
| `GET /student/assessments` | published assessments for the student's class |
| `GET /student/assessments/:id` | instructions before starting |
| `POST /student/assessments/:id/start` | create/resume the attempt |
| `GET /student/attempts/:attemptId` | exam runner |
| `POST /student/attempts/:attemptId/answer` | autosave one answer (JSON) |
| `POST /student/attempts/:attemptId/submit` | submit and mark objective answers |
| `GET /student/attempts/:attemptId/result` | single result (published only) |
| `GET /student/results` | published results list |

`GET /cbt-dashboard` redirects each role to its own CBT part; the old
`/cbt-dashboard` links in the legacy views therefore resolve.

---

## 3. Pages

`views/school_app/cbt/` — all pages use the existing Bootstrap 5 / Heritage 2027
shell, sidebar and navbar through `cbt-top.ejs` and `cbt-bottom.ejs`.

| Role | Pages |
| --- | --- |
| Admin | `admin-overview`, `admin-assessments`, `admin-assessment-detail`, `admin-results`, `admin-settings` |
| Teacher | `teacher-assessments`, `teacher-create-assessment`, `teacher-questions`, `teacher-submissions`, `teacher-marking`, `teacher-mark`, `teacher-results` |
| Student | `student-assessments`, `student-start`, `student-exam`, `student-results`, `student-result` |

Navigation was added to `partials/admin-sidebar.ejs` and
`partials/teacher-sidebar.ejs`. Students previously received the admin sidebar;
`partials/app-sidebar.ejs` / `app-navbar.ejs` now route them to new
`student-sidebar.ejs` / `student-navbar.ejs`, which include the CBT links.

Each dashboard carries a live CBT snapshot:

- `/` (admin): assessment, pending-marking, awaiting-approval and published counts
- `/teacher-dashboard`: own assessments, submissions awaiting marking, approval, published
- `/student-dashboard`: available now, in progress, published results

---

## 4. Workflow

```
teacher creates draft ──► adds all configured questions ──► publishes
      │                                                        │
      │                                          student starts / resumes
      │                                                        │
      │                                   autosave answers; submit (objective
      │                                   marked server-side; result pending_marking)
      │                                                        │
      └── teacher marks every theory question ────────────────► result marked
                                                               │
                                        admin: review → approve → publish
                                                               │
                                              student sees the published result
```

- Question counts cannot be exceeded; publishing requires the exact configured
  objective/theory counts and non-zero total marks.
- Creating an assessment requires an opening **and** closing date-time, and the
  title is generated from the term, assessment type, class, subject and session
  (it stays editable).
- When the closing time passes, the assessment disappears from the student's
  list automatically; teachers and administrators still see it with its
  submissions and results.
- Once a student has started, questions are locked (no add, no delete).
- An assessment can be deleted only while it has **no student attempts**; the
  Delete action is always present in the tables, and when attempts exist the
  server refuses it and points to Cancel so answers and results are preserved.
- A result that is `approved` or `published` can no longer be re-marked; the
  administrator can return it for review first.
- Publishing an unapproved result is refused (the guard is in the SQL `WHERE`
  clause, not just the UI).

### Status vocabularies

- assessment: `draft`, `scheduled`, `published`, `in_progress`, `submitted`,
  `marking`, `review`, `approved`, `completed`, `cancelled`
- attempt: `not_started`, `in_progress`, `submitted`, `expired`, `marked`, `reviewed`
- result: `pending_marking`, `marked`, `review`, `approved`, `published`

---

## 5. Official score (`student_scores`)

The table is the school's academic record and is written only after theory
marking, inside the marking transaction.

| Assessment type | Column | Maximum |
| --- | --- | --- |
| `mid_term_test` | `test_score` | `system_settings.test_marks` (default 40) |
| `terminal_exam` | `exam_score` | `system_settings.exam_marks` (default 60) |

- Raw marks are scaled to the configured maximum; the percentage is derived from
  the raw ratio.
- The other component is never overwritten; one row per
  `(student_id, subject_id, term, academic_year, class_id)` is updated or created.
- Grades use this application's own scale (`utils/grading.js`: A ≥ 80, B ≥ 70,
  C ≥ 60, D ≥ 50, E ≥ 40, else F) — **not** the 9-point scale from `Cbt_app`.
- `total_score` is a generated column and is never written.

---

## 6. Security

- Every route requires a session and the correct role (`authenticate`,
  `requireRole`).
- Every query is scoped by `school_id`; teacher routes additionally require
  `teacher_id = session.userId`; student routes require the attempt/result to
  belong to `session.userId`.
- IDs supplied by the browser are validated and re-checked server-side.
- Correct answers are never sent to the exam page: `sanitizeQuestions()` strips
  them, and the exam JSON contains only id, label and text.
- Marks are validated server-side (numeric, ≥ 0, ≤ question maximum).
- Report cards (`/report-card`) are available to an administrator, the class's
  teacher, a linked parent and the student themselves; the relationship is
  re-checked on the server for every request.
- No CSRF tokens — consistent with the rest of the application; add before
  exposing forms publicly.

---

## 7. Testing

```bash
# terminal 1 — test instance with in-memory sessions (Redis not needed)
node test/start-test-server.js          # http://127.0.0.1:3210

# terminal 2
BASE_URL=http://127.0.0.1:3210 node test/cbt-e2e.js
# or: npm run test:cbt
```

The suite creates a temporary admin, teacher and student, drives the complete
workflow over HTTP, checks the database side effects, and deletes every row it
created (results/answers first, then attempts, questions and the assessment).

**110 checks, 0 failures** on the last complete run, covering:

- login for all three roles; both `mid_term_test` and `terminal_exam`;
- creation, question authoring, over-configuration rejection, publication;
- schedule date-times required; title auto-generated from the selections;
- an assessment disappears from the student list after its closing time;
- student start → autosave → wrong-question option rejection → submit;
- objective auto-marking, `pending_marking` result, `student_scores` untouched;
- exam page renders and leaks no correct-answer data;
- theory marking, scaling (27/30 → 36/40, 90%, grade A), invalid marks rejected;
- `test_score` written, `exam_score` preserved, one official row;
- objective-only paper finalised; examination scaled to 60/60 with `test_score` preserved;
- approval flow: publish refused before approval, approved, published;
- unpublished result hidden from the student; published result visible;
- role and ownership denials, anonymous redirect;
- report card access for administrator, class teacher, linked parent and the
  student; unrelated parents/students refused;
- delete action inside the teacher menu; deletion refused once attempts exist;
- every CBT page and all three dashboards render inside the app shell.

If a run is interrupted, `node scripts/cleanup-cbt-test-data.js` removes any
leftover `E2E %` assessments and `e2e*` accounts.

---

## 8. Files

Added:

```
sql/cbt_schema.sql
scripts/apply-cbt-schema.js
scripts/cleanup-cbt-test-data.js
routes/cbtRoutes.js
utils/cbt.js
views/school_app/cbt/*.ejs            (cbt-top, cbt-bottom, cbt-nav + 16 pages)
views/school_app/partials/student-sidebar.ejs
views/school_app/partials/student-navbar.ejs
test/cbt-e2e.js
test/start-test-server.js
CBT_INTEGRATION.md
```

Modified:

```
routes/index.js            mount the CBT router
routes/adminRoutes.js      CBT snapshot on the admin dashboard
routes/teacherRoutes.js    CBT snapshot on the teacher dashboard
routes/studentRoutes.js    CBT snapshot on the student dashboard
views/school_app/index.ejs                 CBT strip + links
views/school_app/teacher-dashboard.ejs     CBT strip
views/school_app/student-dashboard.ejs     CBT strip
views/school_app/partials/app-sidebar.ejs   route students to the student sidebar
views/school_app/partials/app-navbar.ejs    route students to the student navbar
views/school_app/partials/admin-sidebar.ejs CBT section
views/school_app/partials/teacher-sidebar.ejs CBT section
package.json               db:cbt and test:cbt scripts
```

---

## 9. Known limitations

1. **One attempt per assessment per student** (enforced by the unique key and the
   start route). Re-sits would need an attempt-number workflow.
2. **No question editing** — questions can be added or deleted (with renumbering)
   before students start; editing a question in place is not implemented.
3. **No bulk import/export, no PDF result download** — those were part of the
   archived legacy layer and are outside this scope.
4. **No CSRF protection**, matching the existing application.
5. **`teacher_assignments` is empty** in this database, so a teacher's class list
   is still the school's classes; assessment ownership itself is enforced.
6. The legacy `exams`, `exam_questions`, `exam_attempts`, `exam_results`,
   `questions`, `question_options`, `question_banks`, `question_bank_items`,
   `exam_activities`, `exam_time_tracking` tables remain in place and unused.
7. Sessions use the existing store; production still needs Redis (the test
   launcher disables it deliberately).
