import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import axios from "axios";
import App from "./App.jsx";
import { getCsrfToken } from "./api.js";
import "./index.css";
import "./mobile-first.css";

// Browser sessions are HttpOnly cookies. Send the in-memory CSRF value in a
// custom header for unsafe requests; never expose or persist the session JWT.
axios.interceptors.request.use((config) => {
  config.withCredentials = true;
  const csrfToken = getCsrfToken();
  if (csrfToken) {
    config.headers = config.headers || {};
    config.headers["x-csrf-token"] = csrfToken;
  }
  return config;
});

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>
);
