# Release Guide — GTST+ Mobile

## 1. Pre-Release Checklist

1. Ensure `backend/` and student/admin web portals remain compatible and deployed first.
2. Confirm `mobile-app/.env` is excluded from version control and set production environment values via EAS Secrets (`eas secret:create`) or CI environment variables:
   - `EXPO_PUBLIC_API_URL` (HTTPS production API origin)
   - `EXPO_PUBLIC_BACKUP_API_URL` (`NONE` or HTTPS failover API origin)
   - `EXPO_PUBLIC_EXAM_NAME`
3. Increment version numbers in `mobile-app/app.json`:
   - `expo.version` (semantic version, e.g. `"1.0.1"`)
   - For Play Store/App Store increments when using local native builds, bump `versionCode` (Android) / `buildNumber` (iOS) or enable EAS remote `autoIncrement`.
4. Verify tests and builds pass cleanly:
   - `mobile-app`: `npm run typecheck` and `npm test`
   - Root website: `npm test`, `npm run lint`, `npm run build`
   - Backend: `npm test`, `npm run check`
   - Admin frontend: `npm run typecheck`, `npm run lint`, `npm run build`

## 2. Android Play Store Release (`.aab`)

```bash
cd mobile-app
eas build --platform android --profile production
eas submit --platform android --latest
```
Or locally with release keystore credentials configured outside git:
```bash
cd mobile-app/android
./gradlew bundleRelease
```

### Google Play Console Declarations
- **Foreground Service (`MEDIA_PROJECTION`):** Required for Android live exam screen proctoring via LiveKit WebRTC when live invigilation is enabled by exam administrators.
- **Camera & Microphone Permissions:** Used solely for pre-exam verification, check-in photo capture, continuous face presence checks, and optional invigilator audio calls.

## 3. iOS App Store / TestFlight Release (`.ipa`)

```bash
cd mobile-app
eas build --platform ios --profile production
eas submit --platform ios --latest
```

### App Store Review Notes
- Include a sample/demo Aadhaar number + DOB test account configured on staging/review environment so Apple reviewers can log in and inspect `StudentConfirm`, `StudentDashboard`, `SystemCheck`, `ExamProctoringRules`, and `Profile`.
- Explain clearly that camera/microphone usage is mandatory for online proctored scholarship exams.

