-- ===========================================================================
-- CBT (Computer-Based Testing) schema for the schoolapp database.
--
-- These tables do not exist in this application's database; the import is
-- additive and idempotent. Nothing here alters or deletes an existing table.
--
--   assessments                  one paper per class/subject/term
--   assessment_questions         objective + theory questions, numbered 1..n
--   assessment_question_options  options for objective questions
--   assessment_attempts          one attempt per student per assessment
--   assessment_answers           per-question answer, marks and feedback
--   assessment_results           marking / approval / publication record
--
-- Status vocabulary is fixed:
--   assessment results : pending_marking -> marked -> review -> approved -> published
--   attempts           : not_started | in_progress | submitted | expired | marked | reviewed
--   assessments        : draft | scheduled | published | in_progress | submitted |
--                        marking | review | approved | completed | cancelled
-- ===========================================================================

CREATE TABLE IF NOT EXISTS `assessments` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `school_id` INT(11) NOT NULL,
    `academic_year_id` INT(11) DEFAULT NULL,
    `academic_term_id` INT(11) DEFAULT NULL,
    `class_id` INT(11) NOT NULL,
    `subject_id` INT(11) NOT NULL,
    `teacher_id` INT(11) NOT NULL,
    `title` VARCHAR(255) NOT NULL,
    `assessment_type` ENUM('mid_term_test','terminal_exam') NOT NULL,
    `objective_question_count` INT(11) NOT NULL DEFAULT 0,
    `theory_question_count` INT(11) NOT NULL DEFAULT 0,
    `objective_total_marks` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `theory_total_marks` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `duration_minutes` INT(11) NOT NULL DEFAULT 60,
    `instructions` TEXT DEFAULT NULL,
    `start_datetime` DATETIME DEFAULT NULL,
    `end_datetime` DATETIME DEFAULT NULL,
    `shuffle_questions` TINYINT(1) NOT NULL DEFAULT 0,
    `shuffle_options` TINYINT(1) NOT NULL DEFAULT 0,
    `status` ENUM('draft','scheduled','published','in_progress','submitted','marking','review','approved','completed','cancelled') NOT NULL DEFAULT 'draft',
    `created_by` INT(11) DEFAULT NULL,
    `published_at` DATETIME DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    KEY `idx_assessments_school` (`school_id`),
    KEY `idx_assessments_teacher` (`teacher_id`),
    KEY `idx_assessments_class` (`class_id`),
    KEY `idx_assessments_subject` (`subject_id`),
    KEY `idx_assessments_status` (`status`),
    KEY `idx_assessments_window` (`start_datetime`, `end_datetime`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `assessment_questions` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `assessment_id` INT(11) NOT NULL,
    `question_number` INT(11) NOT NULL,
    `question_type` ENUM('objective','theory') NOT NULL,
    `objective_type` ENUM('multiple_choice','true_false') DEFAULT NULL,
    `question_text` TEXT NOT NULL,
    `marks` DECIMAL(6,2) NOT NULL DEFAULT 1.00,
    `marking_guide` TEXT DEFAULT NULL,
    `explanation` TEXT DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `unique_assessment_question_number` (`assessment_id`, `question_number`),
    KEY `idx_questions_type` (`assessment_id`, `question_type`),
    CONSTRAINT `fk_cbt_questions_assessment`
        FOREIGN KEY (`assessment_id`) REFERENCES `assessments` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `assessment_question_options` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `question_id` INT(11) NOT NULL,
    `option_label` VARCHAR(2) NOT NULL,
    `option_text` TEXT NOT NULL,
    `is_correct` TINYINT(1) NOT NULL DEFAULT 0,
    `display_order` INT(11) NOT NULL DEFAULT 1,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    KEY `idx_options_question` (`question_id`),
    CONSTRAINT `fk_cbt_options_question`
        FOREIGN KEY (`question_id`) REFERENCES `assessment_questions` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `assessment_attempts` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `assessment_id` INT(11) NOT NULL,
    `student_id` INT(11) NOT NULL,
    `school_id` INT(11) NOT NULL,
    `attempt_number` INT(11) NOT NULL DEFAULT 1,
    `status` ENUM('not_started','in_progress','submitted','expired','marked','reviewed') NOT NULL DEFAULT 'not_started',
    `started_at` DATETIME DEFAULT NULL,
    `expires_at` DATETIME DEFAULT NULL,
    `submitted_at` DATETIME DEFAULT NULL,
    `submission_reason` VARCHAR(50) DEFAULT NULL,
    `objective_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `theory_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `total_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `ip_address` VARCHAR(45) DEFAULT NULL,
    `user_agent` TEXT DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `unique_attempt` (`assessment_id`, `student_id`, `attempt_number`),
    KEY `idx_attempts_student` (`student_id`),
    KEY `idx_attempts_assessment_status` (`assessment_id`, `status`),
    CONSTRAINT `fk_cbt_attempts_assessment`
        FOREIGN KEY (`assessment_id`) REFERENCES `assessments` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `assessment_answers` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `attempt_id` INT(11) NOT NULL,
    `question_id` INT(11) NOT NULL,
    `selected_option_id` INT(11) DEFAULT NULL,
    `answer_text` TEXT DEFAULT NULL,
    `is_correct` TINYINT(1) DEFAULT NULL,
    `marks_awarded` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `marking_status` ENUM('unmarked','marked') NOT NULL DEFAULT 'unmarked',
    `teacher_feedback` TEXT DEFAULT NULL,
    `marked_by` INT(11) DEFAULT NULL,
    `marked_at` DATETIME DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `unique_attempt_question` (`attempt_id`, `question_id`),
    KEY `idx_answers_question` (`question_id`),
    CONSTRAINT `fk_cbt_answers_attempt`
        FOREIGN KEY (`attempt_id`) REFERENCES `assessment_attempts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `assessment_results` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `assessment_id` INT(11) NOT NULL,
    `attempt_id` INT(11) NOT NULL,
    `student_id` INT(11) NOT NULL,
    `school_id` INT(11) NOT NULL,
    `objective_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `theory_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `total_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `maximum_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `percentage` DECIMAL(5,2) NOT NULL DEFAULT 0.00,
    `grade` VARCHAR(2) DEFAULT NULL,
    `remarks` TEXT DEFAULT NULL,
    `status` ENUM('pending_marking','marked','review','approved','published') NOT NULL DEFAULT 'pending_marking',
    `marked_by` INT(11) DEFAULT NULL,
    `marked_at` DATETIME DEFAULT NULL,
    `approved_by` INT(11) DEFAULT NULL,
    `approved_at` DATETIME DEFAULT NULL,
    `published_at` DATETIME DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `unique_result_attempt` (`attempt_id`),
    KEY `idx_results_school_status` (`school_id`, `status`),
    KEY `idx_results_student` (`student_id`),
    KEY `idx_results_assessment` (`assessment_id`),
    CONSTRAINT `fk_cbt_results_attempt`
        FOREIGN KEY (`attempt_id`) REFERENCES `assessment_attempts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
