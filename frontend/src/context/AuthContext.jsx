import React, { createContext, useCallback, useEffect, useState } from "react";
import axios from "axios";
import { API_BASE_URL, setCsrfToken } from "../api.js";

const AuthContext = createContext(null);

const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  const requestUserData = useCallback(async () => {
    const response = await axios.get(`${API_BASE_URL}/api/auth/me`, { withCredentials: true });
    if (!response.data?.user) throw new Error("The server did not return a valid account session.");
    setCsrfToken(response.data.csrfToken);
    return response.data.user;
  }, []);

  const fetchUserData = useCallback(async () => {
    const nextUser = await requestUserData();
    setUser(nextUser);
    return nextUser;
  }, [requestUserData]);

  useEffect(() => {
    let active = true;
    // Remove the old persistent bearer token left by earlier app versions.
    localStorage.removeItem("token");
    requestUserData().then((nextUser) => {
      if (active) setUser(nextUser);
    }).catch(() => {
      if (active) setUser(null);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [requestUserData]);

  const login = async (credentials) => {
    setUser(null);
    setCsrfToken("");
    try {
      await axios.post(`${API_BASE_URL}/api/auth/login`, credentials, { withCredentials: true });
      const nextUser = await requestUserData();
      setUser(nextUser);
      return nextUser;
    } catch (error) {
      setUser(null);
      setCsrfToken("");
      throw error;
    }
  };

  const setSession = async () => {
    const nextUser = await requestUserData();
    setUser(nextUser);
    return nextUser;
  };

  const logout = () => {
    axios.post(`${API_BASE_URL}/api/auth/logout`, {}, { withCredentials: true }).catch(() => {});
    setUser(null);
    setCsrfToken("");
  };

  return (
    <AuthContext.Provider value={{ user, login, logout, setSession, loading, fetchUserData }}>
      {children}
    </AuthContext.Provider>
  );
};

export { AuthContext, AuthProvider };
