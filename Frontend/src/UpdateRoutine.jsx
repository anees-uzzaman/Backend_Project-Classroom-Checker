import { useState, useEffect, useMemo } from 'react';
import Toast from './Toast';
import { routineAPI } from './api';
import {
  ACADEMIC_DAYS,
  TIME_SLOTS,
  normalizeRoomKey,
  normalizeSectionName,
  getBaseSection,
  getSectionGroup,
  sectionsOverlap,
  formatSectionWithGroup,
  getNextTimeSlot,
  sortRoutineEntries
} from './routineParser';

/**
 * Groups consecutive adjacent time slots of the exact same class (day + course + section + faculty + room)
 * so 2-slot (3 hr) labs can be selected as a single shift unit.
 */
function buildSelectableClassGroups(routineEntries) {
  const sorted = sortRoutineEntries((routineEntries || []).filter((r) => r && r._id));
  const used = new Set();
  const groups = [];

  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i];
    if (used.has(first._id)) continue;
    used.add(first._id);

    const bundled = [first];
    const nextSlot = getNextTimeSlot(first.time);
    if (nextSlot) {
      const companion = sorted.find(
        (other) =>
          !used.has(other._id) &&
          other.day === first.day &&
          other.time === nextSlot &&
          String(other.course || '').toUpperCase() === String(first.course || '').toUpperCase() &&
          normalizeSectionName(other.section) === normalizeSectionName(first.section) &&
          String(other.faculty || '').toUpperCase() === String(first.faculty || '').toUpperCase() &&
          normalizeRoomKey(other.room) === normalizeRoomKey(first.room)
      );
      if (companion) {
        used.add(companion._id);
        bundled.push(companion);
      }
    }

    groups.push({
      key: bundled.map((b) => b._id).join('_'),
      ids: bundled.map((b) => b._id),
      entries: bundled,
      primary: first,
      day: first.day,
      slots: bundled.map((b) => b.time),
      course: first.course,
      section: normalizeSectionName(first.section),
      faculty: first.faculty,
      facultyName: first.facultyName || '',
      room: first.room,
      isLab: Boolean(first.isLab || bundled.length > 1 || String(first.section || '').includes('-'))
    });
  }

  return groups;
}

function findClientSlotConflicts(routineEntries, { day, slots, section, faculty, room, course, isLab, excludeIds = [] }) {
  const excludeSet = new Set((excludeIds || []).map((id) => String(id)));
  const cleanRoom = String(room || '').trim();
  const roomKey = normalizeRoomKey(cleanRoom);
  const cleanFaculty = String(faculty || '').trim().toUpperCase();
  const cleanCourse = String(course || '').trim().toUpperCase();
  const hits = [];

  for (const slotTime of slots) {
    const sameSlot = (routineEntries || []).filter(
      (r) => r && r.day === day && r.time === slotTime && !excludeSet.has(String(r._id || ''))
    );

    if (cleanRoom && !/^(online|tba)$/i.test(cleanRoom)) {
      const roomHit = sameSlot.find(
        (r) => !/^(online|tba)$/i.test(r.room || '') && normalizeRoomKey(r.room) === roomKey
      );
      if (roomHit) {
        hits.push({
          type: 'room',
          message: `Room ${cleanRoom} is occupied by ${roomHit.course} (Sec ${roomHit.section}) on ${day} at ${slotTime}.`,
          conflictingEntry: roomHit
        });
      }
    }

    if (section) {
      const secHit = sameSlot.find((r) => sectionsOverlap(r.section, section));
      if (secHit) {
        hits.push({
          type: 'section',
          message: `Section ${section} conflicts with ${secHit.course} (${secHit.section}) on ${day} at ${slotTime}.`,
          conflictingEntry: secHit
        });
      }
    }

    if (cleanFaculty && !/^(tba|extra)$/i.test(cleanFaculty)) {
      const facHit = sameSlot.find((r) => String(r.faculty || '').trim().toUpperCase() === cleanFaculty);
      if (facHit) {
        hits.push({
          type: 'faculty',
          message: `Faculty ${cleanFaculty} is already teaching ${facHit.course} (Sec ${facHit.section}) on ${day} at ${slotTime}.`,
          conflictingEntry: facHit
        });
      }
    }
  }

  if (isLab && cleanCourse && section) {
    const dupLabs = (routineEntries || []).filter((r) => {
      if (!r || excludeSet.has(String(r._id || ''))) return false;
      if (String(r.course || '').trim().toUpperCase() !== cleanCourse) return false;
      if (r.day === day) return false;
      const entryIsLab = Boolean(r.isLab || String(r.section || '').includes('-'));
      return entryIsLab && sectionsOverlap(r.section, section);
    });
    for (const d of dupLabs) {
      hits.push({
        type: 'duplicate_lab',
        message: `${cleanCourse} (Lab) for Section ${section} is already scheduled on ${d.day} (${d.time}, Room ${d.room}). Shift or replace the existing lab instead.`,
        conflictingEntry: d
      });
    }
  }

  if (hits.length === 0) return null;

  const uniqueEntries = [];
  const seenIds = new Set();
  for (const h of hits) {
    const id = h.conflictingEntry?._id;
    if (id && !seenIds.has(String(id))) {
      seenIds.add(String(id));
      uniqueEntries.push(h.conflictingEntry);
    }
  }

  return {
    type: hits[0].type,
    message: hits[0].message,
    conflictingEntry: hits[0].conflictingEntry,
    conflictingEntries: uniqueEntries
  };
}

export default function UpdateRoutine({
  user,
  routine,
  setRoutine,
  roomDetails,
  setRoomDetails,
  shiftPrefill = null,
  clearShiftPrefill
}) {
  const isAdmin = user && user.designation === 'Admin';
  const isTeacher = user && user.designation === 'Teacher';
  const userFacultyCode = user && user.facultyCode ? user.facultyCode.trim().toUpperCase() : '';

  const [mode, setMode] = useState('add'); // 'add' | 'shift'
  const [shiftSearch, setShiftSearch] = useState('');
  const [selectedSourceIds, setSelectedSourceIds] = useState([]);
  const [selectedSourceSummary, setSelectedSourceSummary] = useState('');

  const distinctBaseSections = useMemo(() => {
    const bases = (routine || []).map((r) => getBaseSection(r.section)).filter(Boolean);
    return Array.from(new Set(bases)).sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
    );
  }, [routine]);

  const knownRooms = useMemo(() => {
    const fromDetails = Object.keys(roomDetails || {}).filter((r) => r && !/^(online|tba)$/i.test(r));
    const fromRoutine = (routine || []).map((r) => r.room).filter((r) => r && !/^(online|tba)$/i.test(r));
    return Array.from(new Set([...fromDetails, ...fromRoutine])).sort();
  }, [roomDetails, routine]);

  const [formData, setFormData] = useState({
    day: 'Saturday',
    baseSection: distinctBaseSections[0] || '5B',
    customSection: '',
    splitGroup: '', // '' | 'I' | 'II'
    slotCount: 1, // 1 (1 hr 20 mins) | 2 (3 hr)
    time: TIME_SLOTS[0],
    course: '',
    faculty: userFacultyCode || '',
    room: '',
    capacity: '40',
    hasAC: true,
    hasProjector: true,
    isLab: false,
    note: ''
  });

  const [toast, setToast] = useState(null);
  const [errors, setErrors] = useState({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitConflictPrompt, setSubmitConflictPrompt] = useState(null);
  const [myRequests, setMyRequests] = useState([]);
  const [isLoadingRequests, setIsLoadingRequests] = useState(false);

  // Sync teacher's faculty code whenever user changes
  useEffect(() => {
    if (isTeacher && userFacultyCode) {
      setFormData((prev) => ({ ...prev, faculty: userFacultyCode }));
    }
  }, [isTeacher, userFacultyCode]);

  const loadMyRequests = async () => {
    if (!isTeacher && !isAdmin) return;
    setIsLoadingRequests(true);
    try {
      const res = await routineAPI.getRoutineRequests();
      if (res && Array.isArray(res.requests)) {
        setMyRequests(res.requests);
      }
    } catch (err) {
      console.warn('Could not load routine requests:', err.message);
    } finally {
      setIsLoadingRequests(false);
    }
  };

  useEffect(() => {
    loadMyRequests();
  }, [user?.designation, user?.id]);

  // Selectable classes in Shift/Update mode (Teachers see only their own faculty classes)
  const shiftClassGroups = useMemo(() => {
    const scoped = isTeacher
      ? userFacultyCode
        ? (routine || []).filter((r) => String(r.faculty || '').trim().toUpperCase() === userFacultyCode)
        : []
      : routine || [];
    return buildSelectableClassGroups(scoped);
  }, [routine, isTeacher, userFacultyCode]);

  const filteredShiftGroups = useMemo(() => {
    const q = shiftSearch.trim().toLowerCase();
    if (!q) return shiftClassGroups;
    return shiftClassGroups.filter(
      (g) =>
        g.course.toLowerCase().includes(q) ||
        g.section.toLowerCase().includes(q) ||
        g.day.toLowerCase().includes(q) ||
        g.room.toLowerCase().includes(q) ||
        g.faculty.toLowerCase().includes(q)
    );
  }, [shiftClassGroups, shiftSearch]);

  const applyClassGroupToForm = (group) => {
    if (!group) return;
    const base = getBaseSection(group.section);
    const grp = getSectionGroup(group.section);
    const isKnownBase = distinctBaseSections.includes(base);
    const matchedRoom = knownRooms.find((r) => normalizeRoomKey(r) === normalizeRoomKey(group.room)) || group.room;
    const roomMeta = roomDetails?.[matchedRoom] || roomDetails?.[group.room];

    setSelectedSourceIds(group.ids);
    setSelectedSourceSummary(
      `${group.course} • Sec ${group.section} • ${group.faculty} • ${group.day} (${group.slots.join(' & ')}) • Rm ${group.room}`
    );
    setSubmitConflictPrompt(null);
    setErrors({});

    setFormData((prev) => ({
      ...prev,
      day: group.day,
      baseSection: isKnownBase ? base : '__CUSTOM__',
      customSection: isKnownBase ? '' : base,
      isLab: Boolean(group.isLab),
      splitGroup: group.isLab ? grp || '' : '',
      slotCount: group.slots.length >= 2 ? 2 : 1,
      time: group.slots[0] || TIME_SLOTS[0],
      course: group.course,
      faculty: isTeacher ? userFacultyCode : group.faculty,
      room: matchedRoom,
      capacity: roomMeta ? String(roomMeta.capacity || 40) : prev.capacity,
      hasAC: roomMeta ? Boolean(roomMeta.ac) : prev.hasAC,
      hasProjector: roomMeta ? Boolean(roomMeta.projector) : prev.hasProjector
    }));
  };

  // Handle Shift prefill coming from CurrentRoutine
  useEffect(() => {
    if (Array.isArray(shiftPrefill) && shiftPrefill.length > 0) {
      const grouped = buildSelectableClassGroups(shiftPrefill);
      if (grouped[0]) {
        setMode('shift');
        applyClassGroupToForm(grouped[0]);
      }
      if (clearShiftPrefill) clearShiftPrefill();
    }
  }, [shiftPrefill]);

  // Derived effective target section ("5B" for theory, "5B - I" / "5B - II" / "5B" for lab)
  const resolvedBaseSection =
    formData.baseSection === '__CUSTOM__'
      ? getBaseSection(formData.customSection)
      : getBaseSection(formData.baseSection);

  const effectiveSection = formatSectionWithGroup(
    resolvedBaseSection,
    formData.splitGroup,
    formData.isLab
  );

  // Derived target time slots (1 slot = 1 hr 20 mins, 2 slots = 3 hr paired block)
  const targetSlots = useMemo(() => {
    if (formData.slotCount === 2) {
      const next = getNextTimeSlot(formData.time);
      return next ? [formData.time, next] : [formData.time];
    }
    return [formData.time];
  }, [formData.slotCount, formData.time]);

  // Live conflict check (always excluding selectedSourceIds in shift mode)
  const liveConflict = useMemo(() => {
    if (!effectiveSection || !formData.room.trim() || !formData.faculty.trim()) return null;
    return findClientSlotConflicts(routine, {
      day: formData.day,
      slots: targetSlots,
      section: effectiveSection,
      faculty: formData.faculty,
      room: formData.room,
      course: formData.course,
      isLab: formData.isLab,
      excludeIds: mode === 'shift' ? selectedSourceIds : []
    });
  }, [routine, formData.day, targetSlots, effectiveSection, formData.faculty, formData.room, formData.course, formData.isLab, mode, selectedSourceIds]);

  // Suggest alternative free rooms & free slots when a conflict occurs
  const freeSuggestions = useMemo(() => {
    const activeConflict = submitConflictPrompt || liveConflict;
    if (!activeConflict) return { rooms: [], slots: [] };

    const excludeIds = mode === 'shift' ? selectedSourceIds : [];

    const rooms = knownRooms
      .filter((rName) => {
        const hit = findClientSlotConflicts(routine, {
          day: formData.day,
          slots: targetSlots,
          section: effectiveSection,
          faculty: formData.faculty,
          room: rName,
          excludeIds
        });
        return !hit;
      })
      .slice(0, 6);

    const slots = TIME_SLOTS.filter((slot) => {
      const candidateSlots =
        formData.slotCount === 2
          ? (() => {
              const nxt = getNextTimeSlot(slot);
              return nxt ? [slot, nxt] : null;
            })()
          : [slot];
      if (!candidateSlots) return false;
      const hit = findClientSlotConflicts(routine, {
        day: formData.day,
        slots: candidateSlots,
        section: effectiveSection,
        faculty: formData.faculty,
        room: formData.room || 'Online',
        excludeIds
      });
      return !hit;
    });

    return { rooms, slots };
  }, [submitConflictPrompt, liveConflict, knownRooms, routine, formData.day, targetSlots, effectiveSection, formData.faculty, formData.room, formData.slotCount, mode, selectedSourceIds]);

  // Detect in Add mode whether same course + faculty + section already exists elsewhere
  const existingSameCourseGroups = useMemo(() => {
    if (mode !== 'add' || !formData.course.trim() || !effectiveSection) return [];
    const targetCourse = formData.course.trim().toUpperCase();
    const targetFac = formData.faculty.trim().toUpperCase();
    return shiftClassGroups.filter(
      (g) =>
        g.course === targetCourse &&
        sectionsOverlap(g.section, effectiveSection) &&
        (!targetFac || g.faculty === targetFac)
    );
  }, [mode, formData.course, formData.faculty, effectiveSection, shiftClassGroups]);

  const handleClassTypeChange = (nextIsLab) => {
    setSubmitConflictPrompt(null);
    setFormData((prev) => {
      let nextTime = prev.time;
      let nextCount = prev.slotCount;
      if (nextIsLab) {
        nextCount = 2;
        if (!getNextTimeSlot(nextTime)) {
          nextTime = TIME_SLOTS[TIME_SLOTS.length - 2] || TIME_SLOTS[0];
        }
      } else {
        nextCount = 1;
      }
      return {
        ...prev,
        isLab: nextIsLab,
        splitGroup: nextIsLab ? prev.splitGroup || 'I' : '',
        slotCount: nextCount,
        time: nextTime
      };
    });
  };

  const handleDurationChange = (nextCount) => {
    setSubmitConflictPrompt(null);
    setFormData((prev) => {
      let nextTime = prev.time;
      if (nextCount === 2 && !getNextTimeSlot(nextTime)) {
        nextTime = TIME_SLOTS[TIME_SLOTS.length - 2] || TIME_SLOTS[0];
      }
      return { ...prev, slotCount: nextCount, time: nextTime };
    });
  };

  const handleModeSwitch = (nextMode) => {
    setMode(nextMode);
    setSubmitConflictPrompt(null);
    setErrors({});
    if (nextMode === 'add') {
      setSelectedSourceIds([]);
      setSelectedSourceSummary('');
    }
  };

  const validate = () => {
    const errs = {};
    if (mode === 'shift' && selectedSourceIds.length === 0) {
      errs.source = 'Select the existing class you want to shift or update from Section 1.';
    }
    if (!effectiveSection) errs.section = 'Section is required';
    if (targetSlots.length === 0) errs.time = 'Time slot is required';
    if (formData.slotCount === 2 && targetSlots.length < 2) {
      errs.time = 'Select an earlier start slot that has a consecutive next slot for 3 hr labs.';
    }
    if (!formData.course.trim()) errs.course = 'Course code is required';
    if (!formData.faculty.trim()) errs.faculty = 'Faculty initials are required';
    if (!formData.room.trim()) errs.room = 'Room number is required';
    if (!formData.capacity || Number(formData.capacity) < 1) errs.capacity = 'Valid capacity is required';
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const resetFormAfterSuccess = () => {
    setSelectedSourceIds([]);
    setSelectedSourceSummary('');
    setSubmitConflictPrompt(null);
    setErrors({});
    setFormData((prev) => ({
      ...prev,
      day: 'Saturday',
      slotCount: 1,
      time: TIME_SLOTS[0],
      course: '',
      faculty: isTeacher ? userFacultyCode : '',
      room: '',
      capacity: '40',
      hasAC: true,
      hasProjector: true,
      isLab: false,
      splitGroup: '',
      note: ''
    }));
  };

  const buildPayload = (overrideType = null, overrideSourceIds = null, overrideSummary = null) => ({
    day: formData.day,
    section: effectiveSection,
    time: targetSlots[0],
    times: targetSlots,
    course: formData.course.trim().toUpperCase(),
    faculty: (isTeacher ? userFacultyCode : formData.faculty).trim().toUpperCase(),
    room: formData.room.trim(),
    capacity: Number(formData.capacity),
    hasAC: formData.hasAC,
    hasProjector: formData.hasProjector,
    isLab: formData.isLab,
    note: formData.note.trim(),
    requestType: overrideType || (mode === 'shift' ? 'shift' : 'add'),
    sourceRoutineIds: overrideSourceIds || (mode === 'shift' ? selectedSourceIds : []),
    conflictSummary: overrideSummary || (mode === 'shift' ? selectedSourceSummary : '')
  });

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSubmitConflictPrompt(null);
    if (!validate()) return;

    if (isTeacher && !userFacultyCode) {
      setToast({
        message: 'Set your Faculty Code in Dashboard or Profile before submitting routine requests.',
        type: 'error',
        id: Date.now()
      });
      return;
    }

    const payload = buildPayload();
    setIsSubmitting(true);

    try {
      if (isAdmin) {
        if (mode === 'shift') {
          const res = await routineAPI.shiftRoutineEntries(payload);
          const removeSet = new Set((res.removedIds || selectedSourceIds).map(String));
          const added = res.addedEntries || [];
          setRoutine((prev) => [...prev.filter((r) => !removeSet.has(String(r._id || ''))), ...added]);
          if (res.updatedRoomDetails) {
            setRoomDetails((prev) => ({
              ...prev,
              [res.updatedRoomDetails.room]: res.updatedRoomDetails.details
            }));
          }
          setToast({
            message: res.message || `Shifted ${payload.course} cleanly!`,
            type: 'success',
            id: Date.now()
          });
        } else {
          const res = await routineAPI.addRoutineEntry(payload);
          const added = res.addedEntries || (res.routineEntry ? [res.routineEntry] : [payload]);
          setRoutine((prev) => [...prev, ...added]);
          if (res.roomDetails) {
            setRoomDetails((prev) => ({ ...prev, [payload.room]: res.roomDetails }));
          }
          setToast({
            message: `Added ${payload.course} (${payload.day} ${targetSlots.join(' & ')}) to master routine!`,
            type: 'success',
            id: Date.now()
          });
        }
      } else {
        const res = await routineAPI.submitRoutineRequest(payload);
        if (res && res.request) {
          setMyRequests((prev) => [res.request, ...prev]);
        }
        setToast({
          message:
            mode === 'shift'
              ? 'Shift/Update request submitted for Admin review.'
              : 'Routine request submitted for Admin review.',
          type: 'success',
          id: Date.now()
        });
      }

      resetFormAfterSuccess();
    } catch (err) {
      const msg = err.message || 'Submission failed.';
      setToast({ message: msg, type: 'error', id: Date.now() });
      if (err.status === 409) {
        const serverConflicting = err.data?.conflict?.conflictingEntry || null;
        const clientList = liveConflict?.conflictingEntries || [];
        const entries =
          clientList.length > 0 ? clientList : serverConflicting ? [serverConflicting] : [];
        setSubmitConflictPrompt({
          message: msg,
          conflictingEntry: serverConflicting || entries[0] || null,
          conflictingEntries: entries
        });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const replacementEntries = useMemo(() => {
    const list =
      submitConflictPrompt?.conflictingEntries?.length > 0
        ? submitConflictPrompt.conflictingEntries
        : liveConflict?.conflictingEntries || [];
    return list.filter((e) => e && e._id);
  }, [submitConflictPrompt, liveConflict]);

  const handleRequestReplacement = async () => {
    if (replacementEntries.length === 0) return;

    const replaceIds = replacementEntries.map((e) => e._id);
    const summary = replacementEntries
      .map((c) => `Replacing ${c.course} (Sec ${c.section} • ${c.faculty} • ${c.day} ${c.time} • Rm ${c.room})`)
      .join(' + ');
    const payload = buildPayload('replace', replaceIds, summary);

    setIsSubmitting(true);
    try {
      if (isAdmin) {
        const res = await routineAPI.shiftRoutineEntries(payload);
        const removeSet = new Set((res.removedIds || replaceIds).map(String));
        const added = res.addedEntries || [];
        setRoutine((prev) => [...prev.filter((r) => !removeSet.has(String(r._id || ''))), ...added]);
        if (res.updatedRoomDetails) {
          setRoomDetails((prev) => ({
            ...prev,
            [res.updatedRoomDetails.room]: res.updatedRoomDetails.details
          }));
        }
        setToast({
          message: `Replaced conflicting slot(s) with ${payload.course}!`,
          type: 'success',
          id: Date.now()
        });
      } else {
        const res = await routineAPI.submitRoutineRequest(payload);
        if (res && res.request) {
          setMyRequests((prev) => [res.request, ...prev]);
        }
        setToast({
          message: 'Replacement request submitted for Admin review.',
          type: 'success',
          id: Date.now()
        });
      }
      resetFormAfterSuccess();
    } catch (err) {
      setToast({ message: err.message || 'Replacement request failed.', type: 'error', id: Date.now() });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (user && !isTeacher && !isAdmin) {
    return (
      <div className="card-panel">
        <div style={{ marginBottom: '1.75rem' }}>
          <h3 style={{ margin: 0 }}>Update Routine</h3>
          <p className="form-description" style={{ margin: '0.25rem 0 0' }}>This feature is reserved for teachers and admins only.</p>
        </div>
        <div className="empty-state" style={{ padding: '2.5rem 2rem' }}>
          <h4 style={{ margin: '0 0 0.5rem', color: 'var(--text-main)', fontWeight: 800, fontSize: '1.25rem' }}>Access Denied</h4>
          <p style={{ margin: 0, fontSize: '0.95rem', maxWidth: '320px', lineHeight: 1.6 }}>Sign in with a teacher or admin account to access this feature.</p>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.75rem' }}>
      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          onClose={() => setToast(null)}
        />
      )}

      {/* Mode Switcher Tabs: Add Class vs Replace / Update / Shift Existing Class */}
      <div className="tabs" role="tablist" aria-label="Routine update action">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'add'}
          className={mode === 'add' ? 'active' : ''}
          onClick={() => handleModeSwitch('add')}
        >
          Add Class
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'shift'}
          className={mode === 'shift' ? 'active' : ''}
          onClick={() => handleModeSwitch('shift')}
        >
          Replace / Update / Shift Existing Class
        </button>
      </div>

      {isTeacher && !userFacultyCode && (
        <div className="routine-conflict-alert" role="alert">
          <strong>Faculty Code Required</strong>
          <p style={{ margin: '0.35rem 0 0' }}>
            Please configure your Faculty Initials in Dashboard or Profile first. Teachers can only submit routine requests using their own initials.
          </p>
        </div>
      )}

      <div className="card-panel">
        <div style={{ marginBottom: '1.5rem' }}>
          <h3 style={{ margin: 0 }}>
            {mode === 'add'
              ? isAdmin
                ? 'Add Class to Master Routine'
                : 'Add Class (Submit for Admin Review)'
              : isAdmin
              ? 'Replace / Update / Shift Existing Class'
              : 'Request Class Shift / Replacement'}
          </h3>
          <p className="form-description" style={{ margin: '0.25rem 0 0' }}>
            {mode === 'add'
              ? isAdmin
                ? 'Add a theory or lab class directly to the master schedule.'
                : 'Submit a new class slot using your faculty initials for Admin approval.'
              : isAdmin
              ? 'Move or update any existing class cleanly without leaving duplicate old slots behind.'
              : 'Select one of your existing scheduled classes and choose the new target slot for Admin review.'}
          </p>
        </div>

        {/* SHIFT MODE — SECTION 1: Which class you want to shift */}
        {mode === 'shift' && (
          <div className="routine-shift-picker">
            <div className="routine-shift-header">
              <div>
                <p className="routine-section-title" style={{ margin: 0 }}>
                  1. Which class do you want to shift or update?
                </p>
                <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  {isTeacher
                    ? `Showing scheduled classes for Faculty ${userFacultyCode || '—'}. Paired 3 hr labs are bundled together.`
                    : 'Click any existing class (paired 3 hr lab slots are grouped automatically).'}
                </p>
              </div>
              <input
                type="text"
                className="styled-input"
                placeholder="Search course, day, section, room..."
                value={shiftSearch}
                onChange={(e) => setShiftSearch(e.target.value)}
                style={{ maxWidth: '280px', fontSize: '0.85rem' }}
              />
            </div>

            {errors.source && <span className="field-error">{errors.source}</span>}

            {filteredShiftGroups.length === 0 ? (
              <div className="empty-state" style={{ padding: '1.5rem' }}>
                <p style={{ margin: 0 }}>
                  {isTeacher && !userFacultyCode
                    ? 'Set your Faculty Code to view your assigned classes.'
                    : 'No matching scheduled classes found.'}
                </p>
              </div>
            ) : (
              <div className="routine-shift-list">
                {filteredShiftGroups.map((g) => {
                  const isSelected = selectedSourceIds.join('_') === g.ids.join('_');
                  return (
                    <button
                      type="button"
                      key={g.key}
                      onClick={() => applyClassGroupToForm(g)}
                      className={`routine-shift-option ${isSelected ? 'selected' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <strong>
                          {g.course}{' '}
                          <span className="user-chip badge-primary" style={{ marginLeft: '0.35rem', fontSize: '0.72rem' }}>
                            Sec {g.section}
                          </span>
                          <span className="user-chip badge-neutral" style={{ marginLeft: '0.35rem', fontSize: '0.72rem' }}>
                            {g.isLab ? 'Lab' : 'Theory'}
                          </span>
                        </strong>
                        <span className="routine-room-badge">Room {g.room}</span>
                      </div>
                      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                        {g.day} • {g.slots.join(' & ')} • Faculty {g.faculty}
                        {g.slots.length > 1 ? ' (2 slots / 3 hr)' : ' (1 slot / 1 hr 20 mins)'}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {selectedSourceSummary && (
              <div className="routine-moving-from">
                <strong>Selected Class to Shift:</strong> {selectedSourceSummary}
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="routine-form">
          <div className="routine-section">
            <p className="routine-section-title" style={{ margin: 0 }}>
              {mode === 'shift' ? '2. To which slot do you want to shift / update?' : 'Schedule Details'}
            </p>

            {/* Class Format & Duration */}
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="classType">Class Type</label>
                <select
                  id="classType"
                  value={formData.isLab ? 'lab' : 'theory'}
                  disabled={isSubmitting}
                  onChange={(e) => handleClassTypeChange(e.target.value === 'lab')}
                >
                  <option value="theory">Theory (Full Section)</option>
                  <option value="lab">Lab (Split Group / Lab Block)</option>
                </select>
              </div>
              <div className="form-group">
                <label htmlFor="slotCount">Slot Duration</label>
                <select
                  id="slotCount"
                  value={formData.slotCount}
                  disabled={isSubmitting}
                  onChange={(e) => handleDurationChange(Number(e.target.value))}
                >
                  <option value={1}>1 Slot (1 hr 20 mins)</option>
                  <option value={2}>2 Slots (3 hr Lab Block)</option>
                </select>
              </div>
            </div>

            {/* Day & Time Slot */}
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="day">Day</label>
                <select
                  id="day"
                  value={formData.day}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    setFormData({ ...formData, day: e.target.value });
                  }}
                >
                  {ACADEMIC_DAYS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label htmlFor="time">
                  {formData.slotCount === 2 ? 'Starting Time Slot (2 Consecutive Slots)' : 'Time Slot'}
                </label>
                <select
                  id="time"
                  value={formData.time}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    setFormData({ ...formData, time: e.target.value });
                  }}
                >
                  {TIME_SLOTS.map((slot, idx) => {
                    const cantPair = formData.slotCount === 2 && idx === TIME_SLOTS.length - 1;
                    return (
                      <option key={slot} value={slot} disabled={cantPair}>
                        {formData.slotCount === 2 && !cantPair
                          ? `${slot} + ${TIME_SLOTS[idx + 1]}`
                          : slot}
                      </option>
                    );
                  })}
                </select>
                {formData.slotCount === 2 && targetSlots.length === 2 && (
                  <span style={{ fontSize: '0.78rem', color: 'var(--primary-text)', marginTop: '0.3rem' }}>
                    Covers 3 hr block: {targetSlots[0]} &amp; {targetSlots[1]}
                  </span>
                )}
                {errors.time && <span className="field-error">{errors.time}</span>}
              </div>
            </div>

            {/* Section Selector + Split Group Selector */}
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="baseSection">Section</label>
                <select
                  id="baseSection"
                  value={formData.baseSection}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    setFormData({ ...formData, baseSection: e.target.value });
                  }}
                >
                  {distinctBaseSections.map((sec) => (
                    <option key={sec} value={sec}>Sec {sec}</option>
                  ))}
                  <option value="__CUSTOM__">Custom Section...</option>
                </select>
                {formData.baseSection === '__CUSTOM__' && (
                  <input
                    type="text"
                    placeholder="e.g. 5B, 6A"
                    disabled={isSubmitting}
                    value={formData.customSection}
                    onChange={(e) => setFormData({ ...formData, customSection: e.target.value.toUpperCase() })}
                    style={{ marginTop: '0.5rem' }}
                  />
                )}
                {errors.section && <span className="field-error">{errors.section}</span>}
              </div>

              <div className="form-group">
                <label htmlFor="splitGroup">Split Group</label>
                <select
                  id="splitGroup"
                  value={formData.isLab ? formData.splitGroup : ''}
                  disabled={isSubmitting || !formData.isLab}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    setFormData({ ...formData, splitGroup: e.target.value });
                  }}
                >
                  {!formData.isLab ? (
                    <option value="">Full Section — Theory ({resolvedBaseSection || '—'})</option>
                  ) : (
                    <>
                      <option value="I">Group I — {resolvedBaseSection || 'Sec'} - I</option>
                      <option value="II">Group II — {resolvedBaseSection || 'Sec'} - II</option>
                      <option value="">Combined Full Section — {resolvedBaseSection || 'Sec'}</option>
                    </>
                  )}
                </select>
                {effectiveSection && (
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                    Scheduled as Section: <strong>{effectiveSection}</strong>
                  </span>
                )}
              </div>
            </div>

            {/* Course & Faculty Initials */}
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="course">Course Code</label>
                <input
                  id="course"
                  type="text"
                  placeholder="e.g. CSE 3102"
                  required
                  disabled={isSubmitting}
                  value={formData.course}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    setFormData({ ...formData, course: e.target.value.toUpperCase() });
                  }}
                />
                {errors.course && <span className="field-error">{errors.course}</span>}
              </div>

              <div className="form-group">
                <label htmlFor="faculty">
                  Faculty Initials {isTeacher && <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>(Your Initials)</span>}
                </label>
                <input
                  id="faculty"
                  type="text"
                  placeholder="e.g. AM, SDS, MMK"
                  required
                  disabled={isSubmitting || isTeacher}
                  value={formData.faculty}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    setFormData({ ...formData, faculty: e.target.value.toUpperCase() });
                  }}
                />
                {errors.faculty && <span className="field-error">{errors.faculty}</span>}
              </div>
            </div>
          </div>

          {/* Duplicate-course warning in Add mode to prevent leaving old Tuesday slots behind */}
          {mode === 'add' && existingSameCourseGroups.length > 0 && (
            <div className="routine-info-banner">
              <div>
                <strong>{formData.course} ({effectiveSection}) already exists in the routine:</strong>
                <div style={{ fontSize: '0.84rem', marginTop: '0.25rem' }}>
                  {existingSameCourseGroups[0].day} ({existingSameCourseGroups[0].slots.join(' & ')}) • Room {existingSameCourseGroups[0].room}
                </div>
              </div>
              <button
                type="button"
                className="secondary-btn small-btn"
                onClick={() => {
                  const target = existingSameCourseGroups[0];
                  const nextDay = formData.day;
                  const nextTime = formData.time;
                  const nextRoom = formData.room;
                  const nextCount = formData.slotCount;
                  setMode('shift');
                  applyClassGroupToForm(target);
                  setFormData((prev) => ({
                    ...prev,
                    day: nextDay,
                    time: nextTime,
                    slotCount: nextCount,
                    ...(nextRoom ? { room: nextRoom } : {})
                  }));
                }}
              >
                Shift Existing Class Instead
              </button>
            </div>
          )}

          <div className="routine-section">
            <p className="routine-section-title" style={{ margin: 0 }}>Room Information</p>
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="room">Room Number</label>
                <input
                  id="room"
                  type="text"
                  list="known-rooms-list"
                  placeholder="e.g. 1500, UB-110"
                  required
                  disabled={isSubmitting}
                  value={formData.room}
                  onChange={(e) => {
                    setSubmitConflictPrompt(null);
                    const val = e.target.value;
                    const meta = roomDetails?.[val];
                    setFormData((prev) => ({
                      ...prev,
                      room: val,
                      ...(meta
                        ? {
                            capacity: String(meta.capacity || 40),
                            hasAC: Boolean(meta.ac),
                            hasProjector: Boolean(meta.projector)
                          }
                        : {})
                    }));
                  }}
                />
                <datalist id="known-rooms-list">
                  {knownRooms.map((r) => (
                    <option key={r} value={r} />
                  ))}
                </datalist>
                {errors.room && <span className="field-error">{errors.room}</span>}
              </div>
              <div className="form-group">
                <label htmlFor="capacity">Room Capacity</label>
                <input
                  id="capacity"
                  type="number"
                  placeholder="e.g. 40"
                  required
                  min="1"
                  disabled={isSubmitting}
                  value={formData.capacity}
                  onChange={(e) => setFormData({ ...formData, capacity: e.target.value })}
                />
                {errors.capacity && <span className="field-error">{errors.capacity}</span>}
              </div>
            </div>

            <div className="form-group checkbox-group">
              <label>
                <input
                  type="checkbox"
                  disabled={isSubmitting}
                  checked={formData.hasAC}
                  onChange={(e) => setFormData({ ...formData, hasAC: e.target.checked })}
                /> Has AC
              </label>
              <label>
                <input
                  type="checkbox"
                  disabled={isSubmitting}
                  checked={formData.hasProjector}
                  onChange={(e) => setFormData({ ...formData, hasProjector: e.target.checked })}
                /> Has Projector
              </label>
            </div>

            {!isAdmin && (
              <div className="form-group" style={{ marginTop: '0.75rem' }}>
                <label htmlFor="note">Reason / Note for Admin (Optional)</label>
                <input
                  id="note"
                  type="text"
                  placeholder="e.g. Shifting Tuesday lab to Saturday, makeup session..."
                  disabled={isSubmitting}
                  value={formData.note}
                  onChange={(e) => setFormData({ ...formData, note: e.target.value })}
                />
              </div>
            )}
          </div>

          {/* Conflict Alert & Recovery Prompt (shown after 409 denial OR live slot conflict) */}
          {(submitConflictPrompt || liveConflict) && (
            <div className="routine-conflict-alert" role="alert">
              <div style={{ fontWeight: 700, marginBottom: '0.35rem' }}>
                {submitConflictPrompt
                  ? "There's a conflict — would you like to shift or replace the existing class?"
                  : 'Schedule Conflict Detected at Target Slot'}
              </div>
              <p style={{ margin: '0 0 0.75rem', fontSize: '0.88rem' }}>
                {(submitConflictPrompt || liveConflict).message}
              </p>

              <div className="routine-conflict-actions">
                {replacementEntries.length > 0 && (
                  <button
                    type="button"
                    className="primary-btn small-btn"
                    disabled={isSubmitting}
                    onClick={handleRequestReplacement}
                  >
                    {isAdmin
                      ? 'Replace Conflicting Class Now'
                      : 'Request to Replace Existing Class'}
                  </button>
                )}
                {mode === 'add' && (
                  <button
                    type="button"
                    className="secondary-btn small-btn"
                    disabled={isSubmitting}
                    onClick={() => handleModeSwitch('shift')}
                  >
                    Shift / Update Existing Class
                  </button>
                )}
              </div>

              {freeSuggestions.rooms.length > 0 && (
                <div className="routine-suggestion-row">
                  <span>Available Free Rooms ({formData.day}):</span>
                  {freeSuggestions.rooms.map((rm) => (
                    <button
                      type="button"
                      key={rm}
                      className="routine-suggestion-chip"
                      onClick={() => {
                        setSubmitConflictPrompt(null);
                        setFormData((prev) => ({ ...prev, room: rm }));
                      }}
                    >
                      Room {rm}
                    </button>
                  ))}
                </div>
              )}

              {freeSuggestions.slots.length > 0 && (
                <div className="routine-suggestion-row">
                  <span>Free Slots ({formData.day}):</span>
                  {freeSuggestions.slots.map((sl) => (
                    <button
                      type="button"
                      key={sl}
                      className="routine-suggestion-chip"
                      onClick={() => {
                        setSubmitConflictPrompt(null);
                        setFormData((prev) => ({ ...prev, time: sl }));
                      }}
                    >
                      {sl}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="submit"
            className="primary-btn"
            disabled={isSubmitting || (isTeacher && !userFacultyCode)}
            style={{ width: '100%', justifyContent: 'center', marginTop: '0.5rem', padding: '0.95rem' }}
          >
            {isSubmitting
              ? 'Submitting...'
              : mode === 'shift'
              ? isAdmin
                ? 'Shift / Update Master Routine'
                : 'Submit Shift / Update Request for Admin Review'
              : isAdmin
              ? 'Add Directly to Master Routine'
              : 'Submit Routine Request for Admin Review'}
          </button>
        </form>
      </div>

      {/* Teacher's Submitted Requests Tracker */}
      {isTeacher && (
        <div className="card-panel">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700 }}>My Routine Review Submissions</h3>
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                Track approval status from the Administration
              </p>
            </div>
            <span className="user-chip">{myRequests.length} total</span>
          </div>

          {isLoadingRequests ? (
            <div style={{ padding: '1.5rem', textAlign: 'center' }}><div className="spinner"></div></div>
          ) : myRequests.length === 0 ? (
            <div className="empty-state" style={{ padding: '2rem' }}>
              <p>You haven&rsquo;t submitted any routine requests yet.</p>
            </div>
          ) : (
            <div className="routine-table-wrapper">
              <table className="routine-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Day &amp; Time</th>
                    <th>Section</th>
                    <th>Course</th>
                    <th>Room</th>
                    <th>Status</th>
                    <th>Details / Note</th>
                  </tr>
                </thead>
                <tbody>
                  {myRequests.map((req) => (
                    <tr key={req._id}>
                      <td>
                        <span className={`user-chip ${req.requestType === 'replace' ? 'badge-danger' : req.requestType === 'shift' ? 'badge-warning' : 'badge-neutral'}`}>
                          {(req.requestType || 'add').toUpperCase()}
                        </span>
                      </td>
                      <td>
                        <strong>{req.day}</strong>
                        <span style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                          {Array.isArray(req.targetSlots) && req.targetSlots.length > 0 ? req.targetSlots.join(' & ') : req.time}
                        </span>
                      </td>
                      <td>
                        <span className="user-chip badge-primary">{req.section}</span>
                      </td>
                      <td>
                        <code>{req.course}</code>
                        <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                          {req.isLab ? 'Lab' : 'Theory'}
                        </span>
                      </td>
                      <td><span className="routine-room-badge">{req.room}</span></td>
                      <td>
                        <span
                          className={`user-chip ${
                            req.status === 'Approved'
                              ? 'badge-success'
                              : req.status === 'Rejected'
                              ? 'badge-danger'
                              : 'badge-warning'
                          }`}
                        >
                          {req.status}
                        </span>
                      </td>
                      <td style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                        {req.conflictSummary && (
                          <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>
                            {req.conflictSummary}
                          </div>
                        )}
                        {req.reviewNote || req.note || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
