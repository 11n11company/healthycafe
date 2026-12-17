/**
 * HealthyCafe Cloud POS — Meta WhatsApp Cloud API Webhook Routes (Feature 14)
 *
 * Mounted at /api/v1/webhooks/whatsapp BEFORE global express.json() so raw
 * bytes are preserved for X-Hub-Signature-256 HMAC-SHA256 verification.
 */

const crypto = require('crypto');
const express = require('express');
const { pool } = require('../config/database');
const logger = require('../utils/logger');
const { verifyMetaWebhookSignature } = require('../services/whatsapp-provider.service');
const { processWhatsappWebhookPayload } = require('../services/whatsapp-automation.service');

function createWhatsappWebhookRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool || pool;

  // GET /api/v1/webhooks/whatsapp — Meta webhook subscription challenge verification
  router.get('/', (req, res) => {
    const mode = String(req.query['hub.mode'] || '');
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = String(req.query['hub.challenge'] || '');
    const expected = String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();

    if (mode !== 'subscribe' || !expected || !token) {
      return res.status(403).json({ success: false, message: 'Webhook verification failed.' });
    }

    const tokenBuf = Buffer.from(token, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (tokenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(tokenBuf, expectedBuf)) {
      return res.status(403).json({ success: false, message: 'Webhook verification failed.' });
    }

    return res.status(200).type('text/plain').send(challenge);
  });

  // POST /api/v1/webhooks/whatsapp — Meta delivery status & inbound STOP webhook receiver
  router.post(
    '/',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req, res) => {
      try {
        const rawBody = req.body;
        const signature = req.headers['x-hub-signature-256'];

        if (!Buffer.isBuffer(rawBody) || !verifyMetaWebhookSignature(rawBody, signature)) {
          logger.warn('Rejected WhatsApp webhook with invalid or missing signature', {
            requestId: req.id || null
          });
          return res.status(401).json({
            success: false,
            errorCode: 'INVALID_WEBHOOK_SIGNATURE',
            message: 'Invalid WhatsApp webhook signature.'
          });
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return res.status(400).json({
            success: false,
            errorCode: 'INVALID_JSON',
            message: 'Malformed WhatsApp webhook payload.'
          });
        }

        const result = await processWhatsappWebhookPayload(payload, dbPool);
        return res.status(200).json({
          success: true,
          data: result
        });
      } catch (err) {
        logger.error('WhatsApp webhook processing failure', { error: err.message });
        return res.status(500).json({
          success: false,
          errorCode: 'WEBHOOK_PROCESSING_ERROR',
          message: 'Unable to process WhatsApp webhook event.'
        });
      }
    }
  );

  return router;
}

module.exports = { createWhatsappWebhookRouter };
