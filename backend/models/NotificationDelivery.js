'use strict';

const mongoose = require('mongoose');

const NotificationDeliverySchema = new mongoose.Schema({
  notificationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Notification', required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  channel: { type: String, enum: ['email'], required: true, default: 'email' },
  recipient: { type: String, trim: true, maxlength: 254, default: '' },
  subject: { type: String, trim: true, maxlength: 180, required: true },
  text: { type: String, maxlength: 4000, required: true },
  html: { type: String, maxlength: 10000, default: '' },
  status: { type: String, enum: ['pending', 'processing', 'sent', 'failed', 'skipped'], default: 'pending', required: true, index: true },
  attempts: { type: Number, min: 0, default: 0 },
  retries: { type: Number, min: 0, default: 0 },
  manualRetries: { type: Number, min: 0, max: 3, default: 0 },
  maxAttempts: { type: Number, min: 1, max: 10, default: 5 },
  nextAttemptAt: { type: Date, default: Date.now },
  lockedAt: { type: Date, default: null },
  lockToken: { type: String, trim: true, maxlength: 64, default: '' },
  sentAt: { type: Date, default: null },
  lastError: { type: String, trim: true, maxlength: 500, default: '' },
  dedupeKey: { type: String, required: true, unique: true, trim: true, maxlength: 260 },
}, { timestamps: true });

NotificationDeliverySchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
NotificationDeliverySchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('NotificationDelivery', NotificationDeliverySchema);
