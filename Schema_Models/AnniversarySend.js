import mongoose from 'mongoose';

// One row per phone the anniversary send has tried. A phone is never sent to twice: status 'sent' is final.
// A 'failed' row is retried on later runs until `attempts` reaches MAX_ATTEMPTS (see Utils/AnniversaryBlast.js).
const AnniversarySendSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true, trim: true },
    bookingId: { type: String, default: null },
    temp: { type: String, enum: ['hot', 'warm', 'cold', null], default: null },
    status: { type: String, enum: ['sent', 'failed'], required: true },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    error: { type: String, default: null },
  },
  { timestamps: true }
);

AnniversarySendSchema.index({ status: 1, sentAt: -1 });

export const AnniversarySendModel =
  mongoose.models.AnniversarySend || mongoose.model('AnniversarySend', AnniversarySendSchema);
