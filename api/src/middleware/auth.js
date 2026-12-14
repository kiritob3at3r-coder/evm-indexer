const { API_KEYS } = require('../config');

function auth() {
  return async (c, next) => {
    const key = c.req.header('x-api-key') || c.req.query('apiKey') || null;
    if (key && API_KEYS.length && API_KEYS.includes(key)) {
      c.set('apiKeyValid', true);
      c.set('apiKey', key);
    } else {
      c.set('apiKeyValid', false);
      c.set('apiKey', null);
    }
    await next();
  };
}

module.exports = { auth };
