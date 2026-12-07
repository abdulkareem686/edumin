// ===========================================================================
// CBT (Computer-Based Testing) routes.
//
// Mounted at the application root from routes/index.js. Every page reuses the
// application's own session, role middleware, connection pool, EJS layout and
// grading scale, and every query is scoped to the signed-in user's school.
//
// Workflow
//   admin   : school-wide overview, assessment review, result approval/publication
//   teacher : own assessments, question authoring, submission monitoring,
//             manual theory marking, result viewing
//   student : assessments for their class, exam runner, published results only
// ===========================================================================
const express = require('express');
const router = express.Router();

const { getConnection, releaseConnection } = require('../config/db');
const { authenticate, requireRole } = require('../middleware/auth');
const {
    ASSESSMENT_TYPES,
    ASSESSMENT_STATUS,
    RESULT_STATUS,
    ATTEMPT_STATUS,
    toId,
    toNum,
    round2,
    normalizeDateTime,
    gradeFor,
    getSettings,
    maxMarksFor,
    adminSchoolId,
    teacherById,
    studentById,
    sanitizeQuestions,
    pageParams,
    pageCount,
    statusMeta,
    renderError,
    asyncHandler
} = require('../utils/cbt');

// ---------------------------------------------------------------------------
// Connection helpers
// ---------------------------------------------------------------------------
async function withConnection(fn) {
    const connection = await getConnection();
    try {
        return await fn(connection);
    } finally {
        releaseConnection(connection);
    }
}

async function withTransaction(fn) {
    return withConnection(async (connection) => {
        await connection.beginTransaction();
        try {
            const result = await fn(connection);
            await connection.commit();
            return result;
        } catch (err) {
            try { await connection.rollback(); } catch (_) { /* already closed */ }
            throw err;
        }
    });
}

function viewMeta() {
    return {
        assessmentTypes: ASSESSMENT_TYPES,
        assessmentStatus: ASSESSMENT_STATUS,
        resultStatus: RESULT_STATUS,
        attemptStatus: ATTEMPT_STATUS
    };
}

/**
 * Default paper title, e.g.
 * "First Term Mid-Term Test — KG 1 Letter Work (2026/2027)".
 */
function defaultAssessmentTitle(names, assessmentType) {
    if (!names) return '';

    const typeLabel = ASSESSMENT_TYPES[assessmentType] || '';
    const head = [names.term_name, typeLabel].filter(Boolean).join(' ');
    const tail = [names.className, names.subject_name].filter(Boolean).join(' ');
    const year = names.year_name ? `(${names.year_name})` : '';

    return [head, tail].filter(Boolean).join(' — ') + (year ? ' ' + year : '');
}

/** Load an assessment owned by a teacher. */
async function loadTeacherAssessment(connection, assessmentId, teacherId) {
    const [rows] = await connection.execute(
        'SELECT * FROM assessments WHERE id = ? AND teacher_id = ? LIMIT 1',
        [assessmentId, teacherId]
    );
    return rows[0] || null;
}

/** Number of attempts that make the question paper immutable. */
async function startedAttemptCount(connection, assessmentId) {
    const [[row]] = await connection.execute(
        `SELECT COUNT(*) AS n FROM assessment_attempts
         WHERE assessment_id = ? AND status IN ('in_progress','submitted','marked','reviewed')`,
        [assessmentId]
    );
    return toNum(row.n);
}

// ---------------------------------------------------------------------------
// Entry point used by the old CBT links in the application
// ---------------------------------------------------------------------------
router.get('/cbt-dashboard', authenticate, (req, res) => {
    if (req.session.role === 'admin') return res.redirect('/cbt-admin-dashboard');
    if (req.session.role === 'teacher') return res.redirect('/teacher/assessments');
    if (req.session.role === 'student') return res.redirect('/student/assessments');
    return res.redirect('/login');
});

// ---------------------------------------------------------------------------
// ADMIN — overview
// ---------------------------------------------------------------------------
router.get('/cbt-admin-dashboard', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const data = await withConnection(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);
        if (!schoolId) return null;

        const scalar = async (sql, params) => {
            const [rows] = await connection.execute(sql, params);
            return toNum(Object.values(rows[0] || {})[0]);
        };

        const stats = {
            students: await scalar(`SELECT COUNT(*) FROM students WHERE school_id = ? AND status = 'active'`, [schoolId]),
            teachers: await scalar('SELECT COUNT(*) FROM teachers WHERE school_id = ?', [schoolId]),
            classes: await scalar('SELECT COUNT(*) FROM classes WHERE school_id = ?', [schoolId]),
            subjects: await scalar('SELECT COUNT(*) FROM subjects'),
            assessments: await scalar('SELECT COUNT(*) FROM assessments WHERE school_id = ?', [schoolId]),
            pendingMarking: await scalar(
                `SELECT COUNT(*) FROM assessment_results WHERE school_id = ? AND status = 'pending_marking'`,
                [schoolId]
            ),
            awaitingApproval: await scalar(
                `SELECT COUNT(*) FROM assessment_results WHERE school_id = ? AND status IN ('marked','review')`,
                [schoolId]
            ),
            approved: await scalar(
                `SELECT COUNT(*) FROM assessment_results WHERE school_id = ? AND status = 'approved'`,
                [schoolId]
            ),
            published: await scalar(
                `SELECT COUNT(*) FROM assessment_results WHERE school_id = ? AND status = 'published'`,
                [schoolId]
            )
        };

        const [recent] = await connection.execute(`
            SELECT a.id, a.title, a.assessment_type, a.status, a.created_at,
                   a.objective_question_count, a.theory_question_count,
                   a.objective_total_marks, a.theory_total_marks,
                   t.firstName, t.lastName,
                   c.className, s.name AS subject_name,
                   (SELECT COUNT(*) FROM assessment_attempts x WHERE x.assessment_id = a.id) AS attempt_count,
                   (SELECT COUNT(*) FROM assessment_attempts x
                     WHERE x.assessment_id = a.id AND x.status IN ('submitted','marked','reviewed')) AS submitted_count
            FROM assessments a
            LEFT JOIN teachers t ON t.id = a.teacher_id
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            WHERE a.school_id = ?
            ORDER BY a.created_at DESC, a.id DESC
            LIMIT 8
        `, [schoolId]);

        return { stats, recent };
    });

    if (!data) {
        return renderError(res, 500, 'School not configured',
            'This administrator account is not linked to a school.');
    }

    res.render('cbt/admin-overview', {
        activeCbt: 'overview',
        stats: data.stats,
        recentAssessments: data.recent,
        ...viewMeta()
    });
}));

// ---------------------------------------------------------------------------
// ADMIN — assessments
// ---------------------------------------------------------------------------
router.get('/admin/assessments', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const { page, perPage, offset } = pageParams(req, 20);
    const search = String(req.query.q || '').trim();
    const statusFilter = ASSESSMENT_STATUS[req.query.status] ? req.query.status : '';

    const data = await withConnection(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);
        if (!schoolId) return null;

        const where = ['a.school_id = ?'];
        const params = [schoolId];
        if (search) {
            where.push('(a.title LIKE ? OR s.name LIKE ? OR c.className LIKE ?)');
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        if (statusFilter) {
            where.push('a.status = ?');
            params.push(statusFilter);
        }
        const whereSql = where.join(' AND ');

        const [[countRow]] = await connection.execute(
            `SELECT COUNT(*) AS total
             FROM assessments a
             LEFT JOIN classes c ON c.id = a.class_id
             LEFT JOIN subjects s ON s.id = a.subject_id
             WHERE ${whereSql}`,
            params
        );

        const [rows] = await connection.execute(`
            SELECT a.*, t.firstName, t.lastName, c.className, s.name AS subject_name,
                   ay.year_name AS academic_year, at.term_name AS academic_term,
                   (SELECT COUNT(*) FROM assessment_questions q WHERE q.assessment_id = a.id) AS question_count,
                   (SELECT COUNT(*) FROM assessment_attempts x WHERE x.assessment_id = a.id) AS attempt_count,
                   (SELECT COUNT(*) FROM assessment_attempts x
                     WHERE x.assessment_id = a.id AND x.status IN ('submitted','marked','reviewed')) AS submitted_count
            FROM assessments a
            LEFT JOIN teachers t ON t.id = a.teacher_id
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            WHERE ${whereSql}
            ORDER BY a.created_at DESC, a.id DESC
            LIMIT ${perPage} OFFSET ${offset}
        `, params);

        return { schoolId, total: toNum(countRow.total), rows };
    });

    if (!data) {
        return renderError(res, 500, 'School not configured',
            'This administrator account is not linked to a school.');
    }

    res.render('cbt/admin-assessments', {
        activeCbt: 'assessments',
        assessments: data.rows,
        total: data.total,
        page,
        perPage,
        pages: pageCount(data.total, perPage),
        search,
        statusFilter,
        message: req.query.msg || null,
        error: req.query.error || null,
        ...viewMeta()
    });
}));

router.get('/admin/assessments/:assessmentId', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const data = await withConnection(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);
        if (!schoolId) return null;

        const [rows] = await connection.execute(`
            SELECT a.*, t.firstName, t.lastName, c.className, s.name AS subject_name,
                   ay.year_name AS academic_year, at.term_name AS academic_term
            FROM assessments a
            LEFT JOIN teachers t ON t.id = a.teacher_id
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            WHERE a.id = ? AND a.school_id = ?
            LIMIT 1
        `, [assessmentId, schoolId]);
        if (!rows.length) return { schoolId, assessment: null };

        const [questions] = await connection.execute(
            'SELECT * FROM assessment_questions WHERE assessment_id = ? ORDER BY question_number',
            [assessmentId]
        );
        for (const q of questions) {
            if (q.question_type === 'objective') {
                const [options] = await connection.execute(
                    'SELECT * FROM assessment_question_options WHERE question_id = ? ORDER BY display_order',
                    [q.id]
                );
                q.options = options;
            }
        }

        const [attempts] = await connection.execute(`
            SELECT aa.*, st.firstName, st.lastName, st.admission_number,
                   ar.status AS result_status, ar.percentage, ar.grade
            FROM assessment_attempts aa
            JOIN students st ON st.id = aa.student_id
            LEFT JOIN assessment_results ar ON ar.attempt_id = aa.id
            WHERE aa.assessment_id = ?
            ORDER BY aa.submitted_at DESC, aa.id DESC
        `, [assessmentId]);

        return { schoolId, assessment: rows[0], questions, attempts };
    });

    if (!data) {
        return renderError(res, 500, 'School not configured',
            'This administrator account is not linked to a school.');
    }
    if (!data.assessment) {
        return renderError(res, 404, 'Assessment not found',
            'That assessment does not exist or belongs to another school.');
    }

    res.render('cbt/admin-assessment-detail', {
        activeCbt: 'assessments',
        assessment: data.assessment,
        questions: data.questions,
        attempts: data.attempts,
        ...viewMeta()
    });
}));

router.post('/admin/assessments/:assessmentId/cancel', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    await withConnection(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);
        await connection.execute(
            `UPDATE assessments SET status = 'cancelled', updated_at = NOW()
             WHERE id = ? AND school_id = ? AND status IN ('draft','scheduled','published')`,
            [assessmentId, schoolId]
        );
    });

    return res.redirect('/admin/assessments?msg=' + encodeURIComponent('Assessment cancelled.'));
}));

// Delete an assessment that has never been attempted. Assessments with student
// attempts are refused: their answers/results are academic records, so the
// correct action is to cancel rather than erase.
router.post('/admin/assessments/:assessmentId/delete', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const outcome = await withTransaction(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);

        const [rows] = await connection.execute(
            'SELECT id, title FROM assessments WHERE id = ? AND school_id = ? LIMIT 1 FOR UPDATE',
            [assessmentId, schoolId]
        );
        if (!rows.length) return { ok: false, message: 'Assessment not found.' };

        const [[attempts]] = await connection.execute(
            'SELECT COUNT(*) AS n FROM assessment_attempts WHERE assessment_id = ?',
            [assessmentId]
        );
        if (toNum(attempts.n) > 0) {
            return {
                ok: false,
                message: 'This assessment has student attempts, so it cannot be deleted. Cancel it instead — deleting would erase their records.'
            };
        }

        // Children first: this schema restricts deleting a paper that results or
        // answers still reference.
        await connection.execute(
            `DELETE FROM assessment_answers WHERE question_id IN
             (SELECT id FROM assessment_questions WHERE assessment_id = ?)`,
            [assessmentId]
        );
        await connection.execute(
            `DELETE FROM assessment_question_options WHERE question_id IN
             (SELECT id FROM assessment_questions WHERE assessment_id = ?)`,
            [assessmentId]
        );
        await connection.execute(
            'DELETE FROM assessment_questions WHERE assessment_id = ?',
            [assessmentId]
        );
        await connection.execute(
            'DELETE FROM assessment_results WHERE assessment_id = ?',
            [assessmentId]
        );
        await connection.execute('DELETE FROM assessments WHERE id = ?', [assessmentId]);

        return { ok: true, title: rows[0].title };
    });

    return res.redirect(
        '/admin/assessments' + (outcome.ok
            ? '?msg=' + encodeURIComponent('Assessment deleted.')
            : '?error=' + encodeURIComponent(outcome.message))
    );
}));

// ---------------------------------------------------------------------------
// ADMIN — result approval and publication
// ---------------------------------------------------------------------------
router.get('/admin/results', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const { page, perPage, offset } = pageParams(req, 20);
    const allowed = Object.keys(RESULT_STATUS);
    const requested = String(req.query.status || '');
    const statusFilter = requested === 'all'
        ? 'all'
        : (allowed.includes(requested) ? requested : 'awaiting');
    const search = String(req.query.q || '').trim();

    const data = await withConnection(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);
        if (!schoolId) return null;

        const where = ['ar.school_id = ?'];
        const params = [schoolId];
        if (statusFilter === 'awaiting') {
            where.push(`ar.status IN ('marked','review')`);
        } else if (allowed.includes(statusFilter)) {
            where.push('ar.status = ?');
            params.push(statusFilter);
        }
        if (search) {
            where.push('(st.firstName LIKE ? OR st.lastName LIKE ? OR st.admission_number LIKE ? OR a.title LIKE ?)');
            params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
        }
        const whereSql = where.join(' AND ');

        const [[countRow]] = await connection.execute(`
            SELECT COUNT(*) AS total
            FROM assessment_results ar
            JOIN assessments a ON a.id = ar.assessment_id
            JOIN students st ON st.id = ar.student_id
            WHERE ${whereSql}
        `, params);

        const [rows] = await connection.execute(`
            SELECT ar.*, a.title, a.assessment_type, st.firstName, st.lastName, st.admission_number,
                   c.className, s.name AS subject_name
            FROM assessment_results ar
            JOIN assessments a ON a.id = ar.assessment_id
            JOIN students st ON st.id = ar.student_id
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            WHERE ${whereSql}
            ORDER BY FIELD(ar.status,'marked','review','approved','published','pending_marking'), ar.updated_at DESC
            LIMIT ${perPage} OFFSET ${offset}
        `, params);

        return { total: toNum(countRow.total), rows };
    });

    if (!data) {
        return renderError(res, 500, 'School not configured',
            'This administrator account is not linked to a school.');
    }

    res.render('cbt/admin-results', {
        activeCbt: 'results',
        results: data.rows,
        total: data.total,
        page,
        perPage,
        pages: pageCount(data.total, perPage),
        search,
        statusFilter,
        statuses: allowed,
        message: req.query.msg || null,
        ...viewMeta()
    });
}));

/**
 * Apply one approval-flow transition. The status guard is re-checked inside
 * the update so two administrators cannot race the same result forward.
 */
async function adminResultAction(resultId, schoolId, fromStatuses, toStatus, userId) {
    return withConnection(async (connection) => {
        const [rows] = await connection.execute(
            'SELECT ar.* FROM assessment_results ar WHERE ar.id = ? AND ar.school_id = ? LIMIT 1',
            [resultId, schoolId]
        );
        if (!rows.length) return { ok: false, message: 'Result not found.' };
        if (!fromStatuses.includes(rows[0].status)) {
            return {
                ok: false,
                message: `That result is "${statusMeta(RESULT_STATUS, rows[0].status).label}" and cannot be changed this way.`
            };
        }

        if (toStatus === 'approved') {
            await connection.execute(
                `UPDATE assessment_results
                 SET status = 'approved', approved_by = ?, approved_at = NOW(), updated_at = NOW()
                 WHERE id = ? AND school_id = ? AND status IN ('marked','review')`,
                [userId, resultId, schoolId]
            );
            await connection.execute(
                `UPDATE assessment_attempts SET status = 'reviewed', updated_at = NOW()
                 WHERE id = ? AND status = 'marked'`,
                [rows[0].attempt_id]
            );
        } else if (toStatus === 'published') {
            await connection.execute(
                `UPDATE assessment_results
                 SET status = 'published', published_at = NOW(), updated_at = NOW()
                 WHERE id = ? AND school_id = ? AND status = 'approved'`,
                [resultId, schoolId]
            );
        } else if (toStatus === 'review') {
            await connection.execute(
                `UPDATE assessment_results
                 SET status = 'review', approved_by = NULL, approved_at = NULL, updated_at = NOW()
                 WHERE id = ? AND school_id = ? AND status = 'marked'`,
                [resultId, schoolId]
            );
        }
        return { ok: true };
    });
}

function resultActionRoute(fromStatuses, toStatus, okMessage) {
    return asyncHandler(async (req, res) => {
        const resultId = toId(req.params.resultId);
        const schoolId = await withConnection((connection) => adminSchoolId(connection, req));
        const outcome = await adminResultAction(resultId, schoolId, fromStatuses, toStatus, req.session.userId);
        return res.redirect('/admin/results?msg=' +
            encodeURIComponent(outcome.ok ? okMessage : outcome.message));
    });
}

router.post('/admin/assessment-results/:resultId/approve', authenticate, requireRole('admin'),
    resultActionRoute(['marked', 'review'], 'approved', 'Result approved.'));

router.post('/admin/assessment-results/:resultId/review', authenticate, requireRole('admin'),
    resultActionRoute(['marked'], 'review', 'Result returned for review.'));

router.post('/admin/assessment-results/:resultId/publish', authenticate, requireRole('admin'),
    resultActionRoute(['approved'], 'published', 'Result published to the student.'));

// ---------------------------------------------------------------------------
// Shared API — subjects taught in a class
// ---------------------------------------------------------------------------
router.get('/api/classes/:classId/subjects', authenticate, requireRole('teacher'),
    asyncHandler(async (req, res) => {
        const classId = toId(req.params.classId);
        if (!classId) return res.status(400).json({ success: false, error: 'Invalid class.' });

        const result = await withConnection(async (connection) => {
            const teacher = await teacherById(connection, req.session.userId);
            if (!teacher) return { status: 403, body: { success: false, error: 'Teacher not found.' } };

            const [classes] = await connection.execute(
                'SELECT id FROM classes WHERE id = ? AND school_id = ? LIMIT 1',
                [classId, teacher.school_id]
            );
            if (!classes.length) {
                return { status: 404, body: { success: false, error: 'Class not found.' } };
            }

            const [rows] = await connection.execute(`
                SELECT s.id, s.name, s.subject_code
                FROM class_subjects cs
                JOIN subjects s ON s.id = cs.subject_id
                WHERE cs.class_id = ?
                ORDER BY s.name
            `, [classId]);

            return { status: 200, body: { success: true, subjects: rows } };
        });

        return res.status(result.status).json(result.body);
    }));

// ---------------------------------------------------------------------------
// ADMIN — CBT score settings
// ---------------------------------------------------------------------------
router.get('/cbt-system-settings', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const data = await withConnection(async (connection) => {
        const schoolId = await adminSchoolId(connection, req);
        if (!schoolId) return null;
        const settings = await getSettings(connection);
        const [schoolRows] = await connection.execute('SELECT * FROM school_info WHERE id = ? LIMIT 1', [schoolId]);
        return { settings, school: schoolRows[0] || null };
    });

    if (!data) {
        return renderError(res, 500, 'School not configured',
            'This administrator account is not linked to a school.');
    }

    res.render('cbt/admin-settings', {
        activeCbt: 'settings',
        settings: data.settings,
        school: data.school,
        message: req.query.saved === '1' ? 'Settings saved.' : null,
        ...viewMeta()
    });
}));

router.post('/cbt-update-settings', authenticate, requireRole('admin'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const testMarks = Math.max(0, toNum(b.test_marks, 40));
    const examMarks = Math.max(0, toNum(b.exam_marks, 60));

    if (testMarks + examMarks <= 0) {
        return renderError(res, 400, 'Invalid score settings',
            'Test and examination maximum marks cannot both be zero.');
    }

    await withConnection(async (connection) => {
        const settings = await getSettings(connection);
        const values = [
            testMarks,
            examMarks,
            Math.max(1, toNum(b.test_duration, settings.testDuration)),
            Math.max(1, toNum(b.exam_duration, settings.examDuration)),
            b.current_year ? String(b.current_year).slice(0, 20) : settings.currentYear,
            b.current_term ? String(b.current_term).slice(0, 50) : settings.currentTerm
        ];

        if (settings.id) {
            await connection.execute(
                `UPDATE system_settings
                 SET test_marks = ?, exam_marks = ?, test_duration = ?, exam_duration = ?,
                     current_year = ?, current_term = ?, updated_at = NOW()
                 WHERE id = ?`,
                [...values, settings.id]
            );
        } else {
            await connection.execute(
                `INSERT INTO system_settings
                    (test_marks, exam_marks, test_duration, exam_duration, current_year, current_term)
                 VALUES (?,?,?,?,?,?)`,
                values
            );
        }
    });

    return res.redirect('/cbt-system-settings?saved=1');
}));

// ---------------------------------------------------------------------------
// TEACHER — assessment list
// ---------------------------------------------------------------------------
router.get('/teacher/assessments', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const teacherId = req.session.userId;
    const { page, perPage, offset } = pageParams(req, 20);
    const statusFilter = ASSESSMENT_STATUS[req.query.status] ? req.query.status : '';

    const data = await withConnection(async (connection) => {
        const where = ['a.teacher_id = ?'];
        const params = [teacherId];
        if (statusFilter) {
            where.push('a.status = ?');
            params.push(statusFilter);
        }
        const whereSql = where.join(' AND ');

        const [[countRow]] = await connection.execute(
            `SELECT COUNT(*) AS total FROM assessments a WHERE ${whereSql}`, params
        );

        const [rows] = await connection.execute(`
            SELECT a.*, c.className, s.name AS subject_name,
                   ay.year_name AS academic_year, at.term_name AS academic_term,
                   (SELECT COUNT(*) FROM assessment_questions q WHERE q.assessment_id = a.id) AS question_count,
                   (SELECT COUNT(*) FROM assessment_attempts x WHERE x.assessment_id = a.id) AS attempt_count,
                   (SELECT COUNT(*) FROM assessment_attempts x
                     WHERE x.assessment_id = a.id AND x.status = 'submitted') AS pending_marking_count
            FROM assessments a
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            WHERE ${whereSql}
            ORDER BY a.created_at DESC, a.id DESC
            LIMIT ${perPage} OFFSET ${offset}
        `, params);

        return { total: toNum(countRow.total), rows };
    });

    res.render('cbt/teacher-assessments', {
        activeCbt: 'assessments',
        assessments: data.rows,
        total: data.total,
        page,
        perPage,
        pages: pageCount(data.total, perPage),
        statusFilter,
        message: req.query.msg || null,
        error: req.query.error || null,
        ...viewMeta()
    });
}));

// ---------------------------------------------------------------------------
// TEACHER — create assessment
// ---------------------------------------------------------------------------
async function assessmentFormData(connection, schoolId) {
    const [years] = await connection.execute(
        'SELECT * FROM academic_years WHERE school_id = ? OR school_id IS NULL ORDER BY is_current DESC, start_date DESC',
        [schoolId]
    );
    const [terms] = await connection.execute(
        `SELECT at.*, ay.year_name FROM academic_terms at
         JOIN academic_years ay ON ay.id = at.academic_year_id
         WHERE at.school_id = ? OR at.school_id IS NULL
         ORDER BY ay.start_date DESC, at.id`,
        [schoolId]
    );
    const [classes] = await connection.execute(
        'SELECT id, className, classCode, level, department FROM classes WHERE school_id = ? ORDER BY level, className',
        [schoolId]
    );
    const [subjects] = await connection.execute(
        'SELECT id, name, subject_code FROM subjects ORDER BY name'
    );
    const settings = await getSettings(connection);

    return { years, terms, classes, subjects, settings };
}

router.get('/teacher/assessments/create', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const data = await withConnection(async (connection) => {
        const teacher = await teacherById(connection, req.session.userId);
        if (!teacher) return null;
        const form = await assessmentFormData(connection, teacher.school_id);
        return { teacher, ...form };
    });

    if (!data) return renderError(res, 404, 'Teacher account not found');

    res.render('cbt/teacher-create-assessment', {
        activeCbt: 'create',
        years: data.years,
        terms: data.terms,
        classes: data.classes,
        subjects: data.subjects,
        settings: data.settings,
        error: null,
        form: {},
        ...viewMeta()
    });
}));

router.post('/teacher/assessments', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const teacherId = req.session.userId;

    const teacher = await withConnection((connection) => teacherById(connection, teacherId));
    if (!teacher) return renderError(res, 403, 'Teacher account not found');

    const schoolId = teacher.school_id;
    const assessmentType = b.assessment_type;
    const objectiveCount = Math.max(0, toNum(b.objective_question_count));
    const theoryCount = Math.max(0, toNum(b.theory_question_count));
    const duration = toNum(b.duration_minutes);
    const classId = toId(b.class_id);
    const subjectId = toId(b.subject_id);

    const errors = [];
    if (!ASSESSMENT_TYPES[assessmentType]) errors.push('Choose a valid assessment type.');
    if (objectiveCount + theoryCount <= 0) errors.push('At least one objective or theory question is required.');
    if (duration <= 0) errors.push('Duration must be greater than zero.');
    if (!classId || !subjectId || !toId(b.academic_year_id) || !toId(b.academic_term_id)) {
        errors.push('Academic year, term, class and subject are required.');
    }

    // The subject must really be taught in the class: the browser only narrows
    // the dropdown, so the rule is enforced here as well.
    if (classId && subjectId) {
        const placement = await withConnection(async (connection) => {
            const [classRows] = await connection.execute(
                'SELECT id FROM classes WHERE id = ? AND school_id = ? LIMIT 1', [classId, schoolId]
            );
            if (!classRows.length) return 'class-missing';

            const [subjectRows] = await connection.execute(
                'SELECT id FROM subjects WHERE id = ? LIMIT 1', [subjectId]
            );
            if (!subjectRows.length) return 'subject-missing';

            const [[mapped]] = await connection.execute(
                'SELECT COUNT(*) AS n FROM class_subjects WHERE class_id = ?', [classId]
            );
            if (toNum(mapped.n) === 0) return 'ok'; // class has no mapping at all

            const [match] = await connection.execute(
                'SELECT 1 FROM class_subjects WHERE class_id = ? AND subject_id = ? LIMIT 1',
                [classId, subjectId]
            );
            return match.length ? 'ok' : 'not-taught';
        });

        if (placement === 'class-missing') errors.push('That class does not belong to your school.');
        else if (placement === 'subject-missing') errors.push('That subject does not exist.');
        else if (placement === 'not-taught') errors.push('The chosen subject is not taught in the selected class.');
    }

    const startAt = normalizeDateTime(b.start_datetime);
    const endAt = normalizeDateTime(b.end_datetime);
    if (!b.start_datetime || !startAt) {
        errors.push('The opening date and time is required (date and time).');
    }
    if (!b.end_datetime || !endAt) {
        errors.push('The closing date and time is required (date and time).');
    }
    if (startAt && endAt && endAt <= startAt) errors.push('The closing time must be after the opening time.');

    // The academic year must belong to the school and the term to that year.
    const yearId = toId(b.academic_year_id);
    const termId = toId(b.academic_term_id);
    if (yearId && termId) {
        const period = await withConnection(async (connection) => {
            const [years] = await connection.execute(
                'SELECT id FROM academic_years WHERE id = ? AND (school_id = ? OR school_id IS NULL) LIMIT 1',
                [yearId, schoolId]
            );
            if (!years.length) return 'year';
            const [terms] = await connection.execute(
                'SELECT id FROM academic_terms WHERE id = ? AND academic_year_id = ? LIMIT 1',
                [termId, yearId]
            );
            return terms.length ? 'ok' : 'term';
        });
        if (period === 'year') errors.push('That academic year does not belong to your school.');
        if (period === 'term') errors.push('The chosen term does not belong to the chosen academic year.');
    }

    // The title is generated from the selections (term, type, class, subject,
    // session). The browser fills it in, but the server repeats the rule so the
    // title is never empty even without JavaScript.
    let finalTitle = String(b.title || '').trim();
    if (!finalTitle && errors.length === 0) {
        const names = await withConnection(async (connection) => {
            const [rows] = await connection.execute(`
                SELECT c.className, s.name AS subject_name,
                       ay.year_name, at.term_name
                FROM classes c
                JOIN subjects s ON s.id = ?
                JOIN academic_years ay ON ay.id = ?
                JOIN academic_terms at ON at.id = ?
                WHERE c.id = ?
                LIMIT 1
            `, [subjectId, yearId, termId, classId]);
            return rows[0] || null;
        });

        finalTitle = defaultAssessmentTitle(names, assessmentType);
        if (!finalTitle) errors.push('Assessment title is required.');
    }

    if (errors.length) {
        const data = await withConnection((connection) => assessmentFormData(connection, schoolId));
        return res.status(400).render('cbt/teacher-create-assessment', {
            activeCbt: 'create',
            years: data.years,
            terms: data.terms,
            classes: data.classes,
            subjects: data.subjects,
            settings: data.settings,
            error: errors.join(' '),
            form: b,
            ...viewMeta()
        });
    }

    const assessmentId = await withTransaction(async (connection) => {
        const [result] = await connection.execute(`
            INSERT INTO assessments
                (school_id, academic_year_id, academic_term_id, class_id, subject_id, teacher_id,
                 title, assessment_type, objective_question_count, theory_question_count,
                 objective_total_marks, theory_total_marks, duration_minutes, instructions,
                 start_datetime, end_datetime, shuffle_questions, shuffle_options, status, created_by)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `, [
            schoolId,
            toId(b.academic_year_id),
            toId(b.academic_term_id),
            classId,
            subjectId,
            teacherId,
            finalTitle,
            assessmentType,
            objectiveCount,
            theoryCount,
            Math.max(0, toNum(b.objective_total_marks)),
            Math.max(0, toNum(b.theory_total_marks)),
            duration,
            b.instructions ? String(b.instructions).slice(0, 5000) : null,
            startAt,
            endAt,
            b.shuffle_questions ? 1 : 0,
            b.shuffle_options ? 1 : 0,
            'draft',
            teacherId
        ]);
        return result.insertId;
    });

    return res.redirect('/teacher/assessments/' + assessmentId + '/questions?msg=' +
        encodeURIComponent('Assessment created. Add its questions next.'));
}));

// ---------------------------------------------------------------------------
// TEACHER — question authoring
// ---------------------------------------------------------------------------
router.get('/teacher/assessments/:assessmentId/questions', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const data = await withConnection(async (connection) => {
        const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
        if (!assessment) return null;

        const [questions] = await connection.execute(
            'SELECT * FROM assessment_questions WHERE assessment_id = ? ORDER BY question_number',
            [assessmentId]
        );
        for (const q of questions) {
            if (q.question_type === 'objective') {
                const [options] = await connection.execute(
                    'SELECT * FROM assessment_question_options WHERE question_id = ? ORDER BY display_order',
                    [q.id]
                );
                q.options = options;
            }
        }

        const [[counts]] = await connection.execute(
            `SELECT SUM(question_type = 'objective') AS objective_count,
                    SUM(question_type = 'theory') AS theory_count
             FROM assessment_questions WHERE assessment_id = ?`,
            [assessmentId]
        );

        return {
            assessment,
            questions,
            objectiveCount: toNum(counts.objective_count),
            theoryCount: toNum(counts.theory_count),
            startedAttempts: await startedAttemptCount(connection, assessmentId)
        };
    });

    if (!data) {
        return renderError(res, 404, 'Assessment not found',
            'That assessment does not exist or belongs to another teacher.');
    }

    res.render('cbt/teacher-questions', {
        activeCbt: 'assessments',
        assessment: data.assessment,
        questions: data.questions,
        objectiveCount: data.objectiveCount,
        theoryCount: data.theoryCount,
        canEdit: data.startedAttempts === 0,
        message: req.query.msg || null,
        error: req.query.error || null,
        ...viewMeta()
    });
}));

router.post('/teacher/assessments/:assessmentId/questions', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');
    const back = '/teacher/assessments/' + assessmentId + '/questions';
    const fail = (message) => res.redirect(back + '?error=' + encodeURIComponent(message));

    const b = req.body || {};
    const questionType = b.question_type === 'theory' ? 'theory' : 'objective';
    const questionText = String(b.question_text || '').trim();
    const marks = toNum(b.marks);

    if (!questionText) return fail('Question text is required.');
    if (marks <= 0) return fail('Marks must be greater than zero.');
    if (questionType === 'objective' && !['multiple_choice', 'true_false'].includes(b.objective_type)) {
        return fail('Choose a valid objective question format.');
    }

    try {
        await withTransaction(async (connection) => {
            const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
            if (!assessment) throw new Error('Assessment not found.');

            if (!['draft', 'scheduled', 'published'].includes(assessment.status)) {
                throw new Error('This assessment is closed and its questions can no longer change.');
            }

            if (await startedAttemptCount(connection, assessmentId) > 0) {
                throw new Error('Questions can no longer be edited: students have already started this assessment.');
            }

            const [[nextNumber]] = await connection.execute(
                'SELECT COALESCE(MAX(question_number), 0) + 1 AS next_no FROM assessment_questions WHERE assessment_id = ?',
                [assessmentId]
            );

            const [inserted] = await connection.execute(`
                INSERT INTO assessment_questions
                    (assessment_id, question_number, question_type, objective_type,
                     question_text, marks, marking_guide, explanation)
                VALUES (?,?,?,?,?,?,?,?)
            `, [
                assessmentId,
                toNum(nextNumber.next_no, 1),
                questionType,
                questionType === 'objective' ? b.objective_type : null,
                questionText,
                marks,
                b.marking_guide ? String(b.marking_guide).slice(0, 5000) : null,
                b.explanation ? String(b.explanation).slice(0, 5000) : null
            ]);

            if (questionType === 'objective') {
                let options = [];
                if (b.objective_type === 'true_false') {
                    options = [
                        { label: 'A', text: 'True', correct: String(b.correct_answer || '').toLowerCase() === 'true' },
                        { label: 'B', text: 'False', correct: String(b.correct_answer || '').toLowerCase() === 'false' }
                    ];
                } else {
                    const texts = b.options || {};
                    const correctIndex = b.correct_index != null ? String(b.correct_index) : null;
                    Object.keys(texts)
                        .sort((x, y) => Number(x) - Number(y))
                        .forEach((key, i) => {
                            const text = String(texts[key] || '').trim();
                            if (!text) return;
                            options.push({
                                label: String.fromCharCode(65 + i),
                                text,
                                correct: correctIndex !== null && Number(correctIndex) === Number(key)
                            });
                        });
                }

                if (options.length < 2) throw new Error('Objective questions need at least two options.');
                if (options.filter((o) => o.correct).length !== 1) {
                    throw new Error('Select exactly one correct option.');
                }

                for (let i = 0; i < options.length; i++) {
                    await connection.execute(`
                        INSERT INTO assessment_question_options
                            (question_id, option_label, option_text, is_correct, display_order)
                        VALUES (?,?,?,?,?)
                    `, [inserted.insertId, options[i].label, options[i].text, options[i].correct ? 1 : 0, i + 1]);
                }
            }

            // Never allow more questions than the assessment configuration declares.
            const [[totals]] = await connection.execute(
                `SELECT SUM(question_type = 'objective') AS objective_count,
                        SUM(question_type = 'theory') AS theory_count
                 FROM assessment_questions WHERE assessment_id = ?`,
                [assessmentId]
            );
            if (toNum(totals.objective_count) > toNum(assessment.objective_question_count)
                || toNum(totals.theory_count) > toNum(assessment.theory_question_count)) {
                throw new Error('This exceeds the question counts set for the assessment.');
            }
        });

        return res.redirect(back + '?msg=' + encodeURIComponent('Question added.'));
    } catch (err) {
        return fail(err.message);
    }
}));

router.post('/teacher/assessments/:assessmentId/questions/:questionId/delete', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    const questionId = toId(req.params.questionId);
    const back = '/teacher/assessments/' + assessmentId + '/questions';

    try {
        await withTransaction(async (connection) => {
            const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
            if (!assessment) throw new Error('Assessment not found.');

            if (!['draft', 'scheduled', 'published'].includes(assessment.status)) {
                throw new Error('This assessment is closed and its questions can no longer change.');
            }

            if (await startedAttemptCount(connection, assessmentId) > 0) {
                throw new Error('Questions cannot be deleted after students have started.');
            }

            await connection.execute(
                'DELETE FROM assessment_questions WHERE id = ? AND assessment_id = ?',
                [questionId, assessmentId]
            );

            // Keep numbering contiguous. The number is unique per assessment, so
            // move every row out of the way (negative values) before resequencing.
            const [remaining] = await connection.execute(
                'SELECT id FROM assessment_questions WHERE assessment_id = ? ORDER BY question_number',
                [assessmentId]
            );
            await connection.execute(
                'UPDATE assessment_questions SET question_number = -id WHERE assessment_id = ?',
                [assessmentId]
            );
            for (let i = 0; i < remaining.length; i++) {
                await connection.execute(
                    'UPDATE assessment_questions SET question_number = ? WHERE id = ?',
                    [i + 1, remaining[i].id]
                );
            }
        });
        return res.redirect(back + '?msg=' + encodeURIComponent('Question deleted.'));
    } catch (err) {
        return res.redirect(back + '?error=' + encodeURIComponent(err.message));
    }
}));

router.post('/teacher/assessments/:assessmentId/publish', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    const back = '/teacher/assessments/' + assessmentId + '/questions';

    try {
        await withTransaction(async (connection) => {
            const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
            if (!assessment) throw new Error('Assessment not found.');

            const [[counts]] = await connection.execute(
                `SELECT SUM(question_type = 'objective') AS objective_count,
                        SUM(question_type = 'theory') AS theory_count
                 FROM assessment_questions WHERE assessment_id = ?`,
                [assessmentId]
            );
            if (toNum(counts.objective_count) !== toNum(assessment.objective_question_count)
                || toNum(counts.theory_count) !== toNum(assessment.theory_question_count)) {
                throw new Error(
                    `Add all configured questions first: ${assessment.objective_question_count} objective and ` +
                    `${assessment.theory_question_count} theory (currently ${toNum(counts.objective_count)} and ${toNum(counts.theory_count)}).`
                );
            }
            if (toNum(assessment.objective_total_marks) + toNum(assessment.theory_total_marks) <= 0) {
                throw new Error('Set the objective and theory total marks before publishing.');
            }

            const [result] = await connection.execute(
                `UPDATE assessments
                 SET status = 'published', published_at = NOW(), updated_at = NOW()
                 WHERE id = ? AND teacher_id = ? AND status IN ('draft','scheduled','published')`,
                [assessmentId, req.session.userId]
            );
            if (result.affectedRows === 0) {
                throw new Error('This assessment can no longer be published.');
            }
        });
        return res.redirect('/teacher/assessments?msg=' +
            encodeURIComponent('Assessment published. Students can now see it.'));
    } catch (err) {
        return res.redirect(back + '?error=' + encodeURIComponent(err.message));
    }
}));

// ---------------------------------------------------------------------------
// TEACHER — delete a draft/scheduled/cancelled assessment
// ---------------------------------------------------------------------------
router.post('/teacher/assessments/:assessmentId/delete', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const outcome = await withTransaction(async (connection) => {
        const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
        if (!assessment) return { ok: false, message: 'Assessment not found.' };

        const [[attempts]] = await connection.execute(
            'SELECT COUNT(*) AS n FROM assessment_attempts WHERE assessment_id = ?',
            [assessmentId]
        );
        if (toNum(attempts.n) > 0) {
            return {
                ok: false,
                message: 'This assessment has student attempts, so it cannot be deleted. Cancel it instead.'
            };
        }

        await connection.execute(
            `DELETE FROM assessment_answers WHERE question_id IN
             (SELECT id FROM assessment_questions WHERE assessment_id = ?)`,
            [assessmentId]
        );
        await connection.execute(
            `DELETE FROM assessment_question_options WHERE question_id IN
             (SELECT id FROM assessment_questions WHERE assessment_id = ?)`,
            [assessmentId]
        );
        await connection.execute('DELETE FROM assessment_questions WHERE assessment_id = ?', [assessmentId]);
        await connection.execute('DELETE FROM assessment_results WHERE assessment_id = ?', [assessmentId]);
        await connection.execute(
            'DELETE FROM assessments WHERE id = ? AND teacher_id = ?',
            [assessmentId, req.session.userId]
        );

        return { ok: true };
    });

    return res.redirect(
        '/teacher/assessments' + (outcome.ok
            ? '?msg=' + encodeURIComponent('Assessment deleted.')
            : '?error=' + encodeURIComponent(outcome.message))
    );
}));

// ---------------------------------------------------------------------------
// TEACHER — submissions, marking and results
// ---------------------------------------------------------------------------
router.get('/teacher/assessments/marking', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const attempts = await withConnection(async (connection) => {
        const [rows] = await connection.execute(`
            SELECT aa.id AS attempt_id, aa.status AS attempt_status, aa.submitted_at,
                   aa.objective_score, aa.theory_score, aa.total_score,
                   st.firstName, st.lastName, st.admission_number,
                   a.id AS assessment_id, a.title, a.assessment_type,
                   s.name AS subject_name, c.className,
                   ar.id AS result_id, ar.status AS result_status,
                   (SELECT COUNT(*) FROM assessment_questions q
                     WHERE q.assessment_id = a.id AND q.question_type = 'theory') AS theory_questions,
                   (SELECT COUNT(*) FROM assessment_answers ans
                     JOIN assessment_questions q ON q.id = ans.question_id
                    WHERE ans.attempt_id = aa.id AND q.question_type = 'theory'
                      AND ans.marking_status = 'marked') AS theory_marked
            FROM assessment_attempts aa
            JOIN assessments a ON a.id = aa.assessment_id
            JOIN students st ON st.id = aa.student_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN assessment_results ar ON ar.attempt_id = aa.id
            WHERE a.teacher_id = ? AND aa.status IN ('submitted','marked','reviewed')
            ORDER BY (aa.status = 'submitted') DESC, aa.submitted_at DESC
        `, [req.session.userId]);
        return rows;
    });

    res.render('cbt/teacher-marking', {
        activeCbt: 'marking',
        attempts,
        message: req.query.msg || null,
        ...viewMeta()
    });
}));

router.get('/teacher/assessments/:assessmentId/submissions', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const data = await withConnection(async (connection) => {
        const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
        if (!assessment) return null;

        const [attempts] = await connection.execute(`
            SELECT aa.*, st.firstName, st.lastName, st.admission_number,
                   ar.id AS result_id, ar.status AS result_status, ar.percentage, ar.grade
            FROM assessment_attempts aa
            JOIN students st ON st.id = aa.student_id
            LEFT JOIN assessment_results ar ON ar.attempt_id = aa.id
            WHERE aa.assessment_id = ?
            ORDER BY (aa.status = 'submitted') DESC, aa.submitted_at DESC, st.lastName
        `, [assessmentId]);

        const [classRows] = await connection.execute('SELECT className FROM classes WHERE id = ?', [assessment.class_id]);
        const [[totals]] = await connection.execute(
            `SELECT COUNT(*) AS total FROM students WHERE classId = ? AND status = 'active'`,
            [assessment.class_id]
        );

        return {
            assessment,
            attempts,
            className: classRows[0] ? classRows[0].className : '—',
            classSize: toNum(totals.total)
        };
    });

    if (!data) {
        return renderError(res, 404, 'Assessment not found',
            'That assessment does not exist or belongs to another teacher.');
    }

    res.render('cbt/teacher-submissions', {
        activeCbt: 'assessments',
        assessment: data.assessment,
        attempts: data.attempts,
        className: data.className,
        classSize: data.classSize,
        ...viewMeta()
    });
}));

router.get('/teacher/assessments/attempt/:attemptId/mark', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const attemptId = toId(req.params.attemptId);
    if (!attemptId) return renderError(res, 404, 'Submission not found');

    const data = await withConnection(async (connection) => {
        const [rows] = await connection.execute(`
            SELECT aa.*, a.title, a.assessment_type, a.teacher_id,
                   st.firstName, st.lastName, st.admission_number,
                   s.name AS subject_name, c.className,
                   ar.status AS result_status, ar.remarks
            FROM assessment_attempts aa
            JOIN assessments a ON a.id = aa.assessment_id
            JOIN students st ON st.id = aa.student_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN classes c ON c.id = a.class_id
            LEFT JOIN assessment_results ar ON ar.attempt_id = aa.id
            WHERE aa.id = ? AND a.teacher_id = ?
            LIMIT 1
        `, [attemptId, req.session.userId]);
        if (!rows.length) return null;
        const attempt = rows[0];

        const [questions] = await connection.execute(`
            SELECT q.id, q.question_number, q.question_text, q.marks, q.marking_guide,
                   ans.answer_text, ans.marks_awarded, ans.teacher_feedback,
                   ans.marking_status, ans.id AS answer_id
            FROM assessment_questions q
            LEFT JOIN assessment_answers ans ON ans.question_id = q.id AND ans.attempt_id = ?
            WHERE q.assessment_id = ? AND q.question_type = 'theory'
            ORDER BY q.question_number
        `, [attemptId, attempt.assessment_id]);

        return { attempt, questions };
    });

    if (!data) {
        return renderError(res, 403, 'Not allowed',
            'You can only mark assessments that belong to you.');
    }

    res.render('cbt/teacher-mark', {
        activeCbt: 'marking',
        attempt: data.attempt,
        questions: data.questions,
        message: req.query.msg || null,
        error: req.query.error || null,
        ...viewMeta()
    });
}));

router.post('/teacher/assessments/attempt/:attemptId/mark', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const attemptId = toId(req.params.attemptId);
    const back = '/teacher/assessments/attempt/' + attemptId + '/mark';
    if (!attemptId) return renderError(res, 404, 'Submission not found');

    // Marks arrive as flat field names (mark_<questionId>) rather than nested
    // form keys: nested numeric keys are parsed into sparse arrays and lose
    // their indexes, which silently dropped marks.
    const body = req.body || {};

    try {
        const summary = await withTransaction(async (connection) => {
            const [ownedRows] = await connection.execute(`
                SELECT aa.*, a.assessment_type, a.objective_total_marks, a.theory_total_marks,
                       a.subject_id, a.class_id, a.academic_year_id, a.academic_term_id, a.school_id,
                       a.title, a.teacher_id
                FROM assessment_attempts aa
                JOIN assessments a ON a.id = aa.assessment_id
                WHERE aa.id = ? AND a.teacher_id = ?
                FOR UPDATE
            `, [attemptId, req.session.userId]);
            if (!ownedRows.length) throw Object.assign(new Error('You cannot mark this submission.'), { status: 403 });
            const attempt = ownedRows[0];

            if (!['submitted', 'marked'].includes(attempt.status)) {
                throw new Error('This submission is not ready for marking.');
            }

            // Never rewrite a result the school has already signed off on.
            const [resultRows] = await connection.execute(
                'SELECT status FROM assessment_results WHERE attempt_id = ? LIMIT 1 FOR UPDATE',
                [attemptId]
            );
            if (resultRows.length && ['approved', 'published'].includes(resultRows[0].status)) {
                throw new Error(
                    'This result has already been approved or published. ' +
                    'Ask an administrator to return it for review before changing the marks.'
                );
            }

            const [theoryQuestions] = await connection.execute(`
                SELECT id, question_number, marks
                FROM assessment_questions
                WHERE assessment_id = ? AND question_type = 'theory'
                ORDER BY question_number
            `, [attempt.assessment_id]);

            let theoryScore = 0;
            for (const question of theoryQuestions) {
                const raw = body['mark_' + question.id];
                if (raw === '' || raw === undefined || raw === null) {
                    throw new Error(`Enter marks for theory question ${question.question_number}.`);
                }
                const awarded = Number(raw);
                if (!Number.isFinite(awarded)) {
                    throw new Error(`Marks for theory question ${question.question_number} must be a number.`);
                }
                if (awarded < 0) {
                    throw new Error(`Marks for theory question ${question.question_number} cannot be negative.`);
                }
                if (awarded > toNum(question.marks)) {
                    throw new Error(`Marks for theory question ${question.question_number} cannot exceed ${toNum(question.marks)}.`);
                }
                theoryScore += awarded;

                const feedback = body['feedback_' + question.id]
                    ? String(body['feedback_' + question.id]).slice(0, 2000)
                    : null;

                await connection.execute(`
                    INSERT INTO assessment_answers
                        (attempt_id, question_id, marks_awarded, marking_status, teacher_feedback, marked_by, marked_at)
                    VALUES (?,?,?,'marked',?,?,NOW())
                    ON DUPLICATE KEY UPDATE
                        marks_awarded = VALUES(marks_awarded),
                        marking_status = 'marked',
                        teacher_feedback = VALUES(teacher_feedback),
                        marked_by = VALUES(marked_by),
                        marked_at = NOW(),
                        updated_at = NOW()
                `, [attemptId, question.id, awarded, feedback, req.session.userId]);
            }

            const objectiveScore = toNum(attempt.objective_score);
            const settings = await getSettings(connection);
            const maximumScore = maxMarksFor(settings, attempt.assessment_type);

            // Raw marks come from the paper; the official score is scaled to the
            // configured maximum (40 for a test, 60 for an examination). The
            // percentage is derived from the raw ratio so rounding never distorts it.
            const rawMaximum = toNum(attempt.objective_total_marks) + toNum(attempt.theory_total_marks);
            const rawTotal = objectiveScore + theoryScore;
            const ratio = rawMaximum > 0 ? rawTotal / rawMaximum : 0;
            const totalScore = round2(ratio * maximumScore);
            const percentage = round2(ratio * 100);
            const graded = gradeFor(percentage);

            await connection.execute(`
                UPDATE assessment_attempts
                SET status = 'marked', theory_score = ?, total_score = ?, updated_at = NOW()
                WHERE id = ?
            `, [round2(theoryScore), totalScore, attemptId]);

            const [resultUpdate] = await connection.execute(`
                UPDATE assessment_results
                SET theory_score = ?, total_score = ?, objective_score = ?, maximum_score = ?,
                    percentage = ?, grade = ?, status = 'marked', marked_by = ?, marked_at = NOW(),
                    updated_at = NOW()
                WHERE attempt_id = ?
            `, [round2(theoryScore), totalScore, round2(objectiveScore), maximumScore,
                percentage, graded.grade, req.session.userId, attemptId]);

            // Defensive: always leave a result row behind for the administrator.
            if (resultUpdate.affectedRows === 0) {
                await connection.execute(`
                    INSERT INTO assessment_results
                        (assessment_id, attempt_id, student_id, school_id, objective_score, theory_score,
                         total_score, maximum_score, percentage, grade, status, marked_by, marked_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?, 'marked', ?, NOW())
                `, [attempt.assessment_id, attemptId, attempt.student_id, attempt.school_id,
                    round2(objectiveScore), round2(theoryScore), totalScore, maximumScore,
                    percentage, graded.grade, req.session.userId]);
            }

            // Official academic record: test and exam components are stored
            // separately and never overwrite each other.
            const [yearRows] = await connection.execute(
                'SELECT year_name FROM academic_years WHERE id = ?', [attempt.academic_year_id]);
            const [termRows] = await connection.execute(
                'SELECT term_name FROM academic_terms WHERE id = ?', [attempt.academic_term_id]);
            const yearName = yearRows[0] ? yearRows[0].year_name : settings.currentYear;
            const termName = termRows[0] ? termRows[0].term_name : settings.currentTerm;

            const testValue = attempt.assessment_type === 'mid_term_test' ? totalScore : 0;
            const examValue = attempt.assessment_type === 'terminal_exam' ? totalScore : 0;
            const evaluationType = attempt.assessment_type === 'mid_term_test' ? 'Test' : 'Exam';

            await connection.execute(`
                INSERT INTO student_scores
                    (student_id, subject_id, term, academic_year, test_score, exam_score,
                     school_id, class_id, evaluation_type, evaluation_id, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,NOW())
                ON DUPLICATE KEY UPDATE
                    test_score = IF(? = 'mid_term_test', ?, test_score),
                    exam_score = IF(? = 'terminal_exam', ?, exam_score),
                    evaluation_type = VALUES(evaluation_type),
                    evaluation_id = VALUES(evaluation_id),
                    school_id = VALUES(school_id),
                    class_id = VALUES(class_id),
                    updated_at = NOW()
            `, [
                attempt.student_id, attempt.subject_id, termName, yearName,
                testValue, examValue, attempt.school_id, attempt.class_id,
                evaluationType, attempt.assessment_id,
                attempt.assessment_type, testValue,
                attempt.assessment_type, examValue
            ]);

            return { theoryScore, totalScore, maximumScore, percentage, grade: graded.grade };
        });

        return res.redirect(back + '?msg=' + encodeURIComponent(
            `Marking saved: ${summary.totalScore}/${summary.maximumScore} (${summary.percentage}%, grade ${summary.grade}).`
        ));
    } catch (err) {
        return res.redirect(back + '?error=' + encodeURIComponent(err.message));
    }
}));

router.get('/teacher/assessments/:assessmentId/results', authenticate, requireRole('teacher'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const data = await withConnection(async (connection) => {
        const assessment = await loadTeacherAssessment(connection, assessmentId, req.session.userId);
        if (!assessment) return null;

        const [results] = await connection.execute(`
            SELECT ar.*, st.firstName, st.lastName, st.admission_number, aa.status AS attempt_status,
                   ss.id AS official_row_id, ss.test_score AS official_test_score,
                   ss.exam_score AS official_exam_score, ss.total_score AS official_total_score
            FROM assessment_results ar
            JOIN students st ON st.id = ar.student_id
            LEFT JOIN assessment_attempts aa ON aa.id = ar.attempt_id
            LEFT JOIN assessments a ON a.id = ar.assessment_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN student_scores ss
                   ON ss.student_id = ar.student_id
                  AND ss.subject_id = a.subject_id
                  AND ss.term = at.term_name
                  AND ss.academic_year = ay.year_name
                  AND ss.class_id = a.class_id
            WHERE ar.assessment_id = ?
            ORDER BY st.lastName, st.firstName
        `, [assessmentId]);

        return { assessment, results };
    });

    if (!data) {
        return renderError(res, 404, 'Assessment not found',
            'That assessment does not exist or belongs to another teacher.');
    }

    res.render('cbt/teacher-results', {
        activeCbt: 'assessments',
        assessment: data.assessment,
        results: data.results,
        ...viewMeta()
    });
}));

// ---------------------------------------------------------------------------
// STUDENT — available assessments
// ---------------------------------------------------------------------------
router.get('/student/assessments', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const data = await withConnection(async (connection) => {
        const student = await studentById(connection, req.session.userId);
        if (!student) return null;

        const [assessments] = await connection.execute(`
            SELECT a.*, s.name AS subject_name,
                   ay.year_name AS academic_year, at.term_name AS academic_term,
                   aa.id AS attempt_id, aa.status AS attempt_status,
                   ar.status AS result_status
            FROM assessments a
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            LEFT JOIN assessment_attempts aa ON aa.assessment_id = a.id AND aa.student_id = ?
            LEFT JOIN assessment_results ar ON ar.attempt_id = aa.id
            WHERE a.school_id = ? AND a.class_id = ? AND a.status = 'published'
              AND (a.end_datetime IS NULL OR a.end_datetime >= NOW())
            ORDER BY (a.end_datetime IS NULL) ASC, a.end_datetime ASC, a.id DESC
        `, [student.id, student.school_id, student.classId]);

        const now = Date.now();
        for (const a of assessments) {
            a.is_open_now = (!a.start_datetime || new Date(a.start_datetime).getTime() <= now)
                && (!a.end_datetime || new Date(a.end_datetime).getTime() >= now);
        }

        return { student, assessments };
    });

    if (!data) return renderError(res, 404, 'Student record not found');

    res.render('cbt/student-assessments', {
        activeCbt: 'assessments',
        student: data.student,
        assessments: data.assessments,
        ...viewMeta()
    });
}));

router.get('/student/assessments/:assessmentId', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    const data = await withConnection(async (connection) => {
        const student = await studentById(connection, req.session.userId);
        if (!student) return null;

        const [rows] = await connection.execute(`
            SELECT a.*, s.name AS subject_name, ay.year_name AS academic_year, at.term_name AS academic_term
            FROM assessments a
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            WHERE a.id = ? AND a.school_id = ? AND a.class_id = ? AND a.status = 'published'
            LIMIT 1
        `, [assessmentId, student.school_id, student.classId]);
        if (!rows.length) return { student, assessment: null };

        const [attempts] = await connection.execute(
            'SELECT * FROM assessment_attempts WHERE assessment_id = ? AND student_id = ? ORDER BY attempt_number DESC LIMIT 1',
            [assessmentId, student.id]
        );

        return { student, assessment: rows[0], attempt: attempts[0] || null };
    });

    if (!data) return renderError(res, 404, 'Student record not found');
    if (!data.assessment) {
        return renderError(res, 404, 'Assessment not available',
            'This assessment is not published for your class, or it belongs to another class.');
    }

    const { assessment, attempt } = data;

    if (attempt && ['submitted', 'marked', 'reviewed', 'expired'].includes(attempt.status)) {
        return res.redirect('/student/attempts/' + attempt.id + '/result');
    }
    if (attempt && attempt.status === 'in_progress') {
        return res.redirect('/student/attempts/' + attempt.id);
    }

    const now = Date.now();
    if (assessment.start_datetime && new Date(assessment.start_datetime).getTime() > now) {
        return renderError(res, 400, 'Assessment not open yet',
            'This assessment opens on ' + assessment.start_datetime + '.');
    }
    if (assessment.end_datetime && new Date(assessment.end_datetime).getTime() < now) {
        return renderError(res, 400, 'Assessment closed',
            'This assessment closed on ' + assessment.end_datetime + ' and can no longer be taken.');
    }

    res.render('cbt/student-start', {
        activeCbt: 'assessments',
        student: data.student,
        assessment,
        ...viewMeta()
    });
}));

router.post('/student/assessments/:assessmentId/start', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const assessmentId = toId(req.params.assessmentId);
    if (!assessmentId) return renderError(res, 404, 'Assessment not found');

    let outcome;
    try {
        outcome = await withTransaction(async (connection) => {
            const [studentRows] = await connection.execute(
                'SELECT * FROM students WHERE id = ? LIMIT 1', [req.session.userId]
            );
            if (!studentRows.length) throw new Error('Student record not found.');
            const student = studentRows[0];

            const [rows] = await connection.execute(`
                SELECT * FROM assessments
                WHERE id = ? AND school_id = ? AND class_id = ? AND status = 'published'
                LIMIT 1
                FOR UPDATE
            `, [assessmentId, student.school_id, student.classId]);
            if (!rows.length) throw new Error('This assessment is not available to your class.');
            const assessment = rows[0];

            const now = Date.now();
            if (assessment.start_datetime && new Date(assessment.start_datetime).getTime() > now) {
                throw new Error('This assessment has not opened yet.');
            }
            if (assessment.end_datetime && new Date(assessment.end_datetime).getTime() < now) {
                throw new Error('This assessment has closed.');
            }

            const [existing] = await connection.execute(
                'SELECT * FROM assessment_attempts WHERE assessment_id = ? AND student_id = ? ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE',
                [assessmentId, student.id]
            );

            if (existing.length) {
                const attempt = existing[0];
                if (attempt.status === 'in_progress') {
                    if (attempt.expires_at && new Date(attempt.expires_at).getTime() < now) {
                        // Commit the auto-submission as part of this transaction,
                        // then send the student to the result page.
                        await finalizeAttempt(connection, attempt.id, student.id, 'time_expired');
                        return { expiredAttemptId: attempt.id };
                    }
                    return { attemptId: attempt.id };
                }
                throw new Error('You have already submitted this assessment.');
            }

            const duration = toNum(assessment.duration_minutes, 60);
            let expiresAt = new Date(now + duration * 60000);
            if (assessment.end_datetime && new Date(assessment.end_datetime).getTime() < expiresAt.getTime()) {
                expiresAt = new Date(assessment.end_datetime);
            }

            const [inserted] = await connection.execute(`
                INSERT INTO assessment_attempts
                    (assessment_id, student_id, school_id, attempt_number, status, started_at, expires_at)
                VALUES (?,?,?,?, 'in_progress', NOW(), ?)
            `, [assessmentId, student.id, student.school_id, 1, expiresAt]);

            return { attemptId: inserted.insertId };
        });
    } catch (err) {
        return renderError(res, 400, 'Assessment not started', err.message);
    }

    if (outcome.expiredAttemptId) {
        return res.redirect('/student/attempts/' + outcome.expiredAttemptId + '/result');
    }
    return res.redirect('/student/attempts/' + outcome.attemptId);
}));

/** Mark an attempt's objective answers and move it to `submitted`. */
async function finalizeAttempt(connection, attemptId, studentId, reason) {
    const [attemptRows] = await connection.execute(`
        SELECT aa.*, a.school_id, a.assessment_type, a.class_id, a.subject_id,
               a.academic_year_id, a.academic_term_id
        FROM assessment_attempts aa
        JOIN assessments a ON a.id = aa.assessment_id
        WHERE aa.id = ? AND aa.student_id = ?
        FOR UPDATE
    `, [attemptId, studentId]);

    if (!attemptRows.length) throw Object.assign(new Error('Attempt not found'), { status: 404 });
    const attempt = attemptRows[0];
    if (attempt.status !== 'in_progress') return { alreadySubmitted: true };

    const [questions] = await connection.execute(
        'SELECT id, question_type, marks FROM assessment_questions WHERE assessment_id = ? ORDER BY question_number',
        [attempt.assessment_id]
    );

    let objectiveScore = 0;
    for (const question of questions) {
        if (question.question_type !== 'objective') continue;
        const marks = toNum(question.marks);

        const [answers] = await connection.execute(`
            SELECT ans.id, o.is_correct
            FROM assessment_answers ans
            LEFT JOIN assessment_question_options o ON o.id = ans.selected_option_id
            WHERE ans.attempt_id = ? AND ans.question_id = ?
            LIMIT 1
        `, [attemptId, question.id]);

        const isCorrect = answers.length > 0 && Number(answers[0].is_correct) === 1;
        const awarded = isCorrect ? marks : 0;
        objectiveScore += awarded;

        if (answers.length) {
            await connection.execute(`
                UPDATE assessment_answers
                SET is_correct = ?, marks_awarded = ?, marking_status = 'marked', updated_at = NOW()
                WHERE id = ?
            `, [isCorrect ? 1 : 0, awarded, answers[0].id]);
        }
    }

    await connection.execute(`
        UPDATE assessment_attempts
        SET status = 'submitted', submitted_at = NOW(), submission_reason = ?,
            objective_score = ?, theory_score = 0, total_score = 0, updated_at = NOW()
        WHERE id = ?
    `, [reason || null, round2(objectiveScore), attemptId]);

    // The result starts as pending_marking: nothing is published or shown to
    // the student, and student_scores is only written once theory is marked.
    await connection.execute(`
        INSERT INTO assessment_results
            (assessment_id, attempt_id, student_id, school_id, objective_score, theory_score,
             total_score, maximum_score, percentage, grade, status)
        VALUES (?,?,?,?,?,0,0,0,0,NULL,'pending_marking')
        ON DUPLICATE KEY UPDATE
            objective_score = VALUES(objective_score),
            theory_score = 0,
            total_score = 0,
            maximum_score = 0,
            percentage = 0,
            grade = NULL,
            status = 'pending_marking',
            updated_at = NOW()
    `, [attempt.assessment_id, attemptId, studentId, attempt.school_id, round2(objectiveScore)]);

    return { alreadySubmitted: false, objectiveScore: round2(objectiveScore) };
}

/** Load an attempt belonging to the signed-in student. */
async function loadAttempt(connection, attemptId, studentId) {
    const [rows] = await connection.execute(`
        SELECT aa.*, a.title, a.instructions, a.duration_minutes, a.school_id, a.class_id,
               a.academic_year_id, a.academic_term_id, a.assessment_type,
               a.shuffle_questions, a.shuffle_options,
               s.name AS subject_name
        FROM assessment_attempts aa
        JOIN assessments a ON a.id = aa.assessment_id
        LEFT JOIN subjects s ON s.id = a.subject_id
        WHERE aa.id = ? AND aa.student_id = ?
        LIMIT 1
    `, [attemptId, studentId]);
    return rows[0] || null;
}

router.get('/student/attempts/:attemptId', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const attemptId = toId(req.params.attemptId);
    if (!attemptId) return renderError(res, 404, 'Attempt not found');

    const data = await withConnection(async (connection) => {
        const attempt = await loadAttempt(connection, attemptId, req.session.userId);
        if (!attempt) return null;

        if (attempt.status !== 'in_progress') return { attempt, closed: true, questions: [], answerMap: {}, remaining: 0 };

        const now = Date.now();
        if (attempt.expires_at && new Date(attempt.expires_at).getTime() < now) {
            await withTransaction((tx) => finalizeAttempt(tx, attemptId, req.session.userId, 'time_expired'));
            return { attempt, closed: true, questions: [], answerMap: {}, remaining: 0 };
        }

        const [questions] = await connection.execute(
            `SELECT * FROM assessment_questions WHERE assessment_id = ? ORDER BY ${attempt.shuffle_questions ? 'RAND()' : 'question_number'}`,
            [attempt.assessment_id]
        );
        for (const q of questions) {
            if (q.question_type !== 'objective') continue;
            const [options] = await connection.execute(
                `SELECT id, option_label, option_text FROM assessment_question_options
                 WHERE question_id = ? ORDER BY ${attempt.shuffle_options ? 'RAND()' : 'display_order'}`,
                [q.id]
            );
            q.options = options;
        }

        const [answers] = await connection.execute(
            'SELECT question_id, selected_option_id, answer_text FROM assessment_answers WHERE attempt_id = ?',
            [attemptId]
        );
        const answerMap = {};
        for (const a of answers) {
            answerMap[a.question_id] = {
                selected_option_id: a.selected_option_id,
                answer_text: a.answer_text
            };
        }

        const remaining = attempt.expires_at
            ? Math.max(0, Math.floor((new Date(attempt.expires_at).getTime() - now) / 1000))
            : toNum(attempt.duration_minutes, 60) * 60;

        return {
            attempt,
            closed: false,
            questions: sanitizeQuestions(questions),
            answerMap,
            remaining
        };
    });

    if (!data) return renderError(res, 404, 'Attempt not found');
    if (data.closed) return res.redirect('/student/attempts/' + attemptId + '/result');

    res.render('cbt/student-exam', {
        activeCbt: 'assessments',
        assessment: data.attempt,
        attempt: data.attempt,
        questions: data.questions,
        answerMap: data.answerMap,
        remaining: data.remaining,
        ...viewMeta()
    });
}));

router.post('/student/attempts/:attemptId/answer', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const attemptId = toId(req.params.attemptId);
    const questionId = toId(req.body ? req.body.questionId : null);
    if (!attemptId || !questionId) {
        return res.status(400).json({ success: false, error: 'Invalid question.' });
    }

    try {
        await withConnection(async (connection) => {
            const [owned] = await connection.execute(`
                SELECT aa.id, aa.status, aa.expires_at, aa.assessment_id, q.question_type
                FROM assessment_attempts aa
                JOIN assessment_questions q ON q.id = ? AND q.assessment_id = aa.assessment_id
                WHERE aa.id = ? AND aa.student_id = ?
                LIMIT 1
            `, [questionId, attemptId, req.session.userId]);

            if (!owned.length) throw Object.assign(new Error('No active attempt for this question.'), { status: 403 });
            const attempt = owned[0];

            if (attempt.status !== 'in_progress') throw new Error('This attempt has already been submitted.');
            if (attempt.expires_at && new Date(attempt.expires_at).getTime() < Date.now()) {
                throw new Error('Time has expired for this assessment.');
            }

            let selectedOptionId = null;
            let answerText = null;

            if (attempt.question_type === 'objective') {
                const optionId = toId(req.body ? req.body.selectedOptionId : null);
                if (!optionId) throw new Error('Choose an option.');
                const [options] = await connection.execute(
                    'SELECT id FROM assessment_question_options WHERE id = ? AND question_id = ? LIMIT 1',
                    [optionId, questionId]
                );
                if (!options.length) throw new Error('That option does not belong to this question.');
                selectedOptionId = options[0].id;
            } else {
                answerText = String(req.body && req.body.answerText != null ? req.body.answerText : '').slice(0, 10000);
            }

            await connection.execute(`
                INSERT INTO assessment_answers
                    (attempt_id, question_id, selected_option_id, answer_text)
                VALUES (?,?,?,?)
                ON DUPLICATE KEY UPDATE
                    selected_option_id = VALUES(selected_option_id),
                    answer_text = VALUES(answer_text),
                    updated_at = NOW()
            `, [attemptId, questionId, selectedOptionId, answerText]);
        });

        return res.json({ success: true });
    } catch (err) {
        return res.status(err.status || 400).json({ success: false, error: err.message });
    }
}));

router.post('/student/attempts/:attemptId/submit', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const attemptId = toId(req.params.attemptId);
    if (!attemptId) return res.status(404).json({ success: false, error: 'Attempt not found' });

    try {
        const result = await withTransaction((connection) =>
            finalizeAttempt(connection, attemptId, req.session.userId,
                (req.body && req.body.reason) || 'student_submitted')
        );
        return res.json({
            success: true,
            alreadySubmitted: result.alreadySubmitted,
            message: 'Your assessment has been submitted successfully. Your result will be available after marking and release.',
            redirect: '/student/assessments'
        });
    } catch (err) {
        return res.status(err.status || 400).json({ success: false, error: err.message });
    }
}));

// ---------------------------------------------------------------------------
// STUDENT — results
// ---------------------------------------------------------------------------
router.get('/student/results', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const results = await withConnection(async (connection) => {
        const [rows] = await connection.execute(`
            SELECT ar.*, a.title, a.assessment_type, s.name AS subject_name,
                   ay.year_name AS academic_year, at.term_name AS academic_term
            FROM assessment_results ar
            JOIN assessments a ON a.id = ar.assessment_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            WHERE ar.student_id = ? AND ar.status = 'published'
            ORDER BY ar.published_at DESC, ar.id DESC
        `, [req.session.userId]);
        return rows;
    });

    res.render('cbt/student-results', {
        activeCbt: 'results',
        results,
        ...viewMeta()
    });
}));

router.get('/student/attempts/:attemptId/result', authenticate, requireRole('student'), asyncHandler(async (req, res) => {
    const attemptId = toId(req.params.attemptId);
    if (!attemptId) return renderError(res, 404, 'Result not found');

    const data = await withConnection(async (connection) => {
        const [rows] = await connection.execute(`
            SELECT ar.*, a.title, a.assessment_type, s.name AS subject_name,
                   ay.year_name AS academic_year, at.term_name AS academic_term
            FROM assessment_results ar
            JOIN assessments a ON a.id = ar.assessment_id
            LEFT JOIN subjects s ON s.id = a.subject_id
            LEFT JOIN academic_years ay ON ay.id = a.academic_year_id
            LEFT JOIN academic_terms at ON at.id = a.academic_term_id
            WHERE ar.attempt_id = ? AND ar.student_id = ?
            LIMIT 1
        `, [attemptId, req.session.userId]);
        return rows[0] || null;
    });

    // Unpublished results are never exposed, only their existence.
    if (!data || data.status !== 'published') {
        return res.render('cbt/student-result', {
            activeCbt: 'results',
            published: false,
            ...viewMeta()
        });
    }

    res.render('cbt/student-result', {
        activeCbt: 'results',
        published: true,
        result: data,
        ...viewMeta()
    });
}));

module.exports = router;
