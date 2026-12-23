process.env.NODE_ENV = 'test';
process.env.PORT = '3000';
process.env.APP_URL = 'http://localhost:3000';

process.env.POSTGRES_USER = 'neighbor';
process.env.POSTGRES_PASSWORD = 'neighbor_secret';
process.env.POSTGRES_DB = 'neighbor_helper';
process.env.DATABASE_URL = 'postgresql://neighbor:neighbor_secret@localhost:5432/neighbor_helper_test'; // окрема БД, щоб не чіпати dev-дані

process.env.REDIS_URL = 'redis://localhost:6379/15';

process.env.S3_ENDPOINT = 'http://localhost:9000';
process.env.S3_REGION = 'eu-central-1';
process.env.S3_BUCKET = 'neighbor-reports';
process.env.S3_ACCESS_KEY = 'minioadmin';
process.env.S3_SECRET_KEY = 'minioadmin123';
process.env.S3_FORCE_PATH_STYLE = 'true';

// 64 hex-символи = 256 біт
process.env.PII_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4);
process.env.GOOGLE_SUB_HASH_PEPPER = 'test_pepper_string';
process.env.PHONE_HASH_PEPPER = 'test_phone_pepper_string';

process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';

// Задаються явно, щоб значення з локального .env не потрапили в тести (і тести не ходили в мережу)
process.env.PAYMENT_GATEWAY_MODE = 'mock';
process.env.PAYMENT_GATEWAY_URL = 'https://api.stripe.com';
process.env.PAYMENT_GATEWAY_SECRET = '';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.PAYMENT_MOCK_HOLD = 'sync';
process.env.PAYMENT_MOCK_FAIL = '';

// Задаються явно, щоб значення з локального .env не потрапили в тести
process.env.TELEGRAM_BOT_MODE = 'mock';
process.env.TELEGRAM_BOT_USERNAME = '';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_WEBHOOK_SECRET = '';

// Неіснуюча адреса: тести не мають ходити до справжнього геокодера
process.env.GEOCODER_URL = 'http://geocoder.test';
