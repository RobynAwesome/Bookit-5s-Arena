/**
 * Security utilities — Input sanitization, CSRF protection, and validation helpers.
 * Used across all API routes for production hardening.
 */

/**
 * Sanitize user input — strips HTML tags, null bytes, and control characters.
 * @param {string} input - Raw user input
 * @returns {string} Sanitized string
 */
export function sanitizeInput(input) {
  if (typeof input !== "string") return "";
  return input
    .replace(/\0/g, "")                    // Remove null bytes
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "") // Remove control chars
    .replace(/<[^>]*>/g, "")               // Strip HTML tags
    .trim();
}

/**
 * Sanitize MongoDB query object — prevents NoSQL injection via $-operators.
 * @param {any} obj - Query object to sanitize
 * @returns {any} Clean object without $ operators
 */
export function sanitizeMongoQuery(obj) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeMongoQuery);

  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    // Block MongoDB operators from user input
    if (key.startsWith("$")) continue;
    clean[key] = typeof value === "object" ? sanitizeMongoQuery(value) : value;
  }
  return clean;
}

/**
 * Escape text for safe interpolation into HTML bodies and attributes.
 * Keeps raw input untouched for plain-text contexts such as email subjects.
 * @param {any} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strip CR/LF line breaks from plain-text header values (e.g., email subjects).
 * @param {any} value
 * @returns {string}
 */
export function stripCrlf(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

/**
 * Normalize an http(s) origin string, returning "" if invalid or opaque ("null").
 * @param {string} value
 * @returns {string}
 */
export function normalizeHttpOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin === "null") {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

function isUnambiguousLocalPath(pathValue) {
  if (typeof pathValue !== "string" || !pathValue.startsWith("/")) return false;
  if (pathValue.startsWith("//") || pathValue.startsWith("/\\")) return false;
  if (/[\x00-\x1f\x7f]/.test(pathValue)) return false;
  return true;
}

/**
 * Resolve a redirect candidate against `appOrigin` with strict origin equality
 * and return an unambiguous local path (`pathname + search + hash`) or `fallback`.
 * @param {any} candidate
 * @param {string} appOrigin
 * @param {string} [fallback="/"]
 * @returns {string}
 */
export function resolveSafeLocalRedirect(candidate, appOrigin, fallback = "/") {
  const safeFallback = isUnambiguousLocalPath(fallback) ? fallback : "/";
  const baseOrigin = normalizeHttpOrigin(appOrigin);
  if (!baseOrigin || typeof candidate !== "string") {
    return safeFallback;
  }

  // Reject ASCII control chars/tabs/newlines before URL trimming, and backslashes / encoded backslashes in path.
  if (/[\x00-\x1f\x7f]/.test(candidate)) {
    return safeFallback;
  }
  const trimmed = candidate.trim();
  if (!trimmed || (!trimmed.startsWith("/") && !/^https?:\/\//i.test(trimmed))) {
    return safeFallback;
  }
  if (trimmed.startsWith("//") || /^[^?#]*(\\|%5c)/i.test(trimmed)) {
    return safeFallback;
  }

  try {
    const resolved = new URL(trimmed, baseOrigin);
    if (resolved.origin !== baseOrigin || resolved.username || resolved.password) {
      return safeFallback;
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(resolved.pathname);
    } catch {
      return safeFallback;
    }

    if (
      resolved.pathname.startsWith("//") ||
      decodedPathname.startsWith("//") ||
      decodedPathname.includes("\\") ||
      /[\x00-\x1f\x7f]/.test(decodedPathname)
    ) {
      return safeFallback;
    }

    const destination = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    return isUnambiguousLocalPath(destination) ? destination : safeFallback;
  } catch {
    return safeFallback;
  }
}

/**
 * Validate email format.
 * @param {string} email
 * @returns {boolean}
 */
export function isValidEmail(email) {
  if (typeof email !== "string") return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

/**
 * Validate and sanitize a callback URL to prevent open redirects.
 * Only allows unambiguous relative paths or same-origin URLs.
 * @param {string} url - The callback URL to validate
 * @param {string} origin - The allowed origin (e.g., "https://fivesarena.com")
 * @returns {string} Safe local destination (defaults to "/" if invalid)
 */
export function safeCallbackUrl(url, origin = "") {
  const effectiveOrigin = normalizeHttpOrigin(origin) || "http://localhost";
  return resolveSafeLocalRedirect(url, effectiveOrigin, "/");
}

/**
 * Strip sensitive fields from error responses.
 * Never expose stack traces or internal details to the client.
 * @param {string} message - Error message
 * @returns {string} Sanitized error message
 */
export function safeErrorMessage(message) {
  if (process.env.NODE_ENV === "production") {
    // In production, return generic messages for unexpected errors
    const safePatterns = [
      "not found", "unauthorized", "forbidden", "invalid", "required",
      "too many requests", "bad request", "conflict", "validation",
    ];
    const lower = (message || "").toLowerCase();
    if (safePatterns.some(p => lower.includes(p))) return message;
    return "An unexpected error occurred";
  }
  return message;
}

/**
 * Validate request origin for CSRF-like protection on custom API routes.
 * @param {Request} request
 * @returns {boolean} true if origin is trusted
 */
export function validateOrigin(request) {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  
  const trustedOrigins = [
    "https://fivesarena.com",
    "https://www.fivesarena.com",
    "http://localhost:3000",
    "http://localhost:3002",
  ];
  
  // Allow requests without origin (same-origin, non-CORS)
  if (!origin) return true;
  
  return trustedOrigins.some(trusted => 
    origin === trusted || referer?.startsWith(trusted)
  );
}

/**
 * Generate security headers for API responses.
 * @returns {Object} Headers object
 */
export function apiSecurityHeaders() {
  return {
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}
