// Student login-password issuance.
//
// Students no longer sign in with their first name. An administrator or a
// teacher responsible for the student's class generates a password; only its
// argon2 hash is stored, and the plain password is shown once on the
// credentials page (kept in the session until that page is opened).
const express = require('express');
const argon2 = require('argon2');

const router = express.Router();
const { getConnection, releaseConnection } = require('../config/db');
const { authenticate, requireRole } = require('../middleware/auth');
const { generatePassword } = require('../utils/studentPassword');

async function withConnection(fn) {
    const connection = await getConnection();
    try {
        return await fn(connection);
    } finally {
        releaseConnection(connection);
    }
}

function fullName(student) {
    return [student.firstName, student.middleName, student.lastName]
        .filter(Boolean)
        .join(' ');
}

/** Only the student's school staff may issue: admins, or the class's teacher. */
async function canIssuePassword(connection, req, student) {
    if (Number(student.school_id) !== Number(req.session.schoolId)) {
        return false;
    }

    if (req.session.role === 'admin') {
        return true;
    }

    if (req.session.role === 'teacher') {
        const [rows] = await connection.execute(`
            SELECT 1
            FROM classes c
            WHERE c.id = ? AND c.school_id = ?
              AND (
                    c.professorId = ?
                 OR EXISTS (
                        SELECT 1 FROM class_subjects cs
                        WHERE cs.class_id = c.id AND cs.teacher_id = ?
                    )
              )
            LIMIT 1
        `, [student.classId, student.school_id, req.session.userId, req.session.userId]);

        return rows.length > 0;
    }

    return false;
}

/** Only allow a same-site path as the "back" destination. */
function safeReturnTo(value) {
    if (typeof value !== 'string') return null;
    if (!value.startsWith('/') || value.startsWith('//')) return null;
    return value;
}

// ---------------------------------------------------------------------------
// Admin: list every student with its password status
// ---------------------------------------------------------------------------
router.get('/admin/student-passwords', authenticate, requireRole('admin'), async (req, res) => {
    try {
        const search = String(req.query.q || '').trim();
        const schoolId = req.session.schoolId || null;

        const data = await withConnection(async (connection) => {
            const where = ['s.school_id = ?'];
            const params = [schoolId];

            if (search) {
                where.push('(s.firstName LIKE ? OR s.lastName LIKE ? OR s.admission_number LIKE ? OR s.email LIKE ?)');
                const like = `%${search}%`;
                params.push(like, like, like, like);
            }

            const [[counts]] = await connection.execute(`
                SELECT COUNT(*) AS total,
                       SUM(s.password IS NOT NULL) AS with_password
                FROM students s
                WHERE ${where.join(' AND ')}
            `, params);

            const [students] = await connection.execute(`
                SELECT s.id, s.admission_number, s.firstName, s.middleName, s.lastName,
                       s.email, s.classId, s.password_updated_at,
                       (s.password IS NOT NULL) AS has_password,
                       c.className
                FROM students s
                LEFT JOIN classes c ON c.id = s.classId
                WHERE ${where.join(' AND ')}
                ORDER BY c.className, s.lastName, s.firstName
                LIMIT 300
            `, params);

            return { students, counts };
        });

        res.render('admin-student-passwords', {
            students: data.students,
            total: Number(data.counts.total) || 0,
            withPassword: Number(data.counts.with_password) || 0,
            search,
            message: req.query.msg || null,
            error: req.query.error || null
        });
    } catch (err) {
        console.error('Student password list failed:', err);
        res.status(500).render('error', {
            message: 'Unable to load student passwords',
            error: { status: 500 }
        });
    }
});

// ---------------------------------------------------------------------------
// Generate (or reset) one student's password
// ---------------------------------------------------------------------------
router.post('/students/:id/generate-password', authenticate, async (req, res) => {
    const studentId = Number(req.params.id);
    if (!Number.isInteger(studentId) || studentId <= 0) {
        return res.status(400).render('error', {
            message: 'Invalid student',
            error: { status: 400 }
        });
    }

    try {
        const result = await withConnection(async (connection) => {
            const [rows] = await connection.execute(
                `SELECT id, firstName, middleName, lastName, email, classId, school_id
                 FROM students WHERE id = ? LIMIT 1`,
                [studentId]
            );
            if (!rows.length) return { status: 404 };

            const student = rows[0];

            if (!(await canIssuePassword(connection, req, student))) {
                return { status: 403 };
            }

            const password = generatePassword(10);
            const hash = await argon2.hash(password);

            await connection.execute(
                `UPDATE students
                 SET password = ?, password_updated_at = NOW(), updated_at = NOW()
                 WHERE id = ? AND school_id = ?`,
                [hash, studentId, student.school_id]
            );

            return { status: 200, student, password };
        });

        if (result.status === 404) {
            return res.status(404).render('error', {
                message: 'Student not found',
                error: { status: 404, message: 'That student does not exist in your school.' }
            });
        }

        if (result.status === 403) {
            return res.status(403).render('error', {
                message: 'Access Denied',
                error: {
                    status: 403,
                    message: 'You can only issue passwords for students in a class you teach.'
                }
            });
        }

        console.log(
            `Student password issued: student=${result.student.id} by=${req.session.role}:${req.session.userId}`
        );

        req.session.studentCredentials = {
            studentId: result.student.id,
            name: fullName(result.student),
            email: result.student.email,
            password: result.password,
            issuedBy: req.session.username || req.session.role,
            issuedAt: new Date().toISOString(),
            returnTo: safeReturnTo(req.body.returnTo) ||
                (req.session.role === 'admin' ? '/admin/student-passwords' : '/teacher/my-classes')
        };

        return res.redirect('/student-credentials');
    } catch (err) {
        console.error('Student password generation failed:', err);
        return res.status(500).render('error', {
            message: 'Could not generate a password',
            error: { status: 500, message: 'Please try again.' }
        });
    }
});

// ---------------------------------------------------------------------------
// One-time credentials page
// ---------------------------------------------------------------------------
router.get('/student-credentials', authenticate, (req, res) => {
    if (!['admin', 'teacher'].includes(req.session.role)) {
        return res.status(403).render('error', {
            message: 'Access Denied',
            error: { status: 403, message: 'Only staff can view issued passwords.' }
        });
    }

    const credentials = req.session.studentCredentials;
    delete req.session.studentCredentials;

    if (!credentials) {
        return res.redirect(
            req.session.role === 'admin' ? '/admin/student-passwords' : '/teacher/my-classes'
        );
    }

    res.render('student-credentials', credentials);
});

module.exports = router;
