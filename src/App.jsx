import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { SystemCheckProvider } from './context/SystemCheckContext';
import { ExamProvider } from './context/ExamContext';
import { BrandingProvider } from './context/BrandingContext';

class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, message: error?.message || 'Unexpected display error' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="page-wrap" style={{ padding: '40px 16px' }}>
          <div className="card error-state" style={{ maxWidth: '480px', margin: '40px auto', textAlign: 'center', padding: '32px' }}>
            <h3>Unable to Display Exam View</h3>
            <p style={{ margin: '12px 0 20px', color: '#475569' }}>
              A display error interrupted this screen. Your saved progress is safe on the server.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

import Landing from './pages/Landing';
import StudentDashboardPage from './pages/StudentDashboardPage';
import SystemCheckPage from './pages/SystemCheckPage';
import ExamProctoringRulesPage from './pages/ExamProctoringRulesPage';
import ExamPage from './pages/ExamPage';
import SummaryPage from './pages/SummaryPage';
import SuccessPage from './pages/SuccessPage';
import ProfilePage from './pages/ProfilePage';
import ResultPage from './pages/ResultPage';
import ProtectedRoute from './components/common/ProtectedRoute';
import SystemCheckRoute from './components/common/SystemCheckRoute';
import ProctoringRoute from './components/common/ProctoringRoute';
import LiveCameraPreview from './components/common/LiveCameraPreview';
import ExamSafety from './components/common/ExamSafety';
import { MonitoringProvider } from './context/MonitoringContext';
import { LiveInvigilationProvider } from './context/LiveInvigilationContext';
import { CameraRecordingProvider } from './context/CameraRecordingContext';

import './App.css';

function App() {
  return (
    <AppErrorBoundary>
      <BrandingProvider>
      <AuthProvider>
        <SystemCheckProvider>
          <ExamProvider>
            <Router>
              <MonitoringProvider>
                <LiveInvigilationProvider>
                  <CameraRecordingProvider>
              <Routes>
                <Route path="/" element={<Landing />} />
                <Route path="/student-login" element={<Navigate to="/" replace />} />

                <Route element={<ProtectedRoute />}>
                  <Route path="/student-confirm" element={<Navigate to="/dashboard" replace />} />
                  <Route path="/dashboard" element={<StudentDashboardPage />} />
                  <Route path="/system-check" element={<SystemCheckPage />} />
                  <Route path="/profile" element={<ProfilePage />} />
                  <Route path="/result" element={<ResultPage />} />
                  <Route path="/success" element={<SuccessPage />} />

                  <Route element={<SystemCheckRoute />}>
                    <Route path="/proctoring-rules" element={<ExamProctoringRulesPage />} />

                    <Route element={<ProctoringRoute />}>
                      <Route path="/exam" element={<ExamPage />} />
                      <Route path="/summary" element={<SummaryPage />} />
                    </Route>
                  </Route>
                </Route>

                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
              <LiveCameraPreview />
              <ExamSafety />
                  </CameraRecordingProvider>
                </LiveInvigilationProvider>
              </MonitoringProvider>
            </Router>
          </ExamProvider>
        </SystemCheckProvider>
      </AuthProvider>
    </BrandingProvider>
    </AppErrorBoundary>
  );
}

export default App;
