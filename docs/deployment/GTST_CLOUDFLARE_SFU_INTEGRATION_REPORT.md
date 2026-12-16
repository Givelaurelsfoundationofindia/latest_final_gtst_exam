# GTST+ Cloudflare Realtime SFU — Integration & Verification Report

**Status:** COMPLETE — Ready for Review (No Production Deployment Performed)  
**Media Provider:** Cloudflare Realtime Serverless SFU (`cloudflare-realtime`)  
**Scope:** Live Invigilation video, screen sharing, monitoring audio, two-way invigilator audio calls, and track signaling across backend, Student Web Portal, and Admin Invigilation Dashboard.

---

## 1. Files Changed & Added

### Backend
- **Modified** [`backend/src/utils/cloudflareRealtime.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/utils/cloudflareRealtime.js): Replaced LiveKit adapter assumptions and removed all hardcoded credential fallbacks; reads `CLOUDFLARE_REALTIME_APP_ID` and `CLOUDFLARE_REALTIME_API_TOKEN` strictly from `process.env`; implements `getIceServersConfig`, `createSession`, `getSessionInfo`, `publishLocalTracks`, `subscribeRemoteTracks`, `renegotiateSession`, `closeSessionTracks` (with active-mid auto-discovery when closing all session tracks), and `serializeSessionMutation` (catching derived `.finally()` promise rejections safely on Node 22).
- **Created** [`backend/src/utils/invigilationHelpers.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/utils/invigilationHelpers.js): Shared privacy notice (`LIVE_INVIGILATION_PRIVACY_NOTICE`), feature flag helper (`isLiveInvigilationEnabled`), room sharding helpers (`getRoomShardSize`, `buildClassIdentityKey`, `deriveSlotForExam`, `buildVideoRoomName`, `buildAudioRoomName`) with zero `livekit-server-sdk` import.
- **Modified** [`backend/src/controllers/liveInvigilation.controller.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/controllers/liveInvigilation.controller.js): Replaced all LiveKit token/webhook handlers with Cloudflare Realtime SFU session management, SDP offer/answer negotiation, track publish/close/discovery, bidirectional audio call SFU lifecycle, Socket.IO track event broadcasts (`proctoring:sfu_track_update`, `proctoring:audio_call_accepted`, `proctoring:audio_call_ended`), strict ownership/exam verification, and DB persistence in `live_proctoring_sessions.browser_info.sfu` & `live_proctoring_admin_actions`. Returns HTTP `410 LIVEKIT_DEPRECATED` on the retired webhook route.
- **Modified** [`backend/src/routes/liveInvigilation.routes.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/routes/liveInvigilation.routes.js): Added all authenticated `/api/live-invigilation/sfu/*` student and admin endpoints with UUID parameter guards, JWT role middlewares, and rate limiting.
- **Created** [`backend/test/helpers/mockCloudflareFetch.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/helpers/mockCloudflareFetch.js): Deterministic in-process mock for `https://rtc.live.cloudflare.com/v1/` REST calls used by offline unit tests and synthetic load tests.
- **Modified** [`backend/test/liveInvigilation.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/liveInvigilation.test.js), [`backend/test/test_cf_api.cjs`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/test_cf_api.cjs), and [`backend/scripts/loadTestLiveInvigilation.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/scripts/loadTestLiveInvigilation.js): Migrated assertions and benchmarks to Cloudflare Realtime SFU endpoints and removed hardcoded credentials.
- **Modified (untracked/gitignored)** `backend/.env`: Configured `CLOUDFLARE_REALTIME_APP_ID` and `CLOUDFLARE_REALTIME_API_TOKEN` for local server verification (`git check-ignore` confirmed ignored).

### Student Web Frontend
- **Modified** [`src/components/utils/api.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/src/components/utils/api.js): Added `apiPut` helper.
- **Modified** [`src/utils/sfuTransportAdapter.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/src/utils/sfuTransportAdapter.js): Standardized active provider to `cloudflare-realtime`.
- **Modified** [`src/services/liveInvigilationService.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/src/services/liveInvigilationService.js): Added `createStudentSfuSession`, `fetchStudentSfuStatus`, `publishStudentSfuTracks`, `renegotiateStudentSfuSession`, `closeStudentSfuTracks`, and `subscribeStudentAudioCallTrack`.
- **Created** [`src/utils/cloudflareWebRtc.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/src/utils/cloudflareWebRtc.js): Browser `RTCPeerConnection` (`max-bundle`) engine handling ICE gathering wait, serialized SDP offer/answer queue (`createSerialQueue`), track publishing (`publishTracksOverSfu`), remote track subscription (`completeRemoteSubscriptionSfu`), and WebRTC stats quality (`measurePeerConnectionQuality`).
- **Modified** [`src/context/LiveInvigilationContext.jsx`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/src/context/LiveInvigilationContext.jsx): Removed `livekit-client`; wired cloned webcam video, monitoring microphone audio, `getDisplayMedia()` screen share, bidirectional two-way audio call PC, browser `offline`/`online` and ICE reconnect recovery, and track `ended` / `readyState === 'ended'` monitoring into Cloudflare Realtime SFU.
- **Modified** [`test/liveInvigilationClient.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/test/liveInvigilationClient.test.js): Updated SFU adapter assertions and added service-wrapper coverage for all 13 Cloudflare SFU routes.
- **Created** [`test/cloudflare-sfu-browser-e2e.mjs`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/test/cloudflare-sfu-browser-e2e.mjs): Multi-browser headless Chrome CDP test exercising real WebRTC media streams through live `rtc.live.cloudflare.com`.

### Admin Frontend
- **Created** [`admin-frontend/src/newadmin/lib/cloudflareAdminSfu.ts`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/admin-frontend/src/newadmin/lib/cloudflareAdminSfu.ts): TypeScript WebRTC SFU helper for admin subscriber PCs (`createAdminPeerConnection`, `createSerialQueue`, `completeAdminSfuAnswer`, `publishAdminAudioToSfu`).
- **Modified** [`admin-frontend/src/services/liveInvigilation.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/admin-frontend/src/services/liveInvigilation.js): Added `createAdminSfuSession`, `discoverAdminSfuTracks`, `subscribeAdminSfuTracks`, `renegotiateAdminSfuSession`, `closeAdminSfuTracks`, `disconnectAdminSfuSession`, `publishAdminAudioCallTrack`, and `subscribeAdminAudioCallTrack`.
- **Modified** [`admin-frontend/src/hooks/useAdminProctoringSocket.ts`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/admin-frontend/src/hooks/useAdminProctoringSocket.ts): Subscribed to `proctoring:sfu_track_update`, `proctoring:audio_call_accepted`, and `proctoring:audio_call_ended` Socket.IO events.
- **Modified** [`admin-frontend/src/newadmin/pages/LiveInvigilationPage.tsx`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/admin-frontend/src/newadmin/pages/LiveInvigilationPage.tsx): Removed `livekit-client`; replaced per-room LiveKit connections with a single serialized Cloudflare SFU subscriber `RTCPeerConnection` multiplexing all visible students' camera and screen tracks in Grid (12 tiles / up to 24 tracks) and Individual Student views; integrated SFU audio call publishing/subscription and camera/screen/mic disconnection alert banners.

### Preserved Untouched Core Exam Modules
- Zero modifications to exam timer, answer saving, offline recovery, submission, AWS RDS repository (`backend/src/database/rdsExamRepository.js`), or SQL table schemas (`backend/sql/`).

---

## 2. Architecture

1. **Zero Secret Exposure Signaling Proxy:** Browsers never contact `https://rtc.live.cloudflare.com` directly with credentials. All Cloudflare Calls REST requests (`/sessions/new`, `/tracks/new`, `/renegotiate`, `/tracks/close`) are signed exclusively by the Express backend using `CLOUDFLARE_REALTIME_API_TOKEN`.
2. **State Storage:** Each student's Cloudflare SFU `studentSessionId`, published track metadata (`camera`, `microphone`, `screen` names, transceiver `mid`s, active status, timestamps), and active two-way `audioCalls` metadata are persisted in the existing PostgreSQL JSONB column `live_proctoring_sessions.browser_info->'sfu'`, with audit events written to `live_proctoring_admin_actions`.
3. **Serialized SDP State Machine:** Both backend (`serializeSessionMutation` per `sessionId`) and frontends (`createSerialQueue`) serialize WebRTC offer/answer/renegotiation exchanges sequentially, preventing SDP glare and mapping `mid -> { studentId, kind }` before `setRemoteDescription()` fires `ontrack`.
4. **Multi-Student Invigilator Multiplexing:** An invigilator's `2. Live Video Grid` or `3. Individual Student` view maintains one Cloudflare subscriber `RTCPeerConnection` per active exam monitor session, pulling active `camera` and `screen` tracks for visible students (paginated 12 per page). Socket.IO `proctoring:sfu_track_update` triggers immediate subscription/teardown alongside the 5s roster sync.
5. **Isolated Two-Way Audio Calls:** Admin `REQUEST AUDIO` and Student `Accept & Enable Mic` establish dedicated per-call Cloudflare SFU sessions (`adminSessionId` + `studentSessionId`) exchanging isolated `call_audio` tracks only after explicit student consent.

---

## 3. API Endpoints (`/api/live-invigilation`)

| Actor | Method & Path | Purpose |
|---|---|---|
| Public | `GET /config` | Feature flag, configured status (`sfuProvider: 'cloudflare-realtime'`), STUN/TURN `iceServers`, privacy notice |
| Student | `POST /sfu/session` (alias `/sessions/token`) | Create authenticated Cloudflare SFU session and upsert DB session row |
| Student | `GET /sfu/session/status` | Inspect student's persisted SFU session and active published tracks |
| Student | `POST /sfu/tracks/publish` | Publish `camera`, `microphone`, `screen`, or `call_audio` via SDP offer -> SFU answer |
| Student | `PUT /sfu/renegotiate` | Submit client SDP answer/update to Cloudflare SFU |
| Student | `PUT /sfu/tracks/close` | Close specific tracks (`kinds`/`mids`) or full session tracks and notify admins |
| Student | `POST /sfu/audio-call/subscribe` | Pull authorized invigilator audio track during an active call |
| Admin | `POST /sfu/admin/session` (alias `/sessions/admin-token`) | Create invigilator monitoring SFU session scoped to authorized exam |
| Admin | `GET /sfu/admin/tracks` | Discover active published student tracks for an exam |
| Admin | `POST /sfu/admin/subscribe` | Pull visible students' `camera`/`screen` tracks (verified exam ownership) |
| Admin | `PUT /sfu/admin/renegotiate` | Complete SDP answer renegotiation on monitoring or audio call SFU session |
| Admin | `PUT /sfu/admin/tracks/close` | Close remote track subscriptions on admin SFU session |
| Admin | `POST /sfu/admin/disconnect` | Tear down admin monitoring SFU session cleanly |
| Admin | `POST /sfu/admin/audio-call/publish` | Publish invigilator microphone track for an active audio call |
| Admin | `POST /sfu/admin/audio-call/subscribe` | Pull student's `call_audio` track once published |
| Legacy | `POST /webhooks/livekit` | Retired (`410 LIVEKIT_DEPRECATED`) |

---

## 4. Environment Variables Required

Set in server-only environment (`backend/.env` or host secret manager; never expose to frontend):
- `LIVE_INVIGILATION_ENABLED=true`
- `CLOUDFLARE_REALTIME_APP_ID=<Cloudflare Realtime App ID>`
- `CLOUDFLARE_REALTIME_API_TOKEN=<Cloudflare Realtime App Secret / API Token>`
- Optional (recommended for strict corporate/symmetric NAT firewalls):
  - `CLOUDFLARE_TURN_KEY_ID=<TURN Key ID>`
  - `CLOUDFLARE_TURN_API_TOKEN=<TURN API Token>`
- Optional sharding bound: `LIVE_INVIGILATION_ROOM_SHARD_SIZE=50`

---

## 5. Security Review

- **Zero Frontend Secret Exposure:** `CLOUDFLARE_REALTIME_API_TOKEN` is never returned in API responses, localStorage, bundles, or logs. Source scan across `backend/src`, `src`, and `admin-frontend/src` confirmed zero hardcoded fallback secrets (`CF_DEFAULT_*` removed) and zero active `livekit-client` / `livekit-server-sdk` imports in runtime invigilation workflows (`backend/src/utils/livekit.js` remains unimported on disk).
- **No Unauthenticated / Cross-Role / Cross-Exam Access:** All `/sfu/admin/*` endpoints require `adminJwtAuth` (`401` on student/unauthenticated callers). All student SFU mutations verify ownership against `live_proctoring_sessions.candidate_id` + persisted `browser_info.sfu.studentSessionId` (or `live_proctoring_calls`), preventing forged `sessionId` injection. `subscribeAdminSfuTracks` rejects any requested student lacking a session in the authorized exam (`403 UNAUTHORIZED_STUDENT_SUBSCRIPTION`).
- **SDP & Payload Validation:** Requires valid UUIDs (`router.param`), valid SDP `offer`/`answer` shapes, bounded track batch sizes (`1..6` student publish, `1..24` admin subscribe), and whitelisted track kinds (`camera`, `microphone`, `screen`, `call_audio`).

---

## 6. Test Results Summary

| Test Suite | Scope Covered | Result |
|---|---|---|
| `node test/cloudflare-sfu-browser-e2e.mjs` *(Live Cloudflare SFU + Chrome CDP)* | 1) Two-browser webcam video via live Cloudflare SFU (`videoWidth > 0`, `SFU WebRTC: CONNECTED`)<br>2) Screen sharing + simultaneous cam+screen<br>3) Two-way invigilator-student audio call<br>4) One admin monitoring 3 simultaneous students in Grid (6 live video streams)<br>5) Unauthorized student/cross-exam subscription rejections (`401`/`403`)<br>6) Offline/drop reconnection restoring fresh SFU session & video<br>7) Screen share & camera termination alerts (`Camera disabled.`, `Screen sharing stopped`)<br>8) Existing exam flow (timer, answer selection `'B'`, Save & Submit) | **8 / 8 PASSED** (`exit 0`, Duration: `2m3s`) |
| `npm test` *(Root Client Unit Tests)* | 49 tests including `liveInvigilationClient.test.js` (`sfuTransportAdapter`, all 13 SFU routes) | **49 / 49 PASS** (`fail: 0`) |
| `node --test test/liveInvigilation.test.js test/proctoringControls.test.js test/attemptIntegrity.test.js test/security.test.js test/sessions.test.js test/phase1_regression.test.js` | Backend SFU control plane, ownership/RBAC, 503 config guard, `410` legacy webhook, proctoring controls, attempt integrity, security, session leasing, Phase 1 regression | **78 / 78 PASS** (`fail: 0`) |
| `cd backend && node scripts/loadTestLiveInvigilation.js` *(Progressive Load Benchmark)* | 130 -> 300 -> 500 -> 1,000 -> 1,500 concurrent students (SFU session create, 3-track publish, join, admin stats, 12-tile/24-track subscribe, renegotiate, disconnect):<br>• **130 students:** `sfuFlowP50=674.59ms`, `P95=1050.19ms`, `admin12TileSfuSub=46.35ms`, `heap=40MB`<br>• **1,500 students:** `sfuFlowP50=699.93ms`, `P95=1500.15ms`, `admin12TileSfuSub=129.5ms`, `heap=117.4MB` | **PASSED** (`exit 0`, zero errors) |
| Frontend & Admin Builds | Root `npm run lint` (0 errors) + `npm run build` (`dist/` built); `admin-frontend` `npm run typecheck` (0 errors) + `npm run lint` (0 errors) + `npm run build` (`admin-frontend/dist/` built) | **PASSED** (`exit 0`) |

---

## 7. Remaining Limitations & Operational Notes

1. **Pre-existing Legacy Browser Scripts Untouched:** `test/browser-flow.mjs` expects legacy `#registrationId`/`#hallTicket` inputs (prior codebase Aadhaar-DOB change), and `test/admin-live-browser.mjs` navigates to `/` instead of `/admin/` (`vite` `base: '/admin/'`); neither file was edited because non-invigilation exam auth/UI files were preserved untouched. Requirement 8 was verified instead through backend integration/regression suites (`78/78`) and Step 8 of `cloudflare-sfu-browser-e2e.mjs` driving the real student exam UI end-to-end.
2. **TURN Relay Recommendation:** Currently `getIceServersConfig` returns Cloudflare STUN (`stun:stun.cloudflare.com:3478`, `stun:stun.cloudflare.com:443`) unless `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN` are set. Adding those TURN env vars is recommended if candidates connect behind restrictive corporate/mobile symmetric NATs.
3. **Cloudflare Media Plane Capacity under Synthetic Load:** `loadTestLiveInvigilation.js` uses `mockCloudflareFetch.js` for the Cloudflare Calls REST API at 130–1,500 concurrency to isolate Node/Express DB + signaling performance without tripping Cloudflare upstream test rate limits, while live Cloudflare media connectivity (`rtc.live.cloudflare.com`) was verified in `cloudflare-sfu-browser-e2e.mjs`.
4. **In-Memory Admin Session Cache:** Active `adminSfuSessionStore` caches session-to-exam metadata in Node memory with fallback reconstruction from `live_proctoring_admin_actions`; multi-process clusters without sticky sessions will fall back to the DB audit lookup seamlessly.
5. **Production Deployment Pending Approval:** Production `backend/.env`, `CLOUDFLARE_REALTIME_*` host secret rollout, and EC2 deployments were **not** executed automatically and await explicit approval.
