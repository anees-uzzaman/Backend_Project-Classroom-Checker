/**
 * Shared conflict detection, section/room normalization, and audit utilities
 * for routine management routes and verification tests.
 */

function normalizeRoomKey(room) {
  return String(room || '').trim().toUpperCase().replace(/[\s-]+/g, '');
}

function normalizeSectionName(sec) {
  const clean = String(sec || '').trim().toUpperCase();
  const m = clean.match(/^(.+?)\s*-\s*(I|II)$/i);
  if (m) {
    return `${m[1].trim()} - ${m[2].toUpperCase()}`;
  }
  return clean;
}

function getBaseSection(sec) {
  return normalizeSectionName(sec).split('-')[0].trim();
}

function canonicalSectionByType(section, isLab) {
  const norm = normalizeSectionName(section);
  if (!isLab) {
    // Theory courses apply to the whole base section (e.g. "5B")
    return getBaseSection(norm);
  }
  return norm;
}

/**
 * Checks whether two routine sections overlap in time.
 * Full sections (e.g. "5B") overlap both split groups ("5B - I", "5B - II"),
 * whereas "5B - I" and "5B - II" are disjoint lab groups and do not conflict.
 */
function sectionsOverlap(secA, secB) {
  const a = normalizeSectionName(secA);
  const b = normalizeSectionName(secB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (getBaseSection(a) !== getBaseSection(b)) return false;
  return !a.includes('-') || !b.includes('-');
}

/**
 * Evaluates a list of existing routine entries at a single (day, time) for conflicts
 * with a proposed entry, optionally ignoring specific Routine IDs (for shift/replace).
 */
function findSlotConflict(slotEntries, { day, time, section, faculty, room, excludeIds = [] }) {
  const excludeSet = new Set((excludeIds || []).map((id) => String(id)));
  const cleanRoom = String(room || '').trim();
  const roomKey = normalizeRoomKey(cleanRoom);
  const cleanFaculty = String(faculty || '').trim().toUpperCase();
  const normSection = normalizeSectionName(section);

  const candidates = (slotEntries || []).filter((entry) => {
    if (!entry) return false;
    if (entry._id && excludeSet.has(String(entry._id))) return false;
    if (day && entry.day !== day) return false;
    if (time && entry.time !== time) return false;
    return true;
  });

  if (!/^(online|tba)$/i.test(cleanRoom)) {
    const roomConflict = candidates.find(
      (entry) => !/^(online|tba)$/i.test(entry.room || '') && normalizeRoomKey(entry.room) === roomKey
    );
    if (roomConflict) {
      return {
        type: 'room',
        message: `Room ${cleanRoom} is already occupied by ${roomConflict.course} (Section ${roomConflict.section}) on ${day} at ${time}.`,
        conflictingEntry: roomConflict
      };
    }
  }

  const sectionConflict = candidates.find((entry) => sectionsOverlap(entry.section, normSection));
  if (sectionConflict) {
    return {
      type: 'section',
      message: `Section ${normSection} conflicts with ${sectionConflict.course} (${sectionConflict.section}) on ${day} at ${time}.`,
      conflictingEntry: sectionConflict
    };
  }

  if (!/^(tba|extra)$/i.test(cleanFaculty)) {
    const facultyConflict = candidates.find(
      (entry) => String(entry.faculty || '').trim().toUpperCase() === cleanFaculty
    );
    if (facultyConflict) {
      return {
        type: 'faculty',
        message: `Faculty ${cleanFaculty} is already teaching ${facultyConflict.course} (Section ${facultyConflict.section}) on ${day} at ${time}.`,
        conflictingEntry: facultyConflict
      };
    }
  }

  return null;
}

/**
 * Checks whether a lab course for the same overlapping section already exists on another day.
 */
function findDuplicateLabConflict(allEntries, { day, course, section, isLab, excludeIds = [] }) {
  if (!isLab || !course || !section) return null;
  const excludeSet = new Set((excludeIds || []).map((id) => String(id)));
  const cleanCourse = String(course || '').trim().toUpperCase();
  const normSection = normalizeSectionName(section);

  const matches = (allEntries || []).filter((entry) => {
    if (!entry) return false;
    if (entry._id && excludeSet.has(String(entry._id))) return false;
    if (String(entry.course || '').trim().toUpperCase() !== cleanCourse) return false;
    if (entry.day === day) return false;
    const entryIsLab = Boolean(entry.isLab || String(entry.section || '').includes('-'));
    if (!entryIsLab) return false;
    return sectionsOverlap(entry.section, normSection);
  });

  if (matches.length === 0) return null;
  const first = matches[0];
  return {
    type: 'duplicate_lab',
    message: `${cleanCourse} (Lab) for Section ${normSection} is already scheduled on ${first.day} (${first.time}, Room ${first.room}). Shift or replace the existing lab instead of adding a duplicate.`,
    conflictingEntry: first,
    conflictingEntries: matches
  };
}

/**
 * Audits all routine entries for exact duplicates, slot collisions,
 * and multi-day duplicate lab/course clusters (such as shifted classes left behind).
 */
function auditRoutineEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const exactSeen = new Map();
  const exactDuplicates = [];

  for (const item of list) {
    const key = [
      String(item.day || '').trim().toLowerCase(),
      String(item.time || '').trim().toLowerCase(),
      normalizeSectionName(item.section),
      String(item.course || '').trim().toUpperCase(),
      String(item.faculty || '').trim().toUpperCase(),
      normalizeRoomKey(item.room)
    ].join('|');

    if (exactSeen.has(key)) {
      exactDuplicates.push({
        duplicate: item,
        kept: exactSeen.get(key)
      });
    } else {
      exactSeen.set(key, item);
    }
  }

  const slotCollisions = [];
  const bySlot = new Map();
  for (const item of list) {
    const slotKey = `${item.day}||${item.time}`;
    if (!bySlot.has(slotKey)) bySlot.set(slotKey, []);
    bySlot.get(slotKey).push(item);
  }

  for (const [, slotItems] of bySlot.entries()) {
    for (let i = 0; i < slotItems.length; i++) {
      for (let j = i + 1; j < slotItems.length; j++) {
        const a = slotItems[i];
        const b = slotItems[j];
        const reasons = [];

        if (
          !/^(online|tba)$/i.test(a.room || '') &&
          !/^(online|tba)$/i.test(b.room || '') &&
          normalizeRoomKey(a.room) === normalizeRoomKey(b.room)
        ) {
          reasons.push(`Same Room (${a.room})`);
        }
        if (sectionsOverlap(a.section, b.section)) {
          reasons.push(`Overlapping Section (${a.section} vs ${b.section})`);
        }
        if (
          !/^(tba|extra)$/i.test(a.faculty || '') &&
          String(a.faculty || '').trim().toUpperCase() === String(b.faculty || '').trim().toUpperCase()
        ) {
          reasons.push(`Same Faculty (${a.faculty})`);
        }

        if (reasons.length > 0) {
          slotCollisions.push({
            day: a.day,
            time: a.time,
            reasons,
            entries: [a, b]
          });
        }
      }
    }
  }

  // Detect same course + faculty + section/group spread across multiple days when >2 total slots (typical shifted lab)
  const courseClusters = [];
  const byCourseGroup = new Map();
  for (const item of list) {
    const key = [
      String(item.faculty || '').trim().toUpperCase(),
      String(item.course || '').trim().toUpperCase(),
      normalizeSectionName(item.section)
    ].join('|');
    if (!byCourseGroup.has(key)) byCourseGroup.set(key, []);
    byCourseGroup.get(key).push(item);
  }

  for (const [, cluster] of byCourseGroup.entries()) {
    const uniqueDays = Array.from(new Set(cluster.map((c) => c.day)));
    const looksLab = cluster.some((c) => c.isLab || String(c.section || '').includes('-'));
    if (cluster.length > 2 || (looksLab && uniqueDays.length > 1)) {
      courseClusters.push({
        course: cluster[0].course,
        faculty: cluster[0].faculty,
        section: cluster[0].section,
        slotCount: cluster.length,
        days: uniqueDays,
        entries: cluster
      });
    }
  }

  return {
    exactDuplicates,
    slotCollisions,
    courseClusters
  };
}

module.exports = {
  normalizeRoomKey,
  normalizeSectionName,
  getBaseSection,
  canonicalSectionByType,
  sectionsOverlap,
  findSlotConflict,
  findDuplicateLabConflict,
  auditRoutineEntries
};
