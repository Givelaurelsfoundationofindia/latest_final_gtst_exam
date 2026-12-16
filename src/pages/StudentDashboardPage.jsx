import React, { useState, useContext, useEffect, useRef } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { AuthContext } from "../context/AuthContext";
import { SystemCheckContext } from "../context/SystemCheckContext";
import Header from "../components/common/Header";
import Footer from "../components/common/Footer";
import { StudentConfirmationSection } from "./StudentConfirmPage";
import gtstLogo from "../assets/logos/logo-gtst.png";
import { fetchMyResult } from "../services/examService";
import { usePreventBackNavigation } from "../hooks/usePreventBackNavigation";

const INSTRUCTIONS = [
  "Total examination duration is displayed in the Exam Information section.",
  "The examination contains the questions and sections shown in Exam Information.",
  "Each question has a fixed timer and advances automatically once time expires.",
  "The examination carries the marks displayed in Exam Information. There is no negative marking.",
  "Questions follow a fixed sequence. Once you continue, you cannot return to a question.",
  "If you refresh or reconnect, your saved progress and remaining time will be restored.",
  "Use one device for your exam. Another device cannot take over your active session.",
  "Ensure your internet connectivity remains stable throughout.",
  "The examination will be automatically submitted when time expires.",
];

const StudentDashboardPage = () => {
  const { student, token } = useContext(AuthContext);
  const { resetSystemCheck } = useContext(SystemCheckContext);
  const navigate = useNavigate();
  usePreventBackNavigation();
  const studentRegistrationId = student?.registrationId;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [agreed, setAgreed] = useState(false);
  const startInFlight = useRef(false);
  const [startPending, setStartPending] = useState(false);
  const [startError, setStartError] = useState("");
  const [statusRefresh, setStatusRefresh] = useState(0);
  const [completionError, setCompletionError] = useState(null);
  const [completed, setCompleted] = useState(false);
  const [completionLoaded, setCompletionLoaded] = useState(false);

  useEffect(() => {
    const requestToken = tokenRef.current;
    if (!studentRegistrationId || !requestToken) return;
    let cancelled = false;

    setCompletionLoaded(false);
    setCompleted(false);
    setCompletionError(null);
    fetchMyResult(requestToken)
      .then((data) => { if (!cancelled) setCompleted(!!data.submitted); })
      .catch((error) => {
        if (!cancelled) setCompletionError(error.message || "Unable to check examination status.");
      })
      .finally(() => { if (!cancelled) setCompletionLoaded(true); });

    return () => {
      cancelled = true;
    };
  }, [studentRegistrationId, statusRefresh]);

  const retryStatusCheck = () => setStatusRefresh((refresh) => refresh + 1);

  const handleStart = () => {
    if (startInFlight.current) return;
    startInFlight.current = true;
    setStartPending(true);
    setStartError("");
    try {
      resetSystemCheck();
      navigate("/system-check", { replace: true });
    } catch (error) {
      startInFlight.current = false;
      setStartPending(false);
      setStartError(error.message || "Unable to start the examination. Please retry.");
    }
  };

  if (!student) {
    return <Navigate to="/" replace />;
  }

  return (
    <>
      <Header
        title="Global Talent Scholarship Test Plus"
        subtitle="SOUTH INDIA LEVEL"
        logo={gtstLogo}
      />
      <div className="tricolor"></div>
      <div className="page-wrap">
        <StudentConfirmationSection />
        <div className="page-head" style={{ textAlign: "center" }}>
          <h1>Global Talent Scholarship Test Plus · South India Level Student Portal</h1>
          <p>
            Review your exam details and instructions carefully before you
            begin.
          </p>
        </div>

        <div className="dash-grid">
          <div className="card info-card">
            <h3>📋 Important Instructions</h3>
            <ol className="instructions-list">
              {INSTRUCTIONS.map((text, i) => (
                <li key={i}>
                  <span className="num">{i + 1}</span>
                  <span>{text}</span>
                </li>
              ))}
            </ol>
            {completed && <div className="notice-box" role="status">Your examination has been completed and submitted.</div>}
            {!completed && <label className="check-row">
              <input
                type="checkbox"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
              />
              I have read and understood all examination instructions.
            </label>}
            <button
              className="btn btn-primary btn-block btn-lg"
              disabled={!completionLoaded || Boolean(completionError) || startPending || (!completed && !agreed)}
              aria-busy={startPending}
              onClick={completed ? () => navigate("/success", { replace: true }) : handleStart}
            >
              {completed ? "View Completion" : startPending ? "Starting Examination…" : "Start Examination"}
            </button>
            {startError && <p role="alert" style={{ color: "var(--danger)", marginTop: "10px" }}>{startError}</p>}
            {completionError && (
              <div role="alert" style={{ color: "var(--danger)", marginTop: "10px" }}>
                <p>{completionError}</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={retryStatusCheck}>
                  Retry Status Check
                </button>
              </div>
            )}
          </div>
          <div className="card info-card">
            <h3>🗂️ Exam Information</h3>
            <div className="stat-mini-grid">
              <div className="stat-mini">
                <b>60</b>
                <span>MINUTES</span>
              </div>
              <div className="stat-mini">
                <b>60</b>
                <span>QUESTIONS</span>
              </div>
              <div className="stat-mini">
                <b>60</b>
                <span>MARKS</span>
              </div>
            </div>
            <div className="section-pattern-mini">
              <div className="row">
                <span>📖 English</span>
                <b>15 Q · 15 min</b>
              </div>
              <div className="row">
                <span>📐 Mathematics</span>
                <b>15 Q · 15 min</b>
              </div>
              <div className="row">
                <span>🔬 Science</span>
                <b>15 Q · 15 min</b>
              </div>
              <div className="row">
                <span>🧠 Reasoning</span>
                <b>15 Q · 15 min</b>
              </div>
            </div>
          </div>
        </div>
      </div>
      <Footer copyrightLabel="GTST+ MOCK EXAM 2" />
    </>
  );
};

export default StudentDashboardPage;
