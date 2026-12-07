const express = require('express');
const router = express.Router();

const dashboardRoutes = require('./dashboardRoutes');
const authRoutes = require('./authRoutes');
const teacherRoutes = require('./teacherRoutes');
const parentRoutes = require('./parentRoutes');
const studentRoutes = require('./studentRoutes');
const adminRoutes = require('./adminRoutes');
const cbtRoutes = require('./cbtRoutes');
const studentPasswordRoutes = require('./studentPasswordRoutes');

// Mount routes
// Dashboard entry points are mounted first so `/dashboard`, `/admin`,
// `/teacher/dashboard`, `/student/dashboard`, ... always resolve instead of
// falling through to the 404 handler.
router.use('/', dashboardRoutes);
router.use('/', authRoutes);
router.use('/', teacherRoutes);
router.use('/', parentRoutes);
router.use('/', studentRoutes);

// Student login-password issuance (`/admin/student-passwords`,
// `/students/:id/generate-password`, `/student-credentials`).
router.use('/', studentPasswordRoutes);

router.use('/', adminRoutes);

// CBT is mounted last: its paths (`/teacher/assessments`, `/student/assessments`,
// `/admin/assessments`, `/admin/results`) are unique to the module, and mounting
// it here guarantees every pre-existing route keeps precedence.
router.use('/', cbtRoutes);

module.exports = router;
