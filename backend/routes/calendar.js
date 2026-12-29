'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Event = require('../models/Calendar');
const { validateCalendarEvent } = require('../utils/calendarEventValidation');
const { safelyNotifyAudience, safelySuppressNotificationsForSource } = require('../utils/notifications');

const router = express.Router();

const notifyCalendarAudience = async (event, { kind = 'created', eventVersion = '' } = {}) => {
  if (kind !== 'created') {
    await safelySuppressNotificationsForSource({
      sourceTypes: ['calendar-event-created', 'calendar-event-updated'],
      sourceId: String(event._id),
      sourceIdPrefix: true,
      reason: kind === 'cancelled'
        ? 'This calendar event was cancelled.'
        : 'This calendar event was updated.',
    });
  }
  const audience = ['all', 'parents', 'teachers'].includes(event.audience) ? event.audience : 'all';
  const roles = audience === 'all' ? ['parents', 'teachers'] : [audience];
  const standards = Array.isArray(event.standards) && event.standards.length
    ? [...new Set(event.standards.map((value) => String(value || '').trim()).filter(Boolean))]
    : ['all'];
  const start = event.start ? new Date(event.start) : null;
  const eventDate = start && !Number.isNaN(start.getTime())
    ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: process.env.SCHOOL_TIME_ZONE || 'Asia/Kolkata' }).format(start)
    : 'the scheduled date';
  const title = kind === 'cancelled'
    ? 'School event cancelled'
    : kind === 'updated'
      ? 'School event updated'
      : 'New school event';
  const message = kind === 'cancelled'
    ? (event.title || 'A school event') + ' has been cancelled.'
    : (event.title || 'A school event') + (kind === 'updated' ? ' was updated. ' : ' is scheduled for ') + (kind === 'updated' ? 'New date: ' : '') + eventDate + '.';
  // Alert users when the event is posted/changed, not when the future event starts.
  const availableAt = new Date();
  const sourceId = String(event._id) + (eventVersion ? ':' + eventVersion : '');
  for (const role of roles) {
    for (const standard of standards) {
      await safelyNotifyAudience({
        audience: role,
        standard,
        category: 'calendar_event',
        title,
        message,
        href: role === 'parents' ? '/parent-portal' : '/teacher-dashboard',
        priority: kind === 'cancelled' ? 'important' : 'normal',
        sourceType: 'calendar-event-' + kind,
        sourceId,
        availableAt,
      });
    }
  }
};


router.get('/', async (_req, res) => {
  try {
    const events = await Event.find().sort({ start: 1, _id: 1 }).lean();
    // Normalize older events that predate audience controls to Everyone.
    return res.json(events.map((event) => ({ ...event, audience: event.audience || 'all', standards: Array.isArray(event.standards) ? event.standards : [] })));
  } catch (error) {
    console.error('Unable to load calendar events:', error?.name || 'database_error');
    return res.status(500).json({ message: 'The school calendar could not be loaded. Please try again.' });
  }
});

router.post('/', async (req, res) => {
  const validation = validateCalendarEvent(req.body || {});
  if (!validation.valid) return res.status(400).json({ message: validation.message });
  try {
    const event = await Event.create(validation.value);
    await notifyCalendarAudience(event, { kind: 'created' });
    return res.status(201).json({ ...event.toObject(), audience: event.audience || 'all' });
  } catch (error) {
    console.error('Unable to create calendar event:', error?.name || 'database_error');
    return res.status(500).json({ message: 'The event could not be saved. Please try again.' });
  }
});

router.put('/:id', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Choose a valid calendar event.' });
  try {
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ message: 'Calendar event not found.' });
    const updates = {};
    for (const field of ['title', 'start', 'end', 'color', 'audience', 'standards']) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) updates[field] = req.body[field];
    }
    if (!Object.keys(updates).length) return res.status(400).json({ message: 'Make at least one calendar event change before saving.' });
    const validation = validateCalendarEvent({
      title: updates.title ?? event.title,
      start: updates.start ?? event.start,
      end: updates.end ?? event.end,
      color: updates.color ?? event.color,
      audience: updates.audience ?? event.audience ?? 'all',
      standards: updates.standards ?? event.standards ?? [],
    });
    if (!validation.valid) return res.status(400).json({ message: validation.message });
    Object.assign(event, validation.value);
    await event.save();
    await notifyCalendarAudience(event, { kind: 'updated', eventVersion: Date.now() });
    return res.json(event);
  } catch (error) {
    console.error('Unable to update calendar event:', error?.name || 'database_error');
    return res.status(500).json({ message: 'The event could not be updated. Please try again.' });
  }
});

router.delete('/:id', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Choose a valid calendar event.' });
  try {
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ message: 'Calendar event not found.' });
    await notifyCalendarAudience(event, { kind: 'cancelled' });
    await Event.deleteOne({ _id: event._id });
    return res.json({ message: 'Calendar event deleted.' });
  } catch (error) {
    console.error('Unable to delete calendar event:', error?.name || 'database_error');
    return res.status(500).json({ message: 'The event could not be deleted. Please try again.' });
  }
});

module.exports = router;
