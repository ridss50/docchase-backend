const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
// Tests always use local storage in ./storage-test and a mock email provider, so they can never touch a real R2 bucket
// or send a real email. Emails wait in the outbox until a test delivers them (EMAIL_DELIVERY=worker).
const url = process.env.TEST_DATABASE_URL;
if (!url || !/\/docchase_test$/.test(url)) throw new Error('TEST_DATABASE_URL must point at a database named docchase_test');
Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, EMAIL_PROVIDER: 'mock', EMAIL_DELIVERY: 'worker', RESEND_API_KEY: '', RESEND_WEBHOOK_SECRET: '', CRON_SECRET: '', STORAGE_PROVIDER: 'local', STORAGE_DIR: './storage-test', AUTH_RATE_LIMIT: '100000', ENABLE_DEV_TOOLS: 'true', OCR_ENABLED: 'false', DATABASE_POOL_MAX: '6' });
