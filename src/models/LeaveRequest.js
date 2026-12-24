import mongoose from 'mongoose';

const leaveRequestSchema = new mongoose.Schema(
  {
    nurseId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    startDate: { type: Date, required: true, index: true },
    endDate: { type: Date, required: true, index: true },
    type: { type: String, required: true, uppercase: true, maxlength: 20 }, // a LeaveType code
    halfDay: { type: String, enum: ['AM', 'PM'] }, // one-day leave only
    // Worked out when the leave is asked for (weekly offs and holidays left out unless Rules say otherwise)
    dates: [String], // 'YYYY-MM-DD' days the leave takes from the balance
    days: Number, // dates.length, or 0.5 for a half day
    unpaidDates: [String], // days beyond the balance, or of an unpaid type: deducted from salary
    autoApproved: { type: Boolean, default: false },
    check: {
      balanceOk: Boolean,
      staffingOk: Boolean,
      visitsToCover: Number,
      needsDocument: Boolean,
      reasons: [String], // why it was not approved automatically
    },
    documentFileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileObject' },
    reason: { type: String, required: true, maxlength: 1000 },
    status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'PENDING', index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    reviewNote: { type: String, maxlength: 500 },
  },
  { timestamps: true },
);

leaveRequestSchema.index({ nurseId: 1, startDate: 1, endDate: 1 });

export const LeaveRequest = mongoose.model('LeaveRequest', leaveRequestSchema);
