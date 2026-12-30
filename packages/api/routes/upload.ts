import fs from 'fs/promises';
import path from 'path';
import express from 'express';
import { describeUploadError } from '../middleware/multipartUpload.js';
import { familyForExtension, inspectLegacyUpload } from '../storage/legacyUploadInspect.js';
import { legacyUpload, publishLegacyUpload } from '../storage/uploader.js';

const router = express.Router();

/**
 * @swagger
 * /api/upload:
 *   post:
 *     tags: [System → Upload]
 *     summary: Upload a recruitment photo or CV (multipart/form-data)
 *     description: >
 *       Anonymous and rate limited per IP, since job applicants have no account.
 *       Accepts JPG, PNG, WebP, PDF, DOC and DOCX. The type is read from the
 *       file content, which must match the filename extension.
 *     security: []
 *     parameters:
 *       - in: header
 *         name: X-Branch-Id
 *         schema:
 *           type: integer
 *         required: false
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: The file to upload
 *     responses:
 *       200:
 *         description: File uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url:
 *                   type: string
 *                   example: /uploads/filename.ext
 *       400:
 *         description: No file uploaded or invalid request
 *       413:
 *         description: File exceeds the size limit (25 MB by default)
 *       415:
 *         description: Unsupported file type, or content that does not match the extension
 *       429:
 *         description: Too many uploads from this address
 *       500:
 *         description: Server error
 */
router.post('/', (req, res, next) => {
  legacyUpload(req, res, async (uploadError: unknown) => {
    if (uploadError) {
      const rejection = describeUploadError(uploadError);
      if (!rejection) return next(uploadError);
      return res.status(rejection.status).json({ error: rejection.message, code: rejection.code });
    }
    const { file } = req;
    if (!file) return res.status(400).json({ error: 'لم يتم رفع أي ملف', code: 'file_required' });

    let name: string | null = null;
    try {
      const family = familyForExtension(path.extname(file.originalname));
      if (family && family === await inspectLegacyUpload(file.path)) {
        name = await publishLegacyUpload(file.path, file.originalname);
      }
    } catch (error) {
      return next(error);
    } finally {
      await fs.rm(file.path, { force: true }).catch(() => undefined);
    }
    if (!name) {
      return res.status(415).json({
        error: 'نوع الملف غير مدعوم أو محتواه غير صالح. الأنواع المقبولة: JPG وPNG وWebP وPDF وWord',
        code: 'unsupported_media_type',
      });
    }
    return res.json({ url: `/uploads/${name}` });
  });
});

export default router;