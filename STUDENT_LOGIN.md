# Student login — issued passwords

Students no longer sign in with their first name. A student account now needs a
password issued by a teacher or administrator, and the login form only accepts
`email + password`.

## Why

The previous student branch matched `students.email AND students.firstName`,
which meant a student's name acted as their credential — public information, and
impossible to reset or revoke. It has been removed completely.

## Database

```sql
students.password            VARCHAR(255) NULL   -- argon2 hash, never the plain password
students.password_updated_at DATETIME     NULL
```

Applied by:

```bash
npm run db:student-passwords    # node scripts/add-student-passwords.js (idempotent)
```

## Who can issue a password

| Role | Scope |
| --- | --- |
| Administrator | any active student in their school |
| Teacher | students in a class they own (`classes.professorId`) or teach (`class_subjects.teacher_id`) |

Every check is repeated on the server; the buttons are only a shortcut.

## Where

- **Admin → Students → Student Login Passwords** (`/admin/student-passwords`)
  lists every student with a *Set* / *Not set* badge, search, and a
  Generate/Reset button per student.
- **Student profile** (`/student-profile/:id`) — *Generate / Reset login
  password* button for admins and teachers.
- **Teacher → My Classes → class detail** — a key button per student, with the
  same status badge.

## What happens on generate

1. A 10-character password is generated (upper + lower + digit, no ambiguous
   `0/O/1/l/I` characters).
2. Only its argon2 hash is stored, with `password_updated_at`.
3. The plain password is put in the session and shown **once** at
   `/student-credentials`, with copy and print actions; the page cannot be
   reloaded to see it again.
4. The student signs in at `/login` with their email and that password.

Generating again replaces the hash immediately — the old password stops working.
Nothing is emailed automatically.

## Rollout note

The 180 existing students have **no password yet**, so none of them can sign in
until a password is issued. Administrators can work through
`/admin/student-passwords`; teachers can issue from each class page. Students
who try to sign in before that get the normal "Invalid credentials" message and
the login page now explains that student passwords are issued by staff.

## Files

Added:

```
utils/studentPassword.js                 password generator
routes/studentPasswordRoutes.js          issuance, admin list, one-time page
scripts/add-student-passwords.js         schema migration
views/school_app/student-credentials.ejs one-time password slip
views/school_app/admin-student-passwords.ejs
STUDENT_LOGIN.md
```

Modified:

```
controllers/authController.js            password-only student login; hash kept out of session
routes/index.js                          mount the issuance routes
routes/studentRoutes.js                  profile exposes "password set?" only
routes/teacherRoutes.js                  class list exposes "password set?" only
views/school_app/page-login.ejs          student password hint
views/school_app/student-profile.ejs     generate/reset button
views/school_app/teacher-class-detail.ejs password column + button
views/school_app/partials/admin-sidebar.ejs  "Student Login Passwords" link
package.json                             db:student-passwords script
```

## Verification

The end-to-end suite (`npm run test:cbt`) now also checks:

- an administrator issues a password and it is shown exactly once;
- the old first-name credential is refused;
- the student signs in with the issued password;
- the credentials page cannot be replayed;
- a class teacher can issue a password from the class page;
- passwords are never rendered back into profile/class pages.

The full CBT suite (including these password checks) is **110 checks, 0 failures**
on the last run.
