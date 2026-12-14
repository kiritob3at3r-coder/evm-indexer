function ok(c, data, pagination) {
  const body = { success: true, data };
  if (pagination) body.pagination = pagination;
  return c.json(body);
}

function err(c, message, code = 'ERROR', status = 400) {
  return c.json({ success: false, error: message, code }, status);
}

module.exports = { ok, err };
