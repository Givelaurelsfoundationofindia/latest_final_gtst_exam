# GTST+ Database & Service Ownership Matrix

## 1. AWS RDS PostgreSQL (`gtst_plus_snapshot`) — Exam Authoritative Owner

| Table Name | Baseline Snapshot Rows (2026-11-11T11:43:59Z) | Category | Primary Owner / Consumers |
|---|---:|---|---|
| `admin_users` | `1` | Admin Auth (`bcrypt` hashes) | `adminAuth.controller.js`, `adminJwtAuth.js`, `admin.controller.js` |
| `admin_audit_logs` | `326` | Admin Audit Trail (`jsonb` metadata) | `auditLog.js`, `admin.controller.js` |
| `exams` | `3` | Exam Configuration & Schedule | `_examShared.js`, `admin.controller.js`, `exam.controller.js` |
| `classes` | `9` | Class Definitions per Exam | `_examShared.js`, `admin.controller.js` |
| `subjects` | `33` | Subject Allocation per Class | `_examShared.js`, `admin.controller.js` |
| `questions` | `371` | Question Bank (`options A-D`, `correct_option`) | `_examShared.js`, `admin.controller.js`, `questionImport.controller.js` |
| `exam_candidates` | `138` | Synced Candidate Identity (`registration_id` key) | `auth.controller.js`, `admin.controller.js`, `screenshot.controller.js` |
| `student_login_sessions` | `130` | Single-Device Login Leases | `studentSessions.js` (`acquire_`, `touch_`, `release_`, `assert_`) |
| `student_presence` | `138` | Real-Time Stage Indicator | `_examShared.js`, `exam.controller.js`, `admin.controller.js` |
| `exam_branding` | `1` | Portal Title + Logo Storage Path | `branding.controller.js` |
| `exam_rules` | `10` | Ordered Proctoring Rules | `rules.controller.js` |
| `exam_settings` | `1` | Camera/Mic/Fullscreen/Proctoring Toggles | `_examShared.js`, `settings.controller.js` |
| `mock_videos` | `1` | Demo Instruction Video Metadata | `mockVideo.controller.js` |
| `exam_preflight` | `112` | System Check & Rules Acceptance Gate | `preflight.controller.js` |
| `exam_sessions` | `110` | Exam Attempts, Timers & Scores | `session.controller.js`, `admin.controller.js`, `attemptExpiry.js` |
| `exam_attempt_questions` | `6,355` | Frozen Per-Session Question Sequence | `init_exam_attempt`, `answer.controller.js`, `navigation.controller.js` |
| `exam_answers` | `5,659` | Saved Drafts & Final Submitted Answers | `save_exam_answer`, `answer.controller.js`, `exam.controller.js` |
| `exam_events` | `658` | Violations & Telemetry (`client_event_id`) | `proctoring.controller.js`, `record_exam_event`, `admin.controller.js` |
| `exam_question_states` | `0` | Legacy Question State Table (FK compatibility) | Schema preserved |
| `system_check_screenshots` | `112` | Pre-Exam Photo Metadata | `screenshot.controller.js`, `admin.controller.js` |

### Retained RDS Procedural Objects (`public` schema)
- **18 Functions**: `acquire_student_login_session`, `admin_delete_exam_completely`, `admin_exam_attempt_progress`, `admin_monitoring_event_summary`, `admin_release_student_login_session`, `admin_reset_exam_attempts`, `assert_exam_login_session`, `block_exam_attempt`, `expire_exam_attempts`, `finalize_exam_attempt`, `guard_exam_session_status`, `init_exam_attempt`, `record_exam_event`, `release_student_login_session`, `save_exam_answer`, `start_exam_attempt`, `submit_exam_attempt`, `touch_student_login_session`.
- **1 Trigger**: `exam_sessions_status_guard` (`BEFORE UPDATE OF status ON public.exam_sessions`).

---

## 2. Retained Supabase Projects & Services

| Supabase Project | Objects Retained | Access Mode | Consumers |
|---|---|---|---|
| **Registration Supabase** (`dxhhoadmmczmjxasgacu`) | `public.registrations`, `public.payments` | **Read-Only** | `auth.controller.js` (Aadhaar + DOB match), `admin.controller.js` (eligible counts), `liveInvigilation.controller.js` |
| **Exam Supabase Storage** (`udyuqjhriadbdzehzvvp`) | `exam-branding` (public), `mock-videos` (public), `system-check-screenshots` (private) | Service-Role Read/Write/Remove | `branding.controller.js`, `mockVideo.controller.js`, `screenshot.controller.js`, `admin.controller.js` |

---

## 3. Excluded / Unused Supabase Internal Objects
- `auth.*` (27 GoTrue tables): Not used by GTST+ (`supabase.auth.*` has `0` references in the repository).
- `realtime.*`, `vault.*`, `graphql.*`, `pgbouncer.*`, `storage.*` SQL internals: Managed exclusively by Supabase Cloud and excluded from AWS RDS.

