import React, { useState, useContext } from "react";
import { useNavigate } from "react-router-dom";
import { AuthContext } from "../context/AuthContext";
import { BrandingContext } from "../context/BrandingContext";
import Header from "../components/common/Header";
import Footer from "../components/common/Footer";

const Landing = () => {
  const { login, loading, sessionError } = useContext(AuthContext);
  const { examName, logoUrl } = useContext(BrandingContext);
  const navigate = useNavigate();
  const [aadhaarNumber, setAadhaarNumber] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [error, setError] = useState("");

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    const result = await login({ aadhaarNumber, dateOfBirth });
    if (result.success) {
      navigate("/dashboard", { replace: true });
    } else {
      setError(result.message);
    }
  };

  return (
    <>
      <Header />
      <main className="landing-main">
        <div className="landing-login-wrap">
          <div className="card login-card login-card-large">
            <div className="login-head">
              <div className="login-brand-row">
                <img
                  src={logoUrl}
                  alt={`${examName} logo`}
                  className="login-brand-logo"
                />
              </div>
              <h2>Student Login</h2>
              <p>Enter your Aadhaar number and Date of Birth to begin</p>
            </div>
            <form onSubmit={handleSubmit}>
              <div className="field">
                <label htmlFor="aadhaarNumber">Aadhaar Number</label>
                <input
                  id="aadhaarNumber"
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{12}"
                  maxLength={12}
                  minLength={12}
                  placeholder="Enter 12-digit Aadhaar number"
                  value={aadhaarNumber}
                  onChange={(e) => setAadhaarNumber(e.target.value.replace(/\D/g, "").slice(0, 12))}
                  autoComplete="off"
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="dateOfBirth">Date of Birth</label>
                <input
                  id="dateOfBirth"
                  type="date"
                  value={dateOfBirth}
                  onChange={(e) => setDateOfBirth(e.target.value)}
                  autoComplete="bday"
                  required
                />
              </div>
              {(error || sessionError) && (
                <div
                  role="alert"
                  className="notice-box"
                  style={{
                    background: "var(--danger-tint)",
                    borderColor: "#F0BDB6",
                    color: "#8B291F",
                  }}
                >
                  ⚠ {error || sessionError}
                </div>
              )}
              <button
                type="submit"
                className="btn btn-primary btn-block btn-lg"
                disabled={loading}
              >
                {loading ? "Verifying..." : "Login"}
              </button>
            </form>
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
};

export default Landing;
