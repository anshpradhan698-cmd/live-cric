/** Payment gateway webhooks: raw body, signature-verified server-side. */
import express, { Router } from 'express';
import { clientIp } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import * as paymentService from '../services/paymentService';

const router = Router();

router.post(
  '/payments',
  express.raw({ type: () => true, limit: '1mb' }),
  asyncHandler(async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '');
    const result = await paymentService.processWebhook(rawBody, req.headers, clientIp(req));
    res.json(result);
  }),
);

export default router;
