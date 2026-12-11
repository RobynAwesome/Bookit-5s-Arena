import connectDB from '@/lib/mongodb';
import Court from '@/models/Court';
import { isSuperAdmin } from '@/lib/roles';
import { isFeatureEnabled } from '@/lib/features';

const ACTION_TO_STAFF_SCOPE = {
  view: 'bookings.view',
  edit: 'bookings.confirm',
  payment: 'bookings.payment',
};

export function staffScopeForBookingAction(action = 'view') {
  return ACTION_TO_STAFF_SCOPE[action] || 'bookings.view';
}

export async function bookingAdminAccessError(session, action = 'view') {
  if (!session?.user?.id) return Response.json({ error: 'Authentication required' }, { status: 401 });

  const { id: userId, activeRole, email } = session.user;
  const superAdmin = isSuperAdmin(email);
  const isOperatorRole = activeRole === 'admin' || activeRole === 'security_guard';

  if (!superAdmin && !isOperatorRole) {
    return Response.json({ error: 'Operator access required' }, { status: 403 });
  }

  const context = { userId, activeRole, email };
  const canView = await isFeatureEnabled('admin.bookings.view', context, { strict: true });
  const canAct = canView && (action === 'view' ||
    await isFeatureEnabled(`admin.bookings.${action}`, context, { strict: true }));
  if (!canAct) return Response.json({ error: 'You do not have permission for this booking action.' }, { status: 403 });

  if (!superAdmin && activeRole === 'security_guard') {
    await connectDB();
    const neededScope = staffScopeForBookingAction(action);
    const hasStaffAssignment = await Court.exists({
      staffAssignments: { $elemMatch: { user: userId, scopes: neededScope } },
    });
    if (!hasStaffAssignment) {
      return Response.json({ error: 'You do not have permission for this booking action.' }, { status: 403 });
    }
  }

  return null;
}

// Tenant boundary: Court.owner (for company admins) and Court.staffAssignments
// (for delegated venue staff / security_guard). Super Admin retains global oversight.
export async function bookingScopeForAdmin(session, action = 'view') {
  if (isSuperAdmin(session?.user?.email)) return {};
  const neededScope = staffScopeForBookingAction(action);
  const orClauses = [
    { staffAssignments: { $elemMatch: { user: session.user.id, scopes: neededScope } } },
  ];
  if (session?.user?.activeRole === 'admin') {
    orClauses.unshift({ owner: session.user.id });
  }
  const courts = await Court.find({ $or: orClauses }).select('_id').lean();
  return { court: { $in: courts.map((court) => court._id) } };
}

export function operatorPermissionsForCourt(court, session) {
  if (isSuperAdmin(session?.user?.email)) {
    return { canConfirm: true, canMarkPaid: true };
  }
  const userId = String(session?.user?.id || '');
  if (!userId || !court) return { canConfirm: false, canMarkPaid: false };
  if (session?.user?.activeRole === 'admin' && String(court.owner || '') === userId) {
    return { canConfirm: true, canMarkPaid: true };
  }
  const assignment = (court.staffAssignments || []).find(
    (entry) => String(entry.user) === userId
  );
  const scopes = assignment?.scopes || [];
  return {
    canConfirm: scopes.includes('bookings.confirm'),
    canMarkPaid: scopes.includes('bookings.payment'),
  };
}
