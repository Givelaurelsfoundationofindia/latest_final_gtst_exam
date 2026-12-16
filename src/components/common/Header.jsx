import React, { useContext } from "react";
import { useNavigate } from "react-router-dom";
import { AuthContext } from "../../context/AuthContext";
import { BrandingContext } from "../../context/BrandingContext";

const Header = ({ title, subtitle, logo }) => {
  const { student, logout } = useContext(AuthContext);
  const { examName, logoUrl } = useContext(BrandingContext);
  const navigate = useNavigate();

  // The admin sets a single Exam Name field (e.g. "Global Talent
  // Scholarship Test Plus · South India Level") — split on the first
  // " · " for the existing two-line org/sub-line layout when present,
  // otherwise render the whole name on one line rather than guessing at
  // a split that isn't there.
  const separatorIndex = examName.indexOf(" · ");
  const orgLine = separatorIndex === -1 ? examName : examName.slice(0, separatorIndex);
  const subLine = separatorIndex === -1 ? null : examName.slice(separatorIndex + 3);
  const displayTitle = title ?? orgLine;
  const displaySubtitle = subtitle ?? subLine;
  const displayLogo = logo ?? logoUrl;

  // Not rendered on the exam-taking screen itself (ExamPage builds its
  // own inline header, deliberately without this) — logout only makes
  // sense on the pre/post-exam pages this component is actually used on.
  const handleLogout = () => {
    logout();
    navigate('/');
  };

  return (
    <header className="site-header">
      <div className="brand-row">
        <img
          src={displayLogo}
          className="brand-logo"
          alt={`${displayTitle} logo`}
          style={{
            height: "48px",
            width: "auto",
            background: "#fff",
            borderRadius: "8px",
            padding: "6px 10px",
          }}
        />
        <div className="brand-text" style={{ lineHeight: "1.2" }}>
          <span
            className="org"
            style={{
              fontSize: "18px",
              fontWeight: "800",
              letterSpacing: "0.3px",
            }}
          >
            {displayTitle}
          </span>
          {displaySubtitle && (
            <span
              className="sub"
              style={{ fontSize: "13px", color: "#B9C6E0", fontWeight: "500" }}
            >
              {displaySubtitle}
            </span>
          )}
        </div>
        <div
          style={{
            marginLeft: "auto",
            display: "flex",
            alignItems: "center",
            gap: "18px",
          }}
        >
          {student && (
            <button
              type="button"
              onClick={handleLogout}
              style={{
                background: "rgba(255,255,255,0.08)",
                border: "1px solid rgba(255,255,255,0.25)",
                borderRadius: "6px",
                color: "#fff",
                fontSize: "12.5px",
                fontWeight: "700",
                padding: "7px 14px",
                cursor: "pointer",
              }}
            >
              Logout
            </button>
          )}
        </div>
      </div>
    </header>
  );
};

export default Header;
