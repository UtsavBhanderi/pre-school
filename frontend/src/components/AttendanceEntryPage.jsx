import React, { useState, useEffect, useContext } from "react";
import axios from "axios";
import { API_BASE_URL } from "../api.js";
import { AuthContext } from "../context/AuthContext.jsx";

const AttendanceEntryPage = () => {
  const [students, setStudents] = useState([]);
  const [selectedDate, setSelectedDate] = useState(() => { const today = new Date(); return new Date(today.getFullYear(), today.getMonth(), today.getDate()); });
  const [standard, setStandard] = useState("");
  const [attendanceData, setAttendanceData] = useState([]);
  const [errors, setErrors] = useState({});
  const [statistics, setStatistics] = useState({ present: 0, absent: 0, unmarked: 0 });
  const [loadingStudents, setLoadingStudents] = useState(false);
  const [submittingAttendance, setSubmittingAttendance] = useState(false);
  const [pageError, setPageError] = useState("");
  const [pageSuccess, setPageSuccess] = useState("");
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [teacherStandard, setTeacherStandard] = useState("");
  const [loadingTeacherScope, setLoadingTeacherScope] = useState(false);
  const { user } = useContext(AuthContext);
  const linkone = API_BASE_URL;

  useEffect(() => {
    if (user?.role !== 'teacher') {
      setTeacherStandard(''); setLoadingTeacherScope(false);
      return undefined;
    }
    const controller = new AbortController();
    setLoadingTeacherScope(true);
    axios.get(linkone + '/api/attendance/teacher-class', { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        const assignedClass = String(response.data?.standard || '').trim();
        setTeacherStandard(assignedClass); setStandard(assignedClass);
        if (!assignedClass) setPageError('Your teacher profile does not have a class assigned. Contact the preschool administrator.');
      })
      .catch((error) => {
        if (controller.signal.aborted || axios.isCancel(error)) return;
        setPageError(error.response?.data?.message || 'Your assigned class could not be loaded. Contact the preschool administrator.');
      })
      .finally(() => { if (!controller.signal.aborted) setLoadingTeacherScope(false); });
    return () => controller.abort();
  }, [user?.role]);

  // Load a roster for exactly the selected class/date. Abort stale requests so a slow
  // response can never replace the roster for a newer selection.
  useEffect(() => {
    if (!standard) {
      setStudents([]);
      setAttendanceData([]);
      setStatistics({ present: 0, absent: 0, unmarked: 0 });
      setErrors({});
      setHasUnsavedChanges(false);
      setLoadingStudents(false);
      return undefined;
    }

    const controller = new AbortController();
    setLoadingStudents(true);
    setPageError("");
    setPageSuccess("");
    setStudents([]);
    setAttendanceData([]);
    setStatistics({ present: 0, absent: 0, unmarked: 0 });
    setErrors({});

    axios.get(linkone + "/api/attendance/students", {
      params: { standard, date: selectedDate ? formatDate(selectedDate) : undefined },
      signal: controller.signal,
    }).then((response) => {
      if (controller.signal.aborted) return;
      const roster = Array.isArray(response.data) ? response.data : [];
      setStudents(roster);
      // Existing saved statuses are retained; new students start unmarked rather than
      // being silently recorded as present.
      const initialAttendance = roster.map((student) => ({
        studentId: student._id,
        status: student.attendanceStatus || "",
        reason: student.attendanceReason || "",
        attendanceRecordId: student.attendanceRecordId || "",
      }));
      setAttendanceData(initialAttendance);
      calculateStatistics(initialAttendance);
      setHasUnsavedChanges(false);
    }).catch((error) => {
      if (controller.signal.aborted || axios.isCancel(error)) return;
      console.error("Error fetching students:", error);
      setPageError(error.response?.data?.message || "Unable to load students for this class.");
      setStudents([]);
      setAttendanceData([]);
      setStatistics({ present: 0, absent: 0, unmarked: 0 });
      setHasUnsavedChanges(false);
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingStudents(false);
    });

    return () => controller.abort();
  }, [standard, selectedDate]);

  const calculateStatistics = (data) => {
    const present = data.filter((item) => item.status === "present").length;
    const absent = data.filter((item) => item.status === "absent").length;
    const unmarked = data.filter((item) => !["present", "absent"].includes(item.status)).length;
    setStatistics({ present, absent, unmarked });
  };

  // const handleStatusChange = (studentId, newStatus) => {
  //   setAttendanceData((prevState) =>
  //     prevState.map((attendance) =>
  //       attendance.studentId === studentId
  //         ? { ...attendance, status: newStatus }
  //         : attendance
  //     )
  //   );
  // };

  const confirmDiscardAttendanceChanges = () => {
    if (!hasUnsavedChanges) return true;
    return window.confirm("You have attendance changes that are not saved yet. Discard those changes and load another class or date?");
  };

  const handleStandardChange = (value) => {
    if (user?.role === "teacher" && value !== teacherStandard) return;
    if (!confirmDiscardAttendanceChanges()) return;
    setHasUnsavedChanges(false);
    setStandard(value);
  };

  const handleDateChange = (value) => {
    if (!confirmDiscardAttendanceChanges()) return;
    setHasUnsavedChanges(false);
    setSelectedDate(value ? new Date(value) : null);
  };

  const handleStatusChange = (studentId, status) => {
    setAttendanceData((prevData) => {
      const updatedData = prevData.map((item) =>
        item.studentId === studentId
          ? { ...item, status, reason: status === "present" ? "" : item.reason }
          : item
      );
      calculateStatistics(updatedData);
      return updatedData;
    });
    setErrors((prevErrors) => ({ ...prevErrors, [studentId]: undefined }));
    setHasUnsavedChanges(true);
  };
  const formatDate = (value) => {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  const handleSubmitAttendance = async () => {
    if (!standard) {
      setPageError("Choose a class before submitting attendance.");
      return;
    }
    if (!selectedDate) {
      setPageError("Choose the date before submitting attendance.");
      return;
    }
    if (statistics.unmarked > 0) {
      setPageError("Mark every child as present or absent before saving attendance.");
      return;
    }
    if (!validateForm()) {
      setPageError("Please add a reason for each student marked absent.");
      return;
    }

    setSubmittingAttendance(true);
    setPageError("");
    setPageSuccess("");
    try {
      const response = await axios.post(linkone + "/api/attendance/attendance", {
        date: formatDate(selectedDate),
        studentDetails: attendanceData,
      });
      setPageSuccess(response.data?.message || "Attendance has been saved successfully.");
      // Keep the selected class and the saved roster visible. Teachers cannot
      // choose another class, so clearing this state would leave their register
      // empty until they leave and reopen the page.
      setHasUnsavedChanges(false);
      setErrors({});
    } catch (error) {
      console.error("Error submitting attendance:", error);
      setPageError(error.response?.data?.message || "Attendance could not be saved. Please try again.");
    } finally {
      setSubmittingAttendance(false);
    }
  };

  const handleMarkAllPresent = () => {
    if (!students.length || loadingStudents || submittingAttendance) return;
    setAttendanceData((previous) => previous.map((item) => ({
      ...item,
      status: "present",
      reason: "",
    })));
    setErrors({});
    setStatistics({ present: students.length, absent: 0, unmarked: 0 });
    setHasUnsavedChanges(true);
    setPageError("");
    setPageSuccess("");
  };

  const handleReasonChange = (studentId, reason) => {
    setAttendanceData((prevData) =>
      prevData.map((item) =>
        item.studentId === studentId ? { ...item, reason } : item
      )
    );
    setErrors((prevErrors) => ({ ...prevErrors, [studentId]: undefined }));
    setHasUnsavedChanges(true);
  };

  const validateForm = () => {
    const validationErrors = {};

    attendanceData.forEach((item) => {
      if (item.status === "absent" && !String(item.reason || "").trim()) {
        validationErrors[item.studentId] =
          "Reason is required for absent students.";
      }
    });

    setErrors(validationErrors);
    return Object.keys(validationErrors).length === 0;
  };

  return (
    <div className="teacher-attendance-page">
      {pageError && <div className="alert alert-danger" role="alert">{pageError}</div>}
      {pageSuccess && <div className="alert alert-success" role="status">{pageSuccess}</div>}
      <div className="page-header">
        <div>
          <h2 className="mb-0">Take attendance</h2>
          <p className="page-subtitle">Step 1: choose a class and date. Step 2: check every child. Step 3: save attendance.</p>
        </div>
      </div>
      <div className="attendance-quick-guide">
        <strong>Before saving:</strong>
        <span>Check every child’s status. Add a reason for each absence. Changes are not saved until you press “Save attendance”.</span>
      </div>
      {user?.role === "teacher" && !loadingTeacherScope && (
        <div className="small text-secondary mb-3" role="status">Attendance access is limited to your assigned class.</div>
      )}
      {/* Attendance Summary */}
      <section className="page-card attendance-summary-card mb-4" aria-label="Attendance progress">
        <div className="section-heading mt-0">
          <div><h3>Class totals</h3><p>Live progress as you mark each child</p></div>
          <span className="attendance-date-chip">{selectedDate ? new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" }).format(selectedDate) : "Choose a date"}</span>
        </div>
        <div className="attendance-stat-grid">
          <div className="attendance-stat total"><span>Total children</span><strong>{students.length}</strong></div>
          <div className="attendance-stat present"><span>Present</span><strong>{statistics.present}</strong></div>
          <div className="attendance-stat absent"><span>Absent</span><strong>{statistics.absent}</strong></div>
          <div className="attendance-stat pending"><span>Not marked</span><strong>{statistics.unmarked}</strong></div>
        </div>
        <div className="attendance-progress-track" role="progressbar" aria-label="Attendance marked" aria-valuemin="0" aria-valuemax={students.length || 1} aria-valuenow={statistics.present + statistics.absent}>
          <div className="attendance-progress-present" style={{ width: `${students.length ? (statistics.present / students.length) * 100 : 0}%` }} />
          <div className="attendance-progress-absent" style={{ width: `${students.length ? (statistics.absent / students.length) * 100 : 0}%` }} />
        </div>
        <div className="attendance-progress-legend"><span><i className="present" />Present</span><span><i className="absent" />Absent</span><span><i className="pending" />Not marked</span></div>
      </section>
      {/* Standard Dropdown */}
      <section className="page-card attendance-selection-card mb-4"><div className="row g-3">
        <div className="form-group col-12 col-md-6 col-lg-3">
          <label htmlFor="teacher-attendance-class">Class</label>
          <select
            id="teacher-attendance-class"
            value={standard}
            onChange={(e) => handleStandardChange(e.target.value)}
            className="form-select"
            aria-label="Select class for attendance"
            disabled={user?.role === "teacher" || loadingTeacherScope}
          >
            {user?.role === "teacher" ? (
              teacherStandard ? <option value={teacherStandard}>{teacherStandard}</option> : <option value="">No class assigned</option>
            ) : (
              <>
                <option value="">Choose a class</option>
                <option value="ENG Play Group">ENG Play Group</option>
                <option value="ENG NR.">ENG NR.</option>
                <option value="ENG JR.">ENG JR.</option>
                <option value="ENG SR.">ENG SR.</option>
                <option value="GUJ Play Group">GUJ Play Group</option>
                <option value="GUJ NR.">GUJ NR.</option>
                <option value="GUJ JR.">GUJ JR.</option>
                <option value="GUJ SR.">GUJ SR.</option>
              </>
            )}
          </select>
        </div>

        {/* Date Picker */}
        <div className="form-group col-12 col-md-6 col-lg-3 d-flex flex-column">
          <label htmlFor="teacher-attendance-date">Attendance date</label>
          {/* <DatePicker
            selected={selectedDate}
            onChange={(date) => setSelectedDate(date)}
            className="form-control"
            required={true}
          /> */}

            <input
              id="teacher-attendance-date"
              type="date"
              value={selectedDate ? formatDate(selectedDate) : ""}
              onChange={(e) => handleDateChange(e.target.value)}
              className="form-control"
              aria-label="Select attendance date"
              required={true}
            />


          {/* <input type="date" selected={selectedDate}
            onChange={(date) => setSelectedDate(date)}
            className="form-control" required={true}
          /> */}

        </div>
      </div></section>

      {standard && selectedDate && attendanceData.some((item) => item.attendanceRecordId) && (
        <div className="alert alert-info d-flex align-items-start gap-2" role="status">
          <span className="fw-bold" aria-hidden="true">i</span>
          <div>
            <strong>Saved attendance found for this date.</strong>
            <div>
              {attendanceData.filter((item) => item.attendanceRecordId).length} of {attendanceData.length} children already have a saved entry.
              Their current statuses have been loaded. You can correct a status or reason and save again without creating duplicate entries.
            </div>
          </div>
        </div>
      )}

      {students.length > 0 && statistics.unmarked > 0 && (
        <div className="alert alert-warning" role="status">
          Mark {statistics.unmarked} more {statistics.unmarked === 1 ? "child" : "children"} as present or absent before saving.
        </div>
      )}
      {students.length > 0 && (
        <div className="ops-attendance-toolbar">
          <div>
            <strong>Quick action</strong>
            <span>Use this only when every child in the selected class is present. You can still mark individual children absent afterward.</span>
          </div>
          <button type="button" className="btn btn-outline-success" onClick={handleMarkAllPresent} disabled={loadingStudents || submittingAttendance}>
            Mark everyone present
          </button>
        </div>
      )}
      {hasUnsavedChanges && students.length > 0 && (
        <div className="alert alert-warning d-flex align-items-start gap-2" role="status">
          <strong aria-hidden="true">!</strong>
          <div><strong>Changes not saved yet.</strong> Review the class and date, add a reason for each absence, then select “Save attendance”.</div>
        </div>
      )}

      {/* Student Attendance Form */}
      {loadingStudents ? (
        <div className="page-card text-center py-5"><span className="spinner-border spinner-border-sm text-primary" role="status" /><p className="muted mt-3 mb-0">Loading students for this class…</p></div>
      ) : standard && students.length === 0 ? (
        <div className="page-card"><div className="empty-state"><strong>No students found for this class</strong>Choose another class or contact the administrator if this seems incorrect.</div></div>
      ) : students.length > 0 && (
        <>
        <div className="table-responsive attendance-roster-card"><table className="table mt-0 table-hover align-middle teacher-attendance-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Child’s name</th>
              <th>Class</th>
              <th>GR / roll number</th>
              <th>Present</th>
              <th>Absent</th>
              <th>Reason if absent</th>
            </tr>
          </thead>
          <tbody>
            {students.map((student, index) => (
              <tr key={student._id}>
                <td>{index + 1}</td>
                <td>{[student.firstName, student.middleName, student.lastName].filter(Boolean).join(" ") || "—"}</td>
                <td>{student.standard}</td>
                <td>{student.stuNo}</td>
                <td className="attendance-choice-cell">
                  <label className="attendance-choice present">
                    <input type="radio" name={`attendance-${student._id}`} value="present"
                      aria-label={`Mark ${[student.firstName, student.middleName, student.lastName].filter(Boolean).join(" ")} present`}
                      checked={attendanceData.find((att) => att.studentId === student._id)?.status === "present"}
                      onChange={() => handleStatusChange(student._id, "present")}
                      disabled={loadingStudents || submittingAttendance} />
                    <span>Present</span>
                  </label>
                </td>
                <td className="attendance-choice-cell">
                  <label className="attendance-choice absent">
                    <input type="radio" name={`attendance-${student._id}`} value="absent"
                      aria-label={`Mark ${[student.firstName, student.middleName, student.lastName].filter(Boolean).join(" ")} absent`}
                      checked={attendanceData.find((att) => att.studentId === student._id)?.status === "absent"}
                      onChange={() => handleStatusChange(student._id, "absent")}
                      disabled={loadingStudents || submittingAttendance} />
                    <span>Absent</span>
                  </label>
                </td>

                <td>
                  {/* {student._id?.status == "absent" && ( */}
                  {/* <input
                    type="text"
                    className="form-control"
                    placeholder="Required when absent"
                    maxLength={200}
                    value={attendanceData.find((item) => item.studentId === student._id)?.reason || ""}
                    onChange={(e) =>
                      handleReasonChange(student._id, e.target.value)
                    }
                  /> */}
                  {/* )} */}

                  {/* {student?.status === "absent" && ( */}
                  <input
                    type="text"
                    className="form-control"
                    placeholder="Required when absent"
                    aria-label={"Absence reason for " + [student.firstName, student.middleName, student.lastName].filter(Boolean).join(" ")}
                    disabled={attendanceData.find((item) => item.studentId === student._id)?.status !== "absent"}
                    value={attendanceData.find((item) => item.studentId === student._id)?.reason || ""}
                    onChange={(e) => handleReasonChange(student._id, e.target.value)}
                  />
                  {/* )} */}

                  {errors[student._id] && (
                    <small className="text-danger">{errors[student._id]}</small>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
        <div className="attendance-mobile-roster" aria-label="Attendance by child">
          {students.map((student, index) => {
            const current = attendanceData.find((item) => item.studentId === student._id);
            const fullName = [student.firstName, student.middleName, student.lastName].filter(Boolean).join(" ") || "Child";
            return (
              <article className="attendance-mobile-card" key={student._id}>
                <div className="attendance-mobile-card-heading">
                  <span className="attendance-mobile-number">{index + 1}</span>
                  <div><strong>{fullName}</strong><small>GR No. {student.stuNo || "—"} · {student.standard || standard}</small></div>
                  <span className={"attendance-mobile-current " + (current?.status || "unmarked")}>{current?.status === "present" ? "Present" : current?.status === "absent" ? "Absent" : "Not marked"}</span>
                </div>
                <div className="attendance-mobile-choices">
                  <label className="attendance-choice present">
                    <input type="radio" name={"attendance-mobile-" + student._id} checked={current?.status === "present"} onChange={() => handleStatusChange(student._id, "present")} disabled={loadingStudents || submittingAttendance} />
                    <span>Present</span>
                  </label>
                  <label className="attendance-choice absent">
                    <input type="radio" name={"attendance-mobile-" + student._id} checked={current?.status === "absent"} onChange={() => handleStatusChange(student._id, "absent")} disabled={loadingStudents || submittingAttendance} />
                    <span>Absent</span>
                  </label>
                </div>
                {current?.status === "absent" && (
                  <div className="attendance-mobile-reason">
                    <label htmlFor={"attendance-reason-" + student._id}>Reason for absence</label>
                    <input id={"attendance-reason-" + student._id} type="text" className="form-control" value={current.reason || ""} maxLength={200} placeholder="Enter a reason (required)" onChange={(event) => handleReasonChange(student._id, event.target.value)} />
                    {errors[student._id] && <small className="text-danger">{errors[student._id]}</small>}
                  </div>
                )}
              </article>
            );
          })}
        </div>
        </>
      )}

      {/* Submit Button */}
      {students.length > 0 && (
        <div className="attendance-submit-row">
          <div><strong>{statistics.unmarked ? `${statistics.unmarked} children still need a status` : "Ready to save attendance"}</strong><span>Review the register before saving. You can correct entries later.</span></div>
          <button
          type="button"
          className="btn btn-primary attendance-save-button"
          disabled={submittingAttendance || loadingStudents || loadingTeacherScope || !selectedDate || !standard || !hasUnsavedChanges || (user?.role === "teacher" && standard !== teacherStandard) || statistics.unmarked > 0}
          onClick={handleSubmitAttendance}
        >
          {submittingAttendance ? <><span className="spinner-border spinner-border-sm me-2" aria-hidden="true" />Saving attendance…</> : "Save attendance"}
          </button>
        </div>
      )}
    </div>
  );
};

export default AttendanceEntryPage;
