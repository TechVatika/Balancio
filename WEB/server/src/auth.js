import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Router } from "express";
import { ensureSecret, getSecret, setSecret } from "./secrets.js";
import {
  assertNotLocked,
  clearFailedAttempts,
  lockMessage,
  recordFailedAttempt,
} from "./loginLock.js";
import { log } from "./logger.js";

const COOKIE_NAME = "balancio_session";
const SESSION_DAYS = 30;

function jwtSecret() {
  return ensureSecret("SESSION_SECRET", () => crypto.randomBytes(48).toString("hex"));
}

function httpError(status, message, extra = {}) {
  const error = new Error(message);
  error.status = status;
  Object.assign(error, extra);
  return error;
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function setSessionCookie(res) {
  const token = jwt.sign({ sub: "admin" }, jwtSecret(), { expiresIn: `${SESSION_DAYS}d` });
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  });
}

function assertPassword(value) {
  const password = String(value ?? "");
  if (password.length < 8) throw httpError(400, "Use a password with at least 8 characters.");
  if (password.length > 200) throw httpError(400, "That password is too long.");
  return password;
}

function isConfigured() {
  return Boolean(getSecret("ADMIN_PASSWORD_HASH") && getSecret("ADMIN_PASSWORD_HASH_2"));
}

/** True if the given password matches EITHER of the two configured passwords. */
async function matchesEitherPassword(password) {
  const value = String(password ?? "");
  const hash = getSecret("ADMIN_PASSWORD_HASH");
  const hash2 = getSecret("ADMIN_PASSWORD_HASH_2");
  if (!hash && !hash2) return false;
  const [ok1, ok2] = await Promise.all([
    hash ? bcrypt.compare(value, hash) : Promise.resolve(false),
    hash2 ? bcrypt.compare(value, hash2) : Promise.resolve(false),
  ]);
  return ok1 || ok2;
}

function rejectFailedGuess(req, context = "login") {
  const result = recordFailedAttempt(req);
  log({
    level: "security",
    category: "auth",
    action: result.locked ? `${context}.locked` : `${context}.failed`,
    message: result.locked
      ? `Too many failed ${context} attempts — 30-minute cooldown started.`
      : `Failed ${context} attempt (${result.remaining} left before cooldown).`,
    req,
    meta: { remaining: result.remaining, locked: result.locked },
  });
  throw httpError(result.locked ? 429 : 401, lockMessage(result), {
    retryAfter: result.retryAfter || undefined,
  });
}

/** Protects routes: requires a valid session cookie, and that the passwords have been set. */
export function requireAuth(req, res, next) {
  if (!isConfigured()) return next(httpError(401, "Set up a password first, from the Account page."));
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return next(httpError(401, "Sign in to continue."));
  try {
    jwt.verify(token, jwtSecret());
    next();
  } catch {
    next(httpError(401, "Your session expired. Sign in again."));
  }
}

export function authRouter() {
  const router = Router();

  router.get("/status", (req, res) => {
    const configured = isConfigured();
    let authenticated = false;
    const token = req.cookies?.[COOKIE_NAME];
    if (configured && token) {
      try {
        jwt.verify(token, jwtSecret());
        authenticated = true;
      } catch {
        authenticated = false;
      }
    }
    res.json({ configured, authenticated });
  });

  router.post("/setup", wrap(async (req, res) => {
    assertNotLocked(req);
    if (isConfigured()) throw httpError(409, "A password is already set. Sign in instead.");
    const password = assertPassword(req.body?.password);
    const password2 = assertPassword(req.body?.password2);
    const [hash, hash2] = await Promise.all([bcrypt.hash(password, 12), bcrypt.hash(password2, 12)]);
    setSecret("ADMIN_PASSWORD_HASH", hash);
    setSecret("ADMIN_PASSWORD_HASH_2", hash2);
    clearFailedAttempts(req);
    setSessionCookie(res);
    log({
      level: "security",
      category: "auth",
      action: "setup",
      message: "Admin passwords created and first session started.",
      req,
    });
    res.status(201).json({ ok: true });
  }));

  // Single password field — succeeds if it matches EITHER configured password.
  router.post("/login", wrap(async (req, res) => {
    assertNotLocked(req);
    if (!isConfigured()) throw httpError(409, "No password is set up yet.");
    const ok = await matchesEitherPassword(req.body?.password);
    if (!ok) rejectFailedGuess(req, "login");
    clearFailedAttempts(req);
    setSessionCookie(res);
    log({
      level: "security",
      category: "auth",
      action: "login",
      message: "Signed in successfully.",
      req,
    });
    res.json({ ok: true });
  }));

  router.post("/logout", (req, res) => {
    res.clearCookie(COOKIE_NAME);
    log({
      level: "info",
      category: "auth",
      action: "logout",
      message: "Signed out.",
      req,
    });
    res.json({ ok: true });
  });

  router.post("/change-password", requireAuth, wrap(async (req, res) => {
    assertNotLocked(req);
    const ok = await matchesEitherPassword(req.body?.currentPassword);
    if (!ok) rejectFailedGuess(req, "password-change");
    const next1 = assertPassword(req.body?.newPassword);
    const next2 = assertPassword(req.body?.newPassword2 ?? req.body?.newPassword);
    const [hash, hash2] = await Promise.all([bcrypt.hash(next1, 12), bcrypt.hash(next2, 12)]);
    setSecret("ADMIN_PASSWORD_HASH", hash);
    setSecret("ADMIN_PASSWORD_HASH_2", hash2);
    clearFailedAttempts(req);
    setSessionCookie(res);
    log({
      level: "security",
      category: "auth",
      action: "password.change",
      message: "Account password changed.",
      req,
    });
    res.json({ ok: true });
  }));

  return router;
}
