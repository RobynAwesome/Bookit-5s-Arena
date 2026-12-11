import crypto from 'node:crypto';
import { isCourtBookingRestricted, isSuperAdmin, requireRole } from '@/lib/roles';
import { hashGuestManagementToken } from '@/lib/bookings/reservationOwnership';

function fixedEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'hex');
  const b = Buffer.from(String(right || ''), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

export async function canManageBooking({ request, session, booking, action = 'read' }) {
  if (session?.user && isSuperAdmin(session.user.email)) return true;
  if (isCourtBookingRestricted(session?.user)) return false;

  if (session?.user && ['admin', 'security_guard'].includes(session.user.activeRole)) {
    const court = booking.court?.owner || booking.court?.staffAssignments
      ? booking.court
      : await booking.populate('court', 'owner staffAssignments');
    const resolvedCourt = court?.court || court;
    const ownerId = String(resolvedCourt?.owner || '');

    if (requireRole(session, 'admin') && ownerId === String(session.user.id)) {
      return true;
    }

    const neededScope = action === 'cancel' ? 'bookings.confirm' : action === 'read' ? 'bookings.view' : null;
    if (
      neededScope &&
      Array.isArray(resolvedCourt?.staffAssignments) &&
      resolvedCourt.staffAssignments.some(
        (entry) => String(entry.user) === String(session.user.id) && (entry.scopes || []).includes(neededScope)
      )
    ) {
      return true;
    }
  }

  if (session?.user && booking.user && String(booking.user) === String(session.user.id)) return true;
  if (booking.user) return false;
  const token = request.headers.get('x-booking-management-token');
  if (!token || !booking.guestManagementTokenHash || booking.guestManagementTokenRevokedAt) return false;
  if (!booking.guestManagementTokenExpiresAt || booking.guestManagementTokenExpiresAt <= new Date()) return false;
  return (booking.guestManagementPermissions || ['read']).includes(action)
    && fixedEqual(hashGuestManagementToken(token), booking.guestManagementTokenHash);
}
