export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { getAuthSession } from '@/lib/getSession';
import { isSuperAdmin, requireRole, SUPER_ADMIN_EMAIL } from '@/lib/roles';
import { isFeatureEnabled } from '@/lib/features';
import connectDB from '@/lib/mongodb';
import Court from '@/models/Court';
import User from '@/models/User';

const ALLOWED_STAFF_SCOPES = new Set([
  'bookings.view',
  'bookings.confirm',
  'bookings.payment',
  'courts.manage',
]);

function courtAccessContext(session) {
  return {
    userId: session.user.id,
    activeRole: session.user.activeRole,
    email: session.user.email,
  };
}

function canAdministerCourtStaff(session, court) {
  if (isSuperAdmin(session?.user?.email)) return true;
  if (!requireRole(session, 'admin')) return false;
  return Boolean(court.owner && court.owner.toString() === session.user.id);
}

function normalizeScopes(scopes) {
  if (!Array.isArray(scopes)) return [];
  const filtered = Array.from(new Set(scopes.filter((s) => ALLOWED_STAFF_SCOPES.has(s))));
  if (filtered.length === 0) return [];
  if (
    (filtered.includes('bookings.confirm') || filtered.includes('bookings.payment')) &&
    !filtered.includes('bookings.view')
  ) {
    filtered.unshift('bookings.view');
  }
  return filtered;
}

function formatAssignments(court) {
  return (court.staffAssignments || []).map((entry) => ({
    userId: String(entry.user?._id || entry.user),
    name: entry.user?.name || '',
    email: entry.user?.email || '',
    roles: entry.user?.roles || [],
    scopes: entry.scopes || [],
  }));
}

async function loadAuthorizedCourt(id) {
  if (!/^[a-fA-F0-9]{24}$/.test(id)) {
    return { error: NextResponse.json({ error: 'Invalid court ID' }, { status: 400 }) };
  }
  const session = await getAuthSession();
  if (!session?.user?.id) {
    return { error: NextResponse.json({ error: 'Authentication required' }, { status: 401 }) };
  }
  await connectDB();
  const court = await Court.findById(id).populate('staffAssignments.user', 'name email roles');
  if (!court) {
    return { error: NextResponse.json({ error: 'Court not found' }, { status: 404 }) };
  }
  if (!canAdministerCourtStaff(session, court)) {
    return { error: NextResponse.json({ error: 'You are not authorised to manage staff for this court' }, { status: 403 }) };
  }
  const canManage = await isFeatureEnabled('admin.courts.manage', courtAccessContext(session), { strict: true });
  if (!canManage) {
    return { error: NextResponse.json({ error: 'You do not have permission to manage courts' }, { status: 403 }) };
  }
  return { session, court };
}

export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const loaded = await loadAuthorizedCourt(id);
    if (loaded.error) return loaded.error;
    return NextResponse.json(
      { staffAssignments: formatAssignments(loaded.court) },
      { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    console.error('GET /api/courts/:id/staff error:', error);
    return NextResponse.json({ error: 'Failed to fetch staff assignments' }, { status: 500 });
  }
}

export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const loaded = await loadAuthorizedCourt(id);
    if (loaded.error) return loaded.error;
    const { court } = loaded;

    const body = await request.json();
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: 'Valid staff email is required' }, { status: 400 });
    }
    if (email === SUPER_ADMIN_EMAIL) {
      return NextResponse.json({ error: 'Cannot assign super admin account via venue staff onboarding' }, { status: 400 });
    }

    const scopes = normalizeScopes(body?.scopes);
    if (scopes.length === 0) {
      return NextResponse.json({ error: 'Select at least one valid staff scope' }, { status: 400 });
    }

    const targetUser = await User.findOne({ email });
    if (!targetUser) {
      return NextResponse.json({ error: 'Registered user account not found for that email' }, { status: 404 });
    }

    if (
      body?.grantSecurityRole === true &&
      !targetUser.roles.includes('security_guard') &&
      !targetUser.roles.includes('admin') &&
      targetUser.roles.length < 3
    ) {
      targetUser.roles = [...targetUser.roles, 'security_guard'];
      await targetUser.save();
    }

    const existingIdx = (court.staffAssignments || []).findIndex(
      (entry) => String(entry.user?._id || entry.user) === String(targetUser._id)
    );
    if (existingIdx >= 0) {
      court.staffAssignments[existingIdx].scopes = scopes;
    } else {
      court.staffAssignments.push({ user: targetUser._id, scopes });
    }

    await court.save();
    await court.populate('staffAssignments.user', 'name email roles');

    return NextResponse.json(
      { staffAssignments: formatAssignments(court) },
      { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    console.error('POST /api/courts/:id/staff error:', error);
    return NextResponse.json({ error: 'Failed to assign venue staff' }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const loaded = await loadAuthorizedCourt(id);
    if (loaded.error) return loaded.error;
    const { court } = loaded;

    let userId = new URL(request.url).searchParams.get('userId');
    if (!userId) {
      const body = await request.json().catch(() => null);
      userId = body?.userId;
    }
    if (!userId || !/^[a-fA-F0-9]{24}$/.test(String(userId))) {
      return NextResponse.json({ error: 'Valid userId is required' }, { status: 400 });
    }

    court.staffAssignments = (court.staffAssignments || []).filter(
      (entry) => String(entry.user?._id || entry.user) !== String(userId)
    );
    await court.save();
    await court.populate('staffAssignments.user', 'name email roles');

    return NextResponse.json(
      { staffAssignments: formatAssignments(court) },
      { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    console.error('DELETE /api/courts/:id/staff error:', error);
    return NextResponse.json({ error: 'Failed to remove venue staff' }, { status: 500 });
  }
}
