const { z } = require("zod");
const { HttpError } = require("../../shared/http-error");

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { next(e); }
};
const uuid = (v) => {
  const r = z.uuid().safeParse(v);
  if (!r.success) throw new HttpError(404, "Not found");
  return r.data;
};
const int = (v, def, min, max) => Math.min(max, Math.max(min, Number.parseInt(v, 10) || def));

module.exports = { wrap, uuid, int };
