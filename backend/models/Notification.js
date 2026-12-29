'use strict';

const mongoose = require('mongoose');

const NotificationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  category: {
    type: String,
    enum: ['announcement', 'school_message', 'homework', 'poll', 'parent_complaint', 'complaint_reply', 'attendance', 'fee_payment', 'report_card', 'calendar_event', 'daily_work_report', 'system'],
    required: true,
  },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  message: { type: String, required: true, trim: true, maxlength: 500 },
  href: { type: String, trim: true, maxlength: 300, default: '' },
  priority: { type: String, enum: ['normal', 'important', 'urgent'], default: 'normal' },
  sourceType: { type: String, trim: true, maxlength: 60, default: '' },
  sourceId: { type: String, trim: true, maxlength: 120, default: '' },
  dedupeKey: { type: String, required: true, trim: true, maxlength: 220 },
  availableAt: { type: Date, default: Date.now, required: true },
  emailDeliveryRequested: { type: Boolean, default: true },
  emailDeliveryQueuedAt: { type: Date, default: null },
  deliverySuppressedAt: { type: Date, default: null },
  deliverySuppressionReason: { type: String, trim: true, maxlength: 300, default: '' },
  readAt: { type: Date, default: null },
  archivedAt: { type: Date, default: null },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });

NotificationSchema.index({ userId: 1, dedupeKey: 1 }, { unique: true });
NotificationSchema.index({ userId: 1, archivedAt: 1, availableAt: 1, createdAt: -1 });
NotificationSchema.index({ userId: 1, readAt: 1, archivedAt: 1, availableAt: 1 });
NotificationSchema.index({ emailDeliveryRequested: 1, emailDeliveryQueuedAt: 1, createdAt: 1 });

module.exports = mongoose.model('Notification', NotificationSchema);
