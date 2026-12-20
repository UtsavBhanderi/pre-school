const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { addPhoto, getPhotos, updatePhoto, deletePhoto, updateSequence } = require('../controllers/galleryController');

const router = express.Router();
const { verifyUploadContent } = require('../middleware/verifyUploadContent');
const { getUploadDirectory } = require('../utils/uploadStorage');
const { resourceUploadRateLimit } = require('../middleware/uploadRateLimits');
const galleryUploadRoot = getUploadDirectory('gallery');

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, galleryUploadRoot);
  },
  filename: (req, file, cb) => {
    cb(null, crypto.randomUUID() + path.extname(file.originalname || '').toLowerCase());
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 10, parts: 11 },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname || '').toLowerCase();
    const allowedExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
    if (!allowedExtensions.has(extension)) {
      return cb(new Error('Gallery uploads must be JPG, PNG, WEBP or GIF images.'));
    }
    cb(null, true);
  },
});

router.get('/', getPhotos);
router.post('/', resourceUploadRateLimit, upload.single('photo'), verifyUploadContent('gallery'), addPhoto);
router.put('/:id', resourceUploadRateLimit, upload.single('photo'), verifyUploadContent('gallery'), updatePhoto);
router.delete('/:id', deletePhoto);
router.put('/sequence/:id', updateSequence);

module.exports = router;
