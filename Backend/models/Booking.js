const mongoose = require('mongoose');

const bookingSchema = new mongoose.Schema(
  {
    room: { type: String, required: true, trim: true },
    day: { type: String, required: true, trim: true },
    time: { type: String, required: true, trim: true },
    user: { type: String, required: true, trim: true }, // userId
    name: { type: String, required: true, trim: true },
    designation: { type: String, required: true, enum: ['Student', 'Teacher', 'Admin'] },
    id: { type: String, required: true, unique: true, index: true },
    bookingType: { type: String, enum: ['temporary', 'advance'], default: 'temporary' },
    bookingDate: { type: String, trim: true, default: null }, // YYYY-MM-DD for advance bookings
    expiresAt: { type: Date, default: null } // 8h expiry for temporary bookings; null for advance
  },
  { timestamps: true }
);

// MongoDB TTL index removes temporary bookings once expiresAt passes (ignores null expiresAt)
bookingSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('Booking', bookingSchema);
