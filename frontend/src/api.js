import axios from "axios";

const configuredBase = String(import.meta.env.VITE_API_BASE_URL || "").trim();
const developmentFallback = import.meta.env.DEV ? "http://localhost:5000" : "";
export const API_BASE_URL = (configuredBase || developmentFallback).replace(/\/+$/, "");

let csrfToken = "";
export const setCsrfToken = (value) => {
  csrfToken = typeof value === "string" ? value : "";
};
export const getCsrfToken = () => csrfToken;

export const createAuthenticatedApi = (config = {}) => {
  const client = axios.create({ baseURL: API_BASE_URL, withCredentials: true, ...config });
  client.interceptors.request.use((request) => {
    request.headers = request.headers || {};
    if (csrfToken) request.headers["x-csrf-token"] = csrfToken;
    return request;
  });
  return client;
};
