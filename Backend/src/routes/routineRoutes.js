const express = require('express');
const multer = require('multer');
const Routine = require('../../models/Routine');
const RoutineRequest = require('../../models/RoutineRequest');
const RoomDetail = require('../../models/RoomDetail');
const { authenticateToken, requireTeacher, requireAdmin } = require('../middleware/auth');
const { parseRoutineFromExcel } = require('../utils/routineParser');
const {
  normalizeRoomKey,
  normalizeSectionName,
  canonicalSectionByType,
  sectionsOverlap,
  findSlotConflict,
  findDuplicateLabConflict,
  auditRoutineEntries
} = require('../utils/routineConflicts');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB limit
});

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function upsertRoomDetailsMap(roomDetails, fallbackEntries = []) {
  if (roomDetails && typeof roomDetails === 'object' && Object.keys(roomDetails).length > 0) {
    for (const [roomName, details] of Object.entries(roomDetails)) {
      if (!roomName || /^tba$/i.test(roomName)) continue;
      await RoomDetail.findOneAndUpdate(
        { room: roomName },
        {
          room: roomName,
          capacity: Number(details.capacity) || 40,
          ac: details.ac !== undefined ? Boolean(details.ac) : true,
          projector: details.projector !== undefined ? Boolean(details.projector) : true,
          lab: Boolean(details.lab)
        },
        { upsert: true, new: true }
      );
    }
    return;
  }

  // Fallback: auto-discover rooms from parsed routine entries
  const uniqueRooms = [...new Set(fallbackEntries.map(e => e.room).filter(r => r && !/^tba$/i.test(r)))];
  for (const r of uniqueRooms) {
    const isOnline = /^online$/i.test(r);
    await RoomDetail.findOneAndUpdate(
      { room: r },
      {
        $setOnInsert: {
          room: r,
          capacity: isOnline ? 1000 : 40,
          ac: !isOnline,
          projector: !isOnline,
          lab: /L$/i.test(r)
        }
      },
      { upsert: true }
    );
  }
}

// GET /api/routine - Supports optional query filters: ?section=5B&faculty=SDS&day=Saturday
router.get('/', async (req, res) => {
  try {
    const filter = {};
    if (req.query.section) {
      const sec = req.query.section.trim().toUpperCase();
      if (!sec.includes('-')) {
        // Base section like "5B" matches "5B", "5B - I", and "5B - II"
        filter.section = { $regex: new RegExp(`^${escapeRegex(sec)}(\\s*-\\s*(I|II))?$`, 'i') };
      } else {
        // Specific group like "5B - I" matches itself and shared theory "5B"
        const base = sec.split('-')[0].trim();
        filter.section = { $in: [sec, base] };
      }
    }
    if (req.query.faculty) {
      filter.faculty = req.query.faculty.trim().toUpperCase();
    }
    if (req.query.day) {
      filter.day = req.query.day.trim();
    }
    if (req.query.room) {
      filter.room = req.query.room.trim();
    }

    const routine = await Routine.find(filter).sort({ day: 1, time: 1, section: 1 });
    res.status(200).json({ routine });
  } catch (error) {
    res.status(500).json({ message: 'Server error fetching routine.' });
  }
});

// GET /api/routine/meta - Returns available sections, faculties, and days for filters
router.get('/meta', async (req, res) => {
  try {
    const sections = await Routine.distinct('section');
    const faculties = await Routine.distinct('faculty');
    const rooms = await Routine.distinct('room');
    const days = ['Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'];

    res.status(200).json({
      sections: sections.filter(Boolean).sort(),
      faculties: faculties.filter(Boolean).sort(),
      rooms: rooms.filter(Boolean).sort(),
      days
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error fetching routine metadata.' });
  }
});

// POST /api/routine/upload-file - Upload and parse Excel (.xlsx, .xls, .csv) or PDF (.pdf)
router.post('/upload-file', authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded. Please provide an Excel (.xlsx, .xls, .csv) file.' });
    }

    const filename = req.file.originalname.toLowerCase();
    const mode = req.body.mode || 'replace'; // 'replace' or 'append'
    const dryRun = req.body.dryRun === 'true' || req.body.dryRun === true;

    let parsedEntries = [];
    let parsedRoomDetails = {};
    let facultyNames = {};

    if (filename.endsWith('.xlsx') || filename.endsWith('.xls') || filename.endsWith('.csv')) {
      const parsed = parseRoutineFromExcel(req.file.buffer);
      parsedEntries = parsed.entries;
      parsedRoomDetails = parsed.roomDetails;
      facultyNames = parsed.facultyNames;
    } else {
      return res.status(400).json({
        message: 'Unsupported file format. Please upload an Excel (.xlsx, .xls, .csv) file.'
      });
    }

    if (parsedEntries.length === 0) {
      return res.status(422).json({
        message: 'Could not extract valid routine entries. Ensure your spreadsheet has a Routine matrix or Day, Section, Time, Course, Faculty, and Room columns.'
      });
    }

    if (dryRun) {
      return res.status(200).json({
        message: `Parsed ${parsedEntries.length} routine entries from ${req.file.originalname}`,
        count: parsedEntries.length,
        entries: parsedEntries,
        roomDetails: parsedRoomDetails,
        facultyNames
      });
    }

    if (mode === 'replace') {
      await Routine.deleteMany({});
    }

    await Routine.insertMany(parsedEntries);
    await upsertRoomDetailsMap(parsedRoomDetails, parsedEntries);

    res.status(200).json({
      message: `Routine updated successfully! ${parsedEntries.length} classes loaded (${mode === 'replace' ? 'Master schedule replaced' : 'Appended to schedule'}).`,
      count: parsedEntries.length,
      mode,
      sample: parsedEntries.slice(0, 5),
      roomDetails: parsedRoomDetails
    });
  } catch (error) {
    res.status(500).json({ message: `Failed to process routine file: ${error.message}` });
  }
});

// POST /api/routine/batch-update - Direct batch save of routine items from preview
router.post('/batch-update', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { routines, roomDetails, mode = 'replace' } = req.body;
    if (!Array.isArray(routines) || routines.length === 0) {
      return res.status(400).json({ message: 'Valid routine array required.' });
    }

    if (mode === 'replace') {
      await Routine.deleteMany({});
    }

    await Routine.insertMany(routines);
    await upsertRoomDetailsMap(roomDetails, routines);

    res.status(200).json({
      message: `Batch update complete. ${routines.length} classes successfully registered.`,
      count: routines.length
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error during batch update.' });
  }
});

function resolveTargetSlots(time, times) {
  const raw = Array.isArray(times) && times.length > 0 ? times : [time];
  return Array.from(new Set(raw.map((s) => String(s || '').trim()).filter(Boolean)));
}

async function upsertSingleRoomDetail({ room, capacity, hasAC, hasProjector, isLab }) {
  if (capacity === undefined || /^(online|tba)$/i.test(room)) return null;
  const roomDoc = await RoomDetail.findOneAndUpdate(
    { room },
    {
      room,
      capacity: Number(capacity) || 40,
      ac: hasAC !== undefined ? Boolean(hasAC) : true,
      projector: hasProjector !== undefined ? Boolean(hasProjector) : true,
      lab: Boolean(isLab)
    },
    { upsert: true, new: true }
  );
  return {
    room: roomDoc.room,
    details: {
      capacity: roomDoc.capacity,
      ac: roomDoc.ac,
      projector: roomDoc.projector,
      lab: roomDoc.lab
    }
  };
}

async function checkMultiSlotConflicts({ day, slots, section, faculty, room, course, isLab, excludeIds = [] }) {
  const slotEntries = await Routine.find({ day, time: { $in: slots } });
  for (const slotTime of slots) {
    const conflict = findSlotConflict(slotEntries, {
      day,
      time: slotTime,
      section,
      faculty,
      room,
      excludeIds
    });
    if (conflict) return conflict;
  }

  if (isLab && course) {
    const sameCourseEntries = await Routine.find({ course: String(course).trim().toUpperCase() });
    const dupLab = findDuplicateLabConflict(sameCourseEntries, {
      day,
      course,
      section,
      isLab,
      excludeIds
    });
    if (dupLab) return dupLab;
  }

  return null;
}

async function checkPendingRequestOverlap({ day, slots, section, room, faculty }) {
  const pendingList = await RoutineRequest.find({ status: 'Pending', day });
  const targetRoomKey = normalizeRoomKey(room);
  const isPhysicalRoom = !/^(online|tba)$/i.test(room);
  const cleanFaculty = String(faculty || '').trim().toUpperCase();
  const isNamedFaculty = cleanFaculty && !/^(tba|extra)$/i.test(cleanFaculty);

  for (const pending of pendingList) {
    const pendingSlots =
      Array.isArray(pending.targetSlots) && pending.targetSlots.length > 0
        ? pending.targetSlots
        : [pending.time];
    const sharesTime = slots.some((s) => pendingSlots.includes(s));
    if (!sharesTime) continue;

    const sameSection = sectionsOverlap(pending.section, section);
    const sameRoom =
      isPhysicalRoom &&
      !/^(online|tba)$/i.test(pending.room || '') &&
      normalizeRoomKey(pending.room) === targetRoomKey;
    const sameFaculty =
      isNamedFaculty && String(pending.faculty || '').trim().toUpperCase() === cleanFaculty;

    if (sameSection || sameRoom || sameFaculty) {
      return pending;
    }
  }
  return null;
}

// GET /api/routine/requests - Admin sees all requests; Teacher sees own requests
router.get('/requests', authenticateToken, requireTeacher, async (req, res) => {
  try {
    const filter = req.user.designation === 'Admin' ? {} : { requestedBy: req.user.userId };
    const requests = await RoutineRequest.find(filter).sort({ createdAt: -1 });
    res.status(200).json({ requests });
  } catch (error) {
    res.status(500).json({ message: 'Server error fetching routine requests.' });
  }
});

// POST /api/routine/requests - Teacher submits a routine add, shift, or replace request for admin approval
router.post('/requests', authenticateToken, requireTeacher, async (req, res) => {
  try {
    const {
      day,
      section,
      time,
      times,
      course,
      faculty,
      facultyName,
      room,
      capacity,
      hasAC,
      hasProjector,
      isLab,
      note,
      requestType = 'add',
      sourceRoutineIds = [],
      conflictSummary = ''
    } = req.body;

    const slots = resolveTargetSlots(time, times);
    if (!day || !section || slots.length === 0 || !course || !faculty || !room) {
      return res.status(400).json({ message: 'All routine fields are required.' });
    }

    const cleanType = ['add', 'shift', 'replace'].includes(requestType) ? requestType : 'add';
    const cleanDay = day.trim();
    const cleanIsLab = Boolean(isLab);
    const cleanSection = canonicalSectionByType(section, cleanIsLab);
    const cleanCourse = course.trim().toUpperCase();
    const cleanFaculty = faculty.trim().toUpperCase();
    const cleanRoom = room.trim();

    if (req.user.designation === 'Teacher') {
      const userCode = String(req.user.facultyCode || '').trim().toUpperCase();
      if (!userCode) {
        return res.status(400).json({
          message: 'Please set your Faculty Code in Dashboard or Profile before submitting routine requests.'
        });
      }
      if (cleanFaculty !== userCode) {
        return res.status(403).json({
          message: `Teachers can only submit requests using their own faculty initials (${userCode}).`
        });
      }
    }

    const cleanSourceIds = Array.isArray(sourceRoutineIds) ? sourceRoutineIds.filter(Boolean) : [];
    let resolvedConflictSummary = String(conflictSummary || '').trim();

    if (cleanType === 'shift' || cleanType === 'replace') {
      if (cleanSourceIds.length === 0) {
        return res.status(400).json({
          message: `Please select the existing class entry to ${cleanType}.`
        });
      }
      const sourceDocs = await Routine.find({ _id: { $in: cleanSourceIds } });
      if (sourceDocs.length !== cleanSourceIds.length) {
        return res.status(404).json({
          message: 'One or more selected source classes could not be found. Please refresh and try again.'
        });
      }
      if (cleanType === 'shift' && req.user.designation === 'Teacher') {
        const userCode = String(req.user.facultyCode || '').trim().toUpperCase();
        const foreign = sourceDocs.find((d) => String(d.faculty || '').trim().toUpperCase() !== userCode);
        if (foreign) {
          return res.status(403).json({
            message: `You can only shift your own classes (${userCode}), not ${foreign.course} (${foreign.faculty}).`
          });
        }
      }
      if (!resolvedConflictSummary) {
        resolvedConflictSummary = sourceDocs
          .map((d) => `${d.course} (${d.section} • ${d.faculty} • ${d.day} ${d.time} • Rm ${d.room})`)
          .join(' + ');
      }
    }

    const conflict = await checkMultiSlotConflicts({
      day: cleanDay,
      slots,
      section: cleanSection,
      faculty: cleanFaculty,
      room: cleanRoom,
      course: cleanCourse,
      isLab: cleanIsLab,
      excludeIds: cleanType === 'add' ? [] : cleanSourceIds
    });
    if (conflict) {
      return res.status(409).json({
        message: conflict.message,
        conflict: {
          type: conflict.type,
          conflictingEntry: conflict.conflictingEntry,
          conflictingEntries: conflict.conflictingEntries || (conflict.conflictingEntry ? [conflict.conflictingEntry] : [])
        }
      });
    }

    const pendingDup = await checkPendingRequestOverlap({
      day: cleanDay,
      slots,
      section: cleanSection,
      room: cleanRoom,
      faculty: cleanFaculty
    });
    if (pendingDup) {
      return res.status(409).json({
        message: `A pending request already exists for ${cleanDay} at ${pendingDup.time} (Section ${pendingDup.section}, Room ${pendingDup.room}).`
      });
    }

    const newRequest = new RoutineRequest({
      day: cleanDay,
      section: cleanSection,
      time: slots.join(' & '),
      targetSlots: slots,
      course: cleanCourse,
      faculty: cleanFaculty,
      facultyName: facultyName ? facultyName.trim() : '',
      room: cleanRoom,
      capacity: capacity ? Number(capacity) : 40,
      hasAC: hasAC !== undefined ? Boolean(hasAC) : true,
      hasProjector: hasProjector !== undefined ? Boolean(hasProjector) : true,
      isLab: cleanIsLab,
      note: note ? String(note).trim() : '',
      requestType: cleanType,
      sourceRoutineIds: cleanSourceIds,
      conflictSummary: resolvedConflictSummary,
      requestedBy: req.user.userId,
      requestedByName: req.user.name || req.user.userId,
      status: 'Pending'
    });

    await newRequest.save();
    res.status(201).json({
      message: 'Routine change submitted for admin review.',
      request: newRequest
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error submitting routine request.' });
  }
});

// POST /api/routine/requests/:id/approve - Admin approves submission and applies add/shift/replace
router.post('/requests/:id/approve', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const requestDoc = await RoutineRequest.findById(req.params.id);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Routine request not found.' });
    }
    if (requestDoc.status !== 'Pending') {
      return res.status(400).json({ message: `This request has already been ${requestDoc.status.toLowerCase()}.` });
    }

    const slots =
      Array.isArray(requestDoc.targetSlots) && requestDoc.targetSlots.length > 0
        ? requestDoc.targetSlots
        : [requestDoc.time];
    const sourceIds = Array.isArray(requestDoc.sourceRoutineIds) ? requestDoc.sourceRoutineIds : [];
    const reqType = requestDoc.requestType || 'add';

    if ((reqType === 'shift' || reqType === 'replace') && sourceIds.length > 0) {
      const existingSources = await Routine.find({ _id: { $in: sourceIds } });
      if (existingSources.length === 0) {
        return res.status(409).json({
          message: 'The original class entries targeted by this shift/replace request no longer exist.'
        });
      }
    }

    const conflict = await checkMultiSlotConflicts({
      day: requestDoc.day,
      slots,
      section: requestDoc.section,
      faculty: requestDoc.faculty,
      room: requestDoc.room,
      course: requestDoc.course,
      isLab: Boolean(requestDoc.isLab),
      excludeIds: reqType === 'add' ? [] : sourceIds
    });
    if (conflict) {
      return res.status(409).json({ message: `Cannot approve due to schedule conflict: ${conflict.message}` });
    }

    let removedIds = [];
    if ((reqType === 'shift' || reqType === 'replace') && sourceIds.length > 0) {
      await Routine.deleteMany({ _id: { $in: sourceIds } });
      removedIds = sourceIds.map((id) => String(id));
    }

    const docsToInsert = slots.map((slotTime) => ({
      day: requestDoc.day,
      section: requestDoc.section,
      time: slotTime,
      course: requestDoc.course,
      faculty: requestDoc.faculty,
      facultyName: requestDoc.facultyName || '',
      room: requestDoc.room,
      isLab: Boolean(requestDoc.isLab)
    }));

    const addedEntries = await Routine.insertMany(docsToInsert);

    const updatedRoomDetails = await upsertSingleRoomDetail({
      room: requestDoc.room,
      capacity: requestDoc.capacity || 40,
      hasAC: requestDoc.hasAC,
      hasProjector: requestDoc.hasProjector,
      isLab: requestDoc.isLab
    });

    requestDoc.status = 'Approved';
    requestDoc.reviewedBy = req.user.userId;
    requestDoc.reviewNote = req.body.reviewNote ? String(req.body.reviewNote).trim() : '';
    requestDoc.reviewedAt = new Date();
    await requestDoc.save();

    res.status(200).json({
      message: `Approved ${requestDoc.course} (${requestDoc.day} ${requestDoc.time}) and updated master routine.`,
      request: requestDoc,
      routineEntry: addedEntries[0],
      addedEntries,
      removedIds,
      updatedRoomDetails
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error approving routine request.' });
  }
});

// POST /api/routine/requests/:id/reject - Admin rejects submission
router.post('/requests/:id/reject', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const requestDoc = await RoutineRequest.findById(req.params.id);
    if (!requestDoc) {
      return res.status(404).json({ message: 'Routine request not found.' });
    }
    if (requestDoc.status !== 'Pending') {
      return res.status(400).json({ message: `This request has already been ${requestDoc.status.toLowerCase()}.` });
    }

    requestDoc.status = 'Rejected';
    requestDoc.reviewedBy = req.user.userId;
    requestDoc.reviewNote = req.body.reviewNote ? String(req.body.reviewNote).trim() : 'Rejected by administrator.';
    requestDoc.reviewedAt = new Date();
    await requestDoc.save();

    res.status(200).json({
      message: `Rejected routine request for ${requestDoc.course}.`,
      request: requestDoc
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error rejecting routine request.' });
  }
});

// PUT /api/routine/shift - Direct shift/replace of existing routine entry/entries (ONLY Admin)
router.put('/shift', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      sourceRoutineIds = [],
      day,
      section,
      time,
      times,
      course,
      faculty,
      facultyName,
      room,
      capacity,
      hasAC,
      hasProjector,
      isLab
    } = req.body;

    const cleanSourceIds = Array.isArray(sourceRoutineIds) ? sourceRoutineIds.filter(Boolean) : [];
    const slots = resolveTargetSlots(time, times);

    if (cleanSourceIds.length === 0 || !day || !section || slots.length === 0 || !course || !faculty || !room) {
      return res.status(400).json({ message: 'Source entry IDs and all target routine fields are required.' });
    }

    const existingSources = await Routine.find({ _id: { $in: cleanSourceIds } });
    if (existingSources.length !== cleanSourceIds.length) {
      return res.status(404).json({ message: 'One or more source routine entries were not found.' });
    }

    const cleanDay = day.trim();
    const cleanIsLab = Boolean(isLab);
    const cleanSection = canonicalSectionByType(section, cleanIsLab);
    const cleanCourse = course.trim().toUpperCase();
    const cleanFaculty = faculty.trim().toUpperCase();
    const cleanRoom = room.trim();

    const conflict = await checkMultiSlotConflicts({
      day: cleanDay,
      slots,
      section: cleanSection,
      faculty: cleanFaculty,
      room: cleanRoom,
      course: cleanCourse,
      isLab: cleanIsLab,
      excludeIds: cleanSourceIds
    });
    if (conflict) {
      return res.status(409).json({
        message: conflict.message,
        conflict: {
          type: conflict.type,
          conflictingEntry: conflict.conflictingEntry
        }
      });
    }

    await Routine.deleteMany({ _id: { $in: cleanSourceIds } });

    const docsToInsert = slots.map((slotTime) => ({
      day: cleanDay,
      section: cleanSection,
      time: slotTime,
      course: cleanCourse,
      faculty: cleanFaculty,
      facultyName: facultyName ? facultyName.trim() : existingSources[0].facultyName || '',
      room: cleanRoom,
      isLab: cleanIsLab
    }));

    const addedEntries = await Routine.insertMany(docsToInsert);
    const updatedRoom = await upsertSingleRoomDetail({ room: cleanRoom, capacity, hasAC, hasProjector, isLab: cleanIsLab });

    res.status(200).json({
      message: `Shifted ${cleanCourse} cleanly to ${cleanDay} (${slots.join(' & ')}).`,
      removedIds: cleanSourceIds.map((id) => String(id)),
      addedEntries,
      roomDetails: updatedRoom ? updatedRoom.details : null,
      updatedRoomDetails: updatedRoom
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error shifting routine entry.' });
  }
});

// GET /api/routine/audit - Admin inspects duplicates, slot collisions, and shifted-class clusters
router.get('/audit', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const allEntries = await Routine.find().sort({ day: 1, time: 1, section: 1 });
    const audit = auditRoutineEntries(allEntries);
    res.status(200).json({
      totalEntries: allEntries.length,
      ...audit
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error auditing routine.' });
  }
});

// POST /api/routine/cleanup - Admin removes selected duplicate/stale routine entries
router.post('/cleanup', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { deleteIds = [], removeExactDuplicates = false } = req.body || {};
    let targetIds = Array.isArray(deleteIds) ? deleteIds.filter(Boolean).map((id) => String(id)) : [];

    if (removeExactDuplicates) {
      const allEntries = await Routine.find().sort({ createdAt: 1 });
      const audit = auditRoutineEntries(allEntries);
      const dupIds = audit.exactDuplicates.map((d) => String(d.duplicate._id)).filter(Boolean);
      targetIds = Array.from(new Set([...targetIds, ...dupIds]));
    }

    if (targetIds.length === 0) {
      return res.status(200).json({ message: 'No duplicate entries selected for removal.', deletedCount: 0, deletedIds: [] });
    }

    const result = await Routine.deleteMany({ _id: { $in: targetIds } });
    res.status(200).json({
      message: `Cleanup removed ${result.deletedCount} routine ${result.deletedCount === 1 ? 'entry' : 'entries'}.`,
      deletedCount: result.deletedCount,
      deletedIds: targetIds
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error during routine cleanup.' });
  }
});

// POST /api/routine - Direct single or paired-slot routine entry addition (ONLY Admin)
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { day, section, time, times, course, faculty, facultyName, room, capacity, hasAC, hasProjector, isLab } = req.body;
    const slots = resolveTargetSlots(time, times);

    if (!day || !section || slots.length === 0 || !course || !faculty || !room) {
      return res.status(400).json({ message: 'All routine fields are required.' });
    }

    const cleanDay = day.trim();
    const cleanIsLab = Boolean(isLab);
    const cleanSection = canonicalSectionByType(section, cleanIsLab);
    const cleanCourse = course.trim().toUpperCase();
    const cleanFaculty = faculty.trim().toUpperCase();
    const cleanRoom = room.trim();

    const conflict = await checkMultiSlotConflicts({
      day: cleanDay,
      slots,
      section: cleanSection,
      faculty: cleanFaculty,
      room: cleanRoom,
      course: cleanCourse,
      isLab: cleanIsLab
    });
    if (conflict) {
      return res.status(409).json({
        message: conflict.message,
        conflict: {
          type: conflict.type,
          conflictingEntry: conflict.conflictingEntry
        }
      });
    }

    const docsToInsert = slots.map((slotTime) => ({
      day: cleanDay,
      section: cleanSection,
      time: slotTime,
      course: cleanCourse,
      faculty: cleanFaculty,
      facultyName: facultyName ? facultyName.trim() : '',
      room: cleanRoom,
      isLab: cleanIsLab
    }));

    const addedEntries = await Routine.insertMany(docsToInsert);
    const updatedRoom = await upsertSingleRoomDetail({ room: cleanRoom, capacity, hasAC, hasProjector, isLab: cleanIsLab });

    res.status(201).json({
      routineEntry: addedEntries[0],
      addedEntries,
      roomDetails: updatedRoom ? updatedRoom.details : null,
      updatedRoomDetails: updatedRoom
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error adding routine entry.' });
  }
});

// DELETE /api/routine/:id - Remove a routine entry (ONLY Admin)
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const deleted = await Routine.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: 'Routine entry not found.' });
    }
    res.status(200).json({ message: 'Routine entry deleted.', id: req.params.id });
  } catch (error) {
    res.status(500).json({ message: 'Server error deleting routine entry.' });
  }
});

// GET /api/routine/rooms
router.get('/rooms', async (req, res) => {
  try {
    const rooms = await RoomDetail.find();
    const roomMap = {};
    for (const r of rooms) {
      roomMap[r.room] = {
        capacity: r.capacity,
        ac: r.ac,
        projector: r.projector,
        lab: r.lab
      };
    }
    res.status(200).json({ rooms: roomMap });
  } catch (error) {
    res.status(500).json({ message: 'Server error fetching room details.' });
  }
});

// POST /api/routine/seed (Admin only)
router.post('/seed', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { routines, roomDetails } = req.body;

    if (Array.isArray(routines) && routines.length > 0) {
      const count = await Routine.countDocuments();
      if (count === 0) {
        await Routine.insertMany(routines);
      }
    }

    if (roomDetails && typeof roomDetails === 'object') {
      const roomCount = await RoomDetail.countDocuments();
      if (roomCount === 0) {
        const roomDocs = Object.keys(roomDetails).map((room) => ({
          room,
          capacity: roomDetails[room].capacity || 30,
          ac: Boolean(roomDetails[room].ac),
          projector: Boolean(roomDetails[room].projector),
          lab: Boolean(roomDetails[room].lab)
        }));
        await RoomDetail.insertMany(roomDocs);
      }
    }

    res.status(200).json({ message: 'Seed completed successfully.' });
  } catch (error) {
    res.status(500).json({ message: 'Server error during routine seed.' });
  }
});

module.exports = (req, res, next) => router(req, res, next);
