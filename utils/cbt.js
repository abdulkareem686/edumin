// Shared helpers for the CBT (Computer-Based Testing) module.
//
// Keeps the route layer readable and makes the vocabulary (statuses, badge
// colours, grading) identical everywhere a CBT page is rendered.
const { getGrade, getGradeRemark } = require('./grading');

const ASSESSMENT_TYPES = {
    mid_term_test: 'Mid-Term Test',
    terminal_exam: 'Terminal Examination'
};

const ASSESSMENT_STATUS = {
    draft: { label: 'Draft', badge: 'secondary' },
    scheduled: { label: 'Scheduled', badge: 'info' },
    published: { label: 'Published', badge: 'success' },
    in_progress: { label: 'In progress', badge: 'warning' },
    submitted: { label: 'Submitted', badge: 'warning' },
    marking: { label: 'Marking', badge: 'warning' },
    review: { label: 'Under review', badge: 'warning' },
    approved: { label: 'Approved', badge: 'success' },
    completed: { label: 'Completed', badge: 'success' },
    cancelled: { label: 'Cancelled', badge: 'danger' }
};

const RESULT_STATUS = {
    pending_marking: { label: 'Pending marking', badge: 'warning' },
    marked: { label: 'Marked', badge: 'secondary' },
    review: { label: 'Under review', badge: 'warning' },
    approved: { label: 'Approved', badge: 'success' },
    published: { label: 'Published', badge: 'success' }
};

const ATTEMPT_STATUS = {
    not_started: { label: 'Not started', badge: 'secondary' },
    in_progress: { label: 'In progress', badge: 'warning' },
    submitted: { label: 'Submitted', badge: 'info' },
    expired: { label: 'Expired', badge: 'danger' },
    marked: { label: 'Marked', badge: 'success' },
    reviewed: { label: 'Reviewed', badge: 'success' }
};

function toId(value) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function toNum(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function round2(value) {
    return Math.round((toNum(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Convert a datetime-local form value ("2026-12-01T09:30") into a MySQL
 * DATETIME literal ("2026-12-01 09:30:00"). Empty input means "no window".
 */
function normalizeDateTime(value) {
    if (!value) return null;
    const text = String(value).trim();
    if (!text) return null;
    const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/);
    if (!match) return null;
    return `${match[1]} ${match[2]}${match[3] || ':00'}`;
}

/** Percentage -> letter grade and remark using the application's own scale. */
function gradeFor(percentage) {
    const p = toNum(percentage);
    const grade = getGrade(p);
    return { grade, remark: getGradeRemark(grade, p) };
}

/**
 * School-wide score configuration. `system_settings` is a single row in this
 * application, so the first row is the configuration for every school.
 */
async function getSettings(connection) {
    const [rows] = await connection.execute('SELECT * FROM system_settings ORDER BY id LIMIT 1');
    const row = rows[0] || {};
    return {
        testMarks: toNum(row.test_marks, 40),
        examMarks: toNum(row.exam_marks, 60),
        testDuration: toNum(row.test_duration, 120),
        examDuration: toNum(row.exam_duration, 180),
        currentYear: row.current_year || null,
        currentTerm: row.current_term || null,
        id: row.id || null
    };
}

function maxMarksFor(settings, assessmentType) {
    return assessmentType === 'terminal_exam' ? settings.examMarks : settings.testMarks;
}

/** School of an administrator, preferring the value stored in the session. */
async function adminSchoolId(connection, req) {
    if (req.session.schoolId) return req.session.schoolId;
    const [rows] = await connection.execute(
        'SELECT school_id FROM users WHERE id = ? LIMIT 1', [req.session.userId]
    );
    return rows[0] ? rows[0].school_id : null;
}

async function teacherById(connection, teacherId) {
    const [rows] = await connection.execute('SELECT * FROM teachers WHERE id = ? LIMIT 1', [teacherId]);
    return rows[0] || null;
}

async function studentById(connection, studentId) {
    const [rows] = await connection.execute(
        `SELECT st.*, c.className, c.level
         FROM students st
         LEFT JOIN classes c ON c.id = st.classId
         WHERE st.id = ? LIMIT 1`,
        [studentId]
    );
    return rows[0] || null;
}

/**
 * Strip correct-answer flags before a paper is sent to a student browser.
 * Only the fields the exam runner needs are returned.
 */
function sanitizeQuestions(questions) {
    return questions.map((q) => ({
        id: q.id,
        question_number: q.question_number,
        question_type: q.question_type,
        objective_type: q.objective_type,
        question_text: q.question_text,
        marks: toNum(q.marks),
        options: (q.options || []).map((o) => ({
            id: o.id,
            label: o.option_label,
            text: o.option_text
        }))
    }));
}

function pageParams(req, defaultPerPage = 20) {
    const page = Math.max(1, toId(req.query.page) || 1);
    return { page, perPage: defaultPerPage, offset: (page - 1) * defaultPerPage };
}

function pageCount(total, perPage) {
    return Math.max(1, Math.ceil(toNum(total) / perPage));
}

function statusMeta(map, value) {
    return map[value] || { label: value || '—', badge: 'secondary' };
}

/** Render the application's standard error page. */
function renderError(res, statusCode, headline, detail) {
    return res.status(statusCode).render('error', {
        message: headline,
        error: { status: statusCode, message: detail || headline }
    });
}

/** Wrap an async route handler so rejections reach the error handler. */
function asyncHandler(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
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
};
