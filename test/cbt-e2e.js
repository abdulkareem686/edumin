// End-to-end verification of the CBT module against a running server.
//
// It creates a temporary admin, teacher and student, drives the complete
// workflow over HTTP (create -> questions -> publish -> sit -> mark -> approve
// -> publish -> student sees result), checks the database side effects, and
// removes every row it created.
//
//   BASE_URL=http://127.0.0.1:3210 node scripts/_e2e-cbt.js
'use strict';

require('dotenv').config();
const argon2 = require('argon2');
const { getConnection, releaseConnection, dbPool } = require('../config/db');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3210';
const TAG = 'e2e' + Date.now().toString(36);

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
    if (condition) {
        passed++;
        console.log(`  ok   ${name}`);
    } else {
        failed++;
        console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
    }
}

function makeClient(label) {
    const jar = new Map();

    function storeCookies(res) {
        const list = typeof res.headers.getSetCookie === 'function'
            ? res.headers.getSetCookie()
            : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
        for (const line of list) {
            const pair = line.split(';')[0];
            const eq = pair.indexOf('=');
            if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
    }

    function cookieHeader() {
        return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    async function request(method, path, options) {
        const opts = options || {};
        const headers = { Accept: 'text/html,application/json' };
        if (jar.size) headers.Cookie = cookieHeader();
        let body;
        if (opts.form) {
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
            body = new URLSearchParams(opts.form).toString();
        } else if (opts.json) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(opts.json);
        }
        const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
        storeCookies(res);
        return res;
    }

    async function follow(method, path, options) {
        let res = await request(method, path, options);
        let hops = 0;
        while ([301, 302, 303, 307, 308].includes(res.status) && hops < 5) {
            const location = res.headers.get('location');
            if (!location) break;
            res = await request('GET', location.startsWith('http') ? location.replace(BASE, '') : location);
            hops++;
        }
        return res;
    }

    return { label, request, follow };
}

async function main() {
    // Use the application's pool so the test shares its cached DNS lookup,
    // connection retry and TLS configuration.
    const db = await getConnection();

    // The create form now requires a date and time window.
    const dtLocal = (offsetMs) => {
        const d = new Date(Date.now() + offsetMs);
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const windowStart = dtLocal(-24 * 60 * 60 * 1000);
    const windowEnd = dtLocal(24 * 60 * 60 * 1000);

    const created = { users: [], teachers: [], students: [], parents: [], assessments: [], scoreRows: [] };
    let academic, klass;

    try {
        // ---------------------------------------------------------------
        // Context: current academic period + a class that has students
        // ---------------------------------------------------------------
        const [[period]] = await db.execute(`
            SELECT ay.id AS year_id, ay.year_name, ay.school_id, at.id AS term_id, at.term_name
            FROM academic_years ay
            JOIN academic_terms at ON at.academic_year_id = ay.id AND at.is_current = 1
            WHERE ay.is_current = 1
            LIMIT 1
        `);
        if (!period) throw new Error('No current academic year/term found.');
        academic = period;
        console.log(`School ${period.school_id} · ${period.year_name} · ${period.term_name}`);

        const [classRows] = await db.execute(`
            SELECT c.id, c.className, cs.subject_id, s.name AS subject_name
            FROM classes c
            JOIN class_subjects cs ON cs.class_id = c.id
            JOIN subjects s ON s.id = cs.subject_id
            WHERE c.school_id = ?
              AND EXISTS (SELECT 1 FROM students st WHERE st.classId = c.id AND st.status = 'active')
            ORDER BY c.id
            LIMIT 1
        `, [period.school_id]);
        if (!classRows.length) throw new Error('No class with students and subjects found.');
        klass = classRows[0];
        console.log(`Class ${klass.className} · subject ${klass.subject_name}`);

        // ---------------------------------------------------------------
        // Temporary accounts
        // ---------------------------------------------------------------
        const password = 'CbtE2E!2345';
        const hash = await argon2.hash(password);

        const [adminIns] = await db.execute(
            'INSERT INTO users (username, password, email, role, school_id) VALUES (?,?,?,?,?)',
            [`${TAG}-admin`, hash, `${TAG}-admin@example.test`, 'admin', period.school_id]
        );
        created.users.push(adminIns.insertId);

        const [teacherIns] = await db.execute(`
            INSERT INTO teachers (firstName, lastName, email, password, joiningDate, mobileNumber, school_id)
            VALUES (?,?,?,?,CURDATE(),?,?)
        `, ['Cbt', 'Teacher', `${TAG}-teacher@example.test`, hash, '0000000000', period.school_id]);
        created.teachers.push(teacherIns.insertId);

        const [studentIns] = await db.execute(`
            INSERT INTO students (admission_number, firstName, lastName, email, classId, school_id, status)
            VALUES (?,?,?,?,?,?,'active')
        `, [`${TAG}-ADM`, 'Cbt', 'Student', `${TAG}-student@example.test`, klass.id, period.school_id]);
        created.students.push(studentIns.insertId);

        const [parentIns] = await db.execute(`
            INSERT INTO parents (first_name, last_name, email, phone, password, school_id, status)
            VALUES (?,?,?,?,?,?,'active')
        `, ['Cbt', 'Parent', `${TAG}-parent@example.test`, '0000000000', hash, period.school_id]);
        created.parents.push(parentIns.insertId);

        // parent_students has no school_id on every schema variant.
        await db.execute(`
            INSERT INTO parent_students (parent_id, student_id, can_receive_notifications)
            VALUES (?,?,1)
        `, [parentIns.insertId, studentIns.insertId]);

        const admin = makeClient('admin');
        const teacher = makeClient('teacher');
        const student = makeClient('student');
        const parent = makeClient('parent');
        const anonymous = makeClient('anonymous');

        // ---------------------------------------------------------------
        // Login
        // ---------------------------------------------------------------
        console.log('\nAuthentication');
        let res = await admin.request('POST', '/login', { form: { email: `${TAG}-admin@example.test`, credential: password } });
        check('admin can sign in', res.status === 303, `status ${res.status}`);

        res = await teacher.request('POST', '/login', { form: { email: `${TAG}-teacher@example.test`, credential: password } });
        check('teacher can sign in', res.status === 303, `status ${res.status}`);

        // The student password is issued by an administrator and shown once.
        res = await admin.request('POST', `/students/${studentIns.insertId}/generate-password`, {
            form: { returnTo: '/admin/student-passwords' }
        });
        check('admin issues a student password', [302, 303].includes(res.status), `status ${res.status}`);

        res = await admin.follow('GET', '/student-credentials');
        const credentialHtml = await res.text();
        const issuedPassword = (credentialHtml.match(/data-password="([^"]+)"/) || [])[1];
        check('issued password is shown once', res.status === 200 && Boolean(issuedPassword),
            `status ${res.status} password ${issuedPassword ? 'present' : 'missing'}`);

        res = await student.request('POST', '/login', { form: { email: `${TAG}-student@example.test`, credential: 'Cbt' } });
        const refusedHtml = await res.text();
        check('first-name login is refused', res.status === 200 && refusedHtml.includes('Invalid credentials'),
            `status ${res.status}`);

        res = await student.request('POST', '/login', { form: { email: `${TAG}-student@example.test`, credential: issuedPassword } });
        check('student signs in with the issued password', res.status === 303, `status ${res.status}`);

        res = await admin.follow('GET', '/student-credentials');
        const replayHtml = await res.text();
        check('credentials page cannot be replayed', !replayHtml.includes(issuedPassword || 'impossible-value'),
            `status ${res.status}`);

        // ---------------------------------------------------------------
        // Teacher creates assessment + questions + publishes
        // ---------------------------------------------------------------
        console.log('\nTeacher: create assessment');
        res = await teacher.follow('GET', '/teacher/assessments/create');
        check('create form renders', res.status === 200 && (await res.text()).includes('Create Assessment'), `status ${res.status}`);

        // Both the opening and closing date-time are required.
        res = await teacher.request('POST', '/teacher/assessments', {
            form: {
                title: `No window ${TAG}`,
                assessment_type: 'mid_term_test',
                academic_year_id: period.year_id,
                academic_term_id: period.term_id,
                class_id: klass.id,
                subject_id: klass.subject_id,
                objective_question_count: 1,
                theory_question_count: 0,
                objective_total_marks: 10,
                theory_total_marks: 0,
                duration_minutes: 10
            }
        });
        check('schedule dates are required',
            res.status === 400 && (await res.text()).includes('closing date and time is required'),
            `status ${res.status}`);

        res = await teacher.request('POST', '/teacher/assessments', {
            form: {
                title: `E2E CBT ${TAG}`,
                assessment_type: 'mid_term_test',
                academic_year_id: period.year_id,
                academic_term_id: period.term_id,
                class_id: klass.id,
                subject_id: klass.subject_id,
                objective_question_count: 2,
                theory_question_count: 1,
                objective_total_marks: 20,
                theory_total_marks: 10,
                duration_minutes: 30,
                start_datetime: windowStart,
                end_datetime: windowEnd,
                instructions: 'Answer every question.'
            }
        });
        const location = res.headers.get('location') || '';
        const assessmentId = Number((location.match(/\/teacher\/assessments\/(\d+)\/questions/) || [])[1]);
        check('assessment created', res.status === 303 && assessmentId > 0, `status ${res.status} location ${location}`);
        if (assessmentId) created.assessments.push(assessmentId);

        const qBase = `/teacher/assessments/${assessmentId}/questions`;

        res = await teacher.request('POST', qBase, {
            form: {
                question_type: 'objective',
                objective_type: 'multiple_choice',
                question_text: 'What is 2 + 2?',
                marks: 10,
                'options[0]': '3',
                'options[1]': '4',
                'options[2]': '5',
                'options[3]': '',
                correct_index: 1
            }
        });
        check('objective (multiple choice) question added', [302, 303].includes(res.status), `status ${res.status}`);

        res = await teacher.request('POST', qBase, {
            form: {
                question_type: 'objective',
                objective_type: 'true_false',
                question_text: 'The sun rises in the east.',
                marks: 10,
                correct_answer: 'true'
            }
        });
        check('objective (true/false) question added', [302, 303].includes(res.status), `status ${res.status}`);

        res = await teacher.request('POST', qBase, {
            form: {
                question_type: 'theory',
                question_text: 'Explain the water cycle.',
                marks: 10,
                marking_guide: 'Evaporation, condensation, precipitation.'
            }
        });
        check('theory question added', [302, 303].includes(res.status), `status ${res.status}`);

        res = await teacher.request('POST', `/teacher/assessments/${assessmentId}/questions`, {
            form: {
                question_type: 'objective',
                objective_type: 'true_false',
                question_text: 'An extra question beyond the configured count.',
                marks: 1,
                correct_answer: 'true'
            }
        });
        check('over-configuration question rejected', [302, 303].includes(res.status) &&
            decodeURIComponent(res.headers.get('location') || '').includes('exceeds'),
            `status ${res.status}`);

        res = await teacher.request('POST', `/teacher/assessments/${assessmentId}/publish`);
        check('assessment published', [302, 303].includes(res.status) &&
            decodeURIComponent(res.headers.get('location') || '').includes('published'),
            `status ${res.status}`);

        // ---------------------------------------------------------------
        // Student sits the assessment
        // ---------------------------------------------------------------
        console.log('\nStudent: sit assessment');
        res = await student.follow('GET', '/student/assessments');
        let html = await res.text();
        check('assessment visible to the class', res.status === 200 && html.includes(`E2E CBT ${TAG}`), `status ${res.status}`);

        res = await student.follow('GET', `/student/assessments/${assessmentId}`);
        check('instructions page renders', res.status === 200, `status ${res.status}`);

        res = await student.request('POST', `/student/assessments/${assessmentId}/start`);
        const attemptLocation = res.headers.get('location') || '';
        const attemptId = Number((attemptLocation.match(/\/student\/attempts\/(\d+)/) || [])[1]);
        check('attempt started', res.status === 303 && attemptId > 0, `status ${res.status} ${attemptLocation}`);

        res = await student.follow('GET', `/student/attempts/${attemptId}`);
        html = await res.text();
        check('exam page renders', res.status === 200 && html.includes('water cycle'), `status ${res.status}`);
        check('exam page does not leak correct answers', !html.includes('is_correct') && !html.includes('correct_answer'));

        const [questions] = await db.execute(
            'SELECT id, question_type, question_number FROM assessment_questions WHERE assessment_id = ? ORDER BY question_number',
            [assessmentId]
        );
        const mc = questions.find(q => q.question_number === 1);
        const tf = questions.find(q => q.question_number === 2);
        const theory = questions.find(q => q.question_number === 3);

        const [mcOptions] = await db.execute(
            'SELECT id, option_label, is_correct FROM assessment_question_options WHERE question_id = ? ORDER BY display_order',
            [mc.id]
        );
        const correctOption = mcOptions.find(o => Number(o.is_correct) === 1);

        res = await student.request('POST', `/student/attempts/${attemptId}/answer`, {
            json: { questionId: mc.id, selectedOptionId: correctOption.id }
        });
        check('objective answer saves', res.status === 200 && (await res.json()).success === true);

        res = await student.request('POST', `/student/attempts/${attemptId}/answer`, {
            json: { questionId: tf.id, selectedOptionId: correctOption.id }
        });
        const tfResult = await res.json();
        check('option from another question rejected', res.status === 400 && tfResult.success === false);

        const [tfOptions] = await db.execute(
            'SELECT id, option_label FROM assessment_question_options WHERE question_id = ? ORDER BY display_order',
            [tf.id]
        );
        await student.request('POST', `/student/attempts/${attemptId}/answer`, {
            json: { questionId: tf.id, selectedOptionId: tfOptions[0].id }
        });

        res = await student.request('POST', `/student/attempts/${attemptId}/answer`, {
            json: { questionId: theory.id, answerText: 'Water evaporates, condenses into clouds and falls as rain.' }
        });
        check('theory answer saves', res.status === 200 && (await res.json()).success === true);

        res = await student.request('POST', `/student/attempts/${attemptId}/submit`, {
            json: { reason: 'student_submitted' }
        });
        const submitBody = await res.json();
        check('submission accepted', res.status === 200 && submitBody.success === true, JSON.stringify(submitBody));

        const [[attemptRow]] = await db.execute('SELECT * FROM assessment_attempts WHERE id = ?', [attemptId]);
        check('attempt is submitted', attemptRow.status === 'submitted');
        check('objective auto-marked (20/20)', Number(attemptRow.objective_score) === 20, String(attemptRow.objective_score));

        const [[resultRow]] = await db.execute('SELECT * FROM assessment_results WHERE attempt_id = ?', [attemptId]);
        check('result starts pending_marking', resultRow && resultRow.status === 'pending_marking');
        check('objective score stored on result', Number(resultRow.objective_score) === 20);

        const [[scoresBefore]] = await db.execute(
            'SELECT COUNT(*) AS n FROM student_scores WHERE student_id = ?', [studentIns.insertId]
        );
        check('student_scores untouched on submission', Number(scoresBefore.n) === 0, String(scoresBefore.n));

        res = await student.follow('GET', `/student/attempts/${attemptId}/result`);
        html = await res.text();
        check('unpublished result is hidden', html.includes('has not been released'), `status ${res.status}`);

        // ---------------------------------------------------------------
        // Teacher marks the theory answer
        // ---------------------------------------------------------------
        console.log('\nTeacher: mark theory');
        res = await teacher.follow('GET', '/teacher/assessments/marking');
        html = await res.text();
        check('marking queue lists the submission', res.status === 200 && html.includes('Cbt Student'), `status ${res.status}`);

        res = await teacher.follow('GET', `/teacher/assessments/attempt/${attemptId}/mark`);
        html = await res.text();
        check('marking page renders the answer', res.status === 200 && html.includes('water cycle'), `status ${res.status}`);

        res = await teacher.request('POST', `/teacher/assessments/attempt/${attemptId}/mark`, {
            form: { [`mark_${theory.id}`]: 7, [`feedback_${theory.id}`]: 'Good answer.' }
        });
        check('marking saved', [302, 303].includes(res.status) &&
            decodeURIComponent(res.headers.get('location') || '').includes('Marking saved'),
            `status ${res.status} ${res.headers.get('location')}`);

        const [[markedResult]] = await db.execute('SELECT * FROM assessment_results WHERE attempt_id = ?', [attemptId]);
        check('result is marked', markedResult.status === 'marked');
        check('raw 27/30 scaled to 36/40', Number(markedResult.total_score) === 36 && Number(markedResult.maximum_score) === 40,
            `${markedResult.total_score}/${markedResult.maximum_score}`);
        check('percentage 90 and grade A', Number(markedResult.percentage) === 90 && markedResult.grade === 'A',
            `${markedResult.percentage} ${markedResult.grade}`);

        const [[scoreRow]] = await db.execute(
            'SELECT * FROM student_scores WHERE student_id = ? AND subject_id = ? AND class_id = ? AND academic_year = ? AND term = ?',
            [studentIns.insertId, klass.subject_id, klass.id, period.year_name, period.term_name]
        );
        check('official test_score written (36)', scoreRow && Number(scoreRow.test_score) === 36, scoreRow ? String(scoreRow.test_score) : 'missing');
        check('official exam_score untouched', scoreRow && Number(scoreRow.exam_score) === 0, scoreRow ? String(scoreRow.exam_score) : 'missing');
        if (scoreRow) created.scoreRows.push(scoreRow.id);

        res = await teacher.request('POST', `/teacher/assessments/attempt/${attemptId}/mark`, {
            form: { [`mark_${theory.id}`]: 99 }
        });
        check('marks above maximum rejected', [302, 303].includes(res.status) &&
            decodeURIComponent(res.headers.get('location') || '').includes('cannot exceed'), `status ${res.status}`);

        const [[afterBadMark]] = await db.execute('SELECT total_score FROM assessment_results WHERE attempt_id = ?', [attemptId]);
        check('invalid marking did not change the result', Number(afterBadMark.total_score) === 36, String(afterBadMark.total_score));

        // ---------------------------------------------------------------
        // Admin approves and publishes
        // ---------------------------------------------------------------
        console.log('\nAdmin: approve and publish');
        res = await admin.follow('GET', '/admin/results?status=marked');
        html = await res.text();
        check('admin sees the marked result', res.status === 200 && html.includes('Cbt Student'), `status ${res.status}`);

        res = await admin.request('POST', `/admin/assessment-results/${markedResult.id}/publish`);
        check('unapproved result cannot be published', [302, 303].includes(res.status), `status ${res.status}`);
        const [[stillMarked]] = await db.execute('SELECT status FROM assessment_results WHERE id = ?', [markedResult.id]);
        check('publishing an unapproved result was refused', stillMarked.status === 'marked', stillMarked.status);

        res = await admin.request('POST', `/admin/assessment-results/${markedResult.id}/approve`);
        check('result approved', [302, 303].includes(res.status), `status ${res.status}`);
        const [[approved]] = await db.execute('SELECT status FROM assessment_results WHERE id = ?', [markedResult.id]);
        check('status is approved', approved.status === 'approved', approved.status);

        res = await admin.request('POST', `/admin/assessment-results/${markedResult.id}/publish`);
        check('result published', [302, 303].includes(res.status), `status ${res.status}`);
        const [[published]] = await db.execute('SELECT status FROM assessment_results WHERE id = ?', [markedResult.id]);
        check('status is published', published.status === 'published', published.status);

        // ---------------------------------------------------------------
        // Student sees the released result
        // ---------------------------------------------------------------
        console.log('\nStudent: released result');
        res = await student.follow('GET', `/student/attempts/${attemptId}/result`);
        html = await res.text();
        check('published result is visible', res.status === 200 && html.includes('36'), `status ${res.status}`);
        check('result shows the grade', html.includes('>A<'));

        res = await student.follow('GET', '/student/results');
        html = await res.text();
        check('results list includes the assessment', res.status === 200 && html.includes(`E2E CBT ${TAG}`));

        // Once the closing time passes the assessment disappears from the list.
        await db.execute(
            'UPDATE assessments SET end_datetime = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?',
            [assessmentId]
        );
        res = await student.follow('GET', '/student/assessments');
        html = await res.text();
        check('expired assessment disappears from the student list',
            res.status === 200 && !html.includes(`E2E CBT ${TAG}`), `status ${res.status}`);

        res = await teacher.follow('GET', `/teacher/assessments/${assessmentId}/submissions`);
        check('teacher can still see the expired assessment', res.status === 200, `status ${res.status}`);

        // ---------------------------------------------------------------
        // Admin: CBT score settings
        // ---------------------------------------------------------------
        console.log('\nAdmin: score settings');
        res = await admin.follow('GET', '/cbt-system-settings');
        html = await res.text();
        check('settings page renders', res.status === 200 && html.includes('CBT Score Settings'), `status ${res.status}`);

        const [[settingsBefore]] = await db.execute('SELECT * FROM system_settings ORDER BY id LIMIT 1');
        res = await admin.request('POST', '/cbt-update-settings', {
            form: {
                test_marks: settingsBefore.test_marks,
                exam_marks: settingsBefore.exam_marks,
                test_duration: settingsBefore.test_duration,
                exam_duration: settingsBefore.exam_duration,
                current_year: settingsBefore.current_year,
                current_term: settingsBefore.current_term
            }
        });
        check('settings save accepted', [302, 303].includes(res.status), `status ${res.status}`);
        const [[settingsAfter]] = await db.execute('SELECT * FROM system_settings ORDER BY id LIMIT 1');
        check('settings round-trip unchanged',
            Number(settingsAfter.test_marks) === Number(settingsBefore.test_marks) &&
            Number(settingsAfter.exam_marks) === Number(settingsBefore.exam_marks),
            `${settingsAfter.test_marks}/${settingsAfter.exam_marks}`);

        // ---------------------------------------------------------------
        // Terminal examination path: exam_score, preserving test_score
        // ---------------------------------------------------------------
        console.log('\nTerminal examination path');
        res = await teacher.request('POST', '/teacher/assessments', {
            form: {
                title: `E2E Exam ${TAG}`,
                assessment_type: 'terminal_exam',
                academic_year_id: period.year_id,
                academic_term_id: period.term_id,
                class_id: klass.id,
                subject_id: klass.subject_id,
                objective_question_count: 1,
                theory_question_count: 0,
                objective_total_marks: 10,
                theory_total_marks: 0,
                duration_minutes: 20,
                start_datetime: windowStart,
                end_datetime: windowEnd
            }
        });
        const examLocation = res.headers.get('location') || '';
        const examAssessmentId = Number((examLocation.match(/\/teacher\/assessments\/(\d+)\/questions/) || [])[1]);
        check('terminal exam created', [302, 303].includes(res.status) && examAssessmentId > 0, examLocation);
        if (examAssessmentId) created.assessments.push(examAssessmentId);

        await teacher.request('POST', `/teacher/assessments/${examAssessmentId}/questions`, {
            form: {
                question_type: 'objective',
                objective_type: 'true_false',
                question_text: 'Water boils at 100 degrees Celsius at sea level.',
                marks: 10,
                correct_answer: 'true'
            }
        });
        res = await teacher.request('POST', `/teacher/assessments/${examAssessmentId}/publish`);
        check('terminal exam published', [302, 303].includes(res.status), `status ${res.status}`);

        res = await student.request('POST', `/student/assessments/${examAssessmentId}/start`);
        const examAttemptId = Number(((res.headers.get('location') || '').match(/\/student\/attempts\/(\d+)/) || [])[1]);
        check('terminal exam attempt started', [302, 303].includes(res.status) && examAttemptId > 0,
            `status ${res.status} ${res.headers.get('location')}`);

        const [examQuestions] = await db.execute(
            'SELECT id FROM assessment_questions WHERE assessment_id = ?', [examAssessmentId]
        );
        const [examOptions] = await db.execute(
            'SELECT id, is_correct FROM assessment_question_options WHERE question_id = ? ORDER BY display_order',
            [examQuestions[0].id]
        );
        await student.request('POST', `/student/attempts/${examAttemptId}/answer`, {
            json: { questionId: examQuestions[0].id, selectedOptionId: examOptions.find(o => Number(o.is_correct) === 1).id }
        });
        res = await student.request('POST', `/student/attempts/${examAttemptId}/submit`, {
            json: { reason: 'student_submitted' }
        });
        check('terminal exam submitted', res.status === 200 && (await res.json()).success === true);

        // Objective-only paper: finalise without any theory marks.
        res = await teacher.follow('GET', `/teacher/assessments/attempt/${examAttemptId}/mark`);
        check('objective-only paper offers final marking', res.status === 200 && (await res.text()).includes('Confirm the final marking'));

        res = await teacher.request('POST', `/teacher/assessments/attempt/${examAttemptId}/mark`, { form: {} });
        check('objective-only marking saved', [302, 303].includes(res.status), `status ${res.status}`);

        const [[examResult]] = await db.execute('SELECT * FROM assessment_results WHERE attempt_id = ?', [examAttemptId]);
        check('examination scaled to 60/60', Number(examResult.total_score) === 60 && Number(examResult.maximum_score) === 60,
            `${examResult.total_score}/${examResult.maximum_score}`);

        const [officialRows] = await db.execute(
            'SELECT * FROM student_scores WHERE student_id = ? AND subject_id = ? AND class_id = ? AND academic_year = ? AND term = ?',
            [studentIns.insertId, klass.subject_id, klass.id, period.year_name, period.term_name]
        );
        check('one official row for test and exam', officialRows.length === 1, `rows ${officialRows.length}`);
        check('exam_score written (60)', officialRows[0] && Number(officialRows[0].exam_score) === 60,
            officialRows[0] ? String(officialRows[0].exam_score) : 'missing');
        check('existing test_score preserved (36)', officialRows[0] && Number(officialRows[0].test_score) === 36,
            officialRows[0] ? String(officialRows[0].test_score) : 'missing');

        const [[examApproveRow]] = await db.execute('SELECT id FROM assessment_results WHERE attempt_id = ?', [examAttemptId]);
        await admin.request('POST', `/admin/assessment-results/${examApproveRow.id}/approve`);
        await admin.request('POST', `/admin/assessment-results/${examApproveRow.id}/publish`);
        const [[examPublished]] = await db.execute('SELECT status FROM assessment_results WHERE id = ?', [examApproveRow.id]);
        check('examination result published', examPublished.status === 'published', examPublished.status);

        // ---------------------------------------------------------------
        // Authorization
        // ---------------------------------------------------------------
        console.log('\nAuthorization');
        res = await student.request('GET', '/admin/assessments');
        check('student cannot open admin assessments', res.status === 403, `status ${res.status}`);

        res = await teacher.request('GET', '/admin/assessments');
        check('teacher cannot open admin assessments', res.status === 403, `status ${res.status}`);

        res = await admin.request('GET', '/teacher/assessments');
        check('admin cannot open teacher assessments', res.status === 403, `status ${res.status}`);

        res = await anonymous.request('GET', '/student/assessments');
        check('anonymous visitor is redirected to login', [302, 303].includes(res.status) && (res.headers.get('location') || '').includes('/login'),
            `status ${res.status}`);

        res = await anonymous.follow('GET', '/login');
        html = await res.text();
        check('login page renders', res.status === 200 && html.includes('Sign In to Portal'), `status ${res.status}`);
        check('login page uses the responsive layout',
            html.includes('lg-shell') && html.includes('viewport-fit=cover'), `status ${res.status}`);
        check('login page uses the new crest', html.includes('/assets/images/logo.png'), `status ${res.status}`);

        res = await anonymous.request('GET', '/assets/images/logo.png');
        check('crest asset is served',
            res.status === 200 && (res.headers.get('content-type') || '').startsWith('image/'),
            `status ${res.status}`);

        const [[otherStudentResult]] = await db.execute(
            'SELECT COUNT(*) AS n FROM assessment_results WHERE student_id <> ? AND assessment_id = ?',
            [studentIns.insertId, assessmentId]
        );
        check('no other student has a result for this assessment', Number(otherStudentResult.n) === 0);

        // ---------------------------------------------------------------
        // Teacher issuance
        // ---------------------------------------------------------------
        console.log('\nTeacher: issue a student password');
        const [[classBefore]] = await db.execute('SELECT professorId FROM classes WHERE id = ?', [klass.id]);
        await db.execute('UPDATE classes SET professorId = ? WHERE id = ?', [teacherIns.insertId, klass.id]);

        try {
            res = await teacher.follow('GET', `/teacher/class/${klass.id}`);
            html = await res.text();
            check('class page offers password controls',
                res.status === 200 && html.includes('/generate-password'), `status ${res.status}`);

            res = await teacher.request('POST', `/students/${studentIns.insertId}/generate-password`, {
                form: { returnTo: `/teacher/class/${klass.id}` }
            });
            check('class teacher can issue a password', [302, 303].includes(res.status), `status ${res.status}`);

            res = await teacher.follow('GET', '/student-credentials');
            html = await res.text();
            check('teacher sees the new password once',
                res.status === 200 && /data-password="[^"]+"/.test(html), `status ${res.status}`);

            res = await teacher.follow('GET',
                `/report-card?studentId=${studentIns.insertId}` +
                `&term=${encodeURIComponent(period.term_name)}` +
                `&academicYear=${encodeURIComponent(period.year_name)}`);
            html = await res.text();
            check('class teacher can view a report card',
                res.status === 200 && html.includes('Report Card'), `status ${res.status}`);
        } finally {
            await db.execute('UPDATE classes SET professorId = ? WHERE id = ?', [classBefore.professorId, klass.id]);
        }

        // ---------------------------------------------------------------
        // Report card access
        // ---------------------------------------------------------------
        console.log('\nReport card access');
        const reportUrl = `/report-card?studentId=${studentIns.insertId}` +
            `&term=${encodeURIComponent(period.term_name)}` +
            `&academicYear=${encodeURIComponent(period.year_name)}`;

        res = await admin.follow('GET', reportUrl);
        html = await res.text();
        check('admin can view a report card', res.status === 200 && html.includes('Report Card'), `status ${res.status}`);

        res = await student.follow('GET', reportUrl);
        html = await res.text();
        check('student can view own report card', res.status === 200 && html.includes('Report Card'), `status ${res.status}`);

        res = await parent.request('POST', '/login', {
            form: { email: `${TAG}-parent@example.test`, credential: password }
        });
        check('parent can sign in', res.status === 303, `status ${res.status}`);

        res = await parent.follow('GET', reportUrl);
        html = await res.text();
        check('parent can view the linked child report card',
            res.status === 200 && html.includes('Report Card'), `status ${res.status}`);

        const [[otherStudent]] = await db.execute(
            'SELECT id FROM students WHERE id <> ? AND school_id = ? LIMIT 1',
            [studentIns.insertId, period.school_id]
        );

        res = await parent.request('GET', `/report-card?studentId=${otherStudent.id}`);
        check('parent cannot view an unrelated student report card', res.status === 403, `status ${res.status}`);

        res = await student.request('GET', `/report-card?studentId=${otherStudent.id}`);
        check('student cannot view another student report card', res.status === 403, `status ${res.status}`);

        // ---------------------------------------------------------------
        // Delete assessments
        // ---------------------------------------------------------------
        console.log('\nDelete assessments');

        // Delete is always offered in the teacher menu; the server refuses when
        // records exist.
        res = await teacher.follow('GET', '/teacher/assessments');
        html = await res.text();
        check('delete option is always in the assessment menu',
            html.includes(`/teacher/assessments/${examAssessmentId}/delete`), `status ${res.status}`);

        // A blank title is generated from the selections on the server.
        res = await teacher.request('POST', '/teacher/assessments', {
            form: {
                assessment_type: 'mid_term_test',
                academic_year_id: period.year_id,
                academic_term_id: period.term_id,
                class_id: klass.id,
                subject_id: klass.subject_id,
                objective_question_count: 1,
                theory_question_count: 0,
                objective_total_marks: 10,
                theory_total_marks: 0,
                duration_minutes: 10,
                start_datetime: windowStart,
                end_datetime: windowEnd
            }
        });
        const autoTitleId = Number(
            ((res.headers.get('location') || '').match(/\/teacher\/assessments\/(\d+)\/questions/) || [])[1]
        );
        check('assessment created without a title', [302, 303].includes(res.status) && autoTitleId > 0,
            `status ${res.status}`);
        if (autoTitleId) created.assessments.push(autoTitleId);

        const [[autoTitleRow]] = await db.execute('SELECT title FROM assessments WHERE id = ?', [autoTitleId]);
        check('title auto-generated from the selections',
            Boolean(autoTitleRow) &&
            autoTitleRow.title.includes(period.term_name) &&
            autoTitleRow.title.includes(klass.className) &&
            autoTitleRow.title.includes(klass.subject_name),
            autoTitleRow ? autoTitleRow.title : 'missing');

        if (autoTitleId) {
            await admin.request('POST', `/admin/assessments/${autoTitleId}/delete`);
        }

        // A paper with attempts is protected.
        res = await admin.request('POST', `/admin/assessments/${examAssessmentId}/delete`);
        let deleteLocation = decodeURIComponent(res.headers.get('location') || '');
        check('assessment with attempts cannot be deleted',
            [302, 303].includes(res.status) && deleteLocation.includes('error='), deleteLocation);

        const [[stillThere]] = await db.execute(
            'SELECT COUNT(*) AS n FROM assessments WHERE id = ?', [examAssessmentId]
        );
        check('refused delete left the assessment intact', Number(stillThere.n) === 1);

        // An un-attempted draft can be deleted by an administrator.
        res = await teacher.request('POST', '/teacher/assessments', {
            form: {
                title: `E2E Delete ${TAG}`,
                assessment_type: 'mid_term_test',
                academic_year_id: period.year_id,
                academic_term_id: period.term_id,
                class_id: klass.id,
                subject_id: klass.subject_id,
                objective_question_count: 1,
                theory_question_count: 0,
                objective_total_marks: 10,
                theory_total_marks: 0,
                duration_minutes: 10,
                start_datetime: windowStart,
                end_datetime: windowEnd
            }
        });
        const deleteAssessmentId = Number(
            ((res.headers.get('location') || '').match(/\/teacher\/assessments\/(\d+)\/questions/) || [])[1]
        );
        check('draft created for deletion', [302, 303].includes(res.status) && deleteAssessmentId > 0,
            `status ${res.status}`);
        if (deleteAssessmentId) created.assessments.push(deleteAssessmentId);

        res = await teacher.follow('GET', '/teacher/assessments');
        const listHtml = await res.text();
        check('delete action is inside the assessment menu',
            listHtml.includes(`/teacher/assessments/${deleteAssessmentId}/delete`) &&
            listHtml.includes('Delete'),
            `status ${res.status}`);

        res = await admin.request('POST', `/admin/assessments/${deleteAssessmentId}/delete`);
        deleteLocation = decodeURIComponent(res.headers.get('location') || '');
        check('admin deletes an un-attempted assessment',
            [302, 303].includes(res.status) && deleteLocation.includes('Assessment deleted'), deleteLocation);

        const [[gone]] = await db.execute(
            'SELECT COUNT(*) AS n FROM assessments WHERE id = ?', [deleteAssessmentId]
        );
        check('deleted assessment is gone', Number(gone.n) === 0);

        // A teacher can delete their own draft.
        res = await teacher.request('POST', '/teacher/assessments', {
            form: {
                title: `E2E Teacher Delete ${TAG}`,
                assessment_type: 'mid_term_test',
                academic_year_id: period.year_id,
                academic_term_id: period.term_id,
                class_id: klass.id,
                subject_id: klass.subject_id,
                objective_question_count: 1,
                theory_question_count: 0,
                objective_total_marks: 10,
                theory_total_marks: 0,
                duration_minutes: 10,
                start_datetime: windowStart,
                end_datetime: windowEnd
            }
        });
        const teacherDraftId = Number(
            ((res.headers.get('location') || '').match(/\/teacher\/assessments\/(\d+)\/questions/) || [])[1]
        );
        if (teacherDraftId) created.assessments.push(teacherDraftId);

        res = await teacher.request('POST', `/teacher/assessments/${teacherDraftId}/delete`);
        deleteLocation = decodeURIComponent(res.headers.get('location') || '');
        check('teacher deletes own draft',
            [302, 303].includes(res.status) && deleteLocation.includes('Assessment deleted'), deleteLocation);

        // ---------------------------------------------------------------
        // Visual/UI checks
        // ---------------------------------------------------------------
        res = await admin.follow('GET', '/');
        html = await res.text();
        check('sidebar brand uses the new crest', html.includes('/assets/images/logo.png'), `status ${res.status}`);

        console.log('\nPages render in the application shell');
        for (const [who, path, marker] of [
            [admin, '/', 'Computer-Based Testing'],
            [teacher, '/teacher-dashboard', 'Computer-Based Testing'],
            [student, '/student-dashboard', 'Computer-Based Tests'],
            [admin, '/cbt-admin-dashboard', 'CBT Overview'],
            [admin, '/cbt-system-settings', 'CBT Score Settings'],
            [admin, '/admin/assessments', 'All Assessments'],
            [admin, '/admin/results', 'Result Approval'],
            [admin, '/admin/student-passwords', 'Student Passwords'],
            [admin, `/student-profile/${studentIns.insertId}`, 'Student Profile'],
            [teacher, '/teacher/assessments', 'My Assessments'],
            [teacher, `/teacher/assessments/${assessmentId}/submissions`, 'Student Submissions'],
            [teacher, `/teacher/assessments/${assessmentId}/results`, 'Assessment Results'],
            [student, '/student/assessments', 'Available Assessments'],
            [student, '/student/results', 'My Results']
        ]) {
            const page = await who.follow('GET', path);
            const body = await page.text();
            check(`${who.label} ${path}`, page.status === 200 && body.includes(marker) && body.includes('Alhamdulillahi'),
                `status ${page.status}`);
        }

    } catch (err) {
        failed++;
        console.error('\nFATAL:', err.stack || err.message);
    } finally {
        // ---------------------------------------------------------------
        // Clean up everything this run created.
        // ---------------------------------------------------------------
        try {
            for (const id of created.assessments) {
                // This schema restricts deleting an assessment while results or
                // answers still point at it, so remove its children first.
                await db.execute('DELETE FROM assessment_results WHERE assessment_id = ?', [id]);
                await db.execute(
                    `DELETE FROM assessment_answers
                     WHERE attempt_id IN (SELECT id FROM assessment_attempts WHERE assessment_id = ?)`,
                    [id]
                );
                await db.execute('DELETE FROM assessment_attempts WHERE assessment_id = ?', [id]);
                await db.execute('DELETE FROM assessments WHERE id = ?', [id]);
            }
            for (const id of created.scoreRows) {
                await db.execute('DELETE FROM student_scores WHERE id = ?', [id]);
            }
            for (const id of created.parents) {
                await db.execute('DELETE FROM parent_students WHERE parent_id = ?', [id]);
                await db.execute('DELETE FROM parents WHERE id = ?', [id]);
            }
            for (const id of created.students) {
                await db.execute('DELETE FROM student_scores WHERE student_id = ?', [id]);
                await db.execute('DELETE FROM students WHERE id = ?', [id]);
            }
            for (const id of created.teachers) {
                await db.execute('DELETE FROM teachers WHERE id = ?', [id]);
            }
            for (const id of created.users) {
                await db.execute('DELETE FROM users WHERE id = ?', [id]);
            }
            console.log('\nCleanup complete.');
        } catch (cleanupErr) {
            console.error('CLEANUP FAILED:', cleanupErr.message);
            failed++;
        }
        try {
            releaseConnection(db);
            await dbPool.end();
        } catch (closeErr) {
            console.error('Pool close failed:', closeErr.message);
        }

        console.log(`\nRESULT ${passed} passed, ${failed} failed.`);
        process.exit(failed ? 1 : 0);
    }
}

main();
