const express = require('express');
const Booking = require('../../models/Booking');
const Routine = require('../../models/Routine');
const { authenticateToken } = require('../middleware/auth');
const { normalizeRoomKey } = require('../utils/routineConflicts');

const router = express.Router();

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const MAX_ADVANCE_DAYS = 14;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function getTodayDateStr() {
  return new Date().toISOString().slice(0, 10);
}

function getWeekdayFromDateStr(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(dt.getTime())) return null;
  return WEEKDAYS[dt.getUTCDay()];
}

function getDaysAhead(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const targetUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((targetUtc - todayUtc) / (24 * 60 * 60 * 1000));
}

async function purgeExpiredBookings() {
  const now = new Date();
  const todayStr = getTodayDateStr();
  const legacyCutoff = new Date(now.getTime() - EIGHT_HOURS_MS);
  await Booking.deleteMany({
    $or: [
      { bookingType: { $ne: 'advance' }, expiresAt: { $ne: null, $lte: now } },
      { bookingType: { $ne: 'advance' }, expiresAt: null, createdAt: { $lte: legacyCutoff } },
      { bookingType: 'advance', bookingDate: { $ne: null, $lt: todayStr } }
    ]
  });
}

// GET /api/bookings
router.get('/', async (req, res) => {
  try {
    await purgeExpiredBookings();
    const bookings = await Booking.find().sort({ createdAt: -1 });
    res.status(200).json({ bookings });
  } catch (error) {
    res.status(500).json({ message: 'Server error fetching bookings.' });
  }
});

// POST /api/bookings
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { room, day, time, id, bookingType = 'temporary', bookingDate = null } = req.body;
    const cleanType = bookingType === 'advance' ? 'advance' : 'temporary';

    if (!room || !time || (cleanType === 'temporary' && !day)) {
      return res.status(400).json({ message: 'Room, day, and time slot are required.' });
    }

    const cleanRoom = String(room).trim();
    const cleanTime = String(time).trim();
    let cleanDay = day ? String(day).trim() : '';
    let cleanBookingDate = null;
    let expiresAt = null;
    const todayStr = getTodayDateStr();

    if (cleanType === 'advance') {
      if (!bookingDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(bookingDate).trim())) {
        return res.status(400).json({ message: 'A valid target date (YYYY-MM-DD) is required for advance booking.' });
      }
      cleanBookingDate = String(bookingDate).trim();
      const diffDays = getDaysAhead(cleanBookingDate);
      if (diffDays === null || diffDays < 0) {
        return res.status(400).json({ message: 'Advance booking date cannot be in the past.' });
      }
      if (diffDays > MAX_ADVANCE_DAYS) {
        return res.status(400).json({ message: 'Advance bookings can only be made up to 2 weeks (14 days) in advance.' });
      }
      cleanDay = getWeekdayFromDateStr(cleanBookingDate);
      expiresAt = null; // Advance bookings do not expire after 8 hours
    } else {
      expiresAt = new Date(Date.now() + EIGHT_HOURS_MS);
    }

    if (/^(online|tba)$/i.test(cleanRoom)) {
      return res.status(400).json({ message: `Room '${cleanRoom}' cannot be booked as a physical classroom.` });
    }

    await purgeExpiredBookings();

    // Check if a regular class is scheduled in Routine at this day, time, and normalized room
    const daySlotClasses = await Routine.find({ day: cleanDay, time: cleanTime });
    const targetRoomKey = normalizeRoomKey(cleanRoom);
    const scheduledClass = daySlotClasses.find((c) => normalizeRoomKey(c.room) === targetRoomKey);
    if (scheduledClass) {
      return res.status(409).json({
        message: `Room ${cleanRoom} has a scheduled class (${scheduledClass.course} - Sec ${scheduledClass.section}) on ${cleanDay} at ${cleanTime}.`
      });
    }

    // Check active booking collisions for temporary (8h) vs advance (specific date)
    const daySlotBookings = await Booking.find({ day: cleanDay, time: cleanTime });
    const existing = daySlotBookings.find((b) => {
      if (normalizeRoomKey(b.room) !== targetRoomKey) return false;
      const bType = b.bookingType || 'temporary';
      if (cleanType === 'temporary') {
        return bType === 'temporary' || (bType === 'advance' && b.bookingDate === todayStr);
      }
      // Advance booking for cleanBookingDate
      return (
        (bType === 'advance' && b.bookingDate === cleanBookingDate) ||
        (bType === 'temporary' && cleanBookingDate === todayStr)
      );
    });
    if (existing) {
      const whenLabel =
        existing.bookingType === 'advance' && existing.bookingDate
          ? `${cleanDay} (${existing.bookingDate})`
          : `${cleanDay}`;
      return res.status(409).json({
        message: `Room ${cleanRoom} is already booked for ${whenLabel} at ${cleanTime}.`
      });
    }

    const bookingUser = req.user.userId;
    const bookingName = req.user.name || bookingUser;
    const bookingDesignation = req.user.designation || 'Student';
    const bookingId = id || `${cleanRoom}-${cleanDay}-${cleanTime}-${bookingUser}-${Date.now()}`;

    const newBooking = new Booking({
      room: cleanRoom,
      day: cleanDay,
      time: cleanTime,
      user: bookingUser,
      name: bookingName,
      designation: bookingDesignation,
      id: bookingId,
      bookingType: cleanType,
      bookingDate: cleanBookingDate,
      expiresAt
    });

    await newBooking.save();
    res.status(201).json({ booking: newBooking });
  } catch (error) {
    res.status(500).json({ message: 'Server error creating booking.' });
  }
});

// DELETE /api/bookings/:id
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const booking = await Booking.findOne({ id });
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    // Allow the booking creator or an Admin to cancel
    if (booking.user !== req.user.userId && req.user.designation !== 'Admin') {
      return res.status(403).json({ message: 'You are not authorized to cancel this booking.' });
    }

    await Booking.deleteOne({ id });
    res.status(200).json({ message: 'Booking canceled successfully.' });
  } catch (error) {
    res.status(500).json({ message: 'Server error canceling booking.' });
  }
});

module.exports = (req, res, next) => router(req, res, next);
