import mongoose from 'mongoose';

// One row per phone the Christmas WhatsApp send has tried. 'sent' is final; a 'failed' row is retried until attempts
// reach MAX_ATTEMPTS (see Utils/ChristmasWhatsApp.js).
const ChristmasWhatsAppSendSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true, trim: true },
    templateName: { type: String, default: null },
    temp: { type: String, enum: ['hot', 'warm', 'cold', null], default: null },
    bookingId: { type: String, default: null },
    status: { type: String, enum: ['sent', 'failed'], required: true },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
    error: { type: String, default: null },
    // The 24 Dec deadline reminder to the same phone. Unset until it has been tried; same rules as above.
    reminder: {
      type: new mongoose.Schema(
        {
          status: { type: String, enum: ['sent', 'failed'], required: true },
          templateName: { type: String, default: null },
          attempts: { type: Number, default: 0 },
          sentAt: { type: Date, default: null },
          error: { type: String, default: null },
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
  { timestamps: true }
);

export const ChristmasWhatsAppSendModel =
  mongoose.models.ChristmasWhatsAppSend || mongoose.model('ChristmasWhatsAppSend', ChristmasWhatsAppSendSchema);
