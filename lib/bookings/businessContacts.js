import { isSuperAdmin } from '../roles.js';
import Court from '../../models/Court.js';
import User from '../../models/User.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanEmail(value) {
  const trimmed = String(value || '').trim().toLowerCase();
  return EMAIL_REGEX.test(trimmed) ? trimmed : null;
}

// No historical default: release must explicitly verify the venue recipient.
export function getBookingBusinessContacts() {
  return { email: cleanEmail(process.env.BOOKING_BUSINESS_EMAIL || process.env.BUSINESS_EMAIL) };
}

export async function resolveBookingBusinessContacts(court) {
  const direct = cleanEmail(court?.contactEmail);
  if (direct) {
    return { email: direct, source: 'court_contact' };
  }

  let ownerEmail = cleanEmail(court?.owner?.email);
  if (!ownerEmail && court?.owner) {
    try {
      const ownerDoc = await User.findById(court.owner).select('email').lean();
      ownerEmail = cleanEmail(ownerDoc?.email);
    } catch {
      ownerEmail = null;
    }
  }

  const envEmail = getBookingBusinessContacts().email;
  if (envEmail) {
    if (!court?.owner || isSuperAdmin(ownerEmail)) {
      return { email: envEmail, source: 'env_fallback' };
    }
    try {
      const primaryCourt = await Court.findOne({}).sort({ _id: 1 }).select('owner').lean();
      const courtOwnerId = String(court.owner?._id || court.owner);
      if (!primaryCourt?.owner || String(primaryCourt.owner) === courtOwnerId) {
        return { email: envEmail, source: 'env_fallback' };
      }
    } catch {
      // Never route a secondary business's booking email to a global env fallback on lookup error.
    }
  }

  if (ownerEmail) {
    return { email: ownerEmail, source: 'court_owner' };
  }

  return { email: null, source: 'unconfigured' };
}
