import React from "react";
import ReactDOM from "react-dom/client";
import ApprovalApp from "./ApprovalApp";
import "./styles/theme.css";
import "./styles/desktop.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ApprovalApp />
  </React.StrictMode>
);
