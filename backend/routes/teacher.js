const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const Student = require('../models/Student');
const Subject = require('../models/Subject');
const router = express.Router();

// Limited data for the Admin > Users staff-login and class-assignment controls.
router.get('/account-options', async (req, res) => {
    try {
        const [profiles, accounts, studentStandards, subjectStandards] = await Promise.all([
            Teacher.find({}).select('_id userId firstName middleName lastName Email standard').sort({ firstName: 1, lastName: 1 }).lean(),
            User.find({ role: 'teacher' }).select('_id email').lean(),
            Student.distinct('standard', { status: { $ne: 'withdrawn' } }),
            Subject.distinct('standard'),
        ]);
        const accountByEmail = new Map(accounts.map((account) => [String(account.email || '').trim().toLowerCase(), String(account._id)]));
        const resultProfiles = profiles.map((profile) => {
            const email = String(profile.Email || '').trim().toLowerCase();
            const linkedUserId = profile.userId ? String(profile.userId) : (accountByEmail.get(email) || null);
            return {
                id: String(profile._id),
                name: [profile.firstName, profile.middleName, profile.lastName].filter(Boolean).join(' ').trim() || 'Teacher record',
                email: String(profile.Email || '').trim(),
                standard: String(profile.standard || '').trim(),
                linkedUserId,
            };
        });
        const standards = [...new Set([
            ...studentStandards, ...subjectStandards, ...profiles.map((profile) => profile.standard),
        ].map((value) => String(value || '').trim()).filter(Boolean))]
            .sort((a, b) => a.localeCompare(b, 'en-IN', { sensitivity: 'base' }));
        return res.json({ profiles: resultProfiles, standards });
    } catch (error) {
        console.error('Unable to load teacher login assignment options:', error?.name || 'query_error');
        return res.status(503).json({ message: 'Teacher records and class options could not be loaded.' });
    }
});
const { verifyUploadContent } = require('../middleware/verifyUploadContent');
const { TEACHER_PROFILE_FIELDS, pickProfileFields } = require('../utils/legacyProfileFields');
const { escapeRegExp } = require('../utils/legacyTeacherClass');
const { removeManagedUploadFile } = require('../utils/uploadFileStorage');
const { getUploadDirectory } = require('../utils/uploadStorage');
const { profileUploadRateLimit } = require('../middleware/uploadRateLimits');
const { removeUnreferencedProfilePhotos } = require('../utils/profilePhotoCleanup');
const uploadRoot = getUploadDirectory('teachers');

async function cleanupRequestUploads(req) {
    const files = Object.values(req.files || {}).flat().filter(Boolean);
    await Promise.all(files.map((file) => removeManagedUploadFile(uploadRoot, file.path)));
}
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadRoot);
    },
    filename: (req, file, cb) => {
        cb(null, crypto.randomUUID() + path.extname(file.originalname || '').toLowerCase());
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024, files: 3, fields: 50, parts: 53 },
    fileFilter: (req, file, cb) => {
        const extension = path.extname(file.originalname || '').toLowerCase();
        const allowedExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
        if (!allowedExtensions.has(extension)) {
            return cb(new Error('Teacher photographs must be JPG, PNG, WEBP or GIF images.'));
        }
        cb(null, true);
    },
});


// Get all teachers
router.get('/', async (req, res) => {
    try {
        const teachers = await Teacher.find();
        res.json(teachers);
    } catch (error) {
        res.status(500).send(error);
    }
});

// Create a new teacher
router.post('/', profileUploadRateLimit, upload.fields([{ name: 'selfPhoto', maxCount: 1 }, { name: 'motherPhoto', maxCount: 1 }, { name: 'fatherPhoto', maxCount: 1 }]), verifyUploadContent('teachers'), async (req, res) => {
    try {
        const batchYear = new Date().getFullYear() + '-' + (new Date().getFullYear() + 1);

        const profileData = pickProfileFields(req.body, TEACHER_PROFILE_FIELDS);
        if (profileData.Email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profileData.Email)) {
            await cleanupRequestUploads(req);
            return res.status(400).json({ message: 'Enter a valid teacher email address.' });
        }
        if (profileData.Email) {
            profileData.Email = profileData.Email.toLowerCase();
            const duplicateEmail = await Teacher.exists({
                Email: { $regex: '^' + escapeRegExp(profileData.Email) + '$', $options: 'i' },
            });
            if (duplicateEmail) {
                await cleanupRequestUploads(req);
                return res.status(409).json({ message: 'A teacher profile with this email address already exists.' });
            }
        }

        const newTeacher = new Teacher({
            ...profileData,
            selfPhoto: req.files?.selfPhoto?.[0] ? `uploads/teachers/${req.files.selfPhoto[0].filename}` : undefined,
            motherPhoto: req.files?.motherPhoto?.[0] ? `uploads/teachers/${req.files.motherPhoto[0].filename}` : undefined,
            fatherPhoto: req.files?.fatherPhoto?.[0] ? `uploads/teachers/${req.files.fatherPhoto[0].filename}` : undefined,
            // stuNo,
            batchYear
        });
        await newTeacher.save();
        res.status(201).send('Teacher registered successfully');
    } catch (error) {
        await cleanupRequestUploads(req);
        console.error('Teacher registration failed:', error);
        res.status(400).json({ message: 'Unable to register teacher.' });
    }
});

// Update a teacher
router.put('/:id', profileUploadRateLimit, upload.fields([
    { name: 'selfPhoto', maxCount: 1 },
    { name: 'motherPhoto', maxCount: 1 },
    { name: 'fatherPhoto', maxCount: 1 },
]), verifyUploadContent('teachers'), async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            await cleanupRequestUploads(req);
            return res.status(400).json({ message: 'Invalid teacher ID.' });
        }

        const updatedTeacher = pickProfileFields(req.body, TEACHER_PROFILE_FIELDS);
        const files = req.files || {};
        if (files.selfPhoto?.[0]) updatedTeacher.selfPhoto = `uploads/teachers/${files.selfPhoto[0].filename}`;
        if (files.motherPhoto?.[0]) updatedTeacher.motherPhoto = `uploads/teachers/${files.motherPhoto[0].filename}`;
        if (files.fatherPhoto?.[0]) updatedTeacher.fatherPhoto = `uploads/teachers/${files.fatherPhoto[0].filename}`;
        if (updatedTeacher.Email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updatedTeacher.Email)) {
            await cleanupRequestUploads(req);
            return res.status(400).json({ message: 'Enter a valid teacher email address.' });
        }
        if (updatedTeacher.Email) {
            updatedTeacher.Email = updatedTeacher.Email.toLowerCase();
            const duplicateEmail = await Teacher.exists({
                Email: { $regex: '^' + escapeRegExp(updatedTeacher.Email) + '$', $options: 'i' },
                _id: { $ne: req.params.id },
            });
            if (duplicateEmail) {
                await cleanupRequestUploads(req);
                return res.status(409).json({ message: 'A teacher profile with this email address already exists.' });
            }
        }
        if (Object.keys(updatedTeacher).length === 0) {
            await cleanupRequestUploads(req);
            return res.status(400).json({ message: 'No supported teacher details were provided to update.' });
        }

        const previousTeacher = await Teacher.findById(req.params.id)
            .select('selfPhoto motherPhoto fatherPhoto')
            .lean();
        if (!previousTeacher) { await cleanupRequestUploads(req); return res.status(404).json({ message: 'Teacher not found.' }); }

        const teacher = await Teacher.findByIdAndUpdate(
            req.params.id,
            { $set: updatedTeacher },
            { new: true, runValidators: true }
        );
        if (!teacher) { await cleanupRequestUploads(req); return res.status(404).json({ message: 'Teacher not found.' }); }
        await removeUnreferencedProfilePhotos({
            Model: Teacher,
            profileId: teacher._id,
            oldRecord: previousTeacher,
            newRecord: teacher,
            fields: ['selfPhoto', 'motherPhoto', 'fatherPhoto'],
            type: 'teachers',
        }).catch((cleanupError) => console.error('Teacher photo cleanup deferred:', cleanupError?.name || 'cleanup_error'));
        return res.json({ message: 'Teacher updated successfully.', teacher });
    } catch (error) {
        await cleanupRequestUploads(req);
        console.error('Teacher update failed:', error);
        return res.status(400).json({ message: 'Unable to update teacher.' });
    }
});

// Delete a teacher
router.delete('/:id', async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ message: 'Invalid teacher ID.' });
        }
        const teacher = await Teacher.findById(req.params.id);
        if (!teacher) return res.status(404).json({ message: 'Teacher not found.' });

        // Removing a teacher profile also offboards the linked login.
        let loginAccessRevoked = false;
        const teacherEmail = String(teacher.Email || '').trim().toLowerCase();
        const linkedUser = teacher.userId
            ? await User.findOneAndUpdate(
                { _id: teacher.userId, role: 'teacher' },
                { $set: { status: 'suspended' }, $inc: { authVersion: 1 } },
                { new: true },
            ).select('_id')
            : (teacherEmail ? await User.findOneAndUpdate(
                { email: teacherEmail, role: 'teacher' },
                { $set: { status: 'suspended' }, $inc: { authVersion: 1 } },
                { new: true },
            ).select('_id') : null);
        loginAccessRevoked = Boolean(linkedUser);

        await teacher.deleteOne();
        await removeUnreferencedProfilePhotos({
            Model: Teacher,
            profileId: teacher._id,
            oldRecord: teacher,
            newRecord: null,
            fields: ['selfPhoto', 'motherPhoto', 'fatherPhoto'],
            type: 'teachers',
        }).catch((cleanupError) => console.error('Deleted teacher photo cleanup deferred:', cleanupError?.name || 'cleanup_error'));
        return res.json({
            message: loginAccessRevoked
                ? 'Teacher profile deleted and linked login access suspended.'
                : 'Teacher profile deleted.',
            loginAccessRevoked,
        });
    } catch (error) {
        console.error('Teacher deletion failed:', error?.name || 'database_error');
        return res.status(500).json({ message: 'Unable to delete teacher.' });
    }
});


router.get('/birthdays', async (req, res) => {
    try {
        // Birthday views need only identity and calendar fields, not private
        // home address, family contacts, emergency numbers or licence details.
        const teachers = await Teacher.find({})
            .select('_id firstName middleName lastName dob standard GR_No selfPhoto')
            .lean();
        return res.json(teachers);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


module.exports = router;
