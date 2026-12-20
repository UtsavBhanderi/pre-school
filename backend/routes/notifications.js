'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Notification = require('../models/Notification');

const router = express.Router();

function serializeNotification(item) {
  return {
    id: String(item._id),
    category: item.category,
    title: item.title,
    message: item.message,
    href: item.href || '',
    priority: item.priority || 'normal',
    sourceType: item.sourceType || '',
    sourceId: item.sourceId || '',
    createdAt: item.createdAt,
    readAt: item.readAt || null,
  };
}

router.get('/', async (req, res) => {
  try {
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20;
    const now = new Date();
    const filter = {
      userId: req.user._id,
      archivedAt: null,
      availableAt: { $lte: now },
    };

    const [items, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean(),
      Notification.countDocuments({ ...filter, readAt: null }),
    ]);
    const hasMore = items.length > limit;
    const visibleItems = hasMore ? items.slice(0, limit) : items;
    return res.json({
      notifications: visibleItems.map(serializeNotification),
      unreadCount,
      hasMore,
    });
  } catch (error) {
    console.error('Unable to load notifications:', error?.name || 'notification_list_error');
    return res.status(503).json({ message: 'Notifications could not be loaded right now.' });
  }
});

router.patch('/read-all', async (req, res) => {
  try {
    const result = await Notification.updateMany({
      userId: req.user._id,
      archivedAt: null,
      readAt: null,
      availableAt: { $lte: new Date() },
    }, { $set: { readAt: new Date() } });
    return res.json({ message: 'All notifications marked as read.', updatedCount: result.modifiedCount || 0 });
  } catch (error) {
    console.error('Unable to mark all notifications as read:', error?.name || 'notification_read_all_error');
    return res.status(503).json({ message: 'Notifications could not be updated.' });
  }
});

router.patch('/:id/read', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid notification.' });
  try {
    const item = await Notification.findOneAndUpdate({
      _id: req.params.id,
      userId: req.user._id,
      archivedAt: null,
      availableAt: { $lte: new Date() },
    }, { $set: { readAt: new Date() } }, { new: true }).lean();
    if (!item) return res.status(404).json({ message: 'Notification not found.' });
    return res.json({ message: 'Notification marked as read.', notification: serializeNotification(item) });
  } catch (error) {
    console.error('Unable to mark notification as read:', error?.name || 'notification_read_error');
    return res.status(503).json({ message: 'Notification could not be updated.' });
  }
});

router.patch('/:id/archive', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Invalid notification.' });
  try {
    const item = await Notification.findOneAndUpdate({
      _id: req.params.id,
      userId: req.user._id,
      archivedAt: null,
    }, { $set: { archivedAt: new Date() } }, { new: true }).lean();
    if (!item) return res.status(404).json({ message: 'Notification not found.' });
    return res.json({ message: 'Notification archived.' });
  } catch (error) {
    console.error('Unable to archive notification:', error?.name || 'notification_archive_error');
    return res.status(503).json({ message: 'Notification could not be archived.' });
  }
});

module.exports = router;
