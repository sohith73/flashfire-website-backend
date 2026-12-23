import mongoose from 'mongoose';

// One row per (email, template) the Christmas 2026 email campaign has handled. The unique index is what stops a
// retry, a second instance or a re-run from sending the same template to the same address twice.
const ChristmasSendSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    templateKey: { type: String, required: true },
    // hot, warm, cold, noshow or other: the audience the address was in when it was sent.
    segment: { type: String, required: true },
    // 'scheduled' = handed to SendGrid with a send time (cancel with batchId); 'sent' = handed over to go now.
    status: { type: String, enum: ['scheduled', 'sent', 'failed'], required: true },
    attempts: { type: Number, default: 0 },
    // IST day the send was made for, YYYY-MM-DD. The daily limit counts these.
    day: { type: String, default: null },
    bookingId: { type: String, default: null },
    batchId: { type: String, default: null },
    sendAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    error: { type: String, default: null },
  },
  { timestamps: true }
);

ChristmasSendSchema.index({ email: 1, templateKey: 1 }, { unique: true });
ChristmasSendSchema.index({ day: 1, segment: 1, status: 1 });

export const ChristmasSendModel =
  mongoose.models.ChristmasSend || mongoose.model('ChristmasSend', ChristmasSendSchema);
