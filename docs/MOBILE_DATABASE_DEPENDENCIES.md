# GTST+ Mobile App — Phase 0 Database Dependencies

**Architecture:** Hybrid AWS RDS PostgreSQL (`gtst_plus_snapshot`) + Retained Supabase Projects (`Registration Supabase` read-only + `Exam Supabase Storage` buckets).  
**Rule:** Zero direct database access from the mobile app (`mobile-app/`). All database interactions occur strictly through the existing Express backend (`/api/*`). No existing tables, columns, relationships, or migrations are altered.

---

## 1. Registration Supabase (Read-Only External Identity Source)

| Table | Columns Read | Consumer | Purpose |
|---|---|---|---|
| `public.registrations` | `id`, `registration_id`, `hall_ticket_number`, `full_name`, `student_class`, `payment_status`, plus dynamic `REGISTRATION_AADHAAR_COLUMN` (`aadhaar_number`) and `REGISTRATION_DOB_COLUMN` (`dob` / `date_of_birth`) | `auth.controller.js` | Verifies 12-digit Aadhaar + `YYYY-MM-DD` DOB at mobile & web login. |

---

## 2. AWS RDS PostgreSQL (`gtst_plus_snapshot`) — Authoritative Exam Database

### Core Student & Exam Tables
| Table | Key Columns & Constraints | Mobile Flows Reading/Writing (via Backend) |
|---|---|---|
| `exam_candidates` | `id (uuid PK)`, `registration_id (unique)`, `full_name`, `student_class`, `hall_ticket_number`, `last_verified_at` | Upserted on login (`auth.controller.js`). |
| `student_login_sessions` | `candidate_id (PK)`, `login_session_id (unique)`, `expires_at`, `token_expires_at`, `last_seen_at` | Single-device lease (`10 min` sliding idle window). Prevents simultaneous mobile + web login unless logged out or expired. |
| `student_presence` | `candidate_id (PK)`, `stage ('LOGGED_IN'\|'SYSTEM_CHECK'\|'RULES'\|'IN_EXAM'\|'COMPLETED')`, `updated_at` | Display-only admin Live Students stage. |
| `exams` | `id`, `exam_code`, `exam_name`, `status ('ACTIVE'\|'INACTIVE')`, `seconds_per_question`, `exam_date`, `exam_start_at`, `duration_minutes`, `results_published`, `randomize_questions` | Active exam metadata, waiting-room window, result publication gate. |
| `classes`, `subjects`, `questions` | Class hierarchy + `correct_option` (server-only) + `status='ACTIVE'` | `GET /api/exam/info`, snapshot creation on `init_exam_attempt`. |
| `exam_branding` | `exam_name`, `logo_storage_path` | `GET /api/exam/branding`. |
| `exam_settings` | `camera_required`, `photo_capture_enabled`, `microphone_required`, `fullscreen_required`, `proctoring_enabled`, `face_detection_enabled`, `video_required`, `network_monitoring_enabled`, `tab_switch_monitoring_enabled` | `GET /api/exam/settings` + server-side preflight & proctoring enforcement. |
| `exam_rules` | `rule_text`, `display_order`, `is_active` | `GET /api/exam/rules`. |
| `mock_videos` | `storage_path`, `mime_type`, `title`, `description` | `GET /api/exam/mock-video`. |
| `exam_preflight` | `unique (candidate_id, exam_id)`, `camera_check`, `microphone_check`, `fullscreen_check`, `face_check`, `check_in_screenshot_at`, `system_check_completed_at`, `rules_accepted_at` | Enforced within `PREFLIGHT_MAX_AGE_MINUTES` (`720m`) before `start_exam_attempt`. |
| `system_check_screenshots` | `unique (candidate_id, exam_id)`, `session_id`, `storage_path`, `captured_at` | Written by `POST /api/exam/system-check/screenshot`; linked on `startSession`. |
| `exam_sessions` | `unique (candidate_id, exam_id)`, partial unique index `status='IN_PROGRESS'` per candidate, `status ('NOT_STARTED'\|'IN_PROGRESS'\|'PAUSED'\|'SUBMITTED'\|'TERMINATED'\|'BLOCKED')`, `current_position`, `deadline_at`, `question_started_at`, `seconds_per_question`, `paused_at`, `total_paused_seconds`, `risk_score`, `risk_level`, `total_score`, `max_score` | Authoritative attempt state & trigger guard `exam_sessions_status_guard`. |
| `exam_attempt_questions` | `primary key (session_id, position)`, frozen snapshot including `correct_option` (never exposed to client) | Serves current question and navigation summary. |
| `exam_answers` | `unique (session_id, question_id)`, FK `(session_id, question_id) -> exam_attempt_questions`, `selected_option`, `is_attempted`, `is_correct` | Written atomically by `save_exam_answer`. |
| `exam_events` | `session_id`, `event_type`, `event_message`, `client_event_id` (unique index per session), `occurred_at`, `is_violation`, `risk_weight` | Written atomically by `record_exam_event` + `riskScoring.service.js`. |
| `proctoring_policies`, `proctoring_alerts`, `proctoring_actions`, `proctoring_evidence` | Policy weights/thresholds, admin `WARN`/`PAUSE`/`RESUME`/`FORCE_SUBMIT`/`TERMINATE` audit records | Evaluated server-side on events & polled via `/api/exam/session/control-state`. |

### Live Invigilation Tables (`024`/`025`/`027` — optional/memory-fallback when not migrated)
- `live_proctoring_rooms`: Sharded by `(exam_id, class_key, slot_key, shard_index)`.
- `live_proctoring_sessions`: `monitoring_platform` check constraint allows **only** `'DESKTOP_WEB'`, `'MOBILE_BROWSER'`, `'ANDROID_APP'`; `microphone_status` allows `'UNKNOWN'`, `'ACTIVE'`, `'MUTED'`, `'NO_SIGNAL'`, `'DENIED'`, `'UNAVAILABLE'`; `screen_share_status` allows `'INACTIVE'`, `'ACTIVE'`, `'STOPPED'`, `'DENIED'`, `'UNAVAILABLE'`, `'INTERRUPTED'`, `'ERROR'`.
- `live_proctoring_permissions`, `live_proctoring_messages`, `live_proctoring_calls`, `live_proctoring_events`, `proctoring_screen_share_sessions`.

### Retained Procedural RPCs Used by Mobile Flows
`acquire_student_login_session`, `touch_student_login_session`, `release_student_login_session`, `assert_exam_login_session`, `start_exam_attempt`, `init_exam_attempt`, `save_exam_answer`, `submit_exam_attempt`, `finalize_exam_attempt`, `expire_exam_attempts`, `record_exam_event`.

---

## 3. Supabase Storage Buckets

| Bucket | Visibility | Used By Mobile App |
|---|---|---|
| `exam-branding` | Public Read | Displays admin-configured exam logo on Login, Header, Exam Header |
| `mock-videos` | Public Read | Streams instruction video on Exam Proctoring & Rules screen |
| `system-check-screenshots` | Private (Service-Role Only) | Receives student check-in JPEG via `POST /api/exam/system-check/screenshot`; mobile app never reads back storage keys or signed URLs |

